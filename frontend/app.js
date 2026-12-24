// PayFlow frontend. Talks only to the API gateway, always through relative /api/... paths,
// so the same files work locally and behind a Kubernetes Ingress.
const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem("token");
let user = JSON.parse(sessionStorage.getItem("user") || "null");
let registerMode = false;

async function api(path, options = {}) {
  const headers = { "content-type": "application/json", ...(options.headers || {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`/api${path}`, { ...options, headers });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401 && token) logout();
  if (!res.ok) throw new Error(body.error || body.detail || body.failure_reason || `Request failed (${res.status})`);
  return body;
}

function toast(msg, isError = false) {
  const t = $("toast");
  t.textContent = msg;
  t.className = isError ? "error" : "";
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 3500);
}

const money = (n) => `₹${Number(n).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`;

function render() {
  const loggedIn = Boolean(token);
  $("auth-view").hidden = loggedIn;
  $("app-view").hidden = !loggedIn;
  $("who").hidden = !loggedIn;
  if (loggedIn) {
    $("who-name").textContent = user ? user.name : "";
    refresh();
  }
}

async function refresh() {
  try {
    const [account, payments, notes] = await Promise.all([
      api("/accounts/accounts/me"),
      api("/payments/payments"),
      api("/notifications/notifications").catch(() => []),
    ]);
    $("balance").textContent = money(account.balance);
    $("payments").innerHTML = payments.length
      ? payments.map((p) => {
          const sent = p.direction === "SENT";
          const cls = p.status === "COMPLETED" ? "" : "failed";
          return `<li class="${cls}">${sent ? "To" : "From"} ${escapeHtml(sent ? p.to_email : p.from_email || "user #" + p.from_user_id)}:
            ${sent ? "−" : "+"}${money(p.amount)} <small>${p.status}${p.failure_reason ? " · " + escapeHtml(p.failure_reason) : ""}
            · ${new Date(p.created_at).toLocaleString()}</small></li>`;
        }).join("")
      : `<li class="muted">No payments yet</li>`;
    $("notifications").innerHTML = notes.length
      ? notes.map((n) => `<li>${escapeHtml(n.message)}<small>${new Date(n.at).toLocaleString()}</small></li>`).join("")
      : `<li class="muted">No notifications yet</li>`;
  } catch (err) {
    toast(err.message, true);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function logout() {
  token = null;
  user = null;
  sessionStorage.clear();
  render();
}

$("toggle-mode").addEventListener("click", () => {
  registerMode = !registerMode;
  $("name-row").hidden = !registerMode;
  $("auth-title").textContent = registerMode ? "Create account" : "Log in";
  $("auth-submit").textContent = registerMode ? "Create account" : "Log in";
  $("toggle-mode").textContent = registerMode ? "Have an account? Log in" : "New here? Create an account";
});

$("auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  try {
    const res = await api(registerMode ? "/auth/register" : "/auth/login", { method: "POST", body: JSON.stringify(data) });
    token = res.token;
    user = res.user;
    sessionStorage.setItem("token", token);
    sessionStorage.setItem("user", JSON.stringify(user));
    e.target.reset();
    render();
  } catch (err) {
    toast(err.message, true);
  }
});

$("pay-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  try {
    await api("/payments/payments", {
      method: "POST",
      headers: {
        "idempotency-key": crypto.randomUUID
         ? crypto.randomUUID()
         : Array.from(
         crypto.getRandomValues(new Uint8Array(16)),
         b => b.toString(16).padStart(2, "0")
         ).join("")
      },
      body: JSON.stringify({ ...data, amount: Number(data.amount) }),
    });
    toast("Payment sent");
    e.target.reset();
  } catch (err) {
    toast(err.message, true);
  }
  // Notifications arrive asynchronously through Redis; give the worker a moment.
  refresh();
  setTimeout(refresh, 1500);
});

$("logout").addEventListener("click", logout);

// Optional: the build pipeline can write the version into version.json.
fetch("version.json").then((r) => (r.ok ? r.json() : null)).then((v) => v && ($("version").textContent = v.version)).catch(() => {});

render();
