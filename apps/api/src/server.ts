import http from 'node:http';
import { env } from './config/env';
import { createApp } from './app';
import { logger } from './lib/logger';
import { prisma } from './lib/prisma';
import { attachRealtime, closeRealtime } from './realtime';
import { startReminderLoop } from './modules/applications/interviews';
import { startOfferLoop } from './modules/offers/service';
import { startJobCloseLoop } from './modules/hiring/availability';
import { startNudgeLoop } from './modules/notifications/reminders';
import { startChannelLoop } from './modules/notifications/channel';
import { startOutboxLoop } from './modules/notifications/outbox';
import { installCrashHandlers, startSelfMonitoring } from './modules/health/runtime';
import { useRestart } from './modules/health/probes';

installCrashHandlers();

const app = createApp();
const server = http.createServer(app);
attachRealtime(server);
server.listen(env.PORT, () => logger.info(`API listening on http://localhost:${env.PORT}`));
startReminderLoop();
startOfferLoop();
startJobCloseLoop();
startNudgeLoop();
startChannelLoop();
startOutboxLoop();
// Exit code 1, so that whatever runs the server starts it again.
useRestart(() => void shutdown(1));
const stopMonitoring = startSelfMonitoring();

async function shutdown(code = 0) {
  // Open connections must not keep a restart waiting for ever.
  if (code) setTimeout(() => process.exit(code), 10_000).unref();
  await stopMonitoring();
  await closeRealtime();
  server.close();
  await prisma.$disconnect();
  process.exit(code);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
