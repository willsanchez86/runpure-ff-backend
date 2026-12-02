/** Player search (planning spec ff-mcp-and-agent-spec §2.2): filtered, ordered and limited in SQL. */
import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { PlayerRow } from '../../nfl/model/nfl.model.js';
import type { PlayerPosition } from '../service/input.js';

/** What to look for; at least one is set. */
export interface SearchFilter {
  /** Part of a name, already escaped for LIKE. */
  namePattern: string | null;
  /** The whole name as given, for ranking exact matches first. */
  exactName: string | null;
  team: string | null;
  position: PlayerPosition | null;
}

/** A team defense that matched. */
export interface DefenseRow extends RowDataPacket {
  team_abbr: string;
  team_name: string | null;
}

/** Players of the season's explorer list that match, best match first. */
export async function searchSeasonPlayers(pool: Pool, season: number, filter: SearchFilter, limit: number): Promise<PlayerRow[]> {
  if (filter.position === 'DEF') return [];
  const conditions = [
    `(p.position_group IN ('QB', 'RB', 'WR', 'TE') OR (p.position_group = 'SPEC' AND p.position = 'K'))`,
    `(EXISTS (SELECT 1 FROM player_week_stat s WHERE s.player_id = p.gsis_id AND s.season = ?)
      OR (p.status = 'ACT' AND (p.last_season IS NULL OR p.last_season >= ?)))`,
  ];
  const values: unknown[] = [season, season];
  if (filter.namePattern !== null) {
    conditions.push("p.display_name LIKE ? ESCAPE '!'");
    values.push(filter.namePattern);
  }
  if (filter.team !== null) {
    conditions.push('p.latest_team = ?');
    values.push(filter.team);
  }
  if (filter.position === 'K') conditions.push("p.position_group = 'SPEC' AND p.position = 'K'");
  else if (filter.position !== null) {
    conditions.push('p.position_group = ?');
    values.push(filter.position);
  }
  const [rows] = await pool.query<PlayerRow[]>(
    `SELECT p.gsis_id, p.display_name, p.position_group, p.position, p.latest_team,
            p.jersey_number, TIMESTAMPDIFF(YEAR, p.birth_date, CURDATE()) AS age,
            p.height, p.weight, p.college_name, p.rookie_season, p.years_of_experience,
            p.draft_year, p.draft_round, p.draft_pick, p.status,
            p.ngs_status_short_description, rs.description AS status_description, p.headshot
       FROM player p
       LEFT JOIN roster_status rs ON rs.status = p.status
      WHERE ${conditions.join(' AND ')}
      ORDER BY (p.display_name <=> ?) DESC, p.display_name, p.gsis_id
      LIMIT ?`,
    [...values, filter.exactName, limit],
  );
  return rows;
}

/** Team defenses that match, best match first. */
export async function searchDefenses(pool: Pool, filter: SearchFilter, limit: number): Promise<DefenseRow[]> {
  if (filter.position !== null && filter.position !== 'DEF') return [];
  const conditions = ['1 = 1'];
  const values: unknown[] = [];
  if (filter.namePattern !== null) {
    conditions.push("t.team_name LIKE ? ESCAPE '!'");
    values.push(filter.namePattern);
  }
  if (filter.team !== null) {
    conditions.push('t.team_abbr = ?');
    values.push(filter.team);
  }
  const [rows] = await pool.query<DefenseRow[]>(
    `SELECT t.team_abbr, t.team_name FROM team t
      WHERE ${conditions.join(' AND ')}
      ORDER BY (t.team_name <=> ?) DESC, t.team_name, t.team_abbr
      LIMIT ?`,
    [...values, filter.exactName, limit],
  );
  return rows;
}
