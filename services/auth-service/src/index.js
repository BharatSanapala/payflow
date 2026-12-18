// auth-service: user registration, login and JWT issuing.
// Owns the "users" table in its own database (auth_db).
const express = require("express");
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const client = require("prom-client");

const PORT = Number(process.env.PORT || 4001);
const DATABASE_URL = process.env.DATABASE_URL;
const JWT_SECRET = process.env.JWT_SECRET;
const ACCOUNT_SERVICE_URL = process.env.ACCOUNT_SERVICE_URL || "http://localhost:4002";
const SERVICE = "auth-service";

if (!DATABASE_URL || !JWT_SECRET) {
  console.error(JSON.stringify({ level: "fatal", service: SERVICE, msg: "DATABASE_URL and JWT_SECRET must be set" }));
  process.exit(1);
}

const log = (level, msg, extra = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, service: SERVICE, msg, ...extra }));

const pool = new Pool({ connectionString: DATABASE_URL, max: 10 });

// ---- metrics ----
client.collectDefaultMetrics();
const httpRequests = new client.Counter({
  name: "http_requests_total",
  help: "HTTP requests",
  labelNames: ["method", "route", "status"],
});
const httpDuration = new client.Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration",
  labelNames: ["method", "route", "status"],
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
});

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
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
}

const issueToken = (user) => jwt.sign({ sub: String(user.id), email: user.email, name: user.name }, JWT_SECRET, { expiresIn: "2h" });

app.post("/register", async (req, res) => {
  const { name, email, password } = req.body || {};
  if (!name || !email || !password || password.length < 6) {
    return res.status(400).json({ error: "name, email and password (min 6 chars) are required" });
  }
  try {
    const hash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      "INSERT INTO users (name, email, password_hash) VALUES ($1, lower($2), $3) RETURNING id, name, email",
      [name, email, hash]
    );
    const user = rows[0];

    // Service-to-service call: open a wallet account for the new user.
    const r = await fetch(`${ACCOUNT_SERVICE_URL}/internal/accounts`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-id": req.get("x-request-id") || "" },
      body: JSON.stringify({ user_id: user.id }),
    });
    if (!r.ok) {
      await pool.query("DELETE FROM users WHERE id = $1", [user.id]);
      log("error", "account creation failed", { status: r.status, user_id: user.id });
      return res.status(502).json({ error: "could not create account, try again" });
    }
    res.status(201).json({ token: issueToken(user), user });
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: "email already registered" });
    log("error", "register failed", { err: err.message });
    res.status(500).json({ error: "internal error" });
  }
});

app.post("/login", async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: "email and password are required" });
  try {
    const { rows } = await pool.query("SELECT * FROM users WHERE email = lower($1)", [email]);
    const user = rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: "invalid email or password" });
    }
    res.json({ token: issueToken(user), user: { id: user.id, name: user.name, email: user.email } });
  } catch (err) {
    log("error", "login failed", { err: err.message });
    res.status(500).json({ error: "internal error" });
  }
});

// Internal endpoints: called by other services only, never exposed through the gateway.
app.get("/internal/users/by-email", async (req, res) => {
  const { rows } = await pool.query("SELECT id, name, email FROM users WHERE email = lower($1)", [req.query.email || ""]);
  if (!rows[0]) return res.status(404).json({ error: "user not found" });
  res.json(rows[0]);
});

app.get("/internal/users/:id", async (req, res) => {
  const { rows } = await pool.query("SELECT id, name, email FROM users WHERE id = $1", [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "user not found" });
  res.json(rows[0]);
});

// Liveness: the process is up. Readiness: it can reach its database.
app.get("/health", (req, res) => res.json({ status: "ok" }));
app.get("/ready", async (req, res) => {
  try {
    await pool.query("SELECT 1");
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
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  const server = app.listen(PORT, () => log("info", `listening on ${PORT}`));
  const shutdown = () => {
    log("info", "shutting down");
    server.close(() => pool.end().then(() => process.exit(0)));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

start();
