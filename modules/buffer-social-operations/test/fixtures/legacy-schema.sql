-- Test-only: shape of an older, unprefixed Buffer schema that some host databases
-- already contain (table names and the migration file name overlap this module's
-- pre-rename names). No data from any real project.
CREATE TABLE IF NOT EXISTS d1_migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE,
  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);
INSERT INTO d1_migrations (name) VALUES ('0001_buffer_social.sql');

CREATE TABLE IF NOT EXISTS buffer_channels (
  id TEXT PRIMARY KEY,
  buffer_channel_id TEXT NOT NULL UNIQUE,
  name TEXT,
  service TEXT,
  enabled INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS social_posts (
  id TEXT PRIMARY KEY,
  title TEXT,
  body TEXT NOT NULL,
  status TEXT DEFAULT 'draft',
  scheduled_for TEXT,
  media_asset_id TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS social_post_targets (
  id TEXT PRIMARY KEY,
  social_post_id TEXT NOT NULL,
  buffer_channel_id TEXT NOT NULL,
  buffer_post_id TEXT,
  status TEXT DEFAULT 'draft',
  error_message TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS media_assets (
  id TEXT PRIMARY KEY,
  owner_type TEXT,
  owner_id TEXT,
  r2_key TEXT,
  public_url TEXT,
  asset_type TEXT,
  alt_text TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS publish_logs (
  id TEXT PRIMARY KEY,
  social_post_id TEXT,
  buffer_channel_id TEXT,
  request_json TEXT,
  response_json TEXT,
  status TEXT,
  error_message TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO buffer_channels (id, buffer_channel_id, name, service) VALUES ('legacy-1', 'legacy-buffer-1', 'Legacy channel', 'twitter');
INSERT INTO social_posts (id, body) VALUES ('legacy-post-1', 'Legacy post');
