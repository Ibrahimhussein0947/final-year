import { z } from 'zod';
import { SCORING_KEYS, type JobScoring, type ScoringKey } from './types';

const points = z.number().int().min(0).max(100);
const own = z.object({ id: z.string().regex(/^[A-Za-z0-9-]{1,40}$/), label: z.string().trim().min(2).max(80), points }).strict();
export const MAX_OWN_CRITERIA = 10;

/** An employer's own scoring for one job: whole points that add up to exactly 100. */
export const scoringSchema = z
  .object({
    points: z.object(Object.fromEntries(SCORING_KEYS.map((k) => [k, points])) as Record<ScoringKey, typeof points>).strict(),
    requirements: z.record(z.string().uuid(), points).default({}),
    custom: z.array(own).max(MAX_OWN_CRITERIA)
      .refine((l) => new Set(l.map((c) => c.id)).size === l.length && new Set(l.map((c) => c.label.toLowerCase())).size === l.length, { message: 'Each of your own criteria needs a different name' })
      .default([]),
  })
  .strict()
  .refine((s) => total(s) === 100, { message: 'The points must add up to exactly 100' });

export const total = (s: JobScoring) =>
  [...Object.values(s.points), ...Object.values(s.requirements), ...(s.custom ?? []).map((c) => c.points)].reduce((a, b) => a + b, 0);

/** What is stored on an application: the mark given, what it was out of, and the criterion's name at that moment. */
const storedMarks = z.record(z.string(), z.object({ mark: z.number().min(0), outOf: z.number().positive(), label: z.string() }));
export type StoredMarks = z.infer<typeof storedMarks>;
export const readMarks = (raw: unknown): StoredMarks => {
  const r = storedMarks.safeParse(raw);
  return r.success ? r.data : {};
};

/** Marks as shares for the job's current criteria. A mark given under another name no longer counts: it judged something else. */
export function markShares(s: JobScoring, raw: unknown): Record<string, number> {
  const marks = readMarks(raw);
  return Object.fromEntries(
    (s.custom ?? []).flatMap((c) => {
      const m = marks[c.id];
      return m && m.label.toLowerCase() === c.label.toLowerCase() ? [[c.id, Math.min(1, m.mark / m.outOf)]] : [];
    }),
  );
}

/** Stored scoring, or null (the standard weights) when there is none or it cannot be read. */
export function readScoring(raw: unknown): JobScoring | null {
  const r = scoringSchema.safeParse(raw);
  return r.success ? r.data : null;
}

/** Points can only be given to something the job actually states, otherwise nobody could ever earn them. */
export function scoringProblems(s: JobScoring, job: { skillCount: number; requiredEducationLevel: string | null; criterionIds: string[] }): string[] {
  const out: string[] = [];
  if (s.points.skills > 0 && job.skillCount === 0) out.push('Add the skills the job needs, or give skills 0 points');
  if (s.points.qualification > 0 && !job.requiredEducationLevel) out.push('Choose a minimum qualification, or give education level 0 points');
  if (Object.entries(s.requirements).some(([id, p]) => p > 0 && !job.criterionIds.includes(id))) out.push('Points are given to a sector requirement the job no longer lists');
  return out;
}
