import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../../config/env';
import { aiClient } from '../../integrations/aiClient';
import { notifier } from '../../integrations/notify';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { backupStatus } from '../admin/operations';
import { pingClamd } from '../files/antivirus';
import { checkDatabase } from './checks';
import { incidents as defaultLog, type IncidentKind, type IncidentLog } from './incidents';
import { describe, safeError } from './sanitize';

/**
 * Regular checks of the things the platform depends on. A check that fails several times in a row opens an incident,
 * applies its remedy (from this fixed list, nothing is improvised) and closes the incident when the check passes again.
 */
export interface ProbeResult {
  /** 'off': not set up here. 'unknown': nothing to judge by, so nothing is opened or closed. */
  state: 'ok' | 'failing' | 'off' | 'unknown';
  detail: string;
}

export interface Probe {
  id: string;
  kind: IncidentKind;
  label: string;
  /** Failures in a row before it counts. */
  failAfter: number;
  title: string;
  /** What is done about it. `run` is optional: some remedies are already in place by the time the check fails. */
  remedy?: { action: string; detail: string; run?: () => Promise<'ok' | 'skipped'> };
  /** The check records its own incidents; only its state is shown. */
  recordsItself?: boolean;
  check(): Promise<ProbeResult>;
}

const TIMEOUT_MS = 10_000;
const ok = (detail: string): ProbeResult => ({ state: 'ok', detail });
const failing = (detail: string): ProbeResult => ({ state: 'failing', detail });
const off = (detail: string): ProbeResult => ({ state: 'off', detail });

export function createProbeRunner(probes: Probe[], log: IncidentLog = defaultLog, clock: () => number = Date.now) {
  // toClose starts true so that an incident left open before a restart is closed by the first passing check
  const state = new Map(probes.map((p) => [p.id, { fails: 0, told: false, toClose: true, last: { state: 'unknown', detail: 'Not checked yet' } as ProbeResult, checkedAt: null as number | null }]));
  let running: Promise<void> | null = null;

  async function one(p: Probe) {
    const s = state.get(p.id)!;
    let result: ProbeResult;
    let timer: NodeJS.Timeout | undefined;
    try {
      result = await Promise.race([p.check(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('the check timed out')), TIMEOUT_MS); })]);
    } catch (err) {
      result = failing(describe(safeError(err)));
    } finally {
      clearTimeout(timer);
    }
    s.last = result;
    s.checkedAt = clock();
    if (p.recordsItself || result.state === 'unknown') return;
    if (result.state !== 'failing') {
      s.fails = 0;
      s.told = false;
      if (s.toClose) {
        s.toClose = false;
        await log.resolve(p.id, result.state === 'off' ? 'This is no longer set up' : `The check passed: ${result.detail}`);
      }
      return;
    }
    if (++s.fails < p.failAfter || s.told) return;
    s.told = true;
    s.toClose = true;
    await log.report({ fingerprint: p.id, kind: p.kind, source: p.label, title: p.title, detail: result.detail });
    if (!p.remedy) return;
    let outcome = 'ok';
    try {
      outcome = (await p.remedy.run?.()) ?? 'ok';
    } catch (err) {
      outcome = 'failed';
      logger.error({ err, probe: p.id }, 'remedy failed');
    }
    await log.action(p.id, p.remedy.action, outcome, p.remedy.detail);
  }

  return {
    /** Runs every check once. A call while one is running waits for that one. */
    runAll(): Promise<void> {
      running ??= Promise.all(probes.map((p) => one(p).catch((err) => logger.warn({ err: String(err), probe: p.id }, 'check could not be recorded'))))
        .then(() => undefined)
        .finally(() => { running = null; });
      return running;
    },
    forget(id: string) {
      const s = state.get(id);
      if (s) { s.fails = 0; s.told = false; }
    },
    status() {
      return probes.map((p) => {
        const s = state.get(p.id)!;
        return { id: p.id, label: p.label, state: s.last.state, detail: s.last.detail.split('\n')[0], checkedAt: s.checkedAt === null ? null : new Date(s.checkedAt) };
      });
    },
  };
}

// ───────── the checks ─────────

const RECENT = 3;

/** Judged from what was really sent: no test messages, which would cost money and reach real people. */
export function deliveryProbe(channel: 'EMAIL' | 'SMS', configured: () => boolean): Probe {
  const name = channel === 'EMAIL' ? 'Email' : 'SMS';
  return {
    id: `delivery:${channel.toLowerCase()}`,
    kind: 'delivery',
    label: `${name} sending`,
    failAfter: 1,
    title: `${name} messages are not getting through`,
    remedy: { action: 'pause sending', detail: 'Messages wait in the queue and are tried again; after several failures in a row one is tried from time to time' },
    async check() {
      if (!configured()) return off('No provider is set up');
      const rows = await prisma.deliveryLog.findMany({ where: { channel, status: { in: ['SENT', 'FAILED'] }, createdAt: { gte: new Date(Date.now() - 86_400_000) } }, orderBy: { createdAt: 'desc' }, take: RECENT, select: { status: true } });
      if (rows[0]?.status === 'SENT') return ok('The latest message was sent');
      if (rows.length === RECENT && rows.every((r) => r.status === 'FAILED')) return failing(`The last ${RECENT} messages failed`);
      return { state: 'unknown', detail: 'Too few recent messages to judge' };
    },
  };
}

export function diskProbe(dir: string, minFreeMb: number): Probe {
  return {
    id: 'disk:uploads',
    kind: 'disk',
    label: 'Disk space for uploads',
    failAfter: 2,
    title: 'The disk that holds uploads is nearly full',
    async check() {
      // Before the first upload the folder may not exist yet; its parent is on the same disk.
      const s = await statfs(dir).catch(() => statfs(path.dirname(dir)));
      const freeMb = Math.round((s.bavail * s.bsize) / 1_048_576);
      return freeMb < minFreeMb ? failing(`${freeMb} MB free, ${minFreeMb} MB wanted`) : ok(`${freeMb} MB free`);
    },
  };
}

export function backupProbe(dir: string | undefined, maxAgeHours: number, clock: () => number = Date.now): Probe {
  return {
    id: 'backup:age',
    kind: 'backup',
    label: 'Backups',
    failAfter: 1,
    title: 'There is no recent backup',
    async check() {
      if (!dir) return off('BACKUP_DIR is not set');
      const status = backupStatus(dir);
      if (!status.configured) return failing('The backup folder does not exist');
      const newest = status.backups.filter((b) => b.hasDatabaseDump).map((b) => Date.parse(b.createdAt)).sort((a, b) => b - a)[0];
      if (!newest) return failing('No backup with a database copy was found');
      const hours = Math.floor((clock() - newest) / 3_600_000);
      return hours > maxAgeHours ? failing(`The newest backup is ${hours} hours old`) : ok(`The newest backup is ${hours} hours old`);
    },
  };
}

export function memoryProbe(limitMb: number, restart: () => void, opts: { usageMb?: () => number; uptimeS?: () => number } = {}): Probe {
  const usage = opts.usageMb ?? (() => Math.round(process.memoryUsage().rss / 1_048_576));
  const uptime = opts.uptimeS ?? (() => process.uptime());
  return {
    id: 'memory:api',
    kind: 'memory',
    label: 'API memory',
    failAfter: 4,
    title: 'The API is using too much memory',
    remedy: {
      action: 'restart api',
      detail: 'The API finishes its open requests and exits, so that it is started again',
      // A limit set too low must not turn into an endless restart loop.
      async run() {
        if (uptime() < 600) return 'skipped';
        restart();
        return 'ok';
      },
    },
    async check() {
      if (!limitMb) return off('MEMORY_LIMIT_MB is not set');
      const mb = usage();
      return mb > limitMb ? failing(`${mb} MB in use, limit ${limitMb} MB`) : ok(`${mb} MB in use`);
    },
  };
}

export function standardProbes(restartApi: () => void): Probe[] {
  return [
    { id: 'database:postgres', kind: 'database', label: 'Database', failAfter: 1, title: 'The database is not answering', recordsItself: true, check: async () => ((await checkDatabase()) ? ok('Answering') : failing('Not answering')) },
    {
      id: 'ai:service',
      kind: 'ai',
      label: 'AI matching service',
      failAfter: 2,
      title: 'The AI matching service is not answering',
      remedy: { action: 'use rules', detail: 'Calls to the service are paused and matching uses the rules until it answers again' },
      async check() {
        const ai = aiClient();
        if (!ai.enabled() || !ai.probe) return off('No AI service is set up');
        return (await ai.probe()) ? ok('Answering') : failing('Not answering');
      },
    },
    deliveryProbe('EMAIL', () => notifier.emailConfigured?.() ?? false),
    deliveryProbe('SMS', () => notifier.smsConfigured()),
    diskProbe(env.UPLOAD_DIR, env.DISK_MIN_FREE_MB),
    {
      id: 'antivirus:clamd',
      kind: 'antivirus',
      label: 'Virus scanner',
      failAfter: 2,
      title: 'The virus scanner is not answering',
      async check() {
        if (!env.CLAMAV_HOST) return off('No virus scanner is set up');
        const up = await pingClamd(env.CLAMAV_HOST, env.CLAMAV_PORT);
        return up ? ok('Answering') : failing(env.CLAMAV_REQUIRED ? 'Not answering; uploads are being refused' : 'Not answering; uploads are accepted unscanned');
      },
    },
    backupProbe(env.BACKUP_DIR, env.BACKUP_MAX_AGE_HOURS),
    memoryProbe(env.MEMORY_LIMIT_MB, restartApi),
  ];
}

let current = createProbeRunner(standardProbes(() => logger.warn('restart wanted, but the server is not running here')));
export const probeRunner = () => current;
/** The server passes in how to restart itself. */
export function useRestart(restart: () => void) {
  current = createProbeRunner(standardProbes(restart));
}
