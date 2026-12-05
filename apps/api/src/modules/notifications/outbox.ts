import { recordDelivery } from '../../lib/deliveryLog';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { open, seal } from '../../lib/secretBox';
import { sha256 } from '../../lib/security';
import { createBreaker } from '../health/breaker';
import { jobMonitor } from '../health/jobs';

/**
 * Messages that could not be sent wait here and are tried again with a growing delay.
 *
 * The first attempt is made at once, as before; only a failure puts a message in the queue. The address and text are
 * encrypted, and the row is deleted as soon as the message is sent, given up or out of date. After several failures in a
 * row a channel is paused: new messages go straight to the queue and one is tried from time to time. When one gets
 * through, everything waiting for that channel becomes due.
 *
 * A message can arrive twice, if the provider accepted it but the answer was lost.
 */
export type OutboxChannel = 'SMS' | 'EMAIL' | 'TELEGRAM';

export interface Outgoing {
  channel: OutboxChannel;
  recipient: string;
  subject?: string;
  body: string;
  /** Needed for channels where a refusal changes the account (a blocked Telegram bot). */
  userId?: string;
  /**
   * For a message that is worthless later, such as a one-time code. It is tried even while the channel is paused,
   * and a newer message with the same purpose replaces it.
   */
  expiresAt?: Date;
  purpose?: string;
}

/** 'rejected': the provider refuses this message or address, so trying again is useless. A transport never throws. */
export type TransportResult = 'sent' | 'failed' | 'rejected';
export type Transport = (m: Outgoing) => Promise<TransportResult>;
export type DeliverResult = 'sent' | 'queued' | 'dropped';

const MINUTE = 60_000;
const DELAYS = [1, 5, 30, 120].map((m) => m * MINUTE);
const URGENT_DELAYS = [0.5, 1, 2, 4].map((m) => m * MINUTE);
export const DEFAULT_TTL_MS = 12 * 60 * MINUTE;
const LEASE_MS = 2 * MINUTE;
const PAUSE_AFTER = 3;
const BATCH = 20;
const MAX_WAITING = 5000;

type GiveUp = (channel: OutboxChannel, recipient: string, reason: string) => Promise<void>;

export function createOutbox(opts: { clock?: () => number; onGiveUp?: GiveUp; channels?: OutboxChannel[] } = {}) {
  const clock = opts.clock ?? Date.now;
  const transports = new Map<OutboxChannel, Transport>();
  const gates = new Map<OutboxChannel, { failures: number; breaker: ReturnType<typeof createBreaker> }>();

  function gate(channel: OutboxChannel) {
    let g = gates.get(channel);
    if (!g) gates.set(channel, (g = { failures: 0, breaker: createBreaker({ pauseMs: MINUTE, maxPauseMs: 15 * MINUTE, clock }) }));
    return g;
  }

  async function attempt(m: Outgoing): Promise<TransportResult> {
    const g = gate(m.channel);
    const wasPaused = g.breaker.state() !== 'closed';
    const result = await transports.get(m.channel)!(m).catch((): TransportResult => 'failed');
    if (result === 'failed') {
      if (++g.failures >= PAUSE_AFTER) g.breaker.failure();
    } else {
      // the provider answered, even when it refused this one message
      g.failures = 0;
      g.breaker.success();
      // It works again: what is waiting need not sit out its delay.
      if (wasPaused) await prisma.outboxMessage.updateMany({ where: { channel: m.channel, nextAttemptAt: { gt: new Date(clock()) } }, data: { nextAttemptAt: new Date(clock()) } }).catch(() => undefined);
    }
    return result;
  }

  async function enqueue(m: Outgoing, attempts: number): Promise<DeliverResult> {
    try {
      if ((await prisma.outboxMessage.count()) >= MAX_WAITING) {
        logger.error({ channel: m.channel }, 'the message queue is full; a message was dropped');
        return 'dropped';
      }
      const now = clock();
      const urgent = !!m.expiresAt;
      const delay = attempts ? (urgent ? URGENT_DELAYS : DELAYS)[attempts - 1] : 0;
      await prisma.outboxMessage.create({
        data: {
          channel: m.channel,
          payload: seal(JSON.stringify({ recipient: m.recipient, subject: m.subject, body: m.body })),
          userId: m.userId,
          replaceKey: replaceKey(m),
          urgent,
          attempts,
          nextAttemptAt: new Date(now + delay),
          expiresAt: m.expiresAt ?? new Date(now + DEFAULT_TTL_MS),
        },
      });
      return 'queued';
    } catch (err) {
      logger.error({ err: (err as Error)?.name, channel: m.channel }, 'a message could not be queued');
      return 'dropped';
    }
  }

  const replaceKey = (m: Outgoing) => (m.purpose ? sha256(`${m.channel}:${m.recipient}:${m.purpose}`) : null);

  async function drop(row: { id: string; channel: string }, recipient: string | null, reason: string) {
    const gone = await prisma.outboxMessage.deleteMany({ where: { id: row.id } });
    if (gone.count && recipient) await opts.onGiveUp?.(row.channel as OutboxChannel, recipient, reason);
  }

  function read(payload: string): { recipient: string; subject?: string; body: string } | null {
    try {
      return JSON.parse(open(payload));
    } catch {
      return null; // the encryption key changed
    }
  }

  async function runChannel(channel: OutboxChannel) {
    if (!transports.has(channel)) return 0;
    const due = await prisma.outboxMessage.findMany({ where: { channel, nextAttemptAt: { lte: new Date(clock()) } }, orderBy: [{ urgent: 'desc' }, { createdAt: 'asc' }], take: BATCH });
    let sent = 0;
    for (const row of due) {
      const content = read(row.payload);
      if (!content) { await drop(row, null, ''); continue; }
      if (row.expiresAt.getTime() <= clock()) { await drop(row, content.recipient, 'Out of date before it could be sent'); continue; }
      // While paused only one message per pause is let through, to see whether the provider works again.
      if (!row.urgent && gate(channel).breaker.state() === 'open') continue;
      // Claim first, so that two runs cannot send the same message.
      const claim = await prisma.outboxMessage.updateMany({ where: { id: row.id, nextAttemptAt: row.nextAttemptAt }, data: { nextAttemptAt: new Date(clock() + LEASE_MS) } });
      if (!claim.count) continue;
      if (!row.urgent && !gate(channel).breaker.allow()) {
        await prisma.outboxMessage.updateMany({ where: { id: row.id }, data: { nextAttemptAt: row.nextAttemptAt } });
        continue;
      }
      const result = await attempt({ channel, ...content, userId: row.userId ?? undefined, expiresAt: row.urgent ? row.expiresAt : undefined });
      if (result === 'sent') {
        sent++;
        await prisma.outboxMessage.deleteMany({ where: { id: row.id } });
        continue;
      }
      const attempts = row.attempts + 1;
      const delays = row.urgent ? URGENT_DELAYS : DELAYS;
      if (result === 'rejected') await drop(row, content.recipient, 'Refused by the provider');
      else if (attempts > delays.length) await drop(row, content.recipient, `Given up after ${attempts} attempts`);
      else await prisma.outboxMessage.updateMany({ where: { id: row.id }, data: { attempts, nextAttemptAt: new Date(clock() + delays[attempts - 1]) } });
    }
    return sent;
  }

  const all: OutboxChannel[] = opts.channels ?? ['SMS', 'EMAIL', 'TELEGRAM'];

  return {
    register(channel: OutboxChannel, transport: Transport) {
      transports.set(channel, transport);
    },
    /** Sends now if the channel is working, otherwise keeps the message for later. Never throws. */
    async deliver(m: Outgoing): Promise<DeliverResult> {
      if (!transports.has(m.channel)) return 'dropped';
      const key = replaceKey(m);
      if (key) await prisma.outboxMessage.deleteMany({ where: { replaceKey: key } }).catch(() => undefined);
      if (!m.expiresAt && gate(m.channel).breaker.state() !== 'closed') return enqueue(m, 0);
      const result = await attempt(m);
      if (result === 'sent') return 'sent';
      return result === 'rejected' ? 'dropped' : enqueue(m, 1);
    },
    /** Tries the messages that are due. Returns how many were sent. */
    async run(): Promise<number> {
      let sent = 0;
      for (const channel of all) sent += await runChannel(channel);
      return sent;
    },
    paused: (channel: OutboxChannel) => gate(channel).breaker.state() !== 'closed',
    async summary() {
      const counts = await prisma.outboxMessage.groupBy({ by: ['channel'], _count: true });
      return all.map((channel) => ({ channel, waiting: counts.find((c) => c.channel === channel)?._count ?? 0, paused: gate(channel).breaker.state() !== 'closed' }));
    },
  };
}
export type Outbox = ReturnType<typeof createOutbox>;

export const outbox: Outbox = createOutbox({
  async onGiveUp(channel, recipient, reason) {
    logger.warn({ channel, reason }, 'a queued message was not delivered');
    if (channel !== 'TELEGRAM') await recordDelivery(channel, recipient, 'FAILED', { error: reason });
  },
});

export const startOutboxLoop = (everyMs = 30_000): (() => void) => jobMonitor.start('message retries', everyMs, () => outbox.run());
