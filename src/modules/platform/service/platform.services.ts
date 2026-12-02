/** The process-wide platform services: one refresh service (with its in-flight map) over the shared pool and
 * the one Sleeper client that holds the platform's rate budget (ADR-0033). */
import { getPool } from '../../../db/pool.js';
import { sleeperClient } from '../sleeper/client.js';
import type { ConnectionDeps } from './connection.service.js';
import { RefreshService } from './refresh.service.js';

let shared: ConnectionDeps | undefined;

/** Returns the shared services, created on first use. */
export function platformServices(): ConnectionDeps {
  if (!shared) {
    const pool = getPool();
    const client = sleeperClient();
    shared = { pool, client, refresh: new RefreshService({ pool, client }) };
  }
  return shared;
}

/** Replaces the shared services (tests only). */
export function setPlatformServices(services: ConnectionDeps | undefined): void {
  shared = services;
}
