# Self-healing: design

**Status: all seven steps of the build order (section 8) are built; sections 11 to 14 say what was checked and what was not. The AI part (steps 6 and 7) has not yet made a real request or run on GitHub.**

## 1. Goal
When something breaks, the platform should notice, apply a safe remedy, record what happened, and ask a person when it cannot cope. For faults in the code itself, an AI proposes a fix that a person reviews.

It will not heal every fault. Wrong business rules, bugs that raise no error, and a dead server are outside what it can repair.

## 2. What exists today

| Fault | Today | Gap |
|---|---|---|
| API process crashes | Docker restarts it (`restart: unless-stopped`) | No record, no alert |
| API alive but stuck | Docker marks it unhealthy | Plain Docker Compose does not restart an unhealthy container |
| Database unreachable | `/health` fails | Only one check; nobody is told |
| AI service down | Matching falls back to rules, 30 s pause (`integrations/aiClient.ts`) | Not recorded |
| Email or SMS fails | Written to the delivery log | Never retried; the message text is not stored |
| Background job fails (5 loops in `server.ts`) | A warning in the log | Nobody sees it; a job that silently stops is not noticed |
| Unexpected error in a request | Logged, user gets "Something went wrong" | Not grouped or counted |

## 3. Shape

```
 probes ─┐
 errors ─┼─> incidents ──> remedy (fixed list) ──> verify ──> resolved
 jobs  ──┘       │                                   │
                 │                                   └─ still failing ──> alert a person
                 └─ code fault ──> admin reviews report ──> AI proposes patch
                                   ──> tests ──> pull request ──> person merges
```

## 4. Level 1: recover
- **Two health checks.** `/health/live` (the process responds) and `/health/ready` (the database answers). A database outage must not cause endless restarts of a healthy API.
- **Freeze watchdog.** A worker thread expects a heartbeat from the main thread and ends the process if it stops, so Docker restarts it. This avoids giving any container control of Docker.
- **Last-resort handlers.** On an uncaught exception: record it, close cleanly, exit, restart.
- **Retries.** An outbox table for email, SMS and Telegram with a growing delay and a limit. The message is removed once sent or given up, so text is not kept longer than needed. One-time codes are never retried after they expire.

## 5. Level 2: detect and respond
- **Probes** every 30 s: database, AI service, message providers (from recent results, without sending test messages), disk space for uploads, antivirus when enabled, backup age.
- **Job heartbeats.** Each background loop records its last success. Missing three runs opens an incident.
- **Error grouping.** Unexpected errors are grouped by a fingerprint (error type and top frames in our code) and counted.
- **Circuit breakers.** After repeated failures a provider is paused, then tried again with one request.
- **Incidents.** New tables `Incident` and `IncidentAction`. While the database is down, incidents are held in memory and a local file, then written.
- **Admin screen** (`/admin/health`): open incidents, what was tried, whether it worked. Read-only administrators cannot act.
- **Alerts** by Telegram or email when a remedy fails, limited to avoid floods.

Remedies come from a fixed list in code. Each has a limit and a check that it worked.

| Condition | Remedy | Check |
|---|---|---|
| AI service failing | Open the breaker, use rules | A probe request succeeds |
| Message provider failing | Pause sending, keep the outbox | One queued message goes out |
| Background job stopped | Restart that loop | Next heartbeat arrives |
| Memory above limit | Finish open requests, exit | Process back and ready |
| Database unreachable | Reconnect with backoff, report not ready | Query succeeds |
| Disk nearly full | Alert only (never delete user files) | Space recovered |

## 6. Level 3: AI proposes code fixes

### Flow
1. A repeated code fault opens an incident with a **sanitized report**: error type, stack frames, route, count and app version. No request bodies, names, phone numbers, emails or tokens.
2. An administrator reads the report and starts a GitHub Actions workflow with it. Nothing is sent automatically in the first version.
3. **Propose** (job 1): a script gathers the files named in the stack, and Claude returns a diagnosis, a patch and a new test in a fixed JSON shape.
4. **Verify** (job 2): the patch is applied. The new test must fail without the fix and pass with it, then type checks and the full test suite run.
5. **Open** (job 3): only if verification passed, a pull request is opened with the diagnosis. **A person reviews and merges.**

If the model is unsure, or verification fails twice, the workflow stops and says so.

### Safety rules
Error text can contain words typed by users, so the AI may be fed instructions by an attacker. Generated code also runs during tests.

- The production server holds no AI key and no repository write access.
- The job that runs generated code has **no secrets and no write permission**.
- The job with write permission never runs generated code.
- Patches may only touch application source and tests. Rejected: `.github/`, `infra/`, migrations, dependency files, environment files, authentication and permission code.
- Existing tests may not be edited or deleted.
- Size limit (for example 5 files, 200 changed lines).
- No automatic merge and no automatic deployment.
- At most a few runs a day, with a spending limit set in the Anthropic console.

### AI service
- Anthropic's official TypeScript SDK (installed only in `tools/ai-fix`), model `claude-opus-5-5`, structured output, with refusals and cut-off replies treated as "no fix".
- This is a fixed pipeline of single requests. An agent that explores the repository itself could come later if the files in the stack trace prove too little.
- Cost: at $4 per million input tokens and $20 per million output tokens, a run using 30,000 in and 5,000 out costs about $0.22. Real sizes are not measured yet.
- Source files and the sanitized report are sent to Anthropic. The privacy documentation must say so.
- You add the API key yourself as a GitHub Actions secret. It is never committed.

## 7. How we prove it works
**Fault injection** (test environment only):

| Experiment | Measure |
|---|---|
| Stop the AI service | Time to fallback; failed user requests |
| Stop the database for 60 s | Time to detect and to recover |
| Freeze the API | Time to restart |
| Make the email provider fail | Messages eventually delivered or lost |
| Stop a background job | Time to detect and restart |

Run each several times, with and without self-healing, and report both.

**AI fixes:** plant about 10 known bugs, keeping a hidden test for each. Report how many got a patch, how many passed the hidden test, how many passed your tests but were still wrong, and the cost. A low success rate is a valid result if it is measured honestly.

## 8. Build order

| Step | Content | Depends on |
|---|---|---|
| 1 | Health checks, watchdog, incident tables, job heartbeats | |
| 2 | Probes, breakers, remedies, admin screen | 1 |
| 3 | Outbox, retries, alerts | 1 |
| 4 | Fault injection scripts and measurements | 2, 3 |
| 5 | Error grouping and sanitized reports | 1 |
| 6 | AI fix workflow | 5, working CI |
| 7 | Planted-bug evaluation | 6 |

Before step 6, confirm that CI passes on GitHub; the comment in `ci.yml` says it has not been run there. The full API suite also took about 17 minutes locally, so each AI fix attempt will be slow.

## 9. Limits
- One API process is assumed. Several would need shared breaker state and one job runner.
- The monitor runs on the same server as the app. If the server dies, only an outside uptime check can tell you.
- Passing tests does not prove a fix is right. Review is required.

## 10. Decisions for you
1. Is an Anthropic API key with a small budget available for level 3?
2. Where should alerts go: Telegram, email or both?
3. Is there a real server to deploy to, or will the demonstration run locally?

## 11. Built so far: step 1

| Part | How it works | Code (`apps/api/src/modules/health/`) |
|---|---|---|
| Health checks | `GET /health/live` (the process answers); `GET /health/ready` and `/health` (the database answers within 2 s, otherwise 503) | `checks.ts` |
| Incident log | Tables `Incident` and `IncidentAction`; one open incident per fault, repeats counted. While the database is down, entries wait in a file in `HEALTH_DIR` | `incidents.ts`, `store.ts` |
| What is stored | Error type, masked first line of the message, stack frames from our code. Database errors keep only the code. Masking is by pattern and cannot catch everything, such as a person's name inside a message | `sanitize.ts` |
| Crashes | An uncaught error is written to disk and the process exits; the next start records it | `runtime.ts` |
| Freeze watchdog | A second thread ends the API after `WATCHDOG_TIMEOUT_S` (default 30 in production, off elsewhere) without a heartbeat | `watchdog.ts` |
| Job heartbeats | The five background loops report each run. Three failures in a row, or no success for three intervals, opens an incident; the next success closes it | `jobs.ts` |
| Reading it | `GET /admin/incidents` (administrators) and the screen added in step 2 | `adminRoutes.ts` |

A crash or freeze is marked resolved once the new process has run for 10 minutes. A database outage is noticed when a health check runs (Docker every 15 s, the API itself every 30 s), so a shorter blip can be missed.

**Deploying:** run `prisma migrate deploy`. The API must not be process number 1 in its container, because Linux then ignores the watchdog's kill: `docker-compose.prod.yml` sets `init: true`, and `docker run` needs `--init`.

**Checked:**
- `health.test.ts`, including real child processes that freeze and crash.
- In throwaway containers on the existing API image: with `--init` a frozen process was killed (exit 137) and a restart policy kept restarting it; without `--init` it stayed running and frozen.
- The API run locally against the test database through a proxy that was then cut: not ready after about 2 s while still live, the incident kept on disk, and written and resolved after the connection returned.

**Not checked:** the full production Docker stack with these changes, and the images were not rebuilt.

## 12. Built so far: step 2

The API checks its dependencies every 30 s. A check that fails often enough in a row opens an incident, applies its remedy if it has one, and closes the incident when the check passes. Remedies are a fixed list in the code.

| Check | Raised when | What is done |
|---|---|---|
| AI matching service | Two failures | A circuit breaker pauses calls (30 s, doubling to 5 min) and matching uses the rules. The check bypasses the pause, so recovery is noticed |
| Email, SMS | The last three real messages of the past 24 h failed | Alert only. No test messages are sent |
| Disk for uploads | Less than `DISK_MIN_FREE_MB` (500) free, twice | Alert only |
| Virus scanner | Two failed pings | Alert only; `CLAMAV_REQUIRED` already decides whether uploads are refused |
| Backups | `BACKUP_DIR` is set and the newest database copy is older than `BACKUP_MAX_AGE_HOURS` (48) or missing | Alert only |
| API memory | Above `MEMORY_LIMIT_MB` (off by default), four times | The API finishes open requests and exits so that it is started again; not within 10 minutes of a start |
| Background job | No success for three intervals | The silent run is abandoned and a new one started, at most twice an hour; then it is left for a person |

Code: `probes.ts`, `breaker.ts`, `jobs.ts`. The screen is **Administration → System → Incidents**: current checks, jobs, incidents and what was done about each. Open incidents are also counted on the administrator overview. A full administrator can run the checks at once or close an incident with a note; a fault that is still there is raised again. Other administrator levels can only read.

**Left out on purpose:**
- Telegram sending has no check of its own; its queue shows on the screen.
- The memory restart and the crash recovery need something that starts the process again (Docker restart policy or a process manager).
- Abandoning a job run does not cancel it. This relies on each job claiming a piece of work before doing it.
- Check results and restart counts are kept in memory, so they start again with the process, and with several API processes each would check for itself.

**Checked:**
- `healing.test.ts` and `health.test.ts`.
- Locally in the browser: with the AI service down the incident appeared with its remedy; closing it by hand raised it again; once a stand-in service answered on the same address it was resolved without help.

**Not checked:** the memory restart in a running server, the virus scanner check against a real ClamAV, and the production Docker stack.

## 13. Built so far: step 3 (retries and alerts)

| Part | How it works |
|---|---|
| Outbox | A failed SMS, email or Telegram alert is kept (address and text encrypted) and tried again after 1, 5, 30 and 120 minutes, for at most 12 hours. The row is deleted once sent or given up. A refused address is not retried |
| One-time codes | Retried quickly and only until they expire; a newer code replaces a waiting one |
| Paused provider | After three failures in a row, new messages wait and one is tried from time to time (1 min, doubling to 15). When one gets through, everything waiting is due at once |
| Alerts | An incident still open after `ALERT_AFTER_MINUTES` (5) is reported to `ALERT_EMAIL` and/or `ALERT_TELEGRAM_CHAT_ID`: our own titles only, at least 15 minutes apart, at most 20 a day. A database outage is reported from memory |

Code: `modules/notifications/outbox.ts`, `modules/health/alerts.ts`. A message can arrive twice if the provider accepted it and the answer was lost. A message waiting for SMS or email is still sent if the person switches that channel off in the meantime.

## 14. Built so far: steps 4 to 7

**Error grouping (step 5).** An unexpected error in a request that happens three times within an hour opens an incident holding the error type, masked message, our stack frames, the route pattern and `APP_VERSION`. Pages that fail in a browser are contained by an error boundary (the menu keeps working; a replaced app version is reloaded once) and reported to `POST /client-errors`. Anyone can post there, so little is kept, at most ten browser incidents are open at a time, and they are never offered to the AI. Groups are counted in memory.

**Fault experiments (step 4).** `npm run faults -w @ethiotalent/api` writes [26-fault-experiments.md](26-fault-experiments.md). The first run showed that waiting messages stayed delayed long after a provider recovered (slowest 228 min after a 120 min outage); releasing them on recovery brought this to 123 min.

**AI fixes (step 6).** `tools/ai-fix/` and `.github/workflows/ai-fix.yml`. An administrator copies the fault report from the Incidents screen and starts the workflow. Beyond section 6: changes are exact text replacements; authentication, administration, file access, configuration, the self-healing code and existing tests cannot be changed; a change that removes a permission or input check is refused; the new test must fail without the fix; the job that opens the pull request checks that the fix file is the one first produced.

To switch it on: add the repository secret `ANTHROPIC_API_KEY`, allow GitHub Actions to create pull requests, and set a spending limit in the Anthropic console. A pull request opened by a workflow does not start the CI workflow by itself.

**Evaluation (step 7).** `npm run eval:ai-fix` plants ten faults and proves that each hidden test catches its fault (10 of 10). `npm run eval:ai-fix -- --ai` asks for the fixes and writes the results; **it has not been run**, so nothing is known yet about how well the AI fixes anything.

The SDK call (`ask.mjs`) is tested against a stand-in for the API on the same computer (`npm run test:ai-fix:sdk`); this showed that the SDK's `parse` helper throws on a cut-off answer, so the answer is read by hand.

**Not checked:** a request to the real API, the AI workflow on GitHub, alerts and retries against real providers, and the production Docker stack.

