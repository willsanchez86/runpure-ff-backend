/** Freshness, blocking refresh, cooldown and the per-resource reads (planning spec
 * ff-platform-integration-spec §5.1–§5.3, §5.6; ADR-0032, ADR-0038). Every platform response is validated
 * whole before one transaction writes it: lock the sync row, write, remove obsolete rows, record success.
 * A failed or malformed response writes and removes nothing; the last good data stays. */
import type { Pool, PoolConnection } from 'mysql2/promise';
import { logEvent } from '../../../lib/log.js';
import { SleeperError, sleeperRequests, type SleeperClient } from '../sleeper/client.js';
import { normalizeMatchup, normalizeRoster, normalizeTransaction, transactionRosterIds } from '../sleeper/normalize.js';
import {
  parseLeague,
  parseLeagueUsers,
  parseLeagues,
  parseMatchups,
  parseNflState,
  parsePlayerLabels,
  parseRosters,
  parseTransactions,
  type SleeperPlayerLabel,
  type UnmappedFields,
} from '../sleeper/validate.js';
import { inTransaction } from '../model/db.js';
import { addPlaceholderMembers, missingMembers, reconcileUserLeagues, recordNflStateFailure, writeLeague, writeMembers, writeNflState, writeRulesAndPositions } from '../model/league.model.js';
import { writeMatchupWeek } from '../model/matchup.model.js';
import { readLeague, readNflState, type LeagueRecord, type NflStateRecord } from '../model/read.model.js';
import { readStoredTaxi, storedRosterIds, writeRosters } from '../model/roster.model.js';
import { readSync, recordAttempt, recordCapability, recordFailure, recordForced, recordSuccess, type LeagueResource, type SyncState } from '../model/sync.model.js';
import { writeTransactionWeek } from '../model/transaction.model.js';
import { recordDiscovery, type ConnectionRecord } from '../model/connection.model.js';
import { loadMappings } from './identity.service.js';

/** The only platform of this slice. */
export const SLEEPER = 'sleeper';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Approved freshness limits (ADR-0032; spec §1). */
export const FRESHNESS_LIMITS_MS = {
  discovery: 30 * MINUTE,
  settings: 30 * MINUTE,
  members: 30 * MINUTE,
  rosters: 5 * MINUTE,
  standings: 15 * MINUTE,
  currentMatchups: 5 * MINUTE,
  completedMatchups: 24 * HOUR,
  recentTransactions: 15 * MINUTE,
  olderTransactions: 24 * HOUR,
  nflState: 24 * HOUR,
} as const;

/** A forced refresh is refused within this long of the last one (spec §5.1 step 3). */
export const COOLDOWN_MS = 60_000;

/** A resource's limit; matchups and transactions depend on the week relative to the current one. */
export function freshnessLimitMs(resource: LeagueResource, week: number, currentWeek: number): number {
  switch (resource) {
    case 'matchups':
      return week >= currentWeek ? FRESHNESS_LIMITS_MS.currentMatchups : FRESHNESS_LIMITS_MS.completedMatchups;
    case 'transactions':
      return week >= currentWeek - 1 ? FRESHNESS_LIMITS_MS.recentTransactions : FRESHNESS_LIMITS_MS.olderTransactions;
    default:
      return FRESHNESS_LIMITS_MS[resource];
  }
}

/** Fresh = a success within the limit, and not invalidated since (spec §5.1 step 1). */
export function isFresh(state: SyncState | undefined, limitMs: number, nowMs: number): boolean {
  if (!state?.successAt) return false;
  if (state.freshVersion !== state.invalidationVersion) return false;
  return nowMs - state.successAt.getTime() <= limitMs;
}

/** True while a forced refresh of the resource is in its cooldown. */
export function inCooldown(state: SyncState | undefined, nowMs: number): boolean {
  return state?.forcedAt !== undefined && state.forcedAt !== null && nowMs - state.forcedAt.getTime() < COOLDOWN_MS;
}

/** The week a resource row is keyed by (0 when the resource is not weekly). */
function syncWeek(resource: LeagueResource, week: number): number {
  return resource === 'matchups' || resource === 'transactions' ? week : 0;
}

/** Dependencies, injectable for tests. */
export interface RefreshDeps {
  pool: Pool;
  client: SleeperClient;
  now?: () => Date;
}

/** A league status after which every week is final (spec §5.5). */
const COMPLETE_STATUS = 'complete';

/** After a failed NFL state read, no new read is tried for this long (security review, 2026-12-01). */
export const NFL_STATE_RETRY_MS = 5 * MINUTE;

/** Most player labels held in memory (the players map is read at most daily; spec §1). */
const MAX_LABELS = 5_000;

/** What one ensureFresh call did. */
export type RefreshOutcome = 'fresh' | 'cooldown' | 'refreshed' | 'failed';

/** Refreshes platform data on request (ADR-0032). One instance per process; holds the in-flight map. */
export class RefreshService {
  private readonly pool: Pool;
  private readonly client: SleeperClient;
  private readonly now: () => Date;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  /** Keys logged today; cleared when the day changes so it never grows without bound. */
  private readonly unmappedLogged = new Set<string>();
  private unmappedDay = '';
  /** When the last NFL state read failed; no new read is tried within NFL_STATE_RETRY_MS of it. */
  private nflStateFailedAt = 0;

  /** Builds the service. */
  constructor(deps: RefreshDeps) {
    this.pool = deps.pool;
    this.client = deps.client;
    this.now = deps.now ?? (() => new Date());
  }

  /** Logs unmapped field paths at most once per league, endpoint and day (Appendix A rule 3). */
  private logUnmapped(scope: string, endpoint: string, unmapped: UnmappedFields): void {
    if (unmapped.size === 0) return;
    const day = this.now().toISOString().slice(0, 10);
    if (day !== this.unmappedDay) {
      this.unmappedLogged.clear();
      this.unmappedDay = day;
    }
    const key = `${scope}:${endpoint}`;
    if (this.unmappedLogged.has(key)) return;
    this.unmappedLogged.add(key);
    logEvent('platform.unmapped_field', { scope, endpoint, fields: [...unmapped].sort().join(',') });
  }

  /** Runs `work` once per key at a time; concurrent callers share its result. */
  private coalesce<T>(key: string, work: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    const call = work().finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, call);
    return call;
  }

  /**
   * The stored NFL state, refreshed when older than 24 hours; undefined only when never retrieved. With
   * `call: false` (a RETAINED viewer, spec §5.6) the stored copy is returned and no platform call is made.
   * After a failed read, no new read is tried for NFL_STATE_RETRY_MS (security review, 2026-12-01).
   */
  async nflState(options: { call?: boolean } = {}): Promise<NflStateRecord | undefined> {
    const stored = await readNflState(this.pool, SLEEPER);
    const nowMs = this.now().getTime();
    if (stored && nowMs - stored.retrievedAt.getTime() <= FRESHNESS_LIMITS_MS.nflState) return stored;
    if (options.call === false || nowMs - this.nflStateFailedAt < NFL_STATE_RETRY_MS) return stored;
    await this.coalesce('nfl_state', async () => {
      const at = this.now();
      try {
        const unmapped: UnmappedFields = new Set();
        const state = parseNflState(await this.client.get(sleeperRequests.nflState()), unmapped);
        this.logUnmapped('nfl', 'nfl_state', unmapped);
        await inTransaction(this.pool, (connection) => writeNflState(connection, SLEEPER, state, at));
      } catch (error) {
        this.nflStateFailedAt = at.getTime();
        const code = error instanceof SleeperError ? error.code : null;
        logEvent('platform.error', { resource: 'nfl_state', code: code ?? 'internal' }, 'warn');
        if (stored && code) await inTransaction(this.pool, (connection) => recordNflStateFailure(connection, SLEEPER, at, code));
      }
    });
    return readNflState(this.pool, SLEEPER);
  }

  /** The current week: the platform's leg, else its week; 1 before any state exists. `call: false` never calls. */
  async currentWeek(options: { call?: boolean } = {}): Promise<number> {
    const state = await this.nflState(options);
    return state?.leg ?? state?.week ?? 1;
  }

  /**
   * Blocking refresh of one league resource (spec §5.1). Fresh and not forced: nothing. Forced within the
   * cooldown: nothing. Otherwise one coalesced read, written in one transaction. Never throws: the outcome
   * is returned (the daily job counts failures), a platform failure is recorded on the sync row, and the
   * last good data stays.
   */
  async ensureFresh(leagueId: number, resource: LeagueResource, week: number, options: { force?: boolean } = {}): Promise<RefreshOutcome> {
    const keyedWeek = syncWeek(resource, week);
    const state = await readSync(this.pool, leagueId, resource, keyedWeek);
    const nowMs = this.now().getTime();
    const currentWeek = resource === 'matchups' || resource === 'transactions' ? await this.currentWeek() : 0;
    const limit = freshnessLimitMs(resource, keyedWeek, currentWeek);
    if (options.force) {
      if (inCooldown(state, nowMs)) {
        logEvent('platform.cache', { resource, league: leagueId, outcome: 'cooldown' });
        return 'cooldown';
      }
      await inTransaction(this.pool, (connection) => recordForced(connection, leagueId, resource, keyedWeek, this.now()));
    } else if (isFresh(state, limit, nowMs)) {
      logEvent('platform.cache', { resource, league: leagueId, outcome: 'fresh' });
      return 'fresh';
    }
    logEvent('platform.cache', { resource, league: leagueId, outcome: state?.successAt ? 'stale' : 'miss' });
    // rosters and standings share one endpoint (spec §5.1)
    const readResource = resource === 'standings' ? 'rosters' : resource;
    const ok = await this.coalesce(`${String(leagueId)}:${readResource}:${String(keyedWeek)}`, () => this.refresh(leagueId, readResource, keyedWeek));
    return ok ? 'refreshed' : 'failed';
  }

  /** One read of a resource and its write; returns false on failure. Failures are recorded, never thrown. */
  private async refresh(leagueId: number, resource: LeagueResource, week: number): Promise<boolean> {
    const league = await readLeague(this.pool, leagueId);
    if (!league) return false;
    const startedAt = this.now();
    const startedVersion = await inTransaction(this.pool, (connection) => recordAttempt(connection, leagueId, resource, week, startedAt));
    try {
      switch (resource) {
        case 'settings':
          await this.refreshSettings(league, startedVersion);
          break;
        case 'members':
          await this.refreshMembers(league, startedVersion);
          break;
        case 'rosters':
        case 'standings':
          await this.refreshRosters(league, startedVersion);
          break;
        case 'matchups':
          await this.refreshMatchups(league, week, startedVersion);
          break;
        case 'transactions':
          await this.refreshTransactions(league, week, startedVersion);
          break;
      }
      return true;
    } catch (error) {
      // only a platform failure is a PlatformError value; anything else is logged and the data stays as it was
      if (!(error instanceof SleeperError)) {
        logEvent('platform.error', { resource, league: leagueId, message: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }, 'error');
        return false;
      }
      logEvent('platform.error', { resource, league: leagueId, code: error.code }, 'warn');
      await inTransaction(this.pool, async (connection) => {
        await recordFailure(connection, leagueId, resource, week, this.now(), error.code);
        if (resource === 'rosters') await recordFailure(connection, leagueId, 'standings', 0, this.now(), error.code);
      });
      return false;
    }
  }

  /**
   * Locks the resource's sync row, runs the write, records success (spec §2.3 "Atomicity"). A transactions
   * write may invalidate rosters, so it locks the rosters sync row first: the same order a roster write
   * uses (rosters sync row, then teams), so the two never deadlock (review, 2026-12-01).
   */
  private async writeLocked(league: LeagueRecord, resource: LeagueResource, week: number, startedVersion: number, write: (connection: PoolConnection) => Promise<void>): Promise<void> {
    await inTransaction(this.pool, async (connection) => {
      if (resource === 'transactions') await readSync(connection, league.id, 'rosters', 0, true);
      await readSync(connection, league.id, resource, week, true);
      await write(connection);
      await recordSuccess(connection, league.id, resource, week, this.now(), startedVersion);
    });
  }

  /** Settings: the league row, every scoring rule and every lineup position. */
  private async refreshSettings(league: LeagueRecord, startedVersion: number): Promise<void> {
    const unmapped: UnmappedFields = new Set();
    const parsed = parseLeague(await this.client.get(sleeperRequests.league(league.sourceLeagueId)), league.sourceLeagueId, unmapped);
    this.logUnmapped(String(league.id), 'league', unmapped);
    await this.writeLocked(league, 'settings', 0, startedVersion, async (connection) => {
      await writeLeague(connection, league.sourceCode, parsed);
      await writeRulesAndPositions(connection, league.id, parsed);
    });
  }

  /** Members: platform users and members; departed members get left_at. */
  private async refreshMembers(league: LeagueRecord, startedVersion: number): Promise<void> {
    const unmapped: UnmappedFields = new Set();
    const users = parseLeagueUsers(await this.client.get(sleeperRequests.leagueUsers(league.sourceLeagueId)), league.sourceLeagueId, unmapped);
    this.logUnmapped(String(league.id), 'league_users', unmapped);
    await this.writeLocked(league, 'members', 0, startedVersion, (connection) => writeMembers(connection, league.sourceCode, league.id, users, this.now()));
  }

  /** Before a write that references users: one members read when any is unknown (spec §2.3). */
  private async ensureReferencedMembers(league: LeagueRecord, userIds: Iterable<string>): Promise<void> {
    const connection = await this.pool.getConnection();
    let missing: string[];
    try {
      missing = await missingMembers(connection, league.id, userIds);
    } finally {
      connection.release();
    }
    if (missing.length > 0) await this.refresh(league.id, 'members', 0);
  }

  /** Rosters and standings: one read refreshes both (spec §5.1, §5.2). */
  private async refreshRosters(league: LeagueRecord, startedVersion: number): Promise<void> {
    const unmapped: UnmappedFields = new Set();
    const rosters = parseRosters(await this.client.get(sleeperRequests.rosters(league.sourceLeagueId)), league.sourceLeagueId, unmapped);
    this.logUnmapped(String(league.id), 'rosters', unmapped);
    const referenced = rosters.flatMap((roster) => [...(roster.ownerId ? [roster.ownerId] : []), ...(roster.coOwners ?? [])]);
    await this.ensureReferencedMembers(league, referenced);
    const standingsVersion = (await readSync(this.pool, league.id, 'standings', 0))?.invalidationVersion ?? 0;
    await this.writeLocked(league, 'rosters', 0, startedVersion, async (connection) => {
      const at = this.now();
      await addPlaceholderMembers(connection, league.sourceCode, league.id, await missingMembers(connection, league.id, referenced), at);
      const storedTaxi = await readStoredTaxi(connection, league.id);
      const normalized = rosters.map((roster) => normalizeRoster(roster, league.status, storedTaxi.get(roster.rosterId)));
      const ids = normalized.flatMap((roster) => Object.values(roster.groups).flatMap((slots) => (slots ?? []).map((slot) => slot.sourcePlayerId)));
      const mappings = await loadMappings(connection, league.sourceCode, ids);
      const summary = await writeRosters(connection, league.id, normalized, mappings);
      await recordCapability(connection, league.id, 'co_owners', at, rosters.some((roster) => roster.coOwners !== undefined));
      await recordCapability(connection, league.id, 'taxi', at, rosters.some((roster) => roster.taxi !== undefined));
      await recordSuccess(connection, league.id, 'standings', 0, at, standingsVersion);
      logEvent('platform.sync', { resource: 'rosters', league: league.id, teams: summary.teams, removedSlots: summary.removedSlots, removedCoOwners: summary.removedCoOwners, absentTeams: summary.absentTeams });
    });
  }

  /** Ensures every referenced roster is stored, reading rosters once when one is missing; else MALFORMED. */
  private async ensureRosters(league: LeagueRecord, rosterIds: Iterable<number>): Promise<void> {
    const wanted = [...new Set(rosterIds)];
    const connection = await this.pool.getConnection();
    let stored: Set<number>;
    try {
      stored = await storedRosterIds(connection, league.id);
    } finally {
      connection.release();
    }
    if (wanted.every((rosterId) => stored.has(rosterId))) return;
    await this.refresh(league.id, 'rosters', 0);
  }

  /** Throws MALFORMED_RESPONSE when a referenced roster still isn't stored. */
  private async requireRosters(connection: PoolConnection, league: LeagueRecord, rosterIds: Iterable<number>): Promise<void> {
    const stored = await storedRosterIds(connection, league.id);
    for (const rosterId of rosterIds) {
      if (!stored.has(rosterId)) throw new SleeperError('MALFORMED_RESPONSE', 'response references a team the league does not have');
    }
  }

  /** One week's matchups (spec §5.5: final weeks are re-read for corrections, never pruned). */
  private async refreshMatchups(league: LeagueRecord, week: number, startedVersion: number): Promise<void> {
    const unmapped: UnmappedFields = new Set();
    const matchups = parseMatchups(await this.client.get(sleeperRequests.matchups(league.sourceLeagueId, week)), unmapped);
    this.logUnmapped(String(league.id), 'matchups', unmapped);
    const rosterIds = matchups.map((matchup) => matchup.rosterId);
    await this.ensureRosters(league, rosterIds);
    const currentWeek = await this.currentWeek();
    const isFinal = league.status === COMPLETE_STATUS || week < currentWeek;
    await this.writeLocked(league, 'matchups', week, startedVersion, async (connection) => {
      await this.requireRosters(connection, league, rosterIds);
      const normalized = matchups.map(normalizeMatchup);
      const ids = normalized.flatMap((matchup) => [...(matchup.starters ?? []), ...(matchup.bench ?? [])].map((slot) => slot.sourcePlayerId));
      const mappings = await loadMappings(connection, league.sourceCode, ids);
      const summary = await writeMatchupWeek(connection, league.id, week, normalized, mappings, isFinal);
      const scoresSent = matchups.some((matchup) => matchup.startersPoints !== undefined || matchup.playersPoints !== undefined);
      await recordCapability(connection, league.id, 'player_scores', this.now(), scoresSent);
      logEvent('platform.sync', { resource: 'matchups', league: league.id, week, teams: summary.teams, removedTeams: summary.removedTeams, removedSlots: summary.removedSlots, corrections: summary.corrections });
    });
  }

  /** One week's transactions (upsert only; spec §5.3 invalidation). */
  private async refreshTransactions(league: LeagueRecord, week: number, startedVersion: number): Promise<void> {
    const unmapped: UnmappedFields = new Set();
    const transactions = parseTransactions(await this.client.get(sleeperRequests.transactions(league.sourceLeagueId, week)), unmapped);
    this.logUnmapped(String(league.id), 'transactions', unmapped);
    const normalized = transactions.map(normalizeTransaction);
    const rosterIds = normalized.flatMap((transaction) => [...transactionRosterIds(transaction)]);
    const creators = normalized.flatMap((transaction) => (transaction.creatorSourceUserId ? [transaction.creatorSourceUserId] : []));
    await this.ensureRosters(league, rosterIds);
    await this.ensureReferencedMembers(league, creators);
    await this.writeLocked(league, 'transactions', week, startedVersion, async (connection) => {
      await this.requireRosters(connection, league, rosterIds);
      await addPlaceholderMembers(connection, league.sourceCode, league.id, await missingMembers(connection, league.id, creators), this.now());
      const ids = normalized.flatMap((transaction) => transaction.players.map((player) => player.sourcePlayerId));
      const mappings = await loadMappings(connection, league.sourceCode, ids);
      const summary = await writeTransactionWeek(connection, league.id, week, normalized, mappings);
      logEvent('platform.sync', { resource: 'transactions', league: league.id, week, transactions: summary.transactions, invalidated: summary.invalidated, absent: summary.absent });
    });
  }

  private labels = new Map<string, SleeperPlayerLabel>();
  private labelsFetchedAt = 0;

  /**
   * Display labels for unresolved IDs (spec §1): Sleeper's players map is read at most once a day, only
   * when an ID without a label is asked for, and only the requested IDs are kept, in memory, never stored.
   */
  async playerLabels(sourcePlayerIds: readonly string[]): Promise<Map<string, SleeperPlayerLabel>> {
    const missing = sourcePlayerIds.filter((playerId) => !this.labels.has(playerId));
    if (missing.length > 0 && this.now().getTime() - this.labelsFetchedAt > 24 * HOUR) {
      this.labelsFetchedAt = this.now().getTime();
      try {
        const fetched = parsePlayerLabels(await this.client.get(sleeperRequests.players()), new Set(missing));
        // bounded: labels are a convenience, re-read at most daily
        if (this.labels.size + fetched.size > MAX_LABELS) this.labels.clear();
        for (const [playerId, label] of fetched) this.labels.set(playerId, label);
      } catch (error) {
        logEvent('platform.error', { resource: 'players', code: error instanceof SleeperError ? error.code : 'internal' }, 'warn');
      }
    }
    return new Map(sourcePlayerIds.flatMap((playerId) => {
      const label = this.labels.get(playerId);
      return label ? [[playerId, label] as const] : [];
    }));
  }

  /**
   * League discovery for one connection and season (spec §5.6), only from a fully validated response:
   * league rows upserted, links reconciled (left_at set and cleared; other seasons untouched). The
   * connection's state is written under its generation guard. Returns false when the call failed.
   */
  async discover(connection: ConnectionRecord, season: number, options: { force?: boolean } = {}): Promise<boolean> {
    const nowMs = this.now().getTime();
    const fresh = connection.syncSeason === season && connection.syncSuccessAt !== null && nowMs - connection.syncSuccessAt.getTime() <= FRESHNESS_LIMITS_MS.discovery;
    if (fresh && !options.force) return true;
    return this.coalesce(`discovery:${String(connection.id)}:${String(season)}`, async (): Promise<boolean> => {
      const attemptAt = this.now();
      try {
        const unmapped: UnmappedFields = new Set();
        const leagues = parseLeagues(await this.client.get(sleeperRequests.leagues(connection.sourceUserId, season)), season, unmapped);
        this.logUnmapped(`connection:${String(connection.id)}`, 'leagues', unmapped);
        await inTransaction(this.pool, async (db) => {
          const leagueIds: number[] = [];
          for (const league of leagues) leagueIds.push(await writeLeague(db, connection.sourceCode, league));
          const departed = await reconcileUserLeagues(db, connection.sourceCode, connection.sourceUserId, season, leagueIds, attemptAt);
          await recordDiscovery(db, connection.id, connection.generation, { attemptAt, successAt: this.now(), season });
          logEvent('platform.sync', { resource: 'discovery', connection: connection.id, leagues: leagueIds.length, departed });
        });
        return true;
      } catch (error) {
        if (!(error instanceof SleeperError)) {
          logEvent('platform.error', { resource: 'discovery', connection: connection.id, message: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }, 'error');
          return false;
        }
        logEvent('platform.error', { resource: 'discovery', connection: connection.id, code: error.code }, 'warn');
        await recordDiscovery(this.pool, connection.id, connection.generation, { attemptAt, errorCode: error.code, season });
        return false;
      }
    });
  }
}
