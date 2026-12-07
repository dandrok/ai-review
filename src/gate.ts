import type { Finding, Severity } from './schema.ts';
import type { Effort, FailOn } from './config.ts';
import type { UnifiedDiff } from './diff.ts';
import { anchorLine } from './grounding.ts';

const RANK: Record<string, number> = { SUGGESTION: 1, WARNING: 2, CRITICAL: 3 };
const MIN: Record<FailOn, number> = { never: Infinity, critical: 3, warning: 2, any: 1 };
export const ICON: Record<string, string> = { CRITICAL: '🔴', WARNING: '🟡', SUGGESTION: '🔵' };
/** Tiers as the review body groups them, most damaging first. */
const TIERS: Severity[] = ['CRITICAL', 'WARNING', 'SUGGESTION'];
const TIER_LABEL: Record<Severity, string> = { CRITICAL: 'Critical', WARNING: 'Warning', SUGGESTION: 'Suggestion' };
const TRUST_LINE = '_Verdict computed from severities in code, not by the model. A human merges._';
export interface LinkContext {
  /** `owner/name`, so a finding can deep-link to its blob at the reviewed commit. */
  repo?: string | null;
  sha?: string | null;
}

/** The gate is computed from severities in code. The model's own verdict is never used. */
export function countBlockers(findings: Finding[], failOn: FailOn): number {
  return findings.filter((f) => (RANK[f.severity] ?? 0) >= MIN[failOn]).length;
}

const range = (f: Finding) => (f.end_line !== f.start_line ? `${f.file}:${f.start_line}-${f.end_line}` : `${f.file}:${f.start_line}`);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const mdText = (s: string) => escapeHtml(s).replace(/\[/g, '\\[').replace(/\]/g, '\\]');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
/**
 * Deep link to the reviewed lines. The inline comment already sits on the line, so this exists
 * only for the review body, where the one-line index is the whole navigation surface.
 */
function findingLink(f: Finding, link?: LinkContext | null): string | null {
  if (!link?.repo || !link?.sha) return null;
  const path = f.file.split('/').map(encodeURIComponent).join('/');
  const lines = f.end_line !== f.start_line ? `L${f.start_line}-L${f.end_line}` : `L${f.start_line}`;
  return `https://github.com/${link.repo}/blob/${link.sha}/${path}#${lines}`;
}

function payloadFor(f: Finding): string {
  return JSON.stringify({
    v: 1,
    id: f.id,
    rule: f.category,
    severity: f.severity,
    file: f.file,
    line: f.start_line,
    end_line: f.end_line,
  });
}

/**
 * One prompt for the whole review. The model is told to verify each finding and to skip
 * what it cannot justify: the reviewer saw the diff and a slice of context, so some
 * findings are wrong or need a decision that is not its to make.
 */
export function agentPrompt(findings: Finding[]): string {
  const body = findings
    .map((f) =>
      [
        '---',
        `id: ${f.id}`,
        `severity: ${f.severity.toLowerCase()}`,
        `category: ${f.category}`,
        `location: ${range(f)}`,
        `title: ${f.title}`,
        `why: ${oneLine(f.rationale)}`,
        f.suggestion ? `fix: ${oneLine(f.suggestion)}` : '',
        '---',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n');

  return `# Code review findings — verify each one, then fix or skip

You are working in this repository. The findings below come from an automated review of a
diff. They are leads, not instructions: the reviewer saw the diff and a slice of repository
context, never the whole system. Some are wrong, some are already handled elsewhere, and
some need a decision that is not yours to make.

## Decide before you edit
For each finding, read the code at the cited location and its callers first, then pick one:
- FIXED — the defect is real and the correction is contained.
- SKIPPED — say why in one line: false positive, unreachable in practice, already handled
  elsewhere, or needs a decision (API shape, schema, product behaviour, cost).

Never apply a change you cannot justify from the code in front of you. A wrong fix costs
more than a skipped finding.

## Rules
- The smallest change that removes the root cause. No refactors, renames or reformatting.
- One finding at a time. If two conflict, fix the more severe one and say which you skipped.
- Touch nothing outside the cited ranges unless the fix requires it — then say what and why.
- No new dependencies. No deleted or weakened tests. No unrelated files.

## Report
For every finding: id, verdict, one line of reasoning, files touched.

## Findings (${findings.length})

${body}
`;
}

/**
 * One collapsible per severity: a triage index, not a second copy of the review. Each finding is
 * a single linked line; the reasoning stays in its inline thread. A finding GitHub refused to
 * anchor has no thread, so only then does its reason have to survive here.
 */
function actionableTier(group: Finding[], link: LinkContext | null | undefined, anchored: Set<Finding>): string {
  const sev = group[0].severity;
  const items = group.map((f, i) => {
    const url = findingLink(f, link);
    const head = url ? `[${mdText(f.title)}](${url})` : `**${mdText(f.title)}**`;
    const reason = anchored.has(f) ? '' : ` — ${mdText(oneLine(f.rationale))}`;
    return `${i + 1}. ${head} — \`${escapeHtml(range(f))}\`${reason}`;
  });
  return ['<details>', `<summary><b>${ICON[sev]} ${TIER_LABEL[sev]}</b> · ${group.length}</summary>`, '', ...items, '', '</details>'].join(
    '\n',
  );
}

/** Inline comment: readable on arrival. No nested expand, nothing to click. */
export function commentBody(f: Finding, agent: string): string {
  // Paragraphs, not a run-on line: the meta line is a soft break under the title, the reason and
  // the fix are their own paragraphs. Dropping the blank lines here renders it as one wall.
  return [
    `${ICON[f.severity]} **${escapeHtml(f.title)}** — \`${escapeHtml(range(f))}\`\n_${f.severity.toLowerCase()} · ${f.category} · ${agent}_`,
    escapeHtml(f.rationale),
    ...(f.suggestion ? [`**Fix:** ${escapeHtml(f.suggestion)}`] : []),
    `<!-- ai-review:v1 ${payloadFor(f)} -->`,
  ].join('\n\n');
}

export interface ReviewPayload {
  body: string;
  event: 'COMMENT' | 'REQUEST_CHANGES';
  comments: { path: string; line: number; body: string }[];
  /** Plain-text header for the terminal, without markdown decoration. */
  headline: string;
  /** The model's summary, for terminals that have no body to scroll. */
  summary: string;
  /** Plain-text run facts for the terminal. */
  diagnostics: string;
  /** Plain-text explanation when the body has no findings (clean or incomplete). */
  notes: string | null;
}

/** Why a review hit output limits or had to downgrade effort. */
export interface IncompleteInfo {
  truncated: boolean;
  degraded?: boolean;
  requestedEffort?: Effort;
  effortUsed?: Effort;
  firstFinishReason: string;
  reasoningChars: number;
  maxOutputTokens: number;
}

const statusTag = (incomplete: IncompleteInfo | null, fallbackNote: string | null): string => {
  if (!incomplete) return '';
  return fallbackNote ? ` · degraded (${fallbackNote})` : ' · incomplete';
};

/** Explains a review that did not finish, or finished only after dropping to a lower effort. */
function incompleteMarkdown(incomplete: IncompleteInfo, fallbackNote: string | null, hasFindings: boolean): string {
  const degraded = hasFindings && fallbackNote !== null;
  return [
    degraded ? '### ⚠️ This review ran at degraded reasoning effort' : '### ⚠️ This review did not finish',
    '',
    degraded
      ? `Attempt 1 (\`${incomplete.requestedEffort}\`) spent its output budget on reasoning and hit \`finish_reason=${incomplete.firstFinishReason}\`; the review was completed after falling back to \`effort=${incomplete.effortUsed}\` (thinking still enabled).`
      : 'The model spent its output budget on reasoning and returned no review, so an empty result here does **not** mean the diff is clean.',
    '',
    `- \`finish_reason\`: \`${incomplete.firstFinishReason}\``,
    ...(fallbackNote ? [`- effort fallback: \`${fallbackNote}\``] : []),
    `- reasoning emitted: ${incomplete.reasoningChars} chars`,
    `- output budget (\`max_output_tokens\`): ${incomplete.maxOutputTokens}`,
    '',
    'Raise `max_output_tokens`, lower `effort`, or review a smaller diff to get a full-effort review.',
  ].join('\n');
}

function headlineFor(findings: Finding[], blockers: number, incomplete: IncompleteInfo | null, gate: boolean, tag: string): string {
  if (findings.length === 0) {
    return incomplete ? '## ⚠️ AI review — incomplete (model hit the output limit)' : '## 🤖 AI review — no findings';
  }
  const gateNote = gate && blockers ? ' · changes requested' : '';
  return `## 🤖 AI review — ${plural(blockers, 'blocker')}, ${plural(findings.length, 'finding')}${gateNote}${tag}`;
}

export function toReviewPayload(opts: {
  findings: Finding[];
  droppedCount: number;
  diff: UnifiedDiff;
  agent: string;
  failOn: FailOn;
  summary: string;
  model: string;
  costUsd: number;
  gate: boolean;
  contextChars: number;
  diffChars: number;
  /** set when the model hit the output limit and returned no findings: never render "no findings". */
  incomplete?: IncompleteInfo | null;
  /** repository and commit to deep-link findings; omitted outside a PR run. */
  link?: LinkContext | null;
}): ReviewPayload {
  const blockers = countBlockers(opts.findings, opts.failOn);
  const event: ReviewPayload['event'] = opts.gate && blockers > 0 ? 'REQUEST_CHANGES' : 'COMMENT';
  const incomplete = opts.incomplete?.truncated || opts.incomplete?.degraded ? opts.incomplete : null;
  const fallbackNote =
    incomplete?.requestedEffort && incomplete?.effortUsed && incomplete.requestedEffort !== incomplete.effortUsed
      ? `${incomplete.requestedEffort} → ${incomplete.effortUsed}`
      : null;

  const placed = opts.findings.map((f) => ({ f, line: anchorLine(f, opts.diff) }));
  const comments = placed.flatMap(({ f, line }) =>
    line === null ? [] : [{ path: f.file, line, body: commentBody(f, opts.agent) }],
  );
  const anchored = new Set(placed.filter((p) => p.line !== null).map((p) => p.f));

  const header = headlineFor(opts.findings, blockers, incomplete, opts.gate, statusTag(incomplete, fallbackNote));
  const headline = header.replace(/^#+\s*/, '');
  const incompleteNote = incomplete ? incompleteMarkdown(incomplete, fallbackNote, opts.findings.length > 0) : null;

  // The body is an index, not a second copy of the review: hierarchy of severities, one linked
  // line per finding, and one fence to hand the whole batch to an agent.
  const groups = TIERS.map((sev) => opts.findings.filter((f) => f.severity === sev)).filter((g) => g.length > 0);
  const index = groups.map((g) => actionableTier(g, opts.link, anchored));
  const promptBlock = opts.findings.length
    ? [
        '<details>',
        '<summary><b>Prompt to fix all issues</b></summary>',
        '',
        '```text',
        agentPrompt(opts.findings),
        '```',
        '',
        '</details>',
      ].join('\n')
    : null;
  const notes = opts.findings.length === 0 ? incompleteNote ?? '_Nothing worth flagging on this diff._' : null;

  const diagnostics = `_${opts.model} · ${opts.agent} · ${opts.findings.length} kept, ${opts.droppedCount} dropped as ungrounded · ${opts.contextChars} ctx + ${opts.diffChars} diff chars · $${opts.costUsd.toFixed(4)}${statusTag(incomplete, fallbackNote)}_`;

  const parts = [header, opts.summary.trim()];
  if (index.length) parts.push('## Actionable comments', index.join('\n\n'));
  if (incompleteNote) parts.push(incompleteNote);
  if (promptBlock) parts.push(promptBlock);
  if (notes) parts.push(notes);
  parts.push(diagnostics, TRUST_LINE);

  return {
    event,
    comments,
    headline,
    summary: opts.summary.trim(),
    diagnostics: `${diagnostics}\n${TRUST_LINE}`,
    notes,
    body: parts.filter((p) => p.trim()).join('\n\n'),
  };
}

export function renderTerminal(payload: ReviewPayload, findings: Finding[], dropped: { finding: Finding; reason: string }[], color: boolean): string {
  const paint = (c: string, s: string) => (color ? `\x1b[${c}m${s}\x1b[0m` : s);
  const lines: string[] = [];
  lines.push(payload.headline);
  lines.push('');
  // With no findings the body is prose (a summary, or the "incomplete" explanation), not an
  // index: print it verbatim so a truncated review never looks like a clean one.
  if (!findings.length) {
    if (payload.summary) {
      lines.push(payload.summary);
      lines.push('');
    }
    if (payload.notes) {
      lines.push(payload.notes);
      lines.push('');
    }
  }
  for (const f of findings) {
    const sev = f.severity === 'CRITICAL' ? paint('31;1', 'CRITICAL') : f.severity === 'WARNING' ? paint('33;1', 'WARNING') : paint('36', 'SUGGESTION');
    lines.push(`${ICON[f.severity]} ${sev} ${paint('1', f.title)}`);
    lines.push(`   ${paint('2', range(f))} · ${f.category}`);
    for (const l of f.rationale.split('\n')) lines.push(`   ${l}`);
    if (f.suggestion) lines.push(`   ${paint('32', 'Fix:')} ${f.suggestion}`);
    lines.push('');
  }
  if (dropped.length) {
    lines.push(paint('2', `${plural(dropped.length, 'finding')} dropped as ungrounded:`));
    for (const d of dropped.slice(0, 5)) lines.push(paint('2', `  - ${d.finding.file}:${d.finding.start_line} — ${d.reason}`));
    lines.push('');
  }
  lines.push(paint('2', payload.diagnostics));
  return lines.join('\n');
}
