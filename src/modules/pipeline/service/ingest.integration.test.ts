/**
 * Integration test for one pipeline run's download retries (ETL spec §4.2): requests are retried
 * only until their response headers arrive, so a download that breaks mid-stream fails the piece
 * without a second GET. Runs runPipeline, which uses DATABASE_URL, so it runs only when
 * DATABASE_URL equals TEST_DATABASE_URL (a guard against writing to real data). fetch is mocked.
 */
import test, { after, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { RowDataPacket } from 'mysql2/promise';
import { closePool, getPool } from '../../../db/pool.js';
import { TEAM_COLUMNS } from './dataset-columns.js';
import { runPipeline } from './ingest.service.js';

const testUrl = process.env.TEST_DATABASE_URL;
const onTestDb = Boolean(testUrl) && process.env.DATABASE_URL === testUrl;

/** The teams file's header and one row, sent before the connection breaks. */
const FIRST_CHUNK = `${TEAM_COLUMNS.join(',')}\nARI,Arizona Cardinals,3800,Cardinals,NFC,NFC West${','.repeat(TEAM_COLUMNS.length - 6)}\n`;

describe('download retries', { skip: onTestDb ? false : 'set DATABASE_URL=TEST_DATABASE_URL to run' }, () => {
  after(async () => {
    mock.restoreAll();
    await getPool().query("DELETE FROM ingest_ledger WHERE dataset = 'teams'");
    await closePool();
  });

  test('a download that breaks mid-stream fails the piece with one GET, not a restart (§4.2)', async () => {
    let getRequests = 0;
    mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'HEAD') return new Response(null, { status: 200, headers: { etag: '"test-etag"' } });
      getRequests++;
      let pulls = 0;
      // the first read gets the header and a row; the next read finds the connection gone
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++;
          if (pulls === 1) {
            controller.enqueue(new TextEncoder().encode(FIRST_CHUNK));
            return;
          }
          controller.error(new Error('connection reset'));
        },
      });
      return new Response(body, { status: 200 });
    });

    const summary = await runPipeline({ kind: 'ingest', datasets: ['teams'], force: true });

    assert.equal(getRequests, 1);
    assert.equal(summary.failed, 1);
    assert.equal(summary.loaded, 0);
    assert.ok(!summary.details.some((line) => line.includes('starting the piece over')), summary.details.join('\n'));
    const [ledger] = await getPool().query<RowDataPacket[]>(
      "SELECT status FROM ingest_ledger WHERE dataset = 'teams' AND season = 0",
    );
    assert.equal(ledger[0]?.status, 'failed');
    if (summary.jobRunId !== null) await getPool().query('DELETE FROM job_run WHERE id = ?', [summary.jobRunId]);
  });
});
