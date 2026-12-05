// Run as its own process by health.test.ts: an error nobody catches, with someone's details in its message.
import { installCrashHandlers } from '../../modules/health/runtime';

installCrashHandlers();
setTimeout(() => { throw new Error('could not greet abebe@example.com on +251911223344'); }, 100);
