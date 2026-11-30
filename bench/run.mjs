import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE_FILES, buildScenarios } from './scenarios.mjs';
import { evaluateCaseRun, renderHtml, renderMarkdown, summarizeByModel } from './report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const CLI = join(ROOT, 'dist', 'ai-review.mjs');
const WORK_DIR = join(ROOT, '.bench-work');
const REPOS_DIR = join(WORK_DIR, 'repos');
const REPORTS_DIR = join(WORK_DIR, 'reports');
const HISTORY_DIR = join(REPORTS_DIR, 'history');

function parseArgs(argv) {
  const opts = {
    models: ['deepseek-flash', 'deepseek-v4-pro'],
    effort: 'high',
    cases: null,
    mock: null,
    concurrency: 2,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--models' && argv[i + 1]) opts.models = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--effort' && argv[i + 1]) opts.effort = argv[++i];
    else if (a === '--cases' && argv[i + 1]) opts.cases = new Set(argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--mock' && argv[i + 1]) opts.mock = resolve(argv[++i]);
    else if (a === '--concurrency' && argv[i + 1]) opts.concurrency = Math.max(1, Number(argv[++i]) || 1);
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node bench/run.mjs [--models m1,m2] [--effort high] [--cases id1,id2] [--concurrency 2] [--mock file.json]');
      process.exit(0);
    }
  }
  return opts;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeTree(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function createScenarioRepo(scenario, modelSlug) {
  const safeModel = modelSlug.replace(/[^A-Za-z0-9._-]+/g, '_');
  const dir = join(REPOS_DIR, `${safeModel}__${scenario.id}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'bench']);
  git(dir, ['config', 'user.email', 'bench@example.invalid']);

  writeTree(dir, { ...BASE_FILES, ...(scenario.baseFiles ?? {}) });
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'chore: base service']);

  git(dir, ['checkout', '-b', `feat/${scenario.id}`]);
  writeTree(dir, scenario.files);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', scenario.prTitle]);

  return dir;
}

function runCliAsync(cwd, args, env) {
  return new Promise((resolveRun) => {
    const start = Date.now();
    execFile('node', [CLI, ...args], { cwd, env, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const latencyMs = Date.now() - start;
      const exitCode = err && typeof err.code === 'number' ? err.code : err ? 2 : 0;
      resolveRun({ exitCode, stdout, stderr, latencyMs, execError: err && typeof err.code !== 'number' ? String(err.message) : null });
    });
  });
}

async function runOne(scenario, modelSpec, opts, cleanEnv) {
  const [baseModel, verifyModel] = modelSpec.split('+');
  const repoDir = createScenarioRepo(scenario, modelSpec);
  const args = [
    'review',
    '--base',
    'main',
    '--model',
    baseModel,
    '--effort',
    opts.effort,
    '--format',
    'json',
    '--no-post',
    '--quiet',
    '--pr-title',
    scenario.prTitle,
    '--pr-body',
    scenario.prBody,
  ];
  args.push('--verify-model', verifyModel || 'none');
  if (opts.mock) args.push('--mock', opts.mock);

  const res = await runCliAsync(repoDir, args, cleanEnv);
  let parsed = null;
  let parseErr = null;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    parseErr = res.execError || res.stderr.trim() || `exit ${res.exitCode} without valid JSON output`;
  }

  return evaluateCaseRun(scenario, {
    model: modelSpec,
    effort: opts.effort,
    exitCode: res.exitCode,
    latencyMs: res.latencyMs,
    parsed,
    error: parseErr,
    stderr: res.stderr.trim(),
  });
}

async function runPool(tasks, concurrency) {
  const results = new Array(tasks.length);
  let cursor = 0;
  async function worker() {
    while (cursor < tasks.length) {
      const idx = cursor++;
      results[idx] = await tasks[idx]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()));
  return results;
}

async function main() {
  if (!existsSync(CLI)) {
    throw new Error('dist/ai-review.mjs not found — run `npm run build` first');
  }
  const opts = parseArgs(process.argv.slice(2));
  const scenarios = buildScenarios().filter((s) => !opts.cases || opts.cases.has(s.id));
  if (!scenarios.length) throw new Error('no matching scenarios selected');

  const cleanEnv = { ...process.env };
  delete cleanEnv.GITHUB_ACTIONS;
  delete cleanEnv.GITHUB_EVENT_PATH;
  delete cleanEnv.GITHUB_REPOSITORY;
  delete cleanEnv.GITHUB_TOKEN;
  delete cleanEnv.AI_REVIEW_MODEL;
  delete cleanEnv.AI_REVIEW_VERIFY_MODEL;
  delete cleanEnv.AI_REVIEW_VERIFY_EFFORT;
  delete cleanEnv.AI_REVIEW_PACKS;

  const gitSha = git(ROOT, ['rev-parse', '--short', 'HEAD']);
  const branch = git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const dirty = git(ROOT, ['status', '--porcelain']).length > 0;

  mkdirSync(REPOS_DIR, { recursive: true });
  mkdirSync(HISTORY_DIR, { recursive: true });

  const jobs = [];
  for (const scenario of scenarios) {
    for (const model of opts.models) {
      jobs.push({ scenario, model });
    }
  }

  console.log(`Running ${jobs.length} review(s): ${scenarios.length} scenario(s) × [${opts.models.join(', ')}] (effort=${opts.effort}, concurrency=${opts.concurrency})`);

  const runs = await runPool(
    jobs.map(({ scenario, model }) => async () => {
      const r = await runOne(scenario, model, opts, cleanEnv);
      const status = r.error
        ? `ERR (${r.error.slice(0, 60)})`
        : r.isCleanTrap
          ? r.cleanPassed
            ? 'CLEAN PASS'
            : `FALSE POS (${r.falsePositiveCount})`
          : `${r.caughtCount}/${r.expectedCount} caught${r.extraCount ? ` +${r.extraCount} extra` : ''}`;
      console.log(`  [${model}] ${scenario.id}: ${status} (${(r.latencyMs / 1000).toFixed(1)}s, $${r.costUsd.toFixed(4)})`);
      return r;
    }),
    opts.concurrency,
  );

  const summary = summarizeByModel(runs, opts.models);
  const report = {
    meta: {
      generatedAt: new Date().toISOString(),
      gitSha,
      branch,
      dirty,
      models: opts.models,
      effort: opts.effort,
      casesCount: scenarios.length,
    },
    summary,
    runs,
  };

  const jsonPath = join(REPORTS_DIR, 'results.json');
  const mdPath = join(REPORTS_DIR, 'report.md');
  const htmlPath = join(REPORTS_DIR, 'report.html');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const historyPath = join(HISTORY_DIR, `${stamp}_${gitSha}.json`);

  writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  writeFileSync(historyPath, JSON.stringify(report, null, 2));
  writeFileSync(mdPath, renderMarkdown(report));
  writeFileSync(htmlPath, renderHtml(report));

  console.log('\n— Summary —');
  for (const s of summary) {
    console.log(
      `  ${s.model}: recall ${s.recallPct}% (${s.caughtBugs}/${s.expectedBugs}) | clean ${s.cleanPassPct}% (${s.cleanPassed}/${s.cleanCases}) | FP=${s.falsePositives} extra=${s.extraFindings} trunc=${s.truncatedCount} | $${s.totalCostUsd.toFixed(4)} | avg ${(s.avgLatencyMs / 1000).toFixed(1)}s`,
    );
  }
  console.log(`\nReports:\n  ${jsonPath}\n  ${mdPath}\n  ${htmlPath}`);
}

main().catch((err) => {
  console.error(`bench failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
