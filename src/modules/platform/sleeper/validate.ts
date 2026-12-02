/** Hand-written checks for Sleeper responses (owner-approved 2026-12-01: no validation library; planning spec
 * ff-platform-integration-spec §1.2 and Appendix A, the Sleeper field mapping). Each guard returns a typed
 * copy of the mapped fields only, or throws MALFORMED_RESPONSE so nothing from a bad response is stored or
 * removed. Values are never truncated or rounded to fit. A value the platform didn't send stays null,
 * never zero. A roster list whose key is absent is reported as `undefined` ("not supplied"), apart from
 * `null` and from an empty list, so a missing list is never treated as an empty one (spec §2.3, §6.3).
 * Fields Appendix A neither maps nor excludes are collected by path (never value) for the
 * `platform.unmapped_field` log (Appendix A rule 3). */
import { SleeperError } from './client.js';

/** Sleeper IDs: 1–64 word characters, kept as strings (Appendix A rule 6). */
const ID = /^[A-Za-z0-9_]{1,64}$/;
/** Provider vocabularies stored as sent (status, type, season type). */
const CODE = /^[a-z_]{1,16}$/;
const SCORING_KEY = /^[A-Za-z0-9_]{1,64}$/;
const POSITION_CODE = /^[A-Za-z0-9_]{1,16}$/;
const MAX_LEAGUES = 200;
const MAX_ROSTERS = 64;
const MAX_PLAYERS_PER_ROSTER = 128;
const MAX_STARTERS = 64;
const MAX_CO_OWNERS = 16;
const MAX_TRANSACTIONS = 500;
const MAX_MEMBERS = 128;
const MAX_SCORING_KEYS = 512;
const MAX_POSITIONS = 64;
const MAX_ASSETS = 64;

/** Column ranges (Appendix A §A3 validation note). */
const TINYINT = 255;
const SMALLINT = 65_535;
const MEDIUMINT = 16_777_215;
const INT = 4_294_967_295;
const LAST_WEEK = 22;
/** 2100-01-01T00:00:00Z in epoch milliseconds: the last time a stored DATETIME(3) is expected to hold. */
const LAST_EPOCH_MS = 4_102_444_800_000;

/** Paths of fields Appendix A doesn't list, collected for logging (never values). */
export type UnmappedFields = Set<string>;

/** A Sleeper user (§A1). */
export interface SleeperUser {
  userId: string;
  username: string | null;
  displayName: string | null;
}

/** The 40 mapped league settings (§A3), each null when not sent. Names follow the fantasy_league columns. */
export interface SleeperLeagueSettings {
  leagueType: number | null;
  isBestBall: boolean | null;
  startWeek: number | null;
  lastScoredWeek: number | null;
  leagueAverageMatch: number | null;
  playoffWeekStart: number | null;
  playoffTeams: number | null;
  playoffType: number | null;
  playoffRoundType: number | null;
  playoffSeedType: number | null;
  reserveSlots: number | null;
  reserveAllowsOut: boolean | null;
  reserveAllowsDoubtful: boolean | null;
  reserveAllowsSuspended: boolean | null;
  reserveAllowsNa: boolean | null;
  reserveAllowsDnr: boolean | null;
  reserveAllowsCovid: boolean | null;
  taxiSlots: number | null;
  taxiYears: number | null;
  taxiAllowsVeterans: boolean | null;
  taxiDeadlineWeek: number | null;
  benchLock: boolean | null;
  capacityOverride: number | null;
  addsDisabled: boolean | null;
  offseasonAddsAllowed: boolean | null;
  waiverType: number | null;
  waiverBudget: number | null;
  waiverBidMin: number | null;
  waiverClearDays: number | null;
  waiverDayOfWeek: number | null;
  dailyWaivers: boolean | null;
  dailyWaiversHour: number | null;
  dailyWaiversDaysCode: number | null;
  dailyWaiversLastRan: number | null;
  tradeDeadlineWeek: number | null;
  tradesDisabled: boolean | null;
  tradeReviewDays: number | null;
  vetoVotesNeeded: number | null;
  vetoAutoPoll: boolean | null;
  pickTradingAllowed: boolean | null;
}

/** One scoring rule as sent; points null = the key was sent without a value (§A4). */
export interface SleeperScoringRule {
  statKey: string;
  points: number | null;
}

/** A league with its settings, every scoring rule and every lineup position (§A2–§A5). */
export interface SleeperLeague {
  leagueId: string;
  name: string;
  season: number;
  status: string;
  seasonType: string | null;
  totalRosters: number;
  previousLeagueId: string | null;
  settings: SleeperLeagueSettings;
  scoring: SleeperScoringRule[];
  positions: string[];
}

/** One league participant (§A7); isCommissioner is Sleeper's `is_owner`. */
export interface SleeperLeagueUser {
  userId: string;
  /** undefined: not sent, so the stored username stays. */
  username: string | undefined;
  displayName: string | null;
  teamName: string | null;
  isCommissioner: boolean;
}

/** One team's roster and record (§A8). A list is `undefined` when its key is absent (not supplied). */
export interface SleeperRoster {
  rosterId: number;
  ownerId: string | null;
  /** undefined: absent (not supplied); null from Sleeper means none and arrives as []. */
  coOwners: string[] | undefined;
  /** undefined: absent; null: sent as null (empty only before or during the draft, spec §6.3). */
  players: string[] | null | undefined;
  /** As players; "0" marks an empty slot. */
  starters: string[] | null | undefined;
  /** undefined: absent; null from Sleeper means none and arrives as []. */
  reserve: string[] | undefined;
  /** As reserve. */
  taxi: string[] | undefined;
  wins: number | null;
  losses: number | null;
  ties: number | null;
  pointsFor: number | null;
  pointsAgainst: number | null;
  waiverPosition: number | null;
  waiverBudgetUsed: number | null;
  totalMoves: number | null;
}

/** One team's side of a week's matchup (§A9). */
export interface SleeperMatchup {
  rosterId: number;
  matchupId: number | null;
  points: number | null;
  customPoints: number | null;
  /** undefined: absent or null (not supplied, so stored slots stay; spec §2.3); "0" marks an empty slot. */
  starters: string[] | undefined;
  /** undefined: absent or null (not supplied). */
  players: string[] | undefined;
  /** undefined: absent or null (not supplied); otherwise aligned with starters. */
  startersPoints: (number | null)[] | undefined;
  /** undefined: absent or null (not supplied). */
  playersPoints: Map<string, number> | undefined;
}

/** A traded draft pick (§A10). */
export interface SleeperDraftPick {
  season: number;
  round: number;
  rosterId: number;
  previousOwnerId: number | null;
  ownerId: number;
}

/** A bidding-budget transfer in a trade (§A10). */
export interface SleeperBudgetTransfer {
  sender: number;
  receiver: number;
  amount: number;
}

/** One observed transaction (§A10). */
export interface SleeperTransaction {
  transactionId: string;
  type: string;
  status: string;
  week: number;
  createdMs: number | null;
  statusUpdatedMs: number | null;
  creator: string | null;
  rosterIds: number[];
  consenterIds: number[];
  /** Player ID → receiving roster. */
  adds: Map<string, number>;
  /** Player ID → releasing roster. */
  drops: Map<string, number>;
  draftPicks: SleeperDraftPick[];
  waiverBudget: SleeperBudgetTransfer[];
  waiverBid: number | null;
}

/** The NFL season and week (§A11). */
export interface SleeperNflState {
  season: number;
  seasonType: string;
  week: number;
  leg: number | null;
  displayWeek: number | null;
}

/** Display fields for one player in Sleeper's players map (§A12; never stored). */
export interface SleeperPlayerLabel {
  name: string | null;
  position: string | null;
  team: string | null;
}

/** Keys Appendix A lists for an object (mapped or excluded): exact names and name patterns. */
interface KnownKeys {
  names: ReadonlySet<string>;
  patterns?: readonly RegExp[];
}

/** Builds a KnownKeys from names and optional patterns. */
function known(names: readonly string[], patterns: readonly RegExp[] = []): KnownKeys {
  return { names: new Set(names), patterns };
}

const USER_KEYS = known(['user_id', 'username', 'display_name', 'avatar']);
const LEAGUE_KEYS = known([
  'league_id', 'name', 'season', 'season_type', 'status', 'sport', 'total_rosters', 'previous_league_id',
  'settings', 'scoring_settings', 'roster_positions', 'metadata', 'draft_id', 'avatar', 'company_id', 'shard',
  'group_id', 'last_message_id', 'last_message_time', 'last_message_text_map', 'last_message_attachment',
  'last_author_id', 'last_author_avatar', 'last_author_display_name', 'last_author_is_bot',
  'last_pinned_message_id', 'last_read_id', 'bracket_id', 'bracket_overrides_id', 'loser_bracket_id',
  'loser_bracket_overrides_id', 'display_order', 'last_transaction_id',
]);
/** The seven excluded settings keys (§A3); the 40 mapped ones come from SETTINGS below. */
const EXCLUDED_SETTINGS = ['num_teams', 'leg', 'max_keepers', 'draft_rounds', 'veto_show_votes', 'commissioner_direct_invite', 'last_report'];
const LEAGUE_METADATA_KEYS = known(
  [
    'auto_continue', 'continued', 'keeper_deadline', 'latest_league_winner_roster_id', 'trophy_loser',
    'trophy_loser_background', 'trophy_loser_banner_text', 'trophy_winner', 'trophy_winner_background',
    'trophy_winner_banner_text',
  ],
  [/^division_\d+$/, /^division_\d+_avatar$/],
);
const LEAGUE_USER_KEYS = known(['user_id', 'username', 'display_name', 'is_owner', 'metadata', 'avatar', 'is_bot', 'league_id', 'settings']);
const LEAGUE_USER_METADATA_KEYS = known(
  ['team_name', 'allow_pn', 'allow_sms', 'mention_pn', 'archived', 'show_mascots', 'avatar'],
  [/^mascot_item_type_id_leg_\d+$/, /^mascot_message_emotion_leg_\d+$/],
);
const ROSTER_KEYS = known(['roster_id', 'owner_id', 'co_owners', 'league_id', 'starters', 'players', 'reserve', 'taxi', 'settings', 'metadata']);
const ROSTER_SETTINGS_KEYS = known([
  'wins', 'losses', 'ties', 'fpts', 'fpts_decimal', 'fpts_against', 'fpts_against_decimal', 'waiver_position',
  'waiver_budget_used', 'total_moves',
]);
const MATCHUP_KEYS = known(['roster_id', 'matchup_id', 'points', 'custom_points', 'starters', 'players', 'starters_points', 'players_points']);
const TRANSACTION_KEYS = known([
  'transaction_id', 'type', 'status', 'leg', 'created', 'status_updated', 'creator', 'roster_ids',
  'consenter_ids', 'adds', 'drops', 'draft_picks', 'waiver_budget', 'settings', 'metadata',
]);
const TRANSACTION_SETTINGS_KEYS = known(['waiver_bid']);
const DRAFT_PICK_KEYS = known(['season', 'round', 'roster_id', 'previous_owner_id', 'owner_id']);
const BUDGET_KEYS = known(['sender', 'receiver', 'amount']);
const NFL_STATE_KEYS = known([
  'season', 'season_type', 'week', 'leg', 'display_week', 'season_start_date', 'previous_season', 'league_season',
  'league_create_season',
]);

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

/** An object that may be null or absent (→ empty). */
function optionalObject(value: unknown, what: string): Record<string, unknown> {
  return value == null ? {} : object(value, what);
}

/** Adds `prefix.key` for each key the object has that Appendix A doesn't list. */
function collectUnmapped(source: Record<string, unknown>, keys: KnownKeys, prefix: string, unmapped: UnmappedFields): void {
  for (const key of Object.keys(source)) {
    if (keys.names.has(key)) continue;
    if (keys.patterns?.some((pattern) => pattern.test(key))) continue;
    unmapped.add(`${prefix}.${key}`);
  }
}

/** A required array with an upper bound. */
function array(value: unknown, what: string, max: number): unknown[] {
  if (!Array.isArray(value)) malformed(`${what} is not an array`);
  if (value.length > max) malformed(`${what} has more than ${String(max)} entries`);
  return value;
}

/** A required ID string (Appendix A rule 6). */
function id(value: unknown, what: string): string {
  if (typeof value !== 'string' || !ID.test(value)) malformed(`${what} is not a valid ID`);
  return value;
}

/** An optional ID string (null or absent → null). */
function optionalId(value: unknown, what: string): string | null {
  return value == null ? null : id(value, what);
}

/** A required string of 1..max characters. */
function text(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) malformed(`${what} is not a string of 1–${String(max)} characters`);
  return value;
}

/** An optional string of at most max characters (null or absent → null); never truncated. */
function optionalText(value: unknown, what: string, max: number): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > max) malformed(`${what} is not a string of at most ${String(max)} characters`);
  return value;
}

/** A required provider code such as a status (`^[a-z_]{1,16}$`). */
function code(value: unknown, what: string): string {
  if (typeof value !== 'string' || !CODE.test(value)) malformed(`${what} is not a code`);
  return value;
}

/** A required integer within [min, max]. */
function integer(value: unknown, what: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    malformed(`${what} is not an integer from ${String(min)} to ${String(max)}`);
  }
  return value;
}

/** An optional integer within [min, max] (null or absent → null). */
function optionalInteger(value: unknown, what: string, min: number, max: number): number | null {
  return value == null ? null : integer(value, what, min, max);
}

/** An optional 0/1 flag (null or absent → null); any other value is malformed (§A3). */
function optionalFlag(value: unknown, what: string): boolean | null {
  if (value == null) return null;
  if (value !== 0 && value !== 1) malformed(`${what} is not 0 or 1`);
  return value === 1;
}

/** True when the number has at most `places` decimal places as sent. */
function hasAtMostDecimals(value: number, places: number): boolean {
  return Number(value.toFixed(places)) === value;
}

/** An optional finite decimal with |value| < limit and at most `places` decimals (null or absent → null). */
function optionalDecimal(value: unknown, what: string, limit: number, places: number): number | null {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) >= limit || !hasAtMostDecimals(value, places)) {
    malformed(`${what} is not a number below ${String(limit)} with at most ${String(places)} decimals`);
  }
  return value;
}

/** A season sent as "2026" or 2026. */
function season(value: unknown, what: string): number {
  const parsed = typeof value === 'string' && /^\d{4}$/.test(value) ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed < 2000 || parsed > 2100) malformed(`${what} is not a season`);
  return parsed;
}

/** A required list of player IDs. */
function playerIds(value: unknown, what: string, max: number): string[] {
  return array(value, what, max).map((entry, index) => id(entry, `${what}[${String(index)}]`));
}

/** A documented list where null has a meaning of its own: absent → undefined, null → null, else IDs. */
function suppliedIds(source: Record<string, unknown>, key: string, what: string, max: number): string[] | null | undefined {
  if (!(key in source)) return undefined;
  const value = source[key];
  if (value === null) return null;
  return playerIds(value, what, max);
}

/** A list Appendix A defines null as "none": absent → undefined (not supplied), null → [], else IDs. */
function noneWhenNull(source: Record<string, unknown>, key: string, what: string, max: number): string[] | undefined {
  if (!(key in source)) return undefined;
  const value = source[key];
  if (value === null) return [];
  return playerIds(value, what, max);
}

/** Roster points: whole part plus hundredths (fpts + fpts_decimal / 100), DECIMAL(7,2); both absent → null. */
function splitPoints(whole: unknown, hundredths: unknown, what: string): number | null {
  const base = optionalInteger(whole, what, 0, 99_999);
  const fraction = optionalInteger(hundredths, `${what}_decimal`, 0, 99);
  if (base === null) {
    if (fraction !== null) malformed(`${what}_decimal is sent without ${what}`);
    return null;
  }
  return Number(`${String(base)}.${String(fraction ?? 0).padStart(2, '0')}`);
}

/** Checks that an echoed league ID, when sent, matches the requested league. */
function sameLeague(value: unknown, expectedLeagueId: string, what: string): void {
  if (value == null) return;
  if (id(value, what) !== expectedLeagueId) malformed(`${what} is not the requested league`);
}

/** How one mapped settings key is read. */
type SettingKind = 'flag' | 'tinyint' | 'week' | 'smallint' | 'mediumint' | 'int';

/** The 40 mapped settings: Sleeper key → field and kind (Appendix A §A3). */
const SETTINGS: readonly (readonly [string, keyof SleeperLeagueSettings, SettingKind])[] = [
  ['type', 'leagueType', 'tinyint'],
  ['best_ball', 'isBestBall', 'flag'],
  ['start_week', 'startWeek', 'week'],
  ['last_scored_leg', 'lastScoredWeek', 'week'],
  ['league_average_match', 'leagueAverageMatch', 'tinyint'],
  ['playoff_week_start', 'playoffWeekStart', 'week'],
  ['playoff_teams', 'playoffTeams', 'tinyint'],
  ['playoff_type', 'playoffType', 'tinyint'],
  ['playoff_round_type', 'playoffRoundType', 'tinyint'],
  ['playoff_seed_type', 'playoffSeedType', 'tinyint'],
  ['reserve_slots', 'reserveSlots', 'tinyint'],
  ['reserve_allow_out', 'reserveAllowsOut', 'flag'],
  ['reserve_allow_doubtful', 'reserveAllowsDoubtful', 'flag'],
  ['reserve_allow_sus', 'reserveAllowsSuspended', 'flag'],
  ['reserve_allow_na', 'reserveAllowsNa', 'flag'],
  ['reserve_allow_dnr', 'reserveAllowsDnr', 'flag'],
  ['reserve_allow_cov', 'reserveAllowsCovid', 'flag'],
  ['taxi_slots', 'taxiSlots', 'tinyint'],
  ['taxi_years', 'taxiYears', 'tinyint'],
  ['taxi_allow_vets', 'taxiAllowsVeterans', 'flag'],
  ['taxi_deadline', 'taxiDeadlineWeek', 'week'],
  ['bench_lock', 'benchLock', 'flag'],
  ['capacity_override', 'capacityOverride', 'tinyint'],
  ['disable_adds', 'addsDisabled', 'flag'],
  ['offseason_adds', 'offseasonAddsAllowed', 'flag'],
  ['waiver_type', 'waiverType', 'tinyint'],
  ['waiver_budget', 'waiverBudget', 'mediumint'],
  ['waiver_bid_min', 'waiverBidMin', 'mediumint'],
  ['waiver_clear_days', 'waiverClearDays', 'tinyint'],
  ['waiver_day_of_week', 'waiverDayOfWeek', 'tinyint'],
  ['daily_waivers', 'dailyWaivers', 'flag'],
  ['daily_waivers_hour', 'dailyWaiversHour', 'tinyint'],
  ['daily_waivers_days', 'dailyWaiversDaysCode', 'int'],
  ['daily_waivers_last_ran', 'dailyWaiversLastRan', 'smallint'],
  ['trade_deadline', 'tradeDeadlineWeek', 'week'],
  ['disable_trades', 'tradesDisabled', 'flag'],
  ['trade_review_days', 'tradeReviewDays', 'tinyint'],
  ['veto_votes_needed', 'vetoVotesNeeded', 'tinyint'],
  ['veto_auto_poll', 'vetoAutoPoll', 'flag'],
  ['pick_trading', 'pickTradingAllowed', 'flag'],
];

/** The upper bound of each integer kind. */
const SETTING_MAX: Record<Exclude<SettingKind, 'flag'>, number> = {
  tinyint: TINYINT,
  week: LAST_WEEK,
  smallint: SMALLINT,
  mediumint: MEDIUMINT,
  int: INT,
};

const SETTINGS_KEYS = known([...SETTINGS.map(([key]) => key), ...EXCLUDED_SETTINGS]);

/** The league `settings` object → the 40 mapped fields; excluded keys are dropped, unlisted ones collected. */
function parseSettings(value: unknown, unmapped: UnmappedFields): SleeperLeagueSettings {
  const source = object(value, 'league.settings');
  collectUnmapped(source, SETTINGS_KEYS, 'league.settings', unmapped);
  const settings: Partial<Record<keyof SleeperLeagueSettings, number | boolean | null>> = {};
  for (const [key, field, kind] of SETTINGS) {
    const what = `league.settings.${key}`;
    settings[field] = kind === 'flag' ? optionalFlag(source[key], what) : optionalInteger(source[key], what, 0, SETTING_MAX[kind]);
  }
  return settings as SleeperLeagueSettings;
}

/** The league `scoring_settings` object → every rule, in the order sent (§A4). */
function parseScoring(value: unknown): SleeperScoringRule[] {
  const entries = Object.entries(object(value, 'league.scoring_settings'));
  if (entries.length > MAX_SCORING_KEYS) malformed('league.scoring_settings is too large');
  return entries.map(([statKey, points]) => {
    if (!SCORING_KEY.test(statKey)) malformed('league.scoring_settings has an invalid key');
    return { statKey, points: optionalDecimal(points, `league.scoring_settings.${statKey}`, 100_000_000, 4) };
  });
}

/** GET /user/{username or id}. Sleeper answers an unknown user with `null`, reported as NOT_FOUND. */
export function parseUser(body: unknown, unmapped: UnmappedFields = new Set()): SleeperUser {
  if (body === null) throw new SleeperError('NOT_FOUND', 'Sleeper user not found');
  const user = object(body, 'user');
  collectUnmapped(user, USER_KEYS, 'user', unmapped);
  return {
    userId: id(user.user_id, 'user.user_id'),
    username: user.username == null ? null : text(user.username, 'user.username', 64),
    displayName: optionalText(user.display_name, 'user.display_name', 64),
  };
}

/** One league object (§A2); `expectedLeagueId` is the requested ID for GET /league/{id}. */
export function parseLeague(body: unknown, expectedLeagueId?: string, unmapped: UnmappedFields = new Set()): SleeperLeague {
  const league = object(body, 'league');
  collectUnmapped(league, LEAGUE_KEYS, 'league', unmapped);
  if (league.metadata != null) collectUnmapped(object(league.metadata, 'league.metadata'), LEAGUE_METADATA_KEYS, 'league.metadata', unmapped);
  if (league.sport != null && league.sport !== 'nfl') malformed('league.sport is not nfl');
  const leagueId = id(league.league_id, 'league.league_id');
  if (expectedLeagueId !== undefined && leagueId !== expectedLeagueId) malformed('league.league_id is not the requested league');
  const previous = league.previous_league_id;
  return {
    leagueId,
    name: text(league.name, 'league.name', 128),
    season: season(league.season, 'league.season'),
    status: code(league.status, 'league.status'),
    seasonType: league.season_type == null ? null : code(league.season_type, 'league.season_type'),
    totalRosters: integer(league.total_rosters, 'league.total_rosters', 1, MAX_ROSTERS),
    // "0" means no previous league in the capture (Appendix A §A2)
    previousLeagueId: previous == null || previous === '0' ? null : id(previous, 'league.previous_league_id'),
    settings: parseSettings(league.settings, unmapped),
    scoring: parseScoring(league.scoring_settings),
    positions: array(league.roster_positions, 'league.roster_positions', MAX_POSITIONS).map((slot, index) => {
      if (typeof slot !== 'string' || !POSITION_CODE.test(slot)) malformed(`league.roster_positions[${String(index)}] is not a slot code`);
      return slot;
    }),
  };
}

/** GET /user/{id}/leagues/nfl/{season}; every league must be of the requested season. */
export function parseLeagues(body: unknown, expectedSeason: number, unmapped: UnmappedFields = new Set()): SleeperLeague[] {
  const leagues = array(body, 'leagues', MAX_LEAGUES).map((entry) => parseLeague(entry, undefined, unmapped));
  if (leagues.some((league) => league.season !== expectedSeason)) malformed('leagues include another season');
  if (new Set(leagues.map((league) => league.leagueId)).size !== leagues.length) malformed('leagues repeat a league_id');
  return leagues;
}

/** GET /league/{id}/users (§A7). */
export function parseLeagueUsers(body: unknown, expectedLeagueId: string, unmapped: UnmappedFields = new Set()): SleeperLeagueUser[] {
  const users = array(body, 'league users', MAX_MEMBERS).map((entry, index) => {
    const user = object(entry, `league users[${String(index)}]`);
    collectUnmapped(user, LEAGUE_USER_KEYS, 'league_user', unmapped);
    sameLeague(user.league_id, expectedLeagueId, 'league user.league_id');
    const metadata = optionalObject(user.metadata, 'league user.metadata');
    collectUnmapped(metadata, LEAGUE_USER_METADATA_KEYS, 'league_user.metadata', unmapped);
    if (user.is_owner != null && typeof user.is_owner !== 'boolean') malformed('league user.is_owner is not a boolean');
    return {
      userId: id(user.user_id, 'league user.user_id'),
      username: user.username == null ? undefined : text(user.username, 'league user.username', 64),
      displayName: optionalText(user.display_name, 'league user.display_name', 64),
      teamName: optionalText(metadata.team_name, 'league user.metadata.team_name', 64),
      // absent or false means "not a commissioner": the field's meaning, not a default (§A7)
      isCommissioner: user.is_owner === true,
    };
  });
  if (new Set(users.map((user) => user.userId)).size !== users.length) malformed('league users repeat a user_id');
  return users;
}

/** GET /league/{id}/rosters (§A8). */
export function parseRosters(body: unknown, expectedLeagueId: string, unmapped: UnmappedFields = new Set()): SleeperRoster[] {
  const rosters = array(body, 'rosters', MAX_ROSTERS).map((entry, index) => {
    const roster = object(entry, `rosters[${String(index)}]`);
    collectUnmapped(roster, ROSTER_KEYS, 'roster', unmapped);
    sameLeague(roster.league_id, expectedLeagueId, 'roster.league_id');
    const settings = optionalObject(roster.settings, 'roster.settings');
    collectUnmapped(settings, ROSTER_SETTINGS_KEYS, 'roster.settings', unmapped);
    // roster metadata is excluded and undocumented: its keys are logged by name (§A8)
    collectUnmapped(optionalObject(roster.metadata, 'roster.metadata'), known([]), 'roster.metadata', unmapped);
    const coOwners = noneWhenNull(roster, 'co_owners', 'roster.co_owners', MAX_CO_OWNERS);
    if (coOwners && new Set(coOwners).size !== coOwners.length) malformed('roster.co_owners repeats a user');
    return {
      rosterId: integer(roster.roster_id, 'roster.roster_id', 1, MAX_ROSTERS),
      ownerId: optionalId(roster.owner_id, 'roster.owner_id'),
      coOwners,
      players: suppliedIds(roster, 'players', 'roster.players', MAX_PLAYERS_PER_ROSTER),
      starters: suppliedIds(roster, 'starters', 'roster.starters', MAX_STARTERS),
      reserve: noneWhenNull(roster, 'reserve', 'roster.reserve', MAX_PLAYERS_PER_ROSTER),
      taxi: noneWhenNull(roster, 'taxi', 'roster.taxi', MAX_PLAYERS_PER_ROSTER),
      wins: optionalInteger(settings.wins, 'roster.settings.wins', 0, SMALLINT),
      losses: optionalInteger(settings.losses, 'roster.settings.losses', 0, SMALLINT),
      ties: optionalInteger(settings.ties, 'roster.settings.ties', 0, SMALLINT),
      pointsFor: splitPoints(settings.fpts, settings.fpts_decimal, 'roster.settings.fpts'),
      pointsAgainst: splitPoints(settings.fpts_against, settings.fpts_against_decimal, 'roster.settings.fpts_against'),
      waiverPosition: optionalInteger(settings.waiver_position, 'roster.settings.waiver_position', 0, SMALLINT),
      waiverBudgetUsed: optionalInteger(settings.waiver_budget_used, 'roster.settings.waiver_budget_used', 0, MEDIUMINT),
      totalMoves: optionalInteger(settings.total_moves, 'roster.settings.total_moves', 0, SMALLINT),
    };
  });
  if (new Set(rosters.map((roster) => roster.rosterId)).size !== rosters.length) malformed('rosters repeat a roster_id');
  return rosters;
}

/** GET /league/{id}/matchups/{week} (§A9). */
export function parseMatchups(body: unknown, unmapped: UnmappedFields = new Set()): SleeperMatchup[] {
  const matchups = array(body, 'matchups', MAX_ROSTERS).map((entry, index) => {
    const matchup = object(entry, `matchups[${String(index)}]`);
    collectUnmapped(matchup, MATCHUP_KEYS, 'matchup', unmapped);
    // absent or null: not supplied, never an empty lineup (spec §2.3; Appendix A §A9 "as rosters")
    const starters = matchup.starters == null ? undefined : playerIds(matchup.starters, 'matchup.starters', MAX_STARTERS);
    const startersPoints =
      matchup.starters_points == null
        ? undefined
        : array(matchup.starters_points, 'matchup.starters_points', MAX_STARTERS).map((points, slot) =>
            optionalDecimal(points, `matchup.starters_points[${String(slot)}]`, 1000, 2),
          );
    if (startersPoints && startersPoints.length !== (starters?.length ?? -1)) malformed('matchup.starters_points is not aligned with starters');
    let playersPoints: Map<string, number> | undefined;
    if (matchup.players_points != null) {
      const entries = Object.entries(object(matchup.players_points, 'matchup.players_points'));
      if (entries.length > MAX_PLAYERS_PER_ROSTER) malformed('matchup.players_points is too large');
      playersPoints = new Map(
        entries.map(([playerId, points]) => {
          const value = optionalDecimal(points, 'matchup.players_points[]', 1000, 2);
          if (value === null) malformed('matchup.players_points has an empty value');
          return [id(playerId, 'matchup.players_points key'), value];
        }),
      );
    }
    return {
      rosterId: integer(matchup.roster_id, 'matchup.roster_id', 1, MAX_ROSTERS),
      matchupId: optionalInteger(matchup.matchup_id, 'matchup.matchup_id', 1, SMALLINT),
      points: optionalDecimal(matchup.points, 'matchup.points', 10_000, 2),
      customPoints: optionalDecimal(matchup.custom_points, 'matchup.custom_points', 10_000, 2),
      starters,
      players: matchup.players == null ? undefined : playerIds(matchup.players, 'matchup.players', MAX_PLAYERS_PER_ROSTER),
      startersPoints,
      playersPoints,
    };
  });
  if (new Set(matchups.map((matchup) => matchup.rosterId)).size !== matchups.length) malformed('matchups repeat a roster_id');
  return matchups;
}

/** Player ID → roster ID for adds or drops (null → empty). */
function playerRosterMap(value: unknown, what: string): Map<string, number> {
  const entries = Object.entries(optionalObject(value, what));
  if (entries.length > MAX_PLAYERS_PER_ROSTER) malformed(`${what} is too large`);
  return new Map(entries.map(([playerId, rosterId]) => [id(playerId, `${what} key`), integer(rosterId, `${what}[]`, 1, MAX_ROSTERS)]));
}

/** Roster IDs (null → empty), each 1–64 and listed once. */
function rosterIdList(value: unknown, what: string): number[] {
  const ids = value == null ? [] : array(value, what, MAX_ROSTERS).map((entry) => integer(entry, `${what}[]`, 1, MAX_ROSTERS));
  if (new Set(ids).size !== ids.length) malformed(`${what} repeats a roster`);
  return ids;
}

/** One transaction's draft picks (§A10), unique by season, round and original roster. */
function draftPicks(value: unknown, unmapped: UnmappedFields): SleeperDraftPick[] {
  const picks = (value == null ? [] : array(value, 'transaction.draft_picks', MAX_ASSETS)).map((entry) => {
    const pick = object(entry, 'transaction.draft_picks[]');
    collectUnmapped(pick, DRAFT_PICK_KEYS, 'transaction.draft_picks[]', unmapped);
    return {
      season: season(pick.season, 'draft_pick.season'),
      round: integer(pick.round, 'draft_pick.round', 1, TINYINT),
      rosterId: integer(pick.roster_id, 'draft_pick.roster_id', 1, MAX_ROSTERS),
      previousOwnerId: optionalInteger(pick.previous_owner_id, 'draft_pick.previous_owner_id', 1, MAX_ROSTERS),
      ownerId: integer(pick.owner_id, 'draft_pick.owner_id', 1, MAX_ROSTERS),
    };
  });
  const keys = picks.map((pick) => `${String(pick.season)}:${String(pick.round)}:${String(pick.rosterId)}`);
  if (new Set(keys).size !== keys.length) malformed('transaction.draft_picks repeats a pick');
  return picks;
}

/** One transaction's budget transfers (§A10), unique by sender and receiver. */
function budgetTransfers(value: unknown, unmapped: UnmappedFields): SleeperBudgetTransfer[] {
  const transfers = (value == null ? [] : array(value, 'transaction.waiver_budget', MAX_ASSETS)).map((entry) => {
    const transfer = object(entry, 'transaction.waiver_budget[]');
    collectUnmapped(transfer, BUDGET_KEYS, 'transaction.waiver_budget[]', unmapped);
    const sender = integer(transfer.sender, 'waiver_budget.sender', 1, MAX_ROSTERS);
    const receiver = integer(transfer.receiver, 'waiver_budget.receiver', 1, MAX_ROSTERS);
    if (sender === receiver) malformed('waiver_budget sender equals receiver');
    return { sender, receiver, amount: integer(transfer.amount, 'waiver_budget.amount', 0, MEDIUMINT) };
  });
  const keys = transfers.map((transfer) => `${String(transfer.sender)}:${String(transfer.receiver)}`);
  if (new Set(keys).size !== keys.length) malformed('transaction.waiver_budget repeats a transfer');
  return transfers;
}

/** GET /league/{id}/transactions/{round} (§A10). */
export function parseTransactions(body: unknown, unmapped: UnmappedFields = new Set()): SleeperTransaction[] {
  const transactions = array(body, 'transactions', MAX_TRANSACTIONS).map((entry, index) => {
    const transaction = object(entry, `transactions[${String(index)}]`);
    collectUnmapped(transaction, TRANSACTION_KEYS, 'transaction', unmapped);
    const settings = optionalObject(transaction.settings, 'transaction.settings');
    collectUnmapped(settings, TRANSACTION_SETTINGS_KEYS, 'transaction.settings', unmapped);
    return {
      transactionId: id(transaction.transaction_id, 'transaction.transaction_id'),
      type: code(transaction.type, 'transaction.type'),
      status: code(transaction.status, 'transaction.status'),
      // Appendix A §A10: leg is an integer 0–22 (required); times fit DATETIME(3) up to 2100
      week: integer(transaction.leg, 'transaction.leg', 0, LAST_WEEK),
      createdMs: optionalInteger(transaction.created, 'transaction.created', 0, LAST_EPOCH_MS),
      statusUpdatedMs: optionalInteger(transaction.status_updated, 'transaction.status_updated', 0, LAST_EPOCH_MS),
      creator: optionalId(transaction.creator, 'transaction.creator'),
      // roster_ids is a required array (Appendix A §A10); consenter_ids may be null
      rosterIds: rosterIdList(array(transaction.roster_ids, 'transaction.roster_ids', MAX_ROSTERS), 'transaction.roster_ids'),
      consenterIds: rosterIdList(transaction.consenter_ids, 'transaction.consenter_ids'),
      adds: playerRosterMap(transaction.adds, 'transaction.adds'),
      drops: playerRosterMap(transaction.drops, 'transaction.drops'),
      draftPicks: draftPicks(transaction.draft_picks, unmapped),
      waiverBudget: budgetTransfers(transaction.waiver_budget, unmapped),
      waiverBid: optionalInteger(settings.waiver_bid, 'transaction.settings.waiver_bid', 0, MEDIUMINT),
    };
  });
  if (new Set(transactions.map((transaction) => transaction.transactionId)).size !== transactions.length) {
    malformed('transactions repeat a transaction_id');
  }
  return transactions;
}

/** GET /state/nfl (§A11). */
export function parseNflState(body: unknown, unmapped: UnmappedFields = new Set()): SleeperNflState {
  const state = object(body, 'nfl state');
  collectUnmapped(state, NFL_STATE_KEYS, 'nfl_state', unmapped);
  return {
    season: season(state.season, 'nfl state.season'),
    seasonType: code(state.season_type, 'nfl state.season_type'),
    week: integer(state.week, 'nfl state.week', 0, LAST_WEEK),
    leg: optionalInteger(state.leg, 'nfl state.leg', 0, LAST_WEEK),
    displayWeek: optionalInteger(state.display_week, 'nfl state.display_week', 0, LAST_WEEK),
  };
}

/** GET /players/nfl, reduced to display labels for the requested IDs only (§A12; never stored). */
export function parsePlayerLabels(body: unknown, wanted: ReadonlySet<string>): Map<string, SleeperPlayerLabel> {
  const players = object(body, 'players');
  const labels = new Map<string, SleeperPlayerLabel>();
  for (const playerId of wanted) {
    const entry = players[playerId];
    if (!isObject(entry)) continue;
    const full = typeof entry.full_name === 'string' ? entry.full_name : null;
    const parts = [entry.first_name, entry.last_name].filter((part): part is string => typeof part === 'string');
    // labels are display-only and never stored, so long values are shortened for the response
    labels.set(playerId, {
      name: (full ?? (parts.length > 0 ? parts.join(' ') : null))?.slice(0, 64) ?? null,
      position: typeof entry.position === 'string' ? entry.position.slice(0, 8) : null,
      team: typeof entry.team === 'string' ? entry.team.slice(0, 4) : null,
    });
  }
  return labels;
}
