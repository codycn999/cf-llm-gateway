export const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS provider_endpoints (
    id TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL,
    protocol TEXT NOT NULL CHECK (protocol IN ('openai', 'anthropic')),
    base_url TEXT NOT NULL,
    api_key_ciphertext TEXT NOT NULL,
    api_key_nonce TEXT NOT NULL,
    key_version INTEGER NOT NULL DEFAULT 1,
    key_hint TEXT NOT NULL,
    anthropic_version TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (provider_id) REFERENCES providers(id) ON DELETE CASCADE,
    UNIQUE(provider_id, protocol)
  )`,
  `CREATE TABLE IF NOT EXISTS model_routes (
    id TEXT PRIMARY KEY,
    alias TEXT NOT NULL UNIQUE,
    provider_id TEXT NOT NULL,
    upstream_model TEXT NOT NULL,
    native_protocol TEXT NOT NULL CHECK (native_protocol IN ('openai', 'anthropic')),
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (provider_id) REFERENCES providers(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS gateway_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    key_hint TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    secret_ciphertext TEXT,
    secret_nonce TEXT,
    secret_key_version INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    allow_all_models INTEGER NOT NULL DEFAULT 1 CHECK (allow_all_models IN (0, 1)),
    expires_at INTEGER,
    last_used_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS gateway_key_models (
    gateway_key_id TEXT NOT NULL,
    model_route_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (gateway_key_id, model_route_id),
    FOREIGN KEY (gateway_key_id) REFERENCES gateway_keys(id) ON DELETE CASCADE,
    FOREIGN KEY (model_route_id) REFERENCES model_routes(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS audit_events (
    id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT,
    details TEXT,
    created_at INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS model_routes_provider_idx ON model_routes(provider_id)",
  "CREATE INDEX IF NOT EXISTS gateway_keys_hash_idx ON gateway_keys(key_hash)",
  "CREATE INDEX IF NOT EXISTS gateway_key_models_model_idx ON gateway_key_models(model_route_id)",
  "CREATE INDEX IF NOT EXISTS audit_events_created_idx ON audit_events(created_at DESC)",
] as const;
