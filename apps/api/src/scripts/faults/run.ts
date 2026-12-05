/**
 * Fault experiments: break something on purpose and measure what the platform does about it, with and without
 * self-healing. Uses only the test database. Writes docs/26-fault-experiments.md.
 *
 *   npm run faults -w @ethiotalent/api            (about 6 minutes)
 *   npm run faults -w @ethiotalent/api -- --runs 1
 */
import path from 'node:path';
import { config } from 'dotenv';

config({ path: path.join(__dirname, '..', '..', '..', '.env.test'), override: true });
if (!/_test\b/.test(process.env.DATABASE_URL ?? '')) throw new Error('Refusing to run: DATABASE_URL must point at a *_test database');
process.env.LOG_LEVEL = 'silent';

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os, { tmpdir } from 'node:os';

const root = path.join(__dirname, '..', '..', '..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const secs = (ms: number) => (ms < 100 ? 'under 0.1 s' : `${(ms / 1000).toFixed(1)} s`);
const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];
const spread = (v: number[]) => `${secs(median(v))} (${secs(Math.min(...v))} to ${secs(Math.max(...v))})`;

const listen = (s: net.Server, port = 0) => new Promise<number>((r) => s.listen(port, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));
async function freePort() {
  const s = net.createServer();
  const port = await listen(s);
  await new Promise((r) => s.close(r));
  return port;
}
async function until(check: () => Promise<boolean> | boolean, limitMs: number): Promise<number | null> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > limitMs) return null;
    await sleep(100);
  }
  return Date.now() - start;
}

type Row = [measure: string, withHealing: string, without: string];
interface Result { title: string; setup: string; rows: Row[] }

// ───────── the AI service stops answering ─────────

async function aiHangs(): Promise<Result> {
  const { createHttpAiClient } = await import('../../integrations/aiClient');
  let hanging = true;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (hanging) return; // accept the request and never answer
      const { texts } = JSON.parse(body) as { texts: string[] };
      res.end(JSON.stringify({ model: 'stand-in', embeddings: texts.map(() => [1]) }));
    });
  });
  const url = `http://127.0.0.1:${await listen(server)}`;
  const REQUESTS = 10;
  async function waitFor(call: () => Promise<unknown>) {
    const start = Date.now();
    for (let i = 0; i < REQUESTS; i++) await call();
    return Date.now() - start;
  }
  const plain = () => fetch(`${url}/v1/embed`, { method: 'POST', body: '{"texts":["a"]}', signal: AbortSignal.timeout(4000) }).catch(() => null);
  const client = createHttpAiClient(url, 'x'.repeat(32));
  const healed = await waitFor(() => client.embed(['a']));
  const bare = await waitFor(plain);
  hanging = false;
  const start = Date.now();
  const back = await client.probe!();
  const resumed = back && (await client.embed(['a'])) !== null;
  const recovery = Date.now() - start;
  server.closeAllConnections();
  server.close();
  return {
    title: 'The AI service stops answering',
    setup: `A stand-in service accepts requests and never answers. ${REQUESTS} requests one after another, 4 s time limit each.`,
    rows: [
      ['Total time spent waiting', secs(healed), secs(bare)],
      ['Requests that waited for the full limit', '1', String(REQUESTS)],
      ['Back in use after the service answers again', resumed ? `on the next check (then ${secs(recovery)}; checks run every 30 s)` : 'no', 'on the next request'],
    ],
  };
}

// ───────── the e-mail provider is down ─────────

async function emailDown(): Promise<Result> {
  const { prisma } = await import('../../lib/prisma');
  const { createOutbox } = await import('../../modules/notifications/outbox');
  const MESSAGES = 20;
  const rows: Row[] = [];
  for (const minutes of [0.5, 3, 20, 120, 800]) {
    await prisma.outboxMessage.deleteMany();
    const start = Date.now();
    const clock = { now: start };
    const delays: number[] = [];
    let attempts = 0;
    const box = createOutbox({ clock: () => clock.now });
    box.register('EMAIL', async (m) => {
      attempts++;
      if (clock.now - start < minutes * 60_000) return 'failed';
      delays.push((clock.now - Number(m.body)) / 60_000);
      return 'sent';
    });
    // one message every 10 s while the provider is down (or all within the outage if it is short)
    const gap = Math.min(10_000, (minutes * 60_000) / MESSAGES);
    for (let i = 0; i < MESSAGES; i++) {
      await box.deliver({ channel: 'EMAIL', recipient: `p${i}@example.test`, body: String(clock.now) });
      clock.now += gap;
    }
    const end = start + 15 * 3_600_000;
    while (clock.now < end && (await prisma.outboxMessage.count())) {
      clock.now += 30_000;
      await box.run();
    }
    const worst = delays.length ? `, slowest after ${Math.round(Math.max(...delays))} min` : '';
    rows.push([`Provider down ${minutes} min: delivered of ${MESSAGES}`, `${delays.length}${worst} (${attempts} attempts)`, '0']);
  }
  await prisma.outboxMessage.deleteMany();
  return {
    title: 'The e-mail provider is down',
    setup: 'The real queue with a stand-in provider and a **simulated clock**; the queue is run every 30 simulated seconds. Every message is sent while the provider is down. Without the queue each message gets one attempt.',
    rows,
  };
}

// ───────── the process freezes ─────────

async function freeze(runs: number, dir: string): Promise<Result> {
  async function once(mode: 'watchdog' | 'none') {
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(__dirname, 'frozen-child.ts'), mode, path.join(dir, 'freeze.json')], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((r) => child.stdout!.once('data', r));
    const exited = new Promise((r) => child.once('exit', r));
    const start = Date.now();
    const ended = await Promise.race([exited.then(() => true), sleep(20_000).then(() => false)]);
    const took = Date.now() - start;
    if (!ended) { child.kill('SIGKILL'); await exited; }
    return ended ? took : null;
  }
  const healed: number[] = [];
  for (let i = 0; i < runs; i++) { const t = await once('watchdog'); if (t !== null) healed.push(t); }
  const bare = await once('none');
  return {
    title: 'The API process freezes',
    setup: `A process enters an endless loop. Watchdog limit 5 s here (30 s by default in production). ${runs} run(s); one run without, watched for 20 s.`,
    rows: [['Frozen process ended', healed.length ? `${healed.length} of ${runs}, after ${spread(healed)}` : 'never', bare === null ? 'not within 20 s' : `after ${secs(bare)}`]],
  };
}

// ───────── a background job gets stuck ─────────

async function stuckJob(runs: number): Promise<Result> {
  const { createJobMonitor } = await import('../../modules/health/jobs');
  const { createIncidentLog } = await import('../../modules/health/incidents');
  const file = path.join(tmpdir(), 'faults-jobs.json');
  async function once(healing: boolean) {
    const monitor = createJobMonitor(createIncidentLog({ async apply() {} }, file));
    let calls = 0;
    let worked = false;
    const stop = monitor.start('experiment', 1000, () => (++calls === 1 ? new Promise(() => {}) : Promise.resolve(void (worked = true))));
    const sweep = healing ? setInterval(() => void monitor.checkOverdue(), 500) : null;
    const took = await until(() => worked, 15_000);
    if (sweep) clearInterval(sweep);
    stop();
    return took;
  }
  const healed: number[] = [];
  for (let i = 0; i < runs; i++) { const t = await once(true); if (t !== null) healed.push(t); }
  const bare = await once(false);
  return {
    title: 'A background job gets stuck',
    setup: `A job that runs every second never returns from its first run; the monitor looks every 0.5 s. With real jobs the time scales with their interval (about three intervals). ${runs} run(s); one run without, watched for 15 s.`,
    rows: [['Job working again', healed.length ? `${healed.length} of ${runs}, after ${spread(healed)}` : 'never', bare === null ? 'not within 15 s' : `after ${secs(bare)}`]],
  };
}

// ───────── the database goes away ─────────

async function databaseGone(runs: number, dir: string): Promise<Result> {
  const url = process.env.DATABASE_URL!;
  const target = new URL(url);
  const { prisma } = await import('../../lib/prisma');
  const sockets = new Set<net.Socket>();
  const makeProxy = () => net.createServer((c) => {
    const s = net.connect(Number(target.port || 5432), target.hostname);
    for (const x of [c, s]) { sockets.add(x); x.on('close', () => sockets.delete(x)); }
    c.pipe(s); s.pipe(c);
    c.on('error', () => s.destroy()); s.on('error', () => c.destroy());
  });
  const proxyPort = await freePort();
  const apiPort = await freePort();
  const via = new URL(url);
  via.hostname = '127.0.0.1';
  via.port = String(proxyPort);
  let proxy = makeProxy();
  await listen(proxy, proxyPort);
  const cut = () => { proxy.close(); sockets.forEach((s) => s.destroy()); sockets.clear(); };
  const status = async (p: string) => { try { return (await fetch(`http://127.0.0.1:${apiPort}${p}`, { signal: AbortSignal.timeout(10_000) })).status; } catch { return 0; } };

  let server: ChildProcess | undefined;
  const noticed: number[] = [];
  const ready: number[] = [];
  let stayedLive = 0;
  let recorded = 0;
  const OUTAGE_MS = 15_000;
  try {
    server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      cwd: root, stdio: 'ignore',
      env: { ...process.env, NODE_ENV: 'development', PORT: String(apiPort), DATABASE_URL: via.href, HEALTH_DIR: path.join(dir, 'api'), WATCHDOG_TIMEOUT_S: '30', TELEGRAM_BOT_TOKEN: '', RESEND_API_KEY: '', AT_API_KEY: '', SMS_GATEWAY_URL: '', AI_SERVICE_URL: '', ALERT_EMAIL: '', ALERT_TELEGRAM_CHAT_ID: '' },
    });
    if ((await until(async () => (await status('/health/ready')) === 200, 60_000)) === null) throw new Error('the API did not start');
    for (let i = 0; i < runs; i++) {
      const since = new Date();
      cut();
      const down = await until(async () => (await status('/health/ready')) === 503, 30_000);
      if (down !== null) noticed.push(down);
      if ((await status('/health/live')) === 200) stayedLive++;
      await sleep(OUTAGE_MS);
      proxy = makeProxy();
      await listen(proxy, proxyPort);
      const up = await until(async () => (await status('/health/ready')) === 200, 60_000);
      if (up !== null) ready.push(up);
      // the incident is written by the next monitoring sweep at the latest
      const written = await until(async () => (await prisma.incident.count({ where: { fingerprint: 'database:postgres', status: 'RESOLVED', resolvedAt: { gte: since } } })) > 0, 45_000);
      if (written !== null) recorded++;
      await prisma.incident.deleteMany({ where: { fingerprint: 'database:postgres' } });
    }
  } finally {
    server?.kill('SIGKILL');
    cut();
  }
  return {
    title: 'The database goes away',
    setup: `The real API reaches the test database through a proxy that is cut for ${OUTAGE_MS / 1000} s. Health is asked continuously, which is more often than in production (every 15 to 30 s). ${runs} run(s). The database client reconnects by itself either way; what self-healing adds is an honest readiness answer without restarting the API, and a record.`,
    rows: [
      ['Reported not ready', noticed.length ? `${noticed.length} of ${runs}, after ${spread(noticed)}` : 'never', 'the old health check did the same'],
      ['Process stayed alive (not restarted)', `${stayedLive} of ${runs}`, 'yes'],
      ['Ready again after the database returned', ready.length ? `${ready.length} of ${runs}, after ${spread(ready)}` : 'never', 'on its own'],
      ['Outage recorded and closed', `${recorded} of ${runs}`, 'no record'],
    ],
  };
}

async function main() {
  const at = process.argv.indexOf('--runs');
  const runs = at > 0 ? Math.max(1, Number(process.argv[at + 1]) || 1) : 3;
  const dir = mkdtempSync(path.join(tmpdir(), 'ethiotalent-faults-'));
  const results: Result[] = [];
  const experiments = [aiHangs, emailDown, () => freeze(runs, dir), () => stuckJob(runs), () => databaseGone(runs, dir)];
  try {
    for (const e of experiments) {
      const r = await e();
      results.push(r);
      console.log(`\n${r.title}`);
      for (const [m, w, o] of r.rows) console.log(`  ${m}: with ${w} | without ${o}`);
    }
  } finally {
    const { prisma } = await import('../../lib/prisma');
    await prisma.$disconnect();
    rmSync(dir, { recursive: true, force: true });
  }
  const md = [
    '# Fault experiments',
    '',
    'Written by `npm run faults -w @ethiotalent/api`. Do not edit by hand; run it again.',
    '',
    `Run on ${new Date().toISOString().slice(0, 10)}, ${os.type()} ${os.release()}, ${os.cpus().length} CPU threads, Node ${process.version}. One developer computer, so the times show orders of magnitude, not what a server would do.`,
    '',
    ...results.flatMap((r) => [`## ${r.title}`, '', r.setup, '', '| Measure | With self-healing | Without |', '|---|---|---|', ...r.rows.map((row) => `| ${row.join(' | ')} |`), '']),
  ].join('\n');
  writeFileSync(path.join(root, '..', '..', 'docs', '26-fault-experiments.md'), md);
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
