import { readFileSync, rmSync } from 'node:fs';
import { Worker } from 'node:worker_threads';

/**
 * A frozen process (an endless loop, a deadlock on the main thread) cannot notice itself. A second thread watches a
 * counter the main thread keeps raising; when it stops, the thread leaves a note and kills the process so that the
 * process manager starts a new one.
 *
 * It counts its own ticks rather than reading the clock, so a computer that was asleep is not mistaken for a freeze.
 *
 * In a container the server must not be process number 1, which ignores this kill: run it with an init process
 * (`init: true` in docker-compose.prod.yml, or `docker run --init`).
 */
const WORKER = `
const { writeFileSync, mkdirSync } = require('node:fs');
const { dirname } = require('node:path');
const { workerData } = require('node:worker_threads');
const { beat, tickMs, limit, marker, pid } = workerData;
const counter = new Int32Array(beat);
let seen = -1;
let missed = 0;
setInterval(() => {
  const now = Atomics.load(counter, 0);
  if (now !== seen) { seen = now; missed = 0; return; }
  if (++missed < limit) return;
  try {
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, JSON.stringify({ at: new Date().toISOString(), stalledMs: missed * tickMs }));
  } catch {}
  process.kill(pid, 'SIGKILL');
}, tickMs);
`;

export function startWatchdog(opts: { timeoutMs: number; marker: string; tickMs?: number }): () => Promise<void> {
  const tickMs = opts.tickMs ?? 1000;
  const beat = new SharedArrayBuffer(4);
  const counter = new Int32Array(beat);
  const timer = setInterval(() => Atomics.add(counter, 0, 1), Math.max(1, Math.floor(tickMs / 2)));
  timer.unref();
  const worker = new Worker(WORKER, { eval: true, workerData: { beat, tickMs, limit: Math.max(2, Math.ceil(opts.timeoutMs / tickMs)), marker: opts.marker, pid: process.pid } });
  worker.unref();
  return async () => {
    await worker.terminate();
    clearInterval(timer);
  };
}

/** Reads and removes the note left by a watchdog that had to kill the previous process. */
export function takeFreezeNote(marker: string): { at: string; stalledMs: number } | null {
  try {
    const note = JSON.parse(readFileSync(marker, 'utf8')) as { at: string; stalledMs: number };
    rmSync(marker, { force: true });
    return note;
  } catch {
    return null;
  }
}
