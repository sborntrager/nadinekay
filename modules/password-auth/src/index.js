// Password sign-up and sign-in for allowlisted staff accounts.
// Sessions are written to the same auth_sessions table and cookie as the
// magic-link module, so every existing admin API keeps working unchanged.
//
// Routes:
//   POST /api/auth/password/register  { email, password, confirmPassword }
//   POST /api/auth/password/login     { email, password }
//
// Config:
//   ADMIN_EMAILS              comma-separated allowlist (secret; required)
//   PASSWORD_HASH_ITERATIONS  PBKDF2 rounds for new hashes (default 10000).
//                             The free Workers plan allows ~10 ms CPU per
//                             request; raise this on a paid plan. Older hashes
//                             are upgraded automatically at the next sign-in.

const encoder = new TextEncoder();
const MIN_PASSWORD = 12;
const MAX_PASSWORD = 256;
const FAILS_PER_EMAIL = 5;
const FAILS_PER_IP = 20;
const REGISTRATIONS_PER_IP = 10;
const WINDOW = "-15 minutes";

const json = (body, status = 200, headers = {}) => Response.json(body, {
  status,
  headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers },
});
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const id = () => crypto.randomUUID();
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
const token = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const b64 = bytes => btoa(String.fromCharCode(...bytes));
const unb64 = text => Uint8Array.from(atob(text), char => char.charCodeAt(0));
const future = ms => new Date(Date.now() + ms).toISOString();

async function sha256(value) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}
function origin(env) {
  return new URL(env.APP_ORIGIN).origin;
}
function iterations(env) {
  const value = Number(env.PASSWORD_HASH_ITERATIONS || 10000);
  return Number.isInteger(value) && value >= 10000 && value <= 100000 ? value : 10000;
}
function adminEmails(env) {
  return new Set(String(env.ADMIN_EMAILS || "").split(",").map(email => email.trim().toLowerCase()).filter(Boolean));
}
function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS auth_passwords (" +
    "user_id TEXT PRIMARY KEY REFERENCES auth_users(id) ON DELETE CASCADE, " +
    "password_hash TEXT NOT NULL, " +
    "created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, " +
    "updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)"
  ).run();
  schemaReady = true;
}

async function derive(password, salt, rounds) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: rounds }, key, 256));
}
async function hashPassword(password, rounds) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return "pbkdf2_sha256$" + rounds + "$" + b64(salt) + "$" + b64(await derive(password, salt, rounds));
}
function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
async function verifyPassword(password, stored) {
  const [scheme, rounds, salt, expected] = String(stored || "").split("$");
  if (scheme !== "pbkdf2_sha256" || !rounds || !salt || !expected) return { ok: false };
  const actual = await derive(password, unb64(salt), Number(rounds));
  return { ok: sameBytes(actual, unb64(expected)), rounds: Number(rounds) };
}
// Spend the same work on unknown accounts so response timing does not reveal them.
const DUMMY_SALT = new Uint8Array(16);
async function burn(env, password) {
  await derive(password || "x", DUMMY_SALT, iterations(env));
}

function sessionCookie(env, value, maxAge) {
  const secure = origin(env).startsWith("https://") ? "; Secure" : "";
  return "auth_session=" + value + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=" + maxAge + secure;
}
async function startSession(env, userId, event) {
  const raw = token();
  const days = Number(env.SESSION_TTL_DAYS || 30);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)").bind(id(), userId, await sha256(raw), future(days * 86_400_000)),
    env.DB.prepare("UPDATE auth_users SET last_login_at = CURRENT_TIMESTAMP WHERE id = ?").bind(userId),
    env.DB.prepare("INSERT INTO auth_audit_events (id, user_id, event_type) VALUES (?, ?, ?)").bind(id(), userId, event),
  ]);
  return { "Set-Cookie": sessionCookie(env, raw, days * 86_400) };
}

async function recentCount(env, key) {
  return Number(await env.DB.prepare("SELECT COUNT(*) AS count FROM auth_request_log WHERE email_hash = ? AND requested_at > datetime('now', ?)")
    .bind(await sha256(key), WINDOW).first("count"));
}
async function record(env, key) {
  await env.DB.prepare("INSERT INTO auth_request_log (id, email_hash) VALUES (?, ?)").bind(id(), await sha256(key)).run();
}

async function readRequest(request, env) {
  const missing = [];
  if (!env.DB || typeof env.DB.prepare !== "function") missing.push("DB");
  if (!env.APP_ORIGIN) missing.push("APP_ORIGIN");
  if (!adminEmails(env).size) missing.push("ADMIN_EMAILS");
  if (missing.length) throw new HttpError(503, "Admin sign-in is not configured: missing " + missing.join(", "));
  if (request.headers.get("Origin") !== origin(env)) throw new HttpError(403, "Origin not allowed");
  const body = await request.json().catch(() => ({}));
  await ensureSchema(env);
  return {
    email: String(body.email || "").trim().toLowerCase(),
    password: typeof body.password === "string" ? body.password : "",
    confirmPassword: typeof body.confirmPassword === "string" ? body.confirmPassword : "",
  };
}

async function register(request, env) {
  const { email, password, confirmPassword } = await readRequest(request, env);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "Enter a valid email address");
  const ipKey = "pw-register:ip:" + clientIp(request);
  if (await recentCount(env, ipKey) >= REGISTRATIONS_PER_IP) throw new HttpError(429, "Too many attempts. Please wait 15 minutes and try again.");
  await record(env, ipKey);
  if (!adminEmails(env).has(email)) throw new HttpError(403, "This email address is not approved for an admin account.");
  if (password.length < MIN_PASSWORD) throw new HttpError(400, "Use a password with at least " + MIN_PASSWORD + " characters.");
  if (password.length > MAX_PASSWORD) throw new HttpError(400, "That password is too long.");
  if (password !== confirmPassword) throw new HttpError(400, "The two passwords do not match.");

  let user = await env.DB.prepare("SELECT id FROM auth_users WHERE email = ?").bind(email).first();
  if (!user) {
    user = { id: id() };
    await env.DB.prepare("INSERT INTO auth_users (id, email, role) VALUES (?, ?, 'admin') ON CONFLICT(email) DO NOTHING").bind(user.id, email).run();
    user = await env.DB.prepare("SELECT id FROM auth_users WHERE email = ?").bind(email).first();
  }
  const stored = await env.DB.prepare("INSERT INTO auth_passwords (user_id, password_hash) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING")
    .bind(user.id, await hashPassword(password, iterations(env))).run();
  if (stored.meta.changes !== 1) throw new HttpError(409, "An account already exists for this email. Sign in instead.");
  await env.DB.prepare("UPDATE auth_users SET role = 'admin' WHERE id = ?").bind(user.id).run();
  const headers = await startSession(env, user.id, "password_registered");
  return json({ ok: true }, 200, headers);
}

async function login(request, env) {
  const { email, password } = await readRequest(request, env);
  const emailKey = "pw-fail:email:" + email;
  const ipKey = "pw-fail:ip:" + clientIp(request);
  if (await recentCount(env, emailKey) >= FAILS_PER_EMAIL || await recentCount(env, ipKey) >= FAILS_PER_IP) {
    throw new HttpError(429, "Too many failed attempts. Please wait 15 minutes and try again.");
  }
  const account = adminEmails(env).has(email)
    ? await env.DB.prepare("SELECT u.id, p.password_hash FROM auth_users u JOIN auth_passwords p ON p.user_id = u.id WHERE u.email = ?").bind(email).first()
    : null;
  const result = account ? await verifyPassword(password, account.password_hash) : (await burn(env, password), { ok: false });
  if (!result.ok) {
    await Promise.all([record(env, emailKey), record(env, ipKey)]);
    throw new HttpError(401, "Incorrect email or password.");
  }
  if (result.rounds < iterations(env)) {
    await env.DB.prepare("UPDATE auth_passwords SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?")
      .bind(await hashPassword(password, iterations(env)), account.id).run();
  }
  const headers = await startSession(env, account.id, "password_login");
  return json({ ok: true }, 200, headers);
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    try {
      if (request.method === "POST" && path === "/api/auth/password/register") return await register(request, env);
      if (request.method === "POST" && path === "/api/auth/password/login") return await login(request, env);
      return json({ error: "Not found" }, 404);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      console.error(error);
      return json({ error: "Unexpected sign-in error" }, 500);
    }
  },
};
