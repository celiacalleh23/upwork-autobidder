import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleApi } from '../src/api';
import { getKv, putKv } from '../src/kv';
import { McpToolError, type McpClient, type ToolResult } from '../src/mcp';
import { FIXED_TERMS_HOLD_KEY, FIXED_TERMS_HOLD_MS, FIXED_TERMS_HOLD_NOTE, type FixedTermsState } from '../src/pipeline/fixedTerms';
import { publicMcpResult } from '../src/pipeline/mcpResult';
import { createPreview, FIXED_DEFAULTS } from '../src/pipeline/preview';
import { runSender } from '../src/pipeline/send';
import { DEFAULT_SETTINGS, loadState, patchState, saveSettings, type State } from '../src/settings';
import * as oauth from '../src/oauth';
import { environment } from './support/db';

const dbs: ReturnType<typeof environment>[] = [];
const env = () => { const e = environment(); dbs.push(e); return e; };
const TRACE = '9b32b0222631de53e88df9bfb3a5de25';
const FIXED = ['2115559352186121501', '2115559352186121502', '2115559352186121503'] as const;
const HOURLY = '2115559352186121504';
const LETTER = 'Synthetic letter UNIQUE-LETTER-TEXT';

afterEach(() => { vi.restoreAllMocks(); dbs.splice(0).forEach((e) => e.sqlite.close()); });

function termsError() {
  const text = JSON.stringify({ reason: "Could not read this job's payment terms. Try again.", trace_id: TRACE });
  const result: ToolResult = { isError: true, content: [{ type: 'text', text }], structuredContent: { reason: "Could not read this job's payment terms. Try again.", trace_id: TRACE } };
  return new McpToolError(`Upwork manage_proposals: Could not read this job's payment terms. Try again. (trace_id ${TRACE})`, publicMcpResult('manage_proposals', result));
}

async function ready() {
  const e = env();
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.sendingEnabled = true;
  settings.fixedPriceTermsAcknowledged = true;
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

async function approve(e: ReturnType<typeof env>, jobId: string, at: string, jobType: 'fixed' | 'hourly') {
  const params = JSON.stringify({ details_at: new Date().toISOString() });
  await e.DB.prepare(
    `INSERT INTO proposals (job_id, title, cover_letter, bid, job_type, status, approved_via, approved_at, create_params)
     VALUES (?, 'Synthetic', ?, 150, ?, 'approved', 'dashboard', ?, ?)`,
  ).bind(jobId, LETTER, jobType, at, params).run();
}

const proposal = (e: ReturnType<typeof env>, id: number) =>
  e.sqlite.prepare('SELECT id, job_id, job_type, status, error, mcp_result FROM proposals WHERE id = ?').get(id) as {
    id: number; job_id: string; job_type: string; status: string; error: string | null; mcp_result: string | null;
  };

function install(failing: Set<string>) {
  const calls: { jobId: string; params: Record<string, unknown> }[] = [];
  const client: { observe?: (tool: string, result: ToolResult) => void; callTool: McpClient['callTool'] } = {
    callTool: async (name, args: { action?: string; params?: Record<string, unknown> }) => {
      if (args?.action === 'check') return { connectsBalance: 80 };
      if (name === 'list_freelancer_proposals') return { invitations: [] };
      if (name === 'manage_proposals') {
        const params = args?.params ?? {};
        const jobId = String(params.job_reference ?? '');
        calls.push({ jobId, params });
        if (failing.has(jobId)) {
          const err = termsError();
          if (err.mcpResult) client.observe?.('manage_proposals', { isError: true, content: err.mcpResult.content, structuredContent: err.mcpResult.structuredContent });
          throw err;
        }
        return { preview_id: `preview-${jobId}`, connects_cost: 8, can_apply: true, questions: [] };
      }
      if (name === 'confirm_preview') return { status: 'submitted', data: { createJobProposal: { status: 'SUCCESS', newProposalId: 'synthetic', error: null } } };
      return {};
    },
  };
  vi.spyOn(oauth, 'upworkClient').mockResolvedValue(client as unknown as McpClient);
  return calls;
}

const holdOf = async (e: ReturnType<typeof env>) => {
  const raw = await getKv(e, FIXED_TERMS_HOLD_KEY);
  return raw ? JSON.parse(raw) as FixedTermsState : null;
};

describe('fixed-price payment terms', () => {
  it('holds fixed-price sends after 3 different jobs and does not pause bidding', async () => {
    const e = await ready();
    await approve(e, FIXED[0], '2026-12-10 12:00:00', 'fixed');
    await approve(e, FIXED[1], '2026-12-10 12:01:00', 'fixed');
    await approve(e, FIXED[2], '2026-12-10 12:02:00', 'fixed');
    const calls = install(new Set(FIXED));
    await runSender(e);
    await runSender(e);
    await runSender(e);
    expect(calls.map((call) => call.jobId)).toEqual([...FIXED]);
    expect(calls.every((call) => call.params.payment_mode === 'by_project' && call.params.estimated_duration === 'less_than_1_month')).toBe(true);
    expect(JSON.stringify(calls)).not.toContain('by_milestone');
    for (const id of [1, 2, 3]) {
      const row = proposal(e, id);
      expect(row.status).toBe('approved');
      expect(row.error).toBe(FIXED_TERMS_HOLD_NOTE);
      expect(row.mcp_result).toContain(TRACE);
    }
    const state = await loadState(e);
    expect(state.paused).toBe(false);
    expect(state.consecutiveErrors).toBe(0);
    const hold = await holdOf(e);
    expect(hold?.hits).toHaveLength(3);
    expect(hold?.until).toBeGreaterThan(Date.now() + FIXED_TERMS_HOLD_MS - 60_000);
    const body = await (await handleApi(new Request('https://local.invalid/api/state'), e, '/api/state')).json() as { fixedTermsHoldUntil: string | null };
    expect(Date.parse(body.fixedTermsHoldUntil ?? '')).toBeGreaterThan(Date.now());

    await approve(e, HOURLY, '2026-12-10 12:03:00', 'hourly');
    await runSender(e);
    expect(calls.at(-1)?.jobId).toBe(HOURLY);
    expect(proposal(e, 4)).toMatchObject({ status: 'submitted', job_type: 'hourly' });
    expect(proposal(e, 1).status).toBe('approved');
    expect((await holdOf(e))?.until).toBeGreaterThan(Date.now());
    expect((await loadState(e)).paused).toBe(false);
  });

  it('lets one fixed-price job through after 6 hours, and a successful fixed send clears the hold', async () => {
    const e = await ready();
    await approve(e, FIXED[0], '2026-12-10 12:00:00', 'fixed');
    const active: FixedTermsState = {
      hits: FIXED.map((jobId) => ({ jobId, at: Date.now() })),
      until: Date.now() + FIXED_TERMS_HOLD_MS,
    };
    await putKv(e, FIXED_TERMS_HOLD_KEY, JSON.stringify(active));
    const calls = install(new Set());
    await runSender(e);
    expect(calls).toHaveLength(0);
    expect(proposal(e, 1).status).toBe('approved');

    await putKv(e, FIXED_TERMS_HOLD_KEY, JSON.stringify({ ...active, until: Date.now() - 1 }));
    await runSender(e);
    expect(calls.map((call) => call.jobId)).toEqual([FIXED[0]]);
    expect(calls[0].params.payment_mode).toBe(FIXED_DEFAULTS.payment_mode);
    expect(proposal(e, 1)).toMatchObject({ status: 'submitted' });
    expect(await getKv(e, FIXED_TERMS_HOLD_KEY)).toBeNull();
  });

  it('arms the hold again when the probe after 6 hours still cannot read payment terms', async () => {
    const e = await ready();
    await approve(e, FIXED[0], '2026-12-10 12:00:00', 'fixed');
    const expired: FixedTermsState = {
      hits: FIXED.map((jobId, i) => ({ jobId, at: Date.now() - i * 1000 })),
      until: Date.now() - 1,
    };
    await putKv(e, FIXED_TERMS_HOLD_KEY, JSON.stringify(expired));
    install(new Set([FIXED[0]]));
    const start = Date.now();
    await runSender(e);
    const hold = await holdOf(e);
    expect(proposal(e, 1).status).toBe('approved');
    expect(hold?.until).toBeGreaterThan(start + FIXED_TERMS_HOLD_MS - 60_000);
    expect((await loadState(e)).paused).toBe(false);
  });
});

describe('createPreview payment terms', () => {
  it('sends the fixed-price defaults, does not switch to by_milestone, and logs param types only', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { if (typeof line === 'string') logs.push(line); });
    const calls: Record<string, unknown>[] = [];
    const client = {
      callTool: async (_name: string, args: { params?: Record<string, unknown> }) => {
        calls.push(args.params ?? {});
        throw new McpToolError("Upwork manage_proposals: Could not read this job's payment terms. Try again.");
      },
    };
    const state = { upwork: { orgUid: 'org', toolNames: { manage_proposals: 'manage_proposals' } } } as State;
    await expect(createPreview(client as unknown as McpClient, state, {
      jobId: FIXED[0], letter: LETTER, bid: 150, fixed: true,
    })).rejects.toThrow(/payment terms/);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      payment_mode: FIXED_DEFAULTS.payment_mode,
      estimated_duration: FIXED_DEFAULTS.estimated_duration,
      charged_amount: 150,
      job_reference: FIXED[0],
      cover_letter: LETTER,
    });
    expect(JSON.stringify(calls)).not.toContain('by_milestone');
    const logged = logs.map((line) => { try { return JSON.parse(line); } catch { return null; } }).find((line) => line?.msg === 'manage_proposals payment terms');
    expect(logged.params).toEqual({
      job_reference: 'string', cover_letter: 'string', charged_amount: 'number', payment_mode: 'string', estimated_duration: 'string',
    });
    expect(JSON.stringify(logged)).not.toContain(LETTER);
    expect(JSON.stringify(logged)).not.toContain('by_milestone');
  });
});
