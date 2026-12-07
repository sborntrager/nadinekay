import authModule from '../modules/cloudflare-magic-link-auth/src/index.js';
import catalogModule from '../modules/catalog-and-media-admin/src/index.js';
import operationsModule from '../modules/operations-admin/src/index.js';
import orderModule from '../modules/quote-to-order-workflow/src/index.js';
import contactModule from '../modules/contact-form/src/index.js';
import passwordModule from '../modules/password-auth/src/index.js';
import { handleBuffer, isBufferPath } from '../integrations/buffer-social.js';

const json = (body, status = 200) => Response.json(body, {
  status,
  headers: {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  },
});

function requiredBindings(env) {
  return {
    database: Boolean(env.DB && typeof env.DB.prepare === 'function'),
    media: Boolean(env.MEDIA_BUCKET && typeof env.MEDIA_BUCKET.put === 'function'),
    email: Boolean(env.RESEND_API_KEY && env.RESEND_FROM_EMAIL),
  };
}

export default {
  async fetch(request, env, context) {
    const url = new URL(request.url);
    const canonical = env.APP_ORIGIN ? new URL(env.APP_ORIGIN) : null;
    if (canonical && url.hostname === `www.${canonical.hostname}`) {
      return Response.redirect(canonical.origin + url.pathname + url.search, 301);
    }
    const { pathname } = url;

    if (pathname === '/api/health') {
      const bindings = requiredBindings(env);
      return json({ ok: bindings.database, bindings }, bindings.database ? 200 : 503);
    }

    if (pathname === '/api/contact') {
      return contactModule.fetch(request, env, context);
    }

    if (pathname.startsWith('/api/auth/password/')) {
      return passwordModule.fetch(request, env, context);
    }

    if (pathname.startsWith('/api/auth/')) {
      return authModule.fetch(request, env, context);
    }

    if (pathname.startsWith('/api/catalog/') || pathname.startsWith('/api/admin/catalog/')) {
      return catalogModule.fetch(request, env, context);
    }

    if (
      pathname === '/api/quotes' ||
      pathname.startsWith('/api/admin/quotes') ||
      pathname.startsWith('/api/admin/orders') ||
      pathname.startsWith('/api/account/quotes') ||
      pathname.startsWith('/api/account/orders')
    ) {
      return orderModule.fetch(request, env, context);
    }

    if (pathname === '/api/admin/overview' || pathname.startsWith('/api/admin/users')) {
      return operationsModule.fetch(request, env, context);
    }

    if (isBufferPath(pathname)) {
      return handleBuffer(request, env, context);
    }

    if (pathname.startsWith('/api/')) {
      return json({ error: 'API route not found' }, 404);
    }

    // Product pictures (catalog/) and social media uploads (social/) from R2.
    // Range requests are supported so videos play in Safari and can be streamed.
    if ((request.method === 'GET' || request.method === 'HEAD') && (pathname.startsWith('/media/catalog/') || pathname.startsWith('/media/social/'))) {
      if (!env.MEDIA_BUCKET) return new Response('Media storage is unavailable', { status: 503 });
      const key = decodeURIComponent(pathname.slice('/media/'.length));
      let object;
      try {
        object = await env.MEDIA_BUCKET.get(key, request.headers.has('Range') ? { range: request.headers } : undefined);
      } catch {
        return new Response('Requested range not satisfiable', { status: 416 });
      }
      if (!object) return new Response('File not found', { status: 404 });
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set('ETag', object.httpEtag);
      headers.set('Accept-Ranges', 'bytes');
      headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      headers.set('X-Content-Type-Options', 'nosniff');
      let status = 200;
      if (request.headers.has('Range') && object.range) {
        const range = object.range;
        const suffix = typeof range.suffix === 'number';
        const start = suffix ? Math.max(0, object.size - range.suffix) : Number(range.offset) || 0;
        const end = !suffix && typeof range.length === 'number' ? Math.min(object.size - 1, start + range.length - 1) : object.size - 1;
        headers.set('Content-Range', `bytes ${start}-${end}/${object.size}`);
        headers.set('Content-Length', String(end - start + 1));
        status = 206;
      } else {
        headers.set('Content-Length', String(object.size));
      }
      return new Response(request.method === 'HEAD' ? null : object.body, { status, headers });
    }

    return env.ASSETS.fetch(request);
  },
};
