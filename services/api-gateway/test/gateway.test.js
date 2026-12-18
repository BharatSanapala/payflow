// Starts the gateway on a random port (no other services needed) and checks routing and auth.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { spawn } = require("node:child_process");
const path = require("node:path");
const jwt = require("jsonwebtoken");

const PORT = 18080 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
let proc;

before(async () => {
  proc = spawn(process.execPath, [path.join(__dirname, "..", "src", "index.js")], {
    env: { ...process.env, PORT: String(PORT), JWT_SECRET: "test-secret", PAYMENT_SERVICE_URL: "http://127.0.0.1:1" },
    stdio: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${BASE}/health`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("gateway did not start");
});

after(() => proc && proc.kill());

test("health endpoint responds", async () => {
  const res = await fetch(`${BASE}/health`);
  assert.strictEqual(res.status, 200);
});

test("protected route without a token returns 401", async () => {
  const res = await fetch(`${BASE}/api/payments/payments`);
  assert.strictEqual(res.status, 401);
});

test("internal endpoints are not reachable through the gateway", async () => {
  const res = await fetch(`${BASE}/api/auth/internal/users/1`);
  assert.strictEqual(res.status, 404);
});

test("valid token with a down upstream returns 502, not a crash", async () => {
  const token = jwt.sign({ sub: "1", email: "a@b.c" }, "test-secret");
  const res = await fetch(`${BASE}/api/payments/payments`, { headers: { authorization: `Bearer ${token}` } });
  assert.strictEqual(res.status, 502);
});

test("metrics endpoint exposes request counters", async () => {
  const body = await (await fetch(`${BASE}/metrics`)).text();
  assert.match(body, /http_requests_total/);
});
