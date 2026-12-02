/** Connect, disconnect and reconnect (planning spec ff-platform-integration-spec §5.6, §6.5, §6.6; ADR-0034).
 * The account comes only from the signed-in user; every connection write matches `id` and `user_id` and
 * carries the generation guard. Linking a username proves nothing about who owns it (PI-R02). */
import type { Pool } from 'mysql2/promise';
import { logEvent } from '../../../lib/log.js';
import { LOCAL_DEV_USER } from '../../../middleware/auth.js';
import type { AppUser } from '../../account/model/user.model.js';
import { SleeperError, sleeperRequests, type SleeperClient } from '../sleeper/client.js';
import { parseUser } from '../sleeper/validate.js';
import { inTransaction } from '../model/db.js';
import {
  activateConnection,
  countActiveConnections,
  deactivateConnection,
  findConnectionForUser,
  lockAccountConnections,
  recordDiscovery,
  type ConnectionRecord,
} from '../model/connection.model.js';
import { writePlatformUsers } from '../model/league.model.js';
import { firstImport } from './import.service.js';
import { SLEEPER, type RefreshService } from './refresh.service.js';

/** Mutation failure codes (GraphQL extensions.code, spec §6.6). */
export type PlatformMutationCode = 'BAD_INPUT' | 'NOT_FOUND' | 'ACCOUNT_REQUIRED' | 'PLATFORM_ERROR' | 'CONNECTION_LIMIT' | 'CONNECT_COOLDOWN';

/** A mutation failure the GraphQL layer turns into a GraphQLError. */
export class PlatformMutationError extends Error {
  /** Builds the error; platformCode is set for PLATFORM_ERROR. */
  constructor(
    readonly code: PlatformMutationCode,
    message: string,
    readonly platformCode?: string,
    /** CONNECT_COOLDOWN only: when the next attempt is accepted. */
    readonly retryAt?: Date,
  ) {
    super(message);
    this.name = 'PlatformMutationError';
  }
}

/** Sleeper usernames accepted by connect (spec §5.6). */
const USERNAME = /^[A-Za-z0-9_]{1,32}$/;

/** Reconnect returns the current state without calls within this long of the last attempt. */
const RECONNECT_COOLDOWN_MS = 60_000;

/** Most active Sleeper connections per account (owner, 2026-12-01). */
export const MAX_ACTIVE_CONNECTIONS = 5;

/** One connectSleeper attempt per account per this long, failed attempts included (owner, 2026-12-01). */
export const CONNECT_COOLDOWN_MS = 60_000;

/** Last connectSleeper attempt per account. Checked and set synchronously, so concurrent requests in this
 * process can't both pass; entries older than the cooldown are dropped as the map is used. */
const connectAttempts = new Map<string, number>();

/**
 * Claims the account's connect attempt, or throws CONNECT_COOLDOWN. Synchronous (no await between the check
 * and the set), so two concurrent requests can't both pass. Every attempt counts, whatever its outcome.
 */
function claimConnectAttempt(userId: string, nowMs: number): void {
  for (const [account, at] of connectAttempts) if (nowMs - at >= CONNECT_COOLDOWN_MS) connectAttempts.delete(account);
  const last = connectAttempts.get(userId);
  if (last !== undefined) {
    throw new PlatformMutationError('CONNECT_COOLDOWN', 'one connect attempt per minute', undefined, new Date(last + CONNECT_COOLDOWN_MS));
  }
  connectAttempts.set(userId, nowMs);
}

/** Forgets every recorded connect attempt (tests only). */
export function resetConnectAttempts(): void {
  connectAttempts.clear();
}

/** The CONNECTION_LIMIT error. */
const connectionLimit = (): PlatformMutationError =>
  new PlatformMutationError('CONNECTION_LIMIT', `at most ${String(MAX_ACTIVE_CONNECTIONS)} active Sleeper connections per account`);

/** Dependencies, injectable for tests. */
export interface ConnectionDeps {
  pool: Pool;
  client: SleeperClient;
  refresh: RefreshService;
  now?: () => Date;
}

/** The dev bypass user (AUTH_MODE=disabled) has no users row, so it can't connect (spec §5.6). */
function requireAccount(user: AppUser): void {
  if (user.id === LOCAL_DEV_USER.id) throw new PlatformMutationError('ACCOUNT_REQUIRED', 'connecting a platform needs a signed-in account');
}

/** Reads a Sleeper user, turning a platform failure into PLATFORM_ERROR. */
async function readSleeperUser(client: SleeperClient, usernameOrId: string) {
  try {
    return parseUser(await client.get(sleeperRequests.user(usernameOrId)));
  } catch (error) {
    if (error instanceof SleeperError) throw new PlatformMutationError('PLATFORM_ERROR', 'Sleeper could not be read', error.code);
    throw error;
  }
}

/** Connects the viewer to a Sleeper username (spec §5.6) and runs the first import. */
export async function connectSleeper(deps: ConnectionDeps, user: AppUser, rawUsername: string): Promise<ConnectionRecord> {
  requireAccount(user);
  const now = deps.now ?? (() => new Date());
  // limits before any outbound call (owner, 2026-12-01): the cooldown first, claimed synchronously
  claimConnectAttempt(user.id, now().getTime());
  const username = rawUsername.trim();
  if (!USERNAME.test(username)) throw new PlatformMutationError('BAD_INPUT', 'a Sleeper username is 1–32 letters, digits or underscores');
  if ((await countActiveConnections(deps.pool, user.id, SLEEPER)) >= MAX_ACTIVE_CONNECTIONS) throw connectionLimit();
  const sleeperUser = await readSleeperUser(deps.client, username);
  const { id } = await inTransaction(deps.pool, async (connection) => {
    // re-checked under the account lock, so concurrent connects (any process) can't pass the limit
    const active = await lockAccountConnections(connection, user.id, SLEEPER);
    if (!active.includes(sleeperUser.userId) && active.length >= MAX_ACTIVE_CONNECTIONS) throw connectionLimit();
    await writePlatformUsers(connection, SLEEPER, [sleeperUser]);
    return activateConnection(connection, user.id, SLEEPER, sleeperUser.userId, now());
  });
  logEvent('platform.sync', { action: 'connect', connection: id });
  const record = await findConnectionForUser(deps.pool, id, user.id);
  if (!record) throw new PlatformMutationError('NOT_FOUND', 'connection not found');
  await firstImport(deps.pool, deps.refresh, record);
  return (await findConnectionForUser(deps.pool, id, user.id)) ?? record;
}

/** Disconnects (spec §5.6): inactive, disconnected_at, generation + 1; nothing deleted. */
export async function disconnectPlatform(deps: ConnectionDeps, user: AppUser, connectionId: number): Promise<ConnectionRecord> {
  const now = deps.now ?? (() => new Date());
  await inTransaction(deps.pool, async (connection) => {
    const current = await findConnectionForUser(connection, connectionId, user.id, true);
    if (!current) throw new PlatformMutationError('NOT_FOUND', 'connection not found');
    if (current.status === 'inactive') return;
    await deactivateConnection(connection, connectionId, user.id, current.generation, now());
  });
  logEvent('platform.sync', { action: 'disconnect', connection: connectionId });
  const record = await findConnectionForUser(deps.pool, connectionId, user.id);
  if (!record) throw new PlatformMutationError('NOT_FOUND', 'connection not found');
  return record;
}

/** Reconnects by the stable platform user ID (spec §5.6) and runs the first import; within 60 s of the last attempt, no calls. */
export async function reconnectPlatform(deps: ConnectionDeps, user: AppUser, connectionId: number): Promise<ConnectionRecord> {
  requireAccount(user);
  const now = deps.now ?? (() => new Date());
  const current = await findConnectionForUser(deps.pool, connectionId, user.id);
  if (!current) throw new PlatformMutationError('NOT_FOUND', 'connection not found');
  if (current.syncAttemptAt && now().getTime() - current.syncAttemptAt.getTime() < RECONNECT_COOLDOWN_MS) return current;
  // reactivating an inactive connection counts toward the limit, checked before any outbound call
  if (current.status === 'inactive' && (await countActiveConnections(deps.pool, user.id, SLEEPER)) >= MAX_ACTIVE_CONNECTIONS) throw connectionLimit();
  let sleeperUser;
  try {
    sleeperUser = await readSleeperUser(deps.client, current.sourceUserId);
  } catch (error) {
    // an unknown user means the account must be linked again (health RECONNECT_NEEDED, spec §5.7)
    if (error instanceof PlatformMutationError && error.platformCode) {
      await recordDiscovery(deps.pool, current.id, current.generation, { attemptAt: now(), errorCode: error.platformCode, season: current.syncSeason ?? now().getUTCFullYear() });
    }
    throw error;
  }
  if (sleeperUser.userId !== current.sourceUserId) throw new PlatformMutationError('PLATFORM_ERROR', 'Sleeper returned another user', 'MALFORMED_RESPONSE');
  await inTransaction(deps.pool, async (connection) => {
    const active = await lockAccountConnections(connection, user.id, SLEEPER);
    if (!active.includes(current.sourceUserId) && active.length >= MAX_ACTIVE_CONNECTIONS) throw connectionLimit();
    await writePlatformUsers(connection, SLEEPER, [sleeperUser]);
    await activateConnection(connection, user.id, SLEEPER, current.sourceUserId, now());
  });
  logEvent('platform.sync', { action: 'reconnect', connection: connectionId });
  const record = await findConnectionForUser(deps.pool, connectionId, user.id);
  if (!record) throw new PlatformMutationError('NOT_FOUND', 'connection not found');
  await firstImport(deps.pool, deps.refresh, record);
  return (await findConnectionForUser(deps.pool, connectionId, user.id)) ?? record;
}
