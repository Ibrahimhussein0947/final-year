import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import pinoHttp from 'pino-http';
import { env } from './config/env';
import { logger } from './lib/logger';
import { clientIp } from './middleware/clientIp';
import { errorHandler, notFoundHandler } from './middleware/common';
import { authRouter } from './modules/auth/routes';
import { taxonomyRouter } from './modules/taxonomy/routes';
import { criteriaRouter } from './modules/criteria/routes';
import { talentRouter } from './modules/talent/routes';
import { organizationTypesRouter } from './modules/hiring/directory';
import { workersRouter } from './modules/workers/routes';
import { employersRouter } from './modules/employers/routes';
import { filesRouter } from './modules/files/routes';
import { jobsRouter } from './modules/jobs/routes';
import { marketplaceRouter } from './modules/marketplace/routes';
import { interviewsRouter } from './modules/applications/interviews';
import { trainingAdminRouter, trainingRouter } from './modules/training/routes';
import { savedSearchesRouter } from './modules/jobs/savedSearches';
import { applicationsRouter } from './modules/applications/routes';
import { matchingRouter } from './modules/matching/routes';
import { analysisRouter } from './modules/analysis/routes';
import { reviewRouter } from './modules/review/routes';
import { messagingRouter } from './modules/messaging/routes';
import { trustRouter } from './modules/trust/routes';
import { documentsRouter } from './modules/documents/routes';
import { reviewsRouter } from './modules/reviews/routes';
import { offersRouter } from './modules/offers/routes';
import { hiringRouter } from './modules/hiring/routes';
import { skillTestsAdminRouter, skillTestsRouter } from './modules/skilltests/routes';
import { verificationRouter } from './modules/verification/routes';
import { contactRouter } from './modules/admin/operations';
import { adminRouter } from './modules/admin/routes';
import { siteRouter } from './modules/admin/manage';
import { maintenanceGuard, useSettingsStore, type SettingsStore } from './modules/admin/settings';
import { notificationsRouter } from './modules/notifications/routes';
import { telegramWebhookRouter } from './modules/notifications/telegram';
import { mountHealth } from './modules/health/checks';
import { clientErrorRouter } from './modules/health/clientErrors';
import { adminHealthRouter } from './modules/health/adminRoutes';

export function createApp(opts: { authRateLimitMax?: number; settings?: SettingsStore } = {}) {
  if (opts.settings) useSettingsStore(opts.settings); // tests pass an in-memory store so they never change shared settings
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // behind Nginx in production
  if (env.CLIENT_IP_HEADER || env.PROXY_SIGNING_SECRET) app.use(clientIp({ header: env.CLIENT_IP_HEADER, signingSecret: env.PROXY_SIGNING_SECRET }));

  app.use(pinoHttp({ logger, autoLogging: !env.isTest }));
  app.use(helmet());
  app.use(
    cors({
      origin: env.corsOrigins,
      credentials: true,
      allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Protection'],
    }),
  );
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());
  app.use(maintenanceGuard());

  mountHealth(app); // /health, /health/live, /health/ready

  app.use('/api/v1/auth', authRouter({ rateLimitMax: opts.authRateLimitMax }));
  app.use('/api/v1', taxonomyRouter());
  app.use('/api/v1', criteriaRouter());
  app.use('/api/v1', talentRouter());
  app.use('/api/v1', organizationTypesRouter());
  app.use('/api/v1/workers', workersRouter());
  app.use('/api/v1/employers', employersRouter());
  app.use('/api/v1/files', filesRouter());
  app.use('/api/v1/interviews', interviewsRouter());
  app.use('/api/v1/saved-searches', savedSearchesRouter());
  app.use('/api/v1/jobs', jobsRouter());
  app.use('/api/v1/services', marketplaceRouter());
  app.use('/api/v1', applicationsRouter());
  app.use('/api/v1', matchingRouter());
  app.use('/api/v1', analysisRouter());
  app.use('/api/v1', reviewRouter());
  app.use('/api/v1', messagingRouter());
  app.use('/api/v1', trustRouter());
  app.use('/api/v1', documentsRouter());
  app.use('/api/v1', reviewsRouter());
  app.use('/api/v1', offersRouter());
  app.use('/api/v1', hiringRouter());
  app.use('/api/v1', skillTestsRouter());
  app.use('/api/v1/admin/skill-tests', skillTestsAdminRouter());
  app.use('/api/v1', verificationRouter());
  app.use('/api/v1/admin/training', trainingAdminRouter());
  app.use('/api/v1/training', trainingRouter());
  app.use('/api/v1/admin/incidents', adminHealthRouter());
  app.use('/api/v1/admin', adminRouter());
  app.use('/api/v1', siteRouter());
  app.use('/api/v1', contactRouter());
  app.use('/api/v1/notifications', notificationsRouter());
  app.use('/api/v1/telegram', telegramWebhookRouter());
  app.use('/api/v1/client-errors', clientErrorRouter());

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
