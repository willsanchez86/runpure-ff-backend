/** Player and team-defense resolution (planning spec ff-platform-integration-spec §3.4; ADR-0035, ADR-0024).
 * A platform player ID maps through player_source to a gsis_id; a team code maps through team_source to a
 * team_abbr. Anything else — including an ID that maps both ways — stays unresolved: the original ID is
 * kept, both references stay NULL, and nothing is matched by name. */
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { logEvent } from '../../../lib/log.js';

/** The canonical reference a platform player ID resolves to; both null = unresolved (or an empty slot). */
export interface ResolvedReference {
  gsisId: string | null;
  teamAbbr: string | null;
}

/** The empty reference: an empty slot or an unresolved ID. */
export const UNRESOLVED: ResolvedReference = { gsisId: null, teamAbbr: null };

/** Mappings found for a set of IDs: platform ID → gsis_id, and platform team code → team_abbr. */
export interface IdentityMappings {
  players: ReadonlyMap<string, string>;
  teams: ReadonlyMap<string, string>;
}

/** Resolves one ID against the mappings. An ID found in both tables is a conflict and stays unresolved. */
export function resolveReference(sourcePlayerId: string | null, mappings: IdentityMappings): ResolvedReference {
  if (sourcePlayerId === null) return UNRESOLVED;
  const gsisId = mappings.players.get(sourcePlayerId) ?? null;
  const teamAbbr = mappings.teams.get(sourcePlayerId) ?? null;
  if (gsisId !== null && teamAbbr !== null) return UNRESOLVED;
  return { gsisId, teamAbbr };
}

/** IDs that map to both a player and a team (logged as an anomaly, never guessed). */
export function conflictingIds(mappings: IdentityMappings): string[] {
  return [...mappings.players.keys()].filter((sourcePlayerId) => mappings.teams.has(sourcePlayerId));
}

interface PlayerMappingRow extends RowDataPacket {
  source_player_id: string;
  gsis_id: string;
}

interface TeamMappingRow extends RowDataPacket {
  source_team_id: string;
  team_abbr: string;
}

/** Reads the mappings for the given IDs from player_source and team_source (parameter-bound). */
export async function loadMappings(
  connection: PoolConnection,
  sourceCode: string,
  sourcePlayerIds: Iterable<string | null>,
): Promise<IdentityMappings> {
  const ids = [...new Set([...sourcePlayerIds].filter((value): value is string => value !== null))];
  if (ids.length === 0) return { players: new Map(), teams: new Map() };
  const [playerRows] = await connection.query<PlayerMappingRow[]>(
    'SELECT source_player_id, gsis_id FROM player_source WHERE source_code = ? AND source_player_id IN (?)',
    [sourceCode, ids],
  );
  const [teamRows] = await connection.query<TeamMappingRow[]>(
    'SELECT source_team_id, team_abbr FROM team_source WHERE source_code = ? AND source_team_id IN (?)',
    [sourceCode, ids],
  );
  const mappings = {
    players: new Map(playerRows.map((row) => [row.source_player_id, row.gsis_id])),
    teams: new Map(teamRows.map((row) => [row.source_team_id, row.team_abbr])),
  };
  const conflicts = conflictingIds(mappings);
  if (conflicts.length > 0) logEvent('platform.anomaly', { kind: 'identity_conflict', source: sourceCode, count: conflicts.length }, 'warn');
  return mappings;
}
