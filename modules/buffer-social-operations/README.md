# Buffer social operations

Protected social publishing backend for Buffer, running as a Cloudflare Worker. Editors
upload media and write multi-channel drafts. Admins approve them and publish or schedule
them through Buffer's GraphQL API. Each channel has its own status, Buffer post ID, error
and publish log.

Status: in progress (version 0.2.0). The behavior below passes the module's unit tests
(`npm test`). Those tests run on a D1 stand-in, not on Cloudflare, so you must still run
the live checks in [Before production](#before-production).

## Dependencies

- `cloudflare-magic-link-auth`: its `auth_users` and `auth_sessions` tables must be in the
  **same D1 database**. This module reads them to check the caller's session and role.
  It accepts the auth module's `auth_session` cookie or an `Authorization: Bearer` token.
- A Buffer account with an API key, and a Buffer organization that has connected channels.
- Node.js 22.13 or later to run the tests. The tests need no npm packages.

## Cloudflare bindings

| Binding | Type | Purpose |
|---|---|---|
| `DB` | D1 | Shared project database. It holds the auth tables and this module's tables. |
| `MEDIA_BUCKET` | R2 | Stores uploaded media. Buffer fetches media from this bucket's public custom domain. |

## Configuration

Plain variables go in `wrangler.jsonc` under `vars`. The only secret is `BUFFER_API_KEY`.

| Name | Kind | Required | Meaning |
|---|---|---|---|
| `APP_ORIGIN` | var | yes | Exact origin of the admin UI, for example `https://www.example.com`. POST requests from any other origin are refused. |
| `BUFFER_API_KEY` | **secret** | yes | Buffer API key. Never put it in `wrangler.jsonc`, in code, or in git. |
| `BUFFER_ORGANIZATION_ID` | var | yes | The Buffer organization whose channels are synced. |
| `PUBLIC_MEDIA_BASE_URL` | var | yes | Public `https://` base URL of the R2 custom domain, for example `https://media.example.com`. |
| `MAX_MEDIA_BYTES` | var | no | Upload size limit in bytes. The default is `10485760` (10 MB). Uploads are buffered in memory, so keep this at or below about 50 MB. |
| `BUFFER_TIMEOUT_MS` | var | no | Timeout for each Buffer request. The default is `10000`. |

A value that is empty, missing, or still starts with `replace-with-` counts as not set.
While any required value is not set, `GET /health` returns `503` with the list of missing
names, and every `/api/admin/*` route returns `503` before it reads or writes anything.

## Setup

Run these commands from the host project, signed in to **the project's own Cloudflare
account**. Before you create anything, run `npx wrangler whoami` and confirm that it shows
the account you intend to use. If Wrangler is signed in to a different account, use a
scoped `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for the target account. See
`CLOUDFLARE_ACCOUNT_TRANSFER_PLAYBOOK.md` in the module library.

1. **Copy the module.** Copy this folder into the project, for example to
   `workers/buffer-social`. In `wrangler.jsonc`, replace every `replace-with-...` value.
2. **Use the shared D1 database.** If the project has no database yet, create it:
   `npx wrangler d1 create <project-db>`. Put the same `database_name` and `database_id`
   in this module's `wrangler.jsonc` and in the auth module's `wrangler.jsonc`.
3. **Create the media bucket:** `npx wrangler r2 bucket create <project-media>`. Put the
   name in `r2_buckets[0].bucket_name`.
4. **Give the bucket a public custom domain.** In the dashboard, open R2, then the bucket,
   then Settings, then Custom Domains, then Connect Domain (for example `media.example.com`).
   The domain must be a zone in the same account. Put `https://media.example.com` in
   `PUBLIC_MEDIA_BASE_URL`. Do not use the `r2.dev` URL in production, because it is
   rate-limited. Prefer a host on a different registrable domain from the admin UI. A
   sibling subdomain also works, because uploads are limited to safe image and video types.
5. **Get the Buffer credentials.**
   - Create an API key at https://publish.buffer.com/settings/api. Store it as a secret:
     `npx wrangler secret put BUFFER_API_KEY`.
   - Find the organization ID. Send this query to `https://api.buffer.com` with the
     header `Authorization: Bearer <key>`:
     `query { account { organizations { id name } } }`. Put the `id` in
     `BUFFER_ORGANIZATION_ID`.
6. **Apply the migrations,** auth first. Run `npm run migrate:remote` (that is,
   `wrangler d1 migrations apply DB --remote`) in the auth module's folder, then in this
   folder. Wrangler records each applied file name in the shared `d1_migrations` table,
   so running the command again applies only new files.
7. **Route the Worker on the admin UI's origin.** Set `routes` to the app host, for example
   `www.example.com/api/admin/buffer/*`, `www.example.com/api/admin/media*` and
   `www.example.com/api/admin/social-posts*`, with `zone_name` set to the zone. The auth
   cookie is host-only, so the browser sends it only to that origin. This module sends no
   CORS headers on purpose: cross-origin browser calls are not supported. Set `APP_ORIGIN`
   to the same origin.
8. **Deploy and check.** Run `npx wrangler deploy`. Then call `GET /health` on the
   `workers.dev` URL or in `wrangler dev`, and confirm it returns `{"ok":true,"missing":[]}`.
   After that, set `"workers_dev": false` (see the known limitations).

### Local development

- Put the secret in `.dev.vars` (`BUFFER_API_KEY=...`) and add `.dev.vars*` and
  `.wrangler/` to the host project's `.gitignore`.
- Local D1 state is stored per folder. Share it between the auth module and this module by
  using the same persistence folder for both. Run
  `npx wrangler d1 migrations apply DB --local --persist-to ../.wrangler-state` in each
  module folder, then `npx wrangler dev --persist-to ../.wrangler-state`.
- In Astro, proxy the API paths to `wrangler dev` so the browser sees one origin, for
  example `vite.server.proxy` entries for `/api/admin/buffer`, `/api/admin/media` and
  `/api/admin/social-posts` pointing to `http://localhost:8787`. Keep `APP_ORIGIN` set to
  the Astro dev origin (`http://localhost:4321`).

## Routes

All responses are JSON with `Cache-Control: no-store`. Errors look like `{ "error": "..." }`.

| Method | Path | Role | Request | Success |
|---|---|---|---|---|
| GET | `/health` | none | none | `200 {ok, missing: []}`, or `503` with missing names |
| GET | `/api/admin/buffer/channels` | editor | none | `{channels: [{id, name, service, syncedAt}]}` |
| POST | `/api/admin/buffer/channels/sync` | admin | none | `{channels: [{id, name, service}]}` |
| GET | `/api/admin/media?limit=` | editor | none | `{media: [{id, url, contentType, sizeBytes, createdBy, createdAt}]}` |
| POST | `/api/admin/media/upload` | editor | raw file body with `Content-Type` and `Content-Length` | `201 {id, url, contentType, sizeBytes}` |
| GET | `/api/admin/social-posts?status=&limit=` | editor | none | `{posts: [... channelCount, queuedCount]}` |
| POST | `/api/admin/social-posts` | editor | `{body, title?, channelIds, mediaAssetId?, scheduledFor?}` | `201 {id, status: "draft"}` |
| GET | `/api/admin/social-posts/:id` | editor | none | `{post, targets, logs}` |
| POST | `/api/admin/social-posts/:id/approve` | admin | none | `{ok: true}` |
| POST | `/api/admin/social-posts/:id/publish` | admin | none | `{status, results: [{channelId, ok, bufferPostId?, error?, warning?}], rateLimited?}` |

"editor" means the `editor` or `admin` role. Members get `403`. A missing token gets
`401`, and an expired or revoked session also gets `401`.

Input rules:
- **Uploads:** `image/jpeg`, `image/png`, `image/gif`, `image/webp`, `video/mp4` and
  `video/quicktime` only. The first bytes must match the declared type.
  - `411`: `Content-Length` is missing.
  - `413`: the file is larger than `MAX_MEDIA_BYTES`.
  - `415`: the type is not allowed, or the content does not match it.
- **Posts:**
  - `channelIds` must be 1 to 25 synced channel IDs. Duplicates are removed.
  - `mediaAssetId`, if given, must name an uploaded file.
  - `scheduledFor`, if given, must be an ISO 8601 date-time in the future.
  - Invalid input returns `400`.

Lifecycle:
- **Post:** `draft` → `approved` → `publishing` → `queued` or `failed`.
- **Channel (target):** `pending` → `publishing` → `queued` or `failed`.

Publish behavior:
- **No double posting.** Publish first claims the post (`publishing`), so a repeated or
  concurrent request returns `409` and cannot post twice. A claim older than 10 minutes
  (an interrupted run) can be taken over.
- **Retry.** Publishing a `failed` post retries only its `pending` and `failed` channels.
  Channels already `queued` are never sent again.
- **Interrupted channels are not resent.** A channel left in `publishing` (Buffer may
  already have the post) is marked `failed` with a "check Buffer" message instead. The
  admin must confirm in Buffer before publishing again.
- **Rate limits.** When Buffer rate-limits a request (`429`), publishing stops. The
  response has `rateLimited: true` and Buffer's `Retry-After` header. The remaining
  channels stay retryable.
- **Buffer errors** return `502`. A Buffer timeout returns `504`. A Buffer rate limit on
  channel sync returns `503`.
- **Facebook and Instagram** channels get the channel metadata that Buffer requires
  (`type: "post"`).

## Database tables

`migrations/0001_buffer_social_operations.sql` creates:

- `buffer_social_channels`
- `buffer_social_media`
- `buffer_social_posts`
- `buffer_social_post_targets`
- `buffer_social_publish_logs`

All five use the `buffer_social_` prefix.

### Upgrade note (0.1.0 → 0.2.0)

- **Breaking change.** Version 0.1.0 used unprefixed tables (`buffer_channels`,
  `media_assets`, `social_posts`, `social_post_targets`, `social_publish_logs`) and the
  migration file `0001_buffer_social.sql`. Those names collide with an older,
  differently-shaped Buffer schema that some host databases already contain. In such a
  database, `CREATE TABLE IF NOT EXISTS` and Wrangler's migration tracking would have
  skipped the module's schema without any error.
- **Tables and columns renamed.** Version 0.2.0 renames every table with the
  `buffer_social_` prefix and gives the migration file a module-unique name. Some columns
  are renamed too (`post_id`, `channel_id`, `media_id`). Channels gain `service`, and
  posts gain a `publishing` status.
- **Older tables are left alone.** The module never reads or changes the older tables. It
  installs beside them (covered by a test).
- **Existing data is not migrated.** To start using the module in such a database:
  1. Run channel sync.
  2. Re-upload any media that you still need.
  3. Recreate pending drafts.

  Old post history stays in the old tables. Drop them only after you confirm that nothing
  else uses them.

## Security notes

- **Authentication.** Every `/api/admin/*` route needs a valid, unexpired, unrevoked
  session. Session expiry is compared as time with `julianday`, not as text.
- **Approval.** Only admins can sync channels, approve and publish. Editors cannot approve
  their own drafts.
- **Cross-site requests.** POST requests with an `Origin` other than `APP_ORIGIN`, or with
  `Sec-Fetch-Site` set to `same-site` or `cross-site`, are refused (`403`). Clients without
  browser headers, such as scripts that use a Bearer token, are allowed.
- **API key.** `BUFFER_API_KEY` is read only from the Worker environment. It is sent only
  to `https://api.buffer.com`, which is hard-coded, and it is never logged or returned.
- **Uploaded media is public** as soon as it is uploaded, under an unguessable UUID key.
  SVG, HTML and other active content types are refused.

## Testing

```bash
npm test        # node:test suite, 46 tests, no dependencies
npm run check   # syntax check of the Worker and the tests
```

The tests run `src/index.js` against:
- `node:sqlite` through a small D1 stand-in (`test/d1-shim.js`). It has foreign keys on,
  transactional `batch()`, and D1's 100 bound-parameter limit.
- A fake R2 bucket.
- A mocked Buffer API.

`test/fixtures/auth-schema.sql` mirrors the auth module's tables, and must be kept in step
with them. These are unit tests. They do not prove behavior on workerd, on real D1, or
against the live Buffer API.

### Before production

1. Sync channels.
2. Upload one image and one video.
3. Publish one test post to each connected network type, both queued and scheduled.
4. Confirm each post in Buffer.

This also confirms the Buffer contract that the unit tests cannot check: `needsApproval`,
and the Facebook and Instagram metadata.

## Removal

1. Remove the routes and delete the Worker (`npx wrangler delete`).
2. Remove the secret.
3. Drop the tables in this order: `buffer_social_publish_logs`,
   `buffer_social_post_targets`, `buffer_social_posts`, `buffer_social_media`,
   `buffer_social_channels`.
4. Delete the `0001_buffer_social_operations.sql` row from `d1_migrations`.
5. Delete the R2 objects under `social/`.

## Example integration

```js
// Admin UI on the same origin, using the auth_session cookie.
const upload = await fetch("/api/admin/media/upload", { method: "POST", headers: { "Content-Type": file.type }, body: file });
const { id: mediaAssetId } = await upload.json();
const draft = await fetch("/api/admin/social-posts", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ body: "Launch day", channelIds: ["<channel id>"], mediaAssetId, scheduledFor: "2030-01-01T15:00:00Z" }),
});
const { id } = await draft.json();
// Later, as an admin:
await fetch(`/api/admin/social-posts/${id}/approve`, { method: "POST" });
const { status, results } = await (await fetch(`/api/admin/social-posts/${id}/publish`, { method: "POST" })).json();
```

## Known limitations

These are open review findings and are not fixed yet.

- **No rate limits** on upload, sync or publish for each user. Buffer's own limits are
  shared across every API key on the Buffer account (Free plan: 150 requests per
  15 minutes).
- **No `.gitignore` or `.dev.vars.example` in this folder.** The host project must
  ignore `.dev.vars*` and `.wrangler/`.
- **The `workers.dev` URL is on by default.** Once the routes work, set
  `"workers_dev": false` and `"preview_urls": false`.
- **`needsApproval` is not sent.** Buffer's schema lists
  `CreatePostInput.needsApproval: Boolean!`. The module does not send it, which matches
  Buffer's own examples. This is unverified until the live check.
- **No audit fields.** There is no `approved_by` or `published_by`.
- **Raw error text in logs.** Error text from Buffer or the runtime is stored in the
  publish log and returned to admins.
- **Silent truncation.** Post bodies are cut at 10,000 characters without warning.
- **Cookie parsing** splits only on `"; "`.
- **Channels removed in Buffer** are never pruned locally.
- **Wrong HTTP methods** on known paths return `404`, not `405`.
- **Channel metadata.** Only Facebook and Instagram get channel-specific metadata.
  Networks that need other metadata (for example Pinterest boards or YouTube titles) will
  get a per-channel Buffer error.
- **Missing edit and delete routes.** There is no route to edit or delete a draft or to
  delete media. Draft editing is planned for the library's UI completion pass.
