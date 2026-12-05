import { Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { cn } from '@/lib/cn';
import { defsForCategory, useCriteriaDefs, useLabel, type JobRequirement } from '@/lib/criteria';
import { SCORING_KEYS, SCORING_LABEL, type JobScoring, type ScoringKey } from '@/lib/matching';

const none: Record<ScoringKey, number> = { skills: 0, experience: 0, qualification: 0, gpa: 0, location: 0, availability: 0, preferences: 0 };
const START: Record<ScoringKey, number> = { ...none, skills: 35, experience: 20, qualification: 10, location: 15, availability: 10, preferences: 10 };
const PRESETS: { label: string; points: Record<ScoringKey, number> }[] = [
  { label: 'Balanced', points: START },
  { label: 'GPA first', points: { ...none, gpa: 40, qualification: 20, skills: 20, experience: 10, availability: 10 } },
  { label: 'Experience first', points: { ...none, experience: 45, skills: 30, location: 10, availability: 10, qualification: 5 } },
  { label: 'Skills first', points: { ...none, skills: 60, experience: 20, location: 10, availability: 10 } },
];

const MAX_OWN = 10;

export const scoringTotal = (s: JobScoring) =>
  [...Object.values(s.points), ...Object.values(s.requirements), ...(s.custom ?? []).map((c) => c.points)].reduce((a, b) => a + b, 0);

/** What gets saved: points only for the requirements the job still lists, and no untouched empty rows. */
export const scoringFor = (s: JobScoring | null, requirements: JobRequirement[]): JobScoring | null =>
  s && {
    points: s.points,
    requirements: Object.fromEntries(requirements.flatMap((r) => (s.requirements[r.criterionId] ? [[r.criterionId, s.requirements[r.criterionId]]] : []))),
    custom: (s.custom ?? []).map((c) => ({ ...c, label: c.label.trim() })).filter((c) => c.label || c.points),
  };

function PointsInput({ label, value, onChange }: { label: string; value: number; onChange: (n: number) => void }) {
  return (
    <input
      inputMode="numeric"
      aria-label={`Points for ${label}`}
      className="h-10 w-20 shrink-0 rounded-lg border border-border bg-surface px-3 text-right"
      value={String(value)}
      onFocus={(e) => e.target.select()}
      onChange={(e) => onChange(Math.min(100, Number(e.target.value.replace(/\D/g, '')) || 0))}
    />
  );
}

function Points({ label, value, onChange }: { label: string; value: number; onChange: (n: number) => void }) {
  return (
    <label className="flex items-center justify-between gap-3 py-1.5 text-sm">
      <span>{label}</span>
      <PointsInput label={label} value={value} onChange={onChange} />
    </label>
  );
}

/** The employer decides how much each requirement counts, in points that add up to 100. */
export function ScoringEditor({ categoryId, requirements, hasSkills, hasQualification, value, onChange }: { categoryId: string; requirements: JobRequirement[]; /** the job lists skills / a minimum qualification, so points on them can be earned */ hasSkills: boolean; hasQualification: boolean; value: JobScoring | null; onChange: (v: JobScoring | null) => void }) {
  const defs = useCriteriaDefs();
  const label = useLabel();
  const listed = defsForCategory(defs.data, categoryId || null).filter((d) => requirements.some((r) => r.criterionId === d.id));
  const current = scoringFor(value, requirements);
  const total = current ? scoringTotal(current) : 0;
  const own = value?.custom ?? [];
  const setOwn = (custom: NonNullable<JobScoring['custom']>) => value && onChange({ ...value, custom });
  // Presets only move the platform's points; criteria the employer typed stay, at 0, to be given points again.
  const applyPreset = (points: Record<ScoringKey, number>) => onChange({ points, requirements: {}, custom: own.map((c) => ({ ...c, points: 0 })) });

  return (
    <>
      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked ? { points: START, requirements: {} } : null)} />
        Set my own points for this job
      </label>
      {!value && <p className="mt-2 text-sm text-muted">The standard scoring is used. It does not count GPA.</p>}
      {value && current && (
        <div className="mt-4">
          <div className="flex flex-wrap gap-2">
            {PRESETS.map((p) => (
              <button key={p.label} type="button" className="rounded-full border border-border px-3 py-1.5 text-sm hover:border-accent hover:text-accent" onClick={() => applyPreset(p.points)}>{p.label}</button>
            ))}
          </div>
          <div className="mt-3 divide-y divide-border">
            {SCORING_KEYS.map((k) => <Points key={k} label={SCORING_LABEL[k]} value={value.points[k]} onChange={(n) => onChange({ ...value, points: { ...value.points, [k]: n } })} />)}
            {listed.map((d) => <Points key={d.id} label={label(d)} value={value.requirements[d.id] ?? 0} onChange={(n) => onChange({ ...value, requirements: { ...value.requirements, [d.id]: n } })} />)}
          </div>
          <div className="mt-4">
            <h4 className="text-sm font-semibold">Your own criteria</h4>
            <p className="mt-1 text-xs text-muted">Anything else you choose by: an interview, a practical test, a portfolio. You mark each applicant on these yourself, on their application.</p>
            <ul className="mt-2 space-y-2">
              {own.map((c, i) => (
                <li key={c.id} className="flex flex-wrap items-center justify-end gap-2">
                  <input
                    aria-label={`Name of your criterion ${i + 1}`}
                    placeholder="e.g. Interview"
                    maxLength={80}
                    className="h-10 min-w-40 flex-1 rounded-lg border border-border bg-surface px-3 text-sm"
                    value={c.label}
                    onChange={(e) => setOwn(own.map((x) => (x.id === c.id ? { ...x, label: e.target.value } : x)))}
                  />
                  <PointsInput label={c.label || `your criterion ${i + 1}`} value={c.points} onChange={(n) => setOwn(own.map((x) => (x.id === c.id ? { ...x, points: n } : x)))} />
                  <button type="button" aria-label={`Remove ${c.label || `your criterion ${i + 1}`}`} className="grid h-10 w-10 place-items-center rounded-lg text-muted hover:text-danger" onClick={() => setOwn(own.filter((x) => x.id !== c.id))}><Trash2 className="h-4 w-4" aria-hidden /></button>
                </li>
              ))}
            </ul>
            {own.length < MAX_OWN && (
              <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => setOwn([...own, { id: `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, label: '', points: 0 }])}>
                <Plus className="h-4 w-4" aria-hidden />Add your own criterion
              </Button>
            )}
          </div>
          <p role="status" className={cn('mt-2 text-sm font-semibold', total === 100 ? 'text-success' : 'text-danger')}>
            Total: {total} of 100{total < 100 ? ` (${100 - total} still to give)` : total > 100 ? ` (${total - 100} too many)` : ''}
          </p>
          {value.points.skills > 0 && !hasSkills && <p className="mt-1 text-sm text-warning">Add the skills this job needs under “Requirements”, or give skills 0 points.</p>}
          {value.points.qualification > 0 && !hasQualification && <p className="mt-1 text-sm text-warning">Choose a minimum qualification under “Requirements”, or give education level 0 points.</p>}
          <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-muted">
            <li>Applicants can see these points on the job page.</li>
            <li>GPA is scored as a share of its scale (3.5 of 4 earns 87.5% of the GPA points). Grading differs between schools, so give it weight only if the work needs it.</li>
            <li>If someone has not given a thing (for example no GPA), its points are left out of their score, not counted as zero, and the match shows it is based on less information.</li>
            {own.some((c) => c.points > 0) && <li>Your own criteria count only after you mark them. Until then applicants are ranked on the other points.</li>}
            <li>Experience earns full points at your minimum years, or at 5 years if you set no minimum.</li>
            {listed.length === 0 && <li>Tick sector requirements above to give each of them its own points.</li>}
          </ul>
        </div>
      )}
    </>
  );
}
