import { randomInt, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { env } from '../config/env';
import { noTelegram, setTelegram, type SendOutcome } from '../integrations/telegram';
import { prisma } from '../lib/prisma';
import { channelText, cleanForChannel, postNewJobs } from '../modules/notifications/channel';

if (!/_test\b/.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('Refusing to run tests: DATABASE_URL must point at a *_test database');
}

const app = createApp();
const phones: string[] = [];
let categoryId = '';
let employer = { id: '', organizationId: '' };

async function job(over: Record<string, unknown> = {}) {
  return prisma.job.create({
    data: { organizationId: employer.organizationId, postedById: employer.id, title: 'Channel mechanic', description: 'Test', categoryId, employmentType: 'FULL_TIME', status: 'ACTIVE', publishedAt: new Date(), deadline: new Date(Date.now() + 10 * 86_400_000), descriptionHash: randomUUID(), ...over },
  });
}
function channel(outcome: () => SendOutcome = () => 'sent') {
  const sent: { chatId: string; text: string }[] = [];
  env.TELEGRAM_CHANNEL_ID = '@ethio_test_channel';
  env.publicUrl = 'https://jobs.test.example';
  setTelegram({ configured: () => true, sendMessage: async (chatId, text) => { sent.push({ chatId, text }); return outcome(); } });
  return sent;
}
const verify = (status: 'VERIFIED' | 'UNVERIFIED') => prisma.organization.update({ where: { id: employer.organizationId }, data: { verificationStatus: status } });
/** Only this file's jobs may be waiting, whatever other test files left behind. */
const clearQueue = () => prisma.job.updateMany({ where: { channelPostedAt: null }, data: { channelPostedAt: new Date() } });

beforeAll(async () => {
  categoryId = (await prisma.category.findFirstOrThrow({ where: { slug: 'automotive' } })).id;
  const p = `09${String(randomInt(0, 100_000_000)).padStart(8, '0')}`.slice(0, 10);
  phones.push(`+251${p.slice(1)}`);
  const res = await request(app).post('/api/v1/auth/register').send({ fullName: 'Test Channel', phone: p, password: 'Passw0rdTest', role: 'EMPLOYER', region: 'Oromia', zone: 'Adama', language: 'en', organizationName: `TEST_ORG Channel ${randomUUID().slice(0, 8)}`, organizationType: 'SME' });
  expect(res.status).toBe(201);
  const profile = await prisma.employerProfile.findUniqueOrThrow({ where: { userId: res.body.user.id } });
  employer = { id: res.body.user.id, organizationId: profile.organizationId };
});
afterEach(() => {
  env.TELEGRAM_CHANNEL_ID = undefined;
  env.publicUrl = null;
  setTelegram(noTelegram);
});
afterAll(async () => {
  await prisma.job.deleteMany({ where: { organizationId: employer.organizationId } });
  await prisma.user.deleteMany({ where: { phone: { in: phones } } });
  await prisma.organization.deleteMany({ where: { id: employer.organizationId } });
  await prisma.$disconnect();
});

describe('channel text', () => {
  it('removes links, handles, e-mail addresses and phone numbers from employer text', () => {
    const dirty = 'Driver call 0911 22 33 44 or @scam_bot, mail a@b.com, see https://evil.example/x and t.me/evil www.bad.net';
    const clean = cleanForChannel(dirty, 500);
    expect(clean).toContain('Driver');
    expect(clean).not.toMatch(/0911|scam_bot|a@b|evil|bad\.net|t\.me/);
    expect(cleanForChannel('Node.js developer, grade 12')).toBe('Node.js developer, grade 12');
  });

  it('links only to our own job page', () => {
    env.publicUrl = 'https://jobs.test.example';
    const text = channelText({ id: 'abc', title: 'Cook', organization: 'Hotel', place: 'Adama', deadline: null });
    expect(text.split('\n')).toEqual(['New job: Cook', 'Hotel', 'Place: Adama', 'https://jobs.test.example/jobs/abc']);
  });
});

describe('posting to the channel', () => {
  it('does nothing until it is configured', async () => {
    await verify('VERIFIED');
    await job();
    expect(await postNewJobs()).toBe(0);
  });

  it('posts a verified organization\'s new job once', async () => {
    await clearQueue();
    await verify('VERIFIED');
    const j = await job();
    const sent = channel();
    expect(await postNewJobs()).toBe(1);
    expect(await postNewJobs()).toBe(0);
    expect(sent).toEqual([{ chatId: '@ethio_test_channel', text: expect.stringContaining(`/jobs/${j.id}`) }]);
  });

  it('skips unverified organizations, drafts, old and expired jobs', async () => {
    await clearQueue();
    const sent = channel();
    await verify('UNVERIFIED');
    await job();
    expect(await postNewJobs()).toBe(0);
    await clearQueue();
    await verify('VERIFIED');
    await job({ status: 'DRAFT' });
    await job({ publishedAt: new Date(Date.now() - 5 * 86_400_000) });
    await job({ deadline: new Date(Date.now() - 1000) });
    expect(await postNewJobs()).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('tries again later when Telegram fails', async () => {
    await clearQueue();
    await verify('VERIFIED');
    const j = await job();
    let outcome: SendOutcome = 'failed';
    channel(() => outcome);
    expect(await postNewJobs()).toBe(0);
    expect((await prisma.job.findUniqueOrThrow({ where: { id: j.id } })).channelPostedAt).toBeNull();
    outcome = 'sent';
    expect(await postNewJobs()).toBe(1);
  });
});
