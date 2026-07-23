-- Records which OpenAI-protocol surfaces an upstream actually implements.
-- NULL means "not yet probed"; 1/0 mean supported/unsupported as of the last
-- connection test. Anthropic endpoints leave these NULL.
ALTER TABLE provider_endpoints ADD COLUMN supports_chat INTEGER;
ALTER TABLE provider_endpoints ADD COLUMN supports_responses INTEGER;
ALTER TABLE provider_endpoints ADD COLUMN capabilities_checked_at INTEGER;
