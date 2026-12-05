import { Router } from 'express';
import { z } from 'zod';
import { audit } from '../../lib/audit';
import { badRequest, conflict, notFound } from '../../lib/errors';
import { prisma } from '../../lib/prisma';
import { enforceAdminLevel } from '../../middleware/adminLevel';
import { requireAuth, requireRole } from '../../middleware/auth';
import { validateBody } from '../../middleware/common';
import { outbox } from '../notifications/outbox';
import { alertChannels } from './alerts';
import { errorGroups } from './errorGroups';
import { incidents } from './incidents';
import { jobMonitor } from './jobs';
import { probeRunner } from './probes';
import { recentIncidents } from './store';

const listSchema = z.object({ status: z.enum(['OPEN', 'RESOLVED']).optional() });
const resolveSchema = z.object({ note: z.string().trim().min(3).max(300) }).strict();

/** Incidents, checks and background jobs. Read-only administrators and moderators can look but not act. */
export function adminHealthRouter() {
  const router = Router();
  router.use(requireAuth, requireRole('ADMIN'), enforceAdminLevel);

  const overview = async (status?: 'OPEN' | 'RESOLVED') => ({
    items: await recentIncidents(status),
    checks: probeRunner().status(),
    jobs: jobMonitor.status(),
    waitingToBeWritten: incidents.waiting(),
    queue: await outbox.summary(),
    alerts: alertChannels(),
  });

  router.get('/', async (req, res) => {
    res.json(await overview(listSchema.parse(req.query).status));
  });

  /** A fault in the code, in a form that can be handed to the AI fix workflow. */
  router.get('/:id/report', async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    const i = id.success ? await prisma.incident.findUnique({ where: { id: id.data } }) : null;
    if (!i) throw notFound('Incident not found');
    // Browser reports can be made up by anyone, so they are not offered.
    if (i.kind !== 'code' && i.kind !== 'crash') throw badRequest('Only faults in the server code have a report');
    res.json({ format: 'ethiotalent-fault-report/1', incident: i.id, title: i.title, error: i.detail ?? '', occurrences: i.count, firstSeen: i.firstSeenAt, lastSeen: i.lastSeenAt });
  });

  router.post('/check', async (_req, res) => {
    await probeRunner().runAll();
    await jobMonitor.checkOverdue();
    await incidents.flush();
    res.json(await overview());
  });

  router.post('/:id/resolve', validateBody(resolveSchema), async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    const found = id.success ? await prisma.incident.findUnique({ where: { id: id.data } }) : null;
    if (!found) throw notFound('Incident not found');
    if (found.status !== 'OPEN') throw conflict('This incident is already resolved');
    await incidents.resolve(found.fingerprint, `Closed by an administrator: ${req.body.note}`);
    // If the fault is still there, it is raised again.
    probeRunner().forget(found.fingerprint);
    errorGroups.forget(found.fingerprint);
    if (found.kind === 'job') jobMonitor.forget(found.source);
    await audit(req, req.user!.id, 'admin.incident_resolved', 'Incident', found.id, { note: req.body.note });
    res.json({ resolved: true });
  });

  return router;
}
