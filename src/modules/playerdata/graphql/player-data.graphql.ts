/** The four targeted reads and the two reference reads (planning spec ff-mcp-and-agent-spec §2; D30, D17;
 * ADR-0016, ADR-0044). Filtering, adding up, sorting and limiting happen in SQL. */
import { GraphQLError } from 'graphql';
import { builder } from '../../../graphql/builder.js';
import { getPool } from '../../../db/pool.js';
import { PlayerRef } from '../../nfl/graphql/nfl.graphql.js';
import type { StoredDepthRow, StoredInjuryRow } from '../model/reference.model.js';
import { METRICS, type StatMetric } from '../model/stats.model.js';
import { depthChartHistory, type DepthChange, type DepthHistoryResult, type DepthSlot, type PlayerDepthHistory } from '../service/depth.service.js';
import { injuryHistory, type InjuryHistoryResult, type InjurySnapshot, type InjuryWeek, type PlayerInjuryHistory, type SeasonWeek } from '../service/injury.service.js';
import { BadInputError } from '../service/input.js';
import { depthChartRows, injuryReports, type StoredPage } from '../service/reference.service.js';
import { searchPlayers, type SearchResult } from '../service/search.service.js';
import { playerStats, type PlayerStatRow, type PlayerStatsResult, type StatValue } from '../service/stats.service.js';

/** Runs a read, reporting a refused argument as BAD_INPUT. */
async function checked<Result>(read: () => Promise<Result>): Promise<Result> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof BadInputError)) throw error;
    throw new GraphQLError(error.message, { extensions: { code: 'BAD_INPUT' } });
  }
}

// ---------------------------------------------------------------- search

const PlayerPositionEnum = builder.enumType('PlayerPosition', { values: ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'] as const });

const PlayerSearchResultRef = builder.objectRef<SearchResult>('PlayerSearchResult').implement({
  description: 'Players and team defenses that match, best match first.',
  fields: (field) => ({
    items: field.field({ type: [PlayerRef], nullable: false, resolve: (result) => result.items }),
    truncated: field.exposeBoolean('truncated', { nullable: false, description: 'True when more matched than were returned.' }),
  }),
});

// ----------------------------------------------------------------- stats

const StatMetricEnum = builder.enumType('StatMetric', {
  description: 'Countable stats: offense, kicking, or team defense (DEFENSE_*, *_ALLOWED).',
  values: Object.keys(METRICS) as StatMetric[],
});
const StatGroupEnum = builder.enumType('StatGroup', { values: ['WEEK', 'TOTAL'] as const });
const SortDirectionEnum = builder.enumType('SortDirection', { values: ['ASC', 'DESC'] as const });

const PlayerStatsInputRef = builder.inputType('PlayerStatsInput', {
  fields: (field) => ({
    season: field.int({ description: 'Default: the current season.' }),
    fromWeek: field.int({ description: '1 to 18; with toWeek.' }),
    toWeek: field.int(),
    lastWeeks: field.int({ description: 'The most recent 1 to 18 weeks that have stats; not together with fromWeek and toWeek.' }),
    playerIds: field.idList({ description: '1 to 50 IDs.' }),
    positions: field.field({ type: [PlayerPositionEnum] }),
    metrics: field.field({ type: [StatMetricEnum], required: true, description: '1 to 12 metrics of one kind.' }),
    groupBy: field.field({ type: StatGroupEnum, required: true }),
    sortBy: field.field({ type: StatMetricEnum, description: 'One of metrics; needed when no playerIds are given.' }),
    direction: field.field({ type: SortDirectionEnum, defaultValue: 'DESC' }),
    limit: field.int({ defaultValue: 10, description: '1 to 50.' }),
  }),
});

const StatValueRef = builder.objectRef<StatValue>('StatValue').implement({
  fields: (field) => ({
    metric: field.field({ type: StatMetricEnum, nullable: false, resolve: (value) => value.metric }),
    value: field.exposeFloat('value', { nullable: true }),
  }),
});

const PlayerStatRowRef = builder.objectRef<PlayerStatRow>('PlayerStatRow').implement({
  fields: (field) => ({
    playerId: field.exposeID('playerId', { nullable: false }),
    name: field.exposeString('name', { nullable: false }),
    position: field.exposeString('position', { nullable: false }),
    team: field.exposeString('team', { nullable: true, description: 'His team in the latest week of the range.' }),
    week: field.exposeInt('week', { nullable: true, description: 'Null for a total.' }),
    weeksPlayed: field.exposeInt('weeksPlayed', { nullable: false, description: 'Weeks with a stat row in the range.' }),
    values: field.field({ type: [StatValueRef], nullable: false, resolve: (row) => row.values }),
  }),
});

const PlayerStatsResultRef = builder.objectRef<PlayerStatsResult>('PlayerStatsResult').implement({
  description: 'Regular-season stats and the weeks they cover.',
  fields: (field) => ({
    season: field.exposeInt('season', { nullable: false }),
    fromWeek: field.exposeInt('fromWeek', { nullable: false, description: '0 when the season has no loaded weeks.' }),
    toWeek: field.exposeInt('toWeek', { nullable: false }),
    lastWeekComplete: field.exposeBoolean('lastWeekComplete', { nullable: false, description: 'Every game of toWeek is final.' }),
    rows: field.field({ type: [PlayerStatRowRef], nullable: false, resolve: (result) => result.rows }),
    truncated: field.exposeBoolean('truncated', { nullable: false }),
    unknownIds: field.exposeIDList('unknownIds', { nullable: false }),
  }),
});

// -------------------------------------------------------- injury history

const InjuryListingEnum = builder.enumType('InjuryListing', {
  description: 'NO_REPORT means unknown: never healthy, never unchanged.',
  values: ['LISTED', 'NOT_LISTED', 'NO_REPORT'] as const,
});
const ComparisonEnum = builder.enumType('Comparison', { values: ['CHANGED', 'SAME', 'NOT_COMPARABLE'] as const });

const SeasonWeekRef = builder.objectRef<SeasonWeek>('SeasonWeek').implement({
  fields: (field) => ({
    season: field.exposeInt('season', { nullable: false }),
    week: field.exposeInt('week', { nullable: false }),
  }),
});

const InjurySnapshotRef = builder.objectRef<InjurySnapshot>('InjurySnapshot').implement({
  description: 'What the previous game week said.',
  fields: (field) => ({
    season: field.exposeInt('season', { nullable: false }),
    week: field.exposeInt('week', { nullable: false }),
    team: field.exposeString('team', { nullable: false }),
    listing: field.field({ type: InjuryListingEnum, nullable: false, resolve: (snapshot) => snapshot.listing }),
    gameStatus: field.exposeString('gameStatus', { nullable: true }),
    practiceStatus: field.exposeString('practiceStatus', { nullable: true }),
    primaryInjury: field.exposeString('primaryInjury', { nullable: true }),
  }),
});

const InjuryWeekRef = builder.objectRef<InjuryWeek>('InjuryWeek').implement({
  description: 'One game week of a player, placed by its game date.',
  fields: (field) => ({
    season: field.exposeInt('season', { nullable: false }),
    week: field.exposeInt('week', { nullable: false }),
    gameType: field.exposeString('gameType', { nullable: false }),
    gameDate: field.exposeString('gameDate', { nullable: true }),
    team: field.exposeString('team', { nullable: false }),
    teamInferred: field.exposeBoolean('teamInferred', { nullable: false, description: 'True when no row of that week names his team.' }),
    listing: field.field({ type: InjuryListingEnum, nullable: false, resolve: (week) => week.listing }),
    gameStatus: field.exposeString('gameStatus', { nullable: true }),
    practiceStatus: field.exposeString('practiceStatus', { nullable: true }),
    primaryInjury: field.exposeString('primaryInjury', { nullable: true }),
    comparison: field.field({ type: ComparisonEnum, nullable: false, resolve: (week) => week.comparison }),
    previous: field.field({ type: InjurySnapshotRef, nullable: true, resolve: (week) => week.previous }),
  }),
});

const InjuryCoverageRef = builder.objectRef<PlayerInjuryHistory['coverage']>('InjuryCoverage').implement({
  fields: (field) => ({
    first: field.field({ type: SeasonWeekRef, nullable: true, resolve: (coverage) => coverage.first }),
    last: field.field({ type: SeasonWeekRef, nullable: true, resolve: (coverage) => coverage.last }),
    latestReport: field.field({ type: SeasonWeekRef, nullable: true, description: 'The newest report loaded for his team.', resolve: (coverage) => coverage.latestReport }),
  }),
});

const PlayerInjuryHistoryRef = builder.objectRef<PlayerInjuryHistory>('PlayerInjuryHistory').implement({
  fields: (field) => ({
    playerId: field.exposeID('playerId', { nullable: false }),
    name: field.exposeString('name', { nullable: false }),
    weeks: field.field({ type: [InjuryWeekRef], nullable: false, resolve: (history) => history.weeks }),
    coverage: field.field({ type: InjuryCoverageRef, nullable: false, resolve: (history) => history.coverage }),
  }),
});

const HistoryInjuryResultRef = builder.objectRef<InjuryHistoryResult>('HistoryInjuryResult').implement({
  fields: (field) => ({
    players: field.field({ type: [PlayerInjuryHistoryRef], nullable: false, resolve: (result) => result.players }),
    notCovered: field.exposeIDList('notCovered', { nullable: false, description: 'Team defenses: no such data exists.' }),
    unknownIds: field.exposeIDList('unknownIds', { nullable: false }),
  }),
});

// --------------------------------------------------------- depth history

const DepthSlotRef = builder.objectRef<DepthSlot>('DepthSlot').implement({
  description: 'One place on a depth chart; rank 1 is the starter.',
  fields: (field) => ({
    team: field.exposeString('team', { nullable: false }),
    formation: field.exposeString('formation', { nullable: false }),
    position: field.exposeString('position', { nullable: false }),
    slot: field.exposeInt('slot', { nullable: false }),
    rank: field.exposeInt('rank', { nullable: false }),
  }),
});

const DepthChangeRef = builder.objectRef<DepthChange>('DepthChange').implement({
  description: 'A change that happened between two snapshots.',
  fields: (field) => ({
    observedAt: field.string({ nullable: false, resolve: (change) => change.observedAt.toISOString() }),
    previousObservedAt: field.string({ nullable: false, resolve: (change) => change.previousObservedAt.toISOString() }),
    before: field.field({ type: [DepthSlotRef], nullable: false, description: 'Empty = not on the chart.', resolve: (change) => change.before }),
    after: field.field({ type: [DepthSlotRef], nullable: false, description: 'Empty = not on the chart.', resolve: (change) => change.after }),
  }),
});

const DepthBaselineRef = builder.objectRef<{ observedAt: Date; slots: DepthSlot[] }>('DepthBaseline').implement({
  description: 'The first snapshot the changes are measured from.',
  fields: (field) => ({
    observedAt: field.string({ nullable: false, resolve: (baseline) => baseline.observedAt.toISOString() }),
    slots: field.field({ type: [DepthSlotRef], nullable: false, resolve: (baseline) => baseline.slots }),
  }),
});

const DepthCoverageRef = builder.objectRef<PlayerDepthHistory['coverage']>('DepthCoverage').implement({
  fields: (field) => ({
    firstSnapshot: field.string({ nullable: true, resolve: (coverage) => coverage.firstSnapshot?.toISOString() ?? null }),
    lastSnapshot: field.string({ nullable: true, resolve: (coverage) => coverage.lastSnapshot?.toISOString() ?? null }),
    startsAfterSince: field.exposeBoolean('startsAfterSince', { nullable: false, description: 'True when nothing is held for the start of the period.' }),
    unmatchedRows: field.exposeInt('unmatchedRows', { nullable: false, description: "Rows on his teams' charts with no player ID." }),
  }),
});

const PlayerDepthHistoryRef = builder.objectRef<PlayerDepthHistory>('PlayerDepthHistory').implement({
  fields: (field) => ({
    playerId: field.exposeID('playerId', { nullable: false }),
    name: field.exposeString('name', { nullable: false }),
    baseline: field.field({ type: DepthBaselineRef, nullable: true, resolve: (history) => history.baseline }),
    changes: field.field({ type: [DepthChangeRef], nullable: false, resolve: (history) => history.changes }),
    coverage: field.field({ type: DepthCoverageRef, nullable: false, resolve: (history) => history.coverage }),
  }),
});

const HistoryDepthResultRef = builder.objectRef<DepthHistoryResult>('HistoryDepthResult').implement({
  fields: (field) => ({
    players: field.field({ type: [PlayerDepthHistoryRef], nullable: false, resolve: (result) => result.players }),
    notCovered: field.exposeIDList('notCovered', { nullable: false, description: 'Team defenses: no such data exists.' }),
    unknownIds: field.exposeIDList('unknownIds', { nullable: false }),
  }),
});

// ------------------------------------------------------- reference reads

const StoredInjuryRowRef = builder.objectRef<StoredInjuryRow>('StoredInjuryRow').implement({
  fields: (field) => ({
    season: field.exposeInt('season', { nullable: false }),
    week: field.exposeInt('week', { nullable: false }),
    gameType: field.exposeString('game_type', { nullable: false }),
    team: field.exposeString('team', { nullable: false }),
    playerId: field.exposeID('gsis_id', { nullable: false }),
    reportStatus: field.exposeString('report_status', { nullable: true }),
    practiceStatus: field.exposeString('practice_status', { nullable: true }),
    reportPrimaryInjury: field.exposeString('report_primary_injury', { nullable: true }),
    practicePrimaryInjury: field.exposeString('practice_primary_injury', { nullable: true }),
  }),
});

const StoredDepthRowRef = builder.objectRef<StoredDepthRow>('StoredDepthRow').implement({
  fields: (field) => ({
    observedAt: field.exposeString('observed_at', { nullable: false, description: 'YYYY-MM-DD hh:mm:ss, UTC.' }),
    team: field.exposeString('team', { nullable: false }),
    playerId: field.exposeID('gsis_id', { nullable: true }),
    formation: field.exposeString('pos_grp', { nullable: false }),
    position: field.exposeString('pos_abb', { nullable: true }),
    slot: field.exposeInt('pos_slot', { nullable: false }),
    rank: field.exposeInt('pos_rank', { nullable: false }),
  }),
});

const StoredInjuryPageRef = builder.objectRef<StoredPage<StoredInjuryRow>>('StoredInjuryPage').implement({
  fields: (field) => ({
    rows: field.field({ type: [StoredInjuryRowRef], nullable: false, resolve: (page) => page.rows }),
    nextCursor: field.exposeString('nextCursor', { nullable: true }),
  }),
});

const StoredDepthPageRef = builder.objectRef<StoredPage<StoredDepthRow>>('StoredDepthPage').implement({
  fields: (field) => ({
    rows: field.field({ type: [StoredDepthRowRef], nullable: false, resolve: (page) => page.rows }),
    nextCursor: field.exposeString('nextCursor', { nullable: true }),
  }),
});

// --------------------------------------------------------------- queries

builder.queryFields((field) => ({
  searchPlayers: field.field({
    type: PlayerSearchResultRef,
    nullable: false,
    description: "Finds players and team defenses in the current season's list. Give a name, a team or a position.",
    args: {
      name: field.arg.string({ description: 'Part of a name; case and accents are ignored.' }),
      team: field.arg.string({ description: 'A team code, such as KC.' }),
      position: field.arg({ type: PlayerPositionEnum }),
      limit: field.arg.int({ defaultValue: 20, description: '1 to 50.' }),
    },
    resolve: (_root, args) => checked(() => searchPlayers(getPool(), { ...args, limit: args.limit ?? 20 })),
  }),
  playerStats: field.field({
    type: PlayerStatsResultRef,
    nullable: false,
    description: 'Weekly stats or totals over a range of weeks, filtered, sorted and limited.',
    args: { input: field.arg({ type: PlayerStatsInputRef, required: true }) },
    resolve: (_root, { input }) =>
      checked(() =>
        playerStats(getPool(), {
          ...input,
          playerIds: input.playerIds?.map(String),
          direction: input.direction ?? 'DESC',
          limit: input.limit ?? 10,
        }),
      ),
  }),
  injuryHistory: field.field({
    type: HistoryInjuryResultRef,
    nullable: false,
    description: 'Injury status by game week since a date, each compared with the week before.',
    args: {
      playerIds: field.arg.idList({ required: true, description: '1 to 50 IDs.' }),
      since: field.arg.string({ required: true, description: 'YYYY-MM-DD, at most 365 days ago.' }),
      changesOnly: field.arg.boolean({ defaultValue: false, description: 'Leave out unchanged weeks; unknown ones stay.' }),
    },
    resolve: (_root, args) => checked(() => injuryHistory(getPool(), args.playerIds.map(String), args.since, args.changesOnly ?? false)),
  }),
  depthChartHistory: field.field({
    type: HistoryDepthResultRef,
    nullable: false,
    description: 'Depth-chart changes since a date, from dated snapshots.',
    args: {
      playerIds: field.arg.idList({ required: true, description: '1 to 50 IDs.' }),
      since: field.arg.string({ required: true, description: 'YYYY-MM-DD, at most 365 days ago.' }),
    },
    resolve: (_root, args) => checked(() => depthChartHistory(getPool(), args.playerIds.map(String), args.since)),
  }),
  injuryReports: field.field({
    type: StoredInjuryPageRef,
    nullable: false,
    description: 'Evaluation only: stored injury rows of a season, as they are.',
    args: { season: field.arg.int({ required: true }), after: field.arg.string(), limit: field.arg.int({ defaultValue: 1000 }) },
    resolve: (_root, args) => checked(() => injuryReports(getPool(), args.season, args.after, args.limit ?? 1000)),
  }),
  depthChartRows: field.field({
    type: StoredDepthPageRef,
    nullable: false,
    description: "Evaluation only: a team's stored depth-chart rows of a season, as they are.",
    args: { season: field.arg.int({ required: true }), team: field.arg.string({ required: true }), after: field.arg.string(), limit: field.arg.int({ defaultValue: 1000 }) },
    resolve: (_root, args) => checked(() => depthChartRows(getPool(), args.season, args.team, args.after, args.limit ?? 1000)),
  }),
}));
