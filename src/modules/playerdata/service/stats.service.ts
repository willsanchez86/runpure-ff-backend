/** Weekly stat rules (planning spec ff-mcp-and-agent-spec §2.3). Regular season only. */
import type { Pool } from 'mysql2/promise';
import { mapPosition } from '../../nfl/service/nfl.service.js';
import { currentSeason } from '../../pipeline/service/season.js';
import { findExistingTeams, findPlayerIdentities } from '../model/identity.model.js';
import {
  METRICS,
  findDefenseStats,
  findLoadedWeeks,
  findPlayerStats,
  isWeekComplete,
  type StatFamily,
  type StatMetric,
  type StatQuery,
  type StatResultRow,
} from '../model/stats.model.js';
import { BadInputError, requireRange, splitPlayerIds, type PlayerPosition } from './input.js';

/** What the caller asked for. */
export interface StatsArgs {
  season?: number | null;
  fromWeek?: number | null;
  toWeek?: number | null;
  lastWeeks?: number | null;
  playerIds?: readonly string[] | null;
  positions?: readonly PlayerPosition[] | null;
  metrics: readonly StatMetric[];
  groupBy: 'WEEK' | 'TOTAL';
  sortBy?: StatMetric | null;
  direction: 'ASC' | 'DESC';
  limit: number;
}

/** One value. */
export interface StatValue {
  metric: StatMetric;
  value: number | null;
}

/** One player-week, or one player's total. */
export interface PlayerStatRow {
  playerId: string;
  name: string;
  position: string;
  team: string | null;
  week: number | null;
  weeksPlayed: number;
  values: StatValue[];
}

/** The rows and the weeks they cover. */
export interface PlayerStatsResult {
  season: number;
  /** 0 when the season has no loaded weeks. */
  fromWeek: number;
  toWeek: number;
  lastWeekComplete: boolean;
  rows: PlayerStatRow[];
  truncated: boolean;
  unknownIds: string[];
}

/** The positions each family covers. */
const FAMILY_POSITIONS: Record<StatFamily, readonly PlayerPosition[]> = {
  OFFENSE: ['QB', 'RB', 'WR', 'TE'],
  KICKING: ['K'],
  DEFENSE: ['DEF'],
};

/** The one family all metrics come from. */
function familyOf(metrics: readonly StatMetric[]): StatFamily {
  const distinct = new Set(metrics);
  if (distinct.size < 1 || distinct.size > 12 || distinct.size !== metrics.length) throw new BadInputError('metrics needs 1 to 12 different metrics');
  const families = new Set(metrics.map((metric) => METRICS[metric].family));
  if (families.size > 1) throw new BadInputError('metrics must all be offense, all kicking or all team defense; ask separately');
  return [...families][0]!;
}

/** Checks the week arguments' form; the loaded weeks decide the rest. */
function checkWeeks({ fromWeek, toWeek, lastWeeks }: StatsArgs): void {
  if ((fromWeek == null) !== (toWeek == null)) throw new BadInputError('give both fromWeek and toWeek, or neither');
  if (lastWeeks != null && fromWeek != null) throw new BadInputError('give lastWeeks or fromWeek and toWeek, not both');
  if (lastWeeks != null) requireRange('lastWeeks', lastWeeks, 1, 18);
  if (fromWeek == null || toWeek == null) return;
  requireRange('fromWeek', fromWeek, 1, 18);
  requireRange('toWeek', toWeek, 1, 18);
  if (fromWeek > toWeek) throw new BadInputError('fromWeek must not be after toWeek');
}

/** The weeks to read; null when the season has none loaded. */
function weekRange(args: StatsArgs, loaded: readonly number[]): [number, number] | null {
  if (args.fromWeek != null && args.toWeek != null) return [args.fromWeek, args.toWeek];
  if (loaded.length === 0) return null;
  const recent = args.lastWeeks == null ? loaded : loaded.slice(-args.lastWeeks);
  return [recent[0]!, recent.at(-1)!];
}

/** A stored row as the contract serves it. */
function toRow(row: StatResultRow, metrics: readonly StatMetric[]): PlayerStatRow {
  return {
    playerId: row.id,
    name: row.name ?? row.id,
    position: row.position === 'DEF' ? 'DEF' : (mapPosition(row.position_group, row.position) ?? row.position ?? ''),
    team: row.team,
    week: row.week,
    weeksPlayed: Number(row.weeks_played),
    // SUM arrives as text (DECIMAL)
    values: metrics.map((metric, index) => {
      const value = (row as Record<string, unknown>)[`m${String(index)}`];
      return { metric, value: value == null ? null : Number(value) };
    }),
  };
}

/** Which requested IDs to read, and which don't exist. */
async function resolveIds(pool: Pool, family: StatFamily, playerIds: readonly string[]): Promise<{ ids: string[]; unknownIds: string[] }> {
  const split = splitPlayerIds(playerIds);
  const misplaced = family === 'DEFENSE' ? split.gsisIds : split.teamAbbrs;
  if (misplaced.length > 0) throw new BadInputError('these metrics do not fit every requested ID: team defenses and players have different metrics; ask separately');
  if (family === 'DEFENSE') {
    const ids = await findExistingTeams(pool, split.teamAbbrs);
    return { ids, unknownIds: split.teamAbbrs.filter((team) => !ids.includes(team)).map((team) => `DEF-${team}`) };
  }
  const ids = (await findPlayerIdentities(pool, split.gsisIds)).map((row) => row.gsis_id);
  return { ids, unknownIds: split.gsisIds.filter((id) => !ids.includes(id)) };
}

/** Weekly stats or totals over a range of weeks. */
export async function playerStats(pool: Pool, args: StatsArgs): Promise<PlayerStatsResult> {
  const family = familyOf(args.metrics);
  const season = requireRange('season', args.season ?? currentSeason(), 1999, 2100);
  const limit = requireRange('limit', args.limit, 1, 50);
  checkWeeks(args);
  if (args.positions != null) {
    if (args.positions.length === 0) throw new BadInputError('positions must not be empty');
    const outside = args.positions.filter((position) => !FAMILY_POSITIONS[family].includes(position));
    if (outside.length > 0) throw new BadInputError(`these metrics do not exist for ${outside.join(', ')}`);
  }
  if (args.sortBy == null && args.playerIds == null) throw new BadInputError('sortBy is needed when no playerIds are given');
  if (args.sortBy != null && !args.metrics.includes(args.sortBy)) throw new BadInputError('sortBy must be one of metrics');

  const { ids, unknownIds } = args.playerIds == null ? { ids: null, unknownIds: [] } : await resolveIds(pool, family, args.playerIds);
  const range = weekRange(args, await findLoadedWeeks(pool, family, season));
  if (!range) return { season, fromWeek: 0, toWeek: 0, lastWeekComplete: false, rows: [], truncated: false, unknownIds };
  const [fromWeek, toWeek] = range;
  const lastWeekComplete = await isWeekComplete(pool, season, toWeek);
  if (ids?.length === 0) return { season, fromWeek, toWeek, lastWeekComplete, rows: [], truncated: false, unknownIds };

  const query: StatQuery = {
    season, fromWeek, toWeek, ids,
    positions: args.positions ?? null,
    metrics: args.metrics,
    perWeek: args.groupBy === 'WEEK',
    sortBy: args.sortBy ?? null,
    descending: args.direction === 'DESC',
    limit: limit + 1,
  };
  const rows = family === 'DEFENSE' ? await findDefenseStats(pool, query) : await findPlayerStats(pool, family, query);
  return {
    season, fromWeek, toWeek, lastWeekComplete,
    rows: rows.slice(0, limit).map((row) => toRow(row, args.metrics)),
    truncated: rows.length > limit,
    unknownIds,
  };
}
