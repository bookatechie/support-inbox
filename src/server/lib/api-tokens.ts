/**
 * Personal access tokens for AI agents (see mcp/).
 * A token acts as the user who created it, only works on the MCP endpoint, and is stored as a
 * hash. The tokens are 256 random bits, so a plain SHA-256 is enough (nothing to brute-force).
 */

import crypto from 'crypto';
import { apiTokenQueries, getUserById } from './database-pg.js';
import { sanitizeUser } from './utils.js';
import type { ApiToken, UserSafe } from './types.js';

const TOKEN_PREFIX = 'inbox_';

/** The person an agent works for, and the token it uses */
export interface AgentIdentity {
  user: UserSafe;
  token: ApiToken;
}

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

/** Create a token. The returned secret can't be read again later. */
export async function createApiToken(userId: number, name: string, canSend: boolean): Promise<{ token: ApiToken; secret: string }> {
  const secret = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  const token = await apiTokenQueries.create(userId, name, hashToken(secret), secret.slice(-4), canSend);
  return { token, secret };
}

/** Who a token belongs to, or null if it is unknown, revoked, or its user is deactivated */
export async function authenticateApiToken(secret: string): Promise<AgentIdentity | null> {
  if (!secret.startsWith(TOKEN_PREFIX)) return null;

  const token = await apiTokenQueries.getByHash(hashToken(secret));
  if (!token) return null;

  const user = await getUserById(token.user_id);
  if (!user || !user.active) return null;

  await apiTokenQueries.touch(token.id);
  return { user: sanitizeUser(user), token };
}
