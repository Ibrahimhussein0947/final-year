import type { Request } from 'express';
import { prisma } from '../lib/prisma';
import { forbidden } from '../lib/errors';

/**
 * Administrator levels. FULL may do everything. AUDITOR may only read. MODERATOR may read and act on reports,
 * job reviews and verifications, but cannot read the data exports or the administrator list.
 *
 * Every router that serves administrator routes must run this after requireRole('ADMIN'). Paths are compared relative
 * to where the router is mounted, so a router mounted anywhere other than /admin gives a moderator read access only.
 */
const MODERATOR_WRITE = ['/moderation', '/verifications', '/jobs', '/support'];
const MODERATOR_NO_READ = ['/export', '/admins', '/backups'];

export async function enforceAdminLevel(req: Request, _res: unknown, next: () => void) {
  const u = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { adminLevel: true } });
  const level = u?.adminLevel ?? 'FULL';
  const read = req.method === 'GET' || req.method === 'HEAD';
  const under = (prefixes: string[]) => prefixes.some((p) => req.path === p || req.path.startsWith(`${p}/`));
  if (level === 'AUDITOR' && !read) throw forbidden('Your administrator level is read only');
  if (level === 'MODERATOR' && (read ? under(MODERATOR_NO_READ) : !under(MODERATOR_WRITE))) throw forbidden('Your administrator level does not include this');
  next();
}
