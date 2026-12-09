import { receiveScanJob } from './scanner/delivery';
import { approvedSendCount, discoveryDue, discoveryYieldsToSends, runScan } from './pipeline/scan';
import { sha256b64url } from './crypto';
import { deliverSafetyAlerts } from './notifications';
import { receiveApify, drainApify, syncApify } from './apify';
import { readObject, readTextStream } from './http';

import dashboardHtml from './dashboard.html';
import schemaSql from '../schema.sql';
import { handleApi, isActiveNow } from './api';
import { checkPassword, clearCookie, hasSession, loginPage, loginSetupError, sessionCookie, timingSafeEqual } from './auth';
import { MissingKey } from './crypto';
import { callbackPurpose, checkUpwork, finishUpworkAuth, OAuthError, startUpworkAuth } from './oauth';
import { runWriter } from './pipeline/write';
import { LOCATION_NOTE } from './pipeline/filters';
import { syncDue, syncTrackRecord } from './pipeline/profile';
import { refreshConnects, runSender } from './pipeline/send';
import { sendDue } from './pipeline/pace';
import { addJob } from './pipeline/jobs';
import { sendDailyReport } from './pipeline/report';
import { accountUpkeep } from './pipeline/stats';
import { heldByUpwork } from './upworkPace';
import { checkLoomAlert, cleanupLoomCopies, keepLoomAlive } from './loom';
import { isIsolatedPreview, previewRequestBlocked } from './previewIsolation';
import { loadSettings, loadState, type Env } from './settings';

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

function withHeaders(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  return out;
}

const html = (body: string, status = 200, extra: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...extra } });

// Columns added after the first deploy: CREATE TABLE IF NOT EXISTS skips existing tables, so add them when missing.
const ADDED_COLUMNS: [table: string, column: string, type: string][] = [
  ['jobs', 'win_score', 'INTEGER'], ['jobs', 'profile_score', 'INTEGER'],
  ['jobs', 'proposals_tier', 'TEXT'], ['jobs', 'analysis', 'TEXT'],
  ['proposals', 'win_score', 'INTEGER'], ['proposals', 'profile_score', 'INTEGER'],
  ['proposals', 'loom_deleted_at', 'TEXT'],
  ['proposals', 'approved_at', 'TEXT'], ['proposals', 'approved_via', 'TEXT'],
  ['proposals', 'settings_snapshot', 'TEXT'],
  ['proposals', 'boost_connects', 'INTEGER'],
  ['proposals', 'skipped_at', 'TEXT'], ['proposals', 'skipped_by', 'TEXT'],
  ['jobs', 'skills', 'TEXT'],
];

// Creates the tables on first use (every statement is CREATE ... IF NOT EXISTS), so a fresh D1 needs no manual step.
let schemaReady: Promise<void> | null = null;
function ensureSchema(env: Env): Promise<void> {
  schemaReady ??= (async () => {
    const statements = schemaSql
      .split('\n').map((l) => l.replace(/--.*$/, '')).join('\n')
      .split(';').map((s) => s.trim()).filter(Boolean);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
    for (const table of new Set(ADDED_COLUMNS.map(([t]) => t))) {
      const { results } = await env.DB.prepare(`SELECT name FROM pragma_table_info('${table}')`).all<{ name: string }>();
      const have = new Set(results.map((r) => r.name));
      const missing = ADDED_COLUMNS.filter(([t, c]) => t === table && !have.has(c));
      if (missing.length) {
        try { await env.DB.batch(missing.map(([t, c, type]) => env.DB.prepare(`ALTER TABLE ${t} ADD COLUMN ${c} ${type}`))); }
        catch (e) {
          const { results: current } = await env.DB.prepare(`SELECT name FROM pragma_table_info('${table}')`).all<{ name: string }>();
          if (!missing.every(([, column]) => current.some(row => row.name === column))) throw e;
        }
      }
    }
    // A location refusal is not a failed bid. Rows already stored that way are marked skipped.
    await env.DB.prepare(
      `UPDATE proposals SET status = 'skipped', error = ?, skipped_at = COALESCE(skipped_at, datetime('now'))
       WHERE status IN ('failed', 'unknown') AND (error LIKE '%restricted to freelancers in specific locations%' OR error LIKE '%location isn''t eligible%')`,
    ).bind(LOCATION_NOTE).run();
  })().catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

// Shown after the Upwork redirect. Success moves on with a same-site navigation, so the SameSite=Strict session cookie is sent.
function resultPage(ok: boolean, message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${ok ? '<meta http-equiv="refresh" content="1;url=/#settings">' : ''}<title>Upwork · Upwork Auto-Bidder</title>
<style>:root{--bg:#F3F4F2;--surface:#fff;--fg:#16181D;--muted:#5B615A;--line:#DDE0DB;--accent:#1F5F4F;--bad:#8A2A15;color-scheme:light}
@media (prefers-color-scheme: dark){:root{--bg:#111312;--surface:#1A1D1B;--fg:#E7EAE6;--muted:#A1A8A0;--line:#2C312D;--accent:#5CC4A2;--bad:#F3A693;color-scheme:dark}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font-family:system-ui,sans-serif;padding:16px}
main{max-width:420px;background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:28px;display:flex;flex-direction:column;gap:12px}
h1{margin:0;font-size:20px;color:${ok ? 'var(--accent)' : 'var(--bad)'}} p{margin:0;color:var(--muted)} a{color:var(--accent);font-weight:600}</style></head>
<body><main><h1>${ok ? 'Upwork connected' : 'Upwork not connected'}</h1><p>${escHtml(message)}</p><a href="/#settings">Back to the dashboard</a></main></body></html>`;
}

async function handleUpworkCallback(req: Request, env: Env): Promise<Response> {
  await ensureSchema(env);
  const params = new URL(req.url).searchParams;
  const purpose = await callbackPurpose(env, params);
  try {
    await finishUpworkAuth(env, params, purpose);
  } catch (e) {
    console.error('upwork callback failed', e instanceof Error ? e.message : e);
    const msg = e instanceof OAuthError || e instanceof MissingKey ? e.message : 'Something went wrong while connecting. Check the Worker logs and try again.';
    return html(resultPage(false, msg), 400);
  }
  // Signed in; reading the account and Connects can fail separately and shows on the dashboard with a "Check now" button.
  const msg = await checkUpwork(env, purpose).then((s) => `${purpose === 'scan' ? 'Scanning only as' : 'Bidding as'} ${s.upwork.account ?? 'the freelancer account'} · returning to the dashboard…`, () => 'Signed in. Some account details could not be read yet; see Settings on the dashboard.');
  return html(resultPage(true, msg));
}

async function handleLogin(req: Request, env: Env, secure: boolean): Promise<Response> {
  const setupError = loginSetupError(env);
  if (setupError) return html(loginPage(setupError), 503);
  if (req.method === 'GET') return html(loginPage());
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  await ensureSchema(env);
  const bucket = `login:${Math.floor(Date.now() / 900_000)}:${await sha256b64url(req.headers.get('cf-connecting-ip') ?? 'local')}`;
  const permit = await env.DB.prepare(`INSERT INTO kv (key, value) VALUES (?, '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
    WHERE CAST(value AS INTEGER) < 10 RETURNING value`).bind(bucket).first();
  if (!permit) return html(loginPage('Too many sign-in attempts. Try again in 15 minutes.'), 429, { 'retry-after': '900' });
  const raw = await readTextStream(req.body, 8192).catch(() => null);
  if (raw === null) return new Response('Invalid or oversized form', { status: 413 });
  const form = new URLSearchParams(raw);
  const password = String(form?.get('password') ?? '');
  if (!checkPassword(env, password)) {
    // Lengths only, never the values: enough to spot a stray character when reading the Worker logs.
    console.log('dashboard login refused');
    await new Promise((r) => setTimeout(r, 600));
    return html(loginPage("That password doesn't match."), 401);
  }
  return new Response(null, { status: 303, headers: { location: '/', 'set-cookie': await sessionCookie(env, secure) } });
}

// Jobs from outside the dashboard (Oct 30): POST /api/jobs/intake with `authorization: Bearer <INTAKE_SECRET>` and
// {"jobUrl": "https://www.upwork.com/jobs/~02…", "title"?: "…"}. It never searches Upwork: the job waits as 'matched'
// and the writer reads that one job and drafts the proposal within a minute. Any other field (e.g. a description) is
// ignored; the writer uses the job's own page. Off until the INTAKE_SECRET secret (32+ characters) is set.
async function handleIntake(req: Request, env: Env): Promise<Response> {
  const reply = (data: unknown, status: number) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405);
  const secret = env.INTAKE_SECRET ?? '';
  if (secret.length < 32) return reply({ error: 'Job intake is off. Set the INTAKE_SECRET secret (32+ characters) in Cloudflare.' }, 503);
  if (!timingSafeEqual(req.headers.get('authorization') ?? '', `Bearer ${secret}`)) return reply({ error: 'Unauthorized' }, 401);
  if (Number(req.headers.get('content-length') || 0) > 64_000) return reply({ error: 'Request is too large' }, 413);
  const body = await readObject(req).catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return reply({ error: 'Expected JSON: {"jobUrl": "https://www.upwork.com/jobs/~02…"}' }, 400);
  await ensureSchema(env);
  const r = await addJob(env, { jobUrl: body.jobUrl, title: body.title });
  return reply(r, r.ok ? 202 : 400);
}

// Must match wrangler.toml [triggers]. Separate runs so each gets its own Workers CPU and subrequest limits.
const SEND_CRON = '* * * * *';
const WRITE_CRON = '1-59 * * * *';
const UPKEEP_CRON = '3,8,13,18,23,28,33,38,43,48,53,58 * * * *';

export default {
  async fetch(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const secure = url.protocol === 'https:';

    if (isIsolatedPreview(env) && previewRequestBlocked(url.pathname, req.method)) {
      return withHeaders(new Response(JSON.stringify({ error: 'Isolated preview does not call external services or change sending.' }), {
        status: 403, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      }));
    }

    if (url.pathname === '/login') return withHeaders(await handleLogin(req, env, secure));
    // No session check here: the cookie is SameSite=Strict, so it is not sent on the redirect back from Upwork. The single-use
    // OAuth state (created by a signed-in /oauth/upwork/start) is what ties this request to the dashboard.
    if (url.pathname === '/oauth/upwork/callback' && req.method === 'GET') return withHeaders(await handleUpworkCallback(req, env));
    // Its own secret, not the dashboard session: called by other services.
    if (url.pathname === '/api/jobs/scan-intake') return withHeaders(await receiveScanJob(req, env, () => ensureSchema(env)));
    if (url.pathname === '/api/jobs/intake') return withHeaders(await handleIntake(req, env));
    if (url.pathname === '/api/apify-webhook') {
      return withHeaders(await receiveApify(req, env, () => ensureSchema(env)));
    }
    if (url.pathname === '/logout') {
      return withHeaders(new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': clearCookie(secure) } }));
    }

    if (!(await hasSession(req, env))) {
      if (url.pathname.startsWith('/api/')) {
        return withHeaders(new Response(JSON.stringify({ error: 'Signed out. Reload the page to sign in.' }), { status: 401, headers: { 'content-type': 'application/json' } }));
      }
      return withHeaders(new Response(null, { status: 303, headers: { location: '/login' } }));
    }

    await ensureSchema(env);
    if (url.pathname.startsWith('/api/')) return withHeaders(await handleApi(req, env, url.pathname, ctx));
    if (url.pathname === '/oauth/upwork/start' && req.method === 'GET') {
      try {
        return withHeaders(new Response(null, { status: 303, headers: { location: await startUpworkAuth(env, url.origin, url.searchParams.get('purpose') === 'scan' ? 'scan' : 'bidding'), 'cache-control': 'no-store' } }));
      } catch (e) {
        console.error('upwork start failed', e instanceof Error ? e.message : e);
        const msg = e instanceof OAuthError || e instanceof MissingKey ? e.message : 'Could not reach Upwork. Try again in a minute.';
        return withHeaders(html(resultPage(false, msg), 502));
      }
    }
    if (url.pathname === '/' || url.pathname === '/index.html') return withHeaders(html(dashboardHtml));
    return withHeaders(new Response('Not found', { status: 404 }));
  },
  // Pipeline: job added by link → read and filter → score → letter → preview (M4) → Loom copy (M5) → submit (M6) →
  // report (M7). Bidding-account discovery runs at :00/:30; the separate scanner runs at :15/:45.
  async scheduled(event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    // Production crons stay on the top-level Worker. A preview must not search, write, send, or call vendors.
    if (isIsolatedPreview(env)) return;
    await ensureSchema(env);
    const log = (what: string) => (e: unknown) => console.error(`${what} failed`, e instanceof Error ? e.message : e);
    const minute = new Date(event.scheduledTime).getUTCMinutes();
    if (event.cron === UPKEEP_CRON) await env.DB.prepare(`DELETE FROM kv WHERE key IN (
      SELECT key FROM kv WHERE ((key LIKE 'intake:hour:%' OR key LIKE 'intake:accepted:%' OR key LIKE 'login:%' OR key LIKE 'upwork:search:%' OR key LIKE 'upwork:scanSearch:%' OR key LIKE 'upwork:findJobs:%' OR key LIKE 'upwork:scanFindJobs:%') AND updated_at < datetime('now', '-2 days'))
      OR (key LIKE 'discovery:run:%' AND updated_at < datetime('now', '-30 days'))
      OR (key LIKE 'apify:receipt:%' AND json_extract(value, '$.status') = 'done' AND updated_at < datetime('now', '-30 days')) LIMIT 100
    )`).run();
    if (event.cron === SEND_CRON) {
      const st = await loadState(env);
      // Discovery's searches share Upwork's request budget with sends. A queued approval goes first.
      if (discoveryDue(minute)) {
        const settings = await loadSettings(env);
        const queued = await approvedSendCount(env, settings.fixedPriceTermsAcknowledged);
        const yields = discoveryYieldsToSends({
          queued, sendingEnabled: settings.sendingEnabled, paused: st.paused,
          active: isActiveNow(settings.caps.activeStart, settings.caps.activeEnd, settings.caps.timezone, new Date(event.scheduledTime)),
          connected: st.upwork.connected,
        });
        if (!yields) await runScan(env, event.scheduledTime).catch(log('Upwork discovery'));
      }
      const manualWaiting = st.mode !== 'auto' && minute % 5 !== 0
        ? !!(await env.DB.prepare("SELECT 1 AS n FROM proposals WHERE status = 'approved' AND approved_via = 'dashboard' AND is_example = 0 LIMIT 1").first())
        : false;
      if (!sendDue(minute, st.mode, manualWaiting)) return;
      await runSender(env).catch(log('sender'));
    } else if (event.cron === WRITE_CRON) {
      await drainApify(env).catch(log('Apify import'));
      await syncApify(env).catch(log('Apify settings sync'));
      // Every minute: drafts jobs added by link; with none waiting it makes no Upwork call.
      await runWriter(env).catch(log('writer'));
    } else if (event.cron === UPKEEP_CRON) {
      await refreshConnects(env).catch(log('connects refresh'));
      // Rafa's track record (scoring input), every other day; the writer reads the stored copy.
      const st = await loadState(env);
      if (st.upwork.connected && !heldByUpwork(st) && syncDue(st.trackRecordSyncedAt)) await syncTrackRecord(env).catch(log('track record sync'));
      const s = await loadSettings(env);
      await cleanupLoomCopies(env, s.loom.deleteAfterDays).catch(log('loom cleanup'));
      await keepLoomAlive(env, s.loom.sourceUrl).catch(log('loom keep-alive'));
      await checkLoomAlert(env).catch(log('loom alert'));
      await deliverSafetyAlerts(env).catch(log('safety alerts'));
      await sendDailyReport(env).catch(log('daily report'));
      // Connects history catch-up only. The account tab is computed from stored proposals and that history.
      await accountUpkeep(env, s.caps.timezone).catch(log('account upkeep'));
    }
  },
};

