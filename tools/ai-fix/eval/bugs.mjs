// Ten faults to plant, each of which makes some input throw. `trigger` provokes the error that a running server would
// report; `hidden` is the test the proposed fix is judged by and that the model never sees. Paths are under apps/api/src.
const head = "import { describe, expect, it } from 'vitest';\n";
const hidden = (imports, body) => `${head}${imports}\ndescribe('hidden', () => { it('behaves', () => { ${body} }); });\n`;

export const bugs = [
  {
    id: 'mask-recipient', file: 'lib/deliveryLog.ts',
    find: "return to.length > 6 ? `${to.slice(0, 4)}****${to.slice(-3)}` : '****';",
    replace: "return to.length > 6 ? `${to.match(/^\\+251/)![0]}****${to.slice(-3)}` : '****';",
    trigger: ["import { maskRecipient } from '../lib/deliveryLog';", "maskRecipient('0911223344')"],
    hidden: hidden("import { maskRecipient } from '../lib/deliveryLog';", "expect(maskRecipient('0911223344')).toBe('0911****344'); expect(maskRecipient('+251911223344')).toBe('+251****344'); expect(maskRecipient('123')).toBe('****');"),
  },
  {
    id: 'current-job-years', file: 'modules/analysis/cvParser.ts',
    find: 'const iv = ranges.map((r) => [r.start.getTime(), (r.end ?? now).getTime()] as const)',
    replace: 'const iv = ranges.map((r) => [r.start.getTime(), r.end!.getTime()] as const)',
    trigger: ["import { yearsCovered } from '../modules/analysis/cvParser';", "yearsCovered([{ start: new Date('2020-01-01'), end: null }])"],
    hidden: hidden("import { yearsCovered } from '../modules/analysis/cvParser';", "expect(yearsCovered([{ start: new Date('2020-01-01'), end: null }], new Date('2022-01-01'))).toBe(2); expect(yearsCovered([{ start: new Date('2020-01-01'), end: new Date('2021-01-01') }])).toBe(1);"),
  },
  {
    id: 'unreadable-weights', file: 'modules/matching/weights.ts',
    find: '  if (!legacy.success) return null;\n', replace: '',
    trigger: ["import { parseStoredWeights } from '../modules/matching/weights';", 'parseStoredWeights({ nonsense: true })'],
    hidden: hidden("import { parseStoredWeights } from '../modules/matching/weights';", 'expect(parseStoredWeights({ nonsense: true })).toBeNull(); expect(parseStoredWeights(null)).toBeNull();'),
  },
  {
    id: 'removed-question-grade', file: 'modules/skilltests/service.ts',
    find: 'if (q && chosen !== null && chosen !== undefined && p.order[chosen] === q.answer) correct++;',
    replace: 'if (chosen !== null && chosen !== undefined && p.order[chosen] === q!.answer) correct++;',
    trigger: ["import { grade } from '../modules/skilltests/service';", "grade([], [{ id: 'gone', order: [0, 1] }], [0])"],
    hidden: hidden("import { grade } from '../modules/skilltests/service';", "expect(grade([], [{ id: 'gone', order: [0, 1] }], [0])).toEqual({ correct: 0, total: 1, percent: 0 });"),
  },
  {
    id: 'removed-question-check', file: 'modules/skilltests/service.ts',
    find: 'return !!q && (p.v ? p.v === fingerprint(q) : p.order.length === q.options.length);',
    replace: 'return p.v ? p.v === fingerprint(q!) : p.order.length === q!.options.length;',
    trigger: ["import { unchanged } from '../modules/skilltests/service';", "unchanged([], [{ id: 'gone', order: [0, 1] }])"],
    hidden: hidden("import { unchanged } from '../modules/skilltests/service';", "expect(unchanged([], [{ id: 'gone', order: [0, 1] }])).toBe(false); expect(unchanged([], [])).toBe(true);"),
  },
  {
    id: 'missing-text-language', file: 'modules/matching/embeddingText.ts',
    find: "const tokens = parts.filter(Boolean).join(' ').toLowerCase()",
    replace: "const tokens = parts.map((p) => p!.trim()).join(' ').toLowerCase()",
    trigger: ["import { isLikelyAfaanOromoo } from '../modules/matching/embeddingText';", "isLikelyAfaanOromoo('driver', null)"],
    hidden: hidden("import { isLikelyAfaanOromoo } from '../modules/matching/embeddingText';", "expect(isLikelyAfaanOromoo('driver', null, undefined)).toBe(false);"),
  },
  {
    id: 'empty-channel-title', file: 'modules/notifications/channel.ts',
    find: ".replace(/\\s+/g, ' ')",
    replace: ".match(/\\S+/g)!.join(' ')",
    trigger: ["import { cleanForChannel } from '../modules/notifications/channel';", "cleanForChannel('0911223344')"],
    hidden: hidden("import { cleanForChannel } from '../modules/notifications/channel';", "expect(cleanForChannel('0911223344')).toBe(''); expect(cleanForChannel('  Truck   driver ')).toBe('Truck driver');"),
  },
  {
    id: 'no-deadline-post', file: 'modules/notifications/channel.ts',
    find: 'const deadline = job.deadline ? new Date(job.deadline.getTime() + 3 * 3_600_000).toISOString().slice(0, 10) : null;',
    replace: 'const deadline = new Date(job.deadline!.getTime() + 3 * 3_600_000).toISOString().slice(0, 10);',
    trigger: ["import { channelText } from '../modules/notifications/channel';", "channelText({ id: 'a', title: 'Driver', organization: 'Org', place: null, deadline: null })"],
    hidden: hidden("import { channelText } from '../modules/notifications/channel';", "const text = channelText({ id: 'a', title: 'Driver', organization: 'Org', place: null, deadline: null }); expect(text).toContain('Driver'); expect(text).not.toContain('Apply by');"),
  },
  {
    id: 'plain-sms', file: 'modules/notifications/service.ts',
    find: "if (type === 'application.status' && ['SHORTLISTED', 'ACCEPTED', 'REJECTED'].includes(String(payload.status))) {",
    replace: "if (type === 'application.status' && ['SHORTLISTED', 'ACCEPTED', 'REJECTED'].includes((payload.status as string).toString())) {",
    trigger: ["import { smsTextFor } from '../modules/notifications/service';", "smsTextFor('application.status', {})"],
    hidden: hidden("import { smsTextFor } from '../modules/notifications/service';", "expect(smsTextFor('application.status', {})).toBeNull(); expect(smsTextFor('application.status', { status: 'ACCEPTED' })).toContain('status');"),
  },
  {
    id: 'unknown-experience', file: 'modules/matching/components.ts',
    find: '.reduce((sum, e) => sum + yearsBetween(e.start, e.end ?? now), 0);',
    replace: '.reduce((sum, e) => sum + yearsBetween(e.start, e.end!), 0);',
    trigger: ["import { relevantYears } from '../modules/matching/components';", "relevantYears({ categoryId: 'c' } as never, { experiences: [{ categoryId: 'c', start: new Date('2020-01-01'), end: null }], categoryId: null, yearsExperience: 0 } as never)"],
    hidden: hidden("import { relevantYears } from '../modules/matching/components';", "expect(relevantYears({ categoryId: 'c' } as never, { experiences: [{ categoryId: 'c', start: new Date('2020-01-01'), end: null }], categoryId: null, yearsExperience: 0 } as never, new Date('2022-01-01'))).toBe(2);"),
  },
];
