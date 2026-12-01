import type { FileDiff, UnifiedDiff } from './diff.ts';
import type { Finding } from './schema.ts';

export interface Dropped {
  finding: Finding;
  reason: string;
}

interface DiffLineMeta {
  line: number;
  kind: '+' | ' ';
  text: string;
  hunkIndex: number;
}

interface FileLineIndex {
  byLine: Map<number, DiffLineMeta>;
  hunks: DiffLineMeta[][];
}

/** True when a diff line holds only whitespace/punctuation/trailing line-comment (e.g. `};`, `);`). */
export function isPunctuationOnly(text: string): boolean {
  const codeOnly = text.replace(/\/\/.*$/, '').trim();
  return !/[A-Za-z0-9_$]/.test(codeOnly);
}

function indexFileLines(f: FileDiff): FileLineIndex {
  const byLine = new Map<number, DiffLineMeta>();
  const hunks: DiffLineMeta[][] = [];
  f.hunks.forEach((h, hunkIndex) => {
    const entries: DiffLineMeta[] = [];
    for (const l of h.lines) {
      if (l.kind === '-' || l.newLine === undefined) continue;
      const entry: DiffLineMeta = { line: l.newLine, kind: l.kind, text: l.text, hunkIndex };
      entries.push(entry);
      byLine.set(l.newLine, entry);
    }
    hunks.push(entries);
  });
  return { byLine, hunks };
}

function pickSubstantive(entries: DiffLineMeta[]): DiffLineMeta | undefined {
  const substantive = entries.filter((e) => !isPunctuationOnly(e.text));
  if (!substantive.length) return undefined;
  return substantive.find((e) => e.kind === '+') ?? substantive[0];
}

/**
 * Pick the best diff line in `[lo, hi]`, avoiding lone closing punctuation (`};`, `);`, `}`)
 * when a substantive line exists in range or nearby in the same hunk.
 */
function pickBestAnchor(
  fileIdx: FileLineIndex,
  lo: number,
  hi: number,
): { line: number; allPunctuation: boolean } | null {
  const covered: DiffLineMeta[] = [];
  for (let n = lo; n <= hi; n++) {
    const entry = fileIdx.byLine.get(n);
    if (entry) covered.push(entry);
  }
  if (!covered.length) return null;

  const inRange = pickSubstantive(covered);
  if (inRange) return { line: inRange.line, allPunctuation: false };

  // All covered lines in [lo, hi] are punctuation-only. Closing tokens belong to the block
  // above them, so check the contiguous non-blank lines immediately preceding `first` first,
  // then the rest of the preceding hunk, and only fall forward if nothing precedes it.
  const first = covered[0];
  const hunkEntries = fileIdx.hunks[first.hunkIndex] ?? [];
  const pos = hunkEntries.findIndex((e) => e.line === first.line);
  if (pos !== -1) {
    const preceding = hunkEntries.slice(0, pos).reverse();
    const firstBlank = preceding.findIndex((e) => e.text.trim() === '');
    const immediateBlock = firstBlank === -1 ? preceding : preceding.slice(0, firstBlank);
    const hit =
      pickSubstantive(immediateBlock) ??
      (firstBlank === -1 ? undefined : pickSubstantive(preceding.slice(firstBlank + 1))) ??
      pickSubstantive(hunkEntries.slice(pos + 1));
    if (hit) return { line: hit.line, allPunctuation: true };
  }

  return { line: first.line, allPunctuation: true };
}

/**
 * A finding survives only if its file is in the diff and its range touches a real hunk.
 * Single-line or punctuation-only ranges snap to the nearest substantive line in the same
 * hunk so inline comments never land on lone closing `};` or `);` lines when avoidable.
 */
export function groundFindings(findings: Finding[], diff: UnifiedDiff): { kept: Finding[]; dropped: Dropped[] } {
  const fileIndex = new Map<string, FileLineIndex>();
  for (const f of diff.files) fileIndex.set(f.path, indexFileLines(f));

  const kept: Finding[] = [];
  const dropped: Dropped[] = [];
  for (const f of findings) {
    const idx = fileIndex.get(f.file);
    if (!idx) {
      dropped.push({ finding: f, reason: `file '${f.file}' is not in the diff` });
      continue;
    }
    const lo = Math.min(f.start_line, f.end_line);
    const hi = Math.max(f.start_line, f.end_line);
    const picked = pickBestAnchor(idx, lo, hi);
    if (!picked) {
      dropped.push({ finding: f, reason: `lines ${lo}-${hi} touch no hunk in '${f.file}'` });
      continue;
    }
    kept.push(
      picked.allPunctuation
        ? { ...f, start_line: picked.line, end_line: picked.line }
        : { ...f, start_line: lo, end_line: hi },
    );
  }
  return { kept, dropped };
}

/** GitHub can only anchor a comment on a line that exists in the diff. */
export function anchorLine(f: Finding, diff: UnifiedDiff): number | null {
  const file = diff.files.find((d) => d.path === f.file);
  if (!file) return null;
  const lo = Math.min(f.start_line, f.end_line);
  const hi = Math.max(f.start_line, f.end_line);
  return pickBestAnchor(indexFileLines(file), lo, hi)?.line ?? null;
}
