import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export function sh(args: string[], allowFail = false, cwd?: string): string {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e: any) {
    if (allowFail) return '';
    const err = String(e?.stderr ?? e?.message ?? e);
    throw new Error(`git ${args.join(' ')} failed: ${err.trim()}`);
  }
}

export function repoRoot(): string {
  return sh(['rev-parse', '--show-toplevel']).trim();
}

/** Pick a base ref to diff against: explicit flag, then the usual suspects. */
export function defaultBase(): string | null {
  for (const ref of ['origin/main', 'origin/master', 'origin/develop', 'main', 'master', 'develop']) {
    if (sh(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], true).trim()) return ref;
  }
  return null;
}

export type DiffMode = 'staged' | 'worktree' | 'range' | 'commit';

/**
 * Flags every diff shares. The prefixes are forced because the parser needs `a/x b/x`: with
 * `diff.mnemonicprefix` git emits `c/x w/x`, the header match fails, and every finding is
 * dropped as "not in the diff" — silently, as "no findings". `core.quotePath` is disabled for
 * the same reason: it C-quotes non-ASCII paths (`"a/caf\303\251.txt"`), which breaks the same
 * extraction for any file with a non-ASCII name.
 */
const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--unified=3', '--src-prefix=a/', '--dst-prefix=b/'];
const NO_QUOTE = ['-c', 'core.quotePath=false'];

function hasHead(): boolean {
  return sh(['rev-parse', '--verify', '--quiet', 'HEAD'], true).trim() !== '';
}

function runDiff(args: string[], label: string): { raw: string; label: string } {
  // Errors must not become an empty diff: '' parses to zero files, which run.ts reports as
  // "nothing to review" with exit 0 — a fail-open gate. sh() throws unless told otherwise.
  const raw = sh([...NO_QUOTE, ...args]);
  // Same class of failure, one layer up: a header the parser cannot read loses that file's
  // findings, and the review then claims there was nothing to report. Every header counts —
  // checking only that one line matched would let a single quoted path (a filename containing
  // `"`) through whenever another file parsed cleanly.
  const unreadable = raw
    .split('\n')
    .filter((l) => l.startsWith('diff --git ') && !/^diff --git a\/.* b\//.test(l));
  if (unreadable.length) {
    throw new Error(`unreadable diff header in ${label} (${unreadable.length}): ${unreadable[0].slice(0, 200)}`);
  }
  return { raw, label };
}

export function diffFor(mode: DiffMode, base?: string | null): { raw: string; label: string } {
  if (mode === 'staged') {
    return runDiff(['diff', '--staged', ...DIFF_FLAGS], 'staged changes');
  }
  if (mode === 'worktree') {
    // `git diff HEAD` fails without a commit; nothing to review is not a tool error.
    if (!hasHead()) return { raw: '', label: 'empty repository (no commits yet)' };
    return runDiff(['diff', 'HEAD', ...DIFF_FLAGS], 'uncommitted changes vs HEAD');
  }
  if (mode === 'commit') {
    const ref = base || 'HEAD';
    return runDiff(['show', '--format=', ...DIFF_FLAGS, ref], `commit ${ref}`);
  }
  const from = base || defaultBase();
  if (!from) {
    // No base ref. With no commits at all there is nothing to diff, and `git diff <tree> HEAD`
    // would fail on the missing HEAD — say so instead of surfacing a git error.
    if (!hasHead()) return { raw: '', label: 'empty repository (no commits yet)' };
    // First commit on a branch with no remote: diff the whole tree against nothing.
    return runDiff(['diff', EMPTY_TREE, 'HEAD', ...DIFF_FLAGS], 'full tree (no base ref found)');
  }
  return runDiff(['diff', `${from}...HEAD`, ...DIFF_FLAGS], `range ${from}...HEAD`);
}

/** Current file contents on disk (what a pre-push hook would review). */
export function readRepoFile(root: string, path: string, maxBytes = 400_000): string | null {
  const abs = join(root, path);
  if (existsSync(abs)) {
    try {
      const buf = readFileSync(abs);
      return buf.length > maxBytes ? buf.subarray(0, maxBytes).toString('utf8') : buf.toString('utf8');
    } catch {
      return null;
    }
  }
  const fromGit = sh(['show', `HEAD:${path}`], true, root);
  return fromGit || null;
}

export function listFiles(cwd?: string): string[] {
  const out = sh(['ls-files'], true, cwd);
  return out.split('\n').filter(Boolean);
}

/** Merge overlapping 1-based line windows and format each hit with surrounding context lines. */
function formatGrepHits(
  hits: { path: string; lineNo: number; text: string }[],
  cwd: string | undefined,
  contextLines: number,
): string {
  const byFile = new Map<string, Set<number>>();
  for (const h of hits) {
    let set = byFile.get(h.path);
    if (!set) {
      set = new Set<number>();
      byFile.set(h.path, set);
    }
    set.add(h.lineNo);
  }

  const blocks: string[] = [];
  for (const [path, matchedLines] of byFile) {
    const content = cwd && contextLines > 0 ? readRepoFile(cwd, path, 200_000) : null;
    if (!content) {
      for (const h of hits) {
        if (h.path === path) blocks.push(`${path}:${h.lineNo}:${h.text.slice(0, 240)}`);
      }
      continue;
    }
    const lines = content.split('\n');
    const sorted = [...matchedLines].sort((a, b) => a - b);
    const ranges: [number, number][] = [];
    for (const ln of sorted) {
      const lo = Math.max(1, ln - contextLines);
      const hi = Math.min(lines.length, ln + contextLines);
      const prev = ranges[ranges.length - 1];
      if (prev && lo <= prev[1] + 1) prev[1] = Math.max(prev[1], hi);
      else ranges.push([lo, hi]);
    }
    for (const [lo, hi] of ranges) {
      const snippet: string[] = [`${path}:${lo}-${hi}:`];
      for (let n = lo; n <= hi; n++) {
        const mark = matchedLines.has(n) ? '>' : ' ';
        snippet.push(`${mark}${String(n).padStart(4)}| ${(lines[n - 1] ?? '').slice(0, 240)}`);
      }
      blocks.push(snippet.join('\n'));
    }
  }
  return blocks.join('\n\n');
}

/** Literal (fixed-string) search for symbol usages outside the changed files, with context lines. */
export function grepSymbols(
  names: string[],
  excludePaths: Set<string>,
  maxHits = 16,
  cwd?: string,
  contextLines = 2,
): { text: string; hits: number } {
  const needles = names.filter((n) => n.length >= 4).slice(0, 12);
  if (!needles.length) return { text: '', hits: 0 };
  const args = ['grep', '-n', '-F', '--no-color'];
  for (const n of needles) args.push('-e', n);
  args.push('--');
  // Files come back as path:line:content
  const out = sh(args, true, cwd);
  if (!out) return { text: '', hits: 0 };
  const kept: { path: string; lineNo: number; text: string }[] = [];
  for (const line of out.split('\n')) {
    if (!line) continue;
    const m = /^(.+?):(\d+):(.*)$/.exec(line);
    if (!m) continue;
    const [, path, rawLineNo, text] = m;
    if (excludePaths.has(path)) continue;
    if (/(^|\/)(node_modules|dist|build|vendor|\.next|coverage)\//.test(path)) continue;
    if (/(\.min\.|\.lock$|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)/.test(path)) continue;
    kept.push({ path, lineNo: Number(rawLineNo), text });
    if (kept.length >= maxHits) break;
  }
  if (!kept.length) return { text: '', hits: 0 };
  return { text: formatGrepHits(kept, cwd, contextLines), hits: kept.length };
}

const NAME_PATTERNS = [
  /export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/,
  /export\s+(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/,
  /^\s*def\s+([A-Za-z_]\w*)/,
  /^\s*class\s+([A-Za-z_]\w*)/,
  /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
];

/** Cheap repo map: paths + the names each file exports. No AST, no index. */
export function repoMap(root: string, files: string[], maxChars = 3500): string {
  const skip = /(^|\/)(node_modules|dist|build|vendor|\.git|\.next|coverage|fixtures?|__snapshots__)\//;
  const ext = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|php|java|kt|swift|vue|svelte)$/;
  const lines: string[] = [];
  let used = 0;
  for (const f of files) {
    if (skip.test(f) || !ext.test(f)) continue;
    const body = readRepoFile(root, f, 16_000);
    if (!body) continue;
    const names: string[] = [];
    for (const line of body.split('\n')) {
      if (line.length > 300) continue;
      for (const re of NAME_PATTERNS) {
        const m = re.exec(line);
        if (m) { names.push(m[1]); break; }
      }
      if (names.length >= 8) break;
    }
    if (!names.length) continue;
    const row = `${f}: ${names.join(', ')}`;
    if (used + row.length > maxChars) { lines.push('… (repo map truncated)'); break; }
    lines.push(row);
    used += row.length + 1;
  }
  return lines.join('\n');
}

function safeRepoRelPath(root: string, rawPath: string): string | null {
  const clean = rawPath.replace(/^\.?\/+/, '').replace(/\/+$/, '').trim();
  if (!clean || clean.startsWith('/') || clean.includes('\0') || clean === '.git' || clean.startsWith('.git/')) {
    return null;
  }
  const absRoot = resolve(root);
  const absTarget = resolve(absRoot, clean);
  if (absTarget !== absRoot && !absTarget.startsWith(absRoot + sep)) return null;
  return clean;
}

/** Read a bounded 1-based line range from a file inside the repo. */
export function readRepoLines(root: string, rawPath: string, startLine = 1, endLine?: number): string {
  const rel = safeRepoRelPath(root, rawPath);
  if (!rel) return `error: invalid path '${rawPath}'`;
  const text = readRepoFile(root, rel, 200_000);
  if (text === null) return `error: file '${rel}' not found`;
  const lines = text.split('\n');
  const start = Math.max(1, Math.min(lines.length, Math.trunc(Number(startLine) || 1)));
  const reqEnd = endLine !== undefined ? Math.trunc(Number(endLine) || start) : start + 149;
  const end = Math.max(start, Math.min(lines.length, reqEnd, start + 199));
  const out = [`${rel}:${start}-${end} (of ${lines.length} lines):`];
  for (let n = start; n <= end; n++) {
    out.push(`${String(n).padStart(5)}| ${(lines[n - 1] ?? '').slice(0, 300)}`);
  }
  return out.join('\n');
}

/** Fixed-string repo grep with surrounding context lines, bounded for tool loops. */
export function grepRepoPattern(root: string, pattern: string, pathPrefix?: string, maxHits = 16): string {
  const needle = String(pattern ?? '').trim();
  if (needle.length < 2) return 'error: pattern must be at least 2 characters';
  if (needle.length > 200) return 'error: pattern too long';
  let prefixArgs: string[] = [];
  if (pathPrefix) {
    const cleanPrefix = safeRepoRelPath(root, pathPrefix);
    if (!cleanPrefix) return `error: invalid path_prefix '${pathPrefix}'`;
    prefixArgs = [cleanPrefix];
  }
  const out = sh(['grep', '-n', '-F', '--no-color', '-e', needle.slice(0, 200), '--', ...prefixArgs], true, root);
  if (!out) return `no matches for '${needle}'`;
  const kept: { path: string; lineNo: number; text: string }[] = [];
  for (const line of out.split('\n')) {
    if (!line) continue;
    const m = /^(.+?):(\d+):(.*)$/.exec(line);
    if (!m) continue;
    const [, path, rawLineNo, text] = m;
    if (/(^|\/)(node_modules|dist|build|vendor|\.next|coverage|\.bench-work)\//.test(path)) continue;
    if (/(\.min\.|\.lock$|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)/.test(path)) continue;
    kept.push({ path, lineNo: Number(rawLineNo), text });
    if (kept.length >= maxHits) break;
  }
  if (!kept.length) return `no matches for '${needle}'`;
  const formatted = formatGrepHits(kept, root, 2);
  return formatted.length > 6_000 ? formatted.slice(0, 6_000) + '\n[… truncated]' : formatted;
}
