import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { validateBody } from '../../middleware/common';
import { prisma } from '../../lib/prisma';
import { errorGroups, type createErrorGroups } from './errorGroups';
import { mask, type SafeError } from './sanitize';

/**
 * Errors reported by people's browsers. Anyone can send anything here, so little of it is kept, the number of open
 * browser incidents is capped, and these reports are never offered to the AI that proposes code fixes.
 */
const MAX_OPEN = 10;

const schema = z.object({
  name: z.string().regex(/^[A-Za-z]{1,40}$/),
  message: z.string().max(500),
  stack: z.string().max(4000).optional(),
  page: z.string().max(200),
}).strict();

/** Only "file.js:line:column" from our own built files; function names and addresses are dropped. */
const frames = (stack: string) => (stack.match(/\/(?:assets|src)\/[\w.-]+(?:\/[\w.-]+)*\.(?:js|ts|tsx):\d+:\d+/g) ?? []).slice(0, 6).map((f) => `at ${f.slice(1)}`);

const pagePattern = (page: string) => {
  const path = page.split(/[?#]/)[0];
  const parts = path.split('/').slice(0, 5).map((p) => (/^[a-z-]{0,30}$/.test(p) ? p : ':id'));
  return `page ${parts.join('/') || '/'}`;
};

export function clientErrorRouter(opts: { groups?: ReturnType<typeof createErrorGroups>; limit?: number } = {}) {
  const groups = opts.groups ?? errorGroups;
  const router = Router();
  const limiter = rateLimit({ windowMs: 15 * 60_000, limit: opts.limit ?? 20, standardHeaders: true, legacyHeaders: false, message: { error: { code: 'RATE_LIMITED', message: 'Too many reports' } } });
  router.post('/', limiter, validateBody(schema), async (req, res) => {
    const body = req.body as z.infer<typeof schema>;
    res.status(202).json({ received: true });
    if ((await prisma.incident.count({ where: { kind: 'browser', status: 'OPEN' } })) >= MAX_OPEN) return;
    const error: SafeError = { name: body.name, message: mask(body.message.split('\n')[0]).slice(0, 200), frames: frames(body.stack ?? '') };
    await groups.record({ kind: 'browser', error, where: pagePattern(body.page) });
  });
  return router;
}
