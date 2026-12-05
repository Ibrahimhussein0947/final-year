import { logger } from '../../lib/logger';
import { incidents as defaultLog, type IncidentLog } from './incidents';
import { describe, safeError } from './sanitize';

/**
 * Heartbeats for the background loops. A loop that keeps failing, or that has not succeeded for several of its own
 * intervals (a run that hangs), opens an incident; the next successful run closes it.
 */
const MISSED_RUNS = 3;

interface Job {
  name: string;
  everyMs: number;
  startedAt: number;
  lastSuccessAt: number | null;
  failures: number;
  running: boolean;
  /** An incident has been raised since the last success. */
  told: boolean;
  /** The next success should close whatever is open for this job. */
  toClose: boolean;
}

export function createJobMonitor(log: IncidentLog = defaultLog, clock: () => number = Date.now) {
  const jobs = new Map<string, Job>();
  const key = (name: string) => `job:${name}`;

  function report(job: Job, title: string, detail?: string) {
    job.told = true;
    job.toClose = true;
    return log.report({ fingerprint: key(job.name), kind: 'job', source: job.name, title, detail });
  }

  function register(name: string, everyMs: number) {
    // toClose: an incident left open before a restart is closed by the first good run
    const job: Job = { name, everyMs, startedAt: clock(), lastSuccessAt: null, failures: 0, running: false, told: false, toClose: true };
    jobs.set(name, job);
    return job;
  }

  async function run(job: Job, work: () => Promise<unknown>) {
    // Never overlap: a hung run then shows up as a missing heartbeat instead of piling up.
    if (job.running) return;
    job.running = true;
    try {
      await work();
      job.lastSuccessAt = clock();
      job.failures = 0;
      job.told = false;
      if (job.toClose) {
        job.toClose = false;
        await log.resolve(key(job.name), 'The job ran successfully');
      }
    } catch (err) {
      job.failures++;
      logger.warn({ err: String(err), job: job.name }, 'background job failed');
      if (job.failures >= MISSED_RUNS && !job.told) await report(job, `Background job "${job.name}" failed ${MISSED_RUNS} times in a row`, describe(safeError(err)));
    } finally {
      job.running = false;
    }
  }

  return {
    /** Runs the work now and then every interval. Returns a function that stops it. */
    start(name: string, everyMs: number, work: () => Promise<unknown>): () => void {
      const job = register(name, everyMs);
      void run(job, work);
      const timer = setInterval(() => void run(job, work), everyMs);
      timer.unref();
      return () => { clearInterval(timer); jobs.delete(name); };
    },
    register,
    run,
    /** Opens an incident for each job that has gone too long without a success. */
    async checkOverdue() {
      for (const job of jobs.values()) {
        if (job.told) continue;
        if (clock() - (job.lastSuccessAt ?? job.startedAt) <= MISSED_RUNS * job.everyMs) continue;
        await report(job, `Background job "${job.name}" has not succeeded for ${MISSED_RUNS} runs`);
      }
    },
    status() {
      return [...jobs.values()].map((j) => ({
        name: j.name,
        everySeconds: Math.round(j.everyMs / 1000),
        lastSuccessAt: j.lastSuccessAt === null ? null : new Date(j.lastSuccessAt),
        failuresInARow: j.failures,
        running: j.running,
        overdue: clock() - (j.lastSuccessAt ?? j.startedAt) > MISSED_RUNS * j.everyMs,
      }));
    },
  };
}

export const jobMonitor = createJobMonitor();
