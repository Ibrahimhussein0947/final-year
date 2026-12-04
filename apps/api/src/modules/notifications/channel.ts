import { env } from '../../config/env';
import { telegram } from '../../integrations/telegram';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';

/**
 * Posts newly published jobs to a public Telegram channel.
 *
 * A channel is public, so this is stricter than a private alert: only jobs from **verified** organizations, and the two
 * pieces of employer-written text (job title and organization name) are stripped of links, handles, e-mail addresses and
 * phone numbers. Each job is posted once. Only jobs published recently are considered, so switching this on does not
 * flood the channel with old vacancies.
 */

const RECENT_MS = 48 * 3_600_000;
const PER_RUN = 5;

export const channelEnabled = () => telegram.configured() && !!env.TELEGRAM_CHANNEL_ID && !!env.publicUrl;

/** Removes anything that could send a reader somewhere else. */
export function cleanForChannel(value: string, max = 120): string {
  return value
    .replace(/\S+@\S+/g, ' ') // e-mail addresses
    .replace(/(?:https?:\/\/|www\.)\S+/gi, ' ')
    .replace(/\b[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|et|io|me|info|xyz|ly|co)\b(?:\/\S*)?/gi, ' ') // bare domains
    .replace(/@\w+/g, ' ') // Telegram handles
    .replace(/\+?\d[\d\s().-]{6,}\d/g, ' ') // phone and account numbers
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function channelText(job: { id: string; title: string; organization: string; place: string | null; deadline: Date | null }): string {
  const deadline = job.deadline ? new Date(job.deadline.getTime() + 3 * 3_600_000).toISOString().slice(0, 10) : null;
  return [
    `New job: ${cleanForChannel(job.title) || 'Open the link for the title'}`,
    cleanForChannel(job.organization),
    job.place ? `Place: ${job.place}` : null,
    deadline ? `Apply by: ${deadline}` : null,
    `${env.publicUrl}/jobs/${job.id}`,
  ].filter(Boolean).join('\n');
}

export async function postNewJobs(now = new Date()): Promise<number> {
  if (!channelEnabled()) return 0;
  const jobs = await prisma.job.findMany({
    where: {
      status: 'ACTIVE',
      channelPostedAt: null,
      publishedAt: { gte: new Date(now.getTime() - RECENT_MS) },
      OR: [{ deadline: null }, { deadline: { gt: now } }],
      organization: { verificationStatus: 'VERIFIED' },
    },
    select: { id: true, title: true, deadline: true, workMode: true, organization: { select: { name: true } }, location: { select: { nameEn: true } } },
    orderBy: { publishedAt: 'asc' },
    take: PER_RUN,
  });
  let posted = 0;
  for (const job of jobs) {
    // Claim first, so the same job cannot be posted twice.
    const claim = await prisma.job.updateMany({ where: { id: job.id, channelPostedAt: null }, data: { channelPostedAt: now } });
    if (!claim.count) continue;
    const outcome = await telegram.sendMessage(env.TELEGRAM_CHANNEL_ID!, channelText({ id: job.id, title: job.title, organization: job.organization.name, place: job.workMode === 'REMOTE' ? 'Remote' : (job.location?.nameEn ?? null), deadline: job.deadline }));
    if (outcome === 'sent') {
      posted++;
      continue;
    }
    await prisma.job.update({ where: { id: job.id }, data: { channelPostedAt: null } }); // try again next time
    logger.warn({ outcome }, outcome === 'blocked' ? 'Telegram channel refused the post: check TELEGRAM_CHANNEL_ID and that the bot is an administrator of the channel' : 'Telegram channel post failed');
    break;
  }
  return posted;
}

export function startChannelLoop(everyMs = 5 * 60_000): () => void {
  const run = () => postNewJobs().catch((err) => logger.warn({ err: String(err) }, 'channel posting failed'));
  void run();
  const timer = setInterval(run, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
