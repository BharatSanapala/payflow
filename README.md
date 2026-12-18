# PayFlow – a microservices payments app

PayFlow is a small digital-wallet app: people sign up, get a ₹1,000 opening balance, send money to each other and get notifications. It is deliberately built like a real production system — five services in three languages, a database per service, an event stream, health checks, metrics and structured logs — so you can practise real DevOps work on it.

**The application code is done and tested. The DevOps work is yours.** See [CHALLENGE.md](CHALLENGE.md) for the step-by-step tasks: Docker, CI/CD, Terraform on AWS, EKS with Helm, monitoring and GitOps.

## Architecture

```mermaid
flowchart LR
    U[Browser] --> FE[frontend<br/>static HTML/JS]
    U -->|/api/*| GW[api-gateway<br/>Node.js :8080]
    GW -->|/auth| AUTH[auth-service<br/>Node.js :4001]
    GW -->|/accounts| ACC[account-service<br/>Python :4002]
    GW -->|/payments| PAY[payment-service<br/>Node.js :4003]
    GW -->|/notifications| NOT[notification-service<br/>Go :4004]
    AUTH -->|create wallet| ACC
    PAY -->|look up recipient| AUTH
    PAY -->|move money| ACC
    PAY -->|publish event| R[(Redis stream<br/>payments.events)]
    R -->|consumer group| NOT
    NOT --> R2[(Redis lists<br/>notifications)]
    AUTH --> DB1[(auth_db)]
    ACC --> DB2[(accounts_db)]
    PAY --> DB3[(payments_db)]
```

What happens when someone sends money:

1. The browser calls `POST /api/payments/payments` on the **api-gateway** with a JWT.
2. The gateway checks the token, adds `x-user-id` and an `x-request-id`, and forwards to **payment-service**.
3. payment-service asks **auth-service** who the recipient is, records the payment as `PENDING`, then asks **account-service** to move the money.
4. account-service debits and credits both wallets in **one database transaction** (with row locks, so balances can never go negative).
5. payment-service marks the payment `COMPLETED` or `FAILED` and publishes an event to a **Redis stream**.
6. **notification-service** reads the event (as part of a consumer group) and stores a notification for each user.

## Services

| Service | Language | Port | Owns | Public endpoints (via gateway) |
|---|---|---|---|---|
| frontend | HTML/JS | – | – | `/` |
| api-gateway | Node.js 20+ | 8080 | – | `/api/*` |
| auth-service | Node.js 20+ | 4001 | `auth_db` (users) | `POST /register`, `POST /login` |
| account-service | Python 3.12 (FastAPI) | 4002 | `accounts_db` (wallets, transfers) | `GET /accounts/me` |
| payment-service | Node.js 20+ | 4003 | `payments_db` (payments) | `GET/POST /payments` |
| notification-service | Go 1.23 | 4004 | Redis | `GET /notifications` |

Every backend service also has:

- `GET /health` – liveness (the process is up)
- `GET /ready` – readiness (it can reach its database / Redis)
- `GET /metrics` – Prometheus metrics (`http_requests_total`, `http_request_duration_seconds`, plus business metrics like `payments_total{status}`)
- JSON logs on stdout, each carrying the `request_id` so one request can be followed across services
- Graceful shutdown on `SIGTERM`

`/internal/...` endpoints are for service-to-service calls only; the gateway never exposes them.

### Configuration (environment variables)

| Service | Variable | Example / default |
|---|---|---|
| api-gateway | `JWT_SECRET` (required) | any long random string, same as auth-service |
| | `AUTH_SERVICE_URL`, `ACCOUNT_SERVICE_URL`, `PAYMENT_SERVICE_URL`, `NOTIFICATION_SERVICE_URL` | `http://localhost:4001` … `:4004` |
| | `UPSTREAM_TIMEOUT_MS` | `5000` |
| | `FRONTEND_DIR` (optional) | `../../frontend` – serves the UI from the gateway for local runs |
| auth-service | `DATABASE_URL` (required) | `postgres://auth_user:auth_pass@localhost:5432/auth_db` |
| | `JWT_SECRET` (required), `ACCOUNT_SERVICE_URL` | |
| account-service | `DATABASE_URL` (required) | `postgresql://accounts_user:accounts_pass@localhost:5432/accounts_db` |
| | `OPENING_BALANCE`, `CURRENCY` | `1000`, `INR` |
| payment-service | `DATABASE_URL` (required) | `postgres://payments_user:payments_pass@localhost:5432/payments_db` |
| | `REDIS_URL`, `AUTH_SERVICE_URL`, `ACCOUNT_SERVICE_URL` | `redis://localhost:6379` |
| | `FAULT_LATENCY_MS`, `FAULT_ERROR_RATE` | `0` – fault injection for troubleshooting practice |
| notification-service | `REDIS_URL` | `redis://localhost:6379` |
| | `CONSUMER_GROUP`, `CONSUMER_NAME` | defaults: `notification-service`, the hostname |

All services take `PORT`. Services create their own tables on startup and retry the database connection for about a minute.

## Run it locally (without Docker)

This is the "before" state – you'll containerise it in Phase 1 of the challenge.

Prerequisites: Node.js 20+, Python 3.12+, Go 1.23+, PostgreSQL 14+, Redis 7+.

```bash
# 1. Databases (one database + user per service)
psql -U postgres -f scripts/init-db.sql

# 2. Install dependencies
(cd services/api-gateway && npm install)
(cd services/auth-service && npm install)
(cd services/payment-service && npm install)
(cd services/account-service && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt)
(cd services/notification-service && go build -o notification-service .)

# 3. Start everything (logs go to ./logs)
./scripts/run-local.sh
```

Open http://localhost:8080, create two accounts in two browser windows (one normal, one private) and send money between them.

Stop everything with `./scripts/run-local.sh stop`.

### Try the API with curl

```bash
G=http://localhost:8080/api
TOKEN=$(curl -s -X POST $G/auth/register -H 'content-type: application/json' \
  -d '{"name":"Asha","email":"asha@example.com","password":"secret1"}' | jq -r .token)
curl -s $G/accounts/accounts/me -H "authorization: Bearer $TOKEN"
curl -s -X POST $G/payments/payments -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -H 'idempotency-key: demo-1' \
  -d '{"to_email":"ravi@example.com","amount":100,"note":"lunch"}'
```

Sending the same `idempotency-key` twice returns the first payment instead of charging twice.

## Tests

```bash
(cd services/api-gateway && npm test)                       # starts the gateway, checks routing and auth
(cd services/account-service && .venv/bin/pip install -r requirements-dev.txt && .venv/bin/pytest -q)
(cd services/notification-service && go test ./...)
(cd services/auth-service && npm test)                      # syntax check only - adding tests is a stretch goal
(cd services/payment-service && npm test)
```

## Repository layout

```
payflow/
├── frontend/                 static UI (index.html, app.js, styles.css)
├── services/
│   ├── api-gateway/          Node.js
│   ├── auth-service/         Node.js
│   ├── account-service/      Python / FastAPI
│   ├── payment-service/      Node.js
│   └── notification-service/ Go
├── scripts/
│   ├── init-db.sql           databases and users
│   └── run-local.sh          start/stop everything without Docker
├── README.md                 this file
└── CHALLENGE.md              your DevOps tasks
```

As you work through the challenge you'll add `docker-compose.yml`, `Dockerfile`s, `.github/workflows/` (or a `Jenkinsfile`), `terraform/`, `helm/` and `argocd/`.
