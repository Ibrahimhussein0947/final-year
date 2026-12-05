import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '@/app/auth';
import { Alert, Badge, Card, Skeleton, TextField } from '@/components/ui/primitives';
import { Button } from '@/components/ui/Button';
import { useAdminAction } from '@/lib/admin';
import { api } from '@/lib/api';

interface Incident {
  id: string; kind: string; source: string; title: string; detail: string | null; status: 'OPEN' | 'RESOLVED'; count: number;
  firstSeenAt: string; lastSeenAt: string; resolvedAt: string | null;
  actions: { action: string; outcome: string; detail: string | null; createdAt: string }[];
}
interface Check { id: string; label: string; state: 'ok' | 'failing' | 'off' | 'unknown'; detail: string; checkedAt: string | null }
interface Job { name: string; everySeconds: number; lastSuccessAt: string | null; failuresInARow: number; running: boolean; overdue: boolean }
interface Queue { channel: 'SMS' | 'EMAIL' | 'TELEGRAM'; waiting: number; paused: boolean }
interface Overview { items: Incident[]; checks: Check[]; jobs: Job[]; waitingToBeWritten: number; queue: Queue[]; alerts: { email: boolean; telegram: boolean } }

const CHANNELS = { SMS: 'SMS', EMAIL: 'Email', TELEGRAM: 'Telegram' } as const;

const STATES = {
  ok: { tone: 'success', label: 'Working' },
  failing: { tone: 'danger', label: 'Failing' },
  off: { tone: 'neutral', label: 'Not set up' },
  unknown: { tone: 'neutral', label: 'No result yet' },
} as const;

const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const every = (s: number) => (s >= 3600 ? `${Math.round(s / 3600)} h` : s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`);

function jobState(j: Job) {
  if (j.overdue) return { tone: 'danger', label: 'Silent' } as const;
  if (j.failuresInARow) return { tone: 'warning', label: `Failed ${j.failuresInARow}×` } as const;
  return j.lastSuccessAt ? ({ tone: 'success', label: 'Working' } as const) : ({ tone: 'neutral', label: 'No result yet' } as const);
}

/** Copies the fault report, to read through and then paste into the AI fix workflow. */
function CopyReport({ id }: { id: string }) {
  const [said, setSaid] = useState('');
  const [text, setText] = useState('');
  async function copy() {
    try {
      const json = JSON.stringify(await api(`/admin/incidents/${id}/report`));
      setText(json);
      await navigator.clipboard.writeText(json);
      setSaid('Copied. Read it before you send it anywhere.');
    } catch {
      setSaid('Could not copy. Select the text below, if it is shown.');
    }
  }
  return (
    <div className="mt-2">
      <Button size="sm" variant="ghost" onClick={copy}>Copy fault report</Button>
      {said && <p role="status" className="text-xs text-muted">{said}</p>}
      {text && <textarea readOnly aria-label="Fault report" className="mt-1 h-24 w-full rounded-lg border border-border bg-surface-2 p-2 font-mono text-xs" value={text} onFocus={(e) => e.target.select()} />}
    </div>
  );
}

function IncidentCard({ i, canAct }: { i: Incident; canAct: boolean }) {
  const [closing, setClosing] = useState(false);
  const [note, setNote] = useState('');
  const resolve = useAdminAction(() => api(`/admin/incidents/${i.id}/resolve`, { method: 'POST', body: { note } }), { invalidate: ['incidents', 'attention'] });
  const open = i.status === 'OPEN';
  return (
    <li className="py-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium">{i.title}</p>
          <p className="text-xs text-muted">
            First seen {when(i.firstSeenAt)}
            {i.count > 1 && ` · ${i.count} times, last ${when(i.lastSeenAt)}`}
            {i.resolvedAt && ` · resolved ${when(i.resolvedAt)}`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge tone={open ? 'danger' : 'success'}>{open ? 'Open' : 'Resolved'}</Badge>
          {open && canAct && !closing && <Button size="sm" variant="outline" onClick={() => setClosing(true)}>Mark resolved</Button>}
        </div>
      </div>
      {i.detail && <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface-2 p-2 text-xs">{i.detail}</pre>}
      {open && (i.kind === 'code' || i.kind === 'crash') && <CopyReport id={i.id} />}
      {i.actions.length > 0 && (
        <ul className="mt-2 space-y-1 text-sm" aria-label={`What was done about: ${i.title}`}>
          {[...i.actions].reverse().map((a, n) => (
            <li key={n}>
              <span className="text-xs text-muted">{when(a.createdAt)}</span> <strong>{a.action}</strong>: {a.outcome}
              {a.detail && <span className="text-muted"> — {a.detail}</span>}
            </li>
          ))}
        </ul>
      )}
      {open && closing && (
        <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); resolve.mutate(); }}>
          <div className="min-w-60 flex-1"><TextField label="What was done?" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></div>
          <Button size="sm" variant="accent" type="submit" disabled={note.trim().length < 3} loading={resolve.isPending}>Close incident</Button>
          <Button size="sm" variant="ghost" type="button" onClick={() => setClosing(false)}>Cancel</Button>
          <p className="w-full text-xs text-muted">If the fault is still there, it is raised again.</p>
        </form>
      )}
      {resolve.error && <p role="alert" className="mt-2 text-sm text-danger">{resolve.error}</p>}
    </li>
  );
}

export function AdminIncidents() {
  const { user } = useAuth();
  const canAct = (user?.adminLevel ?? 'FULL') === 'FULL';
  const q = useQuery({ queryKey: ['admin', 'incidents'], queryFn: () => api<Overview>('/admin/incidents'), refetchInterval: 30_000 });
  const check = useAdminAction(() => api('/admin/incidents/check', { method: 'POST' }), { invalidate: ['incidents', 'attention'] });

  if (q.isLoading) return <Skeleton className="h-64" />;
  if (!q.data) return <Alert tone="danger">The incident list could not be loaded. If the whole platform is failing, check the server itself.</Alert>;
  const { checks, jobs, items, waitingToBeWritten, queue, alerts } = q.data;
  const alertBy = [alerts.email && 'e-mail', alerts.telegram && 'Telegram'].filter(Boolean).join(' and ');
  const open = items.filter((i) => i.status === 'OPEN');
  const resolved = items.filter((i) => i.status === 'RESOLVED');

  return (
    <div className="space-y-6">
      {waitingToBeWritten > 0 && <Alert tone="warning">{waitingToBeWritten} entries are waiting to be written to the database.</Alert>}

      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="font-semibold">Checks</h2>
            <p className="text-xs text-muted">Run every 30 seconds. A fault that lasts opens an incident, and its fixed remedy is applied where there is one.</p>
          </div>
          {canAct && <Button size="sm" variant="outline" loading={check.isPending} onClick={() => check.mutate()}>Check now</Button>}
        </div>
        {check.error && <p role="alert" className="mt-2 text-sm text-danger">{check.error}</p>}
        <ul className="mt-3 divide-y divide-border">
          {checks.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
              <span><span className="font-medium">{c.label}</span> <span className="text-muted">{c.detail}</span></span>
              <Badge tone={STATES[c.state].tone}>{STATES[c.state].label}</Badge>
            </li>
          ))}
        </ul>
      </Card>

      <Card className="p-5">
        <h2 className="font-semibold">Open incidents ({open.length})</h2>
        {open.length === 0 ? <p className="mt-2 text-sm text-muted">Nothing is open.</p> : <ul className="divide-y divide-border">{open.map((i) => <IncidentCard key={i.id} i={i} canAct={canAct} />)}</ul>}
      </Card>

      <Card className="p-5">
        <h2 className="font-semibold">Messages waiting to be sent again</h2>
        <p className="text-xs text-muted">A message that fails is tried again for up to 12 hours; a one-time code only until it expires.</p>
        <ul className="mt-3 divide-y divide-border">
          {queue.map((c) => (
            <li key={c.channel} className="flex items-center justify-between gap-2 py-2 text-sm">
              <span><span className="font-medium">{CHANNELS[c.channel]}</span> <span className="text-muted">{c.waiting} waiting</span></span>
              {c.paused && <Badge tone="warning">Paused</Badge>}
            </li>
          ))}
        </ul>
        <p className="mt-3 text-sm text-muted">{alertBy ? `A fault that stays open is reported by ${alertBy}.` : 'Nobody is told outside this screen. Set ALERT_EMAIL or ALERT_TELEGRAM_CHAT_ID on the server.'}</p>
      </Card>

      <Card className="p-5">
        <h2 className="font-semibold">Background jobs</h2>
        <p className="text-xs text-muted">A job that goes silent is started again, at most twice an hour.</p>
        <ul className="mt-3 divide-y divide-border">
          {jobs.map((j) => (
            <li key={j.name} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
              <span><span className="font-medium">{j.name}</span> <span className="text-muted">every {every(j.everySeconds)}{j.lastSuccessAt && ` · last success ${when(j.lastSuccessAt)}`}</span></span>
              <Badge tone={jobState(j).tone}>{jobState(j).label}</Badge>
            </li>
          ))}
        </ul>
      </Card>

      {resolved.length > 0 && (
        <Card className="p-5">
          <h2 className="font-semibold">Recently resolved</h2>
          <ul className="divide-y divide-border">{resolved.slice(0, 20).map((i) => <IncidentCard key={i.id} i={i} canAct={false} />)}</ul>
        </Card>
      )}
    </div>
  );
}
