import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { TextField } from '@/components/ui/primitives';
import { Button } from '@/components/ui/Button';
import { useAuth } from '@/app/auth';
import { api, ApiError } from '@/lib/api';
import type { NotificationSettings } from '@/lib/messaging';

/** E-mail alerts: add or change the address, confirm it with a code, and switch alerts on or off. */
export function EmailAlerts({ settings, saving, onToggle }: { settings: NotificationSettings; saving: boolean; onToggle: (on: boolean) => void }) {
  const { user, reload } = useAuth();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [code, setCode] = useState('');
  const [devCode, setDevCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!user) return null;
  const verified = settings.emailVerified;

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof ApiError ? (Object.values(e.details ?? {})[0]?.[0] ?? e.message) : 'Could not reach the server');
    } finally {
      setBusy(false);
    }
  }
  const refresh = async () => {
    await reload();
    await qc.invalidateQueries({ queryKey: ['notification-settings'] });
  };

  return (
    <div className="space-y-3 rounded-xl border border-border p-3">
      <p className="font-medium">Email alerts</p>
      <p className="text-xs text-muted">Short, generic emails about applications, interviews, offers and invitations. At most 10 a day. They never contain text written by other people.</p>
      {!settings.emailProviderConfigured && <p className="text-xs text-warning">Email delivery is not set up on this system yet, so no emails are sent.</p>}

      {user.email && !editing && (
        <p className="break-all">
          {user.email} <span className={verified ? 'text-xs text-success' : 'text-xs text-warning'}>{verified ? 'verified' : 'not verified'}</span>
        </p>
      )}

      <label className="flex items-start gap-3">
        <input type="checkbox" className="mt-1 h-4 w-4" checked={settings.notifyEmail} disabled={saving} onChange={(e) => onToggle(e.target.checked)} />
        <span>Send me email alerts{!verified && <span className="block text-xs text-muted">Emails start once your address is verified.</span>}</span>
      </label>

      {user.email && !verified && !editing && !codeSent && (
        <Button
          variant="accent"
          size="sm"
          loading={busy}
          onClick={() =>
            run(async () => {
              const r = await api<{ devCode?: string }>('/auth/verify/request', { method: 'POST', body: { kind: 'EMAIL' } });
              setDevCode(r.devCode ?? null);
              setCodeSent(true);
            })
          }
        >
          Verify this email
        </Button>
      )}

      {codeSent && !verified && !editing && (
        <form
          className="flex max-w-sm items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await api('/auth/verify/confirm', { method: 'POST', body: { kind: 'EMAIL', code } });
              setCodeSent(false);
              setCode('');
              setDevCode(null);
              await refresh();
            });
          }}
        >
          <div className="flex-1">
            <TextField label="6-digit code from the email" inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
          </div>
          <Button type="submit" variant="accent" loading={busy}>Confirm</Button>
        </form>
      )}
      {devCode && codeSent && <p className="rounded-lg bg-warning-soft p-3 text-warning">Development code: <strong className="tracking-widest">{devCode}</strong></p>}

      {!editing ? (
        <Button variant="outline" size="sm" onClick={() => { setEditing(true); setEmail(user.email ?? ''); setError(null); }}>
          {user.email ? 'Change email' : 'Add an email'}
        </Button>
      ) : (
        <form
          className="max-w-sm space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await api('/auth/email', { method: 'PUT', body: { email, password } });
              setEditing(false);
              setPassword('');
              setCodeSent(false);
              setCode('');
              setDevCode(null);
              await refresh();
            });
          }}
        >
          <TextField label="Email address" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          <TextField label="Your password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          <div className="flex gap-2">
            <Button type="submit" variant="accent" size="sm" loading={busy}>Save email</Button>
            <Button type="button" variant="outline" size="sm" onClick={() => { setEditing(false); setPassword(''); setError(null); }}>Cancel</Button>
          </div>
        </form>
      )}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </div>
  );
}
