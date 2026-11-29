import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseDiff, numberedDiff, groundFindings, countBlockers, validateReview,
  dedupFindings, staticFindings, globToRegExp, estimateCost, loadDotEnv, ensureGitignore,
  toReviewPayload,
  loadDotEnvFiles, globalKeyFiles,
  parseFlatYaml, loadConfig, ignored, callModel,
  detectGh, buildContext, buildMessages, touchedSymbols,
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
test('output: inline comments are flat, the summary has one expand with one copy block', () => {
  const diff = parseDiff(`diff --git a/src/db.ts b/src/db.ts
--- a/src/db.ts
+++ b/src/db.ts
@@ -1,1 +1,2 @@
 const q = 1;
+  const rows = await query('select * from docs where id = $1', [id]);
`);
  const mk = (line, sev) => ({
    file: 'src/db.ts', start_line: line, end_line: line, severity: sev, category: 'security',
    title: `Missing <tenant> scope ${line}`, rationale: 'No tenant_id predicate, unlike loadDoc.',
    suggestion: 'Add `and tenant_id = $2`.', id: `security-${line}-db.ts:${line}`,
  });
  const payload = toReviewPayload({
    findings: [mk(2, 'CRITICAL'), mk(3, 'WARNING')], droppedCount: 1, diff, agent: 'security+correctness',
    failOn: 'critical', summary: 's', model: 'm', costUsd: 0.001, gate: true, contextChars: 0, diffChars: 0,
  });

  // inline comments: nothing to expand, nothing to click
  for (const c of payload.comments) {
    assert.ok(!c.body.includes('<details>'), 'inline comment must not nest an expand');
    assert.ok(!c.body.includes('```'), 'no copy fence per finding: copying is a whole-review action');
    assert.match(c.body, /<!-- ai-review:v1 /);
  }

  // summary: exactly one expand, one fence, containing every finding
  assert.equal((payload.body.match(/<details>/g) || []).length, 1);
  assert.equal((payload.body.match(/<\/details>/g) || []).length, 1);
  assert.match(payload.body, /All 2 finding\(s\)/);
  assert.equal((payload.body.match(/```text/g) || []).length, 1, 'one copy block for the whole review');
  const prompt = payload.body.slice(payload.body.indexOf('```text'));
  assert.match(prompt, /id: security-2-db\.ts:2/);
  assert.match(prompt, /id: security-3-db\.ts:3/);
  assert.match(prompt, /SKIPPED/);
  assert.match(prompt, /Findings \(2\)/);
  assert.match(payload.body, /Missing &lt;tenant&gt; scope 2/);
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

test('llm: truncation metadata is carried out of callModel', async () => {
  const realFetch = globalThis.fetch;
  let n = 0;
  globalThis.fetch = async () => {
    n++;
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
    assert.equal(r.firstFinishReason, 'length');
    assert.equal(r.reasoningChars, 42);
    assert.equal(r.maxOutputTokens, 16000);
    assert.equal(r.attempts, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('llm: truncated-then-empty review is incomplete and exits 2, never 0', async () => {
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const thinking = JSON.parse(body || '{}').thinking?.type;
      const payload =
        thinking === 'enabled'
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

  assert.equal(status, 2, `an incomplete review must exit 2; got ${status}: ${err}`);
  assert.match(out, /incomplete/i);
  assert.ok(!/no findings/.test(out), `must not read as clean:\n${out}`);
  assert.match(out, /finish_reason/);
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
