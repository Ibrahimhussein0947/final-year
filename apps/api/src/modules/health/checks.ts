import type { Express } from 'express';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { incidents as defaultLog, type IncidentLog } from './incidents';
import { describe, safeError } from './sanitize';

const TIMEOUT_MS = 2000;
const pingDatabase = () => prisma.$queryRaw`SELECT 1`;

async function within<T>(ms: number, work: PromiseLike<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Checks the database and records when it goes away and when it comes back (changes only, not every check). */
export function createDatabaseCheck(opts: { ping?: () => PromiseLike<unknown>; log?: IncidentLog; timeoutMs?: number } = {}) {
  const ping = opts.ping ?? pingDatabase;
  const log = opts.log ?? defaultLog;
  let up: boolean | null = null; // unknown until the first check, so an incident left from before a restart gets closed
  return async function check(): Promise<boolean> {
    try {
      await within(opts.timeoutMs ?? TIMEOUT_MS, ping());
      if (up !== true) {
        up = true;
        void log.resolve('database:postgres', 'The database answered again');
      }
      return true;
    } catch (err) {
      if (up !== false) {
        up = false;
        logger.error({ err: String(err) }, 'database is not answering');
        void log.report({ fingerprint: 'database:postgres', kind: 'database', source: 'postgres', title: 'The database is not answering', detail: describe(safeError(err)) });
      }
      return false;
    }
  };
}

export const checkDatabase = createDatabaseCheck();

/**
 * /health/live: the process can answer. Restarting is only useful when this fails.
 * /health/ready (and /health): it can also do its work, which needs the database.
 */
export function mountHealth(app: Express, check: () => Promise<boolean> = checkDatabase) {
  app.get('/health/live', (_req, res) => { res.json({ status: 'ok' }); });
  app.get(['/health', '/health/ready'], async (_req, res) => {
    if (await check()) res.json({ status: 'ok' });
    else res.status(503).json({ status: 'unavailable' });
  });
  return app;
}
