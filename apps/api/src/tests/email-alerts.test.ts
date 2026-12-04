import { randomInt, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { env } from '../config/env';
import { consoleNotifier, setNotifier, type Notifier } from '../integrations/notify';
import { prisma } from '../lib/prisma';
import { emailTextFor, renderEmail } from '../modules/notifications/email';
import { notify } from '../modules/notifications/service';

if (!/_test\b/.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('Refusing to run tests: DATABASE_URL must point at a *_test database');
}

const app = createApp();
const phones: string[] = [];
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const PASSWORD = 'Passw0rdTest';
const address = () => `mail-${randomUUID().slice(0, 12)}@example.com`;

async function worker(email?: string) {
  const p = `09${String(randomInt(0, 100_000_000)).padStart(8, '0')}`.slice(0, 10);
  phones.push(`+251${p.slice(1)}`);
  const res = await request(app).post('/api/v1/auth/register').send({ fullName: 'Test Mail', phone: p, email, password: PASSWORD, role: 'WORKER', region: 'Oromia', zone: 'Adama', language: 'en' });
  expect(res.status).toBe(201);
  return { token: res.body.accessToken as string, id: res.body.user.id as string };
}
async function verified() {
  const email = address();
  const w = await worker(email);
  await prisma.user.update({ where: { id: w.id }, data: { emailVerifiedAt: new Date() } });
  return { ...w, email };
}
type Mail = { to: string; subject: string; text: string };
function spy() {
  const sent: Mail[] = [];
  const notifier: Notifier = { smsConfigured: () => false, emailConfigured: () => true, sendSms: async () => undefined, sendEmail: async (to, subject, text) => void sent.push({ to, subject, text }) };
  setNotifier(notifier);
  return sent;
}
const setEmail = (token: string, email: string, password = PASSWORD) => request(app).put('/api/v1/auth/email').set(auth(token)).send({ email, password });
const settings = (token: string, body: object) => request(app).patch('/api/v1/notifications/settings').set(auth(token)).send(body);

afterEach(() => {
  setNotifier(consoleNotifier);
  env.publicUrl = null;
});
afterAll(async () => {
  await prisma.auditLog.deleteMany({});
  await prisma.user.deleteMany({ where: { phone: { in: phones } } });
  await prisma.$disconnect();
});

describe('e-mail alert text', () => {
  it('is generic and links only to our own site', () => {
    env.publicUrl = 'https://jobs.test.example';
    const mail = renderEmail(emailTextFor('offer.made', { jobTitle: 'Pay 500 birr at http://evil.example', organizationName: 'Evil Ltd' })!);
    expect(mail.text).toContain('https://jobs.test.example/applications');
    expect(mail.subject + mail.text).not.toMatch(/evil|500 birr/i);
    env.publicUrl = null;
    expect(renderEmail(emailTextFor('offer.made', {})!).text).not.toContain('http');
  });

  it('covers only the important events', () => {
    expect(emailTextFor('message.new', {})).toBeNull();
    expect(emailTextFor('job.recommended', {})).toBeNull();
    expect(emailTextFor('application.status', { status: 'UNDER_REVIEW' })).toBeNull();
    expect(emailTextFor('interview.reminder', { audience: 'employer' })!.path).toBe('/employer/jobs');
    expect(emailTextFor('interview.reminder', { audience: 'worker' })!.path).toBe('/applications');
  });
});

describe('when an alert e-mail is sent', () => {
  it('goes to a verified address and keeps the in-app copy', async () => {
    const sent = spy();
    const w = await verified();
    await notify(w.id, 'offer.made', {});
    expect(sent.map((m) => m.to)).toEqual([w.email]);
    expect(await prisma.notification.count({ where: { userId: w.id } })).toBe(1);
  });

  it('is not sent to unverified, opted-out, suspended or address-less accounts', async () => {
    const sent = spy();
    await notify((await worker(address())).id, 'offer.made', {});
    await notify((await worker()).id, 'offer.made', {});
    const out = await verified();
    expect((await settings(out.token, { notifyEmail: false })).body.notifyEmail).toBe(false);
    await notify(out.id, 'offer.made', {});
    const gone = await verified();
    await prisma.user.update({ where: { id: gone.id }, data: { status: 'SUSPENDED' } });
    await notify(gone.id, 'offer.made', {});
    expect(sent).toHaveLength(0);
  });

  it('is capped at ten a day', async () => {
    const sent = spy();
    const w = await verified();
    for (let i = 0; i < 13; i++) await notify(w.id, 'offer.made', {});
    expect(sent).toHaveLength(10);
  });
});

describe('adding or changing the e-mail address', () => {
  it('needs the password and a signed-in user', async () => {
    const w = await worker();
    expect((await request(app).put('/api/v1/auth/email').send({ email: address(), password: PASSWORD })).status).toBe(401);
    expect((await setEmail(w.token, address(), 'wrong-password-1')).status).toBe(400);
    expect((await setEmail(w.token, 'not-an-address')).status).toBe(400);
    const email = address();
    const ok = await setEmail(w.token, email.toUpperCase());
    expect(ok.status).toBe(200);
    expect(ok.body.user).toMatchObject({ email, emailVerified: false });
  });

  it('refuses an address that another account uses', async () => {
    const taken = await verified();
    expect((await setEmail((await worker()).token, taken.email)).status).toBe(409);
  });

  it('starts unverified, cancels old codes and warns the old address', async () => {
    const sent = spy();
    const w = await verified();
    await prisma.otpCode.create({ data: { userId: w.id, kind: 'PASSWORD_RESET', codeHash: 'x'.repeat(64), expiresAt: new Date(Date.now() + 60_000) } });
    const res = await setEmail(w.token, address());
    expect(res.body.user.emailVerified).toBe(false);
    expect(await prisma.otpCode.count({ where: { userId: w.id, consumedAt: null } })).toBe(0);
    expect(sent.map((m) => m.to)).toEqual([w.email]);
  });

  it('keeps the verification when the address is unchanged', async () => {
    const w = await verified();
    expect((await setEmail(w.token, w.email)).body.user.emailVerified).toBe(true);
  });
});
