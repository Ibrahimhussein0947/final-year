import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNotifier, createResendEmail } from '../integrations/notify';
import { prisma } from '../lib/prisma';
import { createAlerter, unannounced, type Waiting } from '../modules/health/alerts';
import { createIncidentLog, type IncidentOp, type IncidentStore } from '../modules/health/incidents';
import { prismaIncidentStore } from '../modules/health/store';
import { createOutbox, type Outgoing, type TransportResult } from '../modules/notifications/outbox';

if (!/_test\b/.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('Refusing to run tests: DATABASE_URL must point at a *_test database');
}

const dir = mkdtempSync(path.join(tmpdir(), 'ethiotalent-outbox-'));
const tag = `test:${randomUUID().slice(0, 8)}`;

beforeEach(async () => { await prisma.outboxMessage.deleteMany(); });
afterAll(async () => {
  await prisma.outboxMessage.deleteMany();
  await prisma.incident.deleteMany({ where: { fingerprint: { startsWith: tag } } });
  await prisma.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

const MIN = 60_000;
const sms: Outgoing = { channel: 'SMS', recipient: '+251911000111', body: 'hello there' };

function setup() {
  const time = { now: Date.now() };
  const next: { result: TransportResult } = { result: 'failed' };
  const seen: Outgoing[] = [];
  const gaveUp: string[] = [];
  const box = createOutbox({ clock: () => time.now, onGiveUp: async (_c, _r, reason) => { gaveUp.push(reason); } });
  box.register('SMS', async (m) => { seen.push(m); return next.result; });
  return { box, time, next, seen, gaveUp };
}
const rows = () => prisma.outboxMessage.findMany({ orderBy: { createdAt: 'asc' } });

describe('message queue', () => {
  it('keeps a failed message encrypted, sends it later and forgets it', async () => {
    const t = setup();
    expect(await t.box.deliver(sms)).toBe('queued');
    const [row] = await rows();
    expect(row.payload).not.toContain('251911');
    expect(row.payload).not.toContain('hello');
    t.next.result = 'sent';
    expect(await t.box.run()).toBe(0); // not due yet
    t.time.now += MIN;
    expect(await t.box.run()).toBe(1);
    expect(t.seen.at(-1)).toMatchObject({ recipient: sms.recipient, body: sms.body });
    expect(await rows()).toHaveLength(0);
  });

  it('waits longer each time and gives up after five attempts', async () => {
    const t = setup();
    await t.box.deliver(sms);
    for (const wait of [1, 5, 30, 120]) {
      t.time.now += wait * MIN - 1000;
      const before = t.seen.length;
      await t.box.run();
      expect(t.seen.length, `too early at ${wait}`).toBe(before);
      t.time.now += 1000;
      await t.box.run();
      expect(t.seen.length).toBe(before + 1);
    }
    expect(t.seen).toHaveLength(5);
    expect(await rows()).toHaveLength(0);
    expect(t.gaveUp).toEqual(['Given up after 5 attempts']);
  });

  it('does not keep a refused message, and drops one that is out of date', async () => {
    const t = setup();
    t.next.result = 'rejected';
    expect(await t.box.deliver(sms)).toBe('dropped');
    t.next.result = 'failed';
    await t.box.deliver({ ...sms, purpose: 'PHONE', expiresAt: new Date(t.time.now + 10 * MIN) });
    t.time.now += 11 * MIN;
    t.next.result = 'sent';
    expect(await t.box.run()).toBe(0);
    expect(await rows()).toHaveLength(0);
    expect(t.gaveUp).toEqual(['Out of date before it could be sent']);
  });

  it('pauses after three failures, still tries one-time codes, and lets one message through to test', async () => {
    const t = setup();
    for (let i = 0; i < 3; i++) await t.box.deliver(sms);
    expect(t.box.paused('SMS')).toBe(true);
    await t.box.deliver(sms);
    expect(t.seen).toHaveLength(3); // queued without an attempt
    await t.box.deliver({ ...sms, purpose: 'PHONE', expiresAt: new Date(t.time.now + 10 * MIN) });
    expect(t.seen).toHaveLength(4);

    t.time.now += 20 * MIN; // everything due, the pause over, the code expired
    await t.box.run();
    expect(t.seen).toHaveLength(5); // one test message, which failed: paused again
    expect(t.box.paused('SMS')).toBe(true);

    t.time.now += 40 * MIN;
    t.next.result = 'sent';
    expect(await t.box.run()).toBe(4);
    expect(t.box.paused('SMS')).toBe(false);
    expect((await t.box.summary()).find((c) => c.channel === 'SMS')).toMatchObject({ waiting: 0, paused: false });
  });

  it('sends everything waiting as soon as a paused channel works again', async () => {
    const t = setup();
    for (let i = 0; i < 3; i++) await t.box.deliver(sms); // each waits a minute, then longer
    t.time.now += MIN;
    await t.box.run();
    await t.box.deliver(sms);
    t.time.now += 5 * MIN; // only some are due
    await prisma.outboxMessage.updateMany({ where: { attempts: { gt: 0 } }, data: { nextAttemptAt: new Date(t.time.now + 60 * MIN) } });
    t.next.result = 'sent';
    await t.box.run(); // the one that is due gets through
    await t.box.run(); // and releases the others
    expect(await rows()).toHaveLength(0);
  });

  it('replaces a waiting code when a newer one is sent', async () => {
    const t = setup();
    const code = (body: string) => ({ ...sms, body, purpose: 'PHONE', expiresAt: new Date(t.time.now + 10 * MIN) });
    await t.box.deliver(code('code 1'));
    await t.box.deliver(code('code 2'));
    expect(await rows()).toHaveLength(1);
    t.next.result = 'sent';
    await t.box.deliver(code('code 3'));
    expect(await rows()).toHaveLength(0);
  });

  it('queues what the provider failed to take, but not what it refused', async () => {
    const status = { code: 503 };
    const box = createOutbox();
    const fetchImpl = (async () => new Response('{}', { status: status.code })) as unknown as typeof fetch;
    const notifier = createNotifier(undefined, createResendEmail('key', 'a@b.example', fetchImpl), box);
    await notifier.sendEmail('someone@example.test', 'Subject', 'Text');
    expect(await rows()).toHaveLength(1);
    status.code = 422;
    await notifier.sendEmail('someone@example.test', 'Subject', 'Text');
    expect(await rows()).toHaveLength(1);
    expect(await notifier.sendNow!('EMAIL', 'someone@example.test', 'S', 'T')).toBe(false);
    expect(await rows()).toHaveLength(1);
    await prisma.deliveryLog.deleteMany({ where: { recipient: 's***@example.test' } });
  });
});

describe('alerts', () => {
  function setupAlerts() {
    const time = { now: 1_000_000_000 };
    const state: { up: boolean | null; waiting: Waiting[]; ok: boolean } = { up: true, waiting: [], ok: true };
    const applied: IncidentOp[] = [];
    const store: IncidentStore = { async apply(op) { applied.push(op); } };
    const send = vi.fn(async (_subject: string, _text: string) => state.ok);
    const alerter = createAlerter({ configured: () => true, send, databaseUp: () => state.up, waiting: async () => state.waiting, log: createIncidentLog(store, path.join(dir, `${randomUUID()}.json`)), clock: () => time.now, afterMs: 5 * MIN });
    return { alerter, time, state, send, applied };
  }

  it('sends one message for everything waiting, records it, and keeps messages apart', async () => {
    const t = setupAlerts();
    await t.alerter.run();
    expect(t.send).not.toHaveBeenCalled();
    t.state.waiting = [{ fingerprint: 'a', title: 'Disk full' }, { fingerprint: 'b', title: 'Job stuck' }];
    await t.alerter.run();
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.send.mock.calls[0][1]).toMatch(/- Disk full\n- Job stuck/);
    expect(t.applied.map((o) => o.type === 'action' && `${o.fingerprint} ${o.outcome}`)).toEqual(['a sent', 'b sent']);
    t.time.now += 14 * MIN;
    await t.alerter.run();
    expect(t.send).toHaveBeenCalledTimes(1);
    t.time.now += MIN;
    t.state.ok = false;
    await t.alerter.run();
    expect(t.applied.at(-1)).toMatchObject({ action: 'alert', outcome: 'failed' });
  });

  it('announces a long database outage once, without reading the database', async () => {
    const t = setupAlerts();
    t.state.up = false;
    t.state.waiting = [{ fingerprint: 'x', title: 'must not be read' }];
    await t.alerter.run();
    t.time.now += 5 * MIN;
    await t.alerter.run();
    t.time.now += 60 * MIN;
    await t.alerter.run();
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.send.mock.calls[0][1]).toContain('The database is not answering');
  });

  it('picks open incidents that are old enough and have not been announced', async () => {
    const log = createIncidentLog(prismaIncidentStore, path.join(dir, 'real.json'));
    const mine = async (before = new Date(Date.now() + 1000)) => (await unannounced(before)).filter((w) => w.fingerprint.startsWith(tag)).map((w) => w.fingerprint.slice(tag.length + 1));
    for (const name of ['new', 'told', 'failed']) await log.report({ fingerprint: `${tag}:${name}`, kind: 'disk', source: 'x', title: name });
    await log.action(`${tag}:told`, 'alert', 'sent');
    for (let i = 0; i < 3; i++) await log.action(`${tag}:failed`, 'alert', 'failed');
    expect(await mine()).toEqual(['new']);
    expect(await mine(new Date(Date.now() - 60_000))).toEqual([]);
  });
});
