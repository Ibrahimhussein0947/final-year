import { env } from '../../config/env';
import { notifier } from '../../integrations/notify';
import { telegram } from '../../integrations/telegram';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { incidents as defaultLog, type IncidentLog } from './incidents';

/**
 * Tells a person, by e-mail or Telegram, about a fault that is still open after its remedy has had time to work.
 *
 * Only our own incident titles are sent, never error details. One message covers everything waiting, messages are at
 * least 15 minutes apart and at most 20 a day. A database outage is announced from memory, because the incident list
 * cannot be read then.
 */
const GAP_MS = 15 * 60_000;
const PER_DAY = 20;
const TRIES = 3;
const LISTED = 10;

export interface Waiting { fingerprint: string; title: string }

export interface AlerterOptions {
  configured: () => boolean;
  /** True if at least one way of sending worked. */
  send: (subject: string, text: string) => Promise<boolean>;
  /** The latest result of the database check; null when unknown. */
  databaseUp: () => boolean | null;
  /** Open incidents first seen before the given time that nobody has been told about. */
  waiting: (before: Date) => Promise<Waiting[]>;
  log?: IncidentLog;
  clock?: () => number;
  afterMs: number;
}

export function createAlerter(o: AlerterOptions) {
  const clock = o.clock ?? Date.now;
  const log = o.log ?? defaultLog;
  let sentAt: number[] = [];
  let lastTry: number | null = null;
  let downSince: number | null = null;
  let toldDown = false;

  function mayTry() {
    const now = clock();
    sentAt = sentAt.filter((t) => now - t < 86_400_000);
    return sentAt.length < PER_DAY && (lastTry === null || now - lastTry >= GAP_MS);
  }

  async function trySend(titles: string[]) {
    lastTry = clock();
    const more = titles.length - LISTED;
    const text = [
      'EthioTalent AI needs attention:',
      ...titles.slice(0, LISTED).map((t) => `- ${t}`),
      ...(more > 0 ? [`and ${more} more`] : []),
      ...(env.publicUrl ? [`${env.publicUrl}/admin/incidents`] : []),
    ].join('\n');
    const ok = await o.send('EthioTalent AI needs attention', text).catch(() => false);
    if (ok) sentAt.push(lastTry);
    else logger.error('an alert could not be sent');
    return ok;
  }

  return {
    async run() {
      if (!o.configured()) return;
      const up = o.databaseUp();
      if (up === false) {
        downSince ??= clock();
        if (!toldDown && clock() - downSince >= o.afterMs && mayTry()) toldDown = await trySend(['The database is not answering']);
        return;
      }
      if (up === true) { downSince = null; toldDown = false; }
      const waiting = await o.waiting(new Date(clock() - o.afterMs));
      if (!waiting.length || !mayTry()) return;
      const ok = await trySend(waiting.map((w) => w.title));
      for (const w of waiting) await log.action(w.fingerprint, 'alert', ok ? 'sent' : 'failed', ok ? 'An administrator was told' : 'The alert could not be sent');
    },
  };
}

export const alertChannels = () => ({
  email: !!env.ALERT_EMAIL && !!notifier.emailConfigured?.(),
  telegram: !!env.ALERT_TELEGRAM_CHAT_ID && telegram.configured(),
});

export async function sendAlert(subject: string, text: string): Promise<boolean> {
  const via = alertChannels();
  const results = await Promise.all([
    via.email ? notifier.sendNow!('EMAIL', env.ALERT_EMAIL!, subject, text) : false,
    via.telegram ? telegram.sendMessage(env.ALERT_TELEGRAM_CHAT_ID!, text).then((r) => r === 'sent') : false,
  ]);
  return results.some(Boolean);
}

export async function unannounced(before: Date): Promise<Waiting[]> {
  const rows = await prisma.incident.findMany({
    where: { status: 'OPEN', firstSeenAt: { lte: before }, actions: { none: { action: 'alert', outcome: 'sent' } } },
    select: { fingerprint: true, title: true, actions: { where: { action: 'alert' }, select: { id: true } } },
    orderBy: { firstSeenAt: 'asc' },
    take: 50,
  });
  return rows.filter((r) => r.actions.length < TRIES).map(({ fingerprint, title }) => ({ fingerprint, title }));
}
