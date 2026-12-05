import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import type { IncidentKind, IncidentOp, IncidentStore } from './incidents';

/** One open incident per fingerprint (enforced by a partial unique index); repeats are counted on it. */
export const prismaIncidentStore: IncidentStore = {
  async apply(op: IncidentOp) {
    const at = new Date(op.at);
    const open = () => prisma.incident.findFirst({ where: { fingerprint: op.fingerprint, status: 'OPEN' }, select: { id: true } });

    if (op.type === 'report') {
      const bump = (id: string) => prisma.incident.update({ where: { id }, data: { count: { increment: op.times ?? 1 }, lastSeenAt: at, detail: op.detail } });
      const found = await open();
      if (found) return void (await bump(found.id));
      try {
        await prisma.incident.create({ data: { fingerprint: op.fingerprint, kind: op.kind, source: op.source, title: op.title.slice(0, 200), detail: op.detail, count: op.times ?? 1, firstSeenAt: at, lastSeenAt: at } });
      } catch (err) {
        // Another writer opened it between the two queries.
        if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
        const raced = await open();
        if (raced) await bump(raced.id);
      }
      return;
    }

    const found = await open();
    if (!found) return; // nothing open: there is nothing to act on or resolve
    if (op.type === 'action') {
      await prisma.incidentAction.create({ data: { incidentId: found.id, action: op.action, outcome: op.outcome, detail: op.detail, createdAt: at } });
      return;
    }
    await prisma.$transaction([
      prisma.incident.update({ where: { id: found.id }, data: { status: 'RESOLVED', resolvedAt: at } }),
      prisma.incidentAction.create({ data: { incidentId: found.id, action: 'resolved', outcome: 'ok', detail: op.note, createdAt: at } }),
    ]);
  },
};

export const openFingerprints = async (kinds: IncidentKind[]) =>
  (await prisma.incident.findMany({ where: { status: 'OPEN', kind: { in: kinds } }, select: { fingerprint: true } })).map((i) => i.fingerprint);

export const recentIncidents = (status?: 'OPEN' | 'RESOLVED') =>
  prisma.incident.findMany({
    where: status ? { status } : {},
    orderBy: [{ status: 'asc' }, { lastSeenAt: 'desc' }],
    take: 100,
    include: { actions: { orderBy: { createdAt: 'desc' }, take: 20, select: { action: true, outcome: true, detail: true, createdAt: true } } },
  });
