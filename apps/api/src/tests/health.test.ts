import { spawn } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import { env } from '../config/env';
import { prisma } from '../lib/prisma';
import { createDatabaseCheck, mountHealth } from '../modules/health/checks';
import { createIncidentLog, type IncidentLog, type IncidentOp, type IncidentStore } from '../modules/health/incidents';
import { createJobMonitor } from '../modules/health/jobs';
import { freezeMarker, startSelfMonitoring } from '../modules/health/runtime';
import { fingerprint, mask, safeError } from '../modules/health/sanitize';
import { prismaIncidentStore } from '../modules/health/store';
import { takeFreezeNote } from '../modules/health/watchdog';

if (!/_test\b/.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('Refusing to run tests: DATABASE_URL must point at a *_test database');
}

const dir = mkdtempSync(path.join(tmpdir(), 'ethiotalent-health-'));
const phones: string[] = [];
const tag = `test:${randomUUID().slice(0, 8)}`;

afterAll(async () => {
  await prisma.incident.deleteMany({ where: { fingerprint: { startsWith: tag } } });
  await prisma.auditLog.deleteMany({ where: { actor: { phone: { in: phones } } } });
  await prisma.user.deleteMany({ where: { phone: { in: phones } } });
  await prisma.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

/** A store that can be switched off, like a database that went away. */
function memoryStore() {
  const applied: IncidentOp[] = [];
  const state = { down: false };
  const store: IncidentStore = { async apply(op) { if (state.down) throw new Error('down'); applied.push(op); } };
  return { store, applied, state };
}
const memoryLog = () => { const m = memoryStore(); return { ...m, log: createIncidentLog(m.store, path.join(dir, `${randomUUID()}.json`)) }; };
const summary = (ops: IncidentOp[]) => ops.map((o) => `${o.type} ${o.fingerprint}`);

describe('what is kept about a failure', () => {
  it('masks addresses, e-mails, phone numbers and tokens', () => {
    const out = mask('user abebe@example.com phone +251 911 223 344 token eyJhbGciOiJIUzI1NiJ9abc123.def456 at postgresql://u:pw@db:5432/x');
    expect(out).not.toMatch(/abebe|911|eyJ|pw@/);
    expect(out).toContain('[email]');
    expect(out).toContain('[number]');
  });
  it('keeps only the code of a database error, whose message quotes the data', () => {
    class PrismaClientKnownRequestError extends Error { code = 'P2002'; }
    expect(safeError(new PrismaClientKnownRequestError('Invalid `create()` { fullName: "Abebe Kebede" }')).message).toBe('database error P2002');
  });
  it('gives the same fault the same fingerprint, whatever its message or line numbers', () => {
    const make = (msg: string, line: number) => { const e = new TypeError(msg); e.stack = `TypeError: ${msg}\n    at greet (C:\\app\\src\\modules\\x.ts:${line}:5)\n    at run (node:internal/x:1:1)`; return safeError(e); };
    const a = make('first', 10); const b = make('second', 14);
    expect(a.frames).toEqual(['at greet (src/modules/x.ts:10:5)']);
    expect(fingerprint('crash', 's', a)).toBe(fingerprint('crash', 's', b));
  });
});

describe('the incident log', () => {
  it('keeps entries on disk while they cannot be written, even across a restart, then writes them in order', async () => {
    const m = memoryStore();
    const file = path.join(dir, 'queue.json');
    const log = createIncidentLog(m.store, file);
    m.state.down = true;
    await log.report({ fingerprint: 'a', kind: 'job', source: 'x', title: 't' });
    await log.resolve('a', 'back');
    expect(log.waiting()).toBe(2);
    expect(existsSync(file)).toBe(true);
    m.state.down = false;
    const restarted = createIncidentLog(m.store, file);
    expect(restarted.waiting()).toBe(2);
    await restarted.flush();
    expect(summary(m.applied)).toEqual(['report a', 'resolve a']);
    expect(existsSync(file)).toBe(false);
  });

  it('counts repeats on one open incident, records actions, and opens a new one after it was resolved', async () => {
    const log = createIncidentLog(prismaIncidentStore, path.join(dir, 'db.json'));
    const fp = `${tag}:one`;
    const report = () => log.report({ fingerprint: fp, kind: 'job', source: 'x', title: 'Broken' });
    await report(); await report();
    await log.action(fp, 'restart', 'ok');
    let rows = await prisma.incident.findMany({ where: { fingerprint: fp }, include: { actions: true } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'OPEN', count: 2 });
    await log.resolve(fp, 'fine now');
    await log.resolve(fp, 'again'); // nothing open: ignored
    await report();
    rows = await prisma.incident.findMany({ where: { fingerprint: fp }, include: { actions: true }, orderBy: { firstSeenAt: 'asc' } });
    expect(rows.map((r) => r.status)).toEqual(['RESOLVED', 'OPEN']);
    expect(rows[0].actions.map((a) => a.action).sort()).toEqual(['resolved', 'restart']);
    expect(log.waiting()).toBe(0);
  });
});

describe('health checks', () => {
  it('answers live, ready and the old /health address', async () => {
    const app = createApp();
    for (const p of ['/health', '/health/live', '/health/ready']) expect((await request(app).get(p)).status, p).toBe(200);
  });

  it('stays live but is not ready without the database, and records only the changes', async () => {
    const m = memoryLog();
    let up = true;
    const check = createDatabaseCheck({ ping: async () => { if (!up) throw new Error('connect ECONNREFUSED'); }, log: m.log });
    const app = mountHealth(express(), check);
    await request(app).get('/health/ready');
    up = false;
    expect((await request(app).get('/health/ready')).status).toBe(503);
    await request(app).get('/health/ready');
    expect((await request(app).get('/health/live')).status).toBe(200);
    up = true;
    expect((await request(app).get('/health')).status).toBe(200);
    await m.log.flush();
    expect(summary(m.applied)).toEqual(['resolve database:postgres', 'report database:postgres', 'resolve database:postgres']);
  });

  it('gives up on a database that never answers', async () => {
    const check = createDatabaseCheck({ ping: () => new Promise(() => {}), log: memoryLog().log, timeoutMs: 50 });
    expect(await check()).toBe(false);
  });
});

describe('background job heartbeats', () => {
  const watch = () => {
    const m = memoryLog();
    let now = 1_000_000;
    const monitor = createJobMonitor(m.log as IncidentLog, () => now);
    return { ...m, monitor, pass: (ms: number) => { now += ms; } };
  };

  it('raises an incident after three failures, once, and closes it on the next success', async () => {
    const w = watch();
    const job = w.monitor.register('j', 1000);
    const fail = () => w.monitor.run(job, async () => { throw new Error('no'); });
    await fail(); await fail();
    expect(w.applied).toHaveLength(0);
    await fail(); await fail();
    expect(summary(w.applied)).toEqual(['report job:j']);
    await w.monitor.run(job, async () => {});
    await w.monitor.run(job, async () => {});
    expect(summary(w.applied)).toEqual(['report job:j', 'resolve job:j']);
  });

  it('notices a run that hangs, and does not start another on top of it', async () => {
    const w = watch();
    const job = w.monitor.register('slow', 1000);
    let release = () => {};
    const hang = () => new Promise<void>((r) => { release = r; });
    const hanging = w.monitor.run(job, hang);
    const first = release;
    let second = false;
    await w.monitor.run(job, async () => { second = true; });
    expect(second).toBe(false);
    await w.monitor.checkOverdue();
    expect(w.applied).toHaveLength(0);
    w.pass(3001);
    await w.monitor.checkOverdue();
    await w.monitor.checkOverdue();
    expect(summary(w.applied)).toEqual(['report job:slow', 'action job:slow']); // reported, then restarted once
    expect(w.monitor.status()[0]).toMatchObject({ overdue: true, running: true });
    const restarted = release;
    first();
    await hanging;
    expect(summary(w.applied)).toHaveLength(2); // the abandoned run ending late changes nothing
    restarted();
    await vi.waitFor(() => expect(summary(w.applied)).toEqual(['report job:slow', 'action job:slow', 'resolve job:slow']));
  });
});

describe('a process that breaks', () => {
  function child(script: string, args: string[], env: Record<string, string> = {}) {
    return new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
      const p = spawn(process.execPath, ['--import', 'tsx', path.join(__dirname, 'fixtures', script), ...args], { cwd: path.join(__dirname, '..', '..'), env: { ...process.env, ...env }, stdio: 'ignore' });
      const limit = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('the child did not end')); }, 30_000);
      p.on('exit', (code, signal) => { clearTimeout(limit); resolve({ code, signal }); });
    });
  }

  it('is ended by the watchdog when it freezes, leaving a note', async () => {
    const marker = path.join(dir, 'freeze.json');
    const r = await child('watchdog-child.ts', ['freeze', marker]);
    expect(r.code).not.toBe(0);
    expect(takeFreezeNote(marker)).toMatchObject({ stalledMs: expect.any(Number) });
    expect(takeFreezeNote(marker)).toBeNull(); // read once
  }, 40_000);

  it('is left alone while it is healthy', async () => {
    const marker = path.join(dir, 'healthy.json');
    expect((await child('watchdog-child.ts', ['healthy', marker])).code).toBe(0);
    expect(existsSync(marker)).toBe(false);
  }, 40_000);

  it('writes down an uncaught error without personal details, and exits', async () => {
    const home = path.join(dir, 'crash');
    const r = await child('crash-child.ts', [], { HEALTH_DIR: home });
    expect(r.code).toBe(1);
    const kept = readFileSync(path.join(home, 'incident-queue.json'), 'utf8');
    expect(kept).toContain('"kind":"crash"');
    expect(kept).not.toMatch(/abebe|911223344/);
  }, 40_000);
});

describe('starting after a freeze', () => {
  it('records the freeze and that a new process started', async () => {
    await prisma.incident.deleteMany({ where: { fingerprint: 'freeze:api' } });
    mkdirSync(env.healthDir, { recursive: true });
    writeFileSync(freezeMarker(), JSON.stringify({ at: new Date().toISOString(), stalledMs: 31_000 }));
    const stop = startSelfMonitoring();
    try {
      await vi.waitFor(async () => {
        const row = await prisma.incident.findFirstOrThrow({ where: { fingerprint: 'freeze:api', status: 'OPEN' }, include: { actions: true } });
        expect(row).toMatchObject({ kind: 'freeze', detail: 'No heartbeat for 31 s' });
        expect(row.actions.map((a) => a.action)).toEqual(['restart']);
      }, { timeout: 10_000, interval: 200 });
      expect(existsSync(freezeMarker())).toBe(false);
    } finally {
      await stop();
      await prisma.incident.deleteMany({ where: { fingerprint: 'freeze:api' } });
    }
  });
});

describe('administrators', () => {
  it('can read the incidents and job status; others cannot', async () => {
    const app = createApp();
    const phone = `09${String(randomInt(0, 100_000_000)).padStart(8, '0')}`.slice(0, 10);
    phones.push(`+251${phone.slice(1)}`);
    await prisma.user.create({ data: { fullName: 'Test Admin Health', phone: `+251${phone.slice(1)}`, passwordHash: await bcrypt.hash('Passw0rdTest', 4), role: 'ADMIN' } });
    const token = (await request(app).post('/api/v1/auth/login').send({ phone, password: 'Passw0rdTest' })).body.accessToken;
    expect((await request(app).get('/api/v1/admin/incidents')).status).toBe(401);
    const r = await request(app).get('/api/v1/admin/incidents?status=OPEN').set({ Authorization: `Bearer ${token}` });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ jobs: expect.any(Array), waitingToBeWritten: 0 });
    expect(r.body.items.some((i: { fingerprint: string }) => i.fingerprint === `${tag}:one`)).toBe(true);
  });
});
