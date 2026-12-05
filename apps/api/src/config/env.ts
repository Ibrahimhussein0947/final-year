import path from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

// dotenv never overrides variables that are already set, so load the more specific file first.
const root = path.resolve(__dirname, '../..');
if (process.env.NODE_ENV === 'test') loadDotenv({ path: path.join(root, '.env.test') });
loadDotenv({ path: path.join(root, '.env') });

const bool = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  DATABASE_URL: z.string().min(1),
  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
  ACCESS_TTL_MIN: z.coerce.number().int().positive().default(15),
  REFRESH_TTL_DAYS: z.coerce.number().int().positive().default(30),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(12),
  // Uploaded files live here, outside any statically served folder; they are only served through authorized routes.
  UPLOAD_DIR: z.string().default(path.join(root, 'uploads')),
  // Where the self-monitoring keeps notes that cannot go to the database yet.
  HEALTH_DIR: z.string().default(path.join(root, 'var')),
  // Seconds the API may stop responding before the watchdog ends it so it is started again. 0 switches it off.
  // Default: 30 in production, off elsewhere (a debugger pause would look like a freeze).
  WATCHDOG_TIMEOUT_S: z.coerce.number().int().refine((n) => n === 0 || (n >= 5 && n <= 600), '0, or 5 to 600').optional(),
  // Self-monitoring limits. Free space wanted where uploads are kept; how old the newest backup may be (only checked when
  // BACKUP_DIR is set); and memory use at which the API restarts itself (0 = never; needs a process manager that restarts it).
  DISK_MIN_FREE_MB: z.coerce.number().int().min(0).default(500),
  // Where to tell a person about a fault that is still open after ALERT_AFTER_MINUTES. Either, both or neither.
  ALERT_EMAIL: z.string().email().optional(),
  ALERT_TELEGRAM_CHAT_ID: z.string().regex(/^(-?\d+|@\w+)$/, 'use a chat id or @channelname').optional(),
  ALERT_AFTER_MINUTES: z.coerce.number().int().min(1).max(1440).default(5),
  // Shown in fault reports, e.g. the commit that was deployed.
  APP_VERSION: z.string().max(60).optional(),
  BACKUP_DIR: z.string().min(1).optional(),
  BACKUP_MAX_AGE_HOURS: z.coerce.number().int().min(1).default(48),
  MEMORY_LIMIT_MB: z.coerce.number().int().refine((n) => n === 0 || n >= 128, '0, or at least 128').default(0),
  // Optional SMS gateway (a generic JSON HTTP API). Unset = SMS is never sent; everything else works.
  SMS_GATEWAY_URL: z.string().url().optional(),
  SMS_GATEWAY_TOKEN: z.string().min(8).optional(),
  SMS_SENDER_ID: z.string().max(11).optional(),
  // Optional Africa's Talking SMS (takes priority over the generic gateway when both are set). AT_SANDBOX=true uses their test servers.
  AT_USERNAME: z.string().min(1).optional(),
  AT_API_KEY: z.string().min(8).optional(),
  AT_SANDBOX: bool.default(false),
  // Optional transactional email through Resend. EMAIL_FROM must be an address on a domain verified at Resend.
  RESEND_API_KEY: z.string().min(8).optional(),
  EMAIL_FROM: z.string().min(3).max(200).optional(),
  // Optional Telegram bot for alerts. Needs the bot token from @BotFather, its username, and a secret you invent that
  // Telegram sends back with every webhook call (see src/scripts/telegram-webhook.ts). Unset = Telegram alerts are off.
  TELEGRAM_BOT_TOKEN: z.string().min(20).optional(),
  TELEGRAM_BOT_USERNAME: z.string().regex(/^[A-Za-z0-9_]{3,64}$/, 'bot username without the @').optional(),
  TELEGRAM_WEBHOOK_SECRET: z.string().regex(/^[A-Za-z0-9_-]{16,256}$/, 'use 16 to 256 letters, digits, _ or -').optional(),
  // Optional public Telegram channel that new jobs from verified organizations are posted to ("@name" or the numeric id).
  // The bot above must be an administrator of the channel, and PUBLIC_URL must be set.
  TELEGRAM_CHANNEL_ID: z.string().regex(/^(@[A-Za-z0-9_]{4,64}|-100d{5,20})$/, 'use @channelname or the -100... id').optional(),
  // Only for hosts such as Fly.io behind Netlify (see middleware/clientIp.ts): the header the platform sets to the
  // connecting address, and the secret the front proxy signs its requests with. Unset behind Nginx.
  CLIENT_IP_HEADER: z.string().regex(/^[a-z0-9-]{1,64}$/, 'a header name in lower case').optional(),
  PROXY_SIGNING_SECRET: z.string().min(32).optional(),
  // The public address of the website (used for links inside alerts). Optional.
  PUBLIC_URL: z.string().url().optional(),
  // Optional ClamAV daemon for scanning uploads. Unset = no scanning. CLAMAV_REQUIRED=true refuses uploads when it cannot be reached.
  CLAMAV_HOST: z.string().min(1).optional(),
  CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  CLAMAV_REQUIRED: bool.default(false),
  // Optional Python AI service. Unset = semantic matching is off and everything uses the rule-based score.
  AI_SERVICE_URL: z.string().url().optional(),
  AI_SERVICE_TOKEN: z.string().min(24).optional(),
  // Optional video meeting service for video interviews (for example a self-hosted Jitsi Meet). The platform only builds
  // an unguessable room link on this address; it never sends audio or video itself. Unset = employers paste their own link.
  VIDEO_BASE_URL: z.string().url().refine((u) => u.startsWith('https://'), 'VIDEO_BASE_URL must start with https://').optional(),
  // When true, jobs from unverified organizations wait for admin approval instead of going live immediately.
  REVIEW_UNVERIFIED_JOBS: bool.default(false),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  COOKIE_SECURE: bool.optional(),
  // Dev only: return OTP codes in the API response because no SMS/email provider is configured.
  EXPOSE_DEV_OTP: bool.default(false),
});

// An empty value (e.g. `AI_SERVICE_URL=` in a compose file) means "not set", not an invalid URL.
const cleaned = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== ''));
const parsed = schema.safeParse(cleaned);
if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = {
  ...parsed.data,
  reviewUnverifiedJobs: parsed.data.REVIEW_UNVERIFIED_JOBS,
  corsOrigins: parsed.data.CORS_ORIGINS.split(',').map((s) => s.trim()),
  publicUrl: parsed.data.PUBLIC_URL ? parsed.data.PUBLIC_URL.replace(/\/+$/, '') : null,
  videoBaseUrl:parsed.data.VIDEO_BASE_URL ? parsed.data.VIDEO_BASE_URL.replace(/\/+$/, '') : null,
  healthDir: parsed.data.HEALTH_DIR,
  watchdogMs: (parsed.data.WATCHDOG_TIMEOUT_S ?? (parsed.data.NODE_ENV === 'production' ? 30 : 0)) * 1000,
  isProd: parsed.data.NODE_ENV === 'production',
  isTest: parsed.data.NODE_ENV === 'test',
  cookieSecure: parsed.data.COOKIE_SECURE ?? parsed.data.NODE_ENV === 'production',
  // Never expose codes in production, whatever the flag says.
  exposeDevOtp: parsed.data.EXPOSE_DEV_OTP && parsed.data.NODE_ENV !== 'production',
};
