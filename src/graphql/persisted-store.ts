/** Loads the trusted documents the GraphQL endpoint accepts (ADR-0016 item 3, ADR-0044). */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Who a trusted document belongs to. */
export type DocumentClient = 'frontend' | 'mcp' | 'operator' | 'evaluation';

/** A trusted document and the clients that registered it. */
export interface TrustedDocument {
  document: string;
  clients: ReadonlySet<DocumentClient>;
}

/** Options for loadPersistedStore. */
export interface PersistedStoreOptions {
  dir?: string;
  /** Also load the evaluation's reference reads (planning spec ff-mcp-and-agent-spec §2.7). */
  evaluation?: boolean;
}

/**
 * Trusted documents keyed by SHA-256 (ADR-0016 item 3, ADR-0017 item 9): the frontend's and the MCP server's
 * operations from their manifests, plus this repo's operator and evaluation operations.
 */
export function loadPersistedStore({ dir = 'persisted', evaluation = false }: PersistedStoreOptions = {}): Map<string, TrustedDocument> {
  const store = new Map<string, TrustedDocument>();
  const add = (hash: string, document: string, client: DocumentClient): void => {
    store.set(hash, { document, clients: new Set([...(store.get(hash)?.clients ?? []), client]) });
  };

  for (const client of ['frontend', 'mcp'] as const) {
    const file = join(dir, `${client}.json`);
    if (!existsSync(file)) continue;
    const entries = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
    // manifest keys carry a "sha256:" prefix; clients send bare hex (APQ)
    for (const [hash, document] of Object.entries(entries)) add(hash.replace(/^sha256:/, ''), document, client);
  }

  for (const client of evaluation ? (['operator', 'evaluation'] as const) : (['operator'] as const)) {
    const folder = join(dir, client);
    if (!existsSync(folder)) continue;
    for (const file of readdirSync(folder).filter((fileName) => fileName.endsWith('.graphql'))) {
      const document = readFileSync(join(folder, file), 'utf8');
      const hash = createHash('sha256').update(document).digest('hex');
      add(hash, document, client);
      console.log(`trusted ${client} operation ${file}: ${hash}`);
    }
  }
  return store;
}
