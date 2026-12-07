import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import { createD1, createR2 } from "./d1-shim.js";

export const read = relativePath => readFileSync(new URL(relativePath, import.meta.url), "utf8");
export const MIGRATION = "../migrations/0001_buffer_social_operations.sql";
export const APP_ORIGIN = "https://app.example.test";
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
export const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
export const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
export const minutesFromNow = minutes => new Date(Date.now() + minutes * 60_000).toISOString();

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function setup({ env: overrides = {}, beforeMigration = [] } = {}) {
  const DB = createD1(read("./fixtures/auth-schema.sql"), ...beforeMigration, read(MIGRATION));
  const R2 = createR2();
  const env = {
    DB,
    MEDIA_BUCKET: R2,
    APP_ORIGIN,
    BUFFER_API_KEY: "test-buffer-key",
    BUFFER_ORGANIZATION_ID: "org-test",
    PUBLIC_MEDIA_BASE_URL: "https://media.example.test",
    MAX_MEDIA_BYTES: "1048576",
    BUFFER_TIMEOUT_MS: "200",
    ...overrides,
  };
  const addSession = async (userId, token, expiresAt, revokedAt = null) => DB.sqlite
    .prepare("INSERT INTO auth_sessions (id, user_id, token_hash, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?)")
    .run(crypto.randomUUID(), userId, await sha256(token), expiresAt, revokedAt);
  for (const role of ["admin", "editor", "member"]) {
    DB.sqlite.prepare("INSERT INTO auth_users (id, email, role) VALUES (?, ?, ?)").run("u-" + role, role + "@example.test", role);
    await addSession("u-" + role, role + "-token", minutesFromNow(60));
  }
  DB.sqlite.prepare("INSERT INTO buffer_social_channels (id, name, service) VALUES ('ch-x', 'X account', 'twitter'), ('ch-fb', 'Facebook page', 'facebook'), ('ch-ig', 'Instagram account', 'instagram')").run();
  return { env, DB, R2, addSession };
}

// Sends a request to the Worker. Pass json for a JSON body, bytes + type for an upload.
export async function call(env, method, path, { token = "admin-token", json, bytes, type, headers = {}, contentLength = true } = {}) {
  const requestHeaders = { ...(token ? { Authorization: "Bearer " + token } : {}), ...headers };
  let body;
  if (json !== undefined) {
    body = typeof json === "string" ? json : JSON.stringify(json);
    requestHeaders["Content-Type"] = "application/json";
  }
  if (bytes) {
    body = bytes;
    requestHeaders["Content-Type"] = type;
    if (contentLength) requestHeaders["Content-Length"] = String(bytes.byteLength);
  }
  const response = await worker.fetch(new Request(APP_ORIGIN + path, { method, headers: requestHeaders, body }), env);
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, headers: response.headers, body: data };
}

// Replaces global fetch with a Buffer stand-in. handler(payload) returns a Response
// (or a promise of one). The mock honors the request's AbortSignal like real fetch.
export function mockBuffer(handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    const payload = JSON.parse(init.body);
    calls.push({ url: String(url), headers: init.headers, payload });
    init.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    Promise.resolve().then(() => handler(payload, calls.length)).then(resolve, reject);
  });
  return {
    calls,
    createPosts: () => calls.filter(item => item.payload.query.includes("createPost")),
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

export const bufferCreated = (postId = "buffer-post-" + crypto.randomUUID()) => Response.json({ data: { createPost: { post: { id: postId, dueAt: null, status: "buffer" } } } });
export const bufferRejected = message => Response.json({ data: { createPost: { message } } });
export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function approvedPost(env, body = {}) {
  const created = await call(env, "POST", "/api/admin/social-posts", { token: "editor-token", json: { body: "Hello", channelIds: ["ch-x"], ...body } });
  if (created.status !== 201) throw new Error("create failed: " + JSON.stringify(created.body));
  const approved = await call(env, "POST", "/api/admin/social-posts/" + created.body.id + "/approve");
  if (approved.status !== 200) throw new Error("approve failed: " + JSON.stringify(approved.body));
  return created.body.id;
}
