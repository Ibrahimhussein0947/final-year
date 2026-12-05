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
import { installCrashHandlers, startSelfMonitoring } from './modules/health/runtime';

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
const stopMonitoring = startSelfMonitoring();

async function shutdown() {
  await stopMonitoring();
  await closeRealtime();
  server.close();
  await prisma.$disconnect();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
