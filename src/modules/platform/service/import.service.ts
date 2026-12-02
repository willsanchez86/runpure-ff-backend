/** First import on connect and reconnect, and the daily history synchronization (planning spec
 * ff-platform-integration-spec §5.4, §5.5; ADR-0032). The prioritized part blocks; past weeks load in a
 * logged background promise that access never waits for. */
import type { Pool } from 'mysql2/promise';
import { logEvent } from '../../../lib/log.js';
import type { ConnectionRecord } from '../model/connection.model.js';
import { readLeague, readLinksForUser, readSyncedLeagueIds } from '../model/read.model.js';
import type { RefreshService } from './refresh.service.js';

/** The season discovery uses: the platform's current season, else the calendar year. `call: false` reads only stored state. */
export async function currentSeason(refresh: RefreshService, options: { call?: boolean } = {}): Promise<number> {
  return (await refresh.nflState(options))?.season ?? new Date().getUTCFullYear();
}

/** The weeks a league has data for, oldest first: its start week (default 1) through `lastWeek`. */
export function leagueWeeks(startWeek: number | null, lastWeek: number): number[] {
  const first = Math.max(1, startWeek ?? 1);
  const weeks: number[] = [];
  for (let week = first; week <= lastWeek; week += 1) weeks.push(week);
  return weeks;
}

/**
 * First import for one connection (spec §5.4): NFL state → discovery → for each league settings, members,
 * rosters (teams, slots, standings), the current week's matchups, current and previous weeks'
 * transactions. Then, not awaited, earlier weeks' matchups and every week's transactions, oldest first.
 */
export async function firstImport(pool: Pool, refresh: RefreshService, connection: ConnectionRecord): Promise<void> {
  const season = await currentSeason(refresh);
  const currentWeek = await refresh.currentWeek();
  const discovered = await refresh.discover(connection, season, { force: true });
  if (!discovered) return;
  const links = await readLinksForUser(pool, connection.userId, { season });
  const leagueIds = [...new Set(links.filter((link) => link.connectionId === connection.id && link.leftAt === null).map((link) => link.leagueId))];
  for (const leagueId of leagueIds) {
    await refresh.ensureFresh(leagueId, 'settings', 0);
    await refresh.ensureFresh(leagueId, 'members', 0);
    await refresh.ensureFresh(leagueId, 'rosters', 0);
    await refresh.ensureFresh(leagueId, 'matchups', currentWeek);
    await refresh.ensureFresh(leagueId, 'transactions', currentWeek);
    if (currentWeek > 1) await refresh.ensureFresh(leagueId, 'transactions', currentWeek - 1);
  }
  const background = backgroundHistory(pool, refresh, leagueIds, currentWeek)
    .then(() => logEvent('platform.sync', { job: 'history_import', connection: connection.id, leagues: leagueIds.length, outcome: 'ok' }))
    .catch((error: unknown) => logEvent('platform.error', { job: 'history_import', connection: connection.id, message: error instanceof Error ? error.message.slice(0, 200) : 'unknown' }, 'error'))
    .finally(() => pendingImports.delete(background));
  pendingImports.add(background);
}

/** Background history imports still running (never awaited by requests). */
const pendingImports = new Set<Promise<void>>();

/** Resolves once every background history import has finished (shutdown and tests). */
export async function settleBackgroundImports(): Promise<void> {
  while (pendingImports.size > 0) await Promise.allSettled([...pendingImports]);
}

/** Earlier weeks' matchups and every week's transactions, oldest first (spec §5.4). */
async function backgroundHistory(pool: Pool, refresh: RefreshService, leagueIds: readonly number[], currentWeek: number): Promise<void> {
  for (const leagueId of leagueIds) {
    const league = await readLeague(pool, leagueId);
    if (!league) continue;
    for (const week of leagueWeeks(league.settings.startWeek, currentWeek)) {
      if (week < currentWeek) await refresh.ensureFresh(leagueId, 'matchups', week);
      await refresh.ensureFresh(leagueId, 'transactions', week);
    }
  }
}

/** Counts from one daily run. */
export interface HistorySummary {
  leagues: number;
  weeks: number;
  failed: number;
}

/**
 * Daily history synchronization (spec §5.5): for each current-season league reachable through an active
 * connection with a current link, re-read every week from its first through the current week, final or
 * not, for matchups and transactions. Writes are upserts, so an unchanged week writes nothing; a final
 * week's changes are logged as corrections and nothing is removed from it.
 */
export async function syncHistory(pool: Pool, refresh: RefreshService): Promise<HistorySummary> {
  const season = await currentSeason(refresh);
  const currentWeek = await refresh.currentWeek();
  const leagueIds = await readSyncedLeagueIds(pool, season);
  const summary: HistorySummary = { leagues: leagueIds.length, weeks: 0, failed: 0 };
  for (const leagueId of leagueIds) {
    const league = await readLeague(pool, leagueId);
    if (!league) continue;
    for (const week of leagueWeeks(league.settings.startWeek, currentWeek)) {
      // a week counts as synchronized only when both reads succeeded; a failure or a cooldown refusal is
      // counted, so job_run reports it (review, 2026-12-01)
      const matchups = await refresh.ensureFresh(leagueId, 'matchups', week, { force: true });
      const transactions = await refresh.ensureFresh(leagueId, 'transactions', week, { force: true });
      if (matchups === 'refreshed' && transactions === 'refreshed') summary.weeks += 1;
      else {
        summary.failed += 1;
        logEvent('platform.error', { job: 'history', league: leagueId, week, matchups, transactions }, 'warn');
      }
    }
  }
  return summary;
}
