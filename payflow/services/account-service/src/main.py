"""account-service: wallet balances and money transfers.

Owns the "accounts" and "transfers" tables in its own database (accounts_db).
Transfers are atomic: both balances change in one transaction, or neither does.
"""
import json
import logging
import os
import time
from contextlib import asynccontextmanager
from decimal import Decimal

import psycopg
from fastapi import FastAPI, Header, HTTPException, Request, Response
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Histogram, generate_latest
from psycopg_pool import ConnectionPool
from pydantic import BaseModel, Field

SERVICE = "account-service"
DATABASE_URL = os.environ.get("DATABASE_URL")
OPENING_BALANCE = Decimal(os.environ.get("OPENING_BALANCE", "1000"))
CURRENCY = os.environ.get("CURRENCY", "INR")

if not DATABASE_URL:
    raise SystemExit("DATABASE_URL must be set")


class JsonFormatter(logging.Formatter):
    def format(self, record):
        entry = {"ts": self.formatTime(record), "level": record.levelname.lower(), "service": SERVICE, "msg": record.getMessage()}
        entry.update(getattr(record, "extra_fields", {}))
        return json.dumps(entry)


handler = logging.StreamHandler()
handler.setFormatter(JsonFormatter())
log = logging.getLogger(SERVICE)
log.addHandler(handler)
log.setLevel(logging.INFO)
log.propagate = False


def info(msg, **fields):
    log.info(msg, extra={"extra_fields": fields})


HTTP_REQUESTS = Counter("http_requests_total", "HTTP requests", ["method", "route", "status"])
HTTP_DURATION = Histogram(
    "http_request_duration_seconds", "HTTP request duration", ["method", "route", "status"],
    buckets=[0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
)
TRANSFERS = Counter("transfers_total", "Transfers by result", ["result"])

pool = ConnectionPool(DATABASE_URL, min_size=1, max_size=10, open=False)


def migrate():
    with pool.connection() as conn:
        conn.execute(
            """CREATE TABLE IF NOT EXISTS accounts (
                 user_id INTEGER PRIMARY KEY,
                 balance NUMERIC(12,2) NOT NULL CHECK (balance >= 0),
                 currency TEXT NOT NULL,
                 created_at TIMESTAMPTZ NOT NULL DEFAULT now())"""
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS transfers (
                 reference TEXT PRIMARY KEY,
                 from_user_id INTEGER NOT NULL,
                 to_user_id INTEGER NOT NULL,
                 amount NUMERIC(12,2) NOT NULL,
                 created_at TIMESTAMPTZ NOT NULL DEFAULT now())"""
        )


@asynccontextmanager
async def lifespan(app):
    pool.open()
    for attempt in range(1, 31):
        try:
            migrate()
            break
        except psycopg.OperationalError as err:
            log.warning("database not reachable, retrying", extra={"extra_fields": {"attempt": attempt, "err": str(err)}})
            if attempt == 30:
                raise
            time.sleep(2)
    info("started")
    yield
    pool.close()
    info("shut down")


app = FastAPI(title="account-service", lifespan=lifespan)


@app.middleware("http")
async def metrics_middleware(request: Request, call_next):
    start = time.perf_counter()
    response = await call_next(request)
    route = request.scope.get("route")
    route = route.path if route else "unmatched"
    labels = (request.method, route, str(response.status_code))
    HTTP_REQUESTS.labels(*labels).inc()
    HTTP_DURATION.labels(*labels).observe(time.perf_counter() - start)
    if route not in ("/health", "/metrics"):
        info("request", method=request.method, path=request.url.path, status=response.status_code,
             request_id=request.headers.get("x-request-id"))
    return response


class NewAccount(BaseModel):
    user_id: int


class Transfer(BaseModel):
    from_user_id: int
    to_user_id: int
    amount: Decimal = Field(gt=0, max_digits=12, decimal_places=2)
    reference: str


def row_to_account(row):
    return {"user_id": row[0], "balance": float(row[1]), "currency": row[2]}


@app.post("/internal/accounts", status_code=201)
def create_account(body: NewAccount):
    with pool.connection() as conn:
        row = conn.execute(
            """INSERT INTO accounts (user_id, balance, currency) VALUES (%s, %s, %s)
               ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
               RETURNING user_id, balance, currency""",
            (body.user_id, OPENING_BALANCE, CURRENCY),
        ).fetchone()
    return row_to_account(row)


@app.get("/accounts/me")
def my_account(x_user_id: int = Header(...)):
    with pool.connection() as conn:
        row = conn.execute("SELECT user_id, balance, currency FROM accounts WHERE user_id = %s", (x_user_id,)).fetchone()
    if not row:
        raise HTTPException(404, "account not found")
    return row_to_account(row)


@app.post("/internal/transfers")
def transfer(body: Transfer):
    if body.from_user_id == body.to_user_id:
        raise HTTPException(400, "cannot transfer to the same account")
    with pool.connection() as conn:
        with conn.transaction():
            # Idempotency: the same reference is only ever applied once.
            if conn.execute("SELECT 1 FROM transfers WHERE reference = %s", (body.reference,)).fetchone():
                TRANSFERS.labels("duplicate").inc()
                return {"status": "already_applied", "reference": body.reference}
            # Lock both rows in a fixed order (lowest id first) to avoid deadlocks.
            ids = sorted([body.from_user_id, body.to_user_id])
            rows = conn.execute(
                "SELECT user_id, balance FROM accounts WHERE user_id = ANY(%s) ORDER BY user_id FOR UPDATE", (ids,)
            ).fetchall()
            balances = {r[0]: r[1] for r in rows}
            if body.from_user_id not in balances or body.to_user_id not in balances:
                TRANSFERS.labels("account_missing").inc()
                raise HTTPException(404, "account not found")
            if balances[body.from_user_id] < body.amount:
                TRANSFERS.labels("insufficient_funds").inc()
                raise HTTPException(422, "insufficient funds")
            conn.execute("UPDATE accounts SET balance = balance - %s WHERE user_id = %s", (body.amount, body.from_user_id))
            conn.execute("UPDATE accounts SET balance = balance + %s WHERE user_id = %s", (body.amount, body.to_user_id))
            conn.execute(
                "INSERT INTO transfers (reference, from_user_id, to_user_id, amount) VALUES (%s, %s, %s, %s)",
                (body.reference, body.from_user_id, body.to_user_id, body.amount),
            )
    TRANSFERS.labels("ok").inc()
    info("transfer applied", reference=body.reference, amount=float(body.amount))
    return {"status": "applied", "reference": body.reference}


@app.get("/health")
def health():
    return {"status": "ok"}


@app.get("/ready")
def ready(response: Response):
    try:
        with pool.connection(timeout=2) as conn:
            conn.execute("SELECT 1")
        return {"status": "ready"}
    except Exception as err:  # noqa: BLE001
        response.status_code = 503
        return {"status": "not ready", "error": str(err)}


@app.get("/metrics")
def metrics():
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)
