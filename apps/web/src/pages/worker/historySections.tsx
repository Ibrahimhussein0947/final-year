import { useState, type ReactNode } from 'react';
import { useForm, type DefaultValues, type FieldValues, type UseFormReset } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Paperclip, Pencil, Plus, Trash2 } from 'lucide-react';
import { Badge, SelectField, TextAreaField, TextField } from '@/components/ui/primitives';
import { Button } from '@/components/ui/Button';
import { api } from '@/lib/api';
import { ACTIVITY_LABEL, useCategories, useProfileAction, type ActivityKind, type ExtraDetail, type WorkerProfile } from '@/lib/profile';
import { EDU_LEVELS, SaveStatus, SectionCard, SourceBadge, TYPES } from '@/pages/worker/sections';
import { VerifyControl } from '@/pages/worker/VerifyControl';

// Work history, education, certificates, other entries and the worker's own fields. Every entry can be added and edited.

const yearText = z.string().refine((v) => v === '' || /^\d{4}$/.test(v), 'Enter a 4-digit year');
const wholeText = z.string().refine((v) => v === '' || /^\d+$/.test(v), 'Whole number');
const linkText = z.string().trim().max(300).refine((v) => v === '' || /^https?:\/\/\S+$/i.test(v), 'Start with http:// or https://');
const num = (v: string) => (v === '' ? null : Number(v));
const str = (v: number | null | undefined) => (v === null || v === undefined ? '' : String(v));
/** A date field shows less than is stored (a month, or a day). Left as it was, the stored value goes back unchanged. */
const date = (v: string, stored?: string | null) => (v === '' ? null : stored?.startsWith(v) ? stored : v);
const short = (kind: ActivityKind) => ACTIVITY_LABEL[kind].split(' (')[0];

type FieldRow = ExtraDetail & { key: number };
let lastKey = 0;
const toRows = (fields: ExtraDetail[]): FieldRow[] => fields.map((d) => ({ ...d, key: ++lastKey }));

/** The filled rows, or null when one has a name without a value or the other way round. Empty rows are dropped. */
function readRows(rows: FieldRow[]): ExtraDetail[] | null {
  const filled = rows.map((r) => ({ label: r.label.trim(), value: r.value.trim(), showToEmployers: r.showToEmployers })).filter((r) => r.label || r.value);
  return filled.every((r) => r.label && r.value) ? filled : null;
}
const HALF_FILLED = 'Give every field both a name and a value.';

/** Fields the worker names themselves: a name, its value, and whether employers may see it. */
function FieldRows({ rows, onChange, max, ideas = [] }: { rows: FieldRow[]; onChange: (rows: FieldRow[]) => void; max: number; ideas?: string[] }) {
  const add = (label = '') => onChange([...rows, ...toRows([{ label, value: '', showToEmployers: false }])]);
  const change = (key: number, patch: Partial<ExtraDetail>) => onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  return (
    <>
      {rows.length > 0 && (
        <ul className="mb-3 space-y-3">
          {rows.map((r, i) => (
            <li key={r.key} className="rounded-xl border border-border p-3">
              <div className="grid gap-3 sm:grid-cols-[1fr_2fr]">
                <TextField label={`Field ${i + 1} name`} maxLength={60} placeholder="e.g. Driving licence" value={r.label} onChange={(e) => change(r.key, { label: e.target.value })} />
                <TextField label={`Field ${i + 1} value`} maxLength={500} placeholder="e.g. Public transport, grade 3" value={r.value} onChange={(e) => change(r.key, { value: e.target.value })} />
              </div>
              <div className="mt-2 flex items-center justify-between gap-3">
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={r.showToEmployers} onChange={(e) => change(r.key, { showToEmployers: e.target.checked })} /> Show to employers</label>
                <button type="button" aria-label={`Remove field ${i + 1}`} className="rounded-lg p-2 text-muted hover:bg-danger-soft hover:text-danger" onClick={() => onChange(rows.filter((x) => x.key !== r.key))}>
                  <Trash2 className="h-4 w-4" aria-hidden />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {rows.length < max && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="inline-flex items-center gap-1 rounded-full border border-accent px-3 py-1.5 text-sm font-medium text-accent hover:bg-accent-soft" onClick={() => add()}>
            <Plus className="h-4 w-4" aria-hidden /> Add a field
          </button>
          {ideas.filter((idea) => !rows.some((r) => r.label === idea)).map((idea) => (
            <button key={idea} type="button" className="rounded-full border border-border px-3 py-1.5 text-sm hover:border-accent hover:text-accent" onClick={() => add(idea)}>+ {idea}</button>
          ))}
        </div>
      )}
    </>
  );
}

/** An entry's own fields as listed above the form. */
function OwnFields({ fields }: { fields: ExtraDetail[] }) {
  return <>{fields.map((d, i) => <p key={i} className="mt-1"><span className="font-medium">{d.label}:</span> {d.value}{!d.showToEmployers && <span className="text-muted"> (only on your CV)</span>}</p>)}</>;
}

/** One form that adds a new entry, or saves changes to the entry being edited. */
function useEntryForm<V extends FieldValues, I extends { id: string; extras: ExtraDetail[] }>(
  path: 'experience' | 'education' | 'certifications' | 'activities',
  reset: UseFormReset<V>,
  empty: DefaultValues<V>,
  toValues: (item: I) => DefaultValues<V>,
) {
  const [editing, setEditing] = useState<I | null>(null);
  const save = useProfileAction((a: { id?: string; body: Record<string, unknown> }) =>
    api(`/workers/me/${path}${a.id ? `/${a.id}` : ''}`, { method: a.id ? 'PUT' : 'POST', body: a.body }));
  const del = useProfileAction((id: string) => api(`/workers/me/${path}/${id}`, { method: 'DELETE' }));
  const [fields, setFields] = useState<FieldRow[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const cancel = () => { setEditing(null); setFields([]); setProblem(null); reset(empty); };
  return {
    editing,
    saving: save.isPending,
    state: problem ? { status: 'error' as const, message: problem } : save.state.status !== 'idle' ? save.state : del.state,
    fields,
    setFields,
    cancel,
    edit(item: I) {
      setEditing(item);
      setFields(toRows(item.extras));
      setProblem(null);
      reset(toValues(item));
      document.getElementById(`form-${path}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    },
    submit(body: Record<string, unknown>, withFields = true) {
      const extras = withFields ? readRows(fields) : [];
      if (!extras) return setProblem(HALF_FILLED);
      setProblem(null);
      save.mutate({ id: editing?.id, body: { ...body, extras } }, { onSuccess: cancel });
    },
    remove(id: string) {
      if (editing?.id === id) cancel();
      del.mutate(id);
    },
  };
}

function ListShell({ id, title, description, empty, items, form }: { id?: string; title: string; description?: string; empty: string; items: ReactNode[]; form: ReactNode }) {
  return (
    <SectionCard id={id} title={title} description={description}>
      {items.length === 0 ? <p className="mb-4 text-sm text-muted">{empty}</p> : <ul className="mb-5 divide-y divide-border">{items}</ul>}
      {form}
    </SectionCard>
  );
}

function Row({ children, onEdit, onDelete, name }: { children: ReactNode; onEdit: () => void; onDelete: () => void; name: string }) {
  return (
    <li className="flex items-start gap-1 py-3">
      <div className="min-w-0 flex-1 break-words text-sm">{children}</div>
      <button type="button" aria-label={`Edit ${name}`} className="rounded-lg p-2 text-muted hover:bg-surface-2 hover:text-accent" onClick={onEdit}>
        <Pencil className="h-4 w-4" aria-hidden />
      </button>
      <button type="button" aria-label={`Delete ${name}`} className="rounded-lg p-2 text-muted hover:bg-danger-soft hover:text-danger" onClick={onDelete}>
        <Trash2 className="h-4 w-4" aria-hidden />
      </button>
    </li>
  );
}

type EntryForm = { editing: unknown; saving: boolean; state: Parameters<typeof SaveStatus>[0]['state']; cancel: () => void; fields: FieldRow[]; setFields: (rows: FieldRow[]) => void };

function FormActions({ form, addLabel, verified, span = 'sm:col-span-2', ownFields = true }: { form: EntryForm; addLabel: string; verified?: boolean; span?: string; ownFields?: boolean }) {
  return (
    <div className={span}>
      {ownFields && (
        <fieldset className="mb-4">
          <legend className="mb-2 text-sm font-semibold">Anything else about this entry? Add your own fields</legend>
          <FieldRows rows={form.fields} onChange={form.setFields} max={10} />
        </fieldset>
      )}
      {verified && <p className="mb-2 text-sm text-warning">This entry is verified. Changing its main details removes the Verified mark until it is checked again.</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="outline" loading={form.saving}>{form.editing ? 'Save changes' : addLabel}</Button>
        {!!form.editing && <Button type="button" variant="ghost" onClick={form.cancel}>Cancel</Button>}
        <SaveStatus state={form.state} />
      </div>
    </div>
  );
}

function ExternalLink({ url }: { url: string }) {
  return <a href={url} target="_blank" rel="noreferrer noopener" className="break-all text-accent hover:underline">{url}</a>;
}

/** Attach a supporting document (PDF, JPG or PNG up to 5 MB) to an education, certificate or activity row. */
function DocumentControl({ section, id, documentUrl }: { section: 'education' | 'certifications' | 'activities'; id: string; documentUrl: string | null }) {
  const up = useProfileAction((file: File) => {
    const body = new FormData();
    body.append('file', file);
    return api(`/workers/me/${section}/${id}/document`, { method: 'POST', body });
  });
  return (
    <span className="inline-flex items-center gap-2 text-xs">
      <label className="inline-flex cursor-pointer items-center gap-1 text-accent hover:underline">
        <Paperclip className="h-3.5 w-3.5" aria-hidden />
        {up.isPending ? 'Uploading…' : documentUrl ? 'Replace document' : 'Add document'}
        <input type="file" accept="application/pdf,image/jpeg,image/png" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; if (f) up.mutate(f); e.target.value = ''; }} />
      </label>
      {documentUrl && <span className="text-success">Document attached</span>}
      {up.state.status === 'error' && <span role="alert" className="text-danger">{up.state.message}</span>}
    </span>
  );
}

// ───────── Work history ─────────

type Experience = WorkerProfile['experiences'][number];
const expSchema = z
  .object({
    title: z.string().trim().min(2, 'Enter a job title').max(120), employer: z.string().trim().max(150), categoryId: z.string(),
    startDate: z.string().min(1, 'Choose a start date'), endDate: z.string(), location: z.string().trim().max(120), employmentType: z.string(),
    description: z.string().trim().max(3000), tools: z.string().trim().max(500), peopleSupervised: wholeText,
    achievements: z.string().trim().max(2000), reasonLeft: z.string().trim().max(200),
  })
  .refine((v) => !v.endDate || v.endDate >= v.startDate, { path: ['endDate'], message: 'End must be after the start' });
type ExpValues = z.infer<typeof expSchema>;
const noExp: ExpValues = { title: '', employer: '', categoryId: '', startDate: '', endDate: '', location: '', employmentType: '', description: '', tools: '', peopleSupervised: '', achievements: '', reasonLeft: '' };

export function ExperienceSection({ profile }: { profile: WorkerProfile }) {
  const categories = useCategories();
  const { register, handleSubmit, reset, formState: { errors } } = useForm<ExpValues>({ resolver: zodResolver(expSchema), defaultValues: noExp });
  const form = useEntryForm<ExpValues, Experience>('experience', reset, noExp, (e) => ({
    title: e.title, employer: e.employer ?? '', categoryId: e.categoryId ?? '', startDate: e.startDate.slice(0, 7), endDate: e.endDate?.slice(0, 7) ?? '',
    location: e.location ?? '', employmentType: e.employmentType ?? '', description: e.description ?? '', tools: e.tools ?? '',
    peopleSupervised: str(e.peopleSupervised), achievements: e.achievements ?? '', reasonLeft: e.reasonLeft ?? '',
  }));
  return (
    <ListShell
      id="section-experience"
      title="Work history"
      description="Add every job you have done, as many as you like. Informal, family and daily work counts too."
      empty="No work history yet."
      items={profile.experiences.map((e) => (
        <Row key={e.id} name={e.title} onEdit={() => form.edit(e)} onDelete={() => form.remove(e.id)}>
          <p className="flex flex-wrap items-center gap-2 font-medium">{e.title}{e.employer ? ` · ${e.employer}` : ''} <SourceBadge source={e.source} /> {e.source !== 'VERIFIED' && <VerifyControl targetType="EXPERIENCE" targetId={e.id} />}</p>
          <p className="text-muted">{[`${e.startDate.slice(0, 7)} to ${e.endDate ? e.endDate.slice(0, 7) : 'present'}`, e.location, e.employmentType && (TYPES.find(([k]) => k === e.employmentType)?.[1] ?? e.employmentType), e.peopleSupervised ? `Supervised ${e.peopleSupervised}` : null].filter(Boolean).join(' · ')}</p>
          {e.description && <p className="mt-1 whitespace-pre-line">{e.description}</p>}
          {e.tools && <p className="mt-1"><span className="font-medium">Tools and equipment:</span> {e.tools}</p>}
          {e.achievements && <p className="mt-1 whitespace-pre-line"><span className="font-medium">Achievements:</span> {e.achievements}</p>}
          {e.reasonLeft && <p className="mt-1 text-muted">Reason for leaving: {e.reasonLeft}</p>}
          <OwnFields fields={e.extras} />
        </Row>
      ))}
      form={
        <form id="form-experience" noValidate className="grid gap-3 sm:grid-cols-2" onSubmit={handleSubmit((v) => form.submit({
          title: v.title, employer: v.employer || null, categoryId: v.categoryId || null,
          startDate: date(v.startDate, form.editing?.startDate), endDate: date(v.endDate, form.editing?.endDate),
          location: v.location, employmentType: v.employmentType || null, description: v.description, tools: v.tools,
          peopleSupervised: num(v.peopleSupervised), achievements: v.achievements, reasonLeft: v.endDate ? v.reasonLeft : '',
        }))}>
          <TextField label="Job title" error={errors.title?.message} {...register('title')} />
          <TextField label="Employer or place" {...register('employer')} />
          <SelectField label="Field of work" {...register('categoryId')}>
            <option value="">–</option>
            {categories.data?.map((c) => <option key={c.id} value={c.id}>{c.nameEn}</option>)}
          </SelectField>
          <SelectField label="Type of work" {...register('employmentType')}>
            <option value="">–</option>
            {TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </SelectField>
          <TextField label="Start" type="month" error={errors.startDate?.message} {...register('startDate')} />
          <TextField label="End (leave empty if current)" type="month" error={errors.endDate?.message} {...register('endDate')} />
          <TextField label="Where was the job? (town or city)" {...register('location')} />
          <TextField label="People you supervised (optional)" inputMode="numeric" error={errors.peopleSupervised?.message} {...register('peopleSupervised')} />
          <div className="sm:col-span-2"><TextAreaField voice label="What did you do?" hint="Your daily tasks and responsibilities" className="min-h-24" error={errors.description?.message} {...register('description')} /></div>
          <div className="sm:col-span-2"><TextField label="Tools, machines, vehicles or software you used (optional)" placeholder="e.g. welding machine, grinder, Excel" error={errors.tools?.message} {...register('tools')} /></div>
          <div className="sm:col-span-2"><TextAreaField label="What did you achieve? (optional)" hint="For example: trained 3 new workers, finished 40 gates, never missed a delivery" rows={2} error={errors.achievements?.message} {...register('achievements')} /></div>
          <div className="sm:col-span-2"><TextField label="Why did you leave? (optional, only for jobs that ended)" {...register('reasonLeft')} /></div>
          <FormActions form={form} addLabel="Add work history" verified={form.editing?.source === 'VERIFIED'} />
        </form>
      }
    />
  );
}

// ───────── Education ─────────

type EducationRow = WorkerProfile['education'][number];
const eduSchema = z
  .object({
    level: z.string().min(1), field: z.string().trim().max(120), institution: z.string().trim().max(150), department: z.string().trim().max(120),
    startYear: yearText, year: yearText, isOngoing: z.boolean(),
    gpa: z.string().refine((v) => v === '' || (!Number.isNaN(Number(v)) && Number(v) >= 0), 'Enter a number'),
    gpaScale: z.string().refine((v) => v === '' || (!Number.isNaN(Number(v)) && Number(v) > 0), 'Enter a number'),
    achievements: z.string().trim().max(1000),
  })
  .superRefine((v, ctx) => {
    if (v.gpa !== '' && v.gpaScale === '') ctx.addIssue({ code: 'custom', path: ['gpaScale'], message: 'Scale, for example 4 or 100' });
    if (v.gpa !== '' && v.gpaScale !== '' && Number(v.gpa) > Number(v.gpaScale)) ctx.addIssue({ code: 'custom', path: ['gpa'], message: 'Cannot be above the scale' });
    if (v.startYear !== '' && v.year !== '' && Number(v.year) < Number(v.startYear)) ctx.addIssue({ code: 'custom', path: ['year'], message: 'Cannot be before the start year' });
  });
type EduValues = z.infer<typeof eduSchema>;
const noEdu: EduValues = { level: 'SECONDARY', field: '', institution: '', department: '', startYear: '', year: '', isOngoing: false, gpa: '', gpaScale: '4', achievements: '' };

export function EducationSection({ profile }: { profile: WorkerProfile }) {
  const { register, handleSubmit, reset, watch, formState: { errors } } = useForm<EduValues>({ resolver: zodResolver(eduSchema), defaultValues: noEdu });
  const form = useEntryForm<EduValues, EducationRow>('education', reset, noEdu, (e) => ({
    level: e.level, field: e.field ?? '', institution: e.institution ?? '', department: e.department ?? '', startYear: str(e.startYear), year: str(e.year),
    isOngoing: e.isOngoing, gpa: str(e.gpa), gpaScale: e.gpaScale == null ? '4' : String(e.gpaScale), achievements: e.achievements ?? '',
  }));
  const ongoing = watch('isOngoing');
  return (
    <ListShell
      title="Education"
      description="Optional. No school or GPA? Leave this empty: practical skills, apprenticeships and references count too."
      empty="No education added."
      items={profile.education.map((e) => {
        const level = EDU_LEVELS.find(([v]) => v === e.level)?.[1] ?? e.level;
        return (
          <Row key={e.id} name={`${level} education`} onEdit={() => form.edit(e)} onDelete={() => form.remove(e.id)}>
            <p className="flex flex-wrap items-center gap-2 font-medium">{level}{e.field ? ` · ${e.field}` : ''} {e.isOngoing && <Badge tone="info">Still studying</Badge>} <SourceBadge source={e.source} /> {e.source !== 'VERIFIED' && <VerifyControl targetType="EDUCATION" targetId={e.id} />}</p>
            <p className="text-muted">{[e.institution, e.department, e.startYear && e.year ? `${e.startYear} to ${e.year}` : (e.year ?? e.startYear), e.gpa != null ? `GPA ${e.gpa}/${e.gpaScale}` : null].filter(Boolean).join(' · ')}</p>
            {e.achievements && <p className="mt-1 whitespace-pre-line">{e.achievements}</p>}
            <OwnFields fields={e.extras} />
            <DocumentControl section="education" id={e.id} documentUrl={e.documentUrl} />
          </Row>
        );
      })}
      form={
        <form id="form-education" noValidate className="grid gap-3 sm:grid-cols-2" onSubmit={handleSubmit((v) => form.submit({
          level: v.level, field: v.field, institution: v.institution, department: v.department, startYear: num(v.startYear), year: num(v.year), isOngoing: v.isOngoing,
          gpa: num(v.gpa), gpaScale: v.gpa ? Number(v.gpaScale) : null, achievements: v.achievements,
        }))}>
          <SelectField label="Level" {...register('level')}>{EDU_LEVELS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</SelectField>
          <TextField label="Field of study" {...register('field')} />
          <TextField label="University, college or school" {...register('institution')} />
          <TextField label="Department" {...register('department')} />
          <TextField label="Start year (optional)" inputMode="numeric" error={errors.startYear?.message} {...register('startYear')} />
          <TextField label={ongoing ? 'Year you expect to finish' : 'Year finished'} inputMode="numeric" error={errors.year?.message} {...register('year')} />
          <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" {...register('isOngoing')} /> I am still studying this</label>
          <TextField label="GPA (optional)" inputMode="decimal" error={errors.gpa?.message} {...register('gpa')} />
          <TextField label="GPA scale (for example 4 or 100)" inputMode="decimal" error={errors.gpaScale?.message} {...register('gpaScale')} />
          <div className="sm:col-span-2"><TextAreaField label="Main subjects, projects or honours (optional)" rows={2} error={errors.achievements?.message} {...register('achievements')} /></div>
          <FormActions form={form} addLabel="Add education" verified={form.editing?.source === 'VERIFIED'} />
        </form>
      }
    />
  );
}

// ───────── Certificates and licences ─────────

type Certificate = WorkerProfile['certifications'][number];
const certSchema = z.object({
  name: z.string().trim().min(2, 'Enter the certificate name').max(150), issuer: z.string().trim().max(150), year: yearText,
  number: z.string().trim().max(60), expiresOn: z.string(), url: linkText,
});
type CertValues = z.infer<typeof certSchema>;
const noCert: CertValues = { name: '', issuer: '', year: '', number: '', expiresOn: '', url: '' };

export function CertificationsSection({ profile }: { profile: WorkerProfile }) {
  const { register, handleSubmit, reset, formState: { errors } } = useForm<CertValues>({ resolver: zodResolver(certSchema), defaultValues: noCert });
  const form = useEntryForm<CertValues, Certificate>('certifications', reset, noCert, (c) => ({
    name: c.name, issuer: c.issuer ?? '', year: str(c.year), number: c.number ?? '', expiresOn: c.expiresOn?.slice(0, 7) ?? '', url: c.url ?? '',
  }));
  return (
    <ListShell
      title="Certificates and licences"
      description="Training certificates, driving licence, trade or professional licences."
      empty="No certificates or licences added."
      items={profile.certifications.map((c) => (
        <Row key={c.id} name={c.name} onEdit={() => form.edit(c)} onDelete={() => form.remove(c.id)}>
          <p className="flex flex-wrap items-center gap-2 font-medium">{c.name} <SourceBadge source={c.source} /> {c.source !== 'VERIFIED' && <VerifyControl targetType="CERTIFICATION" targetId={c.id} />}</p>
          <p className="text-muted">{[c.issuer, c.year, c.number && `No. ${c.number}`, c.expiresOn && `Expires ${c.expiresOn.slice(0, 7)}`].filter(Boolean).join(' · ')}</p>
          {c.url && <p><ExternalLink url={c.url} /></p>}
          <OwnFields fields={c.extras} />
          <DocumentControl section="certifications" id={c.id} documentUrl={c.documentUrl} />
        </Row>
      ))}
      form={
        <form id="form-certifications" noValidate className="grid gap-3 sm:grid-cols-3" onSubmit={handleSubmit((v) => form.submit({
          name: v.name, issuer: v.issuer, year: num(v.year), number: v.number, expiresOn: date(v.expiresOn, form.editing?.expiresOn), url: v.url || null,
        }))}>
          <TextField label="Certificate or licence" error={errors.name?.message} {...register('name')} />
          <TextField label="Issued by" {...register('issuer')} />
          <TextField label="Year" inputMode="numeric" error={errors.year?.message} {...register('year')} />
          <TextField label="Number (optional)" hint="Employers see it only after you apply" error={errors.number?.message} {...register('number')} />
          <TextField label="Expires (optional)" type="month" {...register('expiresOn')} />
          <TextField label="Link to check it (optional)" placeholder="https://" error={errors.url?.message} {...register('url')} />
          <FormActions form={form} addLabel="Add certificate" verified={form.editing?.source === 'VERIFIED'} span="sm:col-span-3" />
        </form>
      }
    />
  );
}

// ───────── Training, projects, memberships, interests, references and anything else ─────────

type ActivityRow = WorkerProfile['activities'][number];
const actSchema = z.object({
  kind: z.string().min(1), title: z.string().trim().min(2, 'Enter at least 2 characters').max(120), organization: z.string().trim().max(150),
  location: z.string().trim().max(120), url: linkText, startDate: z.string(), endDate: z.string(), hours: wholeText, description: z.string().trim().max(3000),
}).refine((v) => !v.startDate || !v.endDate || v.endDate >= v.startDate, { path: ['endDate'], message: 'End must be after the start' });
type ActValues = z.infer<typeof actSchema>;
const noAct: ActValues = { kind: 'TRAINING', title: '', organization: '', location: '', url: '', startDate: '', endDate: '', hours: '', description: '' };

// Which boxes make sense for each kind of entry, and what the first two are called.
type Fields = { title: string; organization?: string; dates?: boolean; hours?: boolean; location?: boolean; url?: boolean };
const COURSE: Fields = { title: 'What (role, course or trade)', organization: 'Where (company, NGO, training centre, workshop)', dates: true, hours: true, location: true, url: true };
const FIELDS: Record<ActivityKind, Fields> = {
  TRAINING: COURSE, INTERNSHIP: COURSE, VOLUNTEER: COURSE, APPRENTICESHIP: COURSE,
  PROJECT: { title: 'Name of the project', organization: 'Who it was for, or your role', dates: true, location: true, url: true },
  AWARD: { title: 'Name of the award', organization: 'Given by', dates: true, url: true },
  MEMBERSHIP: { title: 'Association, union, cooperative or club', organization: 'Your role', dates: true, location: true },
  INTEREST: { title: 'Hobby or interest' },
  REFERENCE: { title: "Person's name", organization: 'Who they are to you (former employer, master, village elder…)' },
  OTHER: { title: 'Title', organization: 'Where or who with', dates: true, location: true, url: true },
};

export function ActivitiesSection({ profile }: { profile: WorkerProfile }) {
  const { register, handleSubmit, reset, watch, formState: { errors } } = useForm<ActValues>({ resolver: zodResolver(actSchema), defaultValues: noAct });
  const form = useEntryForm<ActValues, ActivityRow>('activities', reset, noAct, (a) => ({
    kind: a.kind, title: a.title, organization: a.organization ?? '', location: a.location ?? '', url: a.url ?? '',
    startDate: a.startDate?.slice(0, 10) ?? '', endDate: a.endDate?.slice(0, 10) ?? '', hours: str(a.hours), description: a.description ?? '',
  }));
  const kind = watch('kind') as ActivityKind;
  const f = FIELDS[kind] ?? COURSE;
  return (
    <ListShell
      title="Training, volunteering, projects, awards, references and more"
      description="Choose a type and add as many entries as you need: an apprenticeship, a course, a project you built, a prize, a union or cooperative you belong to, your interests, or anything else. For references we do not store a phone number."
      empty="Nothing added yet."
      items={profile.activities.map((a) => (
        <Row key={a.id} name={a.title} onEdit={() => form.edit(a)} onDelete={() => form.remove(a.id)}>
          <p className="flex flex-wrap items-center gap-2 font-medium">{a.title} <Badge tone="neutral">{short(a.kind)}</Badge> <SourceBadge source={a.source} /></p>
          <p className="text-muted">{[a.organization, a.location, a.startDate ? `${a.startDate.slice(0, 7)} to ${a.endDate ? a.endDate.slice(0, 7) : 'now'}` : a.endDate?.slice(0, 7), a.hours && `${a.hours} hours`].filter(Boolean).join(' · ')}</p>
          {a.description && <p className="mt-1 whitespace-pre-line">{a.description}</p>}
          {a.url && <p><ExternalLink url={a.url} /></p>}
          <OwnFields fields={a.extras} />
          {a.kind !== 'REFERENCE' && a.kind !== 'INTEREST' && <DocumentControl section="activities" id={a.id} documentUrl={a.documentUrl} />}
        </Row>
      ))}
      form={
        <form id="form-activities" noValidate className="grid gap-3 sm:grid-cols-2" onSubmit={handleSubmit((v) => {
          // Only the boxes shown for this kind are saved; nothing hidden is carried over from another kind.
          const shown = FIELDS[v.kind as ActivityKind];
          form.submit({
            kind: v.kind, title: v.title, organization: shown.organization ? v.organization : '', location: shown.location ? v.location : '',
            url: shown.url ? v.url || null : null, startDate: shown.dates ? date(v.startDate, form.editing?.startDate) : null,
            endDate: shown.dates ? date(v.endDate, form.editing?.endDate) : null, hours: shown.hours ? num(v.hours) : null, description: v.description,
          }, v.kind !== 'REFERENCE');
        })}>
          <SelectField label="Type" {...register('kind')}>{(Object.keys(ACTIVITY_LABEL) as ActivityKind[]).map((k) => <option key={k} value={k}>{ACTIVITY_LABEL[k]}</option>)}</SelectField>
          <TextField label={f.title} error={errors.title?.message} {...register('title')} />
          {f.organization && <TextField label={f.organization} {...register('organization')} />}
          {f.location && <TextField label="Town or city (optional)" {...register('location')} />}
          {f.dates && <TextField label="Start (optional)" type="date" {...register('startDate')} />}
          {f.dates && <TextField label="End (optional)" type="date" error={errors.endDate?.message} {...register('endDate')} />}
          {f.hours && <TextField label="Hours (optional)" inputMode="numeric" error={errors.hours?.message} {...register('hours')} />}
          {f.url && <TextField label="Link (optional)" placeholder="https://" error={errors.url?.message} {...register('url')} />}
          <div className="sm:col-span-2"><TextAreaField label="Details (optional)" rows={2} error={errors.description?.message} {...register('description')} /></div>
          <FormActions form={form} addLabel="Add" ownFields={kind !== 'REFERENCE'} />
        </form>
      }
    />
  );
}

// ───────── The worker's own fields ─────────

const IDEAS = ['Driving licence', 'Own tools or equipment', 'Computer programs', 'Shift or weekend work', 'Strengths'];

export function ExtraDetailsSection({ profile }: { profile: WorkerProfile }) {
  const save = useProfileAction((extraDetails: ExtraDetail[]) => api('/workers/me', { method: 'PATCH', body: { extraDetails } }));
  const [rows, setRows] = useState<FieldRow[]>(() => toRows(profile.extraDetails));
  const [problem, setProblem] = useState<string | null>(null);

  function submit() {
    const filled = readRows(rows);
    if (!filled) return setProblem(HALF_FILLED);
    setProblem(null);
    save.mutate(filled, { onSuccess: () => setRows(toRows(filled)) });
  }

  return (
    <SectionCard id="section-extra" title="Your own fields" description="Something we did not ask about? Make your own field: give it a name and a value. Every field appears on your CV; employers see it on your profile only if you tick the box.">
      <FieldRows rows={rows} onChange={setRows} max={15} ideas={IDEAS} />
      <p className="mt-3 text-xs text-muted">Do not write passwords, bank details or ID numbers here.</p>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button variant="accent" loading={save.isPending} onClick={submit}>Save my fields</Button>
        {problem ? <span role="alert" className="text-sm text-danger">{problem}</span> : <SaveStatus state={save.state} />}
      </div>
    </SectionCard>
  );
}
