import { delKv, getKv, putKv } from '../kv';
import type { Env } from '../settings';

// Fixed-price creates that fail with "Could not read this job's payment terms".
// The hold and the per-job retry clock live in kv. No proposal columns are added.

export const FIXED_TERMS_HOLD_KEY = 'send:fixedTermsHold';
const PAYMENT_TERMS_NEXT_PREFIX = 'send:paymentTerms:';
export const paymentTermsNextKey = (id: number) => `${PAYMENT_TERMS_NEXT_PREFIX}${id}`;
export const FIXED_TERMS_WINDOW_MS = 24 * 60 * 60 * 1000;
export const FIXED_TERMS_HOLD_MS = 6 * 60 * 60 * 1000;
export const FIXED_TERMS_JOBS = 3;
export const FIXED_TERMS_HOLD_NOTE = "Upwork can't read fixed-price payment terms right now. This proposal stays approved. Hourly bids still go out.";

export interface FixedTermsHit { jobId: string; at: number }
export interface FixedTermsState { hits: FixedTermsHit[]; until: number | null }

export const emptyFixedTerms = (): FixedTermsState => ({ hits: [], until: null });

export function fixedTermsHoldActive(state: FixedTermsState, now = Date.now()): boolean {
  return state.until !== null && state.until > now;
}

// A new distinct fixed job inside 24h joins the window. Three of them arm a 6h hold.
// A later failure while three are still in the window arms it again, which is how a failed probe waits another 6h.
export function nextFixedTermsState(prev: FixedTermsState, jobId: string, now = Date.now()): FixedTermsState {
  const cutoff = now - FIXED_TERMS_WINDOW_MS;
  const hits = prev.hits.filter((hit) => hit.at >= cutoff && hit.jobId !== jobId);
  hits.push({ jobId, at: now });
  const stillHeld = prev.until !== null && prev.until > now ? prev.until : null;
  const until = hits.length >= FIXED_TERMS_JOBS ? now + FIXED_TERMS_HOLD_MS : stillHeld;
  return { hits, until };
}

export async function loadFixedTerms(env: Env): Promise<FixedTermsState> {
  const raw = await getKv(env, FIXED_TERMS_HOLD_KEY);
  if (!raw) return emptyFixedTerms();
  try {
    const parsed = JSON.parse(raw) as FixedTermsState;
    const hits = Array.isArray(parsed?.hits)
      ? parsed.hits.filter((hit) => hit && typeof hit.jobId === 'string' && Number.isFinite(hit.at))
      : [];
    const until = Number.isFinite(parsed?.until) ? Number(parsed.until) : null;
    return { hits, until };
  } catch {
    return emptyFixedTerms();
  }
}

export async function saveFixedTerms(env: Env, state: FixedTermsState): Promise<void> {
  if (!state.hits.length && state.until === null) {
    await delKv(env, FIXED_TERMS_HOLD_KEY);
    return;
  }
  await putKv(env, FIXED_TERMS_HOLD_KEY, JSON.stringify(state));
}

export const clearFixedTermsHold = (env: Env) => delKv(env, FIXED_TERMS_HOLD_KEY);

export async function paymentTermsCoolingIds(env: Env, now = Date.now()): Promise<number[]> {
  const { results } = await env.DB.prepare("SELECT key, value FROM kv WHERE key LIKE 'send:paymentTerms:%'").all<{ key: string; value: string }>();
  const ids: number[] = [];
  for (const row of results) {
    const id = Number(row.key.slice(PAYMENT_TERMS_NEXT_PREFIX.length));
    if (Number.isInteger(id) && id > 0 && Number(row.value) > now) ids.push(id);
  }
  return ids;
}
