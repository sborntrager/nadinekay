const encoder = new TextEncoder();
const json = (body, status = 200, headers = {}) => Response.json(body, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers } });
const id = () => crypto.randomUUID();
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
async function hash(value) { const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value)); return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join(""); }
function session(request) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7);
  const prefix = "auth_session=";
  return (request.headers.get("Cookie") || "").split("; ").find(value => value.startsWith(prefix))?.slice(prefix.length) || null;
}
async function staff(request, env, adminOnly = false) {
  const raw = session(request);
  if (!raw) throw new HttpError(401, "Sign in required");
  const user = await env.DB.prepare("SELECT u.id, u.role FROM auth_sessions s JOIN auth_users u ON u.id=s.user_id WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>CURRENT_TIMESTAMP").bind(await hash(raw)).first();
  if (!user || !["editor", "admin"].includes(user.role) || (adminOnly && user.role !== "admin")) throw new HttpError(403, adminOnly ? "Admin access required" : "Staff access required");
  return user;
}
const text = (value, max = 500) => String(value || "").trim().slice(0, max);
const slug = value => text(value, 100).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
const generatedSku = productId => "SKU-" + productId.replace(/[^a-z0-9]/gi, "").toUpperCase();
// Databases created before categories could be hidden or described lack these
// columns. Add them on first use so no manual migration is needed.
let categorySchemaReady = false;
async function ensureCategorySchema(env) {
  if (categorySchemaReady) return;
  const columns = new Set((await env.DB.prepare("PRAGMA table_info(catalog_categories)").all()).results.map(column => column.name));
  const additions = [];
  if (!columns.has("description")) additions.push("ALTER TABLE catalog_categories ADD COLUMN description TEXT");
  if (!columns.has("hidden")) additions.push("ALTER TABLE catalog_categories ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0");
  for (const statement of additions) {
    try { await env.DB.prepare(statement).run(); }
    catch (error) { if (!/duplicate column/i.test(String(error?.message))) throw error; }
  }
  categorySchemaReady = true;
}
async function publicProducts(env) {
  const result = await env.DB.prepare("SELECT p.id,p.name,p.slug,p.sku,p.description,p.price_cents,p.metadata_json,c.id AS category_id,c.name AS category,c.slug AS category_slug,v.name AS vendor,(SELECT public_url FROM catalog_product_assets a WHERE a.product_id=p.id ORDER BY position LIMIT 1) AS image_url FROM catalog_products p LEFT JOIN catalog_categories c ON c.id=p.category_id LEFT JOIN catalog_vendors v ON v.id=p.vendor_id WHERE p.status='published' AND COALESCE(c.hidden,0)=0 ORDER BY c.name,p.name").all();
  // no-cache: browsers check back every time, so new pictures and price changes show on the next page load.
  return Response.json({ products: result.results }, { headers: { "Cache-Control": "no-cache" } });
}
async function listAdminProducts(request, env) {
  await staff(request, env);
  const result = await env.DB.prepare("SELECT p.id,p.category_id,p.vendor_id,p.name,p.slug,p.sku,p.description,p.price_cents,p.status,p.metadata_json,p.updated_at,c.name AS category,(SELECT public_url FROM catalog_product_assets a WHERE a.product_id=p.id ORDER BY position LIMIT 1) AS image_url FROM catalog_products p LEFT JOIN catalog_categories c ON c.id=p.category_id ORDER BY p.updated_at DESC LIMIT 250").all();
  return json({ products: result.results });
}
// The public list leaves out hidden categories; the staff list includes them
// with a product count so the admin page can explain why one can't be deleted.
async function listCategories(request, env, requireStaff = false) {
  if (requireStaff) {
    await staff(request, env);
    const result = await env.DB.prepare("SELECT c.id,c.name,c.slug,c.description,c.hidden,c.created_at,(SELECT COUNT(*) FROM catalog_products p WHERE p.category_id=c.id) AS product_count FROM catalog_categories c ORDER BY c.name").all();
    return json({ categories: result.results });
  }
  const result = await env.DB.prepare("SELECT id,name,slug,description,created_at FROM catalog_categories WHERE hidden=0 ORDER BY name").all();
  return json({ categories: result.results });
}
async function createCategory(request, env) {
  await staff(request, env);
  const body = await request.json().catch(() => null);
  const name = text(body?.name, 120);
  const categorySlug = slug(body?.slug || name);
  if (!name || !categorySlug) throw new HttpError(400, "Enter a category name");
  const duplicate = await env.DB.prepare("SELECT name FROM catalog_categories WHERE slug=? OR lower(name)=lower(?)").bind(categorySlug, name).first();
  if (duplicate) throw new HttpError(409, "There is already a category called " + duplicate.name + ".");
  const categoryId = id();
  const description = text(body?.description, 300) || null;
  try {
    await env.DB.prepare("INSERT INTO catalog_categories (id,name,slug,description) VALUES (?, ?, ?, ?)").bind(categoryId, name, categorySlug, description).run();
  } catch (error) {
    if (/UNIQUE/i.test(String(error?.message))) throw new HttpError(409, "There is already a category called " + name + ".");
    throw error;
  }
  return json({ id: categoryId, name, slug: categorySlug, description, hidden: 0 }, 201);
}
async function setCategoryHidden(request, env, categoryId, hidden) {
  await staff(request, env);
  const result = await env.DB.prepare("UPDATE catalog_categories SET hidden=? WHERE id=?").bind(hidden ? 1 : 0, categoryId).run();
  if (result.meta.changes < 1) throw new HttpError(404, "Category not found");
  return json({ ok: true, hidden: hidden ? 1 : 0 });
}
// Only empty categories can be deleted, so no product is ever left without one.
async function deleteCategory(request, env, categoryId) {
  await staff(request, env, true);
  const category = await env.DB.prepare("SELECT c.name,(SELECT COUNT(*) FROM catalog_products p WHERE p.category_id=c.id) AS product_count FROM catalog_categories c WHERE c.id=?").bind(categoryId).first();
  if (!category) throw new HttpError(404, "Category not found");
  const count = Number(category.product_count);
  if (count > 0) throw new HttpError(409, category.name + " still has " + count + " product" + (count === 1 ? "" : "s") + " (including any drafts or hidden ones). Move them to another category or delete them first.");
  const result = await env.DB.prepare("DELETE FROM catalog_categories WHERE id=?").bind(categoryId).run();
  if (result.meta.changes < 1) throw new HttpError(404, "Category not found");
  return json({ ok: true });
}
async function createProduct(request, env) {
  await staff(request, env);
  const body = await request.json().catch(() => null);
  const name = text(body?.name, 200);
  const productSlug = slug(body?.slug || name);
  if (!name || !productSlug) throw new HttpError(400, "Name and slug are required");
  const productId = id();
  const sku = text(body?.sku, 100) || generatedSku(productId);
  await env.DB.prepare("INSERT INTO catalog_products (id,vendor_id,category_id,name,slug,sku,description,price_cents,metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(productId, body?.vendorId || null, body?.categoryId || null, name, productSlug, sku, text(body?.description, 20_000) || null, Number.isInteger(body?.priceCents) ? body.priceCents : null, JSON.stringify(body?.metadata || null)).run();
  return json({ id: productId, slug: productSlug, sku, status: "draft" }, 201);
}
async function updateProduct(request, env, productId) {
  await staff(request, env);
  const body = await request.json().catch(() => null);
  const existing = await env.DB.prepare("SELECT sku FROM catalog_products WHERE id=?").bind(productId).first();
  if (!existing) throw new HttpError(404, "Product not found");
  const name = text(body?.name, 200);
  const productSlug = slug(body?.slug || name);
  const sku = text(body?.sku, 100) || existing.sku || generatedSku(productId);
  if (!name || !productSlug) throw new HttpError(400, "Name and slug are required");
  const result = await env.DB.prepare("UPDATE catalog_products SET vendor_id=?,category_id=?,name=?,slug=?,sku=?,description=?,price_cents=?,metadata_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?")
    .bind(body?.vendorId || null, body?.categoryId || null, name, productSlug, sku, text(body?.description, 20_000) || null, Number.isInteger(body?.priceCents) ? body.priceCents : null, JSON.stringify(body?.metadata || null), productId).run();
  if (result.meta.changes !== 1) throw new HttpError(404, "Product not found");
  return json({ ok: true, slug: productSlug, sku });
}
async function deleteProduct(request, env, productId) {
  await staff(request, env, true);
  const assets = await env.DB.prepare("SELECT r2_key FROM catalog_product_assets WHERE product_id=?").bind(productId).all();
  if (assets.results.length && (!env.MEDIA_BUCKET || typeof env.MEDIA_BUCKET.delete !== "function")) throw new HttpError(503, "Media storage is unavailable");
  await Promise.all(assets.results.map(asset => env.MEDIA_BUCKET.delete(asset.r2_key)));
  const result = await env.DB.prepare("DELETE FROM catalog_products WHERE id=?").bind(productId).run();
  // D1 counts the cascaded picture rows too, so a product with pictures reports more than 1.
  if (result.meta.changes < 1) throw new HttpError(404, "Product not found");
  return json({ ok: true });
}
async function setStatus(request, env, productId, status) {
  await staff(request, env);
  const result = await env.DB.prepare("UPDATE catalog_products SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(status, productId).run();
  if (result.meta.changes !== 1) throw new HttpError(404, "Product not found");
  return json({ ok: true, status });
}
// Formats every browser can display. The type is read from the file itself,
// so a wrong or missing Content-Type header (common for phone photos) is fine.
const IMAGE_EXTENSIONS = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif" };
function detectImageType(bytes) {
  const ascii = (start, end) => String.fromCharCode(...bytes.slice(start, end));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(4, 8) === "ftyp" && ["avif", "avis"].includes(ascii(8, 12))) return "image/avif";
  if (ascii(4, 8) === "ftyp" && ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].includes(ascii(8, 12))) return "image/heic";
  return null;
}
// The admin page URI-encodes the alt text because fetch() rejects header values
// with characters such as curly apostrophes, em dashes, or emoji.
function altText(request) {
  const raw = request.headers.get("X-Alt-Text") || "";
  try { return text(decodeURIComponent(raw), 250); } catch { return text(raw, 250); }
}
async function uploadAsset(request, env, productId) {
  await staff(request, env);
  if (!env.MEDIA_BUCKET || typeof env.MEDIA_BUCKET.put !== "function") throw new HttpError(503, "Media storage is unavailable");
  const limit = Number(env.MAX_MEDIA_BYTES || 10_485_760);
  const tooLarge = "This picture is larger than " + Math.round(limit / 1_048_576) + " MB. Please choose a smaller picture.";
  if (Number(request.headers.get("Content-Length") || 0) > limit) throw new HttpError(413, tooLarge);
  const exists = await env.DB.prepare("SELECT id FROM catalog_products WHERE id=?").bind(productId).first();
  if (!exists) throw new HttpError(404, "Product not found");
  // Buffer the upload so its size is known even when no Content-Length was sent.
  const body = await request.arrayBuffer();
  if (!body.byteLength) throw new HttpError(400, "Choose a picture to upload");
  if (body.byteLength > limit) throw new HttpError(413, tooLarge);
  const type = detectImageType(new Uint8Array(body, 0, Math.min(body.byteLength, 16)));
  if (type === "image/heic") throw new HttpError(415, "iPhone HEIC photos can't be shown on the website. Please upload a JPG or PNG.");
  if (!IMAGE_EXTENSIONS[type]) throw new HttpError(415, "Please upload a JPG, PNG, WebP, or GIF picture.");
  const assetId = id();
  const key = "catalog/" + productId + "/" + assetId + "." + IMAGE_EXTENSIONS[type];
  await env.MEDIA_BUCKET.put(key, body, { httpMetadata: { contentType: type } });
  const url = env.PUBLIC_MEDIA_BASE_URL.replace(/\/$/, "") + "/" + key;
  // The product's picture is the asset at position 0, so a new upload goes
  // first and replaces what the shop shows. Older uploads are kept behind it.
  try {
    await env.DB.batch([
      env.DB.prepare("UPDATE catalog_product_assets SET position=position+1 WHERE product_id=?").bind(productId),
      env.DB.prepare("INSERT INTO catalog_product_assets (id,product_id,r2_key,public_url,content_type,alt_text,position) VALUES (?, ?, ?, ?, ?, ?, 0)")
        .bind(assetId, productId, key, url, type, altText(request) || null),
    ]);
  } catch (error) {
    await env.MEDIA_BUCKET.delete(key).catch(() => null);
    throw error;
  }
  return json({ id: assetId, url }, 201);
}
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    const product = path.match(/^\/api\/admin\/catalog\/products\/([^/]+)(?:\/(publish|hide|assets))?$/);
    const category = path.match(/^\/api\/admin\/catalog\/categories\/([^/]+)(?:\/(hide|show))?$/);
    try {
      if (request.method === "GET" && path === "/health") return json({ ok: true });
      await ensureCategorySchema(env);
      if (request.method === "GET" && path === "/api/catalog/products") return publicProducts(env);
      if (request.method === "GET" && path === "/api/catalog/categories") return await listCategories(request, env);
      if (request.method === "GET" && path === "/api/admin/catalog/categories") return await listCategories(request, env, true);
      if (request.method === "POST" && path === "/api/admin/catalog/categories") return await createCategory(request, env);
      if (request.method === "POST" && category?.[2] === "hide") return await setCategoryHidden(request, env, category[1], true);
      if (request.method === "POST" && category?.[2] === "show") return await setCategoryHidden(request, env, category[1], false);
      if (request.method === "DELETE" && category && !category[2]) return await deleteCategory(request, env, category[1]);
      if (request.method === "GET" && path === "/api/admin/catalog/products") return await listAdminProducts(request, env);
      if (request.method === "POST" && path === "/api/admin/catalog/products") return await createProduct(request, env);
      if (request.method === "PATCH" && product && !product[2]) return await updateProduct(request, env, product[1]);
      if (request.method === "DELETE" && product && !product[2]) return await deleteProduct(request, env, product[1]);
      if (request.method === "POST" && product?.[2] === "publish") return await setStatus(request, env, product[1], "published");
      if (request.method === "POST" && product?.[2] === "hide") return await setStatus(request, env, product[1], "hidden");
      if (request.method === "POST" && product?.[2] === "assets") return await uploadAsset(request, env, product[1]);
      return json({ error: "Not found" }, 404);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      console.error(error);
      return json({ error: "Unexpected server error" }, 500);
    }
  },
};
