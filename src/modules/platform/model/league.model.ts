/** Writes for leagues, rules, positions, platform users, members, discovery links and NFL state (planning
 * spec ff-platform-integration-spec §2.2, §2.3, §5.6; Appendix A §A1–§A7, §A11). fantasy_league has more
 * than one unique key, so it is written by explicit insert and update after a locking read, never by
 * ON DUPLICATE KEY UPDATE (R32; owner, 2026-12-01). */
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { logEvent } from '../../../lib/log.js';
import type { SleeperLeague, SleeperLeagueSettings, SleeperLeagueUser, SleeperNflState } from '../sleeper/validate.js';
import { upsertRows, type SqlValue } from './db.js';
import { removePositionsFrom, removeScoringRules } from './removal.model.js';

/** Settings field → fantasy_league column (Appendix A §A3). */
export const SETTINGS_COLUMNS: Readonly<Record<keyof SleeperLeagueSettings, string>> = {
  leagueType: 'league_type',
  isBestBall: 'is_best_ball',
  startWeek: 'start_week',
  lastScoredWeek: 'last_scored_week',
  leagueAverageMatch: 'league_average_match',
  playoffWeekStart: 'playoff_week_start',
  playoffTeams: 'playoff_teams',
  playoffType: 'playoff_type',
  playoffRoundType: 'playoff_round_type',
  playoffSeedType: 'playoff_seed_type',
  reserveSlots: 'reserve_slots',
  reserveAllowsOut: 'reserve_allows_out',
  reserveAllowsDoubtful: 'reserve_allows_doubtful',
  reserveAllowsSuspended: 'reserve_allows_suspended',
  reserveAllowsNa: 'reserve_allows_na',
  reserveAllowsDnr: 'reserve_allows_dnr',
  reserveAllowsCovid: 'reserve_allows_covid',
  taxiSlots: 'taxi_slots',
  taxiYears: 'taxi_years',
  taxiAllowsVeterans: 'taxi_allows_veterans',
  taxiDeadlineWeek: 'taxi_deadline_week',
  benchLock: 'bench_lock',
  capacityOverride: 'capacity_override',
  addsDisabled: 'adds_disabled',
  offseasonAddsAllowed: 'offseason_adds_allowed',
  waiverType: 'waiver_type',
  waiverBudget: 'waiver_budget',
  waiverBidMin: 'waiver_bid_min',
  waiverClearDays: 'waiver_clear_days',
  waiverDayOfWeek: 'waiver_day_of_week',
  dailyWaivers: 'daily_waivers',
  dailyWaiversHour: 'daily_waivers_hour',
  dailyWaiversDaysCode: 'daily_waivers_days_code',
  dailyWaiversLastRan: 'daily_waivers_last_ran',
  tradeDeadlineWeek: 'trade_deadline_week',
  tradesDisabled: 'trades_disabled',
  tradeReviewDays: 'trade_review_days',
  vetoVotesNeeded: 'veto_votes_needed',
  vetoAutoPoll: 'veto_auto_poll',
  pickTradingAllowed: 'pick_trading_allowed',
};

const SETTINGS_FIELDS = Object.keys(SETTINGS_COLUMNS) as (keyof SleeperLeagueSettings)[];

/** Column → value pairs of a league's row (everything but id and source_code/source_league_id). */
function leagueValues(league: SleeperLeague): [string, SqlValue][] {
  return [
    ['season', league.season],
    ['name', league.name],
    ['status', league.status],
    ['season_type', league.seasonType],
    ['total_rosters', league.totalRosters],
    ['previous_source_league_id', league.previousLeagueId],
    ...SETTINGS_FIELDS.map((field): [string, SqlValue] => [SETTINGS_COLUMNS[field], league.settings[field]]),
  ];
}

interface IdRow extends RowDataPacket {
  id: number;
}

/** Known league statuses (Appendix A §A2); others are stored as sent and logged. */
const KNOWN_STATUSES = new Set(['pre_draft', 'drafting', 'in_season', 'complete']);

/**
 * Inserts or updates one league's row by its natural key, inside the caller's transaction (spec §2.3):
 * a locking read, then INSERT without id or UPDATE by id. Returns the league's id. A concurrent first
 * import ends in a deadlock or a duplicate on uq_fantasy_league_source, which inTransaction retries once.
 */
export async function writeLeague(connection: PoolConnection, sourceCode: string, league: SleeperLeague): Promise<number> {
  if (!KNOWN_STATUSES.has(league.status)) logEvent('platform.anomaly', { kind: 'league_status', status: league.status }, 'warn');
  const [found] = await connection.query<IdRow[]>(
    'SELECT id FROM fantasy_league WHERE source_code = ? AND source_league_id = ? FOR UPDATE',
    [sourceCode, league.leagueId],
  );
  const values = leagueValues(league);
  const existing = found[0];
  if (!existing) {
    const columns = ['source_code', 'source_league_id', ...values.map(([column]) => column)];
    const [result] = await connection.query<ResultSetHeader>(
      `INSERT INTO fantasy_league (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      [sourceCode, league.leagueId, ...values.map(([, value]) => value)],
    );
    return result.insertId;
  }
  // an update that sets the current values changes nothing, so the row's timestamps stay
  await connection.query(`UPDATE fantasy_league SET ${values.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`, [
    ...values.map(([, value]) => value),
    existing.id,
  ]);
  return Number(existing.id);
}

/** Upserts every scoring rule and lineup position, then removes the ones no longer sent (ADR-0038). */
export async function writeRulesAndPositions(connection: PoolConnection, leagueId: number, league: SleeperLeague): Promise<void> {
  if (league.scoring.length > 0) {
    await upsertRows(
      connection,
      'fantasy_league_scoring_rule',
      ['league_id', 'stat_key', 'points'],
      ['points'],
      league.scoring.map((rule) => [leagueId, rule.statKey, rule.points]),
    );
  }
  await removeScoringRules(connection, leagueId, league.scoring.map((rule) => rule.statKey));
  if (league.positions.length > 0) {
    await upsertRows(
      connection,
      'fantasy_league_position',
      ['league_id', 'slot_index', 'slot_code'],
      ['slot_code'],
      league.positions.map((code, slotIndex) => [leagueId, slotIndex, code]),
    );
  }
  await removePositionsFrom(connection, leagueId, league.positions.length);
}

/** Upserts platform users. A username not sent keeps the stored one (Appendix A §A7). */
export async function writePlatformUsers(
  connection: PoolConnection,
  sourceCode: string,
  users: readonly { userId: string; username: string | null | undefined; displayName: string | null }[],
): Promise<void> {
  if (users.length === 0) return;
  const rows = users.map((user) => [sourceCode, user.userId, user.username ?? null, user.displayName]);
  const placeholders = rows.map(() => '(?, ?, ?, ?)').join(', ');
  await connection.query(
    `INSERT INTO platform_user (source_code, source_user_id, username, display_name) VALUES ${placeholders} AS new
     ON DUPLICATE KEY UPDATE username = COALESCE(new.username, platform_user.username), display_name = new.display_name`,
    rows.flat(),
  );
}

/** Writes a league's members from a validated users response; members no longer listed get left_at (kept). */
export async function writeMembers(connection: PoolConnection, sourceCode: string, leagueId: number, users: readonly SleeperLeagueUser[], at: Date): Promise<void> {
  await writePlatformUsers(connection, sourceCode, users);
  if (users.length > 0) {
    await upsertRows(
      connection,
      'fantasy_league_member',
      ['league_id', 'source_code', 'source_user_id', 'team_name', 'is_commissioner', 'left_at'],
      ['team_name', 'is_commissioner', 'left_at'],
      users.map((user) => [leagueId, sourceCode, user.userId, user.teamName, user.isCommissioner, null]),
    );
  }
  const listed = users.map((user) => user.userId);
  const [result] =
    listed.length === 0
      ? await connection.query<ResultSetHeader>('UPDATE fantasy_league_member SET left_at = ? WHERE league_id = ? AND left_at IS NULL', [at, leagueId])
      : await connection.query<ResultSetHeader>(
          'UPDATE fantasy_league_member SET left_at = ? WHERE league_id = ? AND left_at IS NULL AND source_user_id NOT IN (?)',
          [at, leagueId, listed],
        );
  if (result.affectedRows > 0) logEvent('platform.sync', { resource: 'members', league: leagueId, departed: result.affectedRows });
}

interface MemberIdRow extends RowDataPacket {
  source_user_id: string;
}

/** The given user IDs that have no member row in the league. */
export async function missingMembers(connection: PoolConnection, leagueId: number, userIds: Iterable<string>): Promise<string[]> {
  const wanted = [...new Set(userIds)];
  if (wanted.length === 0) return [];
  const [rows] = await connection.query<MemberIdRow[]>(
    'SELECT source_user_id FROM fantasy_league_member WHERE league_id = ? AND source_user_id IN (?)',
    [leagueId, wanted],
  );
  const present = new Set(rows.map((row) => row.source_user_id));
  return wanted.filter((userId) => !present.has(userId));
}

/**
 * Gives each referenced user still missing after a members read a minimal platform user and a member row
 * with left_at set, so the reference is never dropped (spec §2.3 "Referenced members first").
 */
export async function addPlaceholderMembers(connection: PoolConnection, sourceCode: string, leagueId: number, userIds: readonly string[], at: Date): Promise<void> {
  if (userIds.length === 0) return;
  logEvent('platform.anomaly', { kind: 'unlisted_member', league: leagueId, count: userIds.length }, 'warn');
  // a minimal platform user only where none exists: a known user's username and display name are never
  // touched (review, 2026-12-01). The update list rewrites a value with itself, so nothing changes.
  await connection.query(
    `INSERT INTO platform_user (source_code, source_user_id, username, display_name) VALUES ${userIds.map(() => '(?, ?, NULL, NULL)').join(', ')} AS new
     ON DUPLICATE KEY UPDATE display_name = platform_user.display_name`,
    userIds.flatMap((userId) => [sourceCode, userId]),
  );
  // left_at is set only for a new placeholder; an existing member keeps its own
  await connection.query(
    `INSERT INTO fantasy_league_member (league_id, source_code, source_user_id, team_name, is_commissioner, left_at) VALUES ${userIds.map(() => '(?, ?, ?, NULL, FALSE, ?)').join(', ')} AS new
     ON DUPLICATE KEY UPDATE left_at = COALESCE(fantasy_league_member.left_at, new.left_at)`,
    userIds.flatMap((userId) => [leagueId, sourceCode, userId, at]),
  );
}

interface LinkRow extends RowDataPacket {
  league_id: number;
}

/**
 * Discovery reconciliation for one platform user and season (spec §5.6): links every listed league
 * (clearing left_at), and sets left_at on that user's links to other leagues of the same season.
 */
export async function reconcileUserLeagues(
  connection: PoolConnection,
  sourceCode: string,
  sourceUserId: string,
  season: number,
  listedLeagueIds: readonly number[],
  at: Date,
): Promise<number> {
  if (listedLeagueIds.length > 0) {
    await upsertRows(
      connection,
      'platform_user_league',
      ['source_code', 'source_user_id', 'league_id', 'left_at'],
      ['left_at'],
      listedLeagueIds.map((leagueId) => [sourceCode, sourceUserId, leagueId, null]),
    );
  }
  const [stale] = await connection.query<LinkRow[]>(
    `SELECT pul.league_id FROM platform_user_league pul JOIN fantasy_league fl ON fl.id = pul.league_id
      WHERE pul.source_code = ? AND pul.source_user_id = ? AND fl.season = ? AND pul.left_at IS NULL`,
    [sourceCode, sourceUserId, season],
  );
  const listed = new Set(listedLeagueIds);
  const departed = stale.map((row) => Number(row.league_id)).filter((leagueId) => !listed.has(leagueId));
  if (departed.length > 0) {
    await connection.query('UPDATE platform_user_league SET left_at = ? WHERE source_code = ? AND source_user_id = ? AND league_id IN (?)', [
      at,
      sourceCode,
      sourceUserId,
      departed,
    ]);
  }
  return departed.length;
}

/** Stores the platform's NFL state (CACHE, shared). */
export async function writeNflState(connection: PoolConnection, sourceCode: string, state: SleeperNflState, at: Date): Promise<void> {
  await upsertRows(
    connection,
    'platform_nfl_state',
    ['source_code', 'season', 'season_type', 'week', 'leg', 'display_week', 'retrieved_at', 'attempt_at', 'error_at', 'error_code'],
    ['season', 'season_type', 'week', 'leg', 'display_week', 'retrieved_at', 'attempt_at', 'error_at', 'error_code'],
    [[sourceCode, state.season, state.seasonType, state.week, state.leg, state.displayWeek, at, at, null, null]],
  );
}

/** Records a failed NFL state read when a stored copy exists (the copy stays). */
export async function recordNflStateFailure(connection: PoolConnection, sourceCode: string, at: Date, errorCode: string): Promise<void> {
  await connection.query('UPDATE platform_nfl_state SET attempt_at = ?, error_at = ?, error_code = ? WHERE source_code = ?', [at, at, errorCode, sourceCode]);
}
