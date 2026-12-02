/** Matchup writes for one league week (planning spec ff-platform-integration-spec §2.3, §5.5; Appendix A
 * §A9). A non-final week removes rows the validated response no longer contains; a final week keeps them
 * and logs an anomaly, and a changed value in a final week is logged as a correction. Per-player points
 * the response didn't send keep their stored values (owner, 2026-12-01). */
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { logEvent } from '../../../lib/log.js';
import type { MatchupSlotRow, NormalizedMatchup } from '../sleeper/normalize.js';
import { resolveReference, type IdentityMappings } from '../service/identity.service.js';
import { upsertRows } from './db.js';
import { removeMatchupSlotsFrom, removeMatchupTeams } from './removal.model.js';

interface StoredTeamRow extends RowDataPacket {
  roster_id: number;
  matchup_id: number | null;
  source_points: string | null;
  source_custom_points: string | null;
  is_final: number;
}

interface StoredSlotRow extends RowDataPacket {
  roster_id: number;
  slot_group: 'starter' | 'bench';
  slot_index: number;
  source_player_id: string | null;
  source_points: string | null;
}

/** A DECIMAL value as stored (string from mysql2) → number or null, for comparison only. */
function decimal(value: string | null): number | null {
  return value === null ? null : Number(value);
}

/** What a week's write did. */
export interface MatchupWriteSummary {
  teams: number;
  removedTeams: number;
  removedSlots: number;
  corrections: number;
}

/** Writes one league week's validated matchups; `isFinal` is the week's state when read (spec §5.5). */
export async function writeMatchupWeek(
  connection: PoolConnection,
  leagueId: number,
  week: number,
  matchups: readonly NormalizedMatchup[],
  mappings: IdentityMappings,
  isFinal: boolean,
): Promise<MatchupWriteSummary> {
  const summary: MatchupWriteSummary = { teams: matchups.length, removedTeams: 0, removedSlots: 0, corrections: 0 };
  const [storedTeams] = await connection.query<StoredTeamRow[]>(
    'SELECT roster_id, matchup_id, source_points, source_custom_points, is_final FROM fantasy_matchup_team WHERE league_id = ? AND week = ? FOR UPDATE',
    [leagueId, week],
  );
  const [storedSlots] = await connection.query<StoredSlotRow[]>(
    'SELECT roster_id, slot_group, slot_index, source_player_id, source_points FROM fantasy_matchup_slot WHERE league_id = ? AND week = ?',
    [leagueId, week],
  );
  // a week once final stays final: is_final never goes back to 0, so a final week is never pruned (ADR-0038)
  const wasFinal = storedTeams.some((row) => Number(row.is_final) === 1);
  /** The groups a matchup supplied; an undefined group was not sent and its stored slots stay (spec §2.3). */
  const suppliedGroups = (matchup: NormalizedMatchup): ['starter' | 'bench', readonly MatchupSlotRow[]][] => [
    ...(matchup.starters === undefined ? [] : [['starter', matchup.starters] as ['starter', readonly MatchupSlotRow[]]]),
    ...(matchup.bench === undefined ? [] : [['bench', matchup.bench] as ['bench', readonly MatchupSlotRow[]]]),
  ];

  // corrections: a stored final week whose values change (logged with counts, spec §5.5)
  if (wasFinal) {
    const teamByRoster = new Map(storedTeams.map((row) => [row.roster_id, row]));
    const slotByKey = new Map(storedSlots.map((row) => [`${String(row.roster_id)}:${row.slot_group}:${String(row.slot_index)}`, row]));
    for (const matchup of matchups) {
      const team = teamByRoster.get(matchup.rosterId);
      if (!team || team.matchup_id !== matchup.matchupId || decimal(team.source_points) !== matchup.sourcePoints || decimal(team.source_custom_points) !== matchup.sourceCustomPoints) summary.corrections += 1;
      for (const [group, slots] of suppliedGroups(matchup)) {
        for (const slot of slots) {
          const storedSlot = slotByKey.get(`${String(matchup.rosterId)}:${group}:${String(slot.slotIndex)}`);
          const pointsChanged = slot.sourcePoints !== undefined && decimal(storedSlot?.source_points ?? null) !== slot.sourcePoints;
          if (!storedSlot || storedSlot.source_player_id !== slot.sourcePlayerId || pointsChanged) summary.corrections += 1;
        }
      }
    }
  }

  if (matchups.length > 0) {
    // ON DUPLICATE KEY on the primary key (the only unique key, R32); is_final only ever rises
    const placeholders = matchups.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ');
    await connection.query(
      `INSERT INTO fantasy_matchup_team (league_id, week, roster_id, matchup_id, source_points, source_custom_points, is_final) VALUES ${placeholders} AS new
       ON DUPLICATE KEY UPDATE matchup_id = new.matchup_id, source_points = new.source_points, source_custom_points = new.source_custom_points,
         is_final = GREATEST(fantasy_matchup_team.is_final, new.is_final)`,
      matchups.flatMap((matchup) => [leagueId, week, matchup.rosterId, matchup.matchupId, matchup.sourcePoints, matchup.sourceCustomPoints, isFinal]),
    );
  }

  const columns = ['league_id', 'week', 'roster_id', 'slot_group', 'slot_index', 'source_player_id', 'gsis_id', 'team_abbr', 'source_points'];
  const withPoints: (string | number | null)[][] = [];
  const withoutPoints: (string | number | null)[][] = [];
  for (const matchup of matchups) {
    for (const [group, slots] of suppliedGroups(matchup)) {
      for (const slot of slots) {
        const reference = resolveReference(slot.sourcePlayerId, mappings);
        const row = [leagueId, week, matchup.rosterId, group, slot.slotIndex, slot.sourcePlayerId, reference.gsisId, reference.teamAbbr, slot.sourcePoints ?? null];
        // points not sent: a new row gets NULL, a stored value is kept (spec §2.3)
        (slot.sourcePoints === undefined ? withoutPoints : withPoints).push(row);
      }
    }
  }
  if (withPoints.length > 0) await upsertRows(connection, 'fantasy_matchup_slot', columns, ['source_player_id', 'gsis_id', 'team_abbr', 'source_points'], withPoints);
  if (withoutPoints.length > 0) await upsertRows(connection, 'fantasy_matchup_slot', columns, ['source_player_id', 'gsis_id', 'team_abbr'], withoutPoints);

  const listed = matchups.map((matchup) => matchup.rosterId);
  const absentTeams = storedTeams.filter((row) => !listed.includes(row.roster_id)).length;
  if (wasFinal || isFinal) {
    // historical record: nothing removed from a final week (ADR-0038)
    const shrunk = matchups.some((matchup) =>
      suppliedGroups(matchup).some(([group, slots]) => storedSlots.filter((row) => row.roster_id === matchup.rosterId && row.slot_group === group).length > slots.length),
    );
    if (absentTeams > 0 || shrunk) logEvent('platform.anomaly', { kind: 'final_week_rows_absent', league: leagueId, week, teams: absentTeams }, 'warn');
  } else {
    summary.removedTeams = await removeMatchupTeams(connection, leagueId, week, listed);
    for (const matchup of matchups) {
      // only groups the response supplied are reconciled (owner, 2026-12-01)
      for (const [group, slots] of suppliedGroups(matchup)) {
        summary.removedSlots += await removeMatchupSlotsFrom(connection, leagueId, week, matchup.rosterId, group, slots.length);
      }
    }
  }
  if (summary.corrections > 0) logEvent('platform.correction', { league: leagueId, week, rows: summary.corrections });
  return summary;
}
