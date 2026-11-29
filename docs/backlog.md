# Backlog

Known gaps, in rough priority order. Each entry says what is wrong, how it was
observed, and what "done" looks like — so a later session does not have to
rediscover the reasoning.

---

## 1. `init` ignores `core.hooksPath`

**Status:** bug, proven.
**Evidence:** libretto and signal-tui both set `core.hooksPath = .githooks`. `ai-review init` wrote
`.git/hooks/pre-push`, which git never executes in that repo — the hook was silently
dead until it was copied to `.githooks/pre-push` by hand.
**Done:** `installHooks()` reads `git config --get core.hooksPath` first and writes
there; the log line names the directory it used. If the directory is tracked, say so
(the hook becomes part of the repo, which is the better outcome).

## 2. `init` should finish the job

**Status:** partially exists — `init` already writes `.ai-review.yml`,
`.github/workflows/ai-review.yml` (unless `--no-workflow`), the `.gitignore` block and
the hook. What it does not do:

- `init --secret` — when `gh` is authenticated, run
  `gh secret set DEEPSEEK_API_KEY` (reads the value from `~/.config/ai-review/env`);
  otherwise print the exact UI path plus the command. The secret is the only step that
  cannot be done by writing a file.
- `init --commit` — `git add` the three files and commit with a conventional message,
  so a new repo is done in one command.
- `init --dry-run` — print what would be written.

**Done:** `npx @dandrok/ai-review init` on an empty repo leaves one uncommitted commit
and one missing secret, and prints exactly what to do about the secret.

## 3. README drift

**Status:** open.
**Known:** `core.hooksPath` behaviour is undocumented. `--static-only` does not write
`.ai-review/last.json` (only a full run does) and that is not stated.
**Done:** every config key in `src/config.ts` appears in the README config block, and
each CLI behaviour that writes or does not write an artifact is stated once.

## 4. Secrets gate depends on npm

**Status:** open, design decision needed.
**Evidence:** the pre-push hook shells out to `npx`. When npm is unreachable it prints
"could not run — not blocking" and exits 0, so the gate silently no-ops in exactly the
case it exists for. Two review rounds flagged this from opposite directions.
**Decision:** deterministic gates fail **closed**; judgements never block. So the fix is
not to block on `npx` failing, it is to remove the dependency: a `git diff | grep -E`
fallback (AKIA, BEGIN PRIVATE KEY, ghp_, sk-) that always runs, with the tool's patterns
as an optional upgrade.
**Done:** the hook blocks on a key match with no network and no npm.

## 5. Pre-push scans `HEAD`, not the pushed refs

**Status:** open.
**Evidence:** the hook runs `review --base origin/main`, i.e. `HEAD`. The pre-push
protocol hands the local and remote SHAs of each pushed ref on stdin; `git push origin
otherbranch` while checked out elsewhere scans the wrong tree.
**Done:** parse stdin, scan the pushed range (or one scan per ref), and skip when every
line is a delete.

## 6. Accepted-risk memory

**Status:** open, highest value for signal-to-noise.
**Evidence:** the tool is stateless, so a decision that was made and accepted is
re-derived every run. `@latest` was raised as a finding three rounds in a row after
being consciously accepted.
**Done:** `.ai-review/accept.yml` listing finding ids with a one-line reason, filtered
before posting, and named in the summary ("2 accepted, not shown").

## 7. One review per push

**Status:** open.
**Evidence:** libretto PR #63: 8 pushes produced 8 reviews and 22 inline comments on a
3-file diff, most of them outdated after the next push.
**Done:** either one sticky summary comment updated in place per push, or skip findings
whose id was already commented on the PR. Inline comments only for findings that are new
since the last review.

## 8. Ship `fail_on: never` as the default

**Status:** open, follows from decisions #1 and #7.
**Evidence:** `DEFAULTS.fail_on` and the config `init` writes both say `critical`, while
every adopted repo ends up setting `never` by hand.
**Done:** the generated config defaults to `never` with a comment explaining what would
justify turning it on.

## 9. Packs as a portable agent skill

**Status:** open, follows from decision #6.
**Evidence:** the packs are the only non-replaceable part, and they are currently only
reachable through this CLI.
**Done:** a `skill/` bundle (SKILL.md + the four packs) that Claude Code / Codex /
Antigravity can load directly, generated from `packs/` so there is one source of truth.

## 10. Deferred from the tool's own reviews

- Post the review from a job that does not execute the package (raises the bar for a
  compromised release; needs an artifact hand-off between jobs).
- Pin the version in CI instead of `@latest` (one line, accepted risk for now).
- Harden `templates/review.yml` with SHA-pinned actions, `ubuntu-24.04`,
  `persist-credentials: false`, and a same-repo PR guard (fork PRs currently fail red
  when `DEEPSEEK_API_KEY` is absent because `run.ts` throws on missing key).
- Pin `AI_REVIEW_BASE_URL` in `templates/review.yml` (and ignore `AI_REVIEW_BASE_URL` from
  PR-controlled `.env`/`.env.local` in CI) so a PR cannot exfiltrate `DEEPSEEK_API_KEY`.

## 11. Publish the Docker image to GHCR

**Status:** maybe. Not scheduled, and deliberately not a yes.
**Why it is not done:** the Docker lane currently needs `git clone` + `docker build`, so it
only helps someone who already has this repo. `ghcr.io/dandrok/ai-review` would reduce
that to one `docker run`, which is the difference between a lane and a real install path.
But while the only user builds from a clone, a registry buys nothing and adds something to
keep in sync: a tag per release, plus a `latest` that can silently point at an old build.
**Why it is not simply deleted either:** the Docker lane is the only path for a machine
with no Node, and the Dockerfile now builds from `src/` instead of a committed `dist/`,
so it is correct rather than merely present.
**Done (if it ever matters):** `release.yml` pushes `ghcr.io/dandrok/ai-review:<tag>` and
`:latest` using the existing `GITHUB_TOKEN` with `permissions: packages: write` — no PAT,
no new secret — plus a `workflow_dispatch` trigger so the first push happens in CI and
never needs a laptop login. Package visibility must then be flipped to public by hand, or
an unauthenticated `docker run` fails for strangers.

## 12. `detectGh()` sends the merge commit SHA instead of PR `head.sha`

**Status:** done (`fix/pr-head-sha-and-context-budget`).
**Evidence:** On `pull_request` events, GitHub sets `GITHUB_SHA` to the synthetic merge
commit rather than the PR head commit. `detectGh()` previously only read `GITHUB_EVENT_PATH`
when `!pr`, returning `sha: process.env.GITHUB_SHA` for inline review requests.
**Done:** `detectGh()` always inspects `GITHUB_EVENT_PATH` and prefers
`event?.pull_request?.head?.sha` over `process.env.GITHUB_SHA`. *(Remaining in `#10`:
checkout `ref: ${{ github.event.pull_request.head.sha }}` in `templates/review.yml`.)*

## 13. Smart context packing instead of blindly raising `budget_chars`

**Status:** partial (`fix/pr-head-sha-and-context-budget` shipped phase 1; callee resolution open).
**Evidence:** `buildContext()` on `signal-tui` (`feat/input-editing`, 24-file diff, 74k diff chars)
hit `60014/60000` chars before packing all changed files or any `callers` (`budget exhausted`).
**Shipped (phase 1):**
- Skip `file.isNew` from `file` context blocks (already present in full in the diff).
- Rank modified `src/**` files above test files when packing `file` blocks.
- Fix `grepSymbols()` placing `--` before `-e` (which silently broke `callers` on every run),
  include new files in `touchedSymbols()`, and reserve `callersReserve` (`>= MIN_USEFUL`) so
  `callers` is not starved by modified files.
**Remaining (phase 2):**
- Resolve direct relative imported callees outside the diff (`./`, `../` imports like
  `src/domain/display.ts` called by `src/domain/rows/input.ts`) into a dedicated reserved
  budget block.

## 14. Control-flow self-check for single-pass `deepseek-flash` reviews

**Status:** partial (`fix/pr-head-sha-and-context-budget` tightened `DISCIPLINE`; benchmark open).
**Evidence:** All 3 findings produced by `v0.2.2` on `signal-tui` were false positives
caused by misreading control flow and loop invariants on files in context (`useRootState.ts`,
`App.tsx`, `input.ts`).
**Shipped:** `DISCIPLINE` in `src/prompt.ts` now requires tracing early `return`s, ref vs.
closure reads, and index clamps before reporting.
**Remaining:** Benchmark `deepseek-flash` against higher-reasoning DeepSeek models on the
saved `signal-tui` diff as a regression fixture.

## 15. Never silently disable thinking (`effort = 'none'`) on `finish_reason=length`

**Status:** bug, proven — **highest priority** (`src/llm.ts`, `src/run.ts`, `src/config.ts`).
**Evidence:** On `signal-tui` PR #86 (`24 file(s) changed`, `v0.2.4`, Actions run `46300277307`),
Attempt 1 (`deepseek-flash`, `effort: high`, `max_output_tokens: 16_000`) exhausted its completion
budget mid-reasoning (`reasoning=58319 chars, completion_tokens=16000, finish_reason=length`).
`callModel()` then retried with `effort = 'none'` (`thinking: { type: 'disabled' }`), posting
4 false positives in 7.9s. Because `findings.length > 0`, `run.ts` kept `incomplete = false` and
hid the fallback entirely.
**Done:**
- Raise `max_output_tokens` for reasoning efforts (e.g. `16_000` -> `32_000`).
- Fall back `high` -> `low` (keeping thinking enabled), **never** silently to `'none'`.
- Carry degraded/fallback status in `CallResult` and `run.ts` whenever Attempt 1 hit
  `finish_reason=length` even if a fallback returned findings.

## 16. Cohesive module-bucket sharding for large PRs (not blind 1-file isolation)

**Status:** open, design aligned (`src/run.ts`, `src/diff.ts`, `src/context.ts`).
**Evidence:** Small 1–6 file PRs finish reasoning inside `16_000` tokens on Attempt 1; 24-file PRs
overflow reasoning and dilute attention on `deepseek-flash`. Pure 1-file-per-call is counterproductive:
reviewing `emoji.ts` without `text-input.ts` or `reduce-emoji.ts` without `emoji-completion.ts`
worsens cross-file hallucinations and misses caller/callee bugs.
**Done:**
- Keep small diffs (`<= ~6` files and `<= ~20k` diff chars) as a single call.
- Shard larger diffs into ~3–5 cohesive directory/layer buckets (isolating test files into their
  own bucket), reusing the stable system prompt + packs prefix cache across buckets and merging
  through `groundFindings` + `dedupFindings`.

## 17. Bounded read-only repo tools (`read_file`, `grep`) + PR #86 benchmark

**Status:** open, design aligned (`src/llm.ts`, `src/git.ts`, `src/run.ts`).
**Evidence:** On `signal-tui` PR #86, `v0.2.4` produced 4/4 false positives (`emoji.ts` `Tab`/`Esc`,
`emoji-strip.ts`, `reduce-emoji.ts`, `App.tsx`) while CodeRabbit caught 3 real defects — including
an outside-diff bug in `PromptBar.tsx:100` (`HINTS.edit` active during completion) and a cross-file
cursor edge case in `reduce-emoji.ts` ↔ `emoji-completion.ts`. Increasing `budget_chars` blindly
would feed `deepseek-flash` more noise and still miss unguessed outside-diff files.
**Done:**
- Add a capped read-only tool loop (`read_file(path, start, end)`, `grep(pattern)`, ~4–5 rounds
  per bucket, zero new dependencies) so `deepseek-flash` verifies imported callees and outside-diff
  callers before emitting a finding.
- Benchmark `deepseek-flash` (with `#15`–`#17`) vs `deepseek-v4-pro` on the saved `signal-tui`
  PR #86 range (`104ac3b..d6b4a7c`) as the acceptance bar: 0 of the 4 old false positives and catch
  CodeRabbit's real cross-file/outside-diff bugs before considering a default model upgrade.
