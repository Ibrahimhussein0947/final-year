# Fault experiments

Written by `npm run faults -w @ethiotalent/api`. Do not edit by hand; run it again.

Run on 2026-12-05, Windows_NT 10.0.26300, 8 CPU threads, Node v24.12.0. One developer computer, so the times show orders of magnitude, not what a server would do.

## The AI service stops answering

A stand-in service accepts requests and never answers. 10 requests one after another, 4 s time limit each.

| Measure | With self-healing | Without |
|---|---|---|
| Total time spent waiting | 4.2 s | 40.1 s |
| Requests that waited for the full limit | 1 | 10 |
| Back in use after the service answers again | on the next check (then under 0.1 s; checks run every 30 s) | on the next request |

## The e-mail provider is down

The real queue with a stand-in provider and a **simulated clock**; the queue is run every 30 simulated seconds. Every message is sent while the provider is down. Without the queue each message gets one attempt.

| Measure | With self-healing | Without |
|---|---|---|
| Provider down 0.5 min: delivered of 20 | 20, slowest after 2 min (23 attempts) | 0 |
| Provider down 3 min: delivered of 20 | 20, slowest after 4 min (23 attempts) | 0 |
| Provider down 20 min: delivered of 20 | 20, slowest after 33 min (27 attempts) | 0 |
| Provider down 120 min: delivered of 20 | 20, slowest after 123 min (33 attempts) | 0 |
| Provider down 800 min: delivered of 20 | 0 (54 attempts) | 0 |

## The API process freezes

A process enters an endless loop. Watchdog limit 5 s here (30 s by default in production). 3 run(s); one run without, watched for 20 s.

| Measure | With self-healing | Without |
|---|---|---|
| Frozen process ended | 3 of 3, after 5.1 s (5.1 s to 5.2 s) | not within 20 s |

## A background job gets stuck

A job that runs every second never returns from its first run; the monitor looks every 0.5 s. With real jobs the time scales with their interval (about three intervals). 3 run(s); one run without, watched for 15 s.

| Measure | With self-healing | Without |
|---|---|---|
| Job working again | 3 of 3, after 3.2 s (3.2 s to 3.2 s) | not within 15 s |

## The database goes away

The real API reaches the test database through a proxy that is cut for 15 s. Health is asked continuously, which is more often than in production (every 15 to 30 s). 3 run(s). The database client reconnects by itself either way; what self-healing adds is an honest readiness answer without restarting the API, and a record.

| Measure | With self-healing | Without |
|---|---|---|
| Reported not ready | 3 of 3, after under 0.1 s (under 0.1 s to under 0.1 s) | the old health check did the same |
| Process stayed alive (not restarted) | 3 of 3 | yes |
| Ready again after the database returned | 3 of 3, after under 0.1 s (under 0.1 s to under 0.1 s) | on its own |
| Outage recorded and closed | 3 of 3 | no record |
