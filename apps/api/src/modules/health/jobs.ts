import { logger } from '../../lib/logger';
import { incidents as defaultLog, type IncidentLog } from './incidents';
import { describe, safeError } from './sanitize';

/**
 * Heartbeats for the background loops. A loop that keeps failing, or that has not succeeded for several of its own
 * intervals (a run that hangs), opens an incident; the next successful run closes it.
 *
 * Remedy for a silent loop: give up on the stuck run and start a fresh one, at most twice an hour. The abandoned run
 * cannot be cancelled, so this relies on the jobs claiming each piece of work before doing it.
 */
const MISSED_RUNS = 3;
const RESTARTS_PER_HOUR = 2;
const HOUR = 3_600_000;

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
  work?: () => Promise<unknown>;
  /** Raised on every restart, so that an abandoned run that ends later is ignored. */
  generation: number;
  restarts: number[];
  gaveUp: boolean;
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
    const job: Job = { name, everyMs, startedAt: clock(), lastSuccessAt: null, failures: 0, running: false, told: false, toClose: true, generation: 0, restarts: [], gaveUp: false };
    jobs.set(name, job);
    return job;
  }

  async function run(job: Job, work: () => Promise<unknown>) {
    // Never overlap: a hung run then shows up as a missing heartbeat instead of piling up.
    if (job.running) return;
    job.running = true;
    job.work = work;
    const generation = job.generation;
    try {
      await work();
      if (generation !== job.generation) return;
      job.gaveUp = false;
      job.lastSuccessAt = clock();
      job.failures = 0;
      job.told = false;
      if (job.toClose) {
        job.toClose = false;
        await log.resolve(key(job.name), 'The job ran successfully');
      }
    } catch (err) {
      if (generation !== job.generation) return;
      job.failures++;
      logger.warn({ err: String(err), job: job.name }, 'background job failed');
      if (job.failures >= MISSED_RUNS && !job.told) await report(job, `Background job "${job.name}" failed ${MISSED_RUNS} times in a row`, describe(safeError(err)));
    } finally {
      if (generation === job.generation) job.running = false;
    }
  }

  async function restart(job: Job) {
    const now = clock();
    job.restarts = job.restarts.filter((t) => now - t < HOUR);
    if (job.restarts.length >= RESTARTS_PER_HOUR) {
      if (!job.gaveUp) {
        job.gaveUp = true;
        await log.action(key(job.name), 'restart job', 'gave up', `Restarted ${RESTARTS_PER_HOUR} times within an hour without success. A person needs to look.`);
      }
      return;
    }
    job.restarts.push(now);
    job.generation++;
    job.running = false;
    await log.action(key(job.name), 'restart job', 'started', 'The silent run was abandoned and a new one started');
    void run(job, job.work!);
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
    /** Opens an incident for each job that has gone too long without a success, and restarts those that went silent. */
    async checkOverdue() {
      for (const job of jobs.values()) {
        const since = Math.max(job.lastSuccessAt ?? job.startedAt, job.restarts.at(-1) ?? 0);
        if (clock() - since <= MISSED_RUNS * job.everyMs) continue;
        if (!job.told) await report(job, `Background job "${job.name}" has not succeeded for ${MISSED_RUNS} runs`);
        // A job that fails and returns is already retried every interval; only a stuck or stopped one needs a restart.
        if (job.work && (job.running || job.failures === 0)) await restart(job);
      }
    },
    /** After an administrator closed the incident: a fault that is still there is raised again. */
    forget(name: string) {
      const job = jobs.get(name);
      if (job) { job.told = false; job.gaveUp = false; job.restarts = []; }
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
