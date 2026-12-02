/** Hand-written reads for the platform GraphQL fields and services (planning spec
 * ff-platform-integration-spec §2.4, §6; ADR-0010). Every value is parameter-bound; the `IN (?)` readers
 * back per-request DataLoaders (ADR-0017). */
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { SleeperLeagueSettings } from '../sleeper/validate.js';
import { SETTINGS_COLUMNS } from './league.model.js';

type Db = Pool | PoolConnection;

/** A league's identity and settings as stored. */
export interface LeagueRecord {
  id: number;
  sourceCode: string;
  sourceLeagueId: string;
  season: number;
  name: string;
  status: string;
  seasonType: string | null;
  totalRosters: number;
  settings: SleeperLeagueSettings;
}

const SETTINGS_ENTRIES = Object.entries(SETTINGS_COLUMNS) as [keyof SleeperLeagueSettings, string][];
const BOOLEAN_SETTINGS = new Set<keyof SleeperLeagueSettings>([
  'isBestBall', 'reserveAllowsOut', 'reserveAllowsDoubtful', 'reserveAllowsSuspended', 'reserveAllowsNa', 'reserveAllowsDnr',
  'reserveAllowsCovid', 'taxiAllowsVeterans', 'benchLock', 'addsDisabled', 'offseasonAddsAllowed', 'dailyWaivers', 'tradesDisabled',
  'vetoAutoPoll', 'pickTradingAllowed',
]);

/** Reads leagues by id (settings included). */
export async function readLeagues(db: Db, leagueIds: readonly number[]): Promise<LeagueRecord[]> {
  if (leagueIds.length === 0) return [];
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT id, source_code, source_league_id, season, name, status, season_type, total_rosters, ${SETTINGS_ENTRIES.map(([, column]) => column).join(', ')}
       FROM fantasy_league WHERE id IN (?)`,
    [leagueIds],
  );
  return rows.map((row) => {
    const settings = {} as Record<keyof SleeperLeagueSettings, number | boolean | null>;
    for (const [field, column] of SETTINGS_ENTRIES) {
      const value = row[column] as number | null;
      settings[field] = value === null ? null : BOOLEAN_SETTINGS.has(field) ? Number(value) === 1 : Number(value);
    }
    return {
      id: Number(row.id),
      sourceCode: String(row.source_code),
      sourceLeagueId: String(row.source_league_id),
      season: Number(row.season),
      name: String(row.name),
      status: String(row.status),
      seasonType: (row.season_type as string | null) ?? null,
      totalRosters: Number(row.total_rosters),
      settings: settings as unknown as SleeperLeagueSettings,
    };
  });
}

/** One league, or undefined. */
export async function readLeague(db: Db, leagueId: number): Promise<LeagueRecord | undefined> {
  return (await readLeagues(db, [leagueId]))[0];
}

/** The viewer's link to a league through one connection. */
export interface LeagueLink {
  leagueId: number;
  connectionId: number;
  connectionActive: boolean;
  leftAt: Date | null;
  season: number;
}

/** Every link from the viewer's connections to leagues (optionally of one season, or one league). */
export async function readLinksForUser(db: Db, userId: number, filter: { season?: number; leagueId?: number } = {}): Promise<LeagueLink[]> {
  const conditions = ['c.user_id = ?'];
  const values: (number | string)[] = [userId];
  if (filter.season !== undefined) {
    conditions.push('fl.season = ?');
    values.push(filter.season);
  }
  if (filter.leagueId !== undefined) {
    conditions.push('pul.league_id = ?');
    values.push(filter.leagueId);
  }
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT pul.league_id, c.id AS connection_id, c.status, pul.left_at, fl.season
       FROM platform_connection c
       JOIN platform_user_league pul ON pul.source_code = c.source_code AND pul.source_user_id = c.source_user_id
       JOIN fantasy_league fl ON fl.id = pul.league_id
      WHERE ${conditions.join(' AND ')}`,
    values,
  );
  return rows.map((row) => ({
    leagueId: Number(row.league_id),
    connectionId: Number(row.connection_id),
    connectionActive: row.status === 'active',
    leftAt: (row.left_at as Date | null) ?? null,
    season: Number(row.season),
  }));
}

/** Leagues with at least one active connection whose link has no left_at, for a season (daily job). */
export async function readSyncedLeagueIds(db: Db, season: number): Promise<number[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT DISTINCT pul.league_id
       FROM platform_user_league pul
       JOIN platform_connection c ON c.source_code = pul.source_code AND c.source_user_id = pul.source_user_id AND c.status = 'active'
       JOIN fantasy_league fl ON fl.id = pul.league_id
      WHERE pul.left_at IS NULL AND fl.season = ?
      ORDER BY pul.league_id`,
    [season],
  );
  return rows.map((row) => Number(row.league_id));
}

/** A league's scoring rules and positions. */
export async function readRulesAndPositions(db: Db, leagueId: number): Promise<{ scoring: { statKey: string; points: number | null }[]; positions: string[] }> {
  const [rules] = await db.query<RowDataPacket[]>('SELECT stat_key, points FROM fantasy_league_scoring_rule WHERE league_id = ? ORDER BY stat_key', [leagueId]);
  const [positions] = await db.query<RowDataPacket[]>('SELECT slot_code FROM fantasy_league_position WHERE league_id = ? ORDER BY slot_index', [leagueId]);
  return {
    scoring: rules.map((row) => ({ statKey: String(row.stat_key), points: row.points === null ? null : Number(row.points) })),
    positions: positions.map((row) => String(row.slot_code)),
  };
}

/** One member with the platform user's display name. */
export interface MemberRecord {
  sourceUserId: string;
  displayName: string | null;
  teamName: string | null;
  isCommissioner: boolean;
  current: boolean;
}

/** A league's members, current and departed. */
export async function readMembers(db: Db, leagueId: number): Promise<MemberRecord[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT m.source_user_id, u.display_name, m.team_name, m.is_commissioner, m.left_at
       FROM fantasy_league_member m JOIN platform_user u ON u.source_code = m.source_code AND u.source_user_id = m.source_user_id
      WHERE m.league_id = ? ORDER BY m.source_user_id`,
    [leagueId],
  );
  return rows.map((row) => ({
    sourceUserId: String(row.source_user_id),
    displayName: (row.display_name as string | null) ?? null,
    teamName: (row.team_name as string | null) ?? null,
    isCommissioner: Number(row.is_commissioner) === 1,
    current: row.left_at === null,
  }));
}

/** One stored team with standings and the completeness observation. */
export interface TeamRecord {
  rosterId: number;
  ownerSourceUserId: string | null;
  wins: number | null;
  losses: number | null;
  ties: number | null;
  pointsFor: number | null;
  pointsAgainst: number | null;
  waiverPosition: number | null;
  waiverBudgetUsed: number | null;
  totalMoves: number | null;
  listsSupplied: boolean;
}

/** Nullable numeric column → number or null. */
function numberOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

/** A league's teams. */
export async function readTeams(db: Db, leagueId: number): Promise<TeamRecord[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT roster_id, owner_source_user_id, wins, losses, ties, points_for, points_against, waiver_position, waiver_budget_used, total_moves, lists_supplied
       FROM fantasy_team WHERE league_id = ? ORDER BY roster_id`,
    [leagueId],
  );
  return rows.map((row) => ({
    rosterId: Number(row.roster_id),
    ownerSourceUserId: (row.owner_source_user_id as string | null) ?? null,
    wins: numberOrNull(row.wins),
    losses: numberOrNull(row.losses),
    ties: numberOrNull(row.ties),
    pointsFor: numberOrNull(row.points_for),
    pointsAgainst: numberOrNull(row.points_against),
    waiverPosition: numberOrNull(row.waiver_position),
    waiverBudgetUsed: numberOrNull(row.waiver_budget_used),
    totalMoves: numberOrNull(row.total_moves),
    listsSupplied: Number(row.lists_supplied) === 1,
  }));
}

/** A league's co-owners, by roster. */
export async function readCoOwners(db: Db, leagueId: number): Promise<{ rosterId: number; sourceUserId: string }[]> {
  const [rows] = await db.query<RowDataPacket[]>('SELECT roster_id, source_user_id FROM fantasy_team_co_owner WHERE league_id = ? ORDER BY roster_id, source_user_id', [leagueId]);
  return rows.map((row) => ({ rosterId: Number(row.roster_id), sourceUserId: String(row.source_user_id) }));
}

/** One stored slot with its references. */
export interface SlotRecord {
  rosterId: number;
  slotGroup: 'starter' | 'bench' | 'reserve' | 'taxi';
  slotIndex: number;
  sourcePlayerId: string | null;
  gsisId: string | null;
  teamAbbr: string | null;
}

/** A league's roster slots. */
export async function readRosterSlots(db: Db, leagueId: number): Promise<SlotRecord[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT roster_id, slot_group, slot_index, source_player_id, gsis_id, team_abbr FROM fantasy_roster_slot
      WHERE league_id = ? ORDER BY roster_id, FIELD(slot_group, 'starter', 'bench', 'reserve', 'taxi'), slot_index`,
    [leagueId],
  );
  return rows.map((row) => ({
    rosterId: Number(row.roster_id),
    slotGroup: row.slot_group as SlotRecord['slotGroup'],
    slotIndex: Number(row.slot_index),
    sourcePlayerId: (row.source_player_id as string | null) ?? null,
    gsisId: (row.gsis_id as string | null) ?? null,
    teamAbbr: (row.team_abbr as string | null) ?? null,
  }));
}

/** One team's stored week. */
export interface MatchupTeamRecord {
  rosterId: number;
  matchupId: number | null;
  sourcePoints: number | null;
  sourceCustomPoints: number | null;
  isFinal: boolean;
}

/** One stored matchup slot. */
export interface MatchupSlotRecord extends Omit<SlotRecord, 'slotGroup'> {
  slotGroup: 'starter' | 'bench';
  sourcePoints: number | null;
}

/** A league week's matchups and slots. */
export async function readMatchups(db: Db, leagueId: number, week: number): Promise<{ teams: MatchupTeamRecord[]; slots: MatchupSlotRecord[] }> {
  const [teams] = await db.query<RowDataPacket[]>(
    'SELECT roster_id, matchup_id, source_points, source_custom_points, is_final FROM fantasy_matchup_team WHERE league_id = ? AND week = ? ORDER BY roster_id',
    [leagueId, week],
  );
  const [slots] = await db.query<RowDataPacket[]>(
    `SELECT roster_id, slot_group, slot_index, source_player_id, gsis_id, team_abbr, source_points FROM fantasy_matchup_slot
      WHERE league_id = ? AND week = ? ORDER BY roster_id, slot_group DESC, slot_index`,
    [leagueId, week],
  );
  return {
    teams: teams.map((row) => ({
      rosterId: Number(row.roster_id),
      matchupId: numberOrNull(row.matchup_id),
      sourcePoints: numberOrNull(row.source_points),
      sourceCustomPoints: numberOrNull(row.source_custom_points),
      isFinal: Number(row.is_final) === 1,
    })),
    slots: slots.map((row) => ({
      rosterId: Number(row.roster_id),
      slotGroup: row.slot_group as 'starter' | 'bench',
      slotIndex: Number(row.slot_index),
      sourcePlayerId: (row.source_player_id as string | null) ?? null,
      gsisId: (row.gsis_id as string | null) ?? null,
      teamAbbr: (row.team_abbr as string | null) ?? null,
      sourcePoints: numberOrNull(row.source_points),
    })),
  };
}

/** One stored transaction with its children. */
export interface TransactionRecord {
  sourceTransactionId: string;
  type: string;
  status: string;
  week: number | null;
  createdAt: Date | null;
  statusUpdatedAt: Date | null;
  creatorSourceUserId: string | null;
  waiverBid: number | null;
  rosterIds: number[];
  consenterRosterIds: number[];
  adds: { rosterId: number; sourcePlayerId: string; gsisId: string | null; teamAbbr: string | null }[];
  drops: { rosterId: number; sourcePlayerId: string; gsisId: string | null; teamAbbr: string | null }[];
  picks: { season: number; round: number; originalRosterId: number; previousOwnerRosterId: number | null; ownerRosterId: number }[];
  budget: { senderRosterId: number; receiverRosterId: number; amount: number }[];
}

/** A league week's transactions, newest first. */
export async function readTransactions(db: Db, leagueId: number, week: number): Promise<TransactionRecord[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT source_transaction_id, type, status, week, source_created_at, source_status_updated_at, creator_source_user_id, waiver_bid
       FROM fantasy_transaction WHERE league_id = ? AND week = ? ORDER BY source_created_at DESC, source_transaction_id`,
    [leagueId, week],
  );
  if (rows.length === 0) return [];
  const ids = rows.map((row) => String(row.source_transaction_id));
  const [parties] = await db.query<RowDataPacket[]>('SELECT source_transaction_id, roster_id, role FROM fantasy_transaction_roster WHERE league_id = ? AND source_transaction_id IN (?) ORDER BY roster_id', [leagueId, ids]);
  const [players] = await db.query<RowDataPacket[]>('SELECT source_transaction_id, action, source_player_id, roster_id, gsis_id, team_abbr FROM fantasy_transaction_player WHERE league_id = ? AND source_transaction_id IN (?) ORDER BY source_player_id', [leagueId, ids]);
  const [picks] = await db.query<RowDataPacket[]>('SELECT source_transaction_id, pick_season, pick_round, original_roster_id, previous_owner_roster_id, owner_roster_id FROM fantasy_transaction_pick WHERE league_id = ? AND source_transaction_id IN (?) ORDER BY pick_season, pick_round, original_roster_id', [leagueId, ids]);
  const [budget] = await db.query<RowDataPacket[]>('SELECT source_transaction_id, sender_roster_id, receiver_roster_id, amount FROM fantasy_transaction_budget WHERE league_id = ? AND source_transaction_id IN (?) ORDER BY sender_roster_id, receiver_roster_id', [leagueId, ids]);
  return rows.map((row) => {
    const id = String(row.source_transaction_id);
    const mine = (list: RowDataPacket[]): RowDataPacket[] => list.filter((child) => child.source_transaction_id === id);
    const player = (child: RowDataPacket): TransactionRecord['adds'][number] => ({
      rosterId: Number(child.roster_id),
      sourcePlayerId: String(child.source_player_id),
      gsisId: (child.gsis_id as string | null) ?? null,
      teamAbbr: (child.team_abbr as string | null) ?? null,
    });
    return {
      sourceTransactionId: id,
      type: String(row.type),
      status: String(row.status),
      week: numberOrNull(row.week),
      createdAt: (row.source_created_at as Date | null) ?? null,
      statusUpdatedAt: (row.source_status_updated_at as Date | null) ?? null,
      creatorSourceUserId: (row.creator_source_user_id as string | null) ?? null,
      waiverBid: numberOrNull(row.waiver_bid),
      rosterIds: mine(parties).filter((child) => child.role === 'party').map((child) => Number(child.roster_id)),
      consenterRosterIds: mine(parties).filter((child) => child.role === 'consenter').map((child) => Number(child.roster_id)),
      adds: mine(players).filter((child) => child.action === 'add').map(player),
      drops: mine(players).filter((child) => child.action === 'drop').map(player),
      picks: mine(picks).map((child) => ({
        season: Number(child.pick_season),
        round: Number(child.pick_round),
        originalRosterId: Number(child.original_roster_id),
        previousOwnerRosterId: numberOrNull(child.previous_owner_roster_id),
        ownerRosterId: Number(child.owner_roster_id),
      })),
      budget: mine(budget).map((child) => ({ senderRosterId: Number(child.sender_roster_id), receiverRosterId: Number(child.receiver_roster_id), amount: Number(child.amount) })),
    };
  });
}

/** The platform's stored NFL state. */
export interface NflStateRecord {
  season: number;
  seasonType: string;
  week: number;
  leg: number | null;
  retrievedAt: Date;
}

/** Reads the stored NFL state for a platform. */
export async function readNflState(db: Db, sourceCode: string): Promise<NflStateRecord | undefined> {
  const [rows] = await db.query<RowDataPacket[]>('SELECT season, season_type, week, leg, retrieved_at FROM platform_nfl_state WHERE source_code = ?', [sourceCode]);
  const row = rows[0];
  if (!row) return undefined;
  return { season: Number(row.season), seasonType: String(row.season_type), week: Number(row.week), leg: numberOrNull(row.leg), retrievedAt: row.retrieved_at as Date };
}

/** Unresolved non-empty references in a league's rosters, matchups and transactions, with where each was seen. */
export async function readUnresolved(db: Db, leagueId: number): Promise<{ sourcePlayerId: string; resource: 'ROSTERS' | 'MATCHUPS' | 'TRANSACTIONS' }[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT DISTINCT source_player_id, 'ROSTERS' AS resource FROM fantasy_roster_slot WHERE league_id = ? AND source_player_id IS NOT NULL AND gsis_id IS NULL AND team_abbr IS NULL
     UNION SELECT DISTINCT source_player_id, 'MATCHUPS' FROM fantasy_matchup_slot WHERE league_id = ? AND source_player_id IS NOT NULL AND gsis_id IS NULL AND team_abbr IS NULL
     UNION SELECT DISTINCT source_player_id, 'TRANSACTIONS' FROM fantasy_transaction_player WHERE league_id = ? AND gsis_id IS NULL AND team_abbr IS NULL`,
    [leagueId, leagueId, leagueId],
  );
  return rows.map((row) => ({ sourcePlayerId: String(row.source_player_id), resource: row.resource as 'ROSTERS' | 'MATCHUPS' | 'TRANSACTIONS' }));
}
