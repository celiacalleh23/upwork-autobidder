// Full Upwork tool results from a proposal send. Secrets are removed; the rest is kept whole.

const SECRET_KEY = /^(?:authorization|proxy-authorization|cookie|set-cookie|token|access_token|refresh_token|id_token|client_secret|api_key|apikey|secret|password|session|sessionid)$/i;
const SECRET_TEXT = /\b(?:bearer\s+\S+|connect\.sid=\S+|(?:access_token|refresh_token|id_token|client_secret|api_key|token)(["']?\s*[:=]\s*["']?)[^\s"',}&]+)/gi;

export interface PublicMcpResult {
  tool: string;
  isError: boolean;
  content: { type: string; text?: string }[];
  structuredContent: unknown;
}

export function sendToolBase(name: string): string {
  return name.split(/__|\./).pop() || name;
}

export function isProposalSendTool(name: string): boolean {
  const base = sendToolBase(name);
  return base === 'manage_proposals' || base === 'confirm_preview';
}

export function redactString(value: string): string {
  return value.replace(SECRET_TEXT, (match, sep?: string) => (sep ? `token${sep}[redacted]` : '[redacted]'));
}

export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 12) return '[redacted]';
  if (typeof value === 'string') return redactString(value);
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = SECRET_KEY.test(key) ? '[redacted]' : redactSecrets(item, depth + 1);
  return out;
}

export function publicMcpResult(tool: string, result: { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean }): PublicMcpResult {
  const content = (result.content ?? []).map((part) => {
    const item: { type: string; text?: string } = { type: String(part.type) };
    if (part.text !== undefined) item.text = part.text;
    return item;
  });
  return redactSecrets({
    tool: sendToolBase(tool),
    isError: result.isError === true,
    content,
    structuredContent: result.structuredContent === undefined ? null : result.structuredContent,
  }) as PublicMcpResult;
}

function findTrace(value: unknown, depth: number): string | null {
  if (depth > 8 || typeof value !== 'object' || value === null) return null;
  if (!Array.isArray(value)) {
    const id = (value as { trace_id?: unknown }).trace_id;
    if (typeof id === 'string' && id.trim()) return id;
  }
  for (const item of Object.values(value as Record<string, unknown>)) {
    if (typeof item === 'string') {
      const embedded = /"trace_id"\s*:\s*"([^"]+)"/.exec(item);
      if (embedded?.[1]) return embedded[1];
      continue;
    }
    const hit = findTrace(item, depth + 1);
    if (hit) return hit;
  }
  return null;
}

export function traceIdOf(value: unknown): string | null {
  if (typeof value === 'string') {
    const embedded = /"trace_id"\s*:\s*"([^"]+)"/.exec(value);
    if (embedded?.[1]) return embedded[1];
    try { return findTrace(JSON.parse(value), 0); } catch { return null; }
  }
  return findTrace(value, 0);
}
