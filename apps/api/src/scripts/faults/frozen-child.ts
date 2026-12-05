// A process that freezes on purpose, run by the fault experiments with the watchdog on or off.
import { startWatchdog } from '../../modules/health/watchdog';

const [mode, marker] = process.argv.slice(2);
if (mode === 'watchdog') startWatchdog({ timeoutMs: 5000, tickMs: 250, marker });
setTimeout(() => {
  process.stdout.write('freezing\n');
  for (;;) { /* never comes back */ }
}, 500);
