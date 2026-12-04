import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { notify } from './service';

/**
 * Reminders that bring people back: a saved job about to close, applications an employer has not looked at, and a profile
 * that is still thin. Everyone can switch them off (`notifyReminders`), each has a limit so nobody is nagged, and they are
 * only sent during the day in Ethiopia. What was already sent is read from the stored notifications, so a restart does not
 * send anything twice. Meant for one API process, like the other loops here.
 */

const DAY = 86_400_000;
const EAT_OFFSET = 3 * 3_600_000; // Ethiopia is UTC+3 all year
const FIRST_HOUR = 8;
const LAST_HOUR = 19; // nothing from 19:00 on

export const CLOSING_WITHIN_DAYS = 3;
const CLOSING_PER_DAY = 3;
export const WAITING_AFTER_DAYS = 3;
const WAITING_EVERY_DAYS = 7;
const WAITING_PER_JOB = 3;
export const PROFILE_BELOW_PCT = 60;
const PROFILE_AFTER_DAYS = 2;
const PROFILE_EVERY_DAYS = 14;
const PROFILE_TOTAL = 3;
const BATCH = 200;

export const isDaytime = (now: Date) => {
  const hour = new Date(now.getTime() + EAT_OFFSET).getUTCHours();
  return hour >= FIRST_HOUR && hour < LAST_HOUR;
};

const ethiopianDate = (d: Date) => new Date(d.getTime() + EAT_OFFSET).toISOString().slice(0, 10);
const wantsReminders = { status: 'ACTIVE', notifyReminders: true } as const;
const about = (jobId: string) => ({ payload: { path: ['jobId'], equals: jobId } });

/** Workers: a job they saved, but have not applied to, closes within three days. Once per saved job. */
async function savedJobsClosing(now: Date): Promise<number> {
  const rows = await prisma.savedJob.findMany({
    where: {
      job: { status: 'ACTIVE', deadline: { gt: now, lte: new Date(now.getTime() + CLOSING_WITHIN_DAYS * DAY) } },
      worker: { user: wantsReminders },
    },
    select: { jobId: true, workerId: true, job: { select: { title: true, deadline: true } }, worker: { select: { userId: true } } },
    orderBy: { job: { deadline: 'asc' } },
  });
  let sent = 0;
  for (const r of rows) {
    const userId = r.worker.userId;
    const type = 'job.closing';
    if (await prisma.application.count({ where: { jobId: r.jobId, workerId: r.workerId } })) continue;
    if (await prisma.notification.count({ where: { userId, type, ...about(r.jobId) } })) continue;
    if ((await prisma.notification.count({ where: { userId, type, createdAt: { gte: new Date(now.getTime() - DAY) } } })) >= CLOSING_PER_DAY) continue;
    await notify(userId, type, { jobId: r.jobId, jobTitle: r.job.title, deadline: ethiopianDate(r.job.deadline!) });
    sent++;
  }
  return sent;
}

/** Employers: applications still untouched after three days. One reminder per job a week, three at most. */
async function applicationsWaiting(now: Date): Promise<number> {
  const waiting = await prisma.application.groupBy({
    by: ['jobId'],
    where: { status: 'PENDING', createdAt: { lte: new Date(now.getTime() - WAITING_AFTER_DAYS * DAY) }, job: { status: { in: ['ACTIVE', 'CLOSED'] }, postedBy: wantsReminders } },
    _count: { _all: true },
  });
  let sent = 0;
  for (const w of waiting) {
    const job = await prisma.job.findUnique({ where: { id: w.jobId }, select: { title: true, postedById: true } });
    if (!job) continue;
    const type = 'application.waiting';
    const earlier = await prisma.notification.findMany({ where: { userId: job.postedById, type, ...about(w.jobId) }, select: { createdAt: true } });
    if (earlier.length >= WAITING_PER_JOB || earlier.some((n) => now.getTime() - n.createdAt.getTime() < WAITING_EVERY_DAYS * DAY)) continue;
    await notify(job.postedById, type, { jobId: w.jobId, jobTitle: job.title, count: w._count._all });
    sent++;
  }
  return sent;
}

/** Workers: the profile is still thin a couple of days after signing up. Every two weeks, three times at most. */
async function thinProfiles(now: Date): Promise<number> {
  const type = 'profile.incomplete';
  let sent = 0;
  let after: string | undefined;
  for (;;) {
    const rows = await prisma.workerProfile.findMany({
      where: {
        completionPct: { lt: PROFILE_BELOW_PCT },
        availability: { not: 'NOT_AVAILABLE' },
        user: {
          ...wantsReminders,
          createdAt: { lte: new Date(now.getTime() - PROFILE_AFTER_DAYS * DAY) },
          notifications: { none: { type, createdAt: { gt: new Date(now.getTime() - PROFILE_EVERY_DAYS * DAY) } } },
        },
      },
      select: { id: true, userId: true, completionPct: true },
      orderBy: { id: 'asc' },
      take: BATCH,
      ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    });
    for (const w of rows) {
      if ((await prisma.notification.count({ where: { userId: w.userId, type } })) >= PROFILE_TOTAL) continue;
      await notify(w.userId, type, { completionPct: w.completionPct });
      sent++;
    }
    if (rows.length < BATCH) return sent;
    after = rows[rows.length - 1].id;
  }
}

let running = false;

export async function sendReminders(now = new Date()): Promise<{ closing: number; waiting: number; profile: number }> {
  const none = { closing: 0, waiting: 0, profile: 0 };
  if (running || !isDaytime(now)) return none;
  running = true;
  try {
    return { closing: await savedJobsClosing(now), waiting: await applicationsWaiting(now), profile: await thinProfiles(now) };
  } finally {
    running = false;
  }
}

/** Look for due reminders every hour while the server runs. */
export function startNudgeLoop(everyMs = 60 * 60_000): () => void {
  const run = () => sendReminders().catch((err) => logger.warn({ err: String(err) }, 'reminders failed'));
  void run();
  const timer = setInterval(run, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
