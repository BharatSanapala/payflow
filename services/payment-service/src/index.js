// payment-service: creates payments, moves money via account-service,
// and publishes payment events to a Redis stream for other services.
// Owns the "payments" table in its own database (payments_db).
const express = require("express");
const { Pool } = require("pg");
const Redis = require("ioredis");
const crypto = require("crypto");
const client = require("prom-client");

const PORT = Number(process.env.PORT || 4003);
const DATABASE_URL = process.env.DATABASE_URL;
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || "http://localhost:4001";
const ACCOUNT_SERVICE_URL = process.env.ACCOUNT_SERVICE_URL || "http://localhost:4002";
const STREAM = process.env.PAYMENT_STREAM || "payments.events";
// Fault injection, for practicing troubleshooting and alerting. Leave at 0 normally.
const FAULT_LATENCY_MS = Number(process.env.FAULT_LATENCY_MS || 0);
const FAULT_ERROR_RATE = Number(process.env.FAULT_ERROR_RATE || 0);
const SERVICE = "payment-service";

if (!DATABASE_URL) {
  console.error(JSON.stringify({ level: "fatal", service: SERVICE, msg: "DATABASE_URL must be set" }));
  process.exit(1);
}

const log = (level, msg, extra = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, service: SERVICE, msg, ...extra }));

const pool = new Pool({ connectionString: DATABASE_URL, max: 10 });
const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 2, lazyConnect: true });
redis.on("error", (err) => log("warn", "redis error", { err: err.message }));

// ---- metrics ----
client.collectDefaultMetrics();
const httpRequests = new client.Counter({ name: "http_requests_total", help: "HTTP requests", labelNames: ["method", "route", "status"] });
const httpDuration = new client.Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration",
  labelNames: ["method", "route", "status"],
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
});
const paymentsTotal = new client.Counter({ name: "payments_total", help: "Payments by final status", labelNames: ["status"] });
const paymentAmount = new client.Counter({ name: "payments_amount_total", help: "Total amount of completed payments" });

const app = express();
app.use(express.json());
app.use((req, res, next) => {
  const end = httpDuration.startTimer();
  res.on("finish", () => {
    const route = req.route ? req.route.path : "unmatched";
    const labels = { method: req.method, route, status: res.statusCode };
    httpRequests.inc(labels);
    end(labels);
    if (route !== "/health" && route !== "/metrics") {
      log("info", "request", { method: req.method, path: req.path, status: res.statusCode, request_id: req.get("x-request-id") });
    }
  });
  next();
});

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS payments (
      id UUID PRIMARY KEY,
      from_user_id INTEGER NOT NULL,
      from_email TEXT,
      to_user_id INTEGER NOT NULL,
      to_email TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
      note TEXT,
      status TEXT NOT NULL,
      failure_reason TEXT,
      idempotency_key TEXT UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  await pool.query("ALTER TABLE payments ADD COLUMN IF NOT EXISTS from_email TEXT");
  await pool.query("CREATE INDEX IF NOT EXISTS payments_from_idx ON payments (from_user_id, created_at DESC)");
  await pool.query("CREATE INDEX IF NOT EXISTS payments_to_idx ON payments (to_user_id, created_at DESC)");
}

const userId = (req) => Number(req.get("x-user-id"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.post("/payments", async (req, res) => {
  const fromUserId = userId(req);
  if (!fromUserId) return res.status(401).json({ error: "missing user" });

  if (FAULT_LATENCY_MS) await sleep(FAULT_LATENCY_MS);
  if (FAULT_ERROR_RATE && Math.random() < FAULT_ERROR_RATE) {
    log("error", "injected fault");
    return res.status(500).json({ error: "internal error (injected fault)" });
  }

  const { to_email: toEmail, note } = req.body || {};
  const amount = Number(req.body && req.body.amount);
  if (!toEmail || !Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: "to_email and a positive amount are required" });
  }
  const idemKey = req.get("idempotency-key") || null;
  if (idemKey) {
    const existing = await pool.query("SELECT * FROM payments WHERE idempotency_key = $1", [idemKey]);
    if (existing.rows[0]) return res.status(200).json(existing.rows[0]);
  }

  const headers = { "content-type": "application/json", "x-request-id": req.get("x-request-id") || "" };
  try {
    const u = await fetch(`${AUTH_SERVICE_URL}/internal/users/by-email?email=${encodeURIComponent(toEmail)}`, { headers });
    if (u.status === 404) return res.status(404).json({ error: "recipient not found" });
    if (!u.ok) throw new Error(`auth-service returned ${u.status}`);
    const recipient = await u.json();
    if (recipient.id === fromUserId) return res.status(400).json({ error: "cannot pay yourself" });

    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO payments (id, from_user_id, from_email, to_user_id, to_email, amount, note, status, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING',$8)`,
      [id, fromUserId, req.get("x-user-email") || null, recipient.id, recipient.email, amount, note || null, idemKey]
    );

    const t = await fetch(`${ACCOUNT_SERVICE_URL}/internal/transfers`, {
      method: "POST",
      headers,
      body: JSON.stringify({ from_user_id: fromUserId, to_user_id: recipient.id, amount, reference: id }),
    });
    const body = await t.json().catch(() => ({}));
    const status = t.ok ? "COMPLETED" : "FAILED";
    const reason = t.ok ? null : body.detail || `account-service returned ${t.status}`;
    const { rows } = await pool.query(
      "UPDATE payments SET status = $2, failure_reason = $3 WHERE id = $1 RETURNING *",
      [id, status, reason]
    );
    paymentsTotal.inc({ status });
    if (t.ok) paymentAmount.inc(amount);

    // Publish an event. If Redis is down the payment still succeeds; the event is lost
    // (a real system would use an outbox table here - a good interview discussion point).
    try {
      await redis.xadd(STREAM, "*", "event", JSON.stringify({
        type: `payment.${status.toLowerCase()}`,
        payment_id: id,
        from_user_id: fromUserId,
        to_user_id: recipient.id,
        amount,
        reason,
        at: new Date().toISOString(),
      }));
    } catch (err) {
      log("error", "failed to publish payment event", { payment_id: id, err: err.message });
    }

    log("info", "payment processed", { payment_id: id, status, amount });
    res.status(t.ok ? 201 : 422).json(rows[0]);
  } catch (err) {
    log("error", "payment failed", { err: err.message });
    res.status(502).json({ error: "payment could not be processed" });
  }
});

app.get("/payments", async (req, res) => {
  const uid = userId(req);
  if (!uid) return res.status(401).json({ error: "missing user" });
  const { rows } = await pool.query(
    `SELECT *, CASE WHEN from_user_id = $1 THEN 'SENT' ELSE 'RECEIVED' END AS direction
     FROM payments
     WHERE from_user_id = $1 OR (to_user_id = $1 AND status = 'COMPLETED')
     ORDER BY created_at DESC LIMIT 50`,
    [uid]
  );
  res.json(rows);
});

app.get("/health", (req, res) => res.json({ status: "ok" }));
app.get("/ready", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    await redis.ping();
    res.json({ status: "ready" });
  } catch (err) {
    res.status(503).json({ status: "not ready", error: err.message });
  }
});
app.get("/metrics", async (req, res) => {
  res.set("Content-Type", client.register.contentType);
  res.end(await client.register.metrics());
});

async function start() {
  for (let attempt = 1; ; attempt++) {
    try {
      await migrate();
      break;
    } catch (err) {
      log("warn", "database not reachable, retrying", { attempt, err: err.message });
      if (attempt >= 30) process.exit(1);
      await sleep(2000);
    }
  }
  redis.connect().catch((err) => log("warn", "redis not reachable yet", { err: err.message }));
  const server = app.listen(PORT, () => log("info", `listening on ${PORT}`));
  const shutdown = () => {
    log("info", "shutting down");
    server.close(async () => {
      await pool.end();
      redis.disconnect();
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

start();
