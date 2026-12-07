import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDiff, numberedDiff, shardDiff } from './diff.ts';
import { diffFor, defaultBase, repoRoot, readRepoLines, grepRepoPattern, type DiffMode } from './git.ts';
import { loadConfig, ignored, type Config, type FailOn, type Effort } from './config.ts';
import { staticFindings } from './static.ts';
import { buildContext } from './context.ts';
import { buildMessages } from './prompt.ts';
import { callModel, type CallResult, type RepoTools, type Usage } from './llm.ts';
import { verifyCandidates } from './verify.ts';
import { groundFindings } from './grounding.ts';
import { dedupFindings, assignIds } from './dedup.ts';
import { countBlockers, renderTerminal, toReviewPayload } from './gate.ts';
import { detectGh, postReview } from './github.ts';
import { loadEnv } from './env.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

export interface RunOptions {
  mode: DiffMode;
  base?: string | null;
  staticOnly?: boolean;
  dryRun?: boolean;
  mock?: string;
  post?: boolean;
  format?: 'terminal' | 'json' | 'markdown';
  quiet?: boolean;
  prTitle?: string;
  prBody?: string;
  failOn?: FailOn;
  effort?: Effort;
  model?: string;
  verifyModel?: string;
  verifyEffort?: Effort;
  maxFindings?: number;
  packs?: string[];
}
export function loadPacks(root: string, ids: string[]): { id: string; text: string }[] {
  const out: { id: string; text: string }[] = [];
  for (const id of ids) {
    const local = join(root, '.ai-review', 'packs', `${id}.md`);
    const bundled = join(HERE, '..', 'packs', `${id}.md`);
    const p = existsSync(local) ? local : bundled;
    if (!existsSync(p)) continue;
    out.push({ id, text: readFileSync(p, 'utf8') });
  }
  return out;
}

function prFromEvent(): { title?: string; body?: string } {
  const p = process.env.GITHUB_EVENT_PATH;
  if (!p) return {};
  try {
    const ev = JSON.parse(readFileSync(p, 'utf8'));
    return { title: ev?.pull_request?.title, body: ev?.pull_request?.body ?? '' };
  } catch {
    return {};
  }
}

async function runPool<T>(tasks: (() => Promise<T>)[], concurrency: number): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let cursor = 0;
  async function worker() {
    while (cursor < tasks.length) {
      const i = cursor++;
      results[i] = await tasks[i]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()));
  return results;
}

function combineSummaries(bucketRuns: { label: string; result: CallResult }[]): string {
  if (bucketRuns.length === 1) return bucketRuns[0].result.review.summary;
  const withFindings = bucketRuns.filter((b) => b.result.review.findings.length > 0);
  const chosen = withFindings.length ? withFindings : bucketRuns;
  return chosen
    .slice(0, 4)
    .map((b) => `[${b.label}] ${b.result.review.summary}`)
    .join('\n\n');
}

export async function runReview(opts: RunOptions): Promise<{ exitCode: number }> {
  const say = (s: string) => { if (!opts.quiet) process.stderr.write(s + '\n'); };
  const root = repoRoot();
  try { process.chdir(root); } catch { /* keep cwd */ }
  const { config: fileCfg, source } = loadConfig(root, {
    fail_on: opts.failOn,
    effort: opts.effort,
    model: opts.model,
    verify_model: opts.verifyModel,
    verify_effort: opts.verifyEffort,
    max_findings: opts.maxFindings,
    packs: opts.packs,
  } as Partial<Config>);

  const base = opts.base ?? (opts.mode === 'range' ? defaultBase() : null);
  const { raw, label } = diffFor(opts.mode, base);
  const diff = parseDiff(raw);

  const kept = diff.files.filter((f) => !ignored(f.path, fileCfg.ignore));
  if (kept.length !== diff.files.length) {
    diff.files = kept;
    diff.raw = raw;
  }
  if (!diff.files.length) {
    say(`ai-review: nothing to review (${label}).`);
    if (opts.format === 'json') console.log(JSON.stringify({ summary: 'no changes', findings: [] }, null, 2));
    return { exitCode: 0 };
  }

  // Step 0 — free, deterministic.
  const staticHits = staticFindings(diff);
  say(`ai-review: ${diff.files.length} file(s) changed, ${staticHits.length} static hit(s) · ${label}`);

  // Loaded before anything can render or post: a token kept in .env is the normal local case,
  // and every payload below links each finding to the reviewed blob. detectGh only reads env and
  // the event file; it never talks to the network, so this is safe even with --no-post.
  loadEnv(root, root);
  const gh = detectGh();

  if (opts.staticOnly) {
    const payload = toReviewPayload({
      findings: staticHits, droppedCount: 0, diff, agent: 'static', failOn: fileCfg.fail_on,
      summary: 'Deterministic scan only (no model call).', model: 'static', costUsd: 0, gate: true,
      contextChars: 0, diffChars: raw.length, link: gh,
    });
    if (opts.format === 'json') console.log(JSON.stringify({ findings: staticHits }, null, 2));
    else console.log(renderTerminal(payload, staticHits, [], process.stdout.isTTY === true));
    return { exitCode: countBlockers(staticHits, fileCfg.fail_on) > 0 ? 1 : 0 };
  }

  // Step 1 — shard large diffs into cohesive module buckets and pack per-bucket context.
  const event = prFromEvent();
  const prTitle = opts.prTitle ?? event.title ?? '';
  const prBody = opts.prBody ?? event.body ?? '';
  const packs = loadPacks(root, fileCfg.packs);
  if (!packs.length) throw new Error(`no packs found for: ${fileCfg.packs.join(', ')}`);
  const buckets = opts.mock ? [{ label: 'mock', diff }] : shardDiff(diff);
  const prepared = buckets.map((b) => ({
    label: b.label,
    diff: b.diff,
    numbered: numberedDiff(b.diff),
    ctx: buildContext({ root, diff: b.diff, prBody, budget: fileCfg.budget_chars }),
  }));
  const hasAnySpecs = prepared.some((p) => p.ctx.hasSpecs);
  const effectivePackIds = hasAnySpecs && !fileCfg.packs.includes('spec') ? [...fileCfg.packs, 'spec'] : fileCfg.packs;
  const effectivePacks = loadPacks(root, effectivePackIds);
  const totalNumberedDiffChars = numberedDiff(diff).length;
  const totalContextChars = prepared.reduce((s, p) => s + p.ctx.chars, 0);
  const combinedContextLog =
    prepared.length === 1
      ? prepared[0].ctx.log
      : prepared.flatMap((p) => p.ctx.log.map((l) => `[${p.label}] ${l}`));

  if (opts.dryRun) {
    say(`— context plan (${prepared.length} bucket(s)) —`);
    for (const p of prepared) {
      if (prepared.length > 1) say(`  [bucket ${p.label}] ${p.diff.files.length} file(s), ${p.numbered.length} diff chars, ${p.ctx.chars}/${fileCfg.budget_chars} ctx chars`);
      for (const l of p.ctx.log) say('  ' + l);
    }
    say(`  diff: ${totalNumberedDiffChars} chars · context: ${totalContextChars} chars · packs: ${effectivePacks.map((p) => p.id).join(', ')}`);
    return { exitCode: 0 };
  }

  const apiKey = process.env.DEEPSEEK_API_KEY || process.env.AI_REVIEW_API_KEY || '';
  if (!apiKey && !opts.mock) throw new Error('DEEPSEEK_API_KEY is not set (needed unless --mock is used)');

  // Step 2 — review each cohesive bucket with merged packs + bounded read-only repo tools.
  const basePrompt = packs.map((p) => p.text).join('\n\n---\n\n');
  const specPrompt = effectivePacks.map((p) => p.text).join('\n\n---\n\n');
  const repoTools: RepoTools = {
    readFile: (path, startLine, endLine) => readRepoLines(root, path, startLine, endLine),
    grep: (pattern, pathPrefix) => grepRepoPattern(root, pattern, pathPrefix),
  };
  const bucketRuns = await runPool(
    prepared.map((p) => async () => {
      const isTestsBucket = p.label === 'tests' && prepared.length > 1;
      const bucketEffort: Effort = isTestsBucket && fileCfg.effort !== 'none' ? 'low' : fileCfg.effort;
      const messages = buildMessages({
        agent: { id: 'review', prompt: p.ctx.hasSpecs ? specPrompt : basePrompt },
        diff: p.numbered,
        prTitle,
        prBody,
        context: p.ctx.blocks,
        maxFindings: fileCfg.max_findings,
        language: fileCfg.language,
      });
      const res = await callModel(messages, {
        apiKey,
        model: fileCfg.model,
        baseUrl: process.env.AI_REVIEW_BASE_URL || 'https://api.deepseek.com',
        effort: bucketEffort,
        maxTokens: fileCfg.max_output_tokens,
        mockPath: opts.mock,
        tools: opts.mock || isTestsBucket ? undefined : repoTools,
        onRetry: (note) => say(`ai-review: retry${prepared.length > 1 ? ` [${p.label}]` : ''} (${note})`),
      });
      return { label: p.label, isTestsBucket, result: res };
    }),
    2,
  );

  const totalUsage: Usage = { prompt_tokens: 0, completion_tokens: 0, cache_hit_tokens: 0, cache_miss_tokens: 0 };
  let totalCostUsd = 0;
  let totalToolRounds = 0;
  let totalToolCalls = 0;
  let anyTruncated = false;
  let anyDegraded = false;
  let maxReasoningChars = 0;
  let effortUsed: Effort = fileCfg.effort;
  let firstFinishReason = bucketRuns[0]?.result.firstFinishReason ?? 'unknown';
  const EFFORT_ORDER: Record<Effort, number> = { none: 0, low: 1, high: 2, max: 3 };
  const allModelFindings = bucketRuns.flatMap((b) => b.result.review.findings);
  for (const { isTestsBucket, result: r } of bucketRuns) {
    totalUsage.prompt_tokens += r.usage.prompt_tokens;
    totalUsage.completion_tokens += r.usage.completion_tokens;
    totalUsage.cache_hit_tokens += r.usage.cache_hit_tokens;
    totalUsage.cache_miss_tokens += r.usage.cache_miss_tokens;
    totalCostUsd += r.cost_usd;
    totalToolRounds += r.toolRounds;
    totalToolCalls += r.toolCalls;
    if (r.truncated) anyTruncated = true;
    if (r.degraded) anyDegraded = true;
    if (r.reasoningChars > maxReasoningChars) maxReasoningChars = r.reasoningChars;
    if (r.firstFinishReason === 'length') firstFinishReason = 'length';
    if (!isTestsBucket && EFFORT_ORDER[r.effortUsed] < EFFORT_ORDER[effortUsed]) effortUsed = r.effortUsed;
  }

  let summary = combineSummaries(bucketRuns);
  const modelName = bucketRuns[0]?.result.model ?? fileCfg.model;

  // Step 3 — ground against the full diff, dedup, optionally verify candidates, then cap.
  const baseUrl = process.env.AI_REVIEW_BASE_URL || 'https://api.deepseek.com';
  const rawVerify = fileCfg.verify_model.trim();
  const verifyModel =
    !rawVerify || rawVerify === 'none' || rawVerify === 'off' || rawVerify === 'false'
      ? ''
      : rawVerify === 'auto'
        ? fileCfg.model === 'deepseek-flash'
          ? 'deepseek-v4-pro'
          : ''
        : rawVerify;

  const staticGrounded = groundFindings(staticHits, diff);
  const modelGrounded = groundFindings(allModelFindings, diff);
  let candidateFindings = dedupFindings(modelGrounded.kept);
  let droppedList = [...staticGrounded.dropped, ...modelGrounded.dropped];
  let verifiedDropped = 0;

  if (verifyModel && candidateFindings.length > 0 && !opts.mock) {
    const verifiedRes = await verifyCandidates({
      candidates: candidateFindings,
      diff,
      apiKey,
      model: verifyModel,
      baseUrl,
      effort: fileCfg.verify_effort,
      maxTokens: fileCfg.max_output_tokens,
      tools: repoTools,
      onRetry: (note) => say(`ai-review: verify retry (${note})`),
    });
    totalUsage.prompt_tokens += verifiedRes.usage.prompt_tokens;
    totalUsage.completion_tokens += verifiedRes.usage.completion_tokens;
    totalUsage.cache_hit_tokens += verifiedRes.usage.cache_hit_tokens;
    totalUsage.cache_miss_tokens += verifiedRes.usage.cache_miss_tokens;
    totalCostUsd += verifiedRes.cost_usd;
    totalToolRounds += verifiedRes.toolRounds;
    totalToolCalls += verifiedRes.toolCalls;
    if (verifiedRes.truncated) anyTruncated = true;
    if (verifiedRes.degraded) anyDegraded = true;
    if (verifiedRes.reasoningChars > maxReasoningChars) maxReasoningChars = verifiedRes.reasoningChars;

    const reGrounded = groundFindings(verifiedRes.review.findings, diff);
    verifiedDropped = Math.max(0, candidateFindings.length - reGrounded.kept.length);
    droppedList = [...droppedList, ...reGrounded.dropped];
    candidateFindings = dedupFindings(reGrounded.kept);
    if (candidateFindings.length === 0 && staticGrounded.kept.length === 0) {
      summary = verifiedRes.review.summary;
    }
  }

  // A truncated call that produced no findings is not a clean review (exits 2). If a retry
  // at a lower thinking effort produced findings, surface the degraded fallback metadata anyway.
  const incomplete = allModelFindings.length === 0 && anyTruncated;
  const degraded = anyDegraded || anyTruncated;

  const RANK: Record<string, number> = { CRITICAL: 3, WARNING: 2, SUGGESTION: 1 };
  const merged = assignIds(
    dedupFindings([...staticGrounded.kept, ...candidateFindings])
      .sort((a, b) => (RANK[b.severity] ?? 0) - (RANK[a.severity] ?? 0))
      .slice(0, fileCfg.max_findings),
  );

  const truncationInfo = degraded
    ? {
        truncated: anyTruncated,
        degraded: anyDegraded,
        requestedEffort: fileCfg.effort,
        effortUsed,
        firstFinishReason,
        reasoningChars: maxReasoningChars,
        maxOutputTokens: fileCfg.max_output_tokens,
      }
    : null;

  const payload = toReviewPayload({
    findings: merged,
    droppedCount: droppedList.length,
    diff,
    agent: packs.map((p) => p.id).join('+'),
    failOn: fileCfg.fail_on,
    summary,
    model: verifyModel && candidateFindings.length + verifiedDropped > 0 ? `${modelName}+${verifyModel}` : modelName,
    costUsd: totalCostUsd,
    gate: true,
    contextChars: totalContextChars,
    diffChars: totalNumberedDiffChars,
    incomplete: truncationInfo,
    link: gh,
  });

  // Step 4 — persist + emit.
  const artifactDir = join(root, '.ai-review');
  mkdirSync(artifactDir, { recursive: true });
  writeFileSync(
    join(artifactDir, 'last.json'),
    JSON.stringify(
      {
        at: new Date().toISOString(),
        base: base ?? null,
        label,
        configSource: source,
        packs: packs.map((p) => p.id),
        buckets: bucketRuns.map((b) => ({
          label: b.label,
          files: prepared.find((p) => p.label === b.label)?.diff.files.length ?? 0,
          tool_rounds: b.result.toolRounds,
          tool_calls: b.result.toolCalls,
          cost_usd: b.result.cost_usd,
        })),
        model: modelName,
        verify_model: verifyModel || null,
        verified_dropped: verifiedDropped,
        requested_effort: fileCfg.effort,
        effort_used: effortUsed,
        degraded,
        tool_rounds: totalToolRounds,
        tool_calls: totalToolCalls,
        usage: totalUsage,
        cost_usd: totalCostUsd,
        context_log: combinedContextLog,
        summary,
        findings: merged,
        dropped: droppedList.map((d) => ({ file: d.finding.file, line: d.finding.start_line, reason: d.reason })),
        incomplete: truncationInfo
          ? {
              finish_reason: firstFinishReason,
              reasoning_chars: maxReasoningChars,
              max_output_tokens: fileCfg.max_output_tokens,
              requested_effort: fileCfg.effort,
              effort_used: effortUsed,
            }
          : null,
      },
      null,
      2,
    ),
  );

  const wantPost = opts.post ?? (process.env.AI_REVIEW_POST !== 'false' && fileCfg.post);
  if (wantPost && gh) {
    const res = await postReview(gh, payload);
    say(`ai-review: posted review to ${gh.repo}#${gh.pr} (${res.inline} inline${res.fallback ? ', summary-only fallback' : ''})`);
  }

  if (opts.format === 'json') {
    console.log(
      JSON.stringify(
        {
          summary,
          findings: merged,
          incomplete,
          degraded,
          truncated: anyTruncated,
          requested_effort: fileCfg.effort,
          effort_used: effortUsed,
          finish_reason: firstFinishReason,
          max_output_tokens: fileCfg.max_output_tokens,
          verify_model: verifyModel || null,
          verified_dropped: verifiedDropped,
          buckets: bucketRuns.length,
          tool_rounds: totalToolRounds,
          tool_calls: totalToolCalls,
          cost_usd: totalCostUsd,
          usage: totalUsage,
        },
        null,
        2,
      ),
    );
  } else if (opts.format === 'markdown') {
    console.log(payload.body);
  } else if (!opts.quiet || merged.length) {
    console.log(renderTerminal(payload, merged, droppedList, process.stdout.isTTY === true));
  }

  const blockers = countBlockers(merged, fileCfg.fail_on);
  if (incomplete) {
    say(
      `ai-review: INCOMPLETE — the model hit the output limit (${maxReasoningChars} reasoning chars, finish_reason=${firstFinishReason}, max_output_tokens=${fileCfg.max_output_tokens}). This is not a clean review.`,
    );
  } else if (degraded) {
    say(
      `ai-review: DEGRADED — Attempt 1 hit the output limit (finish_reason=${firstFinishReason}, effort ${fileCfg.effort} -> ${effortUsed}).`,
    );
  }
  if (blockers > 0) {
    say(`ai-review: ${blockers} finding(s) at or above '${fileCfg.fail_on}'`);
    return { exitCode: 1 };
  }
  // An incomplete review did not complete, so it must never exit 0 (the documented contract is
  // 0 clean, 1 blockers, 2 tool error).
  return { exitCode: incomplete ? 2 : 0 };
}
