-- Migration: Personal access tokens for AI agents (MCP)
-- Description:
--   - api_tokens: tokens a user creates so an agent can work in the inbox on their behalf
--   - Only a SHA-256 hash is stored; the token itself is shown once, when it is created
--   - can_send: whether the agent may email customers. Off by default: agents save drafts
--     for a person to review.

BEGIN;

CREATE TABLE IF NOT EXISTS api_tokens (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL, -- last characters, to tell tokens apart in the list
  can_send BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at TIMESTAMP WITHOUT TIME ZONE
);

CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);

COMMIT;
