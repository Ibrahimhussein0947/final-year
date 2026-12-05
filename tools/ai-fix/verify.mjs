// Applies a fix and proves it: the new test fails without the change and passes with it, then types and all tests.
// This runs code written by a model, so the job that calls it must hold no secrets and no write permission.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { apply } from './rules.mjs';

const root = process.cwd();
const fix = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const workspace = fix.test?.path?.startsWith('apps/web/') ? 'apps/web' : 'apps/api';

function run(args) {
  console.log(`\n$ npx ${args.join(' ')}   (${workspace})`);
  return spawnSync('npx', args, { cwd: path.join(root, workspace), stdio: 'inherit', shell: process.platform === 'win32' }).status === 0;
}
function fail(why) {
  console.error(`\nNot verified: ${why}`);
  process.exit(1);
}

const testFile = () => path.posix.relative(workspace, fix.test.path);
apply(fix, root, 'test');
if (run(['vitest', 'run', testFile()])) fail('the new test passes without the fix, so it proves nothing');
// apply() refuses an existing test file, so only the sources are written now
const { rmSync } = await import('node:fs');
rmSync(path.join(root, fix.test.path));
apply(fix, root, 'all');
if (!run(['vitest', 'run', testFile()])) fail('the new test still fails with the fix');
if (!run(['tsc', '--noEmit'])) fail('type errors');
if (!run(['vitest', 'run'])) fail('other tests fail');
console.log('\nVerified.');
