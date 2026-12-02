/** Platform GraphQL contract (planning spec ff-platform-integration-spec §6, approved 2026-12-01; ADR-0016,
 * ADR-0017). Additive: new types, three queries and the backend's first Mutation type. Authorization in the
 * services: the account comes only from viewer(ctx); another account's league or connection reads as not
 * found. Read-side failures are values (ResourceFreshness), never errors. Loads are memoized per request,
 * so nothing cached crosses requests or accounts. */
import { GraphQLError } from 'graphql';
import { builder, type GraphQLContext } from '../../../graphql/builder.js';
import { viewer } from '../../../graphql/viewer.js';
import type { MemberRecord, SlotRecord, TeamRecord, TransactionRecord } from '../model/read.model.js';
import { findConnectionsForUser, type ConnectionRecord } from '../model/connection.model.js';
import { readLinksForUser, readLeagues } from '../model/read.model.js';
import type { CapabilityValue, IdentityCoverage, ResourceFreshness } from '../service/access.service.js';
import { connectSleeper, disconnectPlatform, PlatformMutationError, reconnectPlatform } from '../service/connection.service.js';
import { currentSeason } from '../service/import.service.js';
import {
  capabilitiesOf,
  matchupsResult,
  membersResult,
  rostersResult,
  settingsResult,
  standingsResult,
  transactionsResult,
  unresolvedOf,
  viewConnection,
  viewLeague,
  type ConnectionView,
  type LeagueView,
  type SettingsView,
  type TeamView,
  type ViewDeps,
} from '../service/league-view.service.js';
import { platformServices } from '../service/platform.services.js';
import type { LeagueResource } from '../model/sync.model.js';

/** Per-request memo: one promise per key per request context (ADR-0017 per-request loaders). */
const requestMemo = new WeakMap<GraphQLContext, Map<string, Promise<unknown>>>();

/** Runs `load` once per key within one request. */
function memo<T>(ctx: GraphQLContext, key: string, load: () => Promise<T>): Promise<T> {
  let cache = requestMemo.get(ctx);
  if (!cache) {
    cache = new Map();
    requestMemo.set(ctx, cache);
  }
  const existing = cache.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const loading = load();
  cache.set(key, loading);
  return loading;
}

/** The read models' dependencies. */
function deps(): ViewDeps {
  const services = platformServices();
  // the services' clock, so freshness is judged on the same clock the refresh recorded
  return { pool: services.pool, refresh: services.refresh, now: services.now ?? (() => new Date()) };
}

/** ISO-8601 UTC, as DataFreshness and JobRun already serve timestamps. */
const iso = (value: Date | null | undefined): string | null => (value ? value.toISOString() : null);

/** A database key from a GraphQL ID; anything else reads as not found. */
function parseKey(value: string | number): number | undefined {
  const text = String(value);
  return /^[1-9]\d{0,17}$/.test(text) ? Number(text) : undefined;
}

/** Validates an optional week argument (1–22). */
function weekArg(value: number | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 1 || value > 22) throw new GraphQLError('week must be from 1 to 22', { extensions: { code: 'BAD_INPUT' } });
  return value;
}

/** A service failure → GraphQLError with extensions.code (spec §6.6). */
function toGraphQLError(error: unknown): GraphQLError {
  if (error instanceof PlatformMutationError) {
    return new GraphQLError(error.message, {
      extensions: { code: error.code, ...(error.platformCode ? { platformCode: error.platformCode } : {}), ...(error.retryAt ? { retryAt: error.retryAt.toISOString() } : {}) },
    });
  }
  throw error;
}

/** NOT_FOUND, the same answer for a missing ID and another account's (spec §6.5). */
const notFound = (): GraphQLError => new GraphQLError('not found', { extensions: { code: 'NOT_FOUND' } });

// ---------------------------------------------------------------- enums

const PlatformCode = builder.enumType('PlatformCode', { values: ['SLEEPER'] as const });
const ConnectionStatus = builder.enumType('ConnectionStatus', { values: ['ACTIVE', 'INACTIVE'] as const });
const ConnectionHealthEnum = builder.enumType('ConnectionHealth', { values: ['OK', 'OUT_OF_DATE', 'BROKEN', 'RECONNECT_NEEDED'] as const });
const LeagueAccessEnum = builder.enumType('LeagueAccess', { values: ['ACTIVE', 'RETAINED'] as const });
const FreshnessStateEnum = builder.enumType('FreshnessState', { values: ['FRESH', 'STALE', 'NOT_CURRENT', 'UNAVAILABLE'] as const });
const PlatformErrorCode = builder.enumType('PlatformErrorCode', {
  values: ['TIMEOUT', 'NETWORK', 'UPSTREAM_ERROR', 'RATE_LIMITED', 'NOT_FOUND', 'FORBIDDEN', 'REJECTED', 'MALFORMED_RESPONSE', 'LIVE_DISABLED'] as const,
});
const CapabilityNameEnum = builder.enumType('CapabilityName', {
  values: [
    'READ_LEAGUE', 'READ_MEMBERS', 'READ_ROSTERS', 'READ_STANDINGS', 'READ_MATCHUPS', 'READ_TRANSACTIONS', 'READ_PLAYER_SCORES',
    'READ_CO_OWNERS', 'READ_TAXI', 'READ_PENDING_CLAIMS', 'READ_PENDING_TRADES', 'SET_LINEUP', 'ADD_DROP', 'SUBMIT_CLAIM', 'TRADE_ACTIONS',
  ] as const,
});
const CapabilityStateEnum = builder.enumType('CapabilityState', { values: ['SUPPORTED', 'UNSUPPORTED', 'UNKNOWN', 'TEMPORARILY_UNAVAILABLE'] as const });
const CapabilityBasisEnum = builder.enumType('CapabilityBasis', { values: ['DOCUMENTED', 'OBSERVED'] as const });
const RosterCollectionEnum = builder.enumType('RosterCollection', { values: ['COMPLETE', 'INCOMPLETE'] as const });
const SlotGroupEnum = builder.enumType('SlotGroup', { values: ['STARTER', 'BENCH', 'RESERVE', 'TAXI'] as const });
const PlayerResolutionEnum = builder.enumType('PlayerResolution', { values: ['PLAYER', 'TEAM_DEFENSE', 'UNRESOLVED'] as const });
const LeagueResourceEnum = builder.enumType('LeagueResource', { values: ['SETTINGS', 'MEMBERS', 'ROSTERS', 'STANDINGS', 'MATCHUPS', 'TRANSACTIONS'] as const });

// ---------------------------------------------------------------- shared objects

const PlatformErrorRef = builder.objectRef<{ code: string; at: Date }>('PlatformError').implement({
  description: 'Why the latest platform attempt failed.',
  fields: (field) => ({
    code: field.field({ nullable: false, type: PlatformErrorCode, resolve: (error) => error.code as never }),
    at: field.string({ nullable: false, resolve: (error) => error.at.toISOString() }),
  }),
});

const ResourceFreshnessRef = builder.objectRef<ResourceFreshness>('ResourceFreshness').implement({
  description: 'How current one stored resource is (spec §6.2). Read-side failures are reported here, never as errors.',
  fields: (field) => ({
    state: field.field({ nullable: false, type: FreshnessStateEnum, resolve: (value) => value.state }),
    maxAgeSeconds: field.exposeInt('maxAgeSeconds', { nullable: false, description: "The resource's approved freshness limit." }),
    lastSuccessAt: field.string({ nullable: true, description: 'Null = never retrieved.', resolve: (value) => iso(value.lastSuccessAt) }),
    lastAttemptAt: field.string({ nullable: true, resolve: (value) => iso(value.lastAttemptAt) }),
    error: field.field({ type: PlatformErrorRef, nullable: true, description: 'Set while the latest attempt failed.', resolve: (value) => value.error }),
    cooldownUntil: field.string({ nullable: true, description: 'Set while a forced refresh is refused by the 60-second cooldown.', resolve: (value) => iso(value.cooldownUntil) }),
  }),
});

const CapabilityRef = builder.objectRef<CapabilityValue>('Capability').implement({
  description: 'What the platform supports for a league, and on what basis (spec §6.4).',
  fields: (field) => ({
    name: field.field({ nullable: false, type: CapabilityNameEnum, resolve: (value) => value.name }),
    state: field.field({ nullable: false, type: CapabilityStateEnum, resolve: (value) => value.state }),
    basis: field.field({ nullable: false, type: CapabilityBasisEnum, resolve: (value) => value.basis }),
    verifiedAt: field.string({ nullable: true, resolve: (value) => iso(value.verifiedAt) }),
    checkedAt: field.string({ nullable: true, description: 'OBSERVED only: when it was last looked for.', resolve: (value) => iso(value.checkedAt) }),
  }),
});

const PlatformConnectionRef = builder.objectRef<ConnectionView>('PlatformConnection').implement({
  description: "One of the viewer's platform links. Linking a username proves nothing about who owns that account (PI-R02).",
  fields: (field) => ({
    id: field.id({ nullable: false, resolve: (view) => String(view.connection.id) }),
    platform: field.field({ nullable: false, type: PlatformCode, resolve: () => 'SLEEPER' as const }),
    sourceUserId: field.string({ nullable: false, resolve: (view) => view.connection.sourceUserId }),
    username: field.string({ nullable: true, resolve: (view) => view.connection.username }),
    displayName: field.string({ nullable: true, resolve: (view) => view.connection.displayName }),
    status: field.field({ nullable: false, type: ConnectionStatus, resolve: (view) => (view.connection.status === 'active' ? 'ACTIVE' : 'INACTIVE') }),
    health: field.field({ nullable: false, type: ConnectionHealthEnum, resolve: (view) => view.health }),
    connectedAt: field.string({ nullable: false, resolve: (view) => view.connection.connectedAt.toISOString() }),
    disconnectedAt: field.string({ nullable: true, resolve: (view) => iso(view.connection.disconnectedAt) }),
    discovery: field.field({ nullable: false, type: ResourceFreshnessRef, description: "This connection's league discovery.", resolve: (view) => view.discovery }),
  }),
});

const LeagueMemberRef = builder.objectRef<MemberRecord>('LeagueMember').implement({
  description: 'A league member; isCommissioner is Sleeper\'s is_owner (commissioner, not team owner).',
  fields: (field) => ({
    sourceUserId: field.exposeString('sourceUserId', { nullable: false }),
    displayName: field.exposeString('displayName', { nullable: true }),
    teamName: field.exposeString('teamName', { nullable: true }),
    isCommissioner: field.exposeBoolean('isCommissioner', { nullable: false }),
    current: field.exposeBoolean('current', { nullable: false, description: 'False once the member has left the league (kept for references).' }),
  }),
});

/** A stored reference → its resolution kind (derived when read, spec §3.4). */
function resolutionOf(reference: { gsisId: string | null; teamAbbr: string | null }): 'PLAYER' | 'TEAM_DEFENSE' | 'UNRESOLVED' {
  if (reference.gsisId !== null) return 'PLAYER';
  if (reference.teamAbbr !== null) return 'TEAM_DEFENSE';
  return 'UNRESOLVED';
}

type PlayerReference = { sourcePlayerId: string; gsisId: string | null; teamAbbr: string | null };

const LeaguePlayerRefRef = builder.objectRef<PlayerReference>('LeaguePlayerRef').implement({
  description: 'A platform player ID and what it resolved to; the original ID is always kept (ADR-0024).',
  fields: (field) => ({
    sourcePlayerId: field.exposeString('sourcePlayerId', { nullable: false }),
    resolution: field.field({ nullable: false, type: PlayerResolutionEnum, resolve: (reference) => resolutionOf(reference) }),
    playerId: field.id({ nullable: true, resolve: (reference) => reference.gsisId }),
    teamAbbr: field.exposeString('teamAbbr', { nullable: true }),
  }),
});

/** A slot's player reference, or null for an empty slot. */
const slotPlayer = (slot: { sourcePlayerId: string | null; gsisId: string | null; teamAbbr: string | null }): PlayerReference | null =>
  slot.sourcePlayerId === null ? null : { sourcePlayerId: slot.sourcePlayerId, gsisId: slot.gsisId, teamAbbr: slot.teamAbbr };

const UnresolvedPlayerRefRef = builder
  .objectRef<{ sourcePlayerId: string; name: string | null; position: string | null; seenIn: string[] }>('UnresolvedPlayerRef')
  .implement({
    description: 'A platform player ID with no canonical mapping; the label comes from the platform and is never stored.',
    fields: (field) => ({
      sourcePlayerId: field.exposeString('sourcePlayerId', { nullable: false }),
      name: field.exposeString('name', { nullable: true }),
      position: field.exposeString('position', { nullable: true }),
      seenIn: field.field({ nullable: false, type: [LeagueResourceEnum], resolve: (value) => value.seenIn as never }),
    }),
  });

// ---------------------------------------------------------------- settings

const ScoringRuleRef = builder.objectRef<{ statKey: string; points: number | null }>('ScoringRule').implement({
  description: 'One scoring rule as sent; points null = sent without a value. The frontend engine flags keys it cannot interpret (spec §8).',
  fields: (field) => ({
    statKey: field.exposeString('statKey', { nullable: false }),
    points: field.exposeFloat('points', { nullable: true }),
  }),
});

const WaiverRulesRef = builder.objectRef<SettingsView>('WaiverRules').implement({
  description: 'Waiver settings as sent; codes and fields marked unverified in the field mapping are not presented as fact.',
  fields: (field) => ({
    type: field.int({ nullable: true, resolve: (view) => view.league.settings.waiverType }),
    budget: field.int({ nullable: true, resolve: (view) => view.league.settings.waiverBudget }),
    bidMin: field.int({ nullable: true, resolve: (view) => view.league.settings.waiverBidMin }),
    clearDays: field.int({ nullable: true, resolve: (view) => view.league.settings.waiverClearDays }),
    dayOfWeek: field.int({ nullable: true, resolve: (view) => view.league.settings.waiverDayOfWeek }),
    daily: field.boolean({ nullable: true, resolve: (view) => view.league.settings.dailyWaivers }),
    dailyHour: field.int({ nullable: true, resolve: (view) => view.league.settings.dailyWaiversHour }),
    dailyDaysCode: field.int({ nullable: true, description: 'Packed code, encoding unverified.', resolve: (view) => view.league.settings.dailyWaiversDaysCode }),
    dailyLastRan: field.int({ nullable: true, resolve: (view) => view.league.settings.dailyWaiversLastRan }),
  }),
});

const TradeRulesRef = builder.objectRef<SettingsView>('TradeRules').implement({
  fields: (field) => ({
    deadlineWeek: field.int({ nullable: true, resolve: (view) => view.league.settings.tradeDeadlineWeek }),
    disabled: field.boolean({ nullable: true, resolve: (view) => view.league.settings.tradesDisabled }),
    pickTradingAllowed: field.boolean({ nullable: true, resolve: (view) => view.league.settings.pickTradingAllowed }),
    reviewDays: field.int({ nullable: true, resolve: (view) => view.league.settings.tradeReviewDays }),
    vetoVotesNeeded: field.int({ nullable: true, resolve: (view) => view.league.settings.vetoVotesNeeded }),
    vetoAutoPoll: field.boolean({ nullable: true, resolve: (view) => view.league.settings.vetoAutoPoll }),
  }),
});

const ReserveRulesRef = builder.objectRef<SettingsView>('ReserveRules').implement({
  fields: (field) => ({
    slots: field.int({ nullable: true, resolve: (view) => view.league.settings.reserveSlots }),
    allowsOut: field.boolean({ nullable: true, resolve: (view) => view.league.settings.reserveAllowsOut }),
    allowsDoubtful: field.boolean({ nullable: true, resolve: (view) => view.league.settings.reserveAllowsDoubtful }),
    allowsSuspended: field.boolean({ nullable: true, resolve: (view) => view.league.settings.reserveAllowsSuspended }),
    allowsNa: field.boolean({ nullable: true, resolve: (view) => view.league.settings.reserveAllowsNa }),
    allowsDnr: field.boolean({ nullable: true, resolve: (view) => view.league.settings.reserveAllowsDnr }),
    allowsCovid: field.boolean({ nullable: true, resolve: (view) => view.league.settings.reserveAllowsCovid }),
  }),
});

const TaxiRulesRef = builder.objectRef<SettingsView>('TaxiRules').implement({
  fields: (field) => ({
    slots: field.int({ nullable: true, resolve: (view) => view.league.settings.taxiSlots }),
    years: field.int({ nullable: true, resolve: (view) => view.league.settings.taxiYears }),
    allowsVeterans: field.boolean({ nullable: true, resolve: (view) => view.league.settings.taxiAllowsVeterans }),
    deadlineWeek: field.int({ nullable: true, resolve: (view) => view.league.settings.taxiDeadlineWeek }),
  }),
});

const PlayoffRulesRef = builder.objectRef<SettingsView>('PlayoffRules').implement({
  fields: (field) => ({
    weekStart: field.int({ nullable: true, resolve: (view) => view.league.settings.playoffWeekStart }),
    teams: field.int({ nullable: true, resolve: (view) => view.league.settings.playoffTeams }),
    type: field.int({ nullable: true, resolve: (view) => view.league.settings.playoffType }),
    roundType: field.int({ nullable: true, resolve: (view) => view.league.settings.playoffRoundType }),
    seedType: field.int({ nullable: true, resolve: (view) => view.league.settings.playoffSeedType }),
  }),
});

const LeagueSettingsRef = builder.objectRef<SettingsView>('LeagueSettings').implement({
  description: 'League settings; every scalar null = not sent; codes as sent (meanings in the field mapping, Appendix A §A3).',
  fields: (field) => ({
    totalRosters: field.int({ nullable: false, resolve: (view) => view.league.totalRosters }),
    seasonType: field.string({ nullable: true, resolve: (view) => view.league.seasonType }),
    leagueType: field.int({ nullable: true, resolve: (view) => view.league.settings.leagueType }),
    bestBall: field.boolean({ nullable: true, resolve: (view) => view.league.settings.isBestBall }),
    startWeek: field.int({ nullable: true, resolve: (view) => view.league.settings.startWeek }),
    lastScoredWeek: field.int({ nullable: true, resolve: (view) => view.league.settings.lastScoredWeek }),
    leagueAverageMatch: field.int({ nullable: true, resolve: (view) => view.league.settings.leagueAverageMatch }),
    addsDisabled: field.boolean({ nullable: true, resolve: (view) => view.league.settings.addsDisabled }),
    offseasonAddsAllowed: field.boolean({ nullable: true, resolve: (view) => view.league.settings.offseasonAddsAllowed }),
    benchLock: field.boolean({ nullable: true, resolve: (view) => view.league.settings.benchLock }),
    capacityOverride: field.int({ nullable: true, resolve: (view) => view.league.settings.capacityOverride }),
    waivers: field.field({ nullable: false, type: WaiverRulesRef, resolve: (view) => view }),
    trades: field.field({ nullable: false, type: TradeRulesRef, resolve: (view) => view }),
    reserve: field.field({ nullable: false, type: ReserveRulesRef, resolve: (view) => view }),
    taxi: field.field({ nullable: false, type: TaxiRulesRef, resolve: (view) => view }),
    playoffs: field.field({ nullable: false, type: PlayoffRulesRef, resolve: (view) => view }),
    positions: field.stringList({ nullable: false, description: 'Ordered roster positions, every code as sent.', resolve: (view) => view.positions }),
    scoring: field.field({ nullable: false, type: [ScoringRuleRef], description: 'Every scoring key as sent.', resolve: (view) => view.scoring }),
  }),
});

const LeagueSettingsResultRef = builder.objectRef<Awaited<ReturnType<typeof settingsResult>>>('LeagueSettingsResult').implement({
  fields: (field) => ({
    freshness: field.field({ nullable: false, type: ResourceFreshnessRef, resolve: (result) => result.freshness }),
    data: field.field({ type: LeagueSettingsRef, nullable: true, description: 'Null = unavailable.', resolve: (result) => result.data }),
  }),
});

const LeagueMembersResultRef = builder.objectRef<Awaited<ReturnType<typeof membersResult>>>('LeagueMembersResult').implement({
  fields: (field) => ({
    freshness: field.field({ nullable: false, type: ResourceFreshnessRef, resolve: (result) => result.freshness }),
    data: field.field({ type: [LeagueMemberRef], nullable: true, resolve: (result) => result.data }),
  }),
});

// ---------------------------------------------------------------- rosters and standings

const SLOT_GROUPS = { starter: 'STARTER', bench: 'BENCH', reserve: 'RESERVE', taxi: 'TAXI' } as const;

const RosterSlotRef = builder.objectRef<SlotRecord & { slotCode: string | null }>('RosterSlot').implement({
  fields: (field) => ({
    group: field.field({ nullable: false, type: SlotGroupEnum, resolve: (slot) => SLOT_GROUPS[slot.slotGroup] }),
    index: field.int({ nullable: false, resolve: (slot) => slot.slotIndex }),
    slotCode: field.exposeString('slotCode', { nullable: true, description: "A starter slot's lineup position code, as sent." }),
    player: field.field({ type: LeaguePlayerRefRef, nullable: true, description: 'Null = empty slot.', resolve: (slot) => slotPlayer(slot) }),
  }),
});

const FantasyTeamRef = builder.objectRef<TeamView>('FantasyTeam').implement({
  fields: (field) => ({
    id: field.id({ nullable: false, resolve: (view) => `${String(view.leagueId)}:${String(view.team.rosterId)}` }),
    rosterId: field.int({ nullable: false, resolve: (view) => view.team.rosterId }),
    isViewerTeam: field.exposeBoolean('isViewerTeam', { nullable: false }),
    owner: field.field({ type: LeagueMemberRef, nullable: true, resolve: (view) => view.owner }),
    coOwners: field.field({ nullable: false, type: [LeagueMemberRef], resolve: (view) => view.coOwners }),
    slots: field.field({ nullable: false, type: [RosterSlotRef], resolve: (view) => view.slots }),
  }),
});

const IdentityCoverageRef = builder.objectRef<IdentityCoverage>('IdentityCoverage').implement({
  description: 'How many non-empty roster references resolved to a canonical player or team defense.',
  fields: (field) => ({
    references: field.exposeInt('references', { nullable: false }),
    resolved: field.exposeInt('resolved', { nullable: false }),
    unresolved: field.exposeInt('unresolved', { nullable: false }),
    complete: field.exposeBoolean('complete', { nullable: false }),
  }),
});

const LeagueRostersResultRef = builder.objectRef<Awaited<ReturnType<typeof rostersResult>>>('LeagueRostersResult').implement({
  description: 'Collection completeness, identity coverage and freshness are three separate facts (spec §6.3).',
  fields: (field) => ({
    freshness: field.field({ nullable: false, type: ResourceFreshnessRef, resolve: (result) => result.freshness }),
    collection: field.field({ type: RosterCollectionEnum, nullable: true, description: 'Null when data is null. A list the platform did not send is INCOMPLETE, never empty.', resolve: (result) => result.collection }),
    identity: field.field({ type: IdentityCoverageRef, nullable: true, resolve: (result) => result.identity }),
    data: field.field({ type: [FantasyTeamRef], nullable: true, resolve: (result) => result.data }),
  }),
});

const TeamStandingRef = builder.objectRef<TeamRecord & { leagueId: number }>('TeamStanding').implement({
  fields: (field) => ({
    teamId: field.id({ nullable: false, resolve: (team) => `${String(team.leagueId)}:${String(team.rosterId)}` }),
    rosterId: field.exposeInt('rosterId', { nullable: false }),
    wins: field.exposeInt('wins', { nullable: true }),
    losses: field.exposeInt('losses', { nullable: true }),
    ties: field.exposeInt('ties', { nullable: true }),
    pointsFor: field.exposeFloat('pointsFor', { nullable: true }),
    pointsAgainst: field.exposeFloat('pointsAgainst', { nullable: true }),
    waiverPosition: field.exposeInt('waiverPosition', { nullable: true }),
    waiverBudgetUsed: field.exposeInt('waiverBudgetUsed', { nullable: true }),
    totalMoves: field.exposeInt('totalMoves', { nullable: true }),
  }),
});

const LeagueStandingsResultRef = builder
  .objectRef<{ freshness: ResourceFreshness; data: (TeamRecord & { leagueId: number })[] | null }>('LeagueStandingsResult')
  .implement({
    fields: (field) => ({
      freshness: field.field({ nullable: false, type: ResourceFreshnessRef, resolve: (result) => result.freshness }),
      data: field.field({ type: [TeamStandingRef], nullable: true, resolve: (result) => result.data }),
    }),
  });

// ---------------------------------------------------------------- matchups and transactions

type MatchupsResult = Awaited<ReturnType<typeof matchupsResult>>;
type MatchupTeamView = NonNullable<MatchupsResult['data']>[number];

const MatchupSlotRef = builder.objectRef<MatchupTeamView['starters'][number]>('MatchupSlot').implement({
  fields: (field) => ({
    index: field.int({ nullable: false, resolve: (slot) => slot.slotIndex }),
    player: field.field({ type: LeaguePlayerRefRef, nullable: true, resolve: (slot) => slotPlayer(slot) }),
    sourcePoints: field.exposeFloat('sourcePoints', { nullable: true, description: 'The platform\'s points; null = not posted, never 0.' }),
  }),
});

const MatchupTeamRef = builder.objectRef<MatchupTeamView>('MatchupTeam').implement({
  fields: (field) => ({
    teamId: field.id({ nullable: false, resolve: (team) => `${String(team.leagueId)}:${String(team.rosterId)}` }),
    rosterId: field.exposeInt('rosterId', { nullable: false }),
    matchupId: field.exposeInt('matchupId', { nullable: true }),
    opponentTeamId: field.id({ nullable: true, resolve: (team) => (team.opponentRosterId === null ? null : `${String(team.leagueId)}:${String(team.opponentRosterId)}`) }),
    sourcePoints: field.exposeFloat('sourcePoints', { nullable: true }),
    sourceCustomPoints: field.exposeFloat('sourceCustomPoints', { nullable: true }),
    isFinal: field.exposeBoolean('isFinal', { nullable: false }),
    starters: field.field({ nullable: false, type: [MatchupSlotRef], resolve: (team) => team.starters }),
    bench: field.field({ nullable: false, type: [MatchupSlotRef], resolve: (team) => team.bench }),
  }),
});

const LeagueMatchupsResultRef = builder.objectRef<MatchupsResult>('LeagueMatchupsResult').implement({
  fields: (field) => ({
    freshness: field.field({ nullable: false, type: ResourceFreshnessRef, resolve: (result) => result.freshness }),
    week: field.exposeInt('week', { nullable: false }),
    data: field.field({ type: [MatchupTeamRef], nullable: true, resolve: (result) => result.data }),
  }),
});

type TransactionView = TransactionRecord & { leagueId: number; creator: MemberRecord | null };

const TransactionPlayerRef = builder.objectRef<TransactionRecord['adds'][number]>('TransactionPlayer').implement({
  fields: (field) => ({
    rosterId: field.exposeInt('rosterId', { nullable: false }),
    player: field.field({ nullable: false, type: LeaguePlayerRefRef, resolve: (player) => player }),
  }),
});

const TransactionPickRef = builder.objectRef<TransactionRecord['picks'][number]>('TransactionPick').implement({
  fields: (field) => ({
    season: field.exposeInt('season', { nullable: false }),
    round: field.exposeInt('round', { nullable: false }),
    originalRosterId: field.exposeInt('originalRosterId', { nullable: false }),
    previousOwnerRosterId: field.exposeInt('previousOwnerRosterId', { nullable: true }),
    ownerRosterId: field.exposeInt('ownerRosterId', { nullable: false }),
  }),
});

const TransactionBudgetRef = builder.objectRef<TransactionRecord['budget'][number]>('TransactionBudget').implement({
  fields: (field) => ({
    senderRosterId: field.exposeInt('senderRosterId', { nullable: false }),
    receiverRosterId: field.exposeInt('receiverRosterId', { nullable: false }),
    amount: field.exposeInt('amount', { nullable: false }),
  }),
});

const LeagueTransactionRef = builder.objectRef<TransactionView>('LeagueTransaction').implement({
  description: 'An observed transaction; type and status are the platform\'s own vocabulary, as sent.',
  fields: (field) => ({
    id: field.id({ nullable: false, resolve: (transaction) => `${String(transaction.leagueId)}:${transaction.sourceTransactionId}` }),
    sourceTransactionId: field.exposeString('sourceTransactionId', { nullable: false }),
    type: field.exposeString('type', { nullable: false }),
    status: field.exposeString('status', { nullable: false }),
    week: field.exposeInt('week', { nullable: true }),
    createdAt: field.string({ nullable: true, resolve: (transaction) => iso(transaction.createdAt) }),
    statusUpdatedAt: field.string({ nullable: true, resolve: (transaction) => iso(transaction.statusUpdatedAt) }),
    waiverBid: field.exposeInt('waiverBid', { nullable: true }),
    creator: field.field({ type: LeagueMemberRef, nullable: true, resolve: (transaction) => transaction.creator }),
    rosterIds: field.intList({ nullable: false, resolve: (transaction) => transaction.rosterIds }),
    consenterRosterIds: field.intList({ nullable: false, resolve: (transaction) => transaction.consenterRosterIds }),
    adds: field.field({ nullable: false, type: [TransactionPlayerRef], resolve: (transaction) => transaction.adds }),
    drops: field.field({ nullable: false, type: [TransactionPlayerRef], resolve: (transaction) => transaction.drops }),
    picks: field.field({ nullable: false, type: [TransactionPickRef], resolve: (transaction) => transaction.picks }),
    budget: field.field({ nullable: false, type: [TransactionBudgetRef], resolve: (transaction) => transaction.budget }),
  }),
});

const LeagueTransactionsResultRef = builder.objectRef<Awaited<ReturnType<typeof transactionsResult>>>('LeagueTransactionsResult').implement({
  fields: (field) => ({
    freshness: field.field({ nullable: false, type: ResourceFreshnessRef, resolve: (result) => result.freshness }),
    week: field.exposeInt('week', { nullable: false }),
    data: field.field({ type: [LeagueTransactionRef], nullable: true, resolve: (result) => result.data }),
  }),
});

// ---------------------------------------------------------------- league

/** The week argument, or the current week, resolved once per request; only an ACTIVE viewer may cause a platform call (spec §5.6). */
async function resolveWeek(value: number | null | undefined, view: LeagueView, ctx: GraphQLContext): Promise<number> {
  const week = weekArg(value);
  if (week !== undefined) return week;
  const call = view.access === 'ACTIVE';
  return memo(ctx, `currentWeek:${String(call)}`, () => platformServices().refresh.currentWeek({ call }));
}

const FantasyLeagueRef = builder.objectRef<LeagueView>('FantasyLeague').implement({
  description: 'A league reached through the viewer\'s own connections; nested fields use the access resolved here (spec §6.5).',
  fields: (field) => ({
    id: field.id({ nullable: false, resolve: (view) => String(view.league.id) }),
    platform: field.field({ nullable: false, type: PlatformCode, resolve: () => 'SLEEPER' as const }),
    sourceLeagueId: field.string({ nullable: false, resolve: (view) => view.league.sourceLeagueId }),
    season: field.int({ nullable: false, resolve: (view) => view.league.season }),
    name: field.string({ nullable: false, resolve: (view) => view.league.name }),
    status: field.string({ nullable: false, description: "The platform's status, as sent.", resolve: (view) => view.league.status }),
    access: field.field({ nullable: false, type: LeagueAccessEnum, resolve: (view) => view.access }),
    settings: field.field({ nullable: false, type: LeagueSettingsResultRef, resolve: (view, _args, ctx) => memo(ctx, `settings:${String(view.league.id)}`, () => settingsResult(deps(), view)) }),
    members: field.field({ nullable: false, type: LeagueMembersResultRef, resolve: (view, _args, ctx) => memo(ctx, `members:${String(view.league.id)}`, () => membersResult(deps(), view)) }),
    rosters: field.field({ nullable: false, type: LeagueRostersResultRef, resolve: (view, _args, ctx) => memo(ctx, `rosters:${String(view.league.id)}`, () => rostersResult(deps(), view)) }),
    standings: field.field({ nullable: false,
      type: LeagueStandingsResultRef,
      resolve: async (view, _args, ctx) => {
        const result = await memo(ctx, `standings:${String(view.league.id)}`, () => standingsResult(deps(), view));
        return { freshness: result.freshness, data: result.data?.map((team) => ({ ...team, leagueId: view.league.id })) ?? null };
      },
    }),
    matchups: field.field({ nullable: false,
      type: LeagueMatchupsResultRef,
      args: { week: field.arg.int({ required: false, description: 'Default: the current week.' }) },
      resolve: async (view, args, ctx) => {
        const week = await resolveWeek(args.week, view, ctx);
        return memo(ctx, `matchups:${String(view.league.id)}:${String(week)}`, () => matchupsResult(deps(), view, week));
      },
    }),
    transactions: field.field({ nullable: false,
      type: LeagueTransactionsResultRef,
      args: { week: field.arg.int({ required: false, description: 'Default: the current week.' }) },
      resolve: async (view, args, ctx) => {
        const week = await resolveWeek(args.week, view, ctx);
        return memo(ctx, `transactions:${String(view.league.id)}:${String(week)}`, () => transactionsResult(deps(), view, week));
      },
    }),
    capabilities: field.field({ nullable: false, type: [CapabilityRef], resolve: (view) => capabilitiesOf(deps(), view) }),
    unresolvedPlayers: field.field({ nullable: false, type: [UnresolvedPlayerRefRef], resolve: (view) => unresolvedOf(deps(), view) }),
  }),
});

// ---------------------------------------------------------------- leagues list

interface LeaguesResult {
  season: number;
  discovery: ConnectionView[];
  complete: boolean;
  data: LeagueView[] | null;
}

const ConnectionDiscoveryRef = builder.objectRef<ConnectionView>('ConnectionDiscovery').implement({
  fields: (field) => ({
    connection: field.field({ nullable: false, type: PlatformConnectionRef, resolve: (view) => view }),
    freshness: field.field({ nullable: false, type: ResourceFreshnessRef, resolve: (view) => view.discovery }),
  }),
});

const FantasyLeaguesResultRef = builder.objectRef<LeaguesResult>('FantasyLeaguesResult').implement({
  fields: (field) => ({
    season: field.exposeInt('season', { nullable: false }),
    discovery: field.field({ nullable: false, type: [ConnectionDiscoveryRef], description: 'One per viewer connection, active and inactive.', resolve: (result) => result.discovery }),
    complete: field.exposeBoolean('complete', { nullable: false, description: "True only when every ACTIVE connection's discovery is FRESH." }),
    data: field.field({
      type: [FantasyLeagueRef],
      nullable: true,
      description: 'Union over the viewer\'s connections; null when no connection has usable discovery data; [] when discovery found none.',
      resolve: (result) => result.data,
    }),
  }),
});

/**
 * The viewer's connections, described. Active connections are discovered (when stale) only for the current
 * season: past seasons are never imported (spec §0.2), so another season reads stored links only and never
 * overwrites the current season's discovery state (security review, 2026-12-01).
 */
async function viewerConnections(ctx: GraphQLContext, season: number, currentSeasonValue: number): Promise<ConnectionView[]> {
  const services = deps();
  const connections = await findConnectionsForUser(services.pool, viewer(ctx).id);
  if (season === currentSeasonValue) {
    for (const connection of connections) {
      if (connection.status === 'active') await services.refresh.discover(connection, season);
    }
  }
  const current = await findConnectionsForUser(services.pool, viewer(ctx).id);
  return Promise.all(current.map((connection) => viewConnection(services, connection, season)));
}

/** Validates an optional season argument. */
function seasonArg(value: number | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 2000 || value > 2100) throw new GraphQLError('season must be a four-digit year', { extensions: { code: 'BAD_INPUT' } });
  return value;
}

builder.queryFields((field) => ({
  platformConnections: field.field({ nullable: false,
    type: [PlatformConnectionRef],
    description: "The viewer's platform connections, active and inactive.",
    resolve: async (_root, _args, ctx) => {
      const services = deps();
      const connections = await findConnectionsForUser(services.pool, viewer(ctx).id);
      // only a viewer with an active connection may cause a platform call (spec §5.6)
      const season = await currentSeason(services.refresh, { call: connections.some((connection) => connection.status === 'active') });
      return Promise.all(connections.map((connection) => viewConnection(services, connection, season)));
    },
  }),
  fantasyLeagues: field.field({ nullable: false,
    type: FantasyLeaguesResultRef,
    args: { season: field.arg.int({ required: false, description: 'Default: the current season.' }) },
    resolve: async (_root, args, ctx): Promise<LeaguesResult> => {
      const services = deps();
      const requested = seasonArg(args.season);
      const hasActive = (await findConnectionsForUser(services.pool, viewer(ctx).id)).some((connection) => connection.status === 'active');
      const thisSeason = await currentSeason(services.refresh, { call: hasActive });
      const season = requested ?? thisSeason;
      const discovery = await viewerConnections(ctx, season, thisSeason);
      const links = await readLinksForUser(services.pool, viewer(ctx).id, { season });
      const usable = links.length > 0 || discovery.some((view) => view.discovery.lastSuccessAt !== null);
      const leagueIds = [...new Set(links.map((link) => link.leagueId))];
      const leagues = await readLeagues(services.pool, leagueIds);
      const data = leagues.map((league): LeagueView => {
        const mine = links.filter((link) => link.leagueId === league.id);
        const active = mine.some((link) => link.connectionActive && link.leftAt === null);
        return { league, access: active ? 'ACTIVE' : 'RETAINED', viewerUserId: viewer(ctx).id };
      });
      // complete only for the current season, where discovery runs; another season is never re-read
      const complete = season === thisSeason && discovery.filter((view) => view.connection.status === 'active').every((view) => view.discovery.state === 'FRESH');
      return { season, discovery, complete, data: usable ? data : null };
    },
  }),
  fantasyLeague: field.field({
    type: FantasyLeagueRef,
    nullable: true,
    args: { id: field.arg.id({ required: true }) },
    description: 'Null when absent or not reachable by the viewer.',
    resolve: async (_root, args, ctx) => {
      const leagueId = parseKey(args.id);
      if (leagueId === undefined) return null;
      return (await viewLeague(deps(), viewer(ctx).id, leagueId)) ?? null;
    },
  }),
}));

// ---------------------------------------------------------------- mutations (the backend's first Mutation type)

builder.mutationType({});

const RESOURCES: Record<string, LeagueResource> = {
  SETTINGS: 'settings', MEMBERS: 'members', ROSTERS: 'rosters', STANDINGS: 'standings', MATCHUPS: 'matchups', TRANSACTIONS: 'transactions',
};

/** A connection record → its view (health and discovery), from stored state only. */
async function describe(connection: ConnectionRecord): Promise<ConnectionView> {
  const services = deps();
  return viewConnection(services, connection, await currentSeason(services.refresh, { call: false }));
}

builder.mutationFields((field) => ({
  connectSleeper: field.field({ nullable: false,
    type: PlatformConnectionRef,
    args: { username: field.arg.string({ required: true }) },
    resolve: async (_root, args, ctx) => {
      try {
        return await describe(await connectSleeper(platformServices(), viewer(ctx), args.username));
      } catch (error) {
        throw toGraphQLError(error);
      }
    },
  }),
  disconnectPlatform: field.field({ nullable: false,
    type: PlatformConnectionRef,
    args: { connectionId: field.arg.id({ required: true }) },
    resolve: async (_root, args, ctx) => {
      const connectionId = parseKey(args.connectionId);
      if (connectionId === undefined) throw notFound();
      try {
        return await describe(await disconnectPlatform(platformServices(), viewer(ctx), connectionId));
      } catch (error) {
        throw toGraphQLError(error);
      }
    },
  }),
  reconnectPlatform: field.field({ nullable: false,
    type: PlatformConnectionRef,
    args: { connectionId: field.arg.id({ required: true }) },
    resolve: async (_root, args, ctx) => {
      const connectionId = parseKey(args.connectionId);
      if (connectionId === undefined) throw notFound();
      try {
        return await describe(await reconnectPlatform(platformServices(), viewer(ctx), connectionId));
      } catch (error) {
        throw toGraphQLError(error);
      }
    },
  }),
  refreshFantasyLeague: field.field({ nullable: false,
    type: FantasyLeagueRef,
    description: 'Forced refresh; 60-second cooldown per resource; RETAINED access refreshes nothing.',
    args: { leagueId: field.arg.id({ required: true }), resources: field.arg({ type: [LeagueResourceEnum], required: false }) },
    resolve: async (_root, args, ctx) => {
      const leagueId = parseKey(args.leagueId);
      const services = deps();
      const view = leagueId === undefined ? undefined : await viewLeague(services, viewer(ctx).id, leagueId);
      if (!view) throw notFound();
      if (view.access !== 'ACTIVE') return view;
      const week = await services.refresh.currentWeek();
      const wanted = new Set((args.resources ?? Object.keys(RESOURCES)).map((name) => RESOURCES[name]!).filter(Boolean));
      // one /rosters read refreshes both rosters and standings (spec §5.1): never read it twice
      if (wanted.has('rosters')) wanted.delete('standings');
      for (const resource of wanted) await services.refresh.ensureFresh(view.league.id, resource, week, { force: true });
      return view;
    },
  }),
}));
