/** Local test identity for the MCP server, Phases 3 to 5 only (planning spec ff-mcp-and-agent-spec §5; D27).
 * REMOVED IN PHASE 6. A short-lived signed token names the one configured test account; after that the
 * request goes through the normal path and ownership checks. */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import type { AppUser } from '../modules/account/model/user.model.js';
import type { Identity } from './auth.js';

/** Who signs these tokens. */
export const LOCAL_ISSUER = 'runpure-local-dev';

/** Who they are for. */
export const LOCAL_AUDIENCE = 'runpure-ff-backend';

/** Longest life of a token, in seconds. */
const MAX_LIFETIME_SECONDS = 300;

/** Shortest accepted signing secret, in bytes. */
const MIN_SECRET_BYTES = 32;

/** Validated settings; null = off. */
export interface LocalIdentitySettings {
  secret: string;
  testUserId: string;
}

/** Reads the settings from the environment; throws when they are unsafe. */
export function readLocalIdentitySettings(source: NodeJS.ProcessEnv): LocalIdentitySettings | null {
  if (source.LOCAL_MCP_IDENTITY !== 'true') return null;
  if (source.NODE_ENV === 'production') throw new Error('LOCAL_MCP_IDENTITY must not be set in production');
  if (source.AUTH_MODE === 'disabled') throw new Error('LOCAL_MCP_IDENTITY and AUTH_MODE=disabled must not be used together');
  const secret = source.LOCAL_MCP_SECRET ?? '';
  const testUserId = source.LOCAL_MCP_TEST_USER ?? '';
  if (Buffer.byteLength(secret) < MIN_SECRET_BYTES) throw new Error(`LOCAL_MCP_SECRET must be at least ${String(MIN_SECRET_BYTES)} bytes`);
  if (!testUserId) throw new Error('LOCAL_MCP_TEST_USER must name the test account');
  return { secret, testUserId };
}

/** One part of a token, decoded; null when it isn't a JSON object. */
function decodePart(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** True when the token claims to be a local one; nothing about it is trusted yet. */
export function claimsLocalIssuer(token: string): boolean {
  return decodePart(token.split('.')[1] ?? '')?.iss === LOCAL_ISSUER;
}

/** True when the request came from this machine. */
function isLoopback(req: Request): boolean {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
}

/** The token's identity, or null when any check fails. */
export function verifyLocalToken(settings: LocalIdentitySettings, token: string, nowSeconds: number): Identity | null {
  const [header, payload, signature, ...extra] = token.split('.');
  if (!header || !payload || !signature || extra.length > 0) return null;
  const expected = createHmac('sha256', settings.secret).update(`${header}.${payload}`).digest();
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  if (decodePart(header)?.alg !== 'HS256') return null;
  const claims = decodePart(payload);
  if (claims?.iss !== LOCAL_ISSUER || claims.aud !== LOCAL_AUDIENCE || claims.sub !== settings.testUserId) return null;
  const { iat, exp } = claims;
  if (!Number.isInteger(iat) || !Number.isInteger(exp)) return null;
  const [issuedAt, expiresAt] = [iat as number, exp as number];
  if (expiresAt <= nowSeconds || issuedAt > nowSeconds + 5 || expiresAt - issuedAt > MAX_LIFETIME_SECONDS) return null;
  return { uid: settings.testUserId, authTime: issuedAt };
}

/** The test account for a local token, or null when the request must be refused. */
export async function authenticateLocal(
  settings: LocalIdentitySettings | null,
  req: Request,
  token: string,
  findAccount: (uid: string) => Promise<AppUser | undefined>,
): Promise<{ identity: Identity; user: AppUser } | null> {
  if (!settings || !isLoopback(req)) return null;
  const identity = verifyLocalToken(settings, token, Math.floor(Date.now() / 1000));
  if (!identity) return null;
  const user = await findAccount(identity.uid);
  // the test account must exist and must not be an operator
  if (!user || user.isOperator) return null;
  return { identity, user };
}
