import { env } from '../../config/env';
import { incidents as defaultLog, type IncidentLog } from './incidents';
import { describe, fingerprint, safeError, type SafeError } from './sanitize';

/**
 * Groups unexpected errors by what went wrong and where in our code. A fault that repeats becomes an incident with a
 * report that holds no request data: error type, masked message, our own stack frames, the route pattern and the version.
 */
const WINDOW_MS = 3_600_000;
const REPORT_EVERY_MS = 60_000;
const MAX_GROUPS = 200;

interface Group {
  times: number[];
  opened: boolean;
  /** Occurrences not yet written to the incident. */
  pending: number;
  reportedAt: number;
  report: { kind: 'code' | 'browser'; source: string; title: string; detail: string };
}

export interface Occurrence {
  kind: 'code' | 'browser';
  error: SafeError;
  /** Route pattern or page pattern, never a real address. */
  where: string;
}

export function createErrorGroups(opts: { log?: IncidentLog; clock?: () => number; threshold?: number; version?: string } = {}) {
  const log = opts.log ?? defaultLog;
  const clock = opts.clock ?? Date.now;
  const threshold = opts.threshold ?? 3;
  const version = opts.version ?? env.APP_VERSION ?? 'unknown';
  const groups = new Map<string, Group>();

  function write(key: string, g: Group) {
    const times = g.pending;
    g.pending = 0;
    g.reportedAt = clock();
    return log.report({ fingerprint: key, ...g.report, times });
  }

  return {
    /** Never throws. */
    record({ kind, error, where }: Occurrence): Promise<void> {
      // A lost database connection is the database check's business, not a fault in the code.
      if (error.name === 'PrismaClientInitializationError') return Promise.resolve();
      // Without frames of our own, the place is what keeps unrelated faults apart.
      const key = fingerprint(kind, error.frames.length ? 'app' : where, error);
      const now = clock();
      let g = groups.get(key);
      if (!g) {
        if (groups.size >= MAX_GROUPS) groups.delete(groups.keys().next().value!);
        const title = kind === 'code' ? `A request keeps failing with ${error.name}` : `Pages keep failing in browsers with ${error.name}`;
        groups.set(key, (g = { times: [], opened: false, pending: 0, reportedAt: 0, report: { kind, source: where, title, detail: '' } }));
      }
      g.times = [...g.times.filter((t) => now - t < WINDOW_MS), now].slice(-threshold);
      g.pending++;
      g.report.detail = `${describe(error)}\nWhere: ${where}\nVersion: ${version}`.slice(0, 2100);
      if (!g.opened) {
        if (g.times.length < threshold) return Promise.resolve();
        g.opened = true;
        return write(key, g);
      }
      return now - g.reportedAt >= REPORT_EVERY_MS ? write(key, g) : Promise.resolve();
    },
    /** Writes occurrences that were held back. */
    async flush() {
      for (const [key, g] of groups) if (g.opened && g.pending && clock() - g.reportedAt >= REPORT_EVERY_MS) await write(key, g);
    },
    forget(key: string) {
      groups.delete(key);
    },
  };
}

export const errorGroups = createErrorGroups();

/** The route as declared ("/jobs/:id"), with anything that looks like an identifier removed. */
export function routePattern(method: string, baseUrl: string, routePath: unknown): string {
  const full = `${baseUrl}${typeof routePath === 'string' ? routePath : ''}`;
  return `${method} ${full.replace(/\/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '/:id').replace(/\/\d+(?=\/|$)/g, '/:n') || '/'}`;
}

export function recordRequestError(err: unknown, method: string, baseUrl: string, routePath: unknown) {
  return errorGroups.record({ kind: 'code', error: safeError(err), where: routePattern(method, baseUrl, routePath) });
}
