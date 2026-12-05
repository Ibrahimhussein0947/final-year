import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/primitives';
import { api, ApiError } from '@/lib/api';
import type { CandidateView } from '@/lib/applications';

/** The employer marks one applicant on the job's own criteria; the match score above includes the marks. */
export function OwnMarks({ view, onError }: { view: CandidateView; onError: (m: string | null) => void }) {
  const qc = useQueryClient();
  const list = view.ownCriteria ?? [];
  const [typed, setTyped] = useState<Record<string, string>>({});
  const text = (c: (typeof list)[number]) => typed[c.id] ?? (c.mark === null ? '' : String(c.mark));
  const invalid = (c: (typeof list)[number]) => text(c) !== '' && !(Number(text(c)) >= 0 && Number(text(c)) <= c.points);

  const save = useMutation({
    mutationFn: () =>
      api<CandidateView>(`/applications/${view.application.id}/marks`, {
        method: 'PUT',
        body: { marks: Object.fromEntries(list.map((c) => [c.id, text(c) === '' ? null : Number(text(c))])) },
      }),
    onSuccess: async () => {
      onError(null);
      await Promise.all(['candidate', 'job-applicants', 'compare'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
      setTyped({});
    },
    onError: (e) => onError(e instanceof ApiError ? e.message : 'Could not reach the server'),
  });

  if (!list.length) return null;
  return (
    <Card className="p-5">
      <h3 className="font-semibold">Your own criteria</h3>
      <p className="mt-1 text-sm text-muted">Mark this applicant. Leave a box empty if you have not judged it yet. Applicants do not see these marks on screen.</p>
      <form className="mt-3" onSubmit={(e) => { e.preventDefault(); if (!list.some(invalid)) save.mutate(); }}>
        <ul className="divide-y divide-border">
          {list.map((c) => (
            <li key={c.id} className="py-2 text-sm">
              <label className="flex flex-wrap items-center justify-between gap-2">
                <span>{c.label}</span>
                <span className="flex items-center gap-2">
                  <input
                    inputMode="decimal"
                    aria-label={`Mark for ${c.label}`}
                    aria-invalid={invalid(c)}
                    disabled={!view.canMark}
                    className="h-10 w-20 rounded-lg border border-border bg-surface px-3 text-right disabled:opacity-60"
                    value={text(c)}
                    onChange={(e) => setTyped({ ...typed, [c.id]: e.target.value.replace(/[^0-9.]/g, '') })}
                  />
                  <span className="text-muted">of {c.points}</span>
                </span>
              </label>
              {invalid(c) && <p className="mt-1 text-right text-danger">Enter a number from 0 to {c.points}.</p>}
            </li>
          ))}
        </ul>
        {view.canMark
          ? <Button type="submit" variant="accent" size="sm" className="mt-3" loading={save.isPending} disabled={list.some(invalid)}>Save marks</Button>
          : <p className="mt-3 text-sm text-muted">This application is decided or withdrawn, so its marks are closed.</p>}
      </form>
    </Card>
  );
}
