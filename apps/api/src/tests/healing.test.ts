import { randomInt, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import { createHttpAiClient } from '../integrations/aiClient';
import { prisma } from '../lib/prisma';
import { pingClamd } from '../modules/files/antivirus';
import { createBreaker } from '../modules/health/breaker';
import { createIncidentLog, type IncidentOp, type IncidentStore } from '../modules/health/incidents';
import { createJobMonitor } from '../modules/health/jobs';
import { backupProbe, createProbeRunner, deliveryProbe, diskProbe, memoryProbe, type Probe, type ProbeResult } from '../modules/health/probes';
import { prismaIncidentStore } from '../modules/health/store';

if (!/_test\b/.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('Refusing to run tests: DATABASE_URL must point at a *_test database');
}

const dir = mkdtempSync(path.join(tmpdir(), 'ethiotalent-healing-'));
const phones: string[] = [];
const tag = `test:${randomUUID().slice(0, 8)}`;
const deliveryMark = `test-${randomUUID().slice(0, 8)}`;

afterAll(async () => {
  await prisma.deliveryLog.deleteMany({ where: { recipient: deliveryMark } });
  await prisma.incident.deleteMany({ where: { fingerprint: { startsWith: tag } } });
  await prisma.auditLog.deleteMany({ where: { actor: { phone: { in: phones } } } });
  await prisma.user.deleteMany({ where: { phone: { in: phones } } });
  await prisma.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

function memoryLog() {
  const applied: IncidentOp[] = [];
  const store: IncidentStore = { async apply(op) { applied.push(op); } };
  const log = createIncidentLog(store, path.join(dir, `${randomUUID()}.json`));
  const lines = () => applied.map((o) => (o.type === 'action' ? `action ${o.action} ${o.outcome}` : o.type));
  return { log, applied, lines };
}

/** A check whose answer the test controls. */
function fake(extra: Partial<Probe> = {}) {
  const now: { result: ProbeResult | Error } = { result: { state: 'ok', detail: 'fine' } };
  const probe: Probe = { id: 'x:y', kind: 'ai', label: 'Thing', failAfter: 2, title: 'Thing is down', check: async () => { if (now.result instanceof Error) throw now.result; return now.result; }, ...extra };
  return { probe, set: (state: ProbeResult['state']) => { now.result = { state, detail: state }; }, crash: () => { now.result = new Error('boom'); } };
}

describe('circuit breaker', () => {
  it('pauses after a failure, lets one request through to test, and doubles the pause up to a limit', () => {
    let t = 0;
    const b = createBreaker({ pauseMs: 100, maxPauseMs: 300, clock: () => t });
    expect(b.allow()).toBe(true);
    b.failure();
    b.failure(); // already open: no longer pause
    expect([b.state(), b.allow()]).toEqual(['open', false]);
    t = 100;
    expect([b.state(), b.allow(), b.allow()]).toEqual(['half-open', true, false]);
    b.failure(); // second failure: 200
    t = 299; expect(b.allow()).toBe(false);
    t = 300; expect(b.allow()).toBe(true);
    b.failure(); // 400, held to 300
    t = 600; expect(b.allow()).toBe(true);
    b.success();
    expect([b.state(), b.allow(), b.allow()]).toEqual(['closed', true, true]);
  });

  it('lets a probe reach the AI service while calls are paused, and reopens it when it answers', async () => {
    let up = false;
    const fetchImpl = vi.fn(async (_u: unknown, init?: RequestInit) => {
      if (!up) return new Response('no', { status: 500 });
      const { texts } = JSON.parse(String(init?.body)) as { texts: string[] };
      return Response.json({ model: 'm', embeddings: texts.map(() => [1]) });
    });
    const ai = createHttpAiClient('http://ai.test', 'token', fetchImpl as unknown as typeof fetch);
    expect(await ai.embed(['a'])).toBeNull();
    expect(await ai.embed(['a'])).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    up = true;
    expect(await ai.probe!()).toBe(true);
    expect(await ai.embed(['a'])).not.toBeNull();
  });
});

describe('checks and remedies', () => {
  it('waits for repeated failures, applies the remedy once, and closes when the check passes', async () => {
    const m = memoryLog();
    const run = vi.fn(async () => 'ok' as const);
    const f = fake({ remedy: { action: 'fix', detail: 'd', run } });
    const r = createProbeRunner([f.probe], m.log);
    await r.runAll(); // passes: closes anything left from before a restart
    f.set('failing');
    await r.runAll();
    expect(m.lines()).toEqual(['resolve']);
    await r.runAll(); await r.runAll();
    expect(m.lines()).toEqual(['resolve', 'report', 'action fix ok']);
    expect(run).toHaveBeenCalledTimes(1);
    f.set('unknown');
    await r.runAll(); // nothing to judge by: stays open
    f.set('ok');
    await r.runAll(); await r.runAll();
    expect(m.lines()).toEqual(['resolve', 'report', 'action fix ok', 'resolve']);
  });

  it('treats a check that throws as failing, records a remedy that fails, and raises again after being forgotten', async () => {
    const m = memoryLog();
    const f = fake({ failAfter: 1, remedy: { action: 'fix', detail: 'd', run: async () => { throw new Error('cannot'); } } });
    const r = createProbeRunner([f.probe], m.log);
    f.crash();
    await r.runAll();
    expect(m.lines()).toEqual(['report', 'action fix failed']);
    r.forget('x:y');
    await r.runAll();
    expect(m.lines().filter((l) => l === 'report')).toHaveLength(2);
    expect(r.status()[0]).toMatchObject({ state: 'failing' });
  });

  it('judges message sending from the latest real messages only', async () => {
    const add = (status: 'SENT' | 'FAILED', secondsAhead: number) => prisma.deliveryLog.create({ data: { channel: 'EMAIL', recipient: deliveryMark, status, createdAt: new Date(Date.now() + secondsAhead * 1000) } });
    const probe = deliveryProbe('EMAIL', () => true);
    await add('FAILED', 100); await add('FAILED', 101); await add('FAILED', 102);
    expect((await probe.check()).state).toBe('failing');
    await add('SENT', 103);
    expect((await probe.check()).state).toBe('ok');
    await add('FAILED', 104);
    expect((await probe.check()).state).toBe('unknown');
    expect((await deliveryProbe('EMAIL', () => false).check()).state).toBe('off');
  });

  it('checks disk space', async () => {
    expect((await diskProbe(path.join(dir, 'not-yet'), 1).check()).state).toBe('ok');
    expect((await diskProbe(dir, 1_000_000_000).check()).state).toBe('failing');
  });

  it('checks the age of the newest backup that has a database copy', async () => {
    const backups = path.join(dir, 'backups');
    expect((await backupProbe(undefined, 48).check()).state).toBe('off');
    expect((await backupProbe(backups, 48).check()).state).toBe('failing');
    mkdirSync(path.join(backups, '2026-01-01'), { recursive: true });
    expect((await backupProbe(backups, 48).check()).state).toBe('failing'); // empty folder
    writeFileSync(path.join(backups, '2026-01-01', 'db.dump'), 'x');
    expect((await backupProbe(backups, 48).check()).state).toBe('ok');
    expect((await backupProbe(backups, 48, () => Date.now() + 72 * 3_600_000).check()).state).toBe('failing');
  });

  it('restarts on high memory, but not in a process that has only just started', async () => {
    let uptime = 60;
    const restart = vi.fn();
    const probe = memoryProbe(200, restart, { usageMb: () => 300, uptimeS: () => uptime });
    expect((await probe.check()).state).toBe('failing');
    expect(await probe.remedy!.run!()).toBe('skipped');
    uptime = 3600;
    expect(await probe.remedy!.run!()).toBe('ok');
    expect(restart).toHaveBeenCalledTimes(1);
    expect((await memoryProbe(0, restart).check()).state).toBe('off');
  });

  it('knows whether the virus scanner answers', async () => {
    const server = net.createServer((s) => s.on('data', () => s.end('PONG\0')));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as net.AddressInfo;
    expect(await pingClamd('127.0.0.1', port, 1000)).toBe(true);
    await new Promise((r) => server.close(r));
    expect(await pingClamd('127.0.0.1', port, 1000)).toBe(false);
  });
});

describe('restarting a silent job', () => {
  it('tries twice an hour and then asks for a person', async () => {
    const m = memoryLog();
    let t = 0;
    const monitor = createJobMonitor(m.log, () => t);
    const job = monitor.register('stuck', 1000);
    let starts = 0;
    void monitor.run(job, () => { starts++; return new Promise(() => {}); });
    for (let i = 0; i < 5; i++) { t += 3001; await monitor.checkOverdue(); }
    expect(starts).toBe(3);
    expect(m.lines()).toEqual(['report', 'action restart job started', 'action restart job started', 'action restart job gave up']);
    t += 3_600_000;
    await monitor.checkOverdue();
    expect(starts).toBe(4); // an hour later it may try again
  });

  it('leaves a job that fails and returns to its normal retries', async () => {
    const m = memoryLog();
    let t = 0;
    const monitor = createJobMonitor(m.log, () => t);
    const job = monitor.register('failing', 1000);
    const work = vi.fn(async () => { throw new Error('no'); });
    await monitor.run(job, work);
    t += 5000;
    await monitor.checkOverdue();
    expect(work).toHaveBeenCalledTimes(1);
    expect(m.lines()).toEqual(['report']);
  });
});

describe('the incidents screen', () => {
  async function admin(level: 'FULL' | 'AUDITOR' | 'MODERATOR') {
    const phone = `09${String(randomInt(0, 100_000_000)).padStart(8, '0')}`.slice(0, 10);
    phones.push(`+251${phone.slice(1)}`);
    await prisma.user.create({ data: { fullName: 'Test Admin Healing', phone: `+251${phone.slice(1)}`, passwordHash: await bcrypt.hash('Passw0rdTest', 4), role: 'ADMIN', adminLevel: level } });
    const token = (await request(createApp()).post('/api/v1/auth/login').send({ phone, password: 'Passw0rdTest' })).body.accessToken as string;
    return { Authorization: `Bearer ${token}` };
  }

  it('lets a full administrator check now and close an incident with a note; others may not act', async () => {
    const app = createApp();
    const full = await admin('FULL');
    const log = createIncidentLog(prismaIncidentStore, path.join(dir, 'screen.json'));
    await log.report({ fingerprint: `${tag}:a`, kind: 'disk', source: 'x', title: 'Full disk' });
    const { id } = await prisma.incident.findFirstOrThrow({ where: { fingerprint: `${tag}:a` } });
    const resolve = (who: Record<string, string>, body: object = { note: 'made room' }) => request(app).post(`/api/v1/admin/incidents/${id}/resolve`).set(who).send(body);

    for (const level of ['AUDITOR', 'MODERATOR'] as const) {
      const other = await admin(level);
      expect((await request(app).get('/api/v1/admin/incidents').set(other)).status, level).toBe(200);
      expect((await request(app).post('/api/v1/admin/incidents/check').set(other)).status, level).toBe(403);
      expect((await resolve(other)).status, level).toBe(403);
    }
    const checked = await request(app).post('/api/v1/admin/incidents/check').set(full);
    expect(checked.status, JSON.stringify(checked.body)).toBe(200);
    expect(checked.body.checks.find((c: { id: string }) => c.id === 'database:postgres')).toMatchObject({ state: 'ok' });

    expect((await resolve(full, {})).status).toBe(400);
    expect((await resolve(full)).status).toBe(200);
    expect((await resolve(full)).status).toBe(409);
    const row = await prisma.incident.findUniqueOrThrow({ where: { id }, include: { actions: true } });
    expect(row.status).toBe('RESOLVED');
    expect(row.actions[0].detail).toContain('made room');
    expect(await prisma.auditLog.count({ where: { action: 'admin.incident_resolved', entityId: id } })).toBe(1);
  });
});
