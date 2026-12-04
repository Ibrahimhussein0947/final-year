import { env } from '../../config/env';
import { notifier } from '../../integrations/notify';
import { prisma } from '../../lib/prisma';

/**
 * E-mail alerts. Only to a verified address, only while the person has them switched on, at most 10 a day.
 * Like SMS and Telegram, the text is generic: it never contains job titles, names or messages written by other users,
 * which could be used to send phishing through our address.
 */

const EMAIL_PER_DAY = 10;

export interface EmailText {
  subject: string;
  body: string;
  /** Page on our own site that the link opens. */
  path: string;
}

export function emailTextFor(type: string, payload: Record<string, unknown>): EmailText | null {
  const employer = payload.audience === 'employer';
  const mail = (subject: string, body: string, path: string): EmailText => ({ subject, body, path });
  switch (type) {
    case 'application.received':
      return mail('You have a new application', 'Someone applied to one of your jobs.', '/employer/jobs');
    case 'application.status':
      return ['SHORTLISTED', 'ACCEPTED', 'REJECTED'].includes(String(payload.status))
        ? mail('An application update', 'The status of one of your applications has changed.', '/applications')
        : null;
    case 'interview.scheduled':
      return mail('Your interview details', 'An interview has been scheduled or changed for you.', '/applications');
    case 'interview.cancelled':
      return mail('An interview was cancelled', 'One of your interviews has been cancelled.', '/applications');
    case 'interview.reminder':
      return mail('Interview reminder', 'You have an interview coming up.', employer ? '/employer/jobs' : '/applications');
    case 'interview.responded':
      return mail('An answer about an interview', 'A candidate has answered an interview invitation.', '/employer/jobs');
    case 'offer.made':
      return mail('You have a job offer', 'You have received a job offer. Please read it and answer.', '/applications');
    case 'offer.withdrawn':
      return mail('A job offer was withdrawn', 'One of your job offers has been withdrawn.', '/applications');
    case 'offer.responded':
      return mail('An answer to your job offer', 'A candidate has answered one of your job offers.', '/employer/jobs');
    case 'offer.reminder':
      return mail('Job offer reminder', 'A job offer has an important date coming up.', employer ? '/employer/jobs' : '/applications');
    case 'job.closing':
      return mail('A saved job closes soon', 'One of the jobs you saved closes for applications soon.', '/saved');
    case 'application.waiting':
      return mail('Applications are waiting', 'Some applications to your jobs have not been looked at yet.', '/employer/jobs');
    case 'profile.incomplete':
      return mail('Finish your profile', 'Your profile is not complete yet. A fuller profile gets better job matches.', '/profile');
    case 'job.invitation':
      return mail('You are invited to apply', 'An employer invited you to apply for a job.', '/dashboard');
    default:
      return null;
  }
}

export function renderEmail(text: EmailText): { subject: string; text: string } {
  const base = env.publicUrl;
  return {
    subject: `EthioTalent AI: ${text.subject}`,
    text: [
      text.body,
      base ? `Open it here: ${base}${text.path}` : 'Sign in to EthioTalent AI to see the details.',
      '',
      `To stop these e-mails, turn them off under Notification settings${base ? `: ${base}/dashboard` : ' on your dashboard.'}`,
    ].join('\n'),
  };
}

export async function sendEmailIfAllowed(userId: string, text: EmailText) {
  if (!notifier.emailConfigured?.()) return; // no provider: say nothing, send nothing
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, emailVerifiedAt: true, notifyEmail: true, status: true } });
  if (!user || user.status !== 'ACTIVE' || !user.notifyEmail || !user.email || !user.emailVerifiedAt) return;
  const sentToday = await prisma.auditLog.count({ where: { actorId: userId, action: 'email.sent', createdAt: { gte: new Date(Date.now() - 86_400_000) } } });
  if (sentToday >= EMAIL_PER_DAY) return;
  const mail = renderEmail(text);
  await notifier.sendEmail(user.email, mail.subject, mail.text);
  await prisma.auditLog.create({ data: { actorId: userId, action: 'email.sent', entityType: 'Notification' } });
}
