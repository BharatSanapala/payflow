// api-gateway: the single public entry point for the backend.
// - Verifies the JWT on protected routes and passes the user downstream (x-user-id, x-user-email)
// - Adds a request id (x-request-id) so one request can be traced across services
// - Routes /api/<service>/... to the right internal service
// Internal endpoints (/internal/...) of the services are never reachable through here.
const express = require("express");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const path = require("path");
const client = require("prom-client");

const PORT = Number(process.env.PORT || 8080);
const JWT_SECRET = process.env.JWT_SECRET;
const SERVICE = "api-gateway";
const ROUTES = {
  auth: { url: process.env.AUTH_SERVICE_URL || "http://localhost:4001", public: true, allow: ["/register", "/login"] },
  accounts: { url: process.env.ACCOUNT_SERVICE_URL || "http://localhost:4002", public: false, allow: ["/accounts/me"] },
  payments: { url: process.env.PAYMENT_SERVICE_URL || "http://localhost:4003", public: false, allow: ["/payments"] },
  notifications: { url: process.env.NOTIFICATION_SERVICE_URL || "http://localhost:4004", public: false, allow: ["/notifications"] },
};
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 5000);
// Optional: serve the frontend from the gateway for quick local runs.
// In Kubernetes the frontend runs as its own nginx container instead.
const FRONTEND_DIR = process.env.FRONTEND_DIR;

if (!JWT_SECRET) {
  console.error(JSON.stringify({ level: "fatal", service: SERVICE, msg: "JWT_SECRET must be set" }));
  process.exit(1);
}

const log = (level, msg, extra = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, service: SERVICE, msg, ...extra }));

client.collectDefaultMetrics();
const httpRequests = new client.Counter({ name: "http_requests_total", help: "HTTP requests", labelNames: ["method", "route", "status"] });
const httpDuration = new client.Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration",
  labelNames: ["method", "route", "status"],
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
});
const upstreamErrors = new client.Counter({ name: "gateway_upstream_errors_total", help: "Failed calls to upstream services", labelNames: ["service"] });

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "100kb" }));

app.use((req, res, next) => {
  req.id = req.get("x-request-id") || crypto.randomUUID();
  res.set("x-request-id", req.id);
  const end = httpDuration.startTimer();
  res.on("finish", () => {
    const route = req.routeLabel || (req.route ? req.route.path : "other");
    const labels = { method: req.method, route, status: res.statusCode };
    httpRequests.inc(labels);
    end(labels);
    if (route !== "/health" && route !== "/metrics") {
      log("info", "request", { method: req.method, path: req.originalUrl, status: res.statusCode, request_id: req.id });
    }
  });
  next();
});

app.get("/health", (req, res) => res.json({ status: "ok" }));
app.get("/ready", (req, res) => res.json({ status: "ready" }));
app.get("/metrics", async (req, res) => {
  res.set("Content-Type", client.register.contentType);
  res.end(await client.register.metrics());
});

app.all("/api/:service/*", async (req, res) => {
  const route = ROUTES[req.params.service];
  const subPath = "/" + req.params[0];
  req.routeLabel = `/api/${req.params.service}`;
  if (!route || !route.allow.some((p) => subPath === p || subPath.startsWith(p + "/"))) {
    return res.status(404).json({ error: "not found" });
  }

  const headers = { "content-type": "application/json", "x-request-id": req.id };
  if (!route.public) {
    const token = (req.get("authorization") || "").replace(/^Bearer /i, "");
    try {
      const claims = jwt.verify(token, JWT_SECRET);
      headers["x-user-id"] = claims.sub;
      headers["x-user-email"] = claims.email;
    } catch {
      return res.status(401).json({ error: "unauthorized" });
    }
  }
  if (req.get("idempotency-key")) headers["idempotency-key"] = req.get("idempotency-key");

  const qs = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "";
  try {
    const upstream = await fetch(route.url + subPath + qs, {
      method: req.method,
      headers,
      body: ["GET", "HEAD"].includes(req.method) ? undefined : JSON.stringify(req.body || {}),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const text = await upstream.text();
    res.status(upstream.status).type(upstream.headers.get("content-type") || "application/json").send(text);
  } catch (err) {
    upstreamErrors.inc({ service: req.params.service });
    log("error", "upstream call failed", { service: req.params.service, err: err.message, request_id: req.id });
    const timedOut = err.name === "TimeoutError";
    res.status(timedOut ? 504 : 502).json({ error: timedOut ? "upstream timeout" : "upstream unavailable" });
  }
});

if (FRONTEND_DIR) {
  app.use(express.static(path.resolve(FRONTEND_DIR)));
}

const server = app.listen(PORT, () => log("info", `listening on ${PORT}`));
const shutdown = () => {
  log("info", "shutting down");
  server.close(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
