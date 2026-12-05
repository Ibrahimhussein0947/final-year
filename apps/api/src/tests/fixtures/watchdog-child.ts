// Run as its own process by health.test.ts, because the watchdog ends the process it is in.
import { startWatchdog } from '../../modules/health/watchdog';

const [mode, marker] = process.argv.slice(2);
startWatchdog({ timeoutMs: 1500, tickMs: 100, marker });
if (mode === 'freeze') setTimeout(() => { for (;;) { /* the main thread never comes back */ } }, 500);
else setTimeout(() => process.exit(0), 3500);
