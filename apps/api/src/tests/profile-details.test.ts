import { randomInt } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { prisma } from '../lib/prisma';
import { extractPdfText } from '../modules/analysis/pdf';
import { anonymiseAccount, exportMyData } from '../modules/auth/account';
import { loadCvData, renderCv } from '../modules/workers/cv';
import { getPublicProfile } from '../modules/workers/service';

if (!/_test\b/.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('Refusing to run tests: DATABASE_URL must point at a *_test database');
}

const app = createApp();
const phone = `09${String(randomInt(0, 100_000_000)).padStart(8, '0')}`;
let token = '';
let userId = '';
let workerId = '';

const send = (method: 'post' | 'put' | 'patch', path: string, body: object) =>
  request(app)[method](`/api/v1/workers/me${path}`).set({ Authorization: `Bearer ${token}` }).send(body);

beforeAll(async () => {
  const res = await request(app).post('/api/v1/auth/register').send({
    fullName: 'Test Details', phone, password: 'Passw0rdTest', role: 'WORKER', region: 'Oromia', zone: 'Adama', language: 'en',
  });
  expect(res.status).toBe(201);
  token = res.body.accessToken;
  userId = res.body.user.id;
  workerId = (await prisma.workerProfile.findUniqueOrThrow({ where: { userId } })).id;
});
afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.$disconnect();
});

const job = { title: 'Welder', employer: 'Steel Works', startDate: '2020-02', endDate: null, description: 'Gates and frames.', tools: 'Arc welder, grinder', peopleSupervised: 3, achievements: 'Trained two apprentices.' };

describe('more detail on the profile', () => {
  it('saves the extra boxes on work history, education and certificates, and lets them be edited', async () => {
    const added = await send('post', '/experience', job);
    expect(added.status).toBe(201);
    const row = added.body.profile.experiences[0];
    expect(row).toMatchObject({ tools: 'Arc welder, grinder', peopleSupervised: 3 });
    const edited = await send('put', `/experience/${row.id}`, { ...job, tools: 'Lathe' });
    expect(edited.body.profile.experiences[0].tools).toBe('Lathe');

    const edu = await send('post', '/education', { level: 'BACHELOR', startYear: 2024, year: 2028, isOngoing: true, achievements: 'Final project: solar pump' });
    expect(edu.body.profile.education[0]).toMatchObject({ startYear: 2024, isOngoing: true });
    expect((await send('post', '/education', { level: 'DIPLOMA', startYear: 2020, year: 2018 })).status).toBe(400);

    const cert = await send('post', '/certifications', { name: 'Driving licence', number: 'DL-55821', expiresOn: '2029-05', url: 'https://example.test/check' });
    expect(cert.body.profile.certifications[0]).toMatchObject({ number: 'DL-55821' });
    expect((await send('post', '/certifications', { name: 'Bad link', url: 'javascript:alert(1)' })).status).toBe(400);
    expect((await send('post', '/experience', { ...job, categoryId: '00000000-0000-4000-8000-000000000000' })).status).toBe(400);
  });

  it('removes the Verified mark when what was checked is edited, and not otherwise', async () => {
    const cert = await prisma.certification.findFirstOrThrow({ where: { workerId } });
    const verify = () => prisma.certification.update({ where: { id: cert.id }, data: { source: 'VERIFIED' } });
    const source = async () => (await prisma.certification.findUniqueOrThrow({ where: { id: cert.id } })).source;
    const same = { name: cert.name, number: cert.number, expiresOn: cert.expiresOn?.toISOString(), url: 'https://example.test/new' };
    await verify();
    expect((await send('put', `/certifications/${cert.id}`, same)).status).toBe(200);
    expect(await source()).toBe('VERIFIED'); // only the link changed
    await send('put', `/certifications/${cert.id}`, { ...same, name: 'Another licence' });
    expect(await source()).toBe('SELF_REPORTED');

    const edu = await prisma.education.findFirstOrThrow({ where: { workerId } });
    await prisma.education.update({ where: { id: edu.id }, data: { source: 'VERIFIED' } });
    await send('put', `/education/${edu.id}`, { level: 'MASTER', startYear: 2024, year: 2028, isOngoing: true });
    expect((await prisma.education.findUniqueOrThrow({ where: { id: edu.id } })).source).toBe('SELF_REPORTED');
  });

  it('takes the new kinds of entry and the worker\'s own fields, and puts everything on the CV', async () => {
    for (const body of [
      { kind: 'PROJECT', title: 'Water tank stand', location: 'Adama', url: 'https://example.test/tank' },
      { kind: 'MEMBERSHIP', title: 'Welders cooperative' },
      { kind: 'INTEREST', title: 'Football' },
      { kind: 'TRAINING', title: 'Pipe welding course', hours: 120 },
      { kind: 'OTHER', title: 'Community watch' },
    ]) expect((await send('post', '/activities', body)).status).toBe(201);

    const saved = await send('patch', '', { extraDetails: [{ label: 'Own tools', value: 'Full welding set', showToEmployers: true }, { label: 'Shift work', value: 'Nights are fine' }] });
    expect(saved.status).toBe(200);
    expect((await send('patch', '', { extraDetails: [{ label: '', value: 'x' }] })).status).toBe(400);
    expect((await send('patch', '', { extraDetails: Array.from({ length: 16 }, () => ({ label: 'a', value: 'b' })) })).status).toBe(400);

    const { text } = await extractPdfText(await renderCv(await loadCvData(workerId, 'en')));
    for (const s of ['Lathe', 'People supervised: 3', 'Still studying', 'Expires: May 2029', 'TRAINING AND VOLUNTEERING', 'Pipe welding course', '120 hours', 'Water tank stand', 'Welders cooperative', 'Football', 'Community watch', 'Own tools: Full welding set', 'Shift work: Nights are fine']) {
      expect(text, s).toContain(s);
    }
  });

  it('keeps own fields on a single entry, and none on a reference', async () => {
    const extras = [{ label: 'Machine class', value: 'Grade four', showToEmployers: true }, { label: 'Night shifts', value: 'Two years of them' }];
    const row = await prisma.workExperience.findFirstOrThrow({ where: { workerId } });
    const saved = await send('put', `/experience/${row.id}`, { ...job, extras });
    expect(saved.body.profile.experiences[0].extras).toHaveLength(2);
    // A request that says nothing about them leaves them alone.
    expect((await send('put', `/experience/${row.id}`, job)).body.profile.experiences[0].extras).toHaveLength(2);
    const seen = await getPublicProfile(workerId, userId);
    expect(seen.experiences[0].extras).toEqual([{ label: 'Machine class', value: 'Grade four' }]);
    expect(JSON.stringify(seen)).not.toContain('Two years of them');
    const { text } = await extractPdfText(await renderCv(await loadCvData(workerId, 'en')));
    for (const s of ['Machine class: Grade four', 'Night shifts: Two years of them']) expect(text, s).toContain(s);
    expect((await send('post', '/activities', { kind: 'REFERENCE', title: 'Ato Alemu', extras: [{ label: 'Phone', value: '0911000000' }] })).status).toBe(400);
    expect((await send('put', `/experience/${row.id}`, { ...job, extras: [{ label: 'Name only', value: '' }] })).status).toBe(400);
  });

  it('shows employers only the fields the worker ticked, and a certificate number only after an application', async () => {
    const seen = await getPublicProfile(workerId, userId);
    expect(seen.extraDetails).toEqual([{ label: 'Own tools', value: 'Full welding set' }]);
    expect(seen.certifications[0].number).toBeNull();
    expect(JSON.stringify(seen)).not.toContain('DL-55821');
    expect((await getPublicProfile(workerId, userId, { viaApplication: true })).certifications[0].number).toBe('DL-55821');
  });

  it('does not count hobbies or memberships as background', async () => {
    await prisma.workExperience.deleteMany({ where: { workerId } });
    await prisma.education.deleteMany({ where: { workerId } });
    await prisma.certification.deleteMany({ where: { workerId } });
    await prisma.profileActivity.deleteMany({ where: { workerId, kind: { in: ['PROJECT', 'TRAINING'] } } });
    const res = await send('post', '/activities', { kind: 'INTEREST', title: 'Chess' });
    expect(res.body.profile.completion.items.find((i: { key: string }) => i.key === 'background').done).toBe(false);
  });

  it('includes the entries in the data export and erases them with the account', async () => {
    const data = await exportMyData(userId, { ip: '127.0.0.1', headers: {}, get: () => undefined } as never);
    expect(JSON.stringify(data.workerProfile)).toContain('Welders cooperative');
    expect(JSON.stringify(data.workerProfile)).toContain('Full welding set');
    await anonymiseAccount(userId);
    expect(await prisma.profileActivity.count({ where: { workerId } })).toBe(0);
  });
});
