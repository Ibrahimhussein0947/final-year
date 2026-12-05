// What a proposed fix may contain, and how it is applied. No dependencies: the job that can write to the repository
// runs this on a clean checkout without installing anything.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const LIMITS = { files: 5, changedLines: 200, testLines: 150 };

const SOURCE = /^apps\/(api|web)\/src\/[\w./-]+\.(ts|tsx)$/;
// Who may do what, secrets, set-up and the self-healing code itself stay in human hands.
const PROTECTED = [
  /^apps\/api\/src\/(app|server)\.ts$/,
  /^apps\/api\/src\/(middleware|config|scripts)\//,
  /^apps\/api\/src\/modules\/(auth|admin|files|health)\//,
  /^apps\/api\/src\/lib\/(security|secretBox|totp|prisma)\.ts$/,
  /^apps\/api\/src\/tests\//,
  /^apps\/web\/src\/app\/auth\.tsx$/,
  /^apps\/web\/src\/lib\/api\.ts$/,
  /\.test\.tsx?$/,
];
const NEW_TEST = /^apps\/(api\/src\/tests|web\/src\/lib)\/ai-fix-[a-z0-9-]{1,60}\.test\.tsx?$/;
const GUARDS = /\b(requireAuth|requireRole|enforceAdminLevel|validateBody|rateLimit)\b/g;

const clean = (p) => typeof p === 'string' && !p.includes('\\') && !p.includes('..') && path.posix.normalize(p) === p && !path.posix.isAbsolute(p);
const lines = (s) => s.split('\n').length;
const count = (s, re) => (s.match(re) ?? []).length;

export const mayChange = (p) => clean(p) && SOURCE.test(p) && !PROTECTED.some((re) => re.test(p));

/** Checks the whole fix against the repository and returns the new file contents. Writes nothing. */
export function prepare(fix, root) {
  const problems = [];
  const files = new Map();
  const changes = Array.isArray(fix?.changes) ? fix.changes : [];
  if (!changes.length) problems.push('there are no changes');
  let changed = 0;
  for (const c of changes) {
    if (!mayChange(c?.path)) { problems.push(`may not change ${c?.path}`); continue; }
    if (typeof c.find !== 'string' || !c.find || typeof c.replace !== 'string') { problems.push(`incomplete change in ${c.path}`); continue; }
    const full = path.join(root, c.path);
    if (!existsSync(full)) { problems.push(`${c.path} does not exist`); continue; }
    const before = files.get(c.path)?.after ?? readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
    const find = c.find.replace(/\r\n/g, '\n');
    const at = before.indexOf(find);
    if (at < 0 || before.indexOf(find, at + 1) >= 0) { problems.push(`the text to replace must occur exactly once in ${c.path}`); continue; }
    const after = before.slice(0, at) + c.replace.replace(/\r\n/g, '\n') + before.slice(at + find.length);
    const original = files.get(c.path)?.original ?? before;
    if (count(after, GUARDS) < count(original, GUARDS)) problems.push(`${c.path}: a permission or input check would be removed`);
    changed += Math.max(lines(find), lines(c.replace));
    files.set(c.path, { original, after });
  }
  if (files.size > LIMITS.files) problems.push(`more than ${LIMITS.files} files`);
  if (changed > LIMITS.changedLines) problems.push(`more than ${LIMITS.changedLines} changed lines`);

  const test = fix?.test;
  if (!test || !clean(test.path) || !NEW_TEST.test(test.path) || typeof test.content !== 'string') problems.push('a new test file named ai-fix-<name>.test.ts is required');
  else if (existsSync(path.join(root, test.path))) problems.push('the test file already exists');
  else if (lines(test.content) > LIMITS.testLines) problems.push(`the test is longer than ${LIMITS.testLines} lines`);

  if (problems.length) throw new Error(`The fix is refused:\n- ${problems.join('\n- ')}`);
  return { sources: [...files].map(([p, f]) => ({ path: p, content: f.after })), test };
}

export function apply(fix, root, part = 'all') {
  const ready = prepare(fix, root);
  const out = [...(part === 'test' ? [] : ready.sources), ...(part === 'sources' ? [] : [ready.test])];
  for (const f of out) {
    mkdirSync(path.dirname(path.join(root, f.path)), { recursive: true });
    writeFileSync(path.join(root, f.path), f.content);
  }
  return out.map((f) => f.path);
}
