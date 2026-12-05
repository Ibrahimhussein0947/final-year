import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { env } from '../../config/env';
import { logger } from '../../lib/logger';
import { prismaIncidentStore } from './store';

/**
 * The record of what went wrong and what was done about it.
 *
 * Entries are queued and then written to the database. When the database is the thing that is broken, or the process is
 * about to die, the queue is kept in a small local file and written later. Recording never throws.
 */
export type IncidentKind = 'database' | 'job' | 'crash' | 'freeze' | 'ai' | 'delivery' | 'disk' | 'antivirus' | 'backup' | 'memory' | 'code' | 'browser';

export type IncidentOp = { at: string; fingerprint: string } & (
  | { type: 'report'; kind: IncidentKind; source: string; title: string; detail?: string; times?: number }
  | { type: 'action'; action: string; outcome: string; detail?: string }
  | { type: 'resolve'; note: string }
);

export interface IncidentStore {
  apply(op: IncidentOp): Promise<void>;
}

const MAX_QUEUED = 500;

export function createIncidentLog(store: IncidentStore, file: string) {
  let queue: IncidentOp[] = load();
  let flushing: Promise<void> | null = null;
  let onDisk = queue.length > 0;

  function load(): IncidentOp[] {
    try {
      const v = JSON.parse(readFileSync(file, 'utf8'));
      return Array.isArray(v) ? (v as IncidentOp[]).slice(-MAX_QUEUED) : [];
    } catch {
      return [];
    }
  }

  function persist() {
    try {
      if (!queue.length) {
        if (onDisk) rmSync(file, { force: true });
        onDisk = false;
        return;
      }
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(queue));
      onDisk = true;
    } catch (err) {
      logger.warn({ err: String(err) }, 'could not keep incidents on disk');
    }
  }

  function add(op: IncidentOp) {
    queue.push(op);
    if (queue.length > MAX_QUEUED) queue = queue.slice(-MAX_QUEUED);
  }

  async function drain() {
    while (queue.length) {
      const op = queue[0];
      try {
        await store.apply(op);
      } catch (err) {
        logger.warn({ err: (err as Error)?.name ?? 'error', waiting: queue.length }, 'incident not written yet, keeping it');
        break;
      }
      if (queue[0] === op) queue.shift();
    }
    persist();
  }

  function flush(): Promise<void> {
    flushing ??= drain().finally(() => { flushing = null; });
    return flushing;
  }

  const now = () => new Date().toISOString();
  return {
    report(i: { fingerprint: string; kind: IncidentKind; source: string; title: string; detail?: string; times?: number }) {
      add({ type: 'report', at: now(), ...i });
      return flush();
    },
    action(fingerprint: string, action: string, outcome: string, detail?: string) {
      add({ type: 'action', at: now(), fingerprint, action, outcome, detail });
      return flush();
    },
    resolve(fingerprint: string, note: string) {
      add({ type: 'resolve', at: now(), fingerprint, note });
      return flush();
    },
    /** For a process that is about to exit: writes to disk immediately and leaves the database for the next start. */
    reportSync(i: { fingerprint: string; kind: IncidentKind; source: string; title: string; detail?: string; at?: string }) {
      add({ type: 'report', ...i, at: i.at ?? now() });
      persist();
    },
    flush,
    waiting: () => queue.length,
  };
}
export type IncidentLog = ReturnType<typeof createIncidentLog>;

export const incidentFile = () => path.join(env.healthDir, 'incident-queue.json');
export const incidents: IncidentLog = createIncidentLog(prismaIncidentStore, incidentFile());
