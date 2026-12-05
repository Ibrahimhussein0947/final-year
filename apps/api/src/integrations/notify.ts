import { env } from '../config/env';
import { logger } from '../lib/logger';
import { recordDelivery } from '../lib/deliveryLog';
import { outbox, type Outbox, type TransportResult } from '../modules/notifications/outbox';

/**
 * Delivery adapters for SMS and email.
 *
 * Email: optional. With RESEND_API_KEY and EMAIL_FROM set, email goes through Resend; otherwise it is only logged.
 * SMS: optional. Africa's Talking (AT_USERNAME + AT_API_KEY) is used when configured; otherwise the generic gateway below.
 * Generic gateway: If SMS_GATEWAY_URL and SMS_GATEWAY_TOKEN are set, messages are POSTed as JSON to that gateway
 * ({to, text, sender}) with a bearer token. This is a generic shape, not any specific Ethiopian operator's API:
 * Ethio Telecom, Safaricom Ethiopia and aggregators each have their own contract, so a real deployment needs an
 * adapter written against the chosen provider's documentation and credentials. Until then SMS stays off and the
 * app says so. Delivery is best effort and never blocks or fails the action that triggered it; a message that fails is
 * kept in the outbox and tried again.
 */
export interface Notifier {
  smsConfigured(): boolean;
  emailConfigured?(): boolean;
  sendSms(toE164: string, text: string, opts?: SendOptions): Promise<void>;
  sendEmail(to: string, subject: string, text: string, opts?: SendOptions): Promise<void>;
  /** One attempt that is not queued, with the answer. */
  sendNow?(channel: 'SMS' | 'EMAIL', to: string, subject: string, text: string): Promise<boolean>;
}

/** For messages that are worthless later, such as one-time codes. */
export interface SendOptions {
  expiresAt?: Date;
  purpose?: string;
}

/** The provider refuses this message or address; sending it again is useless. */
export class DeliveryRejected extends Error {}
const refused = (status: number) => status === 400 || status === 404 || status === 422;

export function createGatewaySms(url: string, token: string, sender: string | undefined, fetchImpl: typeof fetch = fetch) {
  return async (to: string, text: string): Promise<void> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ to, text, ...(sender ? { sender } : {}) }),
        signal: controller.signal,
      });
      if (!res.ok) throw new (refused(res.status) ? DeliveryRejected : Error)(`SMS gateway answered ${res.status}`);
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Africa's Talking bulk SMS (works in Ethiopia through their Ethiopian routes; check your account's sender ID rules).
 * Docs: POST {base}/version1/messaging, header `apiKey`, form fields username/to/message/from. The HTTP status can be 201
 * even when a recipient is rejected, so the per-recipient statusCode is checked too (100-102 mean accepted).
 */
export function createAfricasTalkingSms(
  username: string,
  apiKey: string,
  sender: string | undefined,
  sandbox = false,
  fetchImpl: typeof fetch = fetch,
  baseUrl?: string,
) {
  const url = `${baseUrl ?? (sandbox ? 'https://api.sandbox.africastalking.com' : 'https://api.africastalking.com')}/version1/messaging`;
  return async (to: string, text: string): Promise<void> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const form = new URLSearchParams({ username, to, message: text });
      if (sender) form.set('from', sender);
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { apiKey, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`Africa's Talking answered ${res.status}`);
      const data = (await res.json().catch(() => null)) as { SMSMessageData?: { Recipients?: { statusCode?: number; status?: string }[] } } | null;
      const bad = data?.SMSMessageData?.Recipients?.find((r) => r.statusCode !== undefined && (r.statusCode < 100 || r.statusCode > 102));
      // 403 invalid number, 404 unsupported number, 406 blacklisted: the same message would be refused again.
      if (bad) throw new ([403, 404, 406].includes(bad.statusCode!) ? DeliveryRejected : Error)(`Africa's Talking rejected the message: ${bad.status ?? bad.statusCode}`);
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Resend transactional email (https://resend.com/docs/api-reference/emails/send-email). */
export function createResendEmail(apiKey: string, from: string, fetchImpl: typeof fetch = fetch, baseUrl = 'https://api.resend.com') {
  return async (to: string, subject: string, text: string): Promise<void> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetchImpl(`${baseUrl}/emails`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ from, to: [to], subject, text }),
        signal: controller.signal,
      });
      if (!res.ok) throw new (refused(res.status) ? DeliveryRejected : Error)(`Email provider answered ${res.status}`);
    } finally {
      clearTimeout(timer);
    }
  };
}

export const consoleNotifier: Notifier = {
  smsConfigured: () => false,
  async sendSms(to, text) {
    logger.info({ to, text }, '[dev] SMS not sent (no gateway configured)');
    await recordDelivery('SMS', to, 'NOT_SENT');
  },
  async sendEmail(to, subject, text) {
    logger.info({ to, subject, text }, '[dev] email not sent (no provider configured)');
    await recordDelivery('EMAIL', to, 'NOT_SENT', { subject });
  },
};

export function createNotifier(
  sms?: (to: string, text: string) => Promise<void>,
  email?: (to: string, subject: string, text: string) => Promise<void>,
  /** Without a queue each message gets one attempt. */
  queue?: Outbox,
): Notifier {
  async function attempt(channel: 'SMS' | 'EMAIL', to: string, send: () => Promise<void>, subject?: string): Promise<TransportResult> {
    try {
      await send();
      await recordDelivery(channel, to, 'SENT', { subject });
      return 'sent';
    } catch (err) {
      logger.warn({ err: String(err) }, `${channel === 'SMS' ? 'SMS' : 'Email'} delivery failed`);
      await recordDelivery(channel, to, 'FAILED', { subject, error: String(err) });
      return err instanceof DeliveryRejected ? 'rejected' : 'failed';
    }
  }
  const trySms = (to: string, text: string) => attempt('SMS', to, () => sms!(to, text));
  const tryEmail = (to: string, subject: string, text: string) => attempt('EMAIL', to, () => email!(to, subject, text), subject);
  if (sms) queue?.register('SMS', (m) => trySms(m.recipient, m.body));
  if (email) queue?.register('EMAIL', (m) => tryEmail(m.recipient, m.subject ?? '', m.body));
  return {
    smsConfigured: () => !!sms,
    emailConfigured: () => !!email,
    async sendSms(to, text, opts) {
      if (!sms) return consoleNotifier.sendSms(to, text);
      if (queue) await queue.deliver({ channel: 'SMS', recipient: to, body: text, ...opts });
      else await trySms(to, text);
    },
    async sendEmail(to, subject, text, opts) {
      if (!email) return consoleNotifier.sendEmail(to, subject, text);
      if (queue) await queue.deliver({ channel: 'EMAIL', recipient: to, subject, body: text, ...opts });
      else await tryEmail(to, subject, text);
    },
    async sendNow(channel, to, subject, text) {
      if (channel === 'SMS') return !!sms && (await trySms(to, text)) === 'sent';
      return !!email && (await tryEmail(to, subject, text)) === 'sent';
    },
  };
}

/** Picks the SMS and email providers from the environment. Anything not configured falls back to logging only. */
function notifierFromEnv(): Notifier {
  const sms =
    env.AT_USERNAME && env.AT_API_KEY
      ? createAfricasTalkingSms(env.AT_USERNAME, env.AT_API_KEY, env.SMS_SENDER_ID, env.AT_SANDBOX)
      : env.SMS_GATEWAY_URL && env.SMS_GATEWAY_TOKEN
        ? createGatewaySms(env.SMS_GATEWAY_URL, env.SMS_GATEWAY_TOKEN, env.SMS_SENDER_ID)
        : undefined;
  const email = env.RESEND_API_KEY && env.EMAIL_FROM ? createResendEmail(env.RESEND_API_KEY, env.EMAIL_FROM) : undefined;
  return sms || email ? createNotifier(sms, email, outbox) : consoleNotifier;
}

export let notifier: Notifier = notifierFromEnv();
export function setNotifier(n: Notifier) {
  notifier = n;
}
