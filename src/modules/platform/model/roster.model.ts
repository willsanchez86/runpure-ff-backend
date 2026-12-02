/** Roster reconciliation writes (planning spec ff-platform-integration-spec §2.3, §5.2; Appendix A §A8).
 * Runs inside the rosters resource's transaction. Upserts teams, co-owners and slots; removes co-owners
 * and slots only for lists the validated response supplied ("Absent is not empty", owner 2026-12-01). */
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { logEvent } from '../../../lib/log.js';
import type { NormalizedRoster, SlotGroup } from '../sleeper/normalize.js';
import { resolveReference, type IdentityMappings } from '../service/identity.service.js';
import { insertRows, upsertRows } from './db.js';
import { removeCoOwners, removeRosterSlotsFrom } from './removal.model.js';

const SLOT_GROUPS: readonly SlotGroup[] = ['starter', 'bench', 'reserve', 'taxi'];

interface TaxiRow extends RowDataPacket {
  roster_id: number;
  source_player_id: string | null;
}

/** Stored taxi players per team, used while a response's taxi list is absent (spec §2.3). */
export async function readStoredTaxi(connection: PoolConnection, leagueId: number): Promise<Map<number, string[]>> {
  const [rows] = await connection.query<TaxiRow[]>(
    "SELECT roster_id, source_player_id FROM fantasy_roster_slot WHERE league_id = ? AND slot_group = 'taxi' ORDER BY roster_id, slot_index",
    [leagueId],
  );
  const taxi = new Map<number, string[]>();
  for (const row of rows) {
    if (row.source_player_id === null) continue;
    taxi.set(row.roster_id, [...(taxi.get(row.roster_id) ?? []), row.source_player_id]);
  }
  return taxi;
}

interface CoOwnerRow extends RowDataPacket {
  roster_id: number;
  source_user_id: string;
}

interface RosterIdRow extends RowDataPacket {
  roster_id: number;
}

/** What a roster write changed, for the sync log. */
export interface RosterWriteSummary {
  teams: number;
  absentTeams: number;
  removedSlots: number;
  removedCoOwners: number;
}

/**
 * Writes one league's validated rosters. Teams absent from the response keep their rows, are marked
 * lists_supplied = 0 and logged as an anomaly; a group or co-owner list that was not supplied is left as
 * stored. Members referenced by owners and co-owners must already exist (spec §2.3).
 */
export async function writeRosters(
  connection: PoolConnection,
  leagueId: number,
  rosters: readonly NormalizedRoster[],
  mappings: IdentityMappings,
): Promise<RosterWriteSummary> {
  const summary: RosterWriteSummary = { teams: rosters.length, absentTeams: 0, removedSlots: 0, removedCoOwners: 0 };
  if (rosters.length > 0) {
    await upsertRows(
      connection,
      'fantasy_team',
      ['league_id', 'roster_id', 'owner_source_user_id', 'wins', 'losses', 'ties', 'points_for', 'points_against', 'waiver_position', 'waiver_budget_used', 'total_moves', 'lists_supplied'],
      ['owner_source_user_id', 'wins', 'losses', 'ties', 'points_for', 'points_against', 'waiver_position', 'waiver_budget_used', 'total_moves', 'lists_supplied'],
      rosters.map(({ team }) => [
        leagueId, team.rosterId, team.ownerSourceUserId, team.wins, team.losses, team.ties, team.pointsFor, team.pointsAgainst,
        team.waiverPosition, team.waiverBudgetUsed, team.totalMoves, team.listsSupplied,
      ]),
    );
  }

  // teams the response no longer lists: kept, not supplied, logged (ADR-0038)
  const listed = rosters.map(({ team }) => team.rosterId);
  const [stored] = await connection.query<RosterIdRow[]>('SELECT roster_id FROM fantasy_team WHERE league_id = ?', [leagueId]);
  const absent = stored.map((row) => row.roster_id).filter((rosterId) => !listed.includes(rosterId));
  if (absent.length > 0) {
    summary.absentTeams = absent.length;
    await connection.query('UPDATE fantasy_team SET lists_supplied = FALSE WHERE league_id = ? AND roster_id IN (?)', [leagueId, absent]);
    logEvent('platform.anomaly', { kind: 'absent_team', league: leagueId, count: absent.length }, 'warn');
  }

  const [coOwnerRows] = await connection.query<CoOwnerRow[]>('SELECT roster_id, source_user_id FROM fantasy_team_co_owner WHERE league_id = ?', [leagueId]);
  for (const roster of rosters) {
    const { rosterId } = roster.team;
    if (roster.coOwners !== undefined) {
      const storedCoOwners = new Set(coOwnerRows.filter((row) => row.roster_id === rosterId).map((row) => row.source_user_id));
      const added = roster.coOwners.filter((userId) => !storedCoOwners.has(userId));
      if (added.length > 0) await insertRows(connection, 'fantasy_team_co_owner', ['league_id', 'roster_id', 'source_user_id'], added.map((userId) => [leagueId, rosterId, userId]));
      summary.removedCoOwners += await removeCoOwners(connection, leagueId, rosterId, roster.coOwners);
    }
    for (const group of SLOT_GROUPS) {
      const slots = roster.groups[group];
      if (slots === undefined) continue;
      if (slots.length > 0) {
        await upsertRows(
          connection,
          'fantasy_roster_slot',
          ['league_id', 'roster_id', 'slot_group', 'slot_index', 'source_player_id', 'gsis_id', 'team_abbr'],
          ['source_player_id', 'gsis_id', 'team_abbr'],
          slots.map((slot) => {
            const reference = resolveReference(slot.sourcePlayerId, mappings);
            return [leagueId, rosterId, group, slot.slotIndex, slot.sourcePlayerId, reference.gsisId, reference.teamAbbr];
          }),
        );
      }
      summary.removedSlots += await removeRosterSlotsFrom(connection, leagueId, rosterId, group, slots.length);
    }
  }
  return summary;
}

/** Roster IDs stored for a league (matchups and transactions reference only these). */
export async function storedRosterIds(connection: PoolConnection, leagueId: number): Promise<Set<number>> {
  const [rows] = await connection.query<RosterIdRow[]>('SELECT roster_id FROM fantasy_team WHERE league_id = ?', [leagueId]);
  return new Set(rows.map((row) => row.roster_id));
}
