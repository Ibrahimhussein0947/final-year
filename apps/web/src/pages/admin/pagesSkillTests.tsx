import { useState } from 'react';
import { Alert, Badge, Card, Skeleton, TextField } from '@/components/ui/primitives';
import { Button } from '@/components/ui/Button';
import { useAdminAction, useAdminQuery } from '@/lib/admin';
import { api } from '@/lib/api';
import { useSkillSearch } from '@/lib/profile';
import { blankQuestion, blankTest, problemsWith, toBody, type Draft, type DraftQuestion } from './skillTestDraft';

interface AdminTest {
  id: string; skill: { id: string; name: string }; title: string; description: string | null; passPercent: number; questionsAsked: number; isActive: boolean;
  questions: DraftQuestion[];
}
interface Stats {
  attempts: number; passPercent: number | null; minimum: number;
  questions: { id: string; text: string; asked: number; correctPercent: number | null; skippedPercent: number | null; options: { text: string; right: boolean; chosenPercent: number | null }[]; flags: ('WRONG_OPTION_PREFERRED' | 'HARD' | 'EASY')[] }[];
}

const FLAGS = {
  WRONG_OPTION_PREFERRED: { tone: 'danger', label: 'Check the answer', help: 'More people chose another option than the one marked right.' },
  HARD: { tone: 'warning', label: 'Very hard', help: 'Few people get this right. Check that the wording is clear.' },
  EASY: { tone: 'info', label: 'Very easy', help: 'Almost everyone gets this right, so it tells you little.' },
} as const;

function SkillChooser({ value, onChange }: { value: Draft['skill']; onChange: (s: Draft['skill']) => void }) {
  const [q, setQ] = useState('');
  const found = useSkillSearch(q);
  if (value) {
    return (
      <div className="flex items-center gap-2 sm:col-span-2">
        <span className="text-sm">Skill: <strong>{value.name}</strong></span>
        <Button type="button" size="sm" variant="ghost" onClick={() => onChange(null)}>Change</Button>
      </div>
    );
  }
  return (
    <div className="sm:col-span-2">
      <TextField label="Skill this test is for (type to search)" value={q} onChange={(e) => setQ(e.target.value)} />
      {found.data && found.data.length > 0 && (
        <ul className="mt-1 flex flex-wrap gap-2">
          {found.data.slice(0, 8).map((s) => (
            <li key={s.id}><button type="button" className="rounded-full border border-border px-3 py-1 text-sm hover:bg-surface-2" onClick={() => onChange({ id: s.id, name: s.nameEn })}>+ {s.nameEn}</button></li>
          ))}
        </ul>
      )}
    </div>
  );
}

function QuestionEditor({ q, n, onChange, onRemove }: { q: DraftQuestion; n: number; onChange: (q: DraftQuestion) => void; onRemove: () => void }) {
  const removeOption = (i: number) => onChange({ ...q, options: q.options.filter((_, j) => j !== i), answer: q.answer === i ? 0 : q.answer > i ? q.answer - 1 : q.answer });
  return (
    <fieldset className="rounded-xl border border-border p-3">
      <legend className="px-1 text-sm font-semibold">Question {n}</legend>
      <TextField label={`Question ${n} wording`} value={q.text} maxLength={300} onChange={(e) => onChange({ ...q, text: e.target.value })} />
      <p className="mt-3 text-xs text-muted">Select the circle beside the right answer.</p>
      <div className="mt-1 space-y-2">
        {q.options.map((o, i) => (
          <div key={i} className="flex items-center gap-2">
            <input type="radio" name={`right-${q.id}`} aria-label={`Question ${n}: option ${i + 1} is right`} checked={q.answer === i} onChange={() => onChange({ ...q, answer: i })} />
            <input aria-label={`Question ${n}, option ${i + 1}`} className="min-h-10 w-full rounded-xl border border-border bg-surface px-3 text-sm" value={o} maxLength={120} onChange={(e) => onChange({ ...q, options: q.options.map((x, j) => (j === i ? e.target.value : x)) })} />
            {q.options.length > 2 && <Button type="button" size="sm" variant="ghost" aria-label={`Remove option ${i + 1} of question ${n}`} onClick={() => removeOption(i)}>×</Button>}
          </div>
        ))}
      </div>
      <div className="mt-2 flex gap-2">
        {q.options.length < 5 && <Button type="button" size="sm" variant="outline" onClick={() => onChange({ ...q, options: [...q.options, ''] })}>Add option</Button>}
        <Button type="button" size="sm" variant="ghost" onClick={onRemove}>Remove question {n}</Button>
      </div>
    </fieldset>
  );
}

function TestForm({ initial, id, onDone }: { initial: Draft; id?: string; onDone: () => void }) {
  const [f, setF] = useState(initial);
  const save = useAdminAction(() => (id ? api(`/admin/skill-tests/${id}`, { method: 'PATCH', body: toBody(f, true) }) : api('/admin/skill-tests', { method: 'POST', body: toBody(f, false) })), { invalidate: ['skill-tests'] });
  const problems = problemsWith(f);
  return (
    <form noValidate className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); if (!problems.length) save.mutate(undefined, { onSuccess: onDone }); }}>
      {id ? <p className="text-sm sm:col-span-2">Skill: <strong>{f.skill?.name}</strong></p> : <SkillChooser value={f.skill} onChange={(skill) => setF({ ...f, skill })} />}
      <TextField label="Title" value={f.title} maxLength={100} onChange={(e) => setF({ ...f, title: e.target.value })} />
      <TextField label="Short description (optional)" value={f.description} maxLength={300} onChange={(e) => setF({ ...f, description: e.target.value })} />
      <TextField label="Questions asked each time (3 to 30)" inputMode="numeric" value={f.questionsAsked} onChange={(e) => setF({ ...f, questionsAsked: e.target.value.replace(/\D/g, '') })} />
      <TextField label="Pass mark in percent" inputMode="numeric" value={f.passPercent} onChange={(e) => setF({ ...f, passPercent: e.target.value.replace(/\D/g, '') })} />
      <div className="space-y-3 sm:col-span-2">
        {f.questions.map((q, i) => (
          <QuestionEditor key={q.id} q={q} n={i + 1} onChange={(next) => setF({ ...f, questions: f.questions.map((x) => (x.id === q.id ? next : x)) })} onRemove={() => setF({ ...f, questions: f.questions.filter((x) => x.id !== q.id) })} />
        ))}
        {f.questions.length < 100 && <Button type="button" variant="outline" onClick={() => setF({ ...f, questions: [...f.questions, blankQuestion(f.questions)] })}>Add a question ({f.questions.length} so far)</Button>}
      </div>
      {problems.length > 0 && (
        <ul className="list-disc pl-5 text-sm text-muted sm:col-span-2" aria-label="Still needed">
          {problems.slice(0, 5).map((p) => <li key={p}>{p}</li>)}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
        <Button type="submit" loading={save.isPending} disabled={problems.length > 0}>{id ? 'Save test' : 'Add test'}</Button>
        <Button type="button" variant="ghost" onClick={onDone}>Cancel</Button>
        {save.error && <p role="alert" className="text-sm text-danger">{save.error}</p>}
      </div>
    </form>
  );
}

function Statistics({ id }: { id: string }) {
  const q = useAdminQuery<Stats>(['skill-tests', id, 'stats'], `/skill-tests/${id}/stats`);
  if (q.isLoading) return <Skeleton className="mt-3 h-24" />;
  if (!q.data) return <p role="alert" className="mt-3 text-sm text-danger">Could not load the statistics.</p>;
  const s = q.data;
  // The questions that need attention come first.
  const rank = (x: Stats['questions'][number]) => (x.flags.includes('WRONG_OPTION_PREFERRED') ? 0 : x.flags.includes('HARD') ? 1 : x.correctPercent === null ? 3 : 2);
  const questions = [...s.questions].sort((a, b) => rank(a) - rank(b) || (a.correctPercent ?? 101) - (b.correctPercent ?? 101));
  return (
    <div className="mt-3 border-t border-border pt-3">
      <p className="text-sm">{s.attempts} finished {s.attempts === 1 ? 'attempt' : 'attempts'}{s.passPercent === null ? '' : `, ${s.passPercent}% passed`}.</p>
      <p className="text-xs text-muted">Percentages appear once a question has been asked {s.minimum} times. Answers given before a question was last edited are not counted.</p>
      <ul className="mt-2 space-y-2">
        {questions.map((x) => (
          <li key={x.id} className="rounded-xl bg-surface-2 p-3 text-sm">
            <p className="font-medium">{x.text}</p>
            <p className="mt-1 text-muted">Asked {x.asked} {x.asked === 1 ? 'time' : 'times'}{x.correctPercent === null ? '' : ` · ${x.correctPercent}% right · ${x.skippedPercent}% skipped`}</p>
            {x.flags.map((fl) => <p key={fl} className="mt-1"><Badge tone={FLAGS[fl].tone}>{FLAGS[fl].label}</Badge> <span className="text-muted">{FLAGS[fl].help}</span></p>)}
            {x.correctPercent !== null && (
              <ul className="mt-1">
                {x.options.map((o) => <li key={o.text}>{o.chosenPercent}% · {o.text}{o.right ? ' (right answer)' : ''}</li>)}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Row({ t }: { t: AdminTest }) {
  const [editing, setEditing] = useState(false);
  const [showStats, setShowStats] = useState(false);
  const toggle = useAdminAction(() => api(`/admin/skill-tests/${t.id}`, { method: 'PATCH', body: { isActive: !t.isActive } }), { invalidate: ['skill-tests'] });
  const remove = useAdminAction(() => api(`/admin/skill-tests/${t.id}`, { method: 'DELETE' }), { invalidate: ['skill-tests'] });
  const error = toggle.error ?? remove.error;
  if (editing) {
    return (
      <Card className="p-4">
        <TestForm id={t.id} onDone={() => setEditing(false)} initial={{ skill: t.skill, title: t.title, description: t.description ?? '', passPercent: String(t.passPercent), questionsAsked: String(t.questionsAsked), questions: t.questions }} />
      </Card>
    );
  }
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-semibold">{t.title} {!t.isActive && <Badge tone="neutral">Hidden</Badge>}</p>
          <p className="text-sm text-muted">{t.skill.name} · asks {t.questionsAsked} of {t.questions.length} questions · pass at {t.passPercent}%</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" aria-expanded={showStats} onClick={() => setShowStats(!showStats)}>{showStats ? 'Close statistics' : 'Statistics'}</Button>
          <Button size="sm" variant="outline" onClick={() => setEditing(true)}>Edit</Button>
          <Button size="sm" variant="outline" loading={toggle.isPending} onClick={() => toggle.mutate()}>{t.isActive ? 'Hide' : 'Show'}</Button>
          <Button size="sm" variant="ghost" loading={remove.isPending} onClick={() => { if (window.confirm(`Delete "${t.title}" and its record of attempts? Marks already earned stay on profiles. To only stop new attempts, use Hide.`)) remove.mutate(); }}>Delete</Button>
        </div>
      </div>
      {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
      {showStats && <Statistics id={t.id} />}
    </Card>
  );
}

export function AdminSkillTests() {
  const q = useAdminQuery<{ items: AdminTest[] }>(['skill-tests'], '/skill-tests');
  const [adding, setAdding] = useState(false);
  return (
    <div className="space-y-4">
      <Alert tone="info">
        A passed test puts a Tested mark on a worker's skill. Have someone who does the work check the questions. A larger pool of questions makes a test harder to memorise.
      </Alert>
      {adding ? (
        <Card className="p-4"><TestForm initial={blankTest()} onDone={() => setAdding(false)} /></Card>
      ) : (
        <Button onClick={() => setAdding(true)}>Add a test</Button>
      )}
      {q.isLoading && <Skeleton className="h-32" />}
      {q.isError && <Alert tone="danger">Could not load the tests.</Alert>}
      {q.data?.items.length === 0 && !adding && <p className="text-sm text-muted">No tests yet.</p>}
      {q.data?.items.map((t) => <Row key={t.id} t={t} />)}
    </div>
  );
}
