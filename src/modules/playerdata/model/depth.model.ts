/** Depth-chart snapshots compared in SQL (planning spec ff-mcp-and-agent-spec §2.5): only the first and last
 * snapshot of each unchanged run is returned. */
import type { Pool, RowDataPacket } from 'mysql2/promise';

/** One team's snapshots from its baseline on. */
export interface TeamSnapshotRow extends RowDataPacket {
  team: string;
  observed_at: Date;
}

/** A run of consecutive snapshots of a team on which a player held the same slots. */
export interface SlotRunRow extends RowDataPacket {
  gsis_id: string;
  team: string;
  /** His slots, each "pos_grp_id|pos_id|pos_slot|pos_rank", joined by ";". */
  slots: string;
  first_at: Date;
  last_at: Date;
}

/** A position's labels. */
export interface PositionLabelRow extends RowDataPacket {
  pos_grp_id: number;
  pos_grp: string;
}

/** The teams each player appears for on any snapshot since the date, with his last team before it. */
export async function findDepthTeams(pool: Pool, gsisIds: readonly string[], since: string): Promise<{ gsisId: string; team: string }[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT DISTINCT gsis_id, team FROM depth_chart WHERE gsis_id IN (?) AND dt >= ?
      UNION
     SELECT gsis_id, team FROM (
       SELECT gsis_id, team, ROW_NUMBER() OVER (PARTITION BY gsis_id ORDER BY dt DESC) AS recency
         FROM depth_chart WHERE gsis_id IN (?) AND dt < ?) earlier
      WHERE recency = 1`,
    [gsisIds, since, gsisIds, since],
  );
  return rows.map((row) => ({ gsisId: String(row.gsis_id), team: String(row.team) }));
}

/** Each team's baseline (latest snapshot at or before the date, else its first) and every later snapshot. */
export async function findTeamSnapshots(pool: Pool, teams: readonly string[], since: string): Promise<TeamSnapshotRow[]> {
  if (teams.length === 0) return [];
  const [rows] = await pool.query<TeamSnapshotRow[]>(
    `WITH snapshot AS (SELECT DISTINCT team, dt FROM depth_chart WHERE team IN (?)),
          baseline AS (SELECT team, COALESCE(MAX(CASE WHEN dt <= ? THEN dt END), MIN(dt)) AS start FROM snapshot GROUP BY team)
     SELECT snapshot.team, snapshot.dt AS observed_at
       FROM snapshot JOIN baseline ON baseline.team = snapshot.team AND snapshot.dt >= baseline.start
      ORDER BY snapshot.team, snapshot.dt`,
    [teams, since],
  );
  return rows;
}

/** Each player's runs of unchanged snapshots per team, in order. A snapshot without him ends a run. */
export async function findSlotRuns(pool: Pool, gsisIds: readonly string[], teams: readonly string[], from: Date): Promise<SlotRunRow[]> {
  if (teams.length === 0) return [];
  const [rows] = await pool.query<SlotRunRow[]>(
    `WITH snapshot AS (
       SELECT team, dt, ROW_NUMBER() OVER (PARTITION BY team ORDER BY dt) AS ordinal
         FROM (SELECT DISTINCT team, dt FROM depth_chart WHERE team IN (?) AND dt >= ?) distinct_snapshot),
     held AS (
       SELECT gsis_id, team, dt,
              GROUP_CONCAT(CONCAT_WS('|', pos_grp_id, COALESCE(pos_id, ''), pos_slot, pos_rank)
                           ORDER BY pos_grp_id, pos_slot, pos_rank SEPARATOR ';') AS slots
         FROM depth_chart WHERE gsis_id IN (?) AND team IN (?) AND dt >= ?
        GROUP BY gsis_id, team, dt),
     -- consecutive snapshots with the same slots share one value of run
     numbered AS (
       SELECT held.*, snapshot.ordinal - ROW_NUMBER() OVER (PARTITION BY held.gsis_id, held.team, held.slots ORDER BY held.dt) AS run
         FROM held JOIN snapshot ON snapshot.team = held.team AND snapshot.dt = held.dt)
     SELECT gsis_id, team, slots, MIN(dt) AS first_at, MAX(dt) AS last_at
       FROM numbered GROUP BY gsis_id, team, slots, run
      ORDER BY gsis_id, team, first_at`,
    [teams, from, gsisIds, teams, from],
  );
  return rows;
}

/** Rows with no player ID, per team, from its baseline on. */
export async function countUnmatchedRows(pool: Pool, teams: readonly string[], from: Date): Promise<Map<string, number>> {
  if (teams.length === 0) return new Map();
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT team, COUNT(*) AS n FROM depth_chart WHERE gsis_id IS NULL AND team IN (?) AND dt >= ? GROUP BY team',
    [teams, from],
  );
  return new Map(rows.map((row) => [String(row.team), Number(row.n)]));
}

/** Names of every formation and position. */
export async function findDepthLabels(pool: Pool): Promise<{ formations: Map<number, string>; positions: Map<number, string> }> {
  const [formations] = await pool.query<PositionLabelRow[]>('SELECT pos_grp_id, pos_grp FROM position_group');
  const [positions] = await pool.query<RowDataPacket[]>('SELECT pos_id, pos_abb FROM position');
  return {
    formations: new Map(formations.map((row) => [row.pos_grp_id, row.pos_grp])),
    positions: new Map(positions.map((row) => [Number(row.pos_id), String(row.pos_abb)])),
  };
}
