import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { setTimeout as realDelay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleApi } from '../src/api';
import { seal } from '../src/crypto';
import { McpClient, McpToolError } from '../src/mcp';
import { publicMcpResult, traceIdOf } from '../src/pipeline/mcpResult';
import { runSender } from '../src/pipeline/send';
import { DEFAULT_SETTINGS, patchState, saveSettings, type Env } from '../src/settings';
import { putKv } from '../src/kv';
import { environment } from './support/db';

const databases: ReturnType<typeof environment>[] = [];
const env = () => { const e = environment(); databases.push(e); return e; };
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); databases.splice(0).forEach((e) => e.sqlite.close()); });

const MARKER = `ENDMARKER-${'z'.repeat(80)}`;
const SECRET = 'secret-token-value';

function failureBody() {
  const payload = {
    error_code: 'JOB_IS_NO_LONGER_AVAILABLE', reason: 'This job is no longer available', retryable: false,
    trace_id: 'trace-full-123', detail: `${'x'.repeat(500)}${MARKER}`, access_token: SECRET,
  };
  const text = `${JSON.stringify(payload)} Bearer ${SECRET}`;
  return {
    text,
    result: {
      isError: true,
      content: [{ type: 'text', text }],
      structuredContent: { error_code: 'JOB_IS_NO_LONGER_AVAILABLE', trace_id: 'trace-full-123', note: MARKER, access_token: SECRET },
    },
  };
}

describe('full send tool result', () => {
  it('keeps text and structuredContent, drops secrets, and reads trace_id', () => {
    const { text, result } = failureBody();
    const stored = publicMcpResult('upwork__confirm_preview', result);
    expect(stored.tool).toBe('confirm_preview');
    expect(stored.isError).toBe(true);
    expect(stored.content[0].text).toContain(MARKER);
    expect(stored.content[0].text!.length).toBeGreaterThan(300);
    expect(JSON.stringify(stored.structuredContent)).toContain(MARKER);
    expect(JSON.stringify(stored)).not.toContain(SECRET);
    expect(traceIdOf(stored)).toBe('trace-full-123');
    expect(text.length).toBeGreaterThan(300);
  });

  it('puts the full result on the tool error and keeps the short message', async () => {
    const { result } = failureBody();
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      const m = JSON.parse(init.body);
      const body = m.id === undefined ? null : JSON.stringify({ jsonrpc: '2.0', id: m.id, result });
      return new Response(body, { status: m.id === undefined ? 202 : 200, headers: { 'content-type': 'application/json' } });
    });
    const error = await new McpClient('https://x/mcp', 't').callTool('upwork__confirm_preview', { action: 'confirm' }).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(McpToolError);
    expect(error.message.length).toBeLessThanOrEqual(300 + 'Upwork confirm_preview: '.length);
    expect(error.message).not.toContain(MARKER);
    expect(error.message).not.toContain(SECRET);
    expect(error.mcpResult.content[0].text).toContain(MARKER);
    expect(JSON.stringify(error.mcpResult)).not.toContain(SECRET);
    expect(traceIdOf(error.mcpResult)).toBe('trace-full-123');
  });
});

async function finishPipeline<T>(work: Promise<T>): Promise<T> {
  let done = false;
  const settled = work.then((value) => { done = true; return { value }; }, (error) => { done = true; return { error }; });
  for (let i = 0; i < 1000 && !done; i++) {
    await realDelay(1);
    if (vi.getTimerCount()) await vi.advanceTimersToNextTimerAsync();
  }
  expect(done, 'mocked pipeline must settle while its clock is driven').toBe(true);
  const result = await settled;
  if ('error' in result) throw result.error;
  return result.value;
}

async function connected(e: Env) {
  await patchState(e, { mode: 'review', upwork: { connected: true, account: 'Synthetic', orgUid: 'mock', toolNames: {
    find_jobs: 'find_jobs', list_freelancer_proposals: 'list_freelancer_proposals', get_freelancer_dashboard: 'get_freelancer_dashboard',
    manage_proposals: 'manage_proposals', confirm_preview: 'confirm_preview',
  } } });
  await putKv(e, 'upwork_tokens', await seal(e, { accessToken: 'synthetic', expiresAt: Date.now() + 3600_000 }));
}

function stubUpwork(e: Env, confirm: 'ok' | 'error') {
  const logs: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { if (typeof line === 'string') logs.push(line); });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(String(url)).toBe(e.UPWORK_MCP_URL);
    const m = JSON.parse(String(init?.body));
    let result: unknown = {};
    if (m.method === 'initialize') result = { protocolVersion: '2025-06-18' };
    if (m.method === 'tools/call') {
      const name = m.params.name;
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      expect(auth).toBe('Bearer synthetic');
      if (name === 'get_freelancer_dashboard') result = { structuredContent: { connectsBalance: 30 } };
      if (name === 'find_jobs') result = { structuredContent: { connects_cost: 8, connects_balance: 30, can_apply: true, applied: false } };
      if (name === 'list_freelancer_proposals') result = { structuredContent: { invitations: [] } };
      if (name === 'manage_proposals') result = { structuredContent: { preview_id: 'synthetic-preview', connects_cost: 8, can_apply: true, questions: [], trace_id: 'preview-trace' } };
      if (name === 'confirm_preview') {
        result = confirm === 'ok'
          ? { content: [{ type: 'text', text: '{"trace_id":"ok-trace-9","status":"submitted"}' }], structuredContent: { status: 'submitted', trace_id: 'ok-trace-9', data: { createJobProposal: { status: 'SUCCESS', newProposalId: 'synthetic', error: null } } } }
          : failureBody().result;
      }
    }
    return new Response(m.id === undefined ? null : JSON.stringify({ jsonrpc: '2.0', id: m.id, result }), {
      status: m.id === undefined ? 202 : 200, headers: { 'content-type': 'application/json' },
    });
  });
  return logs;
}

async function ready(e: Env) {
  vi.useFakeTimers();
  await connected(e);
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.sendingEnabled = true;
  settings.caps.activeStart = settings.caps.activeEnd = '00:00';
  settings.caps.boostInAuto = false;
  settings.caps.connectsFloorEnabled = false;
  await saveSettings(e, settings);
}

describe('sender stores and logs the full tool result', () => {
  it('logs a successful confirm with its trace id and does not keep an error blob', async () => {
    const e = env();
    await ready(e);
    e.sqlite.prepare("INSERT INTO proposals (job_id, title, cover_letter, bid, job_type, status, approved_via, create_params) VALUES ('2115559352186121361', 'Synthetic', 'Synthetic letter', 40, 'hourly', 'approved', 'dashboard', '{}')").run();
    const logs = stubUpwork(e, 'ok');
    await finishPipeline(runSender(e));
    const row = e.sqlite.prepare('SELECT status, upwork_proposal_id, mcp_result, error FROM proposals WHERE id = 1').get() as { status: string; upwork_proposal_id: string; mcp_result: string | null; error: string | null };
    expect(row).toMatchObject({ status: 'submitted', upwork_proposal_id: 'synthetic', mcp_result: null, error: null });
    const sent = logs.flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).filter((line) => line.msg === 'upwork send response');
    expect(sent.some((line) => line.tool === 'confirm_preview' && line.ok === true && line.trace_id === 'ok-trace-9')).toBe(true);
    expect(sent.some((line) => line.tool === 'manage_proposals' && line.trace_id === 'preview-trace')).toBe(true);
    expect(JSON.stringify(sent)).not.toContain(SECRET);
    expect(JSON.stringify(sent)).not.toContain('Bearer synthetic');
  });

  it('stores the untruncated confirm error and logs it with the trace id', async () => {
    const e = env();
    await ready(e);
    e.sqlite.prepare("INSERT INTO proposals (job_id, title, cover_letter, bid, job_type, status, approved_via, create_params) VALUES ('2115559352186121361', 'Synthetic', 'Synthetic letter', 40, 'hourly', 'approved', 'dashboard', '{}')").run();
    const logs = stubUpwork(e, 'error');
    await finishPipeline(runSender(e));
    const row = e.sqlite.prepare('SELECT status, error, mcp_result FROM proposals WHERE id = 1').get() as { status: string; error: string; mcp_result: string };
    expect(row.status).toBe('failed');
    expect(row.error).not.toContain(MARKER);
    expect(row.error.length).toBeLessThan(row.mcp_result.length);
    const stored = JSON.parse(row.mcp_result);
    expect(stored.content[0].text).toContain(MARKER);
    expect(stored.structuredContent.note).toBe(MARKER);
    expect(stored.tool).toBe('confirm_preview');
    expect(row.mcp_result).not.toContain(SECRET);
    const sent = logs.flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).filter((line) => line.msg === 'upwork send response' && line.tool === 'confirm_preview');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ ok: false, trace_id: 'trace-full-123', retry: false });
    expect(sent[0].result.content[0].text).toContain(MARKER);
    expect(JSON.stringify(sent[0])).not.toContain(SECRET);
  });
});

const post = (path: string, header = true) => new Request(`https://local.invalid${path}`, {
  method: 'POST', headers: header ? { 'x-dashboard': '1' } : {},
});

describe('retry once', () => {
  it('approves a failed proposal once, then a failed resend stays failed without another retry', async () => {
    const e = env();
    await ready(e);
    const letter = 'Synthetic letter';
    e.sqlite.prepare(`INSERT INTO proposals (job_id, title, cover_letter, bid, connects, boost_connects, job_type, status, approved_via, preview_id, preview_expires, error, mcp_result, create_params)
      VALUES ('2115559352186121361', 'Synthetic', ?, 40, 8, 2, 'hourly', 'failed', 'dashboard', 'old-preview', '2026-01-01', 'Upwork refused the proposal: closed', ?, '{}')`)
      .run(letter, JSON.stringify({ tool: 'confirm_preview', trace_id: 'retry-trace-1', content: [{ type: 'text', text: 'closed' }] }));
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { if (typeof line === 'string') logs.push(line); });
    expect((await handleApi(post('/api/proposals/1/retry', false), e, '/api/proposals/1/retry')).status).toBe(403);
    const first = await handleApi(post('/api/proposals/1/retry'), e, '/api/proposals/1/retry');
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, status: 'approved' });
    const approved = e.sqlite.prepare('SELECT status, preview_id, preview_expires, error, mcp_result, retried_at, cover_letter, bid, connects, boost_connects FROM proposals WHERE id = 1').get() as Record<string, unknown>;
    expect(approved).toMatchObject({ status: 'approved', preview_id: null, preview_expires: null, error: null, mcp_result: null, cover_letter: letter, bid: 40, connects: 8, boost_connects: 2 });
    expect(approved.retried_at).toBeTruthy();
    expect(logs.map((line) => JSON.parse(line)).some((line) => line.msg === 'proposal retry' && line.proposal_id === 1 && line.trace_id === 'retry-trace-1')).toBe(true);
    expect((await handleApi(post('/api/proposals/1/retry'), e, '/api/proposals/1/retry')).status).toBe(409);

    stubUpwork(e, 'error');
    await finishPipeline(runSender(e));
    const failed = e.sqlite.prepare('SELECT status, retried_at, error, mcp_result, cover_letter, bid, connects, boost_connects, upwork_proposal_id FROM proposals WHERE id = 1').get() as { status: string; retried_at: string; error: string; mcp_result: string; cover_letter: string; bid: number; connects: number; boost_connects: number; upwork_proposal_id: string | null };
    expect(failed.status).toBe('failed');
    expect(failed.retried_at).toBe(approved.retried_at);
    expect(failed.upwork_proposal_id).toBeNull();
    expect(failed.cover_letter).toBe(letter);
    expect(failed.bid).toBe(40);
    expect(failed.connects).toBe(8);
    expect(JSON.parse(failed.mcp_result).content[0].text).toContain(MARKER);
    expect(failed.mcp_result).not.toContain(SECRET);
    expect((await handleApi(post('/api/proposals/1/retry'), e, '/api/proposals/1/retry')).status).toBe(409);

    e.sqlite.prepare("INSERT INTO proposals (job_id, title, cover_letter, status, upwork_proposal_id) VALUES ('2115559352186121362', 'Sent', 'Synthetic letter', 'failed', 'already')").run();
    expect((await handleApi(post('/api/proposals/2/retry'), e, '/api/proposals/2/retry')).status).toBe(409);
    e.sqlite.prepare("INSERT INTO proposals (job_id, title, cover_letter, status) VALUES ('2115559352186121363', 'Waiting', 'Synthetic letter', 'pending')").run();
    expect((await handleApi(post('/api/proposals/3/retry'), e, '/api/proposals/3/retry')).status).toBe(409);
  });
});

describe('migration', () => {
  it('adds the two nullable columns and does not rewrite letters', () => {
    const sql = readFileSync(new URL('../migrations/0001_proposal_send_error_and_retry.sql', import.meta.url), 'utf8');
    expect(sql).not.toMatch(/\bUPDATE\b/i);
    expect(sql).not.toMatch(/\bDROP\b/i);
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec('CREATE TABLE proposals (id INTEGER PRIMARY KEY, cover_letter TEXT, error TEXT)');
    sqlite.prepare("INSERT INTO proposals (cover_letter, error) VALUES ('Talk soon,\n\nRafa', 'old')").run();
    sqlite.exec(sql);
    const names = sqlite.prepare("SELECT name FROM pragma_table_info('proposals')").all().map((row) => String((row as { name: string }).name));
    expect(names).toContain('mcp_result');
    expect(names).toContain('retried_at');
    expect(sqlite.prepare('SELECT cover_letter, error, mcp_result, retried_at FROM proposals').get()).toEqual({
      cover_letter: 'Talk soon,\n\nRafa', error: 'old', mcp_result: null, retried_at: null,
    });
    sqlite.close();
  });
});
