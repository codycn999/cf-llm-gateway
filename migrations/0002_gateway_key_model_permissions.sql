ALTER TABLE gateway_keys
ADD COLUMN allow_all_models INTEGER NOT NULL DEFAULT 1 CHECK (allow_all_models IN (0, 1));

CREATE TABLE IF NOT EXISTS gateway_key_models (
  gateway_key_id TEXT NOT NULL,
  model_route_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (gateway_key_id, model_route_id),
  FOREIGN KEY (gateway_key_id) REFERENCES gateway_keys(id) ON DELETE CASCADE,
  FOREIGN KEY (model_route_id) REFERENCES model_routes(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS gateway_key_models_model_idx
ON gateway_key_models(model_route_id);
