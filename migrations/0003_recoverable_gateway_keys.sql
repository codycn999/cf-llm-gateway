ALTER TABLE gateway_keys ADD COLUMN secret_ciphertext TEXT;
ALTER TABLE gateway_keys ADD COLUMN secret_nonce TEXT;
ALTER TABLE gateway_keys ADD COLUMN secret_key_version INTEGER NOT NULL DEFAULT 1;
