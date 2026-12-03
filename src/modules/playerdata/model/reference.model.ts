/** Plain paged reads of stored rows, for independently computed answers (planning spec ff-mcp-and-agent-spec
 * §2.7; D17). Shares no code with the targeted reads; reachable only when EVALUATION_OPERATIONS is on. */
import type { Pool, RowDataPacket } from 'mysql2/promise';

/** A stored injury row. */
export interface StoredInjuryRow extends RowDataPacket {
  season: number;
  week: number;
  game_type: string;
  team: string;
  gsis_id: string;
  report_status: string | null;
  practice_status: string | null;
  report_primary_injury: string | null;
  practice_primary_injury: string | null;
}

/** A stored depth-chart row. */
export interface StoredDepthRow extends RowDataPacket {
  observed_at: string;
  team: string;
  gsis_id: string | null;
  pos_grp_id: number;
  pos_grp: string;
  pos_abb: string | null;
  pos_slot: number;
  pos_rank: number;
}

/** One page of a season's injury rows after the given key. */
export async function pageInjuryRows(pool: Pool, season: number, after: readonly [number, string, string, string] | null, limit: number): Promise<StoredInjuryRow[]> {
  const key = after ?? [0, '', '', ''];
  const [rows] = await pool.query<StoredInjuryRow[]>(
    `SELECT season, week, CAST(game_type AS CHAR) AS game_type, team, gsis_id, report_status, practice_status,
            report_primary_injury, practice_primary_injury
       FROM injury_report
      WHERE season = ? AND (week, CAST(game_type AS CHAR), team, gsis_id) > (?, ?, ?, ?)
      ORDER BY week, CAST(game_type AS CHAR), team, gsis_id LIMIT ?`,
    [season, ...key, limit],
  );
  return rows;
}

/** One page of a team's depth-chart rows, for the snapshots from March 1 of the season to the next March 1. */
export async function pageDepthRows(pool: Pool, season: number, team: string, after: readonly [string, number, number, number] | null, limit: number): Promise<StoredDepthRow[]> {
  const key = after ?? ['1000-01-01 00:00:00', 0, 0, 0];
  const [rows] = await pool.query<StoredDepthRow[]>(
    `SELECT DATE_FORMAT(d.dt, '%Y-%m-%d %H:%i:%s') AS observed_at, d.team, d.gsis_id, d.pos_grp_id, pg.pos_grp, po.pos_abb, d.pos_slot, d.pos_rank
       FROM depth_chart d
       JOIN position_group pg ON pg.pos_grp_id = d.pos_grp_id
       LEFT JOIN position po ON po.pos_id = d.pos_id
      WHERE d.team = ? AND d.dt >= ? AND d.dt < ? AND (d.dt, d.pos_grp_id, d.pos_slot, d.pos_rank) > (?, ?, ?, ?)
      ORDER BY d.dt, d.pos_grp_id, d.pos_slot, d.pos_rank LIMIT ?`,
    [team, `${String(season)}-03-01`, `${String(season + 1)}-03-01`, ...key, limit],
  );
  return rows;
}
