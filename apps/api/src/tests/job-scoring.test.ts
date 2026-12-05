import { randomInt, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { prisma } from '../lib/prisma';
import { matchPair } from '../modules/matching/scorer';
import { scoreOne } from '../modules/matching/service';
import { markShares, scoringSchema } from '../modules/matching/scoring';
import { DEFAULT_WEIGHTS, SCORING_KEYS, type JobFeatures, type JobScoring, type ScoringKey, type WorkerFeatures } from '../modules/matching/types';

if (!/_test\b/.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('Refusing to run tests: DATABASE_URL must point at a *_test database');
}

const points = (given: Partial<Record<ScoringKey, number>>, requirements: Record<string, number> = {}): JobScoring => ({
  points: { ...(Object.fromEntries(SCORING_KEYS.map((k) => [k, 0])) as Record<ScoringKey, number>), ...given }, requirements,
});
const job = (over: Partial<JobFeatures> = {}): JobFeatures => ({
  id: 'j', categoryId: 'c', employmentType: 'FULL_TIME', workMode: 'REMOTE', minExperienceYears: null, requiredEducationLevel: null,
  salaryMin: null, salaryMax: null, startDate: null, lat: null, lng: null, locationPath: [], skills: [], embedding: null, ...over,
});
const worker = (over: Partial<WorkerFeatures> = {}): WorkerFeatures => ({
  id: 'w', categoryId: 'c', yearsExperience: 0, experiences: [], educationLevels: ['BACHELOR'], certificationCount: 0, skills: [],
  availability: 'IMMEDIATELY', availableFrom: null, lat: null, lng: null, maxTravelKm: null, willingToRelocate: false, locationPath: [],
  preferredTypes: [], preferredWorkModes: [], expectedSalaryMin: null, expectedSalaryMax: null, embedding: null, ...over,
});
const run = (j: JobFeatures, w: WorkerFeatures) => matchPair(j, w, DEFAULT_WEIGHTS, new Map());

describe("the employer's own points", () => {
  const graduate = worker({ gpa: 3.8 / 4, yearsExperience: 1 });
  const veteran = worker({ gpa: 2.4 / 4, yearsExperience: 8 });

  it('ranks by whatever the employer gave the points to', () => {
    const byGpa = job({ scoring: points({ gpa: 80, experience: 20 }) });
    const byYears = job({ scoring: points({ gpa: 20, experience: 80 }) });
    expect(run(byGpa, graduate).score).toBe(80); // 80 * 0.95 + 20 * 1/5
    expect(run(byGpa, graduate).score).toBeGreaterThan(run(byGpa, veteran).score);
    expect(run(byYears, veteran).score).toBeGreaterThan(run(byYears, graduate).score);
    expect(run(byGpa, graduate)).toMatchObject({ customScoring: true, components: { gpa: { weight: 0.8, score: 0.95 }, location: { weight: 0 } } });
  });

  it('leaves out what the worker did not give, and says the score rests on less', () => {
    const r = run(job({ scoring: points({ gpa: 60, availability: 40 }) }), worker());
    expect(r.score).toBe(100);
    expect(r.confidence).toBe(0.4);
    expect(r.notAssessed).toEqual([{ component: 'gpa', reason: 'the worker has not given a GPA' }]);
  });

  it('does not use GPA with the standard scoring', () => {
    const r = run(job(), graduate);
    expect(r.components.gpa).toBeUndefined();
    expect(r.customScoring).toBeUndefined();
  });

  it('gives each sector requirement its own points, and leaves unanswered ones out', () => {
    const criteria: JobFeatures['criteria'] = [
      { id: 'licence', key: 'licence', label: 'Driving licence', type: 'BOOLEAN', importance: 'PREFERRED', requirement: {} },
      { id: 'nights', key: 'nights', label: 'Night shifts', type: 'BOOLEAN', importance: 'PREFERRED', requirement: {} },
    ];
    const j = job({ criteria, scoring: points({ availability: 50 }, { licence: 40, nights: 10 }) });
    const answer = (value: boolean) => ({ value, verified: false });
    expect(run(j, worker({ criteria: { licence: answer(true), nights: answer(false) } })).score).toBe(90);
    expect(run(j, worker({ criteria: { licence: answer(false), nights: answer(true) } })).score).toBe(60);
    const partly = run(j, worker({ criteria: { nights: answer(false) } }));
    expect(partly.confidence).toBe(0.6);
    expect(partly.score).toBeCloseTo(83.3, 1); // 50 of the 60 points that could be judged
  });

  it("counts the employer's own criteria only once they are marked", () => {
    const custom = [{ id: 'interview', label: 'Interview', points: 30 }, { id: 'test', label: 'Practical test', points: 20 }];
    const j = job({ scoring: { ...points({ gpa: 50 }), custom } });
    const before = run(j, graduate);
    expect(before.score).toBe(95);
    expect(before.confidence).toBe(0.5);
    expect(before.explanation).toContain("Not assessed: the employer's own criteria");
    const one = run(j, { ...graduate, ownMarks: { interview: 0.5 } });
    expect(one.score).toBeCloseTo(78.1, 1); // (50 * 0.95 + 30 * 0.5) of 80
    expect(one.confidence).toBe(0.8);
    const both = run(j, { ...graduate, ownMarks: { interview: 0.5, test: 1 } });
    expect(both.score).toBe(82.5);
    expect(both.components.own).toMatchObject({ weight: 0.5, score: 0.7 });
  });

  it('keeps a mark when the points change, and drops it when the criterion is renamed', () => {
    const scoring = (label: string, p: number) => ({ ...points({ gpa: 100 - p }), custom: [{ id: 'a', label, points: p }] });
    const stored = { a: { mark: 15, outOf: 20, label: 'Interview' } };
    expect(markShares(scoring('Interview', 40), stored)).toEqual({ a: 0.75 });
    expect(markShares(scoring('Driving test', 20), stored)).toEqual({});
  });

  it('accepts only whole points that add up to 100', () => {
    expect(scoringSchema.safeParse(points({ skills: 100 })).success).toBe(true);
    expect(scoringSchema.safeParse(points({ skills: 90 })).success).toBe(false);
    expect(scoringSchema.safeParse(points({ skills: 100.5, gpa: -0.5 })).success).toBe(false);
  });
});

// ───────── Saving it on a job, and marking applicants ─────────

const app = createApp();
const phones: string[] = [];
const orgName = `TEST_ORG Scoring ${randomUUID().slice(0, 8)}`;
let token = '';
let workerId = '';
let workerToken = '';
let jobId = '';
const send = (method: 'post' | 'patch' | 'put', path: string, body: object, as = token) => request(app)[method](`/api/v1${path}`).set({ Authorization: `Bearer ${as}` }).send(body);
const read = (path: string, as = token) => request(app).get(`/api/v1${path}`).set({ Authorization: `Bearer ${as}` });

async function signUp(role: 'WORKER' | 'EMPLOYER') {
  const phone = `09${String(randomInt(0, 100_000_000)).padStart(8, '0')}`;
  phones.push(`+251${phone.slice(1)}`);
  const res = await request(app).post('/api/v1/auth/register').send({
    fullName: 'Test Scoring', phone, password: 'Passw0rdTest', role, region: 'Oromia', zone: 'Adama', language: 'en',
    ...(role === 'EMPLOYER' ? { organizationName: phones.length > 2 ? `${orgName} other` : orgName, organizationType: 'SME' } : {}),
  });
  expect(res.status).toBe(201);
  return res.body as { accessToken: string; user: { id: string } };
}

beforeAll(async () => {
  token = (await signUp('EMPLOYER')).accessToken;
  const w = await signUp('WORKER');
  workerToken = w.accessToken;
  workerId = (await prisma.workerProfile.findUniqueOrThrow({ where: { userId: w.user.id } })).id;
  await prisma.education.createMany({ data: [
    { workerId, level: 'BACHELOR', gpa: 3, gpaScale: 4 },
    { workerId, level: 'SECONDARY', gpa: 99, gpaScale: 100 }, // a lower level does not replace the degree's GPA
    { workerId, level: 'MASTER', gpa: 4, gpaScale: 4, isOngoing: true }, // not finished
  ] });
});
afterAll(async () => {
  const mine = { name: { startsWith: orgName } };
  await prisma.job.deleteMany({ where: { organization: mine } });
  await prisma.employerProfile.deleteMany({ where: { organization: mine } });
  await prisma.user.deleteMany({ where: { phone: { in: phones } } });
  await prisma.organization.deleteMany({ where: mine });
  await prisma.$disconnect();
});

describe('scoring saved on a job', () => {
  it('is saved, shown, used for the match, and can be cleared', async () => {
    const category = await prisma.category.findFirstOrThrow();
    const base = { title: 'Graduate engineer', description: 'A position for a graduate who will help plan and check site work.', categoryId: category.id, employmentType: 'FULL_TIME', workMode: 'REMOTE' };
    const wrong = await send('post', '/jobs', { ...base, scoring: points({ gpa: 90 }) });
    expect(wrong.status).toBe(400);
    const impossible = await send('post', '/jobs', { ...base, scoring: points({ gpa: 50, qualification: 50 }) });
    expect(impossible.status).toBe(400);
    expect(impossible.body.error.message).toContain('minimum qualification');

    const created = await send('post', '/jobs', { ...base, requiredEducationLevel: 'BACHELOR', scoring: points({ gpa: 60, qualification: 40 }) });
    expect(created.status).toBe(201);
    jobId = created.body.job.id;
    expect(created.body.job.scoring.points.gpa).toBe(60);
    expect((await scoreOne(jobId, workerId)).result.score).toBe(85); // 60 * 3/4 + 40

    // Another change keeps the points; taking away what they depend on is refused.
    expect((await send('patch', `/jobs/${jobId}`, { vacancies: 2 })).body.job.scoring.points.gpa).toBe(60);
    expect((await send('patch', `/jobs/${jobId}`, { requiredEducationLevel: null })).status).toBe(400);
    const cleared = await send('patch', `/jobs/${jobId}`, { scoring: null });
    expect(cleared.body.job.scoring).toBeNull();
    expect((await scoreOne(jobId, workerId)).result.customScoring).toBeUndefined();
  });
});

describe("the employer's own criteria", () => {
  it('are saved, marked per applicant, and counted in the score the employer sees', async () => {
    const category = await prisma.category.findFirstOrThrow();
    const base = { title: 'Site assistant', description: 'Helps the site engineer keep records and check deliveries on site.', categoryId: category.id, employmentType: 'FULL_TIME', workMode: 'REMOTE' };
    const scoring = (label: string) => ({ ...points({ gpa: 60 }), custom: [{ id: 'interview', label, points: 40 }] });
    for (const label of ['Gender', 'Age of the applicant', 'Male candidates only']) {
      expect((await send('post', '/jobs', { ...base, scoring: scoring(label) })).status).toBe(400);
    }
    const created = await send('post', '/jobs', { ...base, scoring: scoring('Interview') });
    expect(created.status).toBe(201);
    const id = created.body.job.id as string;
    await prisma.job.update({ where: { id }, data: { status: 'ACTIVE', publishedAt: new Date() } });
    const applied = await send('post', `/jobs/${id}/apply`, {}, workerToken);
    expect(applied.status).toBe(201);
    const applicationId = applied.body.applicationId as string;

    const before = await read(`/applications/${applicationId}`);
    expect(before.body.ownCriteria).toEqual([{ id: 'interview', label: 'Interview', points: 40, mark: null }]);
    expect(before.body.match.score).toBe(75); // GPA only: 3 of 4

    const marks = (m: Record<string, number | null>, as = token) => send('put', `/applications/${applicationId}/marks`, { marks: m }, as);
    expect((await marks({ interview: 41 })).status).toBe(400);
    expect((await marks({ unknown: 1 })).status).toBe(400);
    expect((await marks({ interview: 40 }, workerToken)).status).toBe(403);
    const other = await signUp('EMPLOYER');
    expect((await marks({ interview: 1 }, other.accessToken)).status).toBe(404);

    const marked = await marks({ interview: 20 });
    expect(marked.status).toBe(200);
    expect(marked.body.ownCriteria[0].mark).toBe(20);
    expect(marked.body.match.score).toBe(65); // 60 * 3/4 + 20
    expect((await read(`/jobs/${id}/applications`)).body.items[0].match.score).toBe(65);
    // The worker's own view of the match never loads the employer's marks.
    expect((await read(`/jobs/${id}/match`, workerToken)).body.match.score).toBe(75);

    expect((await marks({ interview: null })).body.match.score).toBe(75);
    await marks({ interview: 30 });
    await prisma.application.update({ where: { id: applicationId }, data: { status: 'REJECTED' } });
    expect((await marks({ interview: 40 })).status).toBe(409);
  });
});

