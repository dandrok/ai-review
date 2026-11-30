import { posix } from 'node:path';
import { readRepoFile, repoMap, grepSymbols, listFiles } from './git.ts';
import { wrapUntrusted } from './prompt.ts';
import { isTestFile, type FileDiff, type UnifiedDiff } from './diff.ts';

const MAX_FILE_CHARS = 14_000;
const MAX_CALLEE_CHARS = 8_000;
const MAX_DOC_CHARS = 8_000;
const MIN_USEFUL = 400;

export interface ContextResult {
  blocks: string[];
  log: string[];
  chars: number;
  hasSpecs: boolean;
}

interface Candidate {
  kind: 'rules' | 'spec' | 'map' | 'file' | 'callee' | 'callers';
  label: string;
  text: string;
  maxChars: number;
}

const RULES = ['CLAUDE.md', 'AGENTS.md', 'CONTRIBUTING.md'];

function linkedDocs(body: string, diffFiles: FileDiff[], existing: Set<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const p = raw.replace(/^\.\//, '');
    if (!p || p.includes('://') || p.startsWith('..') || p.startsWith('node_modules/')) return;
    if (!existing.has(p) || seen.has(p)) return;
    seen.add(p);
    out.push(p);
  };
  for (const m of body.matchAll(/https?:\/\/[^\s)>'"`]+\.md|[A-Za-z0-9_.\-/]+\.md/g)) {
    const token = m[0];
    if (/^https?:\/\//i.test(token)) {
      const blob = /^https?:\/\/[^/]+\/[^/]+\/[^/]+\/blob\/[^/]+\/(.+\.md)$/i.exec(token);
      if (blob) add(blob[1]);
    } else {
      add(token);
    }
    if (out.length >= 4) break;
  }
  for (const f of diffFiles) {
    if (out.length >= 6) break;
    if (!f.isDeleted && /^docs\/.*\.md$/i.test(f.path)) add(f.path);
  }
  return out;
}

/** Symbols the diff touches, used to find callers outside the diff. */
export function touchedSymbols(diff: UnifiedDiff): string[] {
  const names = new Set<string>();
  const patterns = [
    /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
    /(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/,
    /(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?[A-Za-z_$][\w$]*\s*=>/,
    /export\s+(?:const|let|type|interface|enum)\s+([A-Za-z_$][\w$]*)/,
    /(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/,
    /(?:^|\s)def\s+([A-Za-z_]\w*)/,
    /(?:^|\s)fn\s+([A-Za-z_]\w*)/,
    /(?:^|\s)func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
  ];
  for (const file of diff.files) {
    for (const hunk of file.hunks) {
      // The text after the second @@ is the enclosing function/class.
      const enclosing = /@@.*@@\s*(.+)$/.exec(hunk.header);
      if (enclosing) {
        const m = /([A-Za-z_$][\w$]{3,})/.exec(enclosing[1]);
        if (m) names.add(m[1]);
      }
      for (const line of hunk.lines) {
        if (line.kind === '-') continue;
        for (const re of patterns) {
          const m = re.exec(line.text);
          if (m) { names.add(m[1]); break; }
        }
      }
    }
  }
  const stop = new Set([
    'default', 'handler', 'render', 'constructor', 'return', 'returnv', 'then', 'catch',
    'export', 'import', 'from', 'async', 'const', 'function', 'class', 'interface', 'type',
  ]);
  return [...names].filter((n) => n.length >= 4 && !stop.has(n)).slice(0, 10);
}

const IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]{1,300}?\s+from\s+)?['"](\.[^'"]+)['"]|(?:require|import)\(\s*['"](\.[^'"]+)['"]\s*\)/g;

function resolveRepoImport(fromFile: string, spec: string, allSet: Set<string>): string | null {
  const raw = posix.normalize(posix.join(posix.dirname(fromFile), spec));
  if (raw.startsWith('..')) return null;
  const probes = [raw];
  if (/\.[cm]?jsx?$/.test(raw)) {
    probes.push(raw.replace(/\.([cm]?)js(x?)$/, '.$1ts$2'));
  }
  for (const ext of ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs']) probes.push(raw + ext);
  for (const idx of ['/index.ts', '/index.tsx', '/index.js']) probes.push(raw + idx);
  return probes.find((p) => allSet.has(p)) ?? null;
}

/** Resolve direct relative imported callees outside the diff, ranked by reference count. */
function resolveImportedCallees(
  root: string,
  files: FileDiff[],
  changed: Set<string>,
  allSet: Set<string>,
  fileContents: Map<string, string>,
): { path: string; text: string }[] {
  const counts = new Map<string, number>();
  for (const file of files) {
    if (file.isDeleted || !file.hunks.length || isTestFile(file.path)) continue;
    const text = fileContents.get(file.path) ?? readRepoFile(root, file.path);
    if (!text) continue;
    for (const m of text.matchAll(IMPORT_RE)) {
      const spec = m[1] ?? m[2];
      if (!spec) continue;
      const target = resolveRepoImport(file.path, spec, allSet);
      if (!target || changed.has(target) || isTestFile(target)) continue;
      counts.set(target, (counts.get(target) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .flatMap(([path]) => {
      const text = readRepoFile(root, path);
      return text ? [{ path, text }] : [];
    });
}

/**
 * Context under a character budget, ordered stable → volatile so the model's
 * prefix cache covers as much of the prompt as possible.
 */
export function buildContext(opts: {
  root: string;
  diff: UnifiedDiff;
  prBody: string;
  budget: number;
}): ContextResult {
  const { diff, budget } = opts;
  const changed = new Set(diff.files.map((f) => f.path));
  const all = listFiles(opts.root);
  const allSet = new Set(all);
  const candidates: Candidate[] = [];
  const log: string[] = [];
  const fileContents = new Map<string, string>();

  for (const name of RULES) {
    if (!allSet.has(name)) continue;
    const text = readRepoFile(opts.root, name);
    if (text) candidates.push({ kind: 'rules', label: name, text, maxChars: 6_000 });
  }
  for (const doc of linkedDocs(opts.prBody, diff.files, allSet)) {
    const text = readRepoFile(opts.root, doc);
    if (text) candidates.push({ kind: 'spec', label: doc, text, maxChars: MAX_DOC_CHARS });
  }
  const map = repoMap(opts.root, all);
  if (map) candidates.push({ kind: 'map', label: 'repo-map', text: map, maxChars: 4_000 });

  // Brand-new files are already present in full in the diff; prioritize source files over tests.
  const ordered = [...diff.files]
    .filter((f) => !f.isDeleted && !f.isNew && f.hunks.length > 0)
    .sort((a, b) => Number(isTestFile(a.path)) - Number(isTestFile(b.path)) || b.hunks.length - a.hunks.length);
  for (const file of ordered) {
    const text = readRepoFile(opts.root, file.path);
    if (!text) continue;
    fileContents.set(file.path, text);
    candidates.push({ kind: 'file', label: file.path, text, maxChars: MAX_FILE_CHARS });
  }

  const callees = resolveImportedCallees(opts.root, diff.files, changed, allSet, fileContents);
  for (const callee of callees) {
    candidates.push({ kind: 'callee', label: callee.path, text: callee.text, maxChars: MAX_CALLEE_CHARS });
  }
  const calleeReserve = callees.length
    ? Math.min(
        Math.floor(budget * 0.25),
        callees.reduce((sum, c) => sum + Math.max(MIN_USEFUL, Math.min(c.text.length, MAX_CALLEE_CHARS)), 0),
      )
    : 0;

  const symbols = touchedSymbols(diff);
  let callersReserve = 0;
  if (symbols.length) {
    const { text, hits } = grepSymbols(symbols, changed, 16, opts.root);
    if (hits) {
      const callerCandidate: Candidate = { kind: 'callers', label: `usages of ${symbols.join(', ')}`, text, maxChars: 6_000 };
      candidates.push(callerCandidate);
      callersReserve = Math.min(budget, Math.max(MIN_USEFUL, Math.min(text.length, callerCandidate.maxChars)));
    }
  }

  const HEADING: Record<Candidate['kind'], string> = {
    rules: 'Project rules',
    spec: 'Specification / linked doc',
    map: 'Repository map (paths → exported symbols)',
    file: 'Full current file (the diff above is only a slice of it)',
    callee: 'Imported callee outside the diff',
    callers: 'Usages outside the diff',
  };

  const blocks: string[] = [];
  let used = 0;
  let hasSpecs = false;
  const TRUNC_MARKER = '\n[… truncated]';
  for (const c of candidates) {
    const limit =
      c.kind === 'file'
        ? Math.max(0, budget - callersReserve - calleeReserve)
        : c.kind === 'callee'
          ? Math.max(0, budget - callersReserve)
          : budget;
    const room = Math.min(c.maxChars, limit - used);
    if (room < MIN_USEFUL) { log.push(`${c.kind} ${c.label}: skipped (budget exhausted)`); continue; }
    const clipped =
      c.text.length > room
        ? c.text.slice(0, Math.max(0, room - TRUNC_MARKER.length)) + TRUNC_MARKER
        : c.text;
    blocks.push(`### ${HEADING[c.kind]} — ${c.label}\n${wrapUntrusted(c.label, clipped)}`);
    if (c.kind === 'spec') hasSpecs = true;
    used += clipped.length;
    log.push(`${c.kind} ${c.label}: ${clipped.length} chars${clipped.length < c.text.length ? ' (truncated)' : ''}`);
    if (used >= budget) break;
  }
  return { blocks, log, chars: used, hasSpecs };
}
