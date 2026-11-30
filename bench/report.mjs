/**
 * Benchmark scoring and visual report generators (results.json, report.md, report.html).
 */

const LINE_TOLERANCE = 3;

const escapeHtml = (s) =>
  String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

function matchesExpected(finding, exp) {
  if (finding.file !== exp.file) return false;
  const lo = Math.min(finding.start_line, finding.end_line ?? finding.start_line);
  const hi = Math.max(finding.start_line, finding.end_line ?? finding.start_line);
  if (hi < exp.lineStart - LINE_TOLERANCE || lo > exp.lineEnd + LINE_TOLERANCE) return false;
  if (Array.isArray(exp.mustMentionAny) && exp.mustMentionAny.length > 0) {
    const text = `${finding.title ?? ''}\n${finding.rationale ?? ''}\n${finding.suggestion ?? ''}`;
    const ok = exp.mustMentionAny.some((pattern) => new RegExp(pattern, 'i').test(text));
    if (!ok) return false;
  }
  return true;
}

export function evaluateCaseRun(scenario, runOutcome) {
  const findings = Array.isArray(runOutcome.parsed?.findings) ? runOutcome.parsed.findings : [];
  const isCleanTrap = scenario.expected.length === 0;
  const matchedFindingIdx = new Set();
  const caught = [];
  const missed = [];

  for (const exp of scenario.expected) {
    const hits = [];
    findings.forEach((f, idx) => {
      if (matchesExpected(f, exp)) {
        hits.push(f);
        matchedFindingIdx.add(idx);
      }
    });
    if (hits.length) {
      caught.push({ expected: exp, findings: hits });
    } else {
      missed.push(exp);
    }
  }

  const unmatched = findings.filter((_, idx) => !matchedFindingIdx.has(idx));
  const falsePositives = isCleanTrap ? findings : [];
  const extraFindings = isCleanTrap ? [] : unmatched;

  return {
    caseId: scenario.id,
    title: scenario.title,
    group: scenario.group,
    tier: scenario.tier,
    model: runOutcome.model,
    effort: runOutcome.effort,
    exitCode: runOutcome.exitCode,
    latencyMs: runOutcome.latencyMs,
    costUsd: Number(runOutcome.parsed?.cost_usd ?? 0),
    truncated: Boolean(runOutcome.parsed?.truncated),
    incomplete: Boolean(runOutcome.parsed?.incomplete),
    finishReason: String(runOutcome.parsed?.finish_reason ?? 'unknown'),
    maxOutputTokens: Number(runOutcome.parsed?.max_output_tokens ?? 0),
    usage: runOutcome.parsed?.usage ?? {
      prompt_tokens: 0,
      completion_tokens: 0,
      cache_hit_tokens: 0,
      cache_miss_tokens: 0,
    },
    expectedCount: scenario.expected.length,
    caughtCount: caught.length,
    missedCount: missed.length,
    falsePositiveCount: falsePositives.length,
    extraCount: extraFindings.length,
    isCleanTrap,
    cleanPassed: isCleanTrap ? !runOutcome.error && !runOutcome.parsed?.incomplete && findings.length === 0 : null,
    caught,
    missed,
    falsePositives,
    extraFindings,
    findings,
    summaryText: String(runOutcome.parsed?.summary ?? ''),
    error: runOutcome.error ?? null,
    stderr: runOutcome.stderr ?? '',
  };
}

export function summarizeByModel(runs, models) {
  return models.map((model) => {
    const modelRuns = runs.filter((r) => r.model === model);
    const bugRuns = modelRuns.filter((r) => !r.isCleanTrap);
    const cleanRuns = modelRuns.filter((r) => r.isCleanTrap);

    const expectedBugs = bugRuns.reduce((s, r) => s + r.expectedCount, 0);
    const caughtBugs = bugRuns.reduce((s, r) => s + r.caughtCount, 0);
    const cleanPassed = cleanRuns.filter((r) => r.cleanPassed).length;
    const falsePositives = cleanRuns.reduce((s, r) => s + r.falsePositiveCount, 0);
    const extraFindings = bugRuns.reduce((s, r) => s + r.extraCount, 0);
    const totalCostUsd = modelRuns.reduce((s, r) => s + r.costUsd, 0);
    const totalLatencyMs = modelRuns.reduce((s, r) => s + r.latencyMs, 0);

    return {
      model,
      effort: modelRuns[0]?.effort ?? 'unknown',
      casesTotal: modelRuns.length,
      bugCases: bugRuns.length,
      cleanCases: cleanRuns.length,
      expectedBugs,
      caughtBugs,
      recallPct: expectedBugs > 0 ? Math.round((caughtBugs / expectedBugs) * 100) : 100,
      cleanPassed,
      cleanPassPct: cleanRuns.length > 0 ? Math.round((cleanPassed / cleanRuns.length) * 100) : 100,
      falsePositives,
      extraFindings,
      truncatedCount: modelRuns.filter((r) => r.truncated).length,
      incompleteCount: modelRuns.filter((r) => r.incomplete).length,
      errorCount: modelRuns.filter((r) => Boolean(r.error)).length,
      totalCostUsd,
      totalLatencyMs,
      avgLatencyMs: modelRuns.length > 0 ? Math.round(totalLatencyMs / modelRuns.length) : 0,
      totalPromptTokens: modelRuns.reduce((s, r) => s + Number(r.usage?.prompt_tokens ?? 0), 0),
      totalCompletionTokens: modelRuns.reduce((s, r) => s + Number(r.usage?.completion_tokens ?? 0), 0),
      totalCacheHitTokens: modelRuns.reduce((s, r) => s + Number(r.usage?.cache_hit_tokens ?? 0), 0),
    };
  });
}

function cellLabel(run) {
  if (!run) return '—';
  if (run.error) return 'ERR';
  if (run.incomplete) return 'INCOMPLETE';
  const trunc = run.truncated ? ' (trunc)' : '';
  if (run.isCleanTrap) {
    return run.falsePositiveCount === 0 ? `PASS (0 FP)${trunc}` : `FAIL (${run.falsePositiveCount} FP)${trunc}`;
  }
  const extra = run.extraCount ? ` +${run.extraCount} extra` : '';
  return `${run.caughtCount}/${run.expectedCount}${extra}${trunc}`;
}

export function renderMarkdown(report) {
  const { meta, summary, runs } = report;
  const models = meta.models;

  const lines = [
    `# ai-review Benchmark Report`,
    '',
    `- **Generated:** ${meta.generatedAt}`,
    `- **Git ref:** \`${meta.branch}\` @ \`${meta.gitSha}\`${meta.dirty ? ' (dirty)' : ''}`,
    `- **Effort:** \`${meta.effort}\` · **Scenarios:** ${meta.casesCount}`,
    '',
    '## Model Scorecard',
    '',
    '| Model | Recall | Clean Traps | False Positives | Extra Noise | Truncated | Cost | Avg Latency |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
    ...summary.map(
      (s) =>
        `| \`${s.model}\` | **${s.recallPct}%** (${s.caughtBugs}/${s.expectedBugs}) | **${s.cleanPassPct}%** (${s.cleanPassed}/${s.cleanCases}) | ${s.falsePositives} | ${s.extraFindings} | ${s.truncatedCount} | $${s.totalCostUsd.toFixed(4)} | ${(s.avgLatencyMs / 1000).toFixed(1)}s |`,
    ),
    '',
    '## Recall vs Clean-Trap Accuracy',
    '',
    '```mermaid',
    'xychart-beta',
    '  title "Recall % and Clean-Trap Pass % by Model"',
    `  x-axis [${models.map((m) => `"${m}"`).join(', ')}]`,
    '  y-axis "Score (%)" 0 --> 100',
    `  bar [${summary.map((s) => s.recallPct).join(', ')}]`,
    `  bar [${summary.map((s) => s.cleanPassPct).join(', ')}]`,
    '```',
    '',
    '*(Bar 1 = Bug Recall %, Bar 2 = Clean-Trap Pass %)*',
    '',
    '## Scenario Matrix',
    '',
    `| Scenario | Group | Tier | ${models.map((m) => `\`${m}\``).join(' | ')} |`,
    `|---|---|---|${models.map(() => '---').join('|')}|`,
  ];

  const scenarioIds = [...new Set(runs.map((r) => r.caseId))];
  for (const id of scenarioIds) {
    const sample = runs.find((r) => r.caseId === id);
    const cols = models.map((m) => {
      const r = runs.find((x) => x.caseId === id && x.model === m);
      return cellLabel(r);
    });
    lines.push(`| \`${id}\` | ${sample.group} | ${sample.tier} | ${cols.join(' | ')} |`);
  }

  lines.push('', '## Detailed Findings by Scenario', '');
  for (const id of scenarioIds) {
    const caseRuns = runs.filter((r) => r.caseId === id);
    const sample = caseRuns[0];
    lines.push(`### \`${id}\` — ${sample.title}`);
    for (const r of caseRuns) {
      lines.push(
        `- **\`${r.model}\`** (${cellLabel(r)}, ${(r.latencyMs / 1000).toFixed(1)}s, $${r.costUsd.toFixed(4)}, \`finish_reason=${r.finishReason}\`):`,
      );
      if (r.error) {
        lines.push(`  - Error: ${r.error}`);
        continue;
      }
      for (const c of r.caught) {
        for (const f of c.findings) {
          lines.push(`  - CAUGHT [${f.severity}] \`${f.file}:${f.start_line}\`: **${f.title}** — ${f.rationale}`);
        }
      }
      for (const m of r.missed) {
        lines.push(`  - MISSED \`${m.file}:${m.lineStart}-${m.lineEnd}\`: ${m.description}`);
      }
      for (const fp of r.falsePositives) {
        lines.push(`  - FALSE POSITIVE [${fp.severity}] \`${fp.file}:${fp.start_line}\`: **${fp.title}** — ${fp.rationale}`);
      }
      for (const ex of r.extraFindings) {
        lines.push(`  - EXTRA [${ex.severity}] \`${ex.file}:${ex.start_line}\`: **${ex.title}** — ${ex.rationale}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

function svgBarChart({ title, series, maxVal, unit, colors }) {
  const width = 420;
  const height = 210;
  const padL = 44;
  const padR = 16;
  const padT = 36;
  const padB = 42;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const groups = series.labels.length || 1;
  const sets = series.datasets.length || 1;
  const groupW = plotW / groups;
  const barW = Math.min(38, (groupW * 0.72) / sets);
  const safeMax = Math.max(maxVal, 1);

  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((t) => {
      const y = padT + plotH * (1 - t);
      const val = (safeMax * t).toFixed(unit === '$' ? 3 : 0);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" stroke="#263042" stroke-width="1"/>
      <text x="${padL - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#8b9ab2" font-size="10">${unit === '$' ? '$' + val : val + unit}</text>`;
    })
    .join('');

  const bars = series.labels
    .map((label, gi) => {
      const cx = padL + groupW * (gi + 0.5);
      const totalBarsW = sets * barW + (sets - 1) * 6;
      const startX = cx - totalBarsW / 2;
      const rects = series.datasets
        .map((ds, si) => {
          const v = ds.values[gi] ?? 0;
          const h = Math.max(2, (v / safeMax) * plotH);
          const x = startX + si * (barW + 6);
          const y = padT + plotH - h;
          const labelTxt = unit === '$' ? `$${v.toFixed(4)}` : `${v}${unit}`;
          return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="4" fill="${colors[si % colors.length]}"/>
          <text x="${(x + barW / 2).toFixed(1)}" y="${(y - 5).toFixed(1)}" text-anchor="middle" fill="#e2e8f0" font-size="10">${escapeHtml(labelTxt)}</text>`;
        })
        .join('');
      return `${rects}<text x="${cx.toFixed(1)}" y="${height - 16}" text-anchor="middle" fill="#cbd5e1" font-size="11">${escapeHtml(label)}</text>`;
    })
    .join('');

  const legend = series.datasets
    .map(
      (ds, si) =>
        `<rect x="${padL + si * 125}" y="14" width="10" height="10" rx="2" fill="${colors[si % colors.length]}"/>
         <text x="${padL + si * 125 + 14}" y="23" fill="#94a3b8" font-size="11">${escapeHtml(ds.name)}</text>`,
    )
    .join('');

  return `<div class="chart-card">
    <div class="chart-title">${escapeHtml(title)}</div>
    <svg viewBox="0 0 ${width} ${height}" class="chart-svg">${legend}${gridLines}${bars}</svg>
  </div>`;
}

export function renderHtml(report) {
  const { meta, summary, runs } = report;
  const models = meta.models;
  const scenarioIds = [...new Set(runs.map((r) => r.caseId))];

  const chartAccuracy = svgBarChart({
    title: 'Accuracy: Recall vs Clean-Trap Pass (%)',
    series: {
      labels: summary.map((s) => s.model),
      datasets: [
        { name: 'Recall %', values: summary.map((s) => s.recallPct) },
        { name: 'Clean Pass %', values: summary.map((s) => s.cleanPassPct) },
      ],
    },
    maxVal: 100,
    unit: '%',
    colors: ['#38bdf8', '#34d399'],
  });

  const maxNoise = Math.max(1, ...summary.flatMap((s) => [s.falsePositives, s.extraFindings, s.truncatedCount]));
  const chartNoise = svgBarChart({
    title: 'Noise & Truncations (count, lower is better)',
    series: {
      labels: summary.map((s) => s.model),
      datasets: [
        { name: 'False Positives', values: summary.map((s) => s.falsePositives) },
        { name: 'Extra Noise', values: summary.map((s) => s.extraFindings) },
        { name: 'Truncated', values: summary.map((s) => s.truncatedCount) },
      ],
    },
    maxVal: maxNoise,
    unit: '',
    colors: ['#f87171', '#fbbf24', '#a78bfa'],
  });

  const maxLatency = Math.max(1, ...summary.map((s) => Number((s.avgLatencyMs / 1000).toFixed(1))));
  const chartLatency = svgBarChart({
    title: 'Avg Latency per PR (seconds)',
    series: {
      labels: summary.map((s) => s.model),
      datasets: [{ name: 'Avg Latency (s)', values: summary.map((s) => Number((s.avgLatencyMs / 1000).toFixed(1))) }],
    },
    maxVal: Math.ceil(maxLatency * 1.2),
    unit: 's',
    colors: ['#818cf8'],
  });

  const maxCost = Math.max(0.001, ...summary.map((s) => s.totalCostUsd));
  const chartCost = svgBarChart({
    title: 'Total Run Cost (USD)',
    series: {
      labels: summary.map((s) => s.model),
      datasets: [{ name: 'Total Cost ($)', values: summary.map((s) => Number(s.totalCostUsd.toFixed(4))) }],
    },
    maxVal: maxCost * 1.25,
    unit: '$',
    colors: ['#2dd4bf'],
  });

  const matrixRows = scenarioIds
    .map((id) => {
      const sample = runs.find((r) => r.caseId === id);
      const cells = models
        .map((m) => {
          const r = runs.find((x) => x.caseId === id && x.model === m);
          let cls = 'badge-neutral';
          if (r?.error || r?.incomplete) cls = 'badge-red';
          else if (r?.isCleanTrap) cls = r.falsePositiveCount === 0 ? 'badge-green' : 'badge-red';
          else if (r) cls = r.caughtCount === r.expectedCount ? (r.extraCount ? 'badge-amber' : 'badge-green') : 'badge-red';
          return `<td><span class="badge ${cls}">${escapeHtml(cellLabel(r))}</span></td>`;
        })
        .join('');
      return `<tr>
        <td><code>${escapeHtml(id)}</code><div class="sub">${escapeHtml(sample.title)}</div></td>
        <td><span class="pill">${escapeHtml(sample.group)}</span></td>
        <td>${escapeHtml(sample.tier)}</td>
        ${cells}
      </tr>`;
    })
    .join('');

  const embeddedJson = JSON.stringify(report).replaceAll('<', '\\u003c');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ai-review Benchmark — ${escapeHtml(meta.gitSha)}</title>
  <style>
    :root { color-scheme: dark; --bg: #0b1120; --card: #111827; --border: #1f2937; --text: #e2e8f0; --muted: #94a3b8; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 24px; line-height: 1.45; }
    .wrap { max-width: 1200px; margin: 0 auto; }
    h1 { margin: 0 0 6px; font-size: 22px; }
    .meta { color: var(--muted); font-size: 13px; margin-bottom: 20px; }
    .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; margin-bottom: 20px; }
    .card, .chart-card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
    .card h3 { margin: 0 0 10px; font-size: 15px; color: #38bdf8; }
    .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
    .kpi .v { font-size: 19px; font-weight: 700; }
    .kpi .k { font-size: 11px; color: var(--muted); }
    .charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 14px; margin-bottom: 22px; }
    .chart-title { font-size: 13px; font-weight: 600; color: #cbd5e1; margin-bottom: 6px; }
    .chart-svg { width: 100%; height: auto; display: block; }
    table { width: 100%; border-collapse: collapse; background: var(--card); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; margin-bottom: 22px; }
    th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--border); font-size: 13px; vertical-align: top; }
    th { background: #0f172a; color: #cbd5e1; font-weight: 600; }
    .sub { color: var(--muted); font-size: 12px; margin-top: 2px; }
    .pill { background: #1e293b; color: #cbd5e1; padding: 2px 8px; border-radius: 999px; font-size: 11px; }
    .badge { display: inline-block; padding: 3px 8px; border-radius: 6px; font-size: 12px; font-weight: 600; }
    .badge-green { background: rgba(16, 185, 129, 0.16); color: #34d399; }
    .badge-amber { background: rgba(245, 158, 11, 0.16); color: #fbbf24; }
    .badge-red { background: rgba(239, 68, 68, 0.16); color: #f87171; }
    .badge-neutral { background: #1e293b; color: #94a3b8; }
    .filters { display: flex; gap: 10px; align-items: center; margin-bottom: 12px; flex-wrap: wrap; }
    select, button { background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; font-size: 13px; cursor: pointer; }
    .run-box { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 14px; margin-bottom: 10px; }
    .run-head { display: flex; justify-content: space-between; gap: 12px; margin-bottom: 8px; font-size: 13px; }
    .item { padding: 8px 10px; border-left: 3px solid #334155; margin-top: 6px; background: #0f172a; border-radius: 0 6px 6px 0; font-size: 13px; }
    .item.caught { border-color: #34d399; }
    .item.missed { border-color: #f87171; }
    .item.fp { border-color: #f87171; }
    .item.extra { border-color: #fbbf24; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #7dd3fc; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>ai-review Benchmark Scorecard</h1>
    <div class="meta">Branch <code>${escapeHtml(meta.branch)}</code> @ <code>${escapeHtml(meta.gitSha)}</code> · Effort: <code>${escapeHtml(meta.effort)}</code> · Scenarios: ${meta.casesCount} · ${escapeHtml(meta.generatedAt)}</div>

    <div class="cards">
      ${summary
        .map(
          (s) => `<div class="card">
            <h3>${escapeHtml(s.model)}</h3>
            <div class="kpis">
              <div class="kpi"><div class="v">${s.recallPct}%</div><div class="k">Recall (${s.caughtBugs}/${s.expectedBugs})</div></div>
              <div class="kpi"><div class="v">${s.cleanPassPct}%</div><div class="k">Clean (${s.cleanPassed}/${s.cleanCases})</div></div>
              <div class="kpi"><div class="v">${s.falsePositives} / ${s.extraFindings}</div><div class="k">FP / Extra</div></div>
              <div class="kpi"><div class="v">$${s.totalCostUsd.toFixed(4)}</div><div class="k">Total Cost</div></div>
              <div class="kpi"><div class="v">${(s.avgLatencyMs / 1000).toFixed(1)}s</div><div class="k">Avg Latency</div></div>
              <div class="kpi"><div class="v">${s.truncatedCount}</div><div class="k">Truncated</div></div>
            </div>
          </div>`,
        )
        .join('')}
    </div>

    <div class="charts">
      ${chartAccuracy}
      ${chartNoise}
      ${chartLatency}
      ${chartCost}
    </div>

    <h2>Scenario Matrix</h2>
    <table>
      <thead><tr><th>Scenario</th><th>Group</th><th>Tier</th>${models.map((m) => `<th>${escapeHtml(m)}</th>`).join('')}</tr></thead>
      <tbody>${matrixRows}</tbody>
    </table>

    <h2>Findings Inspector</h2>
    <div class="filters">
      <label>Model: <select id="modelFilter"><option value="all">All models</option>${models.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('')}</select></label>
      <label>Show: <select id="issueFilter"><option value="all">All runs</option><option value="issues">Misses, FPs, or Errors only</option></select></label>
    </div>
    <div id="inspector"></div>
  </div>

  <script id="bench-data" type="application/json">${embeddedJson}</script>
  <script>
    const data = JSON.parse(document.getElementById('bench-data').textContent);
    const esc = (s) => String(s ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
    const modelSel = document.getElementById('modelFilter');
    const issueSel = document.getElementById('issueFilter');
    const out = document.getElementById('inspector');

    function render() {
      const m = modelSel.value;
      const onlyIssues = issueSel.value === 'issues';
      const filtered = data.runs.filter((r) => {
        if (m !== 'all' && r.model !== m) return false;
        if (onlyIssues && r.missedCount === 0 && r.falsePositiveCount === 0 && r.extraCount === 0 && !r.error && !r.incomplete) return false;
        return true;
      });
      out.innerHTML = filtered.map((r) => {
        const items = [];
        if (r.error) items.push('<div class="item missed"><b>ERROR:</b> ' + esc(r.error) + '</div>');
        for (const c of r.caught) {
          for (const f of c.findings) {
            items.push('<div class="item caught"><b>CAUGHT [' + esc(f.severity) + ']</b> <code>' + esc(f.file) + ':' + f.start_line + '</code> — ' + esc(f.title) + '<div class="sub">' + esc(f.rationale) + '</div></div>');
          }
        }
        for (const ms of r.missed) {
          items.push('<div class="item missed"><b>MISSED</b> <code>' + esc(ms.file) + ':' + ms.lineStart + '</code> — ' + esc(ms.description) + '</div>');
        }
        for (const fp of r.falsePositives) {
          items.push('<div class="item fp"><b>FALSE POSITIVE [' + esc(fp.severity) + ']</b> <code>' + esc(fp.file) + ':' + fp.start_line + '</code> — ' + esc(fp.title) + '<div class="sub">' + esc(fp.rationale) + '</div></div>');
        }
        for (const ex of r.extraFindings) {
          items.push('<div class="item extra"><b>EXTRA [' + esc(ex.severity) + ']</b> <code>' + esc(ex.file) + ':' + ex.start_line + '</code> — ' + esc(ex.title) + '<div class="sub">' + esc(ex.rationale) + '</div></div>');
        }
        if (!items.length) items.push('<div class="sub">Clean pass (0 findings).</div>');
        return '<div class="run-box"><div class="run-head"><div><code>' + esc(r.caseId) + '</code> · <b>' + esc(r.model) + '</b></div><div class="sub">' + (r.latencyMs / 1000).toFixed(1) + 's · $' + r.costUsd.toFixed(4) + ' · finish=' + esc(r.finishReason) + (r.truncated ? ' · TRUNCATED' : '') + '</div></div>' + items.join('') + '</div>';
      }).join('');
    }
    modelSel.addEventListener('change', render);
    issueSel.addEventListener('change', render);
    render();
  </script>
</body>
</html>`;
}
