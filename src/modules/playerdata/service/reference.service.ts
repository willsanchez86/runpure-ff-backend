/** Paging for the plain reads of stored rows (planning spec ff-mcp-and-agent-spec §2.7). */
import type { Pool } from 'mysql2/promise';
import { pageDepthRows, pageInjuryRows, type StoredDepthRow, type StoredInjuryRow } from '../model/reference.model.js';
import { BadInputError, requireRange } from './input.js';

/** One page of stored rows. */
export interface StoredPage<Row> {
  rows: Row[];
  nextCursor: string | null;
}

/** Most rows per page. */
const PAGE_CAP = 5000;

/** A cursor is the last row's key, as JSON in base64url. */
function encodeKey(key: readonly (string | number)[]): string {
  return Buffer.from(JSON.stringify(key)).toString('base64url');
}

/** Reads a cursor back; refuses anything that isn't four plain values. */
function decodeKey(after: string | null | undefined): (string | number)[] | null {
  if (!after) return null;
  try {
    const key: unknown = JSON.parse(Buffer.from(after, 'base64url').toString('utf8'));
    if (Array.isArray(key) && key.length === 4 && key.every((part) => typeof part === 'string' || typeof part === 'number')) return key;
  } catch {
    // refused below
  }
  throw new BadInputError('after is not a cursor from this query');
}

/** Cuts a page to its limit and builds the next cursor. */
function toPage<Row>(rows: Row[], limit: number, keyOf: (row: Row) => (string | number)[]): StoredPage<Row> {
  const kept = rows.slice(0, limit);
  const last = kept.at(-1);
  return { rows: kept, nextCursor: rows.length > limit && last ? encodeKey(keyOf(last)) : null };
}

/** A season's injury rows. */
export async function injuryReports(pool: Pool, season: number, after: string | null | undefined, limit: number): Promise<StoredPage<StoredInjuryRow>> {
  const size = requireRange('limit', limit, 1, PAGE_CAP);
  const rows = await pageInjuryRows(pool, season, decodeKey(after) as [number, string, string, string] | null, size + 1);
  return toPage(rows, size, (row) => [row.week, row.game_type, row.team, row.gsis_id]);
}

/** A team's depth-chart rows for a season. */
export async function depthChartRows(pool: Pool, season: number, team: string, after: string | null | undefined, limit: number): Promise<StoredPage<StoredDepthRow>> {
  const size = requireRange('limit', limit, 1, PAGE_CAP);
  const rows = await pageDepthRows(pool, season, team, decodeKey(after) as [string, number, number, number] | null, size + 1);
  return toPage(rows, size, (row) => [row.observed_at, row.pos_grp_id, row.pos_slot, row.pos_rank]);
}
