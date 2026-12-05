# Self-healing: design

**Status: step 1 of the build order (section 8) is built; see section 11. Everything else is design only.**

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
- Anthropic's official TypeScript SDK, model `claude-opus-5-5`, structured output, with refusals and cut-off replies treated as "no fix".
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
| Reading it | `GET /admin/incidents` (administrators). The screen comes in step 2 | |

A crash or freeze is marked resolved once the new process has run for 10 minutes. A database outage is noticed when a health check runs (Docker every 15 s, the API itself every 30 s), so a shorter blip can be missed.

**Deploying:** run `prisma migrate deploy`. The API must not be process number 1 in its container, because Linux then ignores the watchdog's kill: `docker-compose.prod.yml` sets `init: true`, and `docker run` needs `--init`.

**Checked:**
- `health.test.ts`, including real child processes that freeze and crash.
- In throwaway containers on the existing API image: with `--init` a frozen process was killed (exit 137) and a restart policy kept restarting it; without `--init` it stayed running and frozen.
- The API run locally against the test database through a proxy that was then cut: not ready after about 2 s while still live, the incident kept on disk, and written and resolved after the connection returned.

**Not checked:** the full production Docker stack with these changes, and the images were not rebuilt.
