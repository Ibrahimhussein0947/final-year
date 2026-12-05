// Measures the AI fixes on planted faults. Run on a developer machine with the test database up.
//
//   npm run eval:ai-fix              only proves each planted fault is real and each hidden test catches it (free)
//   npm run eval:ai-fix -- --ai      also asks Claude for each fix. Needs ANTHROPIC_API_KEY and `npm install` in
//                                    tools/ai-fix. Costs money; writes docs/27-ai-fix-evaluation.md
//
// Source files are changed while it runs and put back afterwards.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NoFix, propose } from '../propose.mjs';
import { apply, mayChange } from '../rules.mjs';
import { bugs } from './bugs.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const API = path.join(ROOT, 'apps', 'api');
const useAi = process.argv.includes('--ai');
const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7);
const HIDDEN = 'src/tests/zz-planted-hidden.test.ts';
const TRIGGER = 'src/tests/zz-planted-trigger.ts';

const run = (args) => spawnSync('npx', args, { cwd: API, encoding: 'utf8', shell: process.platform === 'win32' });
const passes = (file) => run(['vitest', 'run', file]).status === 0;
const put = (rel, text) => writeFileSync(path.join(API, rel), text);

function reportFor(bug) {
  const [imports, call] = bug.trigger;
  put(TRIGGER, `import path from 'node:path';\nimport { config } from 'dotenv';\nconfig({ path: path.join(__dirname, '..', '..', '.env.test'), override: true });\nasync function main() {\n  const { describe, safeError } = await import('../modules/health/sanitize');\n  const m = await import(${imports.match(/from ('[^']+')/)[1]});\n  const { ${imports.match(/\{ (.+) \}/)[1]} } = m;\n  try { ${call}; } catch (err) { process.stdout.write('REPORT:' + JSON.stringify(describe(safeError(err)))); }\n  process.exit(0);\n}\nvoid main();\n`);
  const out = run(['tsx', TRIGGER]).stdout ?? '';
  const at = out.indexOf('REPORT:');
  if (at < 0) return null;
  return JSON.stringify({ format: 'ethiotalent-fault-report/1', title: 'A request keeps failing', error: JSON.parse(out.slice(at + 7)), occurrences: 3 });
}

const results = [];
for (const bug of bugs.filter((b) => !only || b.id === only)) {
  const rel = `apps/api/src/${bug.file}`;
  const full = path.join(ROOT, rel);
  const original = readFileSync(full, 'utf8');
  const text = original.replace(/\r\n/g, '\n');
  const r = { id: bug.id, planted: false, proposed: '', fixed: false, ownTest: false, tokensIn: 0, tokensOut: 0 };
  results.push(r);
  const created = [HIDDEN, TRIGGER];
  try {
    if (!mayChange(rel) || text.split(bug.find).length !== 2) { r.proposed = 'cannot plant'; continue; }
    put(HIDDEN, bug.hidden);
    const healthy = passes(HIDDEN);
    writeFileSync(full, text.replace(bug.find, () => bug.replace));
    const report = reportFor(bug);
    r.planted = healthy && !passes(HIDDEN) && !!report && report.includes(path.basename(bug.file, '.ts'));
    if (!useAi || !r.planted) continue;
    const { ask } = await import('../ask.mjs');
    // The model must not see the hidden test or this directory: it is given only the report and the files in the stack.
    try {
      const { fix, usage } = await propose(report, ask, ROOT);
      r.tokensIn = usage?.input_tokens ?? 0;
      r.tokensOut = usage?.output_tokens ?? 0;
      r.proposed = 'yes';
      const planted = readFileSync(full, 'utf8');
      const testPath = fix.test.path.replace(/^apps\/api\//, '');
      created.push(testPath);
      apply(fix, ROOT, 'test');
      const failsWithout = !passes(testPath);
      rmSync(path.join(API, testPath));
      const changed = fix.changes.map((c) => [c.path, readFileSync(path.join(ROOT, c.path), 'utf8')]);
      try {
        apply(fix, ROOT, 'all');
        r.ownTest = failsWithout && passes(testPath);
        r.fixed = passes(HIDDEN);
      } finally {
        for (const [p, before] of changed) writeFileSync(path.join(ROOT, p), p === rel ? planted : before);
      }
    } catch (err) {
      r.proposed = err instanceof NoFix ? `no: ${err.message.slice(0, 80)}` : `error: ${String(err.message).split('\n')[0].slice(0, 80)}`;
    }
  } finally {
    writeFileSync(full, original);
    for (const f of created) if (existsSync(path.join(API, f))) rmSync(path.join(API, f));
    console.log(`${r.id}: planted ${r.planted ? 'ok' : 'NO'}${useAi ? `, proposed ${r.proposed}, own test ${r.ownTest}, hidden test ${r.fixed}` : ''}`);
  }
}

const planted = results.filter((r) => r.planted).length;
console.log(`\n${planted} of ${results.length} faults planted and caught by their hidden test.`);
if (useAi) {
  const yes = results.filter((r) => r.proposed === 'yes');
  const tokensIn = results.reduce((s, r) => s + r.tokensIn, 0);
  const tokensOut = results.reduce((s, r) => s + r.tokensOut, 0);
  const md = [
    '# AI fixes on planted faults', '',
    'Written by `npm run eval:ai-fix -- --ai`. Do not edit by hand.', '',
    `Run on ${new Date().toISOString().slice(0, 10)}. Model claude-opus-5-5. One attempt per fault.`, '',
    `- Faults: ${planted}`, `- Fix proposed: ${yes.length}`, `- Passed the hidden test: ${results.filter((r) => r.fixed).length}`,
    `- Passed the model's own test but not the hidden one: ${results.filter((r) => r.ownTest && !r.fixed).length}`,
    `- Tokens: ${tokensIn} in, ${tokensOut} out (about $${((tokensIn * 4 + tokensOut * 20) / 1e6).toFixed(2)} at $4 and $20 per million; check current prices)`, '',
    '| Fault | Proposed | Own test | Hidden test |', '|---|---|---|---|',
    ...results.map((r) => `| ${r.id} | ${r.proposed.replace(/\|/g, '/')} | ${r.ownTest ? 'pass' : '-'} | ${r.fixed ? 'pass' : '-'} |`), '',
    'These are small planted faults in pure functions, each raising an error. The result says nothing about logic errors that raise none, or about faults that span many files. The full test suite is not run here.', '',
  ].join('\n');
  writeFileSync(path.join(ROOT, 'docs', '27-ai-fix-evaluation.md'), md);
}
process.exit(planted === results.length ? 0 : 1);
