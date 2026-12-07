// Nadine Kay wiring for modules/buffer-social-operations.
//
// The module is written as a standalone Worker. This site runs it inside the
// Pages _worker.js instead, so this file fills the gaps that setup would
// otherwise cover by hand:
//   - The module's tables are created on first use from its own migration file,
//     because this project deploys through git and cannot run remote D1
//     migrations. Every statement is CREATE ... IF NOT EXISTS.
//   - Social media uploads (including videos) get their own size limit,
//     BUFFER_MAX_MEDIA_BYTES, instead of the product-picture limit.
//   - BUFFER_ORGANIZATION_ID is optional: when it is not set and the Buffer
//     account has exactly one organization, that one is used.
//   - GET /api/admin/buffer/setup tells the admin page what is still missing.
// Only the module's own routes are forwarded to it; see isBufferPath().

import bufferModule from '../modules/buffer-social-operations/src/index.js';
import schemaSql from '../modules/buffer-social-operations/migrations/0001_buffer_social_operations.sql';

const BUFFER_API_URL = 'https://api.buffer.com';
const LOOKUP_RETRY_MS = 60_000;
const encoder = new TextEncoder();

const json = (body, status = 200) => Response.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});
// Same rule as the module: empty or "replace-with-..." counts as not set.
const isSet = (value) => typeof value === 'string' && value.trim() !== '' && !value.startsWith('replace-with-');

export function isBufferPath(pathname) {
  return pathname.startsWith('/api/admin/buffer/')
    || pathname === '/api/admin/media' || pathname.startsWith('/api/admin/media/')
    || pathname === '/api/admin/social-posts' || pathname.startsWith('/api/admin/social-posts/');
}

let schemaReady = null;
function ensureSchema(env) {
  schemaReady ??= (async () => {
    const statements = schemaSql.replace(/--[^\n]*/g, '').split(';').map((statement) => statement.trim()).filter(Boolean);
    await env.DB.batch(statements.map((statement) => env.DB.prepare(statement)));
  })().catch((error) => {
    schemaReady = null;
    throw error;
  });
  return schemaReady;
}

async function sha256(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
// Returns 'editor' or 'admin' for a signed-in staff member, otherwise null.
async function staffRole(request, env) {
  const prefix = 'auth_session=';
  const raw = (request.headers.get('Cookie') || '').split('; ').find((part) => part.startsWith(prefix))?.slice(prefix.length);
  if (!raw) return null;
  const row = await env.DB.prepare("SELECT u.role FROM auth_sessions s JOIN auth_users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.revoked_at IS NULL AND julianday(s.expires_at) > julianday('now')")
    .bind(await sha256(raw)).first();
  return ['editor', 'admin'].includes(row?.role) ? row.role : null;
}

// Organization lookup, cached for the life of this isolate. Only signed-in
// staff can trigger it, so anonymous traffic never spends Buffer API calls.
let lookup = { organizations: null, error: null, at: 0 };
async function lookupOrganizations(env) {
  if (lookup.organizations) return lookup;
  if (lookup.error && Date.now() - lookup.at < LOOKUP_RETRY_MS) return lookup;
  try {
    const response = await fetch(BUFFER_API_URL, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.BUFFER_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'query { account { organizations { id name } } }' }),
      signal: AbortSignal.timeout(10_000),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result || result.errors?.length) {
      throw new Error(result?.errors?.[0]?.message || 'Buffer answered with HTTP ' + response.status);
    }
    const organizations = (result.data?.account?.organizations || [])
      .filter((organization) => typeof organization?.id === 'string' && organization.id)
      .map((organization) => ({ id: organization.id, name: String(organization.name || organization.id) }));
    lookup = { organizations, error: null, at: Date.now() };
  } catch (error) {
    lookup = { organizations: null, error: error?.name === 'TimeoutError' ? 'Buffer did not respond in time' : String(error?.message || error), at: Date.now() };
  }
  return lookup;
}

async function moduleEnvFor(request, env, role) {
  const moduleEnv = { ...env, MAX_MEDIA_BYTES: env.BUFFER_MAX_MEDIA_BYTES || env.MAX_MEDIA_BYTES };
  if (role && isSet(env.BUFFER_API_KEY) && !isSet(env.BUFFER_ORGANIZATION_ID)) {
    const { organizations } = await lookupOrganizations(env);
    if (organizations?.length === 1) moduleEnv.BUFFER_ORGANIZATION_ID = organizations[0].id;
  }
  return moduleEnv;
}

async function setup(request, env, role) {
  if (!role) return json({ error: 'Sign in required' }, 401);
  const moduleEnv = await moduleEnvFor(request, env, role);
  const health = await bufferModule.fetch(new Request('https://internal.invalid/health'), moduleEnv).then((response) => response.json());
  const body = { configured: Boolean(health.ok), missing: health.missing || [], role, maxMediaBytes: Number(moduleEnv.MAX_MEDIA_BYTES) || 10_485_760 };
  if (isSet(env.BUFFER_API_KEY)) {
    const { organizations, error } = isSet(env.BUFFER_ORGANIZATION_ID) ? { organizations: null, error: null } : await lookupOrganizations(env);
    if (error) body.bufferError = error;
    if (organizations) body.organizations = organizations;
    body.organizationSource = isSet(env.BUFFER_ORGANIZATION_ID) ? 'setting' : organizations?.length === 1 ? 'automatic' : null;
  }
  return json(body);
}

export async function handleBuffer(request, env, context) {
  try {
    if (!env.DB || typeof env.DB.prepare !== 'function') return json({ error: 'Database is unavailable' }, 503);
    await ensureSchema(env);
    const { pathname } = new URL(request.url);
    const role = await staffRole(request, env);
    // Every route here is staff-only; answer sign-in first so setup details aren't shown to visitors.
    if (!role) return json({ error: 'Sign in required' }, 401);
    if (request.method === 'GET' && pathname === '/api/admin/buffer/setup') return await setup(request, env, role);
    return await bufferModule.fetch(request, await moduleEnvFor(request, env, role), context);
  } catch (error) {
    console.error('Buffer integration error', error);
    return json({ error: 'Unexpected server error' }, 500);
  }
}
