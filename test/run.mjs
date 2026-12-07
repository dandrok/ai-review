import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseDiff, numberedDiff, groundFindings, anchorLine, countBlockers, validateReview,
  dedupFindings, staticFindings, globToRegExp, estimateCost, loadDotEnv, ensureGitignore,
  toReviewPayload,
  renderTerminal,
  loadDotEnvFiles, globalKeyFiles,
  parseFlatYaml, loadConfig, ignored, callModel,
  detectGh, buildContext, buildMessages, touchedSymbols,
  shardDiff, readRepoLines, grepRepoPattern, verifyCandidates,
} from '../dist/lib.mjs';

const DIFF = `diff --git a/src/export.ts b/src/export.ts
index 1111111..2222222 100644
--- a/src/export.ts
+++ b/src/export.ts
@@ -10,6 +10,8 @@ export async function exportDoc(id) {
 const rows = await db.query('select * from docs where id = $1', [id]);
+  const name = 'access_token';
+  return rows.rows;
 }
diff --git a/src/legacy.ts b/src/legacy.ts
deleted file mode 100644
index 3333333..0000000
--- a/src/legacy.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-const a = 1;
-const b = 2;
`;

test('parseDiff: hunk line numbers, added and deleted files', () => {
  const d = parseDiff(DIFF);
  assert.equal(d.files.length, 2);
  assert.equal(d.files[0].path, 'src/export.ts');
  assert.equal(d.files[0].isDeleted, false);
  assert.deepEqual([...d.files[0].hunks[0].newLineNumbers], [10, 11, 12, 13]);
  assert.equal(d.files[1].isDeleted, true);
});

test('numberedDiff: prefixes new-side numbers only', () => {
  const text = numberedDiff(parseDiff(DIFF));
  assert.match(text, /\+   12\|/);
  assert.match(text, /### src\/legacy\.ts \(deleted file\)/);
});

test('grounding: drops off-diff, keeps real ranges', () => {
  const d = parseDiff(DIFF);
  const base = { end_line: 12, category: 'security', title: 'x', rationale: 'y', suggestion: '' };
  const { kept, dropped } = groundFindings(
    [
      { ...base, file: 'src/export.ts', start_line: 12, severity: 'CRITICAL' },
      { ...base, file: 'src/export.ts', start_line: 400, end_line: 400, severity: 'CRITICAL' },
      { ...base, file: 'src/nope.ts', start_line: 1, severity: 'CRITICAL' },
    ],
    d,
  );
  assert.equal(kept.length, 1);
  assert.equal(dropped.length, 2);
  assert.match(dropped[0].reason, /touch no hunk/);
  assert.match(dropped[1].reason, /not in the diff/);
});

test('gate: severities decide, not the model verdict', () => {
  const f = (severity) => ({ file: 'a', start_line: 1, end_line: 1, severity, category: 'security', title: '', rationale: '', suggestion: '' });
  const findings = [f('SUGGESTION'), f('WARNING'), f('CRITICAL')];
  assert.equal(countBlockers(findings, 'critical'), 1);
  assert.equal(countBlockers(findings, 'warning'), 2);
  assert.equal(countBlockers(findings, 'any'), 3);
  assert.equal(countBlockers(findings, 'never'), 0);
});

test('validateReview: rejects bad enums, accepts a clean review', () => {
  const bad = validateReview({ summary: 's', verdict: 'lgtm', findings: [{ file: 'a.ts', start_line: 1, severity: 'HIGH', category: 'bugs', title: 't', rationale: 'r' }] });
  assert.equal(bad.review, null);
  assert.equal(bad.errors.length, 3);
  const good = validateReview({ summary: 's', verdict: 'comment', findings: [{ file: './a.ts', start_line: 3, end_line: 2, severity: 'warning', category: 'security', title: 't', rationale: 'r' }] });
  assert.ok(good.review);
  assert.equal(good.review.findings[0].file, 'a.ts');
  assert.equal(good.review.findings[0].end_line, 3);
});

test('dedup: same spot collapses to the highest severity', () => {
  const f = (severity, title, line) => ({ file: 'a.ts', start_line: line, end_line: line, severity, category: 'security', title, rationale: 'r', suggestion: '' });
  const out = dedupFindings([f('SUGGESTION', 'Missing tenant scope in export query', 12), f('CRITICAL', 'Missing tenant scope in export query!', 12), f('WARNING', 'Other issue here that is long enough', 40)]);
  assert.equal(out.length, 2);
  assert.equal(out[0].severity, 'CRITICAL');
});

const SYNTHETIC_KEY = 'AKIA' + 'Z7XK2QM4N8P1RTUV'; // 20 chars, not a real credential

test('static: catches a committed AWS key, ignores placeholders', () => {
  const diff = parseDiff(`diff --git a/c.ts b/c.ts
--- a/c.ts
+++ b/c.ts
@@ -1,1 +1,3 @@
 const a = 1;
+const key = '${SYNTHETIC_KEY}';
+const fake = 'api_key: "your_key_placeholder"';
`);
  const found = staticFindings(diff);
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, 'CRITICAL');
  assert.equal(found[0].start_line, 2);
});

test('static: flags a committed .env', () => {
  const diff = parseDiff(`diff --git a/.env b/.env
new file mode 100644
--- /dev/null
+++ b/.env
@@ -0,0 +1,1 @@
+FOO=bar
`);
  assert.equal(staticFindings(diff)[0].title.includes('.env'), true);
});

test('config: glob semantics', () => {
  assert.ok(globToRegExp('**/*.md').test('docs/a.md'));
  assert.ok(globToRegExp('**/*.md').test('a.md'));
  assert.ok(!globToRegExp('**/*.md').test('a.mdx'));
  assert.ok(globToRegExp('src/*.ts').test('src/a.ts'));
  assert.ok(!globToRegExp('src/*.ts').test('src/x/a.ts'));
});

test('cost: cache hits dominate', () => {
  const hit = estimateCost('deepseek-flash', { prompt_tokens: 20000, completion_tokens: 1000, cache_hit_tokens: 18000, cache_miss_tokens: 2000 }, new Date('2026-11-21T22:00:00Z'));
  assert.ok(hit > 0 && hit < 0.005, `expected < $0.005, got ${hit}`);
});
test('env: .env loads, quotes and comments handled, real environment wins', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-review-env-'));
  writeFileSync(
    join(dir, '.env'),
    '# comment line\nexport FOO_A=from-file\nFOO_B="quoted value"\nFOO_C=bare # trailing comment\nDEEPSEEK_API_KEY=from-file\n',
  );
  process.env.DEEPSEEK_API_KEY = 'from-shell';
  const res = loadDotEnv([dir]);
  assert.equal(process.env.FOO_A, 'from-file');
  assert.equal(process.env.FOO_B, 'quoted value');
  assert.equal(process.env.FOO_C, 'bare');
  assert.equal(process.env.DEEPSEEK_API_KEY, 'from-shell', 'a shell variable must never be overridden by .env');
  assert.deepEqual([...res.vars].sort(), ['FOO_A', 'FOO_B', 'FOO_C']);
  assert.equal(res.files.length, 1);
  delete process.env.FOO_A; delete process.env.FOO_B; delete process.env.FOO_C;
});

test('gitignore: creates the secrets block once, then leaves it alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-review-gi-'));
  const first = ensureGitignore(dir);
  const text = readFileSync(join(dir, '.gitignore'), 'utf8');
  for (const pattern of ['.env', '.env.*', '!.env.example', '*.pem', 'id_rsa*', '.ai-review/last.json']) {
    assert.ok(text.split('\n').includes(pattern), `missing ${pattern}`);
  }
  assert.match(first[0], /created/);
  const second = ensureGitignore(dir);
  assert.match(second[0], /already covers/);
  assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8'), text);
});

test('gitignore: narrows a superseded .ai-review/ line so pack overrides survive', () => {
  // 0.2.1 wrote `.ai-review/`, which also hid `.ai-review/packs/*.md` — the documented pack
  // override could never be committed. Re-running init has to repair that, because the fix is
  // only worth anything to repos that were already initialised.
  const dir = mkdtempSync(join(tmpdir(), 'ai-review-gi-legacy-'));
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n.ai-review/\n');
  const notes = ensureGitignore(dir);
  const lines = readFileSync(join(dir, '.gitignore'), 'utf8').split('\n');
  assert.ok(!lines.includes('.ai-review/'), 'the whole-directory ignore must be dropped');
  assert.ok(lines.includes('.ai-review/last.json'), 'the artifact must still be ignored');
  assert.ok(lines.includes('node_modules/'), 'unrelated lines are kept');
  assert.match(notes.join(' '), /narrowed/);

  const text = readFileSync(join(dir, '.gitignore'), 'utf8');
  assert.match(ensureGitignore(dir)[0], /already covers/);
  assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8'), text, 'second run is a no-op');
});
test('env: one global key file serves every repo', () => {
  const home = mkdtempSync(join(tmpdir(), 'ai-review-home-'));
  // CI runners export XDG_CONFIG_HOME; an explicit home must still win.
  process.env.XDG_CONFIG_HOME = '/tmp/not-this-home';
  mkdirSync(join(home, '.config', 'ai-review'), { recursive: true });
  writeFileSync(join(home, '.config', 'ai-review', 'env'), 'AI_REVIEW_GLOBAL_KEY=from-global\n');
  const paths = globalKeyFiles(home);
  assert.equal(paths.length, 2);
  assert.equal(paths[0], join(home, '.config', 'ai-review', 'env'));
  const res = loadDotEnvFiles(paths);
  assert.equal(process.env.AI_REVIEW_GLOBAL_KEY, 'from-global');
  assert.equal(res.files.length, 1);
  // an explicit XDG root is still honoured when passed
  assert.equal(globalKeyFiles(home, '/tmp/xdg-root')[0], '/tmp/xdg-root/ai-review/env');
  delete process.env.XDG_CONFIG_HOME;
});
test('output: inline comments are flat, the summary is a one-line index with one copy block', () => {
  const diff = parseDiff(`diff --git a/src/db.ts b/src/db.ts
--- a/src/db.ts
+++ b/src/db.ts
@@ -1,1 +1,2 @@
 const q = 1;
+  const rows = await query('select * from docs where id = $1', [id]);
+  return rows.rows;
`);
  const mk = (line, sev) => ({
    file: 'src/db.ts', start_line: line, end_line: line, severity: sev, category: 'security',
    title: `Missing <tenant> scope ${line}`, rationale: 'No tenant_id predicate, unlike loadDoc.',
    suggestion: 'Add `and tenant_id = $2`.', id: `security-${line}-db.ts:${line}`,
  });
  const payload = toReviewPayload({
    findings: [mk(2, 'CRITICAL'), mk(3, 'WARNING')], droppedCount: 1, diff, agent: 'security+correctness',
    failOn: 'critical', summary: 's', model: 'm', costUsd: 0.001, gate: true, contextChars: 0, diffChars: 0,
    link: { repo: 'acme/app', sha: 'abc123' },
  });

  // inline comments: nothing to expand, nothing to click
  for (const c of payload.comments) {
    assert.ok(!c.body.includes('<details>'), 'inline comment must not nest an expand');
    assert.ok(!c.body.includes('```'), 'no copy fence per finding: copying is a whole-review action');
    assert.match(c.body, /<!-- ai-review:v1 /);
    assert.match(c.body, /\n\n[^*_\n]/, 'the reason is its own paragraph, never glued to the meta line');
    assert.ok(!c.body.includes('<tenant>'), 'an angle-bracket title cannot be eaten by GitHub HTML sanitising');
  }

  // the body is an index: one collapsible per severity tier plus one for the batch prompt
  assert.match(payload.body, /## Actionable comments/);
  assert.match(payload.body, /<summary><b>🔴 Critical<\/b> · 1<\/summary>/);
  assert.match(payload.body, /<summary><b>🟡 Warning<\/b> · 1<\/summary>/);
  assert.match(payload.body, /<summary><b>Prompt to fix all issues<\/b><\/summary>/);
  assert.equal((payload.body.match(/<details>/g) || []).length, 3);
  assert.equal((payload.body.match(/<\/details>/g) || []).length, 3);

  // no duplicated review: no severity table, and reasoning lives only in the inline thread
  assert.ok(!/\| Sev \| Finding \|/.test(payload.body), 'the old severity table is gone');
  const visible = payload.body.slice(0, payload.body.indexOf('<summary><b>Prompt to fix all issues'));
  assert.ok(!visible.includes('No tenant_id predicate'), 'the index carries no reasoning the thread already has');

  // one skip-free index line per finding, linked to the reviewed blob line
  for (const line of [2, 3]) {
    assert.match(payload.body, new RegExp(`Missing &lt;tenant&gt; scope ${line}\\]\\(https://github\\.com/acme/app/blob/abc123/src/db\\.ts#L${line}\\)`));
  }

  // one fence for the whole review, and it is the agent brief we already like
  assert.equal((payload.body.match(/```text/g) || []).length, 1, 'one copy block for the whole review');
  const prompt = payload.body.slice(payload.body.indexOf('```text'));
  assert.match(prompt, /id: security-2-db\.ts:2/);
  assert.match(prompt, /id: security-3-db\.ts:3/);
  assert.match(prompt, /SKIPPED/);
  assert.match(prompt, /Findings \(2\)/);

  // terminal rendering gets plain text, never markup from the body
  assert.ok(!/[#<]/.test(payload.headline), `headline must be plain: ${payload.headline}`);
  assert.ok(!payload.diagnostics.includes('<'), 'diagnostics must be plain text');
});

test('output: without a link context the index stays readable and adds no dead URL', () => {
  const diff = parseDiff(`diff --git a/src/db.ts b/src/db.ts
--- a/src/db.ts
+++ b/src/db.ts
@@ -1,1 +1,2 @@
 const q = 1;
+  const rows = await query('select * from docs');
`);
  const payload = toReviewPayload({
    findings: [{ file: 'src/db.ts', start_line: 2, end_line: 2, severity: 'SUGGESTION', category: 'correctness', title: 'Unbounded query', rationale: 'Scans every document.', suggestion: '' }],
    droppedCount: 0, diff, agent: 'correctness', failOn: 'critical', summary: 's',
    model: 'm', costUsd: 0, gate: true, contextChars: 0, diffChars: 0,
  });
  assert.ok(!/https:\/\/github\.com/.test(payload.body), 'no link without repo and sha');
  assert.match(payload.body, /1\. \*\*Unbounded query\*\* — `src\/db\.ts:2`/);

  // A finding GitHub will not anchor gets no thread, so its reason must survive in the index.
  const unanchored = toReviewPayload({
    findings: [{ file: 'src/db.ts', start_line: 99, end_line: 99, severity: 'SUGGESTION', category: 'correctness', title: 'Unbounded query', rationale: 'Scans every document.', suggestion: '' }],
    droppedCount: 0, diff, agent: 'correctness', failOn: 'critical', summary: 's',
    model: 'm', costUsd: 0, gate: true, contextChars: 0, diffChars: 0,
  });
  assert.equal(unanchored.comments.length, 0);
  assert.match(unanchored.body, /— Scans every document\./);
});

test('output: the terminal prints plain text, never the body markup', () => {
  const diff = parseDiff(`diff --git a/src/db.ts b/src/db.ts
--- a/src/db.ts
+++ b/src/db.ts
@@ -1,1 +1,2 @@
 const q = 1;
+  const rows = await query('select * from docs where id = $1', [id]);
`);
  const findings = [
    { file: 'src/db.ts', start_line: 2, end_line: 2, severity: 'CRITICAL', category: 'security', title: 'Missing tenant scope', rationale: 'Any user can read another tenant document.', suggestion: 'Add and tenant_id = $2.' },
  ];
  const opts = {
    findings, droppedCount: 2, diff, agent: 'security', failOn: 'critical', summary: 's',
    model: 'deepseek-flash', costUsd: 0.001, gate: true, contextChars: 10, diffChars: 20,
    link: { repo: 'acme/app', sha: 'abc123' },
  };
  const payload = toReviewPayload(opts);
  const out = renderTerminal(payload, findings, [], false);
  assert.match(out, /AI review — 1 blocker, 1 finding · changes requested/);
  assert.ok(!out.includes('<details>') && !out.includes('<summary>'), 'no HTML in the terminal');
  assert.ok(!out.includes('## Actionable comments') && !out.includes('<!-- ai-review:'), 'no body markup leaked');
  assert.match(out, /Missing tenant scope/, 'the terminal still prints the finding in full');
  assert.match(out, /deepseek-flash · security · 1 kept, 2 dropped as ungrounded/);
  assert.match(out, /A human merges\./);

  // A review that did not finish must explain itself in the terminal too.
  const truncated = toReviewPayload({
    ...opts, findings: [], incomplete: { truncated: true, firstFinishReason: 'length', reasoningChars: 100, maxOutputTokens: 200 },
  });
  const t = renderTerminal(truncated, [], [], false);
  assert.match(t, /did not finish/);
  assert.ok(!/no findings/.test(t), 'a truncated review must never read as clean');

  // A clean review is only its summary: dropping it left the terminal with a bare header.
  const clean = toReviewPayload({ ...opts, findings: [] });
  const c = renderTerminal(clean, [], [], false);
  assert.match(c, /s\n/, 'the model summary still prints when there is nothing else to say');
  assert.match(c, /Nothing worth flagging/);
});

test('output: a .env-provided token reaches the poster, and the posted body deep-links', () => {
  // Two regressions this pins, both found by the tool reviewing itself:
  //  1. detectGh() ran before loadEnv(), so a token kept in .env was invisible and --post
  //     silently posted nothing;
  //  2. the model path built its payload without the link context, so every posted finding
  //     rendered as a bare title with no jump to the code.
  // The CLI loads .env relative to its own cwd, so running from a nested directory is what makes
  // the ordering observable: only runReview's loadEnv() can supply the repo root .env there.
  const home = mkdtempSync(join(tmpdir(), 'ai-review-home-'));
  const repo = mkdtempSync(join(tmpdir(), 'ai-review-link-'));
  const nested = join(repo, 'src');
  mkdirSync(nested);
  const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.email', 't@example.test']);
  git(['config', 'user.name', 'test']);
  writeFileSync(join(repo, 'app.js'), 'export const a = 1;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'init']);
  writeFileSync(join(repo, 'app.js'), 'export const a = 1;\nexport const b = 2;\n');
  // Only .env carries the token, repo and PR number: nothing in the real environment may leak in.
  // (detectGh needs all three plus a SHA, which is why it cannot run before loadEnv.)
  writeFileSync(join(repo, '.env'), 'GITHUB_TOKEN=ghp_dummy\nGITHUB_REPOSITORY=acme/app\nPR_NUMBER=7\n');
  writeFileSync(
    join(repo, 'mock.json'),
    JSON.stringify({
      summary: 'Adds b.',
      verdict: 'comment',
      findings: [{ file: 'app.js', start_line: 2, end_line: 2, severity: 'WARNING', category: 'correctness', title: 'b is untyped', rationale: 'No annotation.', suggestion: '' }],
    }),
  );

  const cli = fileURLToPath(new URL('../dist/ai-review.mjs', import.meta.url));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), GITHUB_SHA: 'deadbeef' };
  // Strip every GitHub Actions variable: on a runner GITHUB_EVENT_PATH points at a real event
  // whose pull_request.head.sha (correctly) wins over GITHUB_SHA, which is exactly the isolation
  // this test needs to assert the values it wrote into .env.
  for (const key of [
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'GITHUB_REPOSITORY',
    'GITHUB_EVENT_PATH',
    'GITHUB_REF',
    'GITHUB_EVENT_NAME',
    'PR_NUMBER',
  ]) {
    delete env[key];
  }
  const r = spawnSync(
    process.execPath,
    [cli, 'review', '--worktree', '--mock', join(repo, 'mock.json'), '--format', 'markdown', '--no-post', '--quiet'],
    { cwd: nested, encoding: 'utf8', env },
  );
  assert.equal(r.status, 0, `expected a clean run; got ${r.status}: ${r.stderr}`);
  assert.match(
    r.stdout,
    /\[b is untyped\]\(https:\/\/github\.com\/acme\/app\/blob\/deadbeef\/app\.js#L2\)/,
    `the posted body must deep-link each finding:\n${r.stdout}${r.stderr}`,
  );
});

test('git: mnemonic prefixes and quoted paths cannot silently drop findings', () => {
  // Both settings make git print a header the parser cannot read: `c/x w/x` from
  // diff.mnemonicPrefix, and `"a/caf\303\251.txt"` from core.quotePath (true by default).
  // Either one used to make every finding vanish as "not in the diff" — reported as a clean
  // review with exit 0, which is the one failure mode this tool must never have.
  const repo = mkdtempSync(join(tmpdir(), 'ai-review-git-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.email', 't@example.test']);
  git(['config', 'user.name', 'test']);
  git(['config', 'diff.mnemonicPrefix', 'true']);
  git(['config', 'core.quotePath', 'true']);
  writeFileSync(join(repo, 'café.txt'), `const key = 'AKIA${'Z7XK2QM4N8P1RTUV'}';\n`);
  git(['add', '.']);

  const cli = fileURLToPath(new URL('../dist/ai-review.mjs', import.meta.url));
  const r = spawnSync(
    process.execPath,
    [cli, 'review', '--staged', '--static-only', '--format', 'json', '--fail-on', 'never'],
    { cwd: repo, encoding: 'utf8' },
  );
  const findings = JSON.parse(r.stdout).findings;
  assert.equal(findings.length, 1, `expected the key to be reported; got ${r.stdout}${r.stderr}`);
  assert.equal(findings[0].file, 'café.txt');
});

test('git: a failed diff is a tool error, not an empty review', () => {
  // sh() used to return '' on any git error. '' parses to zero files, which run.ts reports as
  // "nothing to review" with exit 0 — so a typo'd --base was a green run.
  const repo = mkdtempSync(join(tmpdir(), 'ai-review-badbase-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.email', 't@example.test']);
  git(['config', 'user.name', 'test']);
  writeFileSync(join(repo, 'a.txt'), 'x\n');
  git(['add', '.']);
  git(['commit', '-qm', 'init']);

  const cli = fileURLToPath(new URL('../dist/ai-review.mjs', import.meta.url));
  const r = spawnSync(
    process.execPath,
    [cli, 'review', '--base', 'no-such-ref', '--format', 'json'],
    { cwd: repo, encoding: 'utf8' },
  );
  assert.equal(r.status, 2, `bad --base must exit 2; got ${r.status}: ${r.stderr}`);
  assert.equal(r.stdout.trim(), '', 'must not print a review for a diff it could not read');
});

test('git: one unreadable header fails the run instead of losing one file', { skip: process.platform === 'win32' }, () => {
  // git still quotes a filename containing a double quote, even with core.quotePath=false, so
  // that header cannot be parsed. Checking only that *some* header matched let a clean file in
  // the same diff mask it, and the quoted file's findings were lost. (Windows forbids `"` in
  // filenames, hence the skip.)
  const repo = mkdtempSync(join(tmpdir(), 'ai-review-badheader-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.email', 't@example.test']);
  git(['config', 'user.name', 'test']);
  writeFileSync(join(repo, 'normal.txt'), 'y\n');
  writeFileSync(join(repo, 'we"ird.txt'), 'z\n');
  git(['add', '.']);

  const cli = fileURLToPath(new URL('../dist/ai-review.mjs', import.meta.url));
  const r = spawnSync(
    process.execPath,
    [cli, 'review', '--staged', '--static-only', '--format', 'json'],
    { cwd: repo, encoding: 'utf8' },
  );
  assert.equal(r.status, 2, `unreadable header must exit 2; got ${r.status}`);
  assert.match(r.stderr, /unreadable diff header/);
});

// --- Defect 1: block-style YAML lists were silently discarded -------------------------------

test('config: block-style lists behave like inline lists', () => {
  const src = [
    'model: deepseek-flash',
    'effort: low',
    'max_findings: 3',
    'ignore:',
    '  - "**/*.md"',
    '  - "**/ignoreme.ts"',
    '  # a comment between items is fine',
    'packs:',
    '  - security',
    '  - correctness',
  ].join('\n');
  const parsed = parseFlatYaml(src);
  assert.deepEqual(parsed.ignore, ['**/*.md', '**/ignoreme.ts']);
  assert.deepEqual(parsed.packs, ['security', 'correctness']);
  assert.equal(parsed.model, 'deepseek-flash');
  assert.equal(parsed.effort, 'low');
});

test('config: an empty scalar followed by a sibling stays empty, not a list', () => {
  const parsed = parseFlatYaml('language:\nmodel: deepseek-flash\n');
  assert.equal(parsed.language, '');
  assert.equal(parsed.model, 'deepseek-flash');
});

test('config: block-style ignore actually filters the diff', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-review-cfg-'));
  writeFileSync(join(dir, '.ai-review.yml'), 'ignore:\n  - "**/ignoreme.ts"\n');
  const { config } = loadConfig(dir);
  assert.deepEqual(config.ignore, ['**/ignoreme.ts']);
  assert.equal(ignored('ignoreme.ts', config.ignore), true);
  assert.equal(ignored('keep.ts', config.ignore), false);
});

test('config: an unsupported shape fails loudly, naming the file and key', () => {
  // A nested mapping used to collapse to '' and the user's patterns vanished without a word.
  assert.throws(
    () => parseFlatYaml('ignore:\n  paths:\n    - a\n', '.ai-review.yml'),
    /\.ai-review\.yml:2:.*key "ignore".*nested mapping/,
  );
  // A list item with no key above it is always a mistake.
  assert.throws(
    () => parseFlatYaml('- "a"\n', '.ai-review.yml'),
    /\.ai-review\.yml:1:.*list item.*no parent key/,
  );
});

// --- Defect 2: a truncated call was reported as a clean review ------------------------------

test('output: a truncated review renders incomplete, never "no findings"', () => {
  const diff = parseDiff(DIFF);
  const base = {
    findings: [], droppedCount: 0, diff, agent: 'security', failOn: 'critical',
    summary: 's', model: 'm', costUsd: 0, gate: true, contextChars: 0, diffChars: 0,
  };
  const clean = toReviewPayload(base);
  assert.match(clean.body, /no findings/);

  const trunc = toReviewPayload({
    ...base,
    incomplete: { truncated: true, firstFinishReason: 'length', reasoningChars: 59604, maxOutputTokens: 16000 },
  });
  assert.match(trunc.body, /incomplete \(model hit the output limit\)/);
  assert.ok(!/no findings/.test(trunc.body), 'a truncated review must never read as clean');
  assert.match(trunc.body, /finish_reason.*length/);
  assert.match(trunc.body, /59604/);
  assert.match(trunc.body, /16000/);
});

test('llm: truncation steps down high -> low (never none) and carries metadata', async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  let n = 0;
  globalThis.fetch = async (_url, init) => {
    n++;
    seen.push(JSON.parse(init.body));
    const payload =
      n === 1
        ? { choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'x'.repeat(42) } }], usage: { prompt_tokens: 1, completion_tokens: 16000 } }
        : { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: 's', verdict: 'approve', findings: [] }) } }], usage: { prompt_tokens: 1, completion_tokens: 2 } };
    return { ok: true, json: async () => payload };
  };
  try {
    const r = await callModel([{ role: 'user', content: 'x' }], {
      apiKey: 'k', model: 'deepseek-flash', baseUrl: 'http://127.0.0.1:9', effort: 'high', maxTokens: 16000,
    });
    assert.equal(r.truncated, true);
    assert.equal(r.degraded, true);
    assert.equal(r.requestedEffort, 'high');
    assert.equal(r.effortUsed, 'low');
    assert.equal(r.firstFinishReason, 'length');
    assert.equal(r.reasoningChars, 42);
    assert.equal(r.maxOutputTokens, 16000);
    assert.equal(r.attempts, 2);
    assert.equal(seen[0].thinking?.type, 'enabled');
    assert.equal(seen[0].reasoning_effort, 'high');
    assert.equal(seen[1].thinking?.type, 'enabled');
    assert.equal(seen[1].reasoning_effort, 'low');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('llm: truncated-then-empty review is incomplete and exits 2, never 0', async () => {
  const { createServer } = await import('node:http');
  const efforts = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      efforts.push({ thinking: parsed.thinking?.type, effort: parsed.reasoning_effort });
      const payload =
        parsed.reasoning_effort === 'high'
          ? { choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'r'.repeat(500) } }], usage: { prompt_tokens: 10, completion_tokens: 16000 } }
          : { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: 's', verdict: 'approve', findings: [] }) } }], usage: { prompt_tokens: 10, completion_tokens: 20 } };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const repo = mkdtempSync(join(tmpdir(), 'ai-review-trunc-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.email', 't@example.test']);
  git(['config', 'user.name', 'test']);
  writeFileSync(join(repo, 'db.ts'), 'const q = 1;\n');
  git(['add', '.']);
  writeFileSync(join(repo, '.ai-review.yml'), 'model: deepseek-flash\n');

  const cli = fileURLToPath(new URL('../dist/ai-review.mjs', import.meta.url));
  // spawn, not spawnSync: the fake server lives on this thread and must be able to answer.
  const child = spawn(process.execPath, [cli, 'review', '--staged', '--format', 'markdown'], {
    cwd: repo,
    env: {
      ...process.env,
      DEEPSEEK_API_KEY: 'dummy',
      AI_REVIEW_BASE_URL: `http://127.0.0.1:${port}`,
      AI_REVIEW_POST: 'false',
    },
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  const status = await new Promise((resolve) => child.on('close', resolve));
  server.close();

  assert.deepEqual(efforts, [
    { thinking: 'enabled', effort: 'high' },
    { thinking: 'enabled', effort: 'low' },
  ]);
  assert.equal(status, 2, `an incomplete review must exit 2; got ${status}: ${err}`);
  assert.match(out, /incomplete/i);
  assert.ok(!/no findings/.test(out), `must not read as clean:\n${out}`);
  assert.match(out, /finish_reason/);
});

test('output: degraded fallback with findings surfaces effort downgrade', () => {
  const diff = parseDiff(DIFF);
  const payload = toReviewPayload({
    findings: [
      { file: 'src/export.ts', start_line: 12, end_line: 12, severity: 'WARNING', category: 'correctness', title: 'Issue', rationale: 'Why', suggestion: '' },
    ],
    droppedCount: 0,
    diff,
    agent: 'correctness',
    failOn: 'critical',
    summary: 's',
    model: 'deepseek-flash',
    costUsd: 0,
    gate: true,
    contextChars: 0,
    diffChars: 0,
    incomplete: {
      truncated: true,
      degraded: true,
      requestedEffort: 'high',
      effortUsed: 'low',
      firstFinishReason: 'length',
      reasoningChars: 31000,
      maxOutputTokens: 32000,
    },
  });
  assert.match(payload.body, /degraded \(high → low\)/);
  assert.match(payload.body, /effort fallback: `high → low`/);
});

test('github: detectGh prefers pull_request.head.sha over synthetic GITHUB_SHA', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-review-gh-'));
  const eventPath = join(dir, 'event.json');
  writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 42, head: { sha: 'head123' } } }));

  const prev = {
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    GITHUB_REF: process.env.GITHUB_REF,
    GITHUB_SHA: process.env.GITHUB_SHA,
    GITHUB_EVENT_PATH: process.env.GITHUB_EVENT_PATH,
    PR_NUMBER: process.env.PR_NUMBER,
  };
  try {
    process.env.GITHUB_TOKEN = 'tok';
    process.env.GITHUB_REPOSITORY = 'dandrok/ai-review';
    process.env.GITHUB_REF = 'refs/pull/42/merge';
    process.env.GITHUB_SHA = 'merge999';
    process.env.GITHUB_EVENT_PATH = eventPath;
    delete process.env.PR_NUMBER;

    const gh = detectGh();
    assert.deepEqual(gh, { token: 'tok', repo: 'dandrok/ai-review', pr: 42, sha: 'head123' });

    writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 42 } }));
    assert.equal(detectGh()?.sha, 'merge999');
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('context: skips new files, prioritizes src over tests, and reserves callers budget', () => {
  const repo = mkdtempSync(join(tmpdir(), 'ai-review-ctx-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.email', 't@example.test']);
  git(['config', 'user.name', 'test']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'tests'), { recursive: true });
  writeFileSync(join(repo, 'src', 'app.ts'), `export function helperCall() {\n  return 1;\n}\n${'const pad = 0;\n'.repeat(120)}`);
  writeFileSync(join(repo, 'src', 'caller.ts'), 'import { helperCall } from "./app";\nexport const x = helperCall();\n');
  writeFileSync(join(repo, 'tests', 'app.test.ts'), `${'test("x", () => {});\n'.repeat(80)}`);
  git(['add', '.']);
  git(['commit', '-qm', 'init']);

  writeFileSync(join(repo, 'src', 'fresh.ts'), 'export function freshHelper() { return 2; }\n');
  writeFileSync(join(repo, 'src', 'app.ts'), `export function helperCall() {\n  return 2;\n}\n${'const pad = 0;\n'.repeat(120)}`);
  writeFileSync(join(repo, 'tests', 'app.test.ts'), `// edited\n${'test("x", () => {});\n'.repeat(80)}`);
  git(['add', 'src/fresh.ts']);

  const raw = execFileSync('git', ['diff', 'HEAD', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'], {
    cwd: repo,
    encoding: 'utf8',
  });
  const diff = parseDiff(raw);
  assert.ok(touchedSymbols(diff).includes('freshHelper'));

  const ctx = buildContext({ root: repo, diff, prBody: '', budget: 2_600 });
  const joined = ctx.blocks.join('\n');
  assert.ok(!ctx.log.some((l) => l.startsWith('file src/fresh.ts:')), 'new files already live in the diff');
  assert.ok(ctx.log.some((l) => l.startsWith('file src/app.ts:') && !l.includes('skipped')), 'modified source file must be kept');
  assert.ok(joined.includes('Full current file (the diff above is only a slice of it) — src/app.ts'));
  assert.ok(joined.includes('Usages outside the diff'), 'callers must not be starved by file blocks');
  assert.ok(ctx.log.some((l) => l.startsWith('file tests/app.test.ts: skipped')), 'test file yields to src + callers');
});

test('prompt: includes control-flow and bounds verification discipline', () => {
  const msgs = buildMessages({
    agent: { id: 'security', prompt: 'Check security.' },
    diff: '+1| const x = 1;',
    context: [],
    maxFindings: 8,
    language: 'TypeScript',
  });
  assert.match(msgs[0].content, /early return/i);
  assert.match(msgs[0].content, /index clamp/i);
});

test('context: resolves imported callees, exported constants, and caller context lines', () => {
  const repo = mkdtempSync(join(tmpdir(), 'ai-review-callees-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.email', 't@example.test']);
  git(['config', 'user.name', 'test']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'db.ts'), 'export interface Db { update(t: string): void; }\nexport const SQL = "WHERE tenant_id = $1";\n');
  writeFileSync(join(repo, 'src', 'config.ts'), 'export const STEPS = [100, 500, 2000] as const;\n');
  writeFileSync(
    join(repo, 'src', 'worker.ts'),
    'import { STEPS } from "./config.ts";\nexport function waitMs() {\n  const x = STEPS[2];\n  return x;\n}\n',
  );
  git(['add', '.']);
  git(['commit', '-qm', 'init']);

  writeFileSync(join(repo, 'src', 'config.ts'), 'export const STEPS = [150, 750] as const;\n');
  writeFileSync(
    join(repo, 'src', 'handler.ts'),
    'import type { Db } from "./db.ts";\nexport function run(db: Db) { db.update("t1"); }\n',
  );
  git(['add', 'src/handler.ts']);

  const raw = execFileSync('git', ['diff', 'HEAD', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'], {
    cwd: repo,
    encoding: 'utf8',
  });
  const diff = parseDiff(raw);
  assert.ok(touchedSymbols(diff).includes('STEPS'), 'exported const must be tracked in touchedSymbols');

  const ctx = buildContext({ root: repo, diff, prBody: '', budget: 10_000 });
  const joined = ctx.blocks.join('\n');
  assert.ok(joined.includes('Imported callee outside the diff — src/db.ts'), 'type-imported callee should be resolved');
  assert.ok(joined.includes('WHERE tenant_id = $1'), 'callee implementation should be included');
  assert.ok(joined.includes('const x = STEPS[2];'), 'caller match must appear');
  assert.ok(joined.includes('return x;'), 'caller surrounding lines (-C 2) must appear');
});

test('llm: bounded read-only tool loop executes calls, accumulates usage, and caps rounds', async () => {
  const realFetch = globalThis.fetch;
  const requests = [];
  let n = 0;
  globalThis.fetch = async (_url, init) => {
    n++;
    const body = JSON.parse(init.body);
    requests.push(body);
    const payload =
      n === 1
        ? {
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  content: '',
                  reasoning_content: 'checking caller',
                  tool_calls: [
                    { id: 'tc_1', type: 'function', function: { name: 'grep', arguments: JSON.stringify({ pattern: 'resolveTag' }) } },
                    { id: 'tc_2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/a.ts', start_line: 1, end_line: 10 }) } },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 40, prompt_cache_hit_tokens: 0 },
          }
        : {
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({ summary: 'verified', verdict: 'approve', findings: [] }),
                },
              },
            ],
            usage: { prompt_tokens: 200, completion_tokens: 30, prompt_cache_hit_tokens: 100 },
          };
    return { ok: true, json: async () => payload };
  };
  try {
    const r = await callModel([{ role: 'user', content: 'review' }], {
      apiKey: 'k',
      model: 'deepseek-flash',
      baseUrl: 'http://127.0.0.1:9',
      effort: 'high',
      maxTokens: 32000,
      maxToolRounds: 1,
      tools: {
        readFile: (p) => `read:${p}`,
        grep: (pat) => `grep:${pat}`,
      },
    });
    assert.equal(r.toolRounds, 1);
    assert.equal(r.toolCalls, 2);
    assert.equal(r.usage.prompt_tokens, 300);
    assert.equal(r.usage.completion_tokens, 70);
    assert.equal(r.usage.cache_hit_tokens, 100);
    assert.ok(Array.isArray(requests[0].tools), 'round 1 must expose tools');
    assert.equal(requests[1].tools, undefined, 'final round after cap must omit tools');
    const secondMsgs = requests[1].messages;
    assert.equal(secondMsgs.some((m) => m.role === 'assistant' && m.reasoning_content === 'checking caller'), true);
    assert.equal(secondMsgs.some((m) => m.role === 'tool' && m.content === 'grep:resolveTag'), true);
    assert.equal(secondMsgs.some((m) => m.role === 'tool' && m.content === 'read:src/a.ts'), true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('git: readRepoLines and grepRepoPattern reject traversal and stay bounded', () => {
  const repo = mkdtempSync(join(tmpdir(), 'ai-review-tools-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.email', 't@example.test']);
  git(['config', 'user.name', 'test']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const targetSymbol = 42;\nconst b = targetSymbol + 1;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'init']);

  assert.match(readRepoLines(repo, '../etc/passwd'), /^error: invalid path/);
  assert.match(readRepoLines(repo, '.git/HEAD'), /^error: invalid path/);
  const lines = readRepoLines(repo, 'src/a.ts', 1, 2);
  assert.match(lines, /1\| export const targetSymbol = 42;/);
  const g = grepRepoPattern(repo, 'targetSymbol');
  assert.match(g, /src\/a\.ts:1-\d+:/);
  assert.match(g, />\s+2\| const b = targetSymbol \+ 1;/);
  assert.match(grepRepoPattern(repo, 'x'), /^error: pattern/);
});

test('diff: shardDiff keeps small diffs single-call and isolates tests on large PRs', () => {
  const mkFile = (path, lines = 3) => ({
    path,
    isNew: false,
    isDeleted: false,
    hunks: [{ header: '@@ -1,1 +1,1 @@', lines: Array.from({ length: lines }, (_, i) => ({ kind: '+', text: `const v${i} = ${i};`, newLine: i + 1 })), newLineNumbers: [1] }],
  });
  const small = { files: [mkFile('src/a.ts'), mkFile('src/b.ts')], raw: '' };
  assert.equal(shardDiff(small).length, 1);

  const large = {
    files: [
      mkFile('src/routes/a.ts'),
      mkFile('src/routes/b.ts'),
      mkFile('src/services/a.ts'),
      mkFile('src/domain/a.ts'),
      mkFile('src/utils/a.ts'),
      mkFile('src/jobs/a.ts'),
      mkFile('tests/a.test.ts'),
      mkFile('tests/b.test.ts'),
    ],
    raw: '',
  };
  const buckets = shardDiff(large, 5);
  assert.ok(buckets.length >= 2 && buckets.length <= 5, `expected <=5 buckets, got ${buckets.length}`);
  const testBucket = buckets.find((b) => b.label === 'tests');
  assert.ok(testBucket, 'tests must be isolated into their own bucket');
  assert.equal(testBucket.diff.files.length, 2);
  assert.ok(buckets.filter((b) => b.label !== 'tests').every((b) => b.diff.files.every((f) => !f.path.startsWith('tests/'))));
});

test('context & prompt: parses GitHub blob spec links, changed docs, and enforces Project rules', () => {
  const repo = mkdtempSync(join(tmpdir(), 'ai-review-specs-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.email', 't@example.test']);
  git(['config', 'user.name', 'test']);
  mkdirSync(join(repo, 'docs'), { recursive: true });
  writeFileSync(join(repo, 'docs', 'auth-spec.md'), '# Spec\nAC-1.1 Must validate tenantId.\n');
  writeFileSync(join(repo, 'docs', 'changed.md'), '# Changed Doc\nDo not return stack traces.\n');
  writeFileSync(join(repo, 'CLAUDE.md'), '# Rules\nDo Not use raw SQL.\n');
  git(['add', '.']);
  git(['commit', '-qm', 'init']);

  writeFileSync(join(repo, 'docs', 'changed.md'), '# Changed Doc\nUpdated rule: require auth.\n');
  const raw = execFileSync('git', ['diff', 'HEAD', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'], {
    cwd: repo,
    encoding: 'utf8',
  });
  const ctx = buildContext({
    root: repo,
    diff: parseDiff(raw),
    prBody: 'Implements https://github.com/dandrok/demo/blob/main/docs/auth-spec.md and ignores https://evil.example/docs/auth-spec.md',
    budget: 20_000,
  });
  assert.equal(ctx.hasSpecs, true);
  const joined = ctx.blocks.join('\n');
  assert.ok(joined.includes('Specification / linked doc — docs/auth-spec.md'));
  assert.ok(joined.includes('Specification / linked doc — docs/changed.md'));
  assert.ok(joined.includes('Project rules — CLAUDE.md'));

  const msgs = buildMessages({
    agent: { id: 'review', prompt: 'Check correctness.' },
    diff: '+1| const x = 1;',
    context: ctx.blocks,
    maxFindings: 8,
    language: 'TypeScript',
  });
  assert.match(msgs[0].content, /Project rules/i);
  assert.match(msgs[0].content, /intentional contracts/i);
});

test('verify: verifyCandidates sends only cited files and drops rejected findings', async () => {
  const realFetch = globalThis.fetch;
  let capturedBody = null;
  globalThis.fetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      json: async () => ({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                summary: '1 confirmed defect; false positive dropped.',
                verdict: 'comment',
                findings: [
                  {
                    file: 'src/export.ts',
                    start_line: 12,
                    end_line: 12,
                    severity: 'WARNING',
                    category: 'correctness',
                    title: 'Real bug',
                    rationale: 'Verified real.',
                    suggestion: 'Fix it.',
                  },
                ],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 150, completion_tokens: 40 },
      }),
    };
  };
  try {
    const diff = parseDiff(DIFF);
    const res = await verifyCandidates({
      candidates: [
        { file: 'src/export.ts', start_line: 12, end_line: 12, severity: 'WARNING', category: 'correctness', title: 'Real bug', rationale: 'r', suggestion: '' },
        { file: 'src/export.ts', start_line: 11, end_line: 11, severity: 'SUGGESTION', category: 'maintainability', title: 'Nit', rationale: 'r', suggestion: '' },
      ],
      diff,
      apiKey: 'k',
      model: 'deepseek-v4-pro',
      baseUrl: 'http://127.0.0.1:9',
      effort: 'high',
      maxTokens: 32000,
    });
    assert.equal(res.review.findings.length, 1);
    assert.equal(res.review.findings[0].title, 'Real bug');
    const userMsg = capturedBody.messages[1].content;
    assert.ok(userMsg.includes('src/export.ts'), 'cited file hunk must be sent');
    assert.ok(!userMsg.includes('src/legacy.ts'), 'uncited diff files must not be sent');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('config & cli: verify_model defaults off, auto triggers verifier on deepseek-flash, none disables it', async () => {
  const { createServer } = await import('node:http');
  const seenModels = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      seenModels.push({ model: parsed.model, effort: parsed.reasoning_effort });
      const isVerify = parsed.model === 'deepseek-v4-pro';
      const payload = isVerify
        ? { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: 'Clean after verify', verdict: 'approve', findings: [] }) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }
        : {
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    summary: 'Candidate',
                    verdict: 'comment',
                    findings: [{ file: 'db.ts', start_line: 1, end_line: 1, severity: 'WARNING', category: 'correctness', title: 'FP', rationale: 'r', suggestion: '' }],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 10 },
          };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const repo = mkdtempSync(join(tmpdir(), 'ai-review-verify-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.email', 't@example.test']);
  git(['config', 'user.name', 'test']);
  writeFileSync(join(repo, 'db.ts'), 'const q = 1;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'init']);
  writeFileSync(join(repo, 'db.ts'), 'const q = 2;\n');

  const cli = fileURLToPath(new URL('../dist/ai-review.mjs', import.meta.url));
  const runCli = (extraArgs) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [cli, 'review', '--worktree', '--format', 'json', '--no-post', '--quiet', ...extraArgs], {
        cwd: repo,
        env: {
          ...process.env,
          DEEPSEEK_API_KEY: 'dummy',
          AI_REVIEW_BASE_URL: `http://127.0.0.1:${port}`,
          AI_REVIEW_POST: 'false',
        },
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.on('close', (code) => resolve({ code, json: JSON.parse(out) }));
    });

  try {
    const defaultRes = await runCli([]);
    assert.equal(defaultRes.code, 0);
    assert.equal(defaultRes.json.findings.length, 1);
    assert.equal(defaultRes.json.verify_model, null);
    assert.deepEqual(seenModels, [{ model: 'deepseek-flash', effort: 'high' }]);

    seenModels.length = 0;
    const autoRes = await runCli(['--verify-model', 'auto']);
    assert.equal(autoRes.code, 0);
    assert.equal(autoRes.json.findings.length, 0);
    assert.equal(autoRes.json.verify_model, 'deepseek-v4-pro');
    assert.equal(autoRes.json.verified_dropped, 1);
    assert.deepEqual(seenModels, [
      { model: 'deepseek-flash', effort: 'high' },
      { model: 'deepseek-v4-pro', effort: 'low' },
    ]);

    seenModels.length = 0;
    const offRes = await runCli(['--verify-model', 'none']);
    assert.equal(offRes.code, 0);
    assert.equal(offRes.json.findings.length, 1);
    assert.equal(offRes.json.verify_model, null);
    assert.deepEqual(seenModels, [{ model: 'deepseek-flash', effort: 'high' }]);
  } finally {
    server.close();
  }
});

test('init: generates Prettier-safe config with verify_model auto and fork-safe workflow', () => {
  const repo = mkdtempSync(join(tmpdir(), 'ai-review-init-'));
  const fakeHome = mkdtempSync(join(tmpdir(), 'ai-review-emptyhome-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.email', 't@example.test']);
  git(['config', 'user.name', 'test']);

  const cli = fileURLToPath(new URL('../dist/ai-review.mjs', import.meta.url));
  const res = spawnSync(process.execPath, [cli, 'init'], { cwd: repo, encoding: 'utf8' });
  assert.equal(res.status, 0, `init failed: ${res.stderr}`);

  const cfgText = readFileSync(join(repo, '.ai-review.yml'), 'utf8');
  assert.match(cfgText, /^verify_model:\s*auto$/m);
  assert.match(cfgText, /^ignore:\n\s+- "\*\*\/\*\.md"/m);
  for (const line of cfgText.split('\n')) {
    if (!line.trimStart().startsWith('#')) {
      assert.ok(line.length <= 80, `non-comment config line exceeds 80 chars (${line.length}): ${line}`);
    }
  }
  const { config } = loadConfig(repo);
  assert.equal(config.verify_model, 'auto');
  assert.deepEqual(config.ignore, ['**/*.md', '**/*.lock', '**/package-lock.json', '**/dist/**', '**/node_modules/**']);

  const wf = readFileSync(join(repo, '.github', 'workflows', 'ai-review.yml'), 'utf8');
  assert.match(wf, /AI_REVIEW_ENABLED:\s*\$\{\{\s*secrets\.DEEPSEEK_API_KEY != ''\s*\}\}/);
  assert.match(wf, /if:\s*env\.AI_REVIEW_ENABLED != 'true'/);
  assert.match(wf, /echo "::notice::/);
  assert.equal((wf.match(/if:\s*env\.AI_REVIEW_ENABLED == 'true'/g) || []).length, 3, 'checkout, setup-node, and review must all gate on AI_REVIEW_ENABLED');
  assert.match(wf, /persist-credentials:\s*false/);
  assert.match(wf, /@dandrok\/ai-review@latest/);

  // Missing API key in local CLI runs must still exit 2 loudly.
  writeFileSync(join(repo, 'app.ts'), 'export const x = 1;\n');
  git(['add', 'app.ts']);
  const missingKeyEnv = { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: join(fakeHome, '.config') };
  delete missingKeyEnv.DEEPSEEK_API_KEY;
  delete missingKeyEnv.AI_REVIEW_API_KEY;
  const runNoKey = spawnSync(process.execPath, [cli, 'review', '--staged'], {
    cwd: repo,
    env: missingKeyEnv,
    encoding: 'utf8',
  });
  assert.equal(runNoKey.status, 2);
  assert.match(runNoKey.stderr, /DEEPSEEK_API_KEY is not set/);
});

test('config: parses multi-line flow lists (Prettier style) and rejects malformed ones loudly', () => {
  const prettierWrapped = [
    'model: deepseek-flash',
    'ignore:',
    '  [',
    '    "**/*.md",',
    '    "**/*.lock", # lockfiles',
    '    "**/dist/**",',
    '  ]',
    'packs: [',
    '  security,',
    '  correctness,',
    ']',
    'effort: low',
  ].join('\n');
  const parsed = parseFlatYaml(prettierWrapped, '.ai-review.yml');
  assert.deepEqual(parsed.ignore, ['**/*.md', '**/*.lock', '**/dist/**']);
  assert.deepEqual(parsed.packs, ['security', 'correctness']);
  assert.equal(parsed.effort, 'low');

  assert.deepEqual(parseFlatYaml('ignore: []\n').ignore, []);

  assert.throws(
    () => parseFlatYaml('ignore:\n  [\n    "**/*.md"\n', '.ai-review.yml'),
    /\.ai-review\.yml:2:.*unclosed "\[" list/,
  );
  assert.throws(
    () => parseFlatYaml('ignore: [\n  "**/*.md"\n  "**/*.lock"\n]\n', '.ai-review.yml'),
    /\.ai-review\.yml:3:.*missing a comma/,
  );
  assert.throws(
    () => parseFlatYaml('ignore:\n  [\n    [nested]\n  ]\n', '.ai-review.yml'),
    /\.ai-review\.yml:3:.*nested container/,
  );
  assert.throws(
    () => parseFlatYaml('ignore: [a] trailing\n', '.ai-review.yml'),
    /\.ai-review\.yml:1:.*unexpected trailing content/,
  );
});

test('grounding & anchoring: avoids lone closing punctuation when substantive diff lines exist', () => {
  const diff = parseDiff(`diff --git a/src/client.ts b/src/client.ts
--- a/src/client.ts
+++ b/src/client.ts
@@ -8,14 +8,16 @@ export async function syncOrder() {
   const cfg = {
+    unsafe: true,
   };
+  const res = await fetch(url, {
+    method: 'POST',
+  });
 }
 
 function helper() {
   const ok = true;
 }
`);
  const base = { category: 'correctness', title: 'Issue', rationale: 'Why', suggestion: '' };

  // 1. Multi-line range ending on }); anchors on substantive added line (not line 13 `});`).
  const multi = { ...base, file: 'src/client.ts', start_line: 11, end_line: 13, severity: 'WARNING' };
  assert.equal(anchorLine(multi, diff), 11);

  // 2. Range mixing context + added + closing `};` prefers the substantive added line (line 9).
  const mixed = { ...base, file: 'src/client.ts', start_line: 8, end_line: 10, severity: 'WARNING' };
  assert.equal(anchorLine(mixed, diff), 9);

  // 3. Single-line finding directly on `});` (line 13) snaps upward to preceding substantive `+` line (12).
  const loneClose = { ...base, file: 'src/client.ts', start_line: 13, end_line: 13, severity: 'WARNING' };
  const grounded = groundFindings([loneClose], diff);
  assert.equal(grounded.kept.length, 1);
  assert.equal(grounded.kept[0].start_line, 12);
  assert.equal(grounded.kept[0].end_line, 12);
  const payload = toReviewPayload({
    findings: grounded.kept, droppedCount: 0, diff, agent: 'correctness',
    failOn: 'critical', summary: 's', model: 'm', costUsd: 0, gate: true, contextChars: 0, diffChars: 0,
  });
  assert.equal(payload.comments[0].line, 12);

  // 4. Closing brace of a different block after a blank line stays in its immediate block (line 17, not jumping to line 12).
  const helperClose = { ...base, file: 'src/client.ts', start_line: 18, end_line: 18, severity: 'SUGGESTION' };
  assert.equal(anchorLine(helperClose, diff), 17);

  // 5. Hunk with only punctuation still anchors cleanly without dropping.
  const punctDiff = parseDiff(`diff --git a/src/only.ts b/src/only.ts
--- a/src/only.ts
+++ b/src/only.ts
@@ -1,1 +1,1 @@
-};
+};
`);
  const onlyPunct = { ...base, file: 'src/only.ts', start_line: 1, end_line: 1, severity: 'SUGGESTION' };
  assert.equal(groundFindings([onlyPunct], punctDiff).kept.length, 1);
  assert.equal(anchorLine(onlyPunct, punctDiff), 1);
});

test('prompt: instructs against unseen-code guessing and lone closing-brace anchors', () => {
  const msgs = buildMessages({
    agent: { id: 'correctness', prompt: 'Check correctness.' },
    diff: '+1| const x = 1;',
    context: [],
    maxFindings: 8,
    language: 'TypeScript',
  });
  assert.match(msgs[0].content, /Never guess what unseen helpers/i);
  assert.match(msgs[1].content, /never a lone closing brace\/paren/i);
});
