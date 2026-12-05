import path from 'node:path';
import { env } from '../../config/env';
import { logger } from '../../lib/logger';
import { checkDatabase } from './checks';
import { incidents as defaultLog, type IncidentLog } from './incidents';
import { jobMonitor } from './jobs';
import { describe, fingerprint, safeError } from './sanitize';
import { openFingerprints } from './store';
import { startWatchdog, takeFreezeNote } from './watchdog';

const FREEZE = 'freeze:api';
const STABLE_AFTER_MS = 10 * 60_000;
const SWEEP_MS = 30_000;

export const freezeMarker = () => path.join(env.healthDir, 'freeze.json');

/** Writes the crash down on disk (the database may be the cause) and ends the process so it is started again. */
export function installCrashHandlers(opts: { log?: IncidentLog; exit?: (code: number) => void } = {}) {
  const log = opts.log ?? defaultLog;
  const exit = opts.exit ?? ((code: number) => { setTimeout(() => process.exit(code), 500); });
  let crashing = false;
  const crash = (source: 'uncaughtException' | 'unhandledRejection') => (err: unknown) => {
    logger.fatal({ err }, source);
    if (crashing) return;
    crashing = true;
    const safe = safeError(err);
    log.reportSync({ fingerprint: fingerprint('crash', source, safe), kind: 'crash', source, title: `The API stopped on an unexpected error (${safe.name})`, detail: describe(safe) });
    exit(1);
  };
  process.on('uncaughtException', crash('uncaughtException'));
  process.on('unhandledRejection', crash('unhandledRejection'));
}

/**
 * Called once when the server is up: records what ended the last process, starts the watchdog, and keeps writing
 * waiting incidents and looking for silent jobs.
 */
export function startSelfMonitoring(): () => Promise<void> {
  const note = takeFreezeNote(freezeMarker());
  if (note) {
    defaultLog.reportSync({ fingerprint: FREEZE, kind: 'freeze', source: 'api', title: 'The API stopped responding and was ended by the watchdog', detail: `No heartbeat for ${Math.round(note.stalledMs / 1000)} s`, at: note.at });
  }

  async function sweep() {
    await checkDatabase();
    await jobMonitor.checkOverdue();
    await defaultLog.flush();
  }
  const guard = (what: string) => (err: unknown) => logger.warn({ err: String(err) }, `${what} failed`);

  async function startup() {
    await defaultLog.flush();
    for (const f of await openFingerprints(['crash', 'freeze'])) await defaultLog.action(f, 'restart', 'ok', 'A new API process started');
  }
  void startup().catch(guard('writing incidents from the last run'));

  // A crash or freeze counts as healed once the new process has stayed up for a while; sooner repeats add to the same entry.
  const stable = setTimeout(() => {
    void (async () => {
      for (const f of await openFingerprints(['crash', 'freeze'])) await defaultLog.resolve(f, 'The API has run for 10 minutes since the restart');
    })().catch(guard('closing restart incidents'));
  }, STABLE_AFTER_MS);
  stable.unref();

  const sweeper = setInterval(() => void sweep().catch(guard('health sweep')), SWEEP_MS);
  sweeper.unref();

  const stopWatchdog = env.watchdogMs ? startWatchdog({ timeoutMs: env.watchdogMs, marker: freezeMarker() }) : null;
  return async () => {
    clearTimeout(stable);
    clearInterval(sweeper);
    await stopWatchdog?.();
  };
}
