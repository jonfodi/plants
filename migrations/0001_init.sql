-- Core records ---------------------------------------------------------------

CREATE TABLE clients (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  email            TEXT,
  phone            TEXT,
  status           TEXT NOT NULL DEFAULT 'lead' CHECK (status IN ('lead', 'active', 'past')),
  lead_source      TEXT,
  drive_folder_id  TEXT,
  drive_folder_url TEXT,
  notes            TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX clients_name ON clients (name COLLATE NOCASE);
CREATE INDEX clients_status ON clients (status);

CREATE TABLE properties (
  id           TEXT PRIMARY KEY,
  client_id    TEXT NOT NULL REFERENCES clients (id) ON DELETE CASCADE,
  address      TEXT NOT NULL,
  access_notes TEXT,
  site_notes   TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX properties_client ON properties (client_id);

-- Filled by the booking flow in Phase 3.
CREATE TABLE appointments (
  id              TEXT PRIMARY KEY,
  client_id       TEXT NOT NULL REFERENCES clients (id) ON DELETE CASCADE,
  property_id     TEXT REFERENCES properties (id) ON DELETE SET NULL,
  type            TEXT NOT NULL,
  start_at        TEXT NOT NULL,
  end_at          TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'done', 'cancelled')),
  google_event_id TEXT,
  intake_json     TEXT,
  notes           TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX appointments_client ON appointments (client_id);
CREATE INDEX appointments_start ON appointments (start_at);

CREATE TABLE documents (
  id            TEXT PRIMARY KEY,
  client_id     TEXT NOT NULL REFERENCES clients (id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  drive_file_id TEXT,
  url           TEXT NOT NULL,
  mime_type     TEXT,
  added_at      TEXT NOT NULL
);
CREATE INDEX documents_client ON documents (client_id);

-- Small app settings and connection state (encrypted Google tokens, Drive folder id).
-- Kept in D1 rather than KV because D1 reads always see the latest write.
CREATE TABLE app_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  expires_at INTEGER,
  updated_at TEXT NOT NULL
);

-- OAuth server for the Claude connector ---------------------------------------
-- Codes and tokens are stored as SHA-256 hashes, never in plain text.

CREATE TABLE oauth_clients (
  client_id                  TEXT PRIMARY KEY,
  client_secret_hash         TEXT,
  client_name                TEXT,
  redirect_uris              TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL,
  created_at                 TEXT NOT NULL
);

CREATE TABLE oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope          TEXT,
  subject        TEXT NOT NULL,
  expires_at     INTEGER NOT NULL
);

CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  client_id  TEXT NOT NULL,
  subject    TEXT NOT NULL,
  scope      TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX oauth_tokens_expiry ON oauth_tokens (expires_at);
