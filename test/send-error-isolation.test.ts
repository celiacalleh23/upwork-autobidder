import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleApi } from '../src/api';
import { getKv, putKv } from '../src/kv';
import { McpToolError, type McpClient, type ToolResult } from '../src/mcp';
import { publicMcpResult } from '../src/pipeline/mcpResult';
import { runSender } from '../src/pipeline/send';
import { DEFAULT_SETTINGS, loadState, patchState, saveSettings } from '../src/settings';
import * as oauth from '../src/oauth';
import { environment } from './support/db';

const dbs: ReturnType<typeof environment>[] = [];
const env = () => { const e = environment(); dbs.push(e); return e; };
const TRACE = '9b32b0222631de53e88df9bfb3a5de25';
const TERMS = "Upwork manage_proposals: Could not read this job's payment terms";
const JOBS = ['2115559352186121401', '2115559352186121402', '2115559352186121403'] as const;

afterEach(() => { vi.restoreAllMocks(); dbs.splice(0).forEach((e) => e.sqlite.close()); });

function termsError() {
  const text = JSON.stringify({ reason: "Could not read this job's payment terms", trace_id: TRACE });
  const result: ToolResult = {
    isError: true,
    content: [{ type: 'text', text }],
    structuredContent: { reason: "Could not read this job's payment terms", trace_id: TRACE },
  };
  return new McpToolError(TERMS, publicMcpResult('manage_proposals', result));
}

function authError() {
  const text = 'unauthorized: invalid access token';
  const result: ToolResult = {
    isError: true,
    content: [{ type: 'text', text }],
    structuredContent: { reason: text, trace_id: 'auth-trace' },
  };
  return new McpToolError(`Upwork manage_proposals: ${text}`, publicMcpResult('manage_proposals', result));
}

async function ready() {
  const e = env();
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.sendingEnabled = true;
  settings.caps.activeStart = '00:00';
  settings.caps.activeEnd = '00:00';
  settings.caps.timezone = 'UTC';
  settings.caps.boostInAuto = false;
  settings.caps.connectsFloorEnabled = false;
  settings.caps.maxConnectsEnabled = false;
  await saveSettings(e, settings);
  await patchState(e, {
    mode: 'review', paused: false, consecutiveErrors: 0, lastErrorJobId: null,
    upwork: { connected: true, orgUid: 'org', toolNames: {
      find_jobs: 'find_jobs', get_freelancer_dashboard: 'get_freelancer_dashboard',
      list_freelancer_proposals: 'list_freelancer_proposals', manage_proposals: 'manage_proposals', confirm_preview: 'confirm_preview',
    } },
  });
  return e;
}

async function approve(e: ReturnType<typeof env>, jobId: string, at: string) {
  const params = JSON.stringify({ details_at: new Date().toISOString() });
  await e.DB.prepare(
    `INSERT INTO proposals (job_id, title, cover_letter, bid, job_type, status, approved_via, approved_at, create_params)
     VALUES (?, 'Synthetic', 'Synthetic letter', 40, 'hourly', 'approved', 'dashboard', ?, ?)`,
  ).bind(jobId, at, params).run();
}

const proposal = (e: ReturnType<typeof env>, id: number) =>
  e.sqlite.prepare('SELECT id, job_id, status, error, mcp_result, retried_at, upwork_proposal_id FROM proposals WHERE id = ?').get(id) as {
    id: number; job_id: string; status: string; error: string | null; mcp_result: string | null; retried_at: string | null; upwork_proposal_id: string | null;
  };

function otherError() {
  const text = 'upstream timeout, try again';
  const result: ToolResult = {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ reason: text, trace_id: 'other-trace' }) }],
    structuredContent: { reason: text, trace_id: 'other-trace' },
  };
  return new McpToolError(`Upwork manage_proposals: ${text}`, publicMcpResult('manage_proposals', result));
}

function install(failing: Set<string>, mode: 'terms' | 'auth' | 'other' = 'terms') {
  const calls: string[] = [];
  const logs: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { if (typeof line === 'string') logs.push(line); });
  const client: { observe?: (tool: string, result: ToolResult) => void; callTool: McpClient['callTool'] } = {
    callTool: async (name, args: { action?: string; params?: { job_reference?: string } }) => {
      if (args?.action === 'check') return { connectsBalance: 80 };
      if (name === 'list_freelancer_proposals') return { invitations: [] };
      if (name === 'manage_proposals') {
        const jobId = String(args?.params?.job_reference ?? '');
        calls.push(jobId);
        if (mode === 'auth') {
          const err = authError();
          if (err.mcpResult) client.observe?.('manage_proposals', { isError: true, content: err.mcpResult.content, structuredContent: err.mcpResult.structuredContent });
          throw err;
        }
        if ((mode === 'terms' || mode === 'other') && failing.has(jobId)) {
          const err = mode === 'other' ? otherError() : termsError();
          if (err.mcpResult) client.observe?.('manage_proposals', { isError: true, content: err.mcpResult.content, structuredContent: err.mcpResult.structuredContent });
          throw err;
        }
        return { preview_id: `preview-${jobId}`, connects_cost: 8, can_apply: true, questions: [] };
      }
      if (name === 'confirm_preview') {
        return { status: 'submitted', data: { createJobProposal: { status: 'SUCCESS', newProposalId: 'synthetic', error: null } } };
      }
      return {};
    },
  };
  vi.spyOn(oauth, 'upworkClient').mockResolvedValue(client as unknown as McpClient);
  return { calls, logs };
}

const post = (path: string) => new Request(`https://local.invalid${path}`, { method: 'POST', headers: { 'x-dashboard': '1' } });

describe('one bad job does not pause bidding', () => {
  it('marks the same job failed after 3 send errors and does not pause', async () => {
    const e = await ready();
    await approve(e, JOBS[0], '2026-12-10 12:00:00');
    const { calls, logs } = install(new Set([JOBS[0]]));
    await runSender(e);
    const wait1 = Number(await getKv(e, 'send:paymentTerms:1'));
    expect(wait1).toBeGreaterThan(Date.now() + 4 * 60_000);
    expect(wait1).toBeLessThan(Date.now() + 6 * 60_000);
    expect(proposal(e, 1).status).toBe('approved');
    expect((await loadState(e)).consecutiveErrors).toBe(0);
    expect((await loadState(e)).paused).toBe(false);
    await runSender(e);
    expect(calls).toEqual([JOBS[0]]);
    await putKv(e, 'send:paymentTerms:1', String(Date.now() - 1));
    await runSender(e);
    const wait2 = Number(await getKv(e, 'send:paymentTerms:1'));
    expect(wait2).toBeGreaterThan(Date.now() + 14 * 60_000);
    expect(wait2).toBeLessThan(Date.now() + 16 * 60_000);
    await putKv(e, 'send:paymentTerms:1', String(Date.now() - 1));
    await runSender(e);
    const row = proposal(e, 1);
    expect(calls).toEqual([JOBS[0], JOBS[0], JOBS[0]]);
    expect(row.status).toBe('failed');
    expect(row.error).toContain("Could not read this job's payment terms");
    expect(row.mcp_result).toContain(TRACE);
    expect(row.retried_at).toBeNull();
    expect(row.upwork_proposal_id).toBeNull();
    const state = await loadState(e);
    expect(state.paused).toBe(false);
    expect(state.consecutiveErrors).toBe(0);
    expect(state.lastErrorJobId).toBeNull();
    expect(await getKv(e, 'send:jobFails:1')).toBeNull();
    const sent = logs.flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).filter((line) => line.msg === 'upwork send response');
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((line) => line.trace_id === TRACE && line.ok === false)).toBe(true);
  });

  it('pauses after send errors on 3 different jobs', async () => {
    const e = await ready();
    await approve(e, JOBS[0], '2026-12-10 12:00:00');
    await approve(e, JOBS[1], '2026-12-10 12:01:00');
    await approve(e, JOBS[2], '2026-12-10 12:02:00');
    install(new Set(JOBS), 'other');
    for (let n = 0; n < 3; n++) await runSender(e);
    expect(proposal(e, 1)).toMatchObject({ status: 'failed' });
    expect((await loadState(e)).paused).toBe(false);
    expect((await loadState(e)).consecutiveErrors).toBe(1);
    for (let n = 0; n < 3; n++) await runSender(e);
    expect(proposal(e, 2)).toMatchObject({ status: 'failed' });
    expect((await loadState(e)).paused).toBe(false);
    expect((await loadState(e)).consecutiveErrors).toBe(2);
    await runSender(e);
    const state = await loadState(e);
    expect(state.paused).toBe(true);
    expect(state.consecutiveErrors).toBe(3);
    expect(state.pausedReason).toContain('different jobs');
    expect(state.pausedReason).toContain('upstream timeout');
    expect(proposal(e, 3).status).toBe('approved');
    expect(proposal(e, 1).mcp_result).toContain('other-trace');
    expect(proposal(e, 2).mcp_result).toContain('other-trace');
  });

  it('pauses immediately on an auth error and leaves the job approved', async () => {
    const e = await ready();
    await approve(e, JOBS[0], '2026-12-10 12:00:00');
    install(new Set(), 'auth');
    await runSender(e);
    const state = await loadState(e);
    expect(state.paused).toBe(true);
    expect(state.pausedReason).toContain('invalid access token');
    expect(state.consecutiveErrors).toBe(0);
    const row = proposal(e, 1);
    expect(row.status).toBe('approved');
    expect(row.error).toContain('invalid access token');
    expect(row.mcp_result).toContain('auth-trace');
  });

  it('lets a failed-by-limit proposal be retried once', async () => {
    const e = await ready();
    await approve(e, JOBS[0], '2026-12-10 12:00:00');
    install(new Set([JOBS[0]]));
    await runSender(e);
    await putKv(e, 'send:paymentTerms:1', '0');
    await runSender(e);
    await putKv(e, 'send:paymentTerms:1', '0');
    await runSender(e);
    expect(proposal(e, 1).status).toBe('failed');
    const first = await handleApi(post('/api/proposals/1/retry'), e, '/api/proposals/1/retry');
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, status: 'approved' });
    const retried = proposal(e, 1);
    expect(retried.status).toBe('approved');
    expect(retried.retried_at).toBeTruthy();
    expect(retried.error).toBeNull();
    expect(retried.mcp_result).toBeNull();
    expect((await handleApi(post('/api/proposals/1/retry'), e, '/api/proposals/1/retry')).status).toBe(409);
    await runSender(e);
    const again = proposal(e, 1);
    expect(again.status).toBe('approved');
    expect(again.retried_at).toBe(retried.retried_at);
    expect(again.error).toContain("Could not read this job's payment terms");
    expect(again.mcp_result).toContain(TRACE);
    expect((await loadState(e)).paused).toBe(false);
    expect((await handleApi(post('/api/proposals/1/retry'), e, '/api/proposals/1/retry')).status).toBe(409);
  });

  it('resets the different-job streak after a successful send', async () => {
    const e = await ready();
    await approve(e, JOBS[0], '2026-12-10 12:00:00');
    await approve(e, JOBS[1], '2026-12-10 12:01:00');
    await approve(e, JOBS[2], '2026-12-10 12:02:00');
    install(new Set([JOBS[0], JOBS[2]]), 'other');
    await runSender(e);
    await runSender(e);
    await runSender(e);
    expect(proposal(e, 1).status).toBe('failed');
    expect((await loadState(e)).consecutiveErrors).toBe(1);
    await runSender(e);
    expect(proposal(e, 2)).toMatchObject({ status: 'submitted', upwork_proposal_id: 'synthetic', error: null, mcp_result: null });
    expect(await loadState(e)).toMatchObject({ paused: false, consecutiveErrors: 0, lastErrorJobId: null });
    expect(proposal(e, 1).mcp_result).toContain('other-trace');
    await runSender(e);
    expect(proposal(e, 3).status).toBe('approved');
    expect(await loadState(e)).toMatchObject({ paused: false, consecutiveErrors: 1, lastErrorJobId: JOBS[2] });
  });
});
