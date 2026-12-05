// node tools/ai-fix/apply.mjs fix.json
import { readFileSync } from 'node:fs';
import { apply } from './rules.mjs';

for (const p of apply(JSON.parse(readFileSync(process.argv[2], 'utf8')), process.cwd())) console.log('changed', p);
