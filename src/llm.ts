import { readFileSync } from 'node:fs';
import { validateReview, type Review } from './schema.ts';
import type { Effort } from './config.ts';

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  cache_hit_tokens: number;
  cache_miss_tokens: number;
}

export interface RepoTools {
  readFile(path: string, startLine?: number, endLine?: number): string;
  grep(pattern: string, pathPrefix?: string): string;
}

export interface CallResult {
  review: Review;
  usage: Usage;
  cost_usd: number;
  attempts: number;
  toolRounds: number;
  toolCalls: number;
  model: string;
  /** true when any attempt ended with `finish_reason=length`: the output budget ran out. */
  truncated: boolean;
  /** true when a length-truncated reasoning call had to fall back to a lower effort. */
  degraded: boolean;
  /** effort requested by config/caller before any fallback. */
  requestedEffort: Effort;
  /** effort used on the final successful attempt. */
  effortUsed: Effort;
  /** finish_reason of the first response we got back, for diagnostics. */
  firstFinishReason: string;
  /** most reasoning chars seen, across attempts (reasoning is charged to the output budget). */
  reasoningChars: number;
  /** the `max_tokens` we actually sent. */
  maxOutputTokens: number;
}

export interface LlmOptions {
  apiKey: string;
  model: string;
  baseUrl: string;
  effort: Effort;
  maxTokens: number;
  mockPath?: string;
  tools?: RepoTools;
  maxToolRounds?: number;
  onRetry?: (note: string) => void;
}

const TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a bounded line range from a repository file to verify callers, callees, or guards outside the diff.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Repo-relative file path, e.g. src/routes/orders.ts' },
          start_line: { type: 'integer', description: '1-based start line (default 1)' },
          end_line: { type: 'integer', description: '1-based end line (max 200 lines per call)' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Fixed-string search across repository files (returns matches with surrounding lines) to find callers or definitions.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Exact identifier or literal string to search for (min 2 chars)' },
          path_prefix: { type: 'string', description: 'Optional repo-relative directory or file prefix, e.g. src/' },
        },
        required: ['pattern'],
      },
    },
  },
] as const;

/**
 * USD per 1M tokens, `[off-peak, peak]`, copied by hand from DeepSeek's published rates:
 * https://api-docs.deepseek.com/quick_start/pricing — that page wins over this table.
 *
 * Only used to print an estimate in the summary. It is a hardcoded copy of a price list, so it
 * drifts silently; if the number in the footer ever matters, read it from the API, not from here.
 */
const PRICES = {
  'deepseek-flash': { hit: [0.003, 0.006], miss: [0.15, 0.3], out: [0.6, 1.2] },
  'deepseek-v4-pro': { hit: [0.022, 0.044], miss: [0.66, 1.32], out: [1.98, 3.96] },
} as const;

/**
 * Peak windows as this tool assumes them: 01:00-04:00 and 06:00-10:00 UTC, Mon-Fri, everything
 * else at half price. Verify against the pricing page above before trusting a peak/off-peak split.
 */
export function isPeak(now = new Date()): boolean {
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return false;
  const h = now.getUTCHours();
  return (h >= 1 && h < 4) || (h >= 6 && h < 10);
}

export function estimateCost(model: string, usage: Usage, now = new Date()): number {
  const key = (Object.keys(PRICES) as (keyof typeof PRICES)[]).find((k) => model.includes(k)) ?? 'deepseek-flash';
  const p = PRICES[key];
  const i = isPeak(now) ? 1 : 0;
  return (
    (usage.cache_hit_tokens * p.hit[i]) / 1e6 +
    (usage.cache_miss_tokens * p.miss[i]) / 1e6 +
    (usage.completion_tokens * p.out[i]) / 1e6
  );
}

function readUsage(json: any): Usage {
  const u = json?.usage ?? {};
  const prompt = Number(u.prompt_tokens ?? 0);
  const hit = Number(u.prompt_cache_hit_tokens ?? 0);
  const miss = Number(u.prompt_cache_miss_tokens ?? Math.max(0, prompt - hit));
  return { prompt_tokens: prompt, completion_tokens: Number(u.completion_tokens ?? 0), cache_hit_tokens: hit, cache_miss_tokens: miss };
}

type ChatMsg = Record<string, unknown>;

function addUsage(acc: Usage, u: Usage): void {
  acc.prompt_tokens += u.prompt_tokens;
  acc.completion_tokens += u.completion_tokens;
  acc.cache_hit_tokens += u.cache_hit_tokens;
  acc.cache_miss_tokens += u.cache_miss_tokens;
}

function runToolCall(tools: RepoTools, name: string, rawArgs: unknown): string {
  let args: Record<string, unknown> = {};
  if (typeof rawArgs === 'string') {
    try { args = JSON.parse(rawArgs) as Record<string, unknown>; } catch { return `error: invalid JSON arguments for ${name}`; }
  } else if (rawArgs && typeof rawArgs === 'object') {
    args = rawArgs as Record<string, unknown>;
  }
  if (name === 'read_file') {
    return tools.readFile(
      String(args.path ?? ''),
      args.start_line !== undefined ? Number(args.start_line) : undefined,
      args.end_line !== undefined ? Number(args.end_line) : undefined,
    );
  }
  if (name === 'grep') {
    return tools.grep(
      String(args.pattern ?? ''),
      args.path_prefix !== undefined ? String(args.path_prefix) : undefined,
    );
  }
  return `error: unknown tool '${name}'`;
}

async function post(
  opts: LlmOptions,
  messages: ChatMsg[],
  extra: ChatMsg[],
  effort: Effort,
  allowTools: boolean,
) {
  const body: Record<string, unknown> = {
    model: opts.model,
    messages: [...messages, ...extra],
    response_format: { type: 'json_object' },
    max_tokens: opts.maxTokens,
    stream: false,
  };
  if (allowTools) {
    body.tools = TOOL_DEFS;
    body.tool_choice = 'auto';
  }
  if (effort === 'none') body.thinking = { type: 'disabled' };
  else {
    body.thinking = { type: 'enabled' };
    body.reasoning_effort = effort;
  }
  const res = await fetch(`${opts.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw Object.assign(new Error(`model API ${res.status}: ${(await res.text()).slice(0, 400)}`), { status: res.status });
  return (await res.json()) as any;
}

export async function callModel(messages: { role: 'system' | 'user' | 'assistant'; content: string }[], opts: LlmOptions): Promise<CallResult> {
  if (opts.mockPath) {
    const review = JSON.parse(readFileSync(opts.mockPath, 'utf8'));
    const v = validateReview(review);
    if (!v.review) throw new Error(`mock file is not a valid review: ${v.errors.join('; ')}`);
    return {
      review: v.review,
      usage: { prompt_tokens: 0, completion_tokens: 0, cache_hit_tokens: 0, cache_miss_tokens: 0 },
      cost_usd: 0,
      attempts: 0,
      toolRounds: 0,
      toolCalls: 0,
      model: 'mock',
      truncated: false,
      degraded: false,
      requestedEffort: opts.effort,
      effortUsed: opts.effort,
      firstFinishReason: 'mock',
      reasoningChars: 0,
      maxOutputTokens: opts.maxTokens,
    };
  }

  const NEXT_EFFORT: Record<Effort, Effort | null> = {
    max: 'high',
    high: 'low',
    low: null,
    none: null,
  };

  const maxToolRounds = opts.tools ? (opts.maxToolRounds ?? 5) : 0;
  const toolHistory: ChatMsg[] = [];
  const retryExtra: ChatMsg[] = [];
  let lastErrors: string[] = [];
  // Thinking costs output tokens. When high/max exhausts max_tokens mid-reasoning, step down
  // to a lower thinking effort (never silently disable thinking with 'none') so reasoning stays active.
  let effort: Effort = opts.effort;
  let truncated = false;
  let degraded = false;
  let firstFinishReason: string | null = null;
  let reasoningChars = 0;
  let attempt = 1;
  let toolRounds = 0;
  let toolCallsCount = 0;
  const totalUsage: Usage = { prompt_tokens: 0, completion_tokens: 0, cache_hit_tokens: 0, cache_miss_tokens: 0 };
  let totalCostUsd = 0;

  while (attempt <= 3) {
    const allowTools = Boolean(opts.tools) && toolRounds < maxToolRounds && retryExtra.length === 0;
    let json: any;
    try {
      json = await post(opts, messages as ChatMsg[], [...toolHistory, ...retryExtra], effort, allowTools);
    } catch (e: any) {
      const status = e?.status as number | undefined;
      if (attempt < 3 && (status === 429 || status === 503 || status === 500)) {
        opts.onRetry?.(`HTTP ${status}, retrying`);
        await new Promise((r) => setTimeout(r, 1200 * attempt));
        attempt++;
        continue;
      }
      throw e;
    }
    const msg = json?.choices?.[0]?.message ?? {};
    const content: string = msg.content ?? '';
    const usage = readUsage(json);
    addUsage(totalUsage, usage);
    totalCostUsd += estimateCost(opts.model, usage);
    const finish = String(json?.choices?.[0]?.finish_reason ?? 'unknown');
    if (firstFinishReason === null) firstFinishReason = finish;
    if (finish === 'length') truncated = true;
    const reasoning = String(msg.reasoning_content ?? '').length;
    if (reasoning > reasoningChars) reasoningChars = reasoning;

    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (opts.tools && toolCalls.length > 0 && toolRounds < maxToolRounds) {
      toolHistory.push({
        role: 'assistant',
        content: msg.content ?? '',
        tool_calls: toolCalls,
        ...(msg.reasoning_content !== undefined ? { reasoning_content: msg.reasoning_content } : {}),
      });
      for (const tc of toolCalls.slice(0, 8)) {
        const result = runToolCall(opts.tools, String(tc?.function?.name ?? ''), tc?.function?.arguments);
        toolHistory.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: result,
        });
        toolCallsCount++;
      }
      toolRounds++;
      if (toolRounds >= maxToolRounds) {
        toolHistory.push({ role: 'user', content: 'Tool budget reached. Return the final JSON review object now.' });
      }
      continue;
    }

    if (!content.trim()) {
      lastErrors = [`empty response (finish_reason=${finish}, reasoning=${reasoning} chars, completion_tokens=${usage.completion_tokens})`];
      if (finish === 'length') {
        const nextEffort = NEXT_EFFORT[effort];
        if (!nextEffort) break;
        effort = nextEffort;
        degraded = true;
      }
      retryExtra.length = 0;
      retryExtra.push({ role: 'user', content: 'Your reply was empty. Reply with the JSON object only, no prose and no markdown fence.' });
      opts.onRetry?.(`${lastErrors[0]} -> effort=${effort}`);
      attempt++;
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(content);
      try {
        parsed = JSON.parse(fenced ? fenced[1] : content.replace(/^[^{[]*/, ''));
      } catch {
        lastErrors = ['response was not valid JSON'];
        retryExtra.length = 0;
        retryExtra.push({ role: 'assistant', content: content.slice(0, 500) });
        retryExtra.push({ role: 'user', content: 'That was not valid JSON. Return only the JSON object described in the instructions.' });
        opts.onRetry?.('invalid JSON, retrying');
        attempt++;
        continue;
      }
    }

    const v = validateReview(parsed);
    if (!v.review) {
      lastErrors = v.errors;
      retryExtra.length = 0;
      retryExtra.push({ role: 'user', content: `That JSON failed validation: ${v.errors.slice(0, 8).join('; ')}. Return corrected JSON for the same review.` });
      opts.onRetry?.(`${v.errors.length} schema error(s), retrying`);
      attempt++;
      continue;
    }

    return {
      review: v.review,
      usage: totalUsage,
      cost_usd: totalCostUsd,
      attempts: attempt,
      toolRounds,
      toolCalls: toolCallsCount,
      model: opts.model,
      truncated,
      degraded: degraded || truncated,
      requestedEffort: opts.effort,
      effortUsed: effort,
      firstFinishReason: firstFinishReason ?? 'unknown',
      reasoningChars,
      maxOutputTokens: opts.maxTokens,
    };
  }
  throw new Error(`model did not return a valid review: ${lastErrors.join('; ')}`);
}
