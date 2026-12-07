import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import {
  APP_ORIGIN, JPEG, MP4, PNG, approvedPost, bufferCreated, bufferRejected, call, delay, minutesFromNow, mockBuffer, read, setup,
} from "./helpers.js";

let buffer = null;
const useBuffer = handler => {
  buffer = mockBuffer(handler);
  return buffer;
};
afterEach(() => {
  buffer?.restore();
  buffer = null;
  mock.restoreAll();
});
// Simulated D1 failures are logged by the Worker; keep them out of the test output.
const quietConsole = () => mock.method(console, "error", () => {});
const targetsOf = (DB, postId) => DB.sqlite.prepare("SELECT channel_id, status, buffer_post_id, error_message FROM buffer_social_post_targets WHERE post_id = ? ORDER BY channel_id").all(postId);
const postStatus = (DB, postId) => DB.sqlite.prepare("SELECT status FROM buffer_social_posts WHERE id = ?").get(postId).status;

describe("happy path", () => {
  it("uploads media, drafts, approves and schedules a post through Buffer", async () => {
    const { env, R2 } = await setup();
    const mock = useBuffer(() => bufferCreated("bp-1"));
    const upload = await call(env, "POST", "/api/admin/media/upload", { token: "editor-token", bytes: JPEG, type: "image/jpeg" });
    assert.equal(upload.status, 201);
    assert.match(upload.body.url, /^https:\/\/media\.example\.test\/social\/[0-9a-f-]{36}\.jpg$/);
    assert.equal(R2.objects.size, 1);
    const scheduledFor = minutesFromNow(120);
    const postId = await approvedPost(env, { mediaAssetId: upload.body.id, scheduledFor });
    const published = await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish");
    assert.equal(published.status, 200);
    assert.equal(published.body.status, "queued");
    assert.deepEqual(published.body.results, [{ channelId: "ch-x", ok: true, bufferPostId: "bp-1" }]);
    const [request] = mock.createPosts();
    assert.equal(request.url, "https://api.buffer.com");
    assert.equal(request.headers.Authorization, "Bearer test-buffer-key");
    assert.deepEqual(request.payload.variables.input, {
      text: "Hello",
      channelId: "ch-x",
      schedulingType: "automatic",
      mode: "customScheduled",
      assets: [{ image: { url: upload.body.url } }],
      dueAt: new Date(scheduledFor).toISOString(),
    });
  });

  it("uses addToQueue and a video asset when there is no schedule and the media is video", async () => {
    const { env } = await setup();
    const mock = useBuffer(() => bufferCreated());
    const upload = await call(env, "POST", "/api/admin/media/upload", { bytes: MP4, type: "video/mp4" });
    const postId = await approvedPost(env, { mediaAssetId: upload.body.id });
    await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish");
    const input = mock.createPosts()[0].payload.variables.input;
    assert.equal(input.mode, "addToQueue");
    assert.equal("dueAt" in input, false);
    assert.deepEqual(input.assets, [{ video: { url: upload.body.url } }]);
  });
});

describe("finding 1: handler errors map to HTTP statuses", () => {
  it("returns 401 without a token", async () => {
    const { env } = await setup();
    const response = await call(env, "GET", "/api/admin/buffer/channels", { token: null });
    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Sign in required");
  });

  it("returns 403 for members and for editors on admin routes", async () => {
    const { env } = await setup();
    assert.equal((await call(env, "GET", "/api/admin/buffer/channels", { token: "member-token" })).status, 403);
    assert.equal((await call(env, "POST", "/api/admin/buffer/channels/sync", { token: "editor-token" })).status, 403);
    const created = await call(env, "POST", "/api/admin/social-posts", { token: "editor-token", json: { body: "Hi", channelIds: ["ch-x"] } });
    assert.equal((await call(env, "POST", "/api/admin/social-posts/" + created.body.id + "/approve", { token: "editor-token" })).status, 403);
    assert.equal((await call(env, "POST", "/api/admin/social-posts/" + created.body.id + "/publish", { token: "editor-token" })).status, 403);
  });

  it("returns 409 as JSON for a second approval", async () => {
    const { env } = await setup();
    const postId = await approvedPost(env);
    const again = await call(env, "POST", "/api/admin/social-posts/" + postId + "/approve");
    assert.equal(again.status, 409);
    assert.equal(again.body.error, "Only draft posts can be approved");
  });

  it("returns 404 for unknown routes", async () => {
    const { env } = await setup();
    assert.equal((await call(env, "GET", "/api/admin/nope")).status, 404);
    assert.equal((await call(env, "GET", "/somewhere")).status, 404);
  });
});

describe("finding 2: publish is claimed once", () => {
  it("sends one Buffer post per channel when two publish requests race", async () => {
    const { env, DB } = await setup();
    const mock = useBuffer(async () => {
      await delay(20);
      return bufferCreated();
    });
    const postId = await approvedPost(env, { channelIds: ["ch-x", "ch-fb"] });
    const responses = await Promise.all([1, 2].map(() => call(env, "POST", "/api/admin/social-posts/" + postId + "/publish")));
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
    assert.equal(mock.createPosts().length, 2);
    assert.equal(postStatus(DB, postId), "queued");
  });

  it("refuses to publish a queued post again", async () => {
    const { env } = await setup();
    const mock = useBuffer(() => bufferCreated());
    const postId = await approvedPost(env);
    assert.equal((await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish")).status, 200);
    assert.equal((await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish")).status, 409);
    assert.equal(mock.createPosts().length, 1);
  });

  it("does not resend a channel whose Buffer post was created but not recorded", async () => {
    const { env, DB } = await setup();
    const mock = useBuffer(() => bufferCreated("bp-unrecorded"));
    const postId = await approvedPost(env);
    const logged = quietConsole();
    DB.hooks.fail = (sql, args) => sql.startsWith("UPDATE buffer_social_post_targets SET status = ?") && args[0] === "queued";
    const first = await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish");
    DB.hooks.fail = null;
    assert.equal(first.status, 200);
    assert.equal(first.body.results[0].warning, "Created in Buffer but not saved in D1");
    assert.equal(logged.mock.callCount(), 1);
    assert.equal(targetsOf(DB, postId)[0].status, "publishing");
    assert.equal(postStatus(DB, postId), "failed");
    const second = await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish");
    assert.equal(second.status, 200);
    assert.match(second.body.results[0].error, /interrupted/);
    assert.equal(mock.createPosts().length, 1, "the interrupted channel was not posted again");
    assert.equal(targetsOf(DB, postId)[0].status, "failed");
  });

  it("lets a stale publishing claim be taken over, but not a fresh one", async () => {
    const { env, DB } = await setup();
    useBuffer(() => bufferCreated());
    const postId = await approvedPost(env);
    DB.sqlite.prepare("UPDATE buffer_social_posts SET status = 'publishing' WHERE id = ?").run(postId);
    assert.equal((await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish")).status, 409);
    DB.sqlite.prepare("UPDATE buffer_social_posts SET updated_at = datetime('now', '-11 minutes') WHERE id = ?").run(postId);
    const takeover = await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish");
    assert.equal(takeover.status, 200);
    assert.equal(takeover.body.status, "queued");
  });
});

describe("finding 3: session expiry is compared as time", () => {
  it("rejects a session that expired one minute ago", async () => {
    const { env, addSession } = await setup();
    await addSession("u-admin", "expired-token", minutesFromNow(-1));
    const response = await call(env, "GET", "/api/admin/buffer/channels", { token: "expired-token" });
    assert.equal(response.status, 401);
  });

  it("accepts a session that expires in one minute and rejects a revoked one", async () => {
    const { env, addSession } = await setup();
    await addSession("u-admin", "fresh-token", minutesFromNow(1));
    await addSession("u-admin", "revoked-token", minutesFromNow(60), new Date().toISOString());
    assert.equal((await call(env, "GET", "/api/admin/buffer/channels", { token: "fresh-token" })).status, 200);
    assert.equal((await call(env, "GET", "/api/admin/buffer/channels", { token: "revoked-token" })).status, 401);
  });

  it("reads the session from the auth_session cookie", async () => {
    const { env } = await setup();
    const response = await call(env, "GET", "/api/admin/buffer/channels", { token: null, headers: { Cookie: "theme=dark; auth_session=editor-token" } });
    assert.equal(response.status, 200);
  });
});

describe("finding 4: uploads accept only allowlisted media", () => {
  it("rejects SVG and stores nothing", async () => {
    const { env, R2 } = await setup();
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const response = await call(env, "POST", "/api/admin/media/upload", { bytes: svg, type: "image/svg+xml" });
    assert.equal(response.status, 415);
    assert.equal(R2.objects.size, 0);
  });

  it("rejects content that does not match the declared type", async () => {
    const { env, R2 } = await setup();
    const response = await call(env, "POST", "/api/admin/media/upload", { bytes: JPEG, type: "image/png" });
    assert.equal(response.status, 415);
    assert.equal(R2.objects.size, 0);
  });

  it("stores a PNG with a fixed extension and content type, ignoring MIME parameters", async () => {
    const { env, R2 } = await setup();
    const response = await call(env, "POST", "/api/admin/media/upload", { bytes: PNG, type: "image/PNG; charset=binary" });
    assert.equal(response.status, 201);
    const [[key, object]] = [...R2.objects];
    assert.match(key, /^social\/[0-9a-f-]{36}\.png$/);
    assert.deepEqual(object.options, { httpMetadata: { contentType: "image/png" } });
    assert.equal(response.body.sizeBytes, PNG.byteLength);
  });

  it("rejects uploads over MAX_MEDIA_BYTES and uploads without Content-Length", async () => {
    const { env, R2 } = await setup({ env: { MAX_MEDIA_BYTES: "8" } });
    assert.equal((await call(env, "POST", "/api/admin/media/upload", { bytes: PNG, type: "image/png" })).status, 413);
    assert.equal((await call(env, "POST", "/api/admin/media/upload", { bytes: PNG, type: "image/png", contentLength: false })).status, 411);
    assert.equal(R2.objects.size, 0);
  });
});

describe("finding 5: state-changing requests must come from APP_ORIGIN", () => {
  const draft = { body: "Hi", channelIds: ["ch-x"] };

  it("refuses a foreign Origin", async () => {
    const { env } = await setup();
    const response = await call(env, "POST", "/api/admin/social-posts", { json: draft, headers: { Origin: "https://media.example.test" } });
    assert.equal(response.status, 403);
    assert.equal(response.body.error, "Origin not allowed");
  });

  it("refuses same-site and cross-site browser requests", async () => {
    const { env } = await setup();
    for (const site of ["same-site", "cross-site"]) {
      const response = await call(env, "POST", "/api/admin/social-posts", { json: draft, headers: { "Sec-Fetch-Site": site } });
      assert.equal(response.status, 403, site);
    }
  });

  it("allows same-origin browser requests and API clients without browser headers", async () => {
    const { env } = await setup();
    const browser = await call(env, "POST", "/api/admin/social-posts", { json: draft, headers: { Origin: APP_ORIGIN, "Sec-Fetch-Site": "same-origin" } });
    assert.equal(browser.status, 201);
    assert.equal((await call(env, "POST", "/api/admin/social-posts", { json: draft })).status, 201);
  });
});

describe("finding 6: failed channels can be retried", () => {
  it("retries only the failed channels and then marks the post queued", async () => {
    const { env, DB } = await setup();
    let failFacebook = true;
    const mock = useBuffer(payload => (failFacebook && payload.variables.input.channelId === "ch-fb" ? bufferRejected("Channel disconnected") : bufferCreated()));
    const postId = await approvedPost(env, { channelIds: ["ch-x", "ch-fb"] });
    const first = await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish");
    assert.equal(first.body.status, "failed");
    assert.deepEqual(targetsOf(DB, postId).map(target => [target.channel_id, target.status, target.error_message]), [
      ["ch-fb", "failed", "Channel disconnected"],
      ["ch-x", "queued", null],
    ]);
    failFacebook = false;
    const retry = await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish");
    assert.equal(retry.status, 200);
    assert.equal(retry.body.status, "queued");
    assert.deepEqual(retry.body.results.map(result => result.channelId), ["ch-fb"]);
    assert.equal(mock.createPosts().filter(item => item.payload.variables.input.channelId === "ch-x").length, 1);
  });

  it("stops at a Buffer rate limit, passes Retry-After on, and leaves the rest for a retry", async () => {
    const { env, DB } = await setup();
    let limited = true;
    useBuffer(() => (limited
      ? Response.json({ errors: [{ message: "Too many requests", extensions: { code: "RATE_LIMIT_EXCEEDED", window: "15m" } }] }, { status: 429, headers: { "Retry-After": "120" } })
      : bufferCreated()));
    const postId = await approvedPost(env, { channelIds: ["ch-x", "ch-fb"] });
    const first = await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish");
    assert.equal(first.status, 200);
    assert.equal(first.body.rateLimited, true);
    assert.equal(first.headers.get("Retry-After"), "120");
    assert.equal(first.body.results.length, 1);
    assert.deepEqual(targetsOf(DB, postId).map(target => target.status).sort(), ["failed", "pending"]);
    limited = false;
    const retry = await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish");
    assert.equal(retry.body.status, "queued");
  });
});

describe("finding 7: channel service drives Buffer metadata", () => {
  it("stores the service from channel sync", async () => {
    const { env } = await setup();
    const mock = useBuffer(() => Response.json({ data: { channels: [{ id: "ch-new", name: "New page", service: "facebook" }] } }));
    const synced = await call(env, "POST", "/api/admin/buffer/channels/sync");
    assert.equal(synced.status, 200);
    assert.match(mock.calls[0].payload.query, /\{ id name service \}/);
    assert.deepEqual(mock.calls[0].payload.variables, { organizationId: "org-test" });
    const listed = await call(env, "GET", "/api/admin/buffer/channels");
    assert.deepEqual(listed.body.channels.find(channel => channel.id === "ch-new").service, "facebook");
  });

  it("handles a Buffer account with no channels", async () => {
    const { env } = await setup();
    useBuffer(() => Response.json({ data: { channels: [] } }));
    const synced = await call(env, "POST", "/api/admin/buffer/channels/sync");
    assert.equal(synced.status, 200);
    assert.deepEqual(synced.body.channels, []);
  });

  it("adds Facebook and Instagram metadata and none for other services", async () => {
    const { env } = await setup();
    const mock = useBuffer(() => bufferCreated());
    const postId = await approvedPost(env, { channelIds: ["ch-x", "ch-fb", "ch-ig"] });
    await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish");
    const byChannel = Object.fromEntries(mock.createPosts().map(item => [item.payload.variables.input.channelId, item.payload.variables.input.metadata]));
    assert.deepEqual(byChannel["ch-fb"], { facebook: { type: "post", annotations: [] } });
    assert.deepEqual(byChannel["ch-ig"], { instagram: { type: "post", shouldShareToFeed: true } });
    assert.equal(byChannel["ch-x"], undefined);
  });
});

describe("finding 8: installs beside older unprefixed tables", () => {
  it("applies and works in a database that already has the legacy schema", async () => {
    const { env, DB } = await setup({ beforeMigration: [read("./fixtures/legacy-schema.sql")] });
    useBuffer(() => bufferCreated());
    const postId = await approvedPost(env);
    const published = await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish");
    assert.equal(published.body.status, "queued");
    assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS n FROM social_posts").get().n, 1, "legacy rows untouched");
    assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS n FROM buffer_channels").get().n, 1, "legacy rows untouched");
  });

  it("uses table and migration names that do not overlap the legacy ones", () => {
    const files = readdirSync(new URL("../migrations/", import.meta.url));
    assert.deepEqual(files, ["0001_buffer_social_operations.sql"]);
    const tables = [...read("../migrations/0001_buffer_social_operations.sql").matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map(match => match[1]);
    assert.ok(tables.length === 5 && tables.every(name => name.startsWith("buffer_social_")), tables.join(", "));
  });
});

describe("finding 9: invalid input returns 400", () => {
  const create = (env, json) => call(env, "POST", "/api/admin/social-posts", { json });

  it("rejects bad, past and non-string scheduledFor values", async () => {
    const { env } = await setup();
    for (const scheduledFor of ["not a date", minutesFromNow(-5), 1_900_000_000_000]) {
      const response = await create(env, { body: "Hi", channelIds: ["ch-x"], scheduledFor });
      assert.equal(response.status, 400, String(scheduledFor));
    }
  });

  it("rejects an unknown mediaAssetId", async () => {
    const { env } = await setup();
    const response = await create(env, { body: "Hi", channelIds: ["ch-x"], mediaAssetId: "missing" });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "mediaAssetId does not match an uploaded file");
  });

  it("dedupes channelIds and caps them at 25", async () => {
    const { env, DB } = await setup();
    const deduped = await create(env, { body: "Hi", channelIds: ["ch-x", "ch-x"] });
    assert.equal(deduped.status, 201);
    assert.equal(targetsOf(DB, deduped.body.id).length, 1);
    const tooMany = await create(env, { body: "Hi", channelIds: Array.from({ length: 101 }, (_, index) => "ch-" + index) });
    assert.equal(tooMany.status, 400);
  });

  it("rejects malformed bodies and unsynced channels", async () => {
    const { env } = await setup();
    assert.equal((await create(env, "{not json")).status, 400);
    assert.equal((await create(env, { body: "Hi", channelIds: "ch-x" })).status, 400);
    assert.equal((await create(env, { body: "Hi", channelIds: [42] })).status, 400);
    assert.equal((await create(env, { body: " ", channelIds: ["ch-x"] })).status, 400);
    assert.equal((await create(env, { body: "Hi", channelIds: ["ch-unknown"] })).status, 400);
  });

  it("refuses to publish once the scheduled time has passed", async () => {
    const { env, DB } = await setup();
    const mock = useBuffer(() => bufferCreated());
    const postId = await approvedPost(env, { scheduledFor: minutesFromNow(30) });
    DB.sqlite.prepare("UPDATE buffer_social_posts SET scheduled_for = ? WHERE id = ?").run(minutesFromNow(-1), postId);
    assert.equal((await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish")).status, 409);
    assert.equal(mock.calls.length, 0);
  });
});

describe("finding 10: configuration is checked before side effects", () => {
  it("reports a complete configuration on /health", async () => {
    const { env } = await setup();
    const response = await call(env, "GET", "/health", { token: null });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { ok: true, missing: [] });
  });

  it("lists missing, placeholder and malformed settings on /health", async () => {
    const { env } = await setup({ env: { BUFFER_API_KEY: undefined, BUFFER_ORGANIZATION_ID: "replace-with-buffer-organization-id", PUBLIC_MEDIA_BASE_URL: "media.example.test" } });
    const response = await call(env, "GET", "/health", { token: null });
    assert.equal(response.status, 503);
    assert.deepEqual(response.body.missing, ["BUFFER_API_KEY", "BUFFER_ORGANIZATION_ID", "PUBLIC_MEDIA_BASE_URL (not an http(s) URL)"]);
  });

  it("returns 503 before writing to R2 when PUBLIC_MEDIA_BASE_URL is missing", async () => {
    const { env, R2 } = await setup({ env: { PUBLIC_MEDIA_BASE_URL: undefined } });
    const response = await call(env, "POST", "/api/admin/media/upload", { bytes: PNG, type: "image/png" });
    assert.equal(response.status, 503);
    assert.match(response.body.error, /PUBLIC_MEDIA_BASE_URL/);
    assert.equal(R2.objects.size, 0);
  });

  it("does not call Buffer without an API key", async () => {
    const { env } = await setup({ env: { BUFFER_API_KEY: "" } });
    const mock = useBuffer(() => bufferCreated());
    assert.equal((await call(env, "POST", "/api/admin/buffer/channels/sync")).status, 503);
    assert.equal(mock.calls.length, 0);
  });

  it("removes the R2 object when the D1 insert fails", async () => {
    const { env, DB, R2 } = await setup();
    quietConsole();
    DB.hooks.fail = sql => sql.startsWith("INSERT INTO buffer_social_media");
    const response = await call(env, "POST", "/api/admin/media/upload", { bytes: PNG, type: "image/png" });
    assert.equal(response.status, 500);
    assert.equal(R2.objects.size, 0);
  });
});

describe("finding 11: Buffer failures are bounded and classified", () => {
  it("returns 502 for a non-JSON Buffer error page", async () => {
    const { env } = await setup();
    useBuffer(() => new Response("<html>502 Bad Gateway</html>", { status: 502 }));
    const response = await call(env, "POST", "/api/admin/buffer/channels/sync");
    assert.equal(response.status, 502);
    assert.equal(response.body.error, "Buffer request failed with HTTP 502");
  });

  it("returns 502 with the GraphQL error message", async () => {
    const { env } = await setup();
    useBuffer(() => Response.json({ errors: [{ message: "Invalid organization" }] }));
    const response = await call(env, "POST", "/api/admin/buffer/channels/sync");
    assert.equal(response.status, 502);
    assert.equal(response.body.error, "Invalid organization");
  });

  it("times out a hung Buffer request with 504", { timeout: 2_000 }, async () => {
    const { env } = await setup({ env: { BUFFER_TIMEOUT_MS: "50" } });
    useBuffer(() => new Promise(() => {}));
    const started = Date.now();
    const response = await call(env, "POST", "/api/admin/buffer/channels/sync");
    assert.equal(response.status, 504);
    assert.ok(Date.now() - started < 2_000);
  });

  it("returns 503 with Retry-After when Buffer rate-limits a sync", async () => {
    const { env } = await setup();
    useBuffer(() => Response.json({ errors: [{ message: "Too many requests", extensions: { code: "RATE_LIMIT_EXCEEDED" } }] }, { status: 429, headers: { "Retry-After": "60" } }));
    const response = await call(env, "POST", "/api/admin/buffer/channels/sync");
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Retry-After"), "60");
    assert.equal(response.body.rateLimited, true);
  });
});

describe("finding 12: read routes", () => {
  it("lists posts with an optional status filter", async () => {
    const { env } = await setup();
    const approvedId = await approvedPost(env, { title: "Approved one" });
    await call(env, "POST", "/api/admin/social-posts", { token: "editor-token", json: { body: "Draft", channelIds: ["ch-x", "ch-fb"] } });
    const all = await call(env, "GET", "/api/admin/social-posts", { token: "editor-token" });
    assert.equal(all.status, 200);
    assert.equal(all.body.posts.length, 2);
    const drafts = await call(env, "GET", "/api/admin/social-posts?status=draft", { token: "editor-token" });
    assert.deepEqual(drafts.body.posts.map(post => [post.status, post.channelCount, post.queuedCount]), [["draft", 2, 0]]);
    const approved = await call(env, "GET", "/api/admin/social-posts?status=approved");
    assert.deepEqual(approved.body.posts.map(post => post.id), [approvedId]);
    assert.equal((await call(env, "GET", "/api/admin/social-posts?status=bogus")).status, 400);
    assert.equal((await call(env, "GET", "/api/admin/social-posts", { token: "member-token" })).status, 403);
  });

  it("returns one post with its channels and publish log", async () => {
    const { env } = await setup();
    useBuffer(() => bufferCreated("bp-9"));
    const postId = await approvedPost(env);
    await call(env, "POST", "/api/admin/social-posts/" + postId + "/publish");
    const detail = await call(env, "GET", "/api/admin/social-posts/" + postId, { token: "editor-token" });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.post.status, "queued");
    assert.deepEqual(detail.body.targets.map(target => [target.channelId, target.service, target.status, target.bufferPostId]), [["ch-x", "twitter", "queued", "bp-9"]]);
    assert.equal(detail.body.logs[0].response.post.id, "bp-9");
    assert.equal((await call(env, "GET", "/api/admin/social-posts/" + crypto.randomUUID())).status, 404);
  });

  it("lists uploaded media", async () => {
    const { env } = await setup();
    const upload = await call(env, "POST", "/api/admin/media/upload", { bytes: PNG, type: "image/png" });
    const listed = await call(env, "GET", "/api/admin/media", { token: "editor-token" });
    assert.deepEqual(listed.body.media.map(item => [item.id, item.contentType]), [[upload.body.id, "image/png"]]);
  });
});

describe("portability: no real IDs in config", () => {
  it("keeps every Cloudflare resource in wrangler.jsonc as a placeholder", () => {
    const config = JSON.parse(read("../wrangler.jsonc").replace(/^\s*\/\/.*$/gm, ""));
    assert.match(config.name, /^replace-with-/);
    assert.equal(config.account_id, undefined);
    for (const database of config.d1_databases) {
      assert.match(database.database_id, /^replace-with-/);
      assert.match(database.database_name, /^replace-with-/);
    }
    for (const bucket of config.r2_buckets) assert.match(bucket.bucket_name, /^replace-with-/);
    for (const route of config.routes) {
      assert.match(route.pattern, /^replace-with-/);
      assert.match(route.zone_name, /^replace-with-/);
    }
    assert.match(config.vars.BUFFER_ORGANIZATION_ID, /^replace-with-/);
    assert.match(config.vars.PUBLIC_MEDIA_BASE_URL, /^replace-with-/);
  });

  it("contains no 32-character hex IDs in code or config", () => {
    for (const file of ["../wrangler.jsonc", "../src/index.js", "../migrations/0001_buffer_social_operations.sql", "../package.json"]) {
      assert.doesNotMatch(read(file), /\b[0-9a-f]{32}\b/i, file);
    }
  });
});
