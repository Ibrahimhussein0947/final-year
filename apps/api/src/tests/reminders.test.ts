import { randomInt, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { consoleNotifier, setNotifier, type Notifier } from '../integrations/notify';
import { prisma } from '../lib/prisma';
import { isDaytime, sendReminders } from '../modules/notifications/reminders';

if (!/_test\b/.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('Refusing to run tests: DATABASE_URL must point at a *_test database');
}

const app = createApp();
const phones: string[] = [];
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const DAY = 86_400_000;
/** 10:00 in Ethiopia today, so the quiet-hours rule never makes these tests depend on when they run. */
const now = new Date(new Date().setUTCHours(7, 0, 0, 0));
const later = (days: number) => new Date(now.getTime() + days * DAY);
let categoryId = '';

async function signUp(role: 'WORKER' | 'EMPLOYER') {
  const p = `09${String(randomInt(0, 100_000_000)).padStart(8, '0')}`.slice(0, 10);
  phones.push(`+251${p.slice(1)}`);
  const res = await request(app).post('/api/v1/auth/register').send({
    fullName: `Test ${role}`, phone: p, password: 'Passw0rdTest', role, region: 'Oromia', zone: 'Adama', language: 'en',
    ...(role === 'EMPLOYER' ? { organizationName: `TEST_ORG Nudge ${randomUUID().slice(0, 8)}`, organizationType: 'SME' } : {}),
  });
  expect(res.status).toBe(201);
  return { token: res.body.accessToken as string, id: res.body.user.id as string };
}
async function job(employerId: string, deadlineInDays: number) {
  const profile = await prisma.employerProfile.findUniqueOrThrow({ where: { userId: employerId } });
  return prisma.job.create({
    data: { organizationId: profile.organizationId, postedById: employerId, title: `Nudge job ${randomUUID().slice(0, 8)}`, description: 'Test', categoryId, employmentType: 'FULL_TIME', status: 'ACTIVE', deadline: later(deadlineInDays), descriptionHash: randomUUID() },
  });
}
const workerId = async (userId: string) => (await prisma.workerProfile.findUniqueOrThrow({ where: { userId } })).id;
const save = async (userId: string, jobId: string) => prisma.savedJob.create({ data: { workerId: await workerId(userId), jobId } });
const apply = async (userId: string, jobId: string, daysAgo: number) =>
  prisma.application.create({ data: { workerId: await workerId(userId), jobId, createdAt: later(-daysAgo) } });
const got = (userId: string, type: string) => prisma.notification.findMany({ where: { userId, type } });
/** Move what was sent back in time, as if days had passed. */
const age = (userId: string, days: number) => prisma.notification.updateMany({ where: { userId }, data: { createdAt: later(-days) } });

beforeAll(async () => {
  categoryId = (await prisma.category.findFirstOrThrow({ where: { slug: 'automotive' } })).id;
});
afterEach(() => setNotifier(consoleNotifier));
afterAll(async () => {
  await prisma.auditLog.deleteMany({});
  await prisma.job.deleteMany({ where: { organization: { name: { startsWith: 'TEST_ORG Nudge' } } } });
  await prisma.user.deleteMany({ where: { phone: { in: phones } } });
  await prisma.organization.deleteMany({ where: { name: { startsWith: 'TEST_ORG Nudge' } } });
  await prisma.$disconnect();
});

describe('quiet hours', () => {
  it('only counts 08:00 to 18:59 in Ethiopia as daytime', () => {
    const at = (utcHour: number) => isDaytime(new Date(Date.UTC(2026, 0, 5, utcHour)));
    expect([at(4), at(5), at(15), at(16), at(23)]).toEqual([false, true, true, false, false]);
  });
});

describe('saved job closing soon', () => {
  it('reminds once, and not for far-off deadlines or jobs already applied to', async () => {
    const e = await signUp('EMPLOYER');
    const w = await signUp('WORKER');
    const soon = await job(e.id, 2);
    const far = await job(e.id, 10);
    const applied = await job(e.id, 2);
    for (const j of [soon, far, applied]) await save(w.id, j.id);
    await apply(w.id, applied.id, 0);

    await sendReminders(new Date(now.getTime() + 15 * 3_600_000)); // night: nothing
    expect(await got(w.id, 'job.closing')).toHaveLength(0);
    await sendReminders(now);
    await sendReminders(now);
    const mine = await got(w.id, 'job.closing');
    expect(mine).toHaveLength(1);
    expect(mine[0].payload).toMatchObject({ jobId: soon.id, jobTitle: soon.title, deadline: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
  });
});

describe('applications waiting for the employer', () => {
  it('reminds after three days, then weekly, three times at most', async () => {
    const e = await signUp('EMPLOYER');
    const j = await job(e.id, 20);
    await apply((await signUp('WORKER')).id, j.id, 5);
    await apply((await signUp('WORKER')).id, j.id, 4);
    await apply((await signUp('WORKER')).id, j.id, 0); // too new to count
    await sendReminders(now);
    await sendReminders(now);
    let mine = await got(e.id, 'application.waiting');
    expect(mine).toHaveLength(1);
    expect(mine[0].payload).toMatchObject({ jobId: j.id, count: 2 });
    for (let i = 0; i < 4; i++) {
      await age(e.id, 8);
      await sendReminders(now);
    }
    mine = await got(e.id, 'application.waiting');
    expect(mine).toHaveLength(3);
  });

  it('stays quiet once the applications were looked at', async () => {
    const e = await signUp('EMPLOYER');
    const j = await job(e.id, 20);
    const a = await apply((await signUp('WORKER')).id, j.id, 6);
    await prisma.application.update({ where: { id: a.id }, data: { status: 'UNDER_REVIEW' } });
    await sendReminders(now);
    expect(await got(e.id, 'application.waiting')).toHaveLength(0);
  });
});

describe('incomplete profile', () => {
  it('waits two days, repeats every two weeks and stops after three', async () => {
    const w = await signUp('WORKER');
    await sendReminders(now);
    expect(await got(w.id, 'profile.incomplete')).toHaveLength(0); // just signed up
    await prisma.user.update({ where: { id: w.id }, data: { createdAt: later(-3) } });
    await sendReminders(now);
    await sendReminders(now);
    expect(await got(w.id, 'profile.incomplete')).toHaveLength(1);
    for (let i = 0; i < 4; i++) {
      await age(w.id, 15);
      await sendReminders(now);
    }
    expect(await got(w.id, 'profile.incomplete')).toHaveLength(3);
  });

  it('leaves full profiles alone', async () => {
    const w = await signUp('WORKER');
    await prisma.user.update({ where: { id: w.id }, data: { createdAt: later(-3) } });
    await prisma.workerProfile.update({ where: { userId: w.id }, data: { completionPct: 80 } });
    await sendReminders(now);
    expect(await got(w.id, 'profile.incomplete')).toHaveLength(0);
  });
});

describe('the reminders switch and channels', () => {
  it('sends nothing at all when switched off', async () => {
    const w = await signUp('WORKER');
    await prisma.user.update({ where: { id: w.id }, data: { createdAt: later(-3) } });
    const res = await request(app).patch('/api/v1/notifications/settings').set(auth(w.token)).send({ notifyReminders: false });
    expect(res.body.notifyReminders).toBe(false);
    await sendReminders(now);
    expect(await got(w.id, 'profile.incomplete')).toHaveLength(0);
  });

  it('e-mails a verified address', async () => {
    const sent: { to: string; subject: string }[] = [];
    const notifier: Notifier = { smsConfigured: () => false, emailConfigured: () => true, sendSms: async () => undefined, sendEmail: async (to, subject) => void sent.push({ to, subject }) };
    setNotifier(notifier);
    const w = await signUp('WORKER');
    const email = `nudge-${randomUUID().slice(0, 8)}@example.com`;
    await prisma.user.update({ where: { id: w.id }, data: { createdAt: later(-3), email, emailVerifiedAt: new Date() } });
    await sendReminders(now);
    expect(sent.filter((m) => m.to === email)).toEqual([{ to: email, subject: expect.stringContaining('profile') }]);
  });
});
