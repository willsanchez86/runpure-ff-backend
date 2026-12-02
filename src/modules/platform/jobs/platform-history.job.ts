/** Daily platform history job entry point (planning spec ff-platform-integration-spec §5.5; ADR-0008): called
 * by the scheduler, recorded in job_run as kind platform_sync. Skipped entirely, and logged, while live
 * Sleeper calls are off (D-018). */
import { env } from '../../../config/env.js';
import { getPool } from '../../../db/pool.js';
import { logEvent } from '../../../lib/log.js';
import { finishJobRun, startJobRun } from '../../pipeline/model/pipeline.model.js';
import { platformServices } from '../service/platform.services.js';
import { syncHistory } from '../service/import.service.js';

/** The scheduler's summary shape. */
export interface PlatformJobSummary {
  jobRunId: number | null;
  outcome: string;
  loaded: number;
  skipped: number;
  failed: number;
}

/** Runs one daily history synchronization. */
export async function runPlatformHistory(): Promise<PlatformJobSummary> {
  if (!env.sleeperLiveEnabled) {
    logEvent('platform.sync', { job: 'history', outcome: 'skipped', reason: 'SLEEPER_LIVE_ENABLED is off' });
    return { jobRunId: null, outcome: 'skipped', loaded: 0, skipped: 0, failed: 0 };
  }
  const pool = getPool();
  const jobRunId = await startJobRun(pool, 'platform_sync');
  const started = Date.now();
  try {
    const summary = await syncHistory(pool, platformServices().refresh);
    const outcome = summary.failed > 0 ? 'failed' : 'ok';
    await finishJobRun(pool, jobRunId, outcome, { loaded: summary.weeks, skipped: 0, failed: summary.failed });
    logEvent('platform.sync', { job: 'history', outcome, leagues: summary.leagues, weeks: summary.weeks, failed: summary.failed, ms: Date.now() - started });
    return { jobRunId, outcome, loaded: summary.weeks, skipped: 0, failed: summary.failed };
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 500) : 'unknown';
    await finishJobRun(pool, jobRunId, 'failed', { loaded: 0, skipped: 0, failed: 1 }, message);
    logEvent('platform.error', { job: 'history', message }, 'error');
    return { jobRunId, outcome: 'failed', loaded: 0, skipped: 0, failed: 1 };
  }
}
