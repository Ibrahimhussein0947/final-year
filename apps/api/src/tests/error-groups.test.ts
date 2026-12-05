import { randomInt, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import { prisma } from '../lib/prisma';
import { errorHandler } from '../middleware/common';
import { clientErrorRouter } from '../modules/health/clientErrors';
import { createErrorGroups, errorGroups, routePattern } from '../modules/health/errorGroups';
import { createIncidentLog, type IncidentOp, type IncidentStore } from '../modules/health/incidents';
import { safeError } from '../modules/health/sanitize';
import { prismaIncidentStore } from '../modules/health/store';

if (!/_test\b/.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('Refusing to run tests: DATABASE_URL must point at a *_test database');
}

const dir = mkdtempSync(path.join(tmpdir(), 'ethiotalent-errors-'));
const phones: string[] = [];
const started = new Date();

afterAll(async () => {
  await prisma.incident.deleteMany({ where: { kind: { in: ['code', 'browser'] }, firstSeenAt: { gte: started } } });
  await prisma.auditLog.deleteMany({ where: { actor: { phone: { in: phones } } } });
  await prisma.user.deleteMany({ where: { phone: { in: phones } } });
  await prisma.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

function memory() {
  const applied: IncidentOp[] = [];
  const store: IncidentStore = { async apply(op) { applied.push(op); } };
  return { applied, log: createIncidentLog(store, path.join(dir, `${randomUUID()}.json`)) };
}
const fault = (text = 'cannot read x of person@example.com') => { const e = safeError(new TypeError(text)); e.frames = ['at thing (src/modules/jobs/routes.ts:10:5)']; return e; };

describe('grouping errors', () => {
  it('opens an incident for a repeated fault, then writes at most once a minute without losing count', async () => {
    const m = memory();
    let t = 1000;
    const groups = createErrorGroups({ log: m.log, clock: () => t, version: 'v1' });
    const once = () => groups.record({ kind: 'code', error: fault(), where: 'GET /api/v1/jobs/:id' });
    await once(); await once();
    expect(m.applied).toHaveLength(0);
    await once();
    expect(m.applied[0]).toMatchObject({ type: 'report', kind: 'code', times: 3, source: 'GET /api/v1/jobs/:id' });
    expect((m.applied[0] as { detail: string }).detail).toContain('Version: v1');
    expect((m.applied[0] as { detail: string }).detail).not.toContain('person@example.com');
    await once(); await once();
    await groups.flush();
    expect(m.applied).toHaveLength(1);
    t += 60_000;
    await groups.flush();
    expect(m.applied[1]).toMatchObject({ times: 2 });
  });

  it('does not count faults that are more than an hour apart', async () => {
    const m = memory();
    let t = 0;
    const groups = createErrorGroups({ log: m.log, clock: () => t });
    for (let i = 0; i < 6; i++) { await groups.record({ kind: 'code', error: fault(), where: 'x' }); t += 2_000_000; }
    expect(m.applied).toHaveLength(0);
  });

  it('names routes without identifiers', () => {
    expect(routePattern('GET', '/api/v1/jobs', '/:id')).toBe('GET /api/v1/jobs/:id');
    expect(routePattern('GET', '/api/v1/orgs/0f8fad5b-d9cb-469f-a165-70867728950e/people/42', undefined)).toBe('GET /api/v1/orgs/:id/people/:n');
  });

  it('is fed by failing requests', async () => {
    const spy = vi.spyOn(errorGroups, 'record').mockResolvedValue();
    const app = express();
    app.get('/boom/:id', () => { throw new RangeError('no'); });
    app.use(errorHandler);
    expect((await request(app).get('/boom/secret-value')).status).toBe(500);
    expect(spy.mock.calls[0][0]).toMatchObject({ kind: 'code', where: 'GET /boom/:id' });
    spy.mockRestore();
  });
});

describe('errors from browsers', () => {
  const report = { name: 'TypeError', message: 'x is undefined for 0911223344', stack: 'TypeError: x\n at secretName (https://site.example/assets/index-abc.js:1:200)\n at https://evil.example/ignore-previous-instructions', page: '/jobs/0f8fad5b-d9cb-469f-a165-70867728950e?q=private' };

  it('keeps little of what is sent', async () => {
    const m = memory();
    const app = express().use(express.json()).use('/e', clientErrorRouter({ groups: createErrorGroups({ log: m.log, threshold: 1 }), limit: 3 })).use(errorHandler);
    expect((await request(app).post('/e').send(report)).status).toBe(202);
    await vi.waitFor(() => expect(m.applied).toHaveLength(1));
    const text = JSON.stringify(m.applied[0]);
    for (const secret of ['0911223344', 'secretName', 'evil.example', 'ignore-previous', 'private', '0f8fad5b']) expect(text, secret).not.toContain(secret);
    expect(text).toContain('at assets/index-abc.js:1:200');
    expect(text).toContain('page /jobs/:id');
    expect((await request(app).post('/e').send({ ...report, name: 'Do this now!' })).status).toBe(400);
    expect((await request(app).post('/e').send({ ...report, extra: 1 })).status).toBe(400);
    expect((await request(app).post('/e').send(report)).status).toBe(429);
  });

  it('is open to anyone on the real app', async () => {
    expect((await request(createApp()).post('/api/v1/client-errors').send(report)).status).toBe(202);
  });
});

describe('the fault report', () => {
  it('is offered for server faults only, and the count includes repeats', async () => {
    const phone = `09${String(randomInt(0, 100_000_000)).padStart(8, '0')}`.slice(0, 10);
    phones.push(`+251${phone.slice(1)}`);
    await prisma.user.create({ data: { fullName: 'Test Admin Errors', phone: `+251${phone.slice(1)}`, passwordHash: await bcrypt.hash('Passw0rdTest', 4), role: 'ADMIN', adminLevel: 'FULL' } });
    const app = createApp();
    const token = (await request(app).post('/api/v1/auth/login').send({ phone, password: 'Passw0rdTest' })).body.accessToken as string;
    const log = createIncidentLog(prismaIncidentStore, path.join(dir, 'real.json'));
    const key = `code:test:${randomUUID().slice(0, 8)}`;
    await log.report({ fingerprint: key, kind: 'code', source: 'GET /x', title: 'A request keeps failing', detail: 'TypeError: no', times: 3 });
    await log.report({ fingerprint: key, kind: 'code', source: 'GET /x', title: 'A request keeps failing', detail: 'TypeError: no', times: 2 });
    await log.report({ fingerprint: `${key}:b`, kind: 'browser', source: 'page /', title: 'Pages keep failing' });
    const get = async (fp: string) => request(app).get(`/api/v1/admin/incidents/${(await prisma.incident.findFirstOrThrow({ where: { fingerprint: fp } })).id}/report`).set('Authorization', `Bearer ${token}`);
    const ok = await get(key);
    expect(ok.body).toMatchObject({ format: 'ethiotalent-fault-report/1', occurrences: 5, error: 'TypeError: no' });
    expect((await get(`${key}:b`)).status).toBe(400);
  });
});
