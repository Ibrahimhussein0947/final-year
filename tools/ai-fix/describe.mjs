// The text of the pull request. The model's words are quoted, with mentions and closing keywords defused.
import { readFileSync } from 'node:fs';

const fix = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const quoted = String(fix.diagnosis).slice(0, 1500).replace(/@/g, '(at)').replace(/#(?=\d)/g, 'no. ').split('\n').map((l) => `> ${l}`).join('\n');
console.log([
  'A fix proposed by Claude for a fault reported by the running platform. **Read it as you would a stranger\'s change.**',
  '',
  'The diagnosis, in the model\'s words:',
  '',
  quoted,
  '',
  'Checked automatically: the new test failed without the change and passed with it, and the types and all existing tests passed. That does not show that the change is right.',
].join('\n'));
