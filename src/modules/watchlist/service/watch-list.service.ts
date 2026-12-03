/** The watch list's rules (ADR-0046; planning spec ff-watch-list-spec §3). The account comes only from the
 * signed-in user. Each change runs in one transaction that first locks the account's row, so the limit and
 * the uniqueness check hold under concurrent requests. */
import type { Pool, PoolConnection } from 'mysql2/promise';
import { inTransaction } from '../../../db/transaction.js';
import { LOCAL_DEV_USER } from '../../../middleware/auth.js';
import type { AppUser } from '../../account/model/user.model.js';
import { mapPosition } from '../../nfl/service/nfl.service.js';
import {
  deleteEntries,
  findEntries,
  findPlayerPositions,
  findTeamCodes,
  insertEntries,
  lockAccount,
  type WatchListRow,
  type WatchReference,
} from '../model/watch-list.model.js';

/** Most entries one account may hold (spec W4). */
export const MAX_ENTRIES = 500;

/** Most IDs one add or remove accepts (spec W2). */
export const MAX_IDS_PER_CALL = 50;

/** Positions that can be watched: the ones the Player explorer lists (spec W3); team defenses are separate. */
const WATCHABLE_POSITIONS: readonly string[] = ['QB', 'RB', 'WR', 'TE', 'K'];

/** Printable ASCII, 1–16 characters; what each ID means is decided by the lookup. */
const PLAYER_ID = /^[\x20-\x7e]{1,16}$/;

/** A team defense's public ID. */
const TEAM_DEFENSE_ID = /^DEF-([A-Z]{2,3})$/;

/** Failure codes (GraphQL extensions.code, spec §3.3). */
export type WatchListErrorCode = 'BAD_INPUT' | 'NOT_FOUND' | 'LIMIT_REACHED' | 'ACCOUNT_REQUIRED';

/** A refused change; nothing was applied. */
export class WatchListError extends Error {
  /** Builds the error; playerIds names the refused IDs (NOT_FOUND only). */
  constructor(
    readonly code: WatchListErrorCode,
    message: string,
    readonly playerIds?: readonly string[],
  ) {
    super(message);
    this.name = 'WatchListError';
  }
}

/** One entry as the contract serves it. */
export interface WatchListEntry {
  /** gsis_id, or DEF-<team>. */
  playerId: string;
  kind: 'PLAYER' | 'TEAM_DEFENSE';
  name: string;
  position: string;
  team: string | null;
  addedAt: Date;
}

/** The outcome of one change. */
export interface WatchListChange {
  changed: string[];
  unchanged: string[];
  watchList: WatchListEntry[];
}

/** A row's public ID. */
function publicId(row: WatchListRow): string {
  return row.gsis_id ?? `DEF-${row.team_abbr ?? ''}`;
}

/** A row as the contract serves it. A player who left the served positions keeps his own position text. */
function toEntry(row: WatchListRow): WatchListEntry {
  const playerId = publicId(row);
  if (row.gsis_id === null) {
    return { playerId, kind: 'TEAM_DEFENSE', name: row.team_name ?? playerId, position: 'DEF', team: row.team_abbr, addedAt: row.created_at };
  }
  const position = mapPosition(row.position_group, row.position) ?? row.position ?? '';
  return { playerId, kind: 'PLAYER', name: row.display_name ?? playerId, position, team: row.latest_team, addedAt: row.created_at };
}

/** Ordered by when it was added, then by ID (spec §3.1). */
function inOrder(rows: readonly WatchListRow[]): WatchListEntry[] {
  return rows
    .map(toEntry)
    .sort((first, second) => first.addedAt.getTime() - second.addedAt.getTime() || (first.playerId < second.playerId ? -1 : 1));
}

/** Checks the IDs' count and form, and returns each distinct ID once, in the order given. */
function distinctIds(playerIds: readonly string[]): string[] {
  if (playerIds.length === 0 || playerIds.length > MAX_IDS_PER_CALL) {
    throw new WatchListError('BAD_INPUT', `send 1 to ${String(MAX_IDS_PER_CALL)} player IDs`);
  }
  if (playerIds.some((playerId) => !PLAYER_ID.test(playerId))) {
    throw new WatchListError('BAD_INPUT', 'a player ID is 1 to 16 plain characters');
  }
  return [...new Set(playerIds)];
}

/** Runs a change under the account lock. The dev bypass user (AUTH_MODE=disabled) has no account. */
async function changing<T>(pool: Pool, user: AppUser, work: (connection: PoolConnection) => Promise<T>): Promise<T> {
  const refusal = () => new WatchListError('ACCOUNT_REQUIRED', 'a watch list needs a signed-in account');
  if (user.id === LOCAL_DEV_USER.id) throw refusal();
  return inTransaction(pool, async (connection) => {
    if (!(await lockAccount(connection, user.id))) throw refusal();
    return work(connection);
  });
}

/** The IDs as references; throws NOT_FOUND naming every ID that is unknown or can't be watched. */
async function resolveReferences(connection: PoolConnection, playerIds: readonly string[]): Promise<Map<string, WatchReference>> {
  const teamOf = new Map<string, string>();
  for (const playerId of playerIds) {
    const teamAbbr = TEAM_DEFENSE_ID.exec(playerId)?.[1];
    if (teamAbbr) teamOf.set(playerId, teamAbbr);
  }
  const players = await findPlayerPositions(connection, playerIds.filter((playerId) => !teamOf.has(playerId)));
  const teams = new Set(await findTeamCodes(connection, [...teamOf.values()]));
  const watchable = new Set(
    players
      .filter((row) => WATCHABLE_POSITIONS.includes(mapPosition(row.position_group, row.position) ?? ''))
      .map((row) => row.gsis_id),
  );
  // compared in code, exactly: MySQL's comparison ignores trailing spaces
  const references = new Map<string, WatchReference>();
  for (const playerId of playerIds) {
    const teamAbbr = teamOf.get(playerId);
    if (teamAbbr !== undefined && teams.has(teamAbbr)) references.set(playerId, { gsisId: null, teamAbbr });
    if (teamAbbr === undefined && watchable.has(playerId)) references.set(playerId, { gsisId: playerId, teamAbbr: null });
  }
  const refused = playerIds.filter((playerId) => !references.has(playerId));
  if (refused.length > 0) throw new WatchListError('NOT_FOUND', 'some IDs do not exist or cannot be watched; nothing was changed', refused);
  return references;
}

/** The account's watch list. */
export async function watchList(pool: Pool, user: AppUser): Promise<WatchListEntry[]> {
  return inOrder(await findEntries(pool, user.id));
}

/** Adds entries: all of them, or none when any ID is refused or the list would be too long. */
export async function addToWatchList(pool: Pool, user: AppUser, playerIds: readonly string[]): Promise<WatchListChange> {
  return changing(pool, user, async (connection) => {
    const wanted = distinctIds(playerIds);
    const references = await resolveReferences(connection, wanted);
    const present = new Set((await findEntries(connection, user.id)).map(publicId));
    const changed = wanted.filter((playerId) => !present.has(playerId));
    if (present.size + changed.length > MAX_ENTRIES) {
      throw new WatchListError('LIMIT_REACHED', `a watch list holds at most ${String(MAX_ENTRIES)} entries; nothing was changed`);
    }
    await insertEntries(connection, user.id, changed.map((playerId) => references.get(playerId)!));
    return {
      changed,
      unchanged: wanted.filter((playerId) => present.has(playerId)),
      watchList: inOrder(await findEntries(connection, user.id)),
    };
  });
}

/** Removes entries. An ID that isn't on the list, or exists nowhere, is reported as unchanged. */
export async function removeFromWatchList(pool: Pool, user: AppUser, playerIds: readonly string[]): Promise<WatchListChange> {
  return changing(pool, user, async (connection) => {
    const wanted = distinctIds(playerIds);
    const rowIds = new Map((await findEntries(connection, user.id)).map((row) => [publicId(row), row.id]));
    const changed = wanted.filter((playerId) => rowIds.has(playerId));
    await deleteEntries(connection, user.id, changed.map((playerId) => rowIds.get(playerId)!));
    return {
      changed,
      unchanged: wanted.filter((playerId) => !rowIds.has(playerId)),
      watchList: inOrder(await findEntries(connection, user.id)),
    };
  });
}

/** Removes every entry of this account. */
export async function clearWatchList(pool: Pool, user: AppUser): Promise<WatchListChange> {
  return changing(pool, user, async (connection) => {
    const rows = await findEntries(connection, user.id);
    await deleteEntries(connection, user.id, rows.map((row) => row.id));
    return { changed: inOrder(rows).map((entry) => entry.playerId), unchanged: [], watchList: inOrder(await findEntries(connection, user.id)) };
  });
}
