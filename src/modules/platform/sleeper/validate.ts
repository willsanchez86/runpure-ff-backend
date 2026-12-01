/** Hand-written checks for Sleeper responses (owner-approved 2026-12-01: no validation library; planning spec
 * ff-platform-integration-spec §1.1, §1.2). Each guard returns a typed copy of only the fields the
 * integration uses, or throws MALFORMED_RESPONSE so nothing from a bad response is stored. Values the
 * platform omits stay null, never zero. Fields Sleeper returns but doesn't document (co_owners, taxi,
 * starters_points, players_points) are read when present (owner, 2026-12-01). */
import { SleeperError } from './client.js';

const ID = /^[A-Za-z0-9_]{1,32}$/;
const MAX_LEAGUES = 200;
const MAX_ROSTERS = 64;
const MAX_PLAYERS_PER_ROSTER = 128;
const MAX_TRANSACTIONS = 500;
const MAX_MEMBERS = 128;
const MAX_SCORING_KEYS = 512;
const MAX_ROSTER_SLOTS = 64;

/** A Sleeper user. */
export interface SleeperUser {
  userId: string;
  username: string | null;
  displayName: string | null;
}

/** A league with its settings, scoring and roster positions. */
export interface SleeperLeague {
  leagueId: string;
  name: string;
  season: number;
  status: string;
  seasonType: string | null;
  totalRosters: number | null;
  previousLeagueId: string | null;
  settings: Record<string, unknown>;
  scoringSettings: Record<string, number>;
  rosterPositions: string[];
}

/** One league participant; isCommissioner is Sleeper's `is_owner`. */
export interface SleeperLeagueUser {
  userId: string;
  displayName: string | null;
  teamName: string | null;
  isCommissioner: boolean;
}

/** One team's roster and record. */
export interface SleeperRoster {
  rosterId: number;
  ownerId: string | null;
  coOwners: string[];
  players: string[];
  starters: string[];
  reserve: string[];
  taxi: string[];
  wins: number | null;
  losses: number | null;
  ties: number | null;
  pointsFor: number | null;
  pointsAgainst: number | null;
  waiverPosition: number | null;
  waiverBudgetUsed: number | null;
  totalMoves: number | null;
}

/** One team's side of a week's matchup. */
export interface SleeperMatchup {
  rosterId: number;
  matchupId: number | null;
  points: number | null;
  customPoints: number | null;
  starters: string[];
  players: string[];
  startersPoints: (number | null)[] | null;
  playersPoints: Record<string, number> | null;
}

/** A traded draft pick. */
export interface SleeperDraftPick {
  season: number;
  round: number;
  rosterId: number;
  previousOwnerId: number | null;
  ownerId: number;
}

/** A FAAB budget transfer in a trade. */
export interface SleeperBudgetTransfer {
  sender: number;
  receiver: number;
  amount: number;
}

/** One observed transaction. */
export interface SleeperTransaction {
  transactionId: string;
  type: string;
  status: string;
  week: number | null;
  createdMs: number | null;
  statusUpdatedMs: number | null;
  creator: string | null;
  rosterIds: number[];
  consenterIds: number[];
  adds: Record<string, number>;
  drops: Record<string, number>;
  draftPicks: SleeperDraftPick[];
  waiverBudget: SleeperBudgetTransfer[];
  waiverBid: number | null;
  /** Fields kept as sent but not modeled (metadata, other settings). */
  extra: Record<string, unknown>;
}

/** The NFL season and week. */
export interface SleeperNflState {
  season: number;
  seasonType: string;
  week: number;
  leg: number | null;
  displayWeek: number | null;
}

/** Display fields for one player in Sleeper's players map. */
export interface SleeperPlayerLabel {
  name: string | null;
  position: string | null;
  team: string | null;
}

/** Throws the standard malformed-response error. */
function malformed(what: string): never {
  throw new SleeperError('MALFORMED_RESPONSE', `malformed Sleeper response: ${what}`);
}

/** True for a plain JSON object. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A required object. */
function object(value: unknown, what: string): Record<string, unknown> {
  if (!isObject(value)) malformed(`${what} is not an object`);
  return value;
}

/** A required array with an upper bound. */
function array(value: unknown, what: string, max: number): unknown[] {
  if (!Array.isArray(value)) malformed(`${what} is not an array`);
  if (value.length > max) malformed(`${what} has more than ${String(max)} entries`);
  return value;
}

/** An optional array (null or absent → empty). */
function optionalArray(value: unknown, what: string, max: number): unknown[] {
  return value == null ? [] : array(value, what, max);
}

/** A required ID string. */
function id(value: unknown, what: string): string {
  if (typeof value !== 'string' || !ID.test(value)) malformed(`${what} is not a valid ID`);
  return value;
}

/** An optional ID string (null or absent → null). */
function optionalId(value: unknown, what: string): string | null {
  return value == null ? null : id(value, what);
}

/** A required non-empty string of bounded length. */
function text(value: unknown, what: string, max = 128): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) malformed(`${what} is not a string`);
  return value;
}

/** An optional string (null or absent → null); bounded. */
function optionalText(value: unknown, what: string, max = 128): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > max) malformed(`${what} is not a string`);
  return value;
}

/** An optional finite number (null or absent → null). */
function optionalNumber(value: unknown, what: string): number | null {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) malformed(`${what} is not a number`);
  return value;
}

/** A required integer. */
function integer(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) malformed(`${what} is not an integer`);
  return value;
}

/** An optional integer. */
function optionalInteger(value: unknown, what: string): number | null {
  return value == null ? null : integer(value, what);
}

/** A season sent as "2026" or 2026. */
function season(value: unknown, what: string): number {
  const parsed = typeof value === 'string' && /^\d{4}$/.test(value) ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed < 2000 || parsed > 2100) malformed(`${what} is not a season`);
  return parsed;
}

/** A list of player IDs ("0" marks an empty starter slot). */
function playerIds(value: unknown, what: string): string[] {
  return optionalArray(value, what, MAX_PLAYERS_PER_ROSTER).map((entry, index) => id(entry, `${what}[${String(index)}]`));
}

/** A record of player ID → number (adds, drops, players_points). */
function idNumberRecord(value: unknown, what: string): Record<string, number> {
  if (value == null) return {};
  const source = object(value, what);
  const entries = Object.entries(source);
  if (entries.length > MAX_PLAYERS_PER_ROSTER * 2) malformed(`${what} is too large`);
  const out: Record<string, number> = {};
  for (const [key, entry] of entries) {
    id(key, `${what} key`);
    const number = optionalNumber(entry, `${what}.${key}`);
    if (number === null) malformed(`${what}.${key} is missing`);
    out[key] = number;
  }
  return out;
}

/** Fantasy points split into an integer and a hundredths part (fpts + fpts_decimal / 100). */
function splitPoints(whole: unknown, decimal: unknown, what: string): number | null {
  const base = optionalNumber(whole, what);
  if (base === null) return null;
  const fraction = optionalNumber(decimal, `${what}_decimal`) ?? 0;
  return Math.round((base + fraction / 100) * 100) / 100;
}

/** GET /user/{username or id}. Sleeper answers an unknown user with `null`, reported as NOT_FOUND. */
export function parseUser(body: unknown): SleeperUser {
  if (body === null) throw new SleeperError('NOT_FOUND', 'Sleeper user not found');
  const user = object(body, 'user');
  return {
    userId: id(user.user_id, 'user.user_id'),
    username: optionalText(user.username, 'user.username', 64),
    displayName: optionalText(user.display_name, 'user.display_name', 64),
  };
}

/** One league object (also each element of the leagues list). */
export function parseLeague(body: unknown): SleeperLeague {
  const league = object(body, 'league');
  const settings = league.settings == null ? {} : object(league.settings, 'league.settings');
  const scoringSource = league.scoring_settings == null ? {} : object(league.scoring_settings, 'league.scoring_settings');
  const scoringEntries = Object.entries(scoringSource);
  if (scoringEntries.length > MAX_SCORING_KEYS) malformed('league.scoring_settings is too large');
  const scoringSettings: Record<string, number> = {};
  for (const [key, value] of scoringEntries) {
    if (!/^[A-Za-z0-9_]{1,48}$/.test(key)) malformed('league.scoring_settings has an invalid key');
    const points = optionalNumber(value, `league.scoring_settings.${key}`);
    if (points !== null) scoringSettings[key] = points;
  }
  return {
    leagueId: id(league.league_id, 'league.league_id'),
    name: text(league.name, 'league.name'),
    season: season(league.season, 'league.season'),
    status: text(league.status, 'league.status', 16),
    seasonType: optionalText(league.season_type, 'league.season_type', 16),
    totalRosters: optionalInteger(league.total_rosters, 'league.total_rosters'),
    previousLeagueId: optionalId(league.previous_league_id, 'league.previous_league_id'),
    settings,
    scoringSettings,
    rosterPositions: optionalArray(league.roster_positions, 'league.roster_positions', MAX_ROSTER_SLOTS).map((slot, index) =>
      text(slot, `league.roster_positions[${String(index)}]`, 16),
    ),
  };
}

/** GET /user/{id}/leagues/nfl/{season}. */
export function parseLeagues(body: unknown): SleeperLeague[] {
  return array(body, 'leagues', MAX_LEAGUES).map(parseLeague);
}

/** GET /league/{id}/users. */
export function parseLeagueUsers(body: unknown): SleeperLeagueUser[] {
  return array(body, 'league users', MAX_MEMBERS).map((entry, index) => {
    const user = object(entry, `league users[${String(index)}]`);
    const metadata = isObject(user.metadata) ? user.metadata : {};
    return {
      userId: id(user.user_id, 'league user.user_id'),
      displayName: optionalText(user.display_name, 'league user.display_name', 64),
      teamName: typeof metadata.team_name === 'string' ? metadata.team_name.slice(0, 64) : null,
      isCommissioner: user.is_owner === true,
    };
  });
}

/** GET /league/{id}/rosters. */
export function parseRosters(body: unknown): SleeperRoster[] {
  const rosters = array(body, 'rosters', MAX_ROSTERS).map((entry, index) => {
    const roster = object(entry, `rosters[${String(index)}]`);
    const settings = roster.settings == null ? {} : object(roster.settings, 'roster.settings');
    return {
      rosterId: integer(roster.roster_id, 'roster.roster_id'),
      ownerId: optionalId(roster.owner_id, 'roster.owner_id'),
      coOwners: optionalArray(roster.co_owners, 'roster.co_owners', 8).map((owner) => id(owner, 'roster.co_owners[]')),
      players: playerIds(roster.players, 'roster.players'),
      starters: playerIds(roster.starters, 'roster.starters'),
      reserve: playerIds(roster.reserve, 'roster.reserve'),
      taxi: playerIds(roster.taxi, 'roster.taxi'),
      wins: optionalInteger(settings.wins, 'roster.settings.wins'),
      losses: optionalInteger(settings.losses, 'roster.settings.losses'),
      ties: optionalInteger(settings.ties, 'roster.settings.ties'),
      pointsFor: splitPoints(settings.fpts, settings.fpts_decimal, 'roster.settings.fpts'),
      pointsAgainst: splitPoints(settings.fpts_against, settings.fpts_against_decimal, 'roster.settings.fpts_against'),
      waiverPosition: optionalInteger(settings.waiver_position, 'roster.settings.waiver_position'),
      waiverBudgetUsed: optionalInteger(settings.waiver_budget_used, 'roster.settings.waiver_budget_used'),
      totalMoves: optionalInteger(settings.total_moves, 'roster.settings.total_moves'),
    };
  });
  if (new Set(rosters.map((roster) => roster.rosterId)).size !== rosters.length) malformed('rosters repeat a roster_id');
  return rosters;
}

/** GET /league/{id}/matchups/{week}. */
export function parseMatchups(body: unknown): SleeperMatchup[] {
  const matchups = array(body, 'matchups', MAX_ROSTERS).map((entry, index) => {
    const matchup = object(entry, `matchups[${String(index)}]`);
    const startersPoints =
      matchup.starters_points == null
        ? null
        : array(matchup.starters_points, 'matchup.starters_points', MAX_PLAYERS_PER_ROSTER).map((points, slot) =>
            optionalNumber(points, `matchup.starters_points[${String(slot)}]`),
          );
    return {
      rosterId: integer(matchup.roster_id, 'matchup.roster_id'),
      matchupId: optionalInteger(matchup.matchup_id, 'matchup.matchup_id'),
      points: optionalNumber(matchup.points, 'matchup.points'),
      customPoints: optionalNumber(matchup.custom_points, 'matchup.custom_points'),
      starters: playerIds(matchup.starters, 'matchup.starters'),
      players: playerIds(matchup.players, 'matchup.players'),
      startersPoints,
      playersPoints: matchup.players_points == null ? null : idNumberRecord(matchup.players_points, 'matchup.players_points'),
    };
  });
  if (new Set(matchups.map((matchup) => matchup.rosterId)).size !== matchups.length) malformed('matchups repeat a roster_id');
  return matchups;
}

const TRANSACTION_FIELDS = new Set([
  'transaction_id', 'type', 'status', 'leg', 'created', 'status_updated', 'creator', 'roster_ids',
  'consenter_ids', 'adds', 'drops', 'draft_picks', 'waiver_budget', 'settings',
]);

/** GET /league/{id}/transactions/{round}. */
export function parseTransactions(body: unknown): SleeperTransaction[] {
  return array(body, 'transactions', MAX_TRANSACTIONS).map((entry, index) => {
    const transaction = object(entry, `transactions[${String(index)}]`);
    const settings = transaction.settings == null ? {} : object(transaction.settings, 'transaction.settings');
    const extra: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(transaction)) if (!TRANSACTION_FIELDS.has(key)) extra[key] = value;
    const otherSettings = Object.fromEntries(Object.entries(settings).filter(([key]) => key !== 'waiver_bid'));
    if (Object.keys(otherSettings).length > 0) extra.settings = otherSettings;
    return {
      transactionId: id(transaction.transaction_id, 'transaction.transaction_id'),
      type: text(transaction.type, 'transaction.type', 16),
      status: text(transaction.status, 'transaction.status', 16),
      week: optionalInteger(transaction.leg, 'transaction.leg'),
      createdMs: optionalNumber(transaction.created, 'transaction.created'),
      statusUpdatedMs: optionalNumber(transaction.status_updated, 'transaction.status_updated'),
      creator: optionalId(transaction.creator, 'transaction.creator'),
      rosterIds: optionalArray(transaction.roster_ids, 'transaction.roster_ids', MAX_ROSTERS).map((value) =>
        integer(value, 'transaction.roster_ids[]'),
      ),
      consenterIds: optionalArray(transaction.consenter_ids, 'transaction.consenter_ids', MAX_ROSTERS).map((value) =>
        integer(value, 'transaction.consenter_ids[]'),
      ),
      adds: idNumberRecord(transaction.adds, 'transaction.adds'),
      drops: idNumberRecord(transaction.drops, 'transaction.drops'),
      draftPicks: optionalArray(transaction.draft_picks, 'transaction.draft_picks', 64).map((value) => {
        const pick = object(value, 'transaction.draft_picks[]');
        return {
          season: season(pick.season, 'draft_pick.season'),
          round: integer(pick.round, 'draft_pick.round'),
          rosterId: integer(pick.roster_id, 'draft_pick.roster_id'),
          previousOwnerId: optionalInteger(pick.previous_owner_id, 'draft_pick.previous_owner_id'),
          ownerId: integer(pick.owner_id, 'draft_pick.owner_id'),
        };
      }),
      waiverBudget: optionalArray(transaction.waiver_budget, 'transaction.waiver_budget', 64).map((value) => {
        const transfer = object(value, 'transaction.waiver_budget[]');
        return {
          sender: integer(transfer.sender, 'waiver_budget.sender'),
          receiver: integer(transfer.receiver, 'waiver_budget.receiver'),
          amount: integer(transfer.amount, 'waiver_budget.amount'),
        };
      }),
      waiverBid: optionalInteger(settings.waiver_bid, 'transaction.settings.waiver_bid'),
      extra,
    };
  });
}

/** GET /state/nfl. */
export function parseNflState(body: unknown): SleeperNflState {
  const state = object(body, 'nfl state');
  const week = integer(state.week, 'nfl state.week');
  return {
    season: season(state.season, 'nfl state.season'),
    seasonType: text(state.season_type, 'nfl state.season_type', 16),
    week,
    leg: optionalInteger(state.leg, 'nfl state.leg'),
    displayWeek: optionalInteger(state.display_week, 'nfl state.display_week'),
  };
}

/** GET /players/nfl, reduced to display labels for the requested IDs only (never stored). */
export function parsePlayerLabels(body: unknown, wanted: ReadonlySet<string>): Map<string, SleeperPlayerLabel> {
  const players = object(body, 'players');
  const labels = new Map<string, SleeperPlayerLabel>();
  for (const playerId of wanted) {
    const entry = players[playerId];
    if (!isObject(entry)) continue;
    const full = typeof entry.full_name === 'string' ? entry.full_name : null;
    const parts = [entry.first_name, entry.last_name].filter((part): part is string => typeof part === 'string');
    labels.set(playerId, {
      name: (full ?? (parts.length > 0 ? parts.join(' ') : null))?.slice(0, 64) ?? null,
      position: typeof entry.position === 'string' ? entry.position.slice(0, 8) : null,
      team: typeof entry.team === 'string' ? entry.team.slice(0, 4) : null,
    });
  }
  return labels;
}
