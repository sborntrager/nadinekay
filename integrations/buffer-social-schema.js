// Table definitions for modules/buffer-social-operations, copied from
// migrations/0001_buffer_social_operations.sql. Cloudflare Pages could not bundle
// the .sql file itself, so it lives here as JavaScript. If the module ships a new
// migration, add its statements here too. Every statement is IF NOT EXISTS, so
// running them on each new isolate is safe.
export default [
  "CREATE TABLE IF NOT EXISTS buffer_social_channels (\n  id TEXT PRIMARY KEY,\n  name TEXT NOT NULL,\n  service TEXT,\n  raw_json TEXT,\n  synced_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP\n)",
  "CREATE TABLE IF NOT EXISTS buffer_social_media (\n  id TEXT PRIMARY KEY,\n  r2_key TEXT NOT NULL UNIQUE,\n  public_url TEXT NOT NULL,\n  content_type TEXT NOT NULL,\n  size_bytes INTEGER NOT NULL,\n  created_by TEXT REFERENCES auth_users(id) ON DELETE SET NULL,\n  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP\n)",
  "CREATE INDEX IF NOT EXISTS idx_buffer_social_media_created\n  ON buffer_social_media(created_at DESC)",
  "CREATE TABLE IF NOT EXISTS buffer_social_posts (\n  id TEXT PRIMARY KEY,\n  title TEXT,\n  body TEXT NOT NULL,\n  status TEXT NOT NULL DEFAULT 'draft'\n    CHECK (status IN ('draft', 'approved', 'publishing', 'queued', 'failed')),\n  media_id TEXT REFERENCES buffer_social_media(id) ON DELETE SET NULL,\n  scheduled_for TEXT,\n  created_by TEXT REFERENCES auth_users(id) ON DELETE SET NULL,\n  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP\n)",
  "CREATE INDEX IF NOT EXISTS idx_buffer_social_posts_status_time\n  ON buffer_social_posts(status, created_at DESC)",
  "CREATE TABLE IF NOT EXISTS buffer_social_post_targets (\n  id TEXT PRIMARY KEY,\n  post_id TEXT NOT NULL REFERENCES buffer_social_posts(id) ON DELETE CASCADE,\n  channel_id TEXT NOT NULL REFERENCES buffer_social_channels(id) ON DELETE RESTRICT,\n  buffer_post_id TEXT,\n  status TEXT NOT NULL DEFAULT 'pending'\n    CHECK (status IN ('pending', 'publishing', 'queued', 'failed')),\n  error_message TEXT,\n  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n  UNIQUE(post_id, channel_id)\n)",
  "CREATE TABLE IF NOT EXISTS buffer_social_publish_logs (\n  id TEXT PRIMARY KEY,\n  post_id TEXT NOT NULL REFERENCES buffer_social_posts(id) ON DELETE CASCADE,\n  channel_id TEXT NOT NULL REFERENCES buffer_social_channels(id) ON DELETE RESTRICT,\n  status TEXT NOT NULL,\n  buffer_response_json TEXT,\n  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP\n)",
  "CREATE INDEX IF NOT EXISTS idx_buffer_social_publish_logs_post\n  ON buffer_social_publish_logs(post_id, created_at DESC)"
];
