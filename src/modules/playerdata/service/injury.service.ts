/** Injury status week by week (planning spec ff-mcp-and-agent-spec §2.4; owner, 2026-12-02). A missing report is
 * "unknown": it is never shown as healthy or as no change. Weeks are placed by game date, because stored
 * reports since 2025 carry no date. */
import type { Pool } from 'mysql2/promise';
import { findExistingTeams, findPlayerIdentities } from '../model/identity.model.js';
import {
  findGameWeeks,
  findPlayerReports,
  findPlayerTeams,
  findReportedTeams,
  findSeasonsSince,
  type GameWeekRow,
  type PlayerReportRow,
  type PlayerTeamRow,
} from '../model/injury.model.js';
import { easternToday, requireSince, splitPlayerIds } from './input.js';

/** LISTED: on his team's report. NOT_LISTED: the team has a report without him. NO_REPORT: unknown. */
export type InjuryListing = 'LISTED' | 'NOT_LISTED' | 'NO_REPORT';

/** How a week compares with the one before. */
export type Comparison = 'CHANGED' | 'SAME' | 'NOT_COMPARABLE';

/** What one week's report said. */
export interface InjurySnapshot {
  season: number;
  week: number;
  team: string;
  listing: InjuryListing;
  gameStatus: string | null;
  practiceStatus: string | null;
  primaryInjury: string | null;
}

/** One game week of a player. */
export interface InjuryWeek extends InjurySnapshot {
  gameType: string;
  gameDate: string | null;
  teamInferred: boolean;
  comparison: Comparison;
  previous: InjurySnapshot | null;
}

/** A week of a season. */
export interface SeasonWeek {
  season: number;
  week: number;
}

/** One player's history. */
export interface PlayerInjuryHistory {
  playerId: string;
  name: string;
  weeks: InjuryWeek[];
  /** The weeks considered, and the newest report loaded for his team; null when there are none. */
  coverage: { first: SeasonWeek | null; last: SeasonWeek | null; latestReport: SeasonWeek | null };
}

/** Every requested ID is in exactly one of the three lists. */
export interface InjuryHistoryResult {
  players: PlayerInjuryHistory[];
  /** Team defenses: no such data exists for them. */
  notCovered: string[];
  unknownIds: string[];
}

/** One text key per team-week. */
const teamWeekKey = (season: number, gameType: string, week: number, team: string): string => `${String(season)}|${gameType}|${String(week)}|${team}`;

/** Orders weeks across seasons. */
const weekOrder = (season: number, week: number): number => season * 100 + week;

/** Where a player's team is known from, by week. */
interface KnownTeam {
  order: number;
  team: string;
}

/** The player's team for a week: his report, his stat row, the nearest earlier of those, or his current team. */
function teamFor(order: number, known: readonly KnownTeam[], latestTeam: string | null): { team: string; inferred: boolean } | null {
  let nearest: KnownTeam | undefined;
  for (const candidate of known) {
    if (candidate.order > order) break;
    nearest = candidate;
  }
  if (nearest) return { team: nearest.team, inferred: nearest.order !== order };
  return latestTeam === null ? null : { team: latestTeam, inferred: true };
}

/** Known teams, earliest first; a report outranks a stat row of the same week. */
function knownTeams(reports: readonly PlayerReportRow[], stats: readonly PlayerTeamRow[]): KnownTeam[] {
  const byWeek = new Map<number, string>();
  for (const row of stats) byWeek.set(weekOrder(row.season, row.week), row.team);
  for (const row of reports) byWeek.set(weekOrder(row.season, row.week), row.team);
  return [...byWeek].map(([order, team]) => ({ order, team })).sort((first, second) => first.order - second.order);
}

/** A report row as a snapshot. */
function listedSnapshot(row: PlayerReportRow): InjurySnapshot {
  return {
    season: row.season, week: row.week, team: row.team, listing: 'LISTED',
    gameStatus: row.report_status,
    practiceStatus: row.practice_status,
    primaryInjury: row.report_primary_injury ?? row.practice_primary_injury,
  };
}

/** Compares a week with the player's previous game week of the same season. */
function compare(current: InjurySnapshot, previous: InjuryWeek | undefined): Comparison {
  if (current.listing === 'NO_REPORT' || !previous || previous.listing === 'NO_REPORT') return 'NOT_COMPARABLE';
  const same = current.listing === previous.listing && current.gameStatus === previous.gameStatus && current.practiceStatus === previous.practiceStatus;
  return same ? 'SAME' : 'CHANGED';
}

/** The stored facts every player's history reads. */
interface Schedule {
  /** Each week's games, in order. */
  weeks: { season: number; gameType: string; week: number; gameDateOf: Map<string, string | null> }[];
  reported: Set<string>;
}

/** Groups the games by week. */
function scheduleOf(games: readonly GameWeekRow[], reported: Set<string>): Schedule {
  const weeks = new Map<string, Schedule['weeks'][number]>();
  for (const game of games) {
    const key = `${String(game.season)}|${game.game_type}|${String(game.week)}`;
    const entry = weeks.get(key) ?? { season: game.season, gameType: game.game_type, week: game.week, gameDateOf: new Map<string, string | null>() };
    entry.gameDateOf.set(game.home_team, game.gameday);
    entry.gameDateOf.set(game.away_team, game.gameday);
    weeks.set(key, entry);
  }
  return { weeks: [...weeks.values()].sort((first, second) => weekOrder(first.season, first.week) - weekOrder(second.season, second.week)), reported };
}

/** Every game week of one player that is reported or already played, with its comparison. */
function timelineOf(schedule: Schedule, reports: readonly PlayerReportRow[], known: readonly KnownTeam[], latestTeam: string | null, today: string): InjuryWeek[] {
  const reportOf = new Map(reports.map((row) => [teamWeekKey(row.season, row.game_type, row.week, row.team), row]));
  const timeline: InjuryWeek[] = [];
  for (const { season, gameType, week, gameDateOf } of schedule.weeks) {
    const played = teamFor(weekOrder(season, week), known, latestTeam);
    // no team, or a bye week
    if (!played || !gameDateOf.has(played.team)) continue;
    const gameDate = gameDateOf.get(played.team) ?? null;
    const key = teamWeekKey(season, gameType, week, played.team);
    const hasReport = schedule.reported.has(key);
    if (!hasReport && (gameDate === null || gameDate >= today)) continue;
    const row = reportOf.get(key);
    const snapshot: InjurySnapshot = row
      ? listedSnapshot(row)
      : { season, week, team: played.team, listing: hasReport ? 'NOT_LISTED' : 'NO_REPORT', gameStatus: null, practiceStatus: null, primaryInjury: null };
    const last = timeline.at(-1);
    const previous = last?.season === season ? last : undefined;
    const comparison = compare(snapshot, previous);
    timeline.push({
      ...snapshot, gameType, gameDate, teamInferred: played.inferred, comparison,
      previous: comparison === 'NOT_COMPARABLE' || !previous ? null : toSnapshot(previous),
    });
  }
  return timeline;
}

/** A week's own facts, without its comparison. */
function toSnapshot({ season, week, team, listing, gameStatus, practiceStatus, primaryInjury }: InjuryWeek): InjurySnapshot {
  return { season, week, team, listing, gameStatus, practiceStatus, primaryInjury };
}

/** The newest week with a loaded report for a team. */
function latestReportOf(reported: ReadonlySet<string>, team: string | null): SeasonWeek | null {
  let latest: SeasonWeek | null = null;
  for (const key of reported) {
    const [season, , week, reportedTeam] = key.split('|');
    if (reportedTeam !== team) continue;
    const candidate = { season: Number(season), week: Number(week) };
    if (!latest || weekOrder(candidate.season, candidate.week) > weekOrder(latest.season, latest.week)) latest = candidate;
  }
  return latest;
}

/** Injury status changes since a date. `now` is injectable for tests. */
export async function injuryHistory(pool: Pool, playerIds: readonly string[], since: string, changesOnly: boolean, now: Date = new Date()): Promise<InjuryHistoryResult> {
  const today = easternToday(now);
  requireSince(since, today);
  const { gsisIds, teamAbbrs } = splitPlayerIds(playerIds);
  const [identities, teams] = await Promise.all([findPlayerIdentities(pool, gsisIds), findExistingTeams(pool, teamAbbrs)]);
  const found = new Set(identities.map((row) => row.gsis_id));
  const unknownIds = [...gsisIds.filter((id) => !found.has(id)), ...teamAbbrs.filter((team) => !teams.includes(team)).map((team) => `DEF-${team}`)];
  const notCovered = teams.map((team) => `DEF-${team}`);
  if (identities.length === 0) return { players: [], notCovered, unknownIds };

  const seasons = await findSeasonsSince(pool, since);
  const [games, reportedRows, reports, stats] = await Promise.all([
    findGameWeeks(pool, seasons),
    findReportedTeams(pool, seasons),
    findPlayerReports(pool, [...found]),
    findPlayerTeams(pool, [...found]),
  ]);
  const reported = new Set(reportedRows.map((row) => teamWeekKey(row.season, row.game_type, row.week, row.team)));
  const schedule = scheduleOf(games, reported);

  const players = identities.map((identity) => {
    const ownReports = reports.filter((row) => row.gsis_id === identity.gsis_id);
    const known = knownTeams(ownReports, stats.filter((row) => row.player_id === identity.gsis_id));
    const weeks = timelineOf(schedule, ownReports, known, identity.latest_team, today).filter((week) => week.gameDate !== null && week.gameDate >= since);
    const first = weeks[0];
    const last = weeks.at(-1);
    return {
      playerId: identity.gsis_id,
      name: identity.display_name ?? identity.gsis_id,
      weeks: changesOnly ? weeks.filter((week) => week.comparison !== 'SAME') : weeks,
      coverage: {
        first: first ? { season: first.season, week: first.week } : null,
        last: last ? { season: last.season, week: last.week } : null,
        latestReport: latestReportOf(reported, last?.team ?? identity.latest_team),
      },
    };
  });
  return { players, notCovered, unknownIds };
}
