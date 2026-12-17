# PR Review Agent

Automated pull request code reviewer powered by Claude. When a PR is opened or updated,
the agent fetches the diff and relevant file context from your VCS, sends it to Claude,
and posts a structured review comment directly on the PR.

**Current VCS support:** Bitbucket; Azure DevOps — experimental/WIP; GitHub — experimental (same-repo PRs via GitHub Actions). GitLab planned.

### What it does

- Reviews PR diffs and posts structured comments (summary, findings, verdict score)
- Skips duplicate reviews (commit hash dedup)
- Produces delta reviews when new commits are pushed
- Responds to developer questions on previous reviews
- Supports per-repo review instructions (`.agent-review-instructions.md`)

### What it does not

- Does not check out code — everything via VCS API
- Does not approve or merge PRs — comment only
- Does not store PR data — stateless, one run = one review
- Does not replace human reviewers — opinionated aid, not a gatekeeper

---

## Prerequisites

Install these before anything else:

### 1. Node.js (v22) via NVM (recommended)

Using NVM lets you match the exact Node version this project requires.

**Windows** — install [nvm-windows](https://github.com/coreybutler/nvm-windows/releases)
(download `nvm-setup.exe`), then in a new terminal:

```bash
nvm install 22
nvm use 22
```

**macOS/Linux** — install [nvm](https://github.com/nvm-sh/nvm), then:

```bash
nvm install 22
nvm use 22
```

The repo includes a `.nvmrc` file pinned to Node 22, so you can also just run:

```bash
nvm use       # reads .nvmrc automatically
```

Alternatively, with [mise](https://mise.jdx.dev/) installed and activated, run
these commands from the cloned repository:

```bash
mise trust
mise install
```

The repository's `mise.toml` selects Node 22, matching `.nvmrc` and CI.
Node includes npm; no separate package manager installation is needed.

Verify:
```bash
node --version   # should print v22.x.x
npm --version    # should print 10.x or higher
```

### 2. A Bitbucket API Token

> **Note:** Bitbucket App Passwords were deprecated in September 2025 and replaced
> by Atlassian API Tokens.

Create a scoped API token:

1. Go to [id.atlassian.com](https://id.atlassian.com) → **Security** → **Create and manage API tokens**
2. Click **Create API token with scopes**
3. Give it a name (e.g. `pr-review-agent`) and set an expiry
4. Select **Bitbucket** as the app
5. Select these scopes:
   - `read:repository:bitbucket` — read diffs, source files, commits
   - `read:pullrequest:bitbucket` — read PR metadata and comments
   - `write:pullrequest:bitbucket` — post review comments
6. Confirm and copy the token (starts with `ATATT3x...`)

Authentication uses **HTTP Basic Auth** with your Atlassian account email as the
username and the API token as the password. You'll need both `BITBUCKET_USERNAME`
(your email) and `BITBUCKET_TOKEN` in your `.env`.

### 3. An Anthropic API Key

Get one at [console.anthropic.com](https://console.anthropic.com).

> **Important:** The Anthropic API is billed separately from a Claude.ai / Claude Code
> subscription. You need to add credits at
> [console.anthropic.com/settings/billing](https://console.anthropic.com/settings/billing)
> for API calls to work.

---

## Setup

### 1. Clone the repo

```bash
git clone <this-repo-url>
cd pr-review-agent
```

### 2. Install dependencies

```bash
npm install
```

This installs:

| Package | Purpose |
|---------|---------|
| `tsx` | Runs TypeScript directly without a separate compile step |
| `@anthropic-ai/sdk` | Official Anthropic client for calling Claude |
| `axios` | HTTP client for Bitbucket REST API calls |
| `commander` | CLI argument parsing |
| `dotenv` | Loads `.env` file into `process.env` |
| `typescript` | TypeScript compiler (dev dependency) |
| `@types/node` | Node.js type definitions (dev dependency) |

### 3. Configure environment variables

```bash
cp .env.example .env
```

Open `.env` and fill in your values:

```env
# VCS provider — 'bitbucket' (production); 'azure' and 'github' (experimental); 'gitlab' is not implemented (exits 1)
VCS_PROVIDER=bitbucket

# Bitbucket Cloud only — Server/DC uses a different (v1) REST API and is not supported
BITBUCKET_BASE_URL=https://api.bitbucket.org/2.0
BITBUCKET_WORKSPACE=your-workspace-slug
BITBUCKET_USERNAME=your-atlassian-email@company.com
BITBUCKET_TOKEN=ATATT3x...

# Anthropic
ANTHROPIC_API_KEY=sk-ant-...
REVIEW_MODEL=claude-haiku-4-5-20251001

# Agent identity (defaults to BITBUCKET_USERNAME, then 'Claude')
# AGENT_IDENTITY=

# Context limits (optional — these are the defaults)
MAX_CONTEXT_FILES=20
MAX_FILE_LINES=500
```

> **.env is gitignored.** Never commit it. Never hardcode secrets in source files.

---

## How It Works

The agent sends Claude **two things** for every review:

1. **The filtered diff** — all changed hunks across all files in the PR, with lock files
   stripped out (size thresholds are also checked against the filtered diff — excluded
   files don't count toward `MIN_/MAX_CHANGED_FILES/LINES`, and a PR with no reviewable
   changes after exclusions is skipped)
2. **Full file content** — for up to `MAX_CONTEXT_FILES` changed files (default: 20),
   fetched from the source branch. This gives Claude surrounding context beyond just
   the changed lines.

The context fetcher is selective about which files get full content:
- **Excluded:** lockfiles, `.min.js`, `.map`, snapshots, migrations, generated files
- **Skipped:** files over `MAX_FILE_LINES` (default: 500) unless they have high churn
  (>30% of lines changed)
- **Prioritized:** high-churn files are fetched first since they benefit most from
  full context

### Judge Model (on by default)

The judge runs by default (`JUDGE_MODEL=claude-sonnet-5`; set it empty to disable). The review output goes through a second validation pass before
posting. The judge model receives the diff + the candidate findings and classifies each one
against the actual code (MEDIUM/HIGH with quoted evidence, LOW more briefly). Invalid or
fabricated findings are dropped. The agent then renders the final comment from the kept
findings and the judge's Merge Confidence score.

This is the **generator-verifier** pattern: the reviewer proposes candidate findings and the
judge filters them. The judge never adds findings, so the reviewer model sets the recall
ceiling; choose each model per repo and budget (see [docs/context/prompt/judge.md](docs/context/prompt/judge.md)).

### OpenRouter (optional model backend)

Off by default. Set `LLM_PROVIDER=openrouter` and `OPENROUTER_API_KEY` (or reuse the `ANTHROPIC_API_KEY` slot — it's used as a fallback, with a warning) to route the reviewer and judge through
[OpenRouter](https://openrouter.ai), e.g. to use cheaper non-Anthropic models on small repos. `REVIEW_MODEL` and `JUDGE_MODEL` then take OpenRouter slugs
(`anthropic/claude-sonnet-5`, `openai/gpt-…`), and reviewer and judge can be different vendors.

- Prompts stay Claude-tuned; structured-output reliability varies per routed model, so pick models that list `response_format`/`structured_outputs` in OpenRouter's `supported_parameters`.
- Real per-call USD cost is taken from OpenRouter and logged.
- Non-Claude slugs take their context window from OpenRouter's public model list (one request per run, only for models the agent doesn't map), else a 200K fallback with a startup warning; `MODEL_CONTEXT_TOKENS` overrides it.
- ReviewBench defaults to Anthropic and is unchanged unless you set these env vars.

Details: [docs/context/llm/structured-output.md](docs/context/llm/structured-output.md), vars in [docs/reference/env-vars.md](docs/reference/env-vars.md).

### Re-reviews and Delta Logic

On re-reviews (PR updated after a previous review), the agent sends its **most recent**
review comment and **all developer replies** across all previous reviews, plus a
**"Changes Since Your Last Review"** section — the diff *since the last-reviewed commit* — so
Claude sees exactly which lines are new or fixed rather than inferring changes from the
previous review's prose (the full PR diff is still included for context). Claude produces
a **delta review** focused on new code only — previous findings are briefly referenced in
the Summary ("still open" or "fixed") but not re-listed in Findings or Unresolved Questions.

On Bitbucket, when the author merges the target branch into the PR, that section would hold
everything the target gained. The agent compares the PR diff as of the last-reviewed commit
with the one as of the new head (both fetched pinned to those commits) and keeps only files
whose diff changed, compared exactly, so a PR file
the target also changed is always re-reviewed (if that finds nothing new and nothing resolved,
no confirmation is posted). A merge that touches no PR file posts nothing (`DEDUP_SKIP`, or
answers a pending reply). `ENABLE_TARGET_MERGE_CHECK=false` turns this off.

If developers have replied to the previous review with explanations (e.g. "this is handled
in a different PR" or "the API contract guarantees X"), the agent includes those replies in
context. The prompt instructs Claude to treat developer replies as authoritative about
codebase state outside the diff.

If the new commits contain only cosmetic changes (typos, formatting, renames) with no
new or resolved findings, Claude sets `no_change` (rendered as the `NO_CHANGE` sentinel); no review is posted, but the run still answers a pending developer reply via `CHECK_REPLIES`.

### Commit Hash Deduplication

Every review comment includes a footer with the source commit hash:

```
*Reviewed by Claude (claude-haiku-4-5-20251001) | Prompt: repo | Review #2 | Commit: a1b2c3d4e5f6 | Build: 919a10b*
```

`Commit:` is the PR source commit used for dedup; `Build:` is the commit of the agent
itself that posted the comment (resolved via `git rev-parse` in the agent's checkout at
run time, with a `-dirty` suffix for uncommitted local builds).

On re-trigger, the agent compares this hash against the current PR source commit. If
they match (no new code pushed), it **skips the review API call entirely** — saving
time and tokens.

The footer only moves when a review is posted, so a head that was checked without a post
(no new findings, `NO_CHANGE`, a reply) would be re-reviewed on every later event. Each
such run reports `checked_commit` in its usage record; CI can store it per PR and pass it
back as `LAST_CHECKED_COMMIT`, and a run on that same head is then treated like a footer
match. Without it, behaviour is unchanged. See
[skip-logic.md §8](docs/context/review/skip-logic.md) for the mark rule and the CI contract.

### Comment Reply Handling

When the commit hasn't changed but a developer has replied to the review comment with
a question (e.g. "Why is this HIGH severity?" or "This is intentional, does that change
your assessment?"), the agent detects the unanswered reply and sends it to Claude with
the diff and original review. Claude's response is posted as a **threaded reply** under
the relevant comment.

Replies use timestamp-based deduplication — if the agent has already responded, it won't
re-answer the same question on subsequent triggers.

See [docs/architecture/context-strategy.md](docs/architecture/context-strategy.md) for
the full payload format, skip logic, and exclusion rules.

---

## Running

### From source (development)

```bash
npm run dev -- \
  --repo-slug your-repo \
  --pr-id 42
```

### From the bundle (production — no npm install needed)

The repo includes a pre-built single-file bundle at `dist/pr-review-agent.cjs`.
It has all dependencies baked in — only Node.js 22+ is required.

```bash
node dist/pr-review-agent.cjs \
  --repo-slug your-repo \
  --pr-id 42
```

Within ~30 seconds a review comment should appear on the PR in Bitbucket.

### Rebuilding the bundle

After making source changes, rebuild with:

```bash
npm run bundle
```

---

## Versioning & Releases

The bundle is committed to the repo, so any git ref serves a downloadable build via
`raw.githubusercontent.com` — the ref **is** the version selector. No release infra required.

| Want | URL |
|------|-----|
| Latest on `main` | `https://raw.githubusercontent.com/<owner>/<repo>/main/dist/pr-review-agent.cjs` |
| A pinned version | `https://raw.githubusercontent.com/<owner>/<repo>/v0.0.3/dist/pr-review-agent.cjs` |
| An exact build | `https://raw.githubusercontent.com/<owner>/<repo>/<commit-sha>/dist/pr-review-agent.cjs` |

Pin production Jenkins to a **tag** (immutable content, no CDN lag); use `main` only for a
bleeding-edge test job. Parameterize the ref as a Jenkins job parameter (`AGENT_REF`) to A/B builds.
Every review footer ends with `Build: <hash>` — put that commit in the URL to fetch the exact
bundle that produced any given comment.

### Cutting a version

```bash
npm version patch        # bumps package.json, rebuilds+stages the bundle, commits, tags v0.0.4
git push --follow-tags   # the vX.Y.Z raw URL now serves that exact build
```

The `version` lifecycle script (`npm run bundle && git add dist/pr-review-agent.cjs`) guarantees
the tagged bundle embeds the matching version — `agent_version` in `results.jsonl` and the footer
always agree with the tag. Requires a clean working tree.

### CI

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs typecheck, the test suite, and a
bundle build on every push to `main` and every PR — the gate that keeps `main` releasable.

---

## CLI Flags

| Flag | Required | Description |
|------|----------|-------------|
| `--pr-id <id>` | **Yes**\* | Pull request ID to review |
| `--repo-slug <slug>` | **Yes** (Bitbucket, Azure, GitHub) | Repository slug (Azure: repo name or GUID; GitHub: repo name) |
| `--workspace <workspace>` | No | Workspace / org / owner of the selected provider: overrides `BITBUCKET_WORKSPACE`, `AZURE_ORG` or `GITHUB_OWNER` |
| `--project <name>` | No | From 0.0.54. Azure DevOps project (overrides `AZURE_PROJECT`); ignored by other providers. An empty value falls back to the env; write it as `--project=`, because an unquoted empty value swallows the next argument. A bundle without this flag exits 1 on it |
| `--vcs <provider>` | No | `bitbucket` \| `azure` (WIP) \| `github` (experimental) — overrides `VCS_PROVIDER` env var (default: `bitbucket`). `gitlab` is not implemented: from 0.0.46 it exits 1 at startup with one error line |
| `--vcs-base-url <url>` | No | From 0.0.54. API base URL of the selected provider: overrides `BITBUCKET_BASE_URL`, `AZURE_BASE_URL` or `GITHUB_BASE_URL`. An empty value falls back to the env, then the default; write it as `--vcs-base-url=`, because an unquoted empty value swallows the next argument. A bundle without this flag exits 1 on it |
| `--dry-run` | No | Print the review to stdout instead of posting to the PR |
| `--force [mode]` | No | Bypass dedup. Bare or `re-review`: keep prior context; `clean`: drop prior context; an empty value (`--force=`) means not forced |
| `--log-usage [bool]` | No | Log usage record to `results.jsonl` (default: `true`, use `--log-usage false` to disable). See [docs/reference/usage-logging.md](docs/reference/usage-logging.md) for schema. |
| `--usage-record-file <path>` | No | From 0.0.54. Also writes this run's usage record alone to `<path>`, overwritten each run; `results.jsonl` is still appended, and `--log-usage false` writes neither (overrides `USAGE_RECORD_FILE`). An empty value falls back to the env; write it as `--usage-record-file=`, because an unquoted empty value swallows the next argument (`--usage-record-file --dry-run` names the file `--dry-run` and the run posts). A bundle without this flag exits 1 on it |
| `--prompt <path>` | No | Path to a local prompt file (overrides repo `.agent-review-instructions.md`) |
| `--validate-prompt` | No | Validate prompt and exit — local via `--prompt`, or repo via `--pr-id` |
| `--model <id>` | No | Reviewer model ID (overrides `REVIEW_MODEL` env var) |
| `--judge-model <id>` | No | Judge model ID (overrides `JUDGE_MODEL` env var) |
| `--reply-model <id>` | No | Model ID for developer replies (overrides `REPLY_MODEL`; empty = reviewer model) |
| `--min-changed-files <n>` | No | Skip review if PR has fewer reviewable files (overrides `MIN_CHANGED_FILES`) |
| `--max-changed-files <n>` | No | Skip review if PR has more reviewable files (overrides `MAX_CHANGED_FILES`) |
| `--min-changed-lines <n>` | No | Skip review if PR has fewer reviewable lines (overrides `MIN_CHANGED_LINES`) |
| `--max-changed-lines <n>` | No | Skip review if PR has more reviewable lines (overrides `MAX_CHANGED_LINES`) |
| `--skip-source-branches=<list>` | No | Comma list of source-branch globs to skip (overrides `SKIP_SOURCE_BRANCHES`). An empty value turns the check off |
| `--skip-target-branches=<list>` | No | Comma list of target-branch globs to skip (overrides `SKIP_TARGET_BRANCHES`). `--skip-target-branches=` turns the default `main,master` skip off |
| `--only-target-branches=<list>` | No | Review only PRs into these target globs (overrides `ONLY_TARGET_BRANCHES`). Main-only repo: `--skip-target-branches= --only-target-branches=main --skip-source-branches=main,master`. Write empty values with `=`: an unquoted empty value swallows the next argument. A bundle older than these flags exits 1 on them. See [skip-logic.md §3](docs/context/review/skip-logic.md) |
| `--max-input-tokens <n>` | No | Input-token budget before degrade/skip (overrides `MAX_INPUT_TOKENS`) |
| `--max-output-tokens <n>` | No | Max output tokens for reviewer + judge (overrides `MAX_OUTPUT_TOKENS`) |
| `--effort <level>` | No | Reviewer thinking effort `low`\|`medium`\|`high`\|`xhigh`\|`max` (overrides `REVIEW_EFFORT`) |
| `--judge-effort <level>` | No | Judge thinking effort (overrides `JUDGE_EFFORT`) |
| `--skip-directed-replies` | No | Skip replying to dev comments @-directed at someone else (Bitbucket only; overrides `SKIP_DIRECTED_REPLIES`) |
| `--reply-limit-per-review` | No | Count the reply limit per review and post a one-time limit note (overrides `ENABLE_REPLY_LIMIT_PER_REVIEW`) |
| `--second-look` | No | Second reviewer pass over already-flagged files to lift recall (overrides `ENABLE_SECOND_LOOK`; requires a judge) |
| `--lenses <list>` | No | Concern-specific reviewer passes, e.g. `reliability+security` — any of `reliability`, `security`, `testing`, `performance`, `architecture`, `impact`, or the aliases `rel`, `sec`, `test`, `perf`, `arch`, `imp` (overrides `ENABLE_LENSES`/`LENSES`; requires a judge; each lens is one more reviewer-sized call) |
| `--lens-recommendation` | No | Log which lenses the first-pass reviewer recommends for the PR to `results.jsonl` `lens_recommendations`; log-only, never enables or skips a lens (overrides `ENABLE_LENS_RECOMMENDATION`) |
| `--proposals` | No | Add a concise fix proposal to each kept finding in `results.jsonl` `anchored_findings` (overrides `ENABLE_JUDGE_PROPOSALS`; requires a judge) |
| `--suggested-fixes` | No | Post a `**Suggested fix:**` code block under each kept finding that has one, with that finding's text stating the problem only (no fix sentence) when the judge supplies a valid fix-free text; implies proposals written as a short instruction plus the corrected code for a local edit (overrides `ENABLE_SUGGESTED_FIXES`; requires a judge). In CI prefer the env var: a bundle without this flag exits 1 on it |
| `--keep-test-gaps` | No | Post a candidate the judge files as `low_value` as LOW when it names a test gap and has a placeable line (overrides `ENABLE_JUDGE_KEEP_TEST_GAPS`; requires a judge). In CI prefer the env var: a bundle without this flag exits 1 on it |
| `--event <name>` | No | What started the run, e.g. `pullrequest:comment_created` (overrides `TRIGGER_EVENT`); logged and recorded, and a comment event is checked against `IGNORE_COMMENT_AUTHORS`. An empty value falls back to the env |
| `--comment-author <id>` | No | Account id of the event actor, e.g. the Bitbucket `actor.uuid` — never the PR author (overrides `TRIGGER_COMMENT_AUTHOR`) |
| `--event-kind <kind>` | No | From 0.0.46. `comment` \| `other`: whether the event is a comment event, whatever its name (overrides `TRIGGER_EVENT_KIND`). Without it, a name containing `comment`, or exactly `note` / `Note Hook` / `pull_request_review`, is a comment event. An invalid value warns once and is ignored. In CI prefer the env var. See [skip-logic.md §7](docs/context/review/skip-logic.md) |
| `--checked-commit <hash>` | No | Head an earlier run reported as `checked_commit` for this PR; a run on that same head skips the re-review (overrides `LAST_CHECKED_COMMIT`). In CI prefer the env var: a bundle without this flag exits 1 on it. If you use the flag, write `--checked-commit="$X"`: an unquoted empty value swallows the next argument |
| `--benchmark` | No | ReviewBench mode — read the PR from `RB_*` env + mounted files, write findings JSON to `RB_OUT`, never post; always exits 0. See [reviewbench/README.md](reviewbench/README.md) |

\* Not required when using `--validate-prompt --prompt <path>` (local file validation).

---

## Environment Variables

All credentials and settings are provided via environment variables.
**Never pass secrets as CLI arguments** — they appear in process lists and logs.

### Required

| Variable | Example | Description |
|----------|---------|-------------|
| `ANTHROPIC_API_KEY` | `sk-ant-...` | Anthropic API key ([get one here](https://console.anthropic.com)) |
| `BITBUCKET_USERNAME` | `you@company.com` | Your Atlassian account email (HTTP Basic Auth username) |
| `BITBUCKET_TOKEN` | `ATATT3x...` | Atlassian API token with Bitbucket scopes |
| `BITBUCKET_WORKSPACE` | `my-workspace` | Bitbucket workspace slug (can also use `--workspace` flag) |

### Optional

| Variable | Default | Description |
|----------|---------|-------------|
| `VCS_PROVIDER` | `bitbucket` | Which VCS adapter to use — `bitbucket` (production), `azure`/`github` (experimental); `gitlab` is not implemented (from 0.0.46 it exits 1 at startup) |
| `BITBUCKET_BASE_URL` | `https://api.bitbucket.org/2.0` | Bitbucket Cloud API base URL (Server/DC is not supported — different v1 API; can also use `--vcs-base-url`) |
| `LLM_PROVIDER` | `anthropic` | Model backend: `anthropic`, `openrouter` (see [OpenRouter](#openrouter-optional-model-backend)) or `codex-cli` (local Codex login via `scripts/local-review.mjs`, no key) |
| `OPENROUTER_API_KEY` | — | Used when `LLM_PROVIDER=openrouter`; falls back to the `ANTHROPIC_API_KEY` slot if unset |
| `CLI_REPO_DIR` / `CODEX_CLI_PATH` / `CLI_CALL_TIMEOUT_SECONDS` / `CLI_IDLE_TIMEOUT_SECONDS` / `CLI_DEBUG_DIR` / `CLI_NETWORK_CANARY` | — / `codex` / `1200` / `300` / — / `false` | `codex-cli` only: repo checkout the calls run in, Codex binary, per-attempt timeout, no-event stall watchdog (kill + one retry, `0` = off), folder for per-call prompt/event/stderr logs, model-free sandbox network probe before the first model call (fails the run on a leak) |
| `OPENROUTER_BASE_URL` / `OPENROUTER_REFERER` / `OPENROUTER_TITLE` | `https://openrouter.ai/api/v1` / repo URL / `pr-review-agent` | OpenRouter endpoint and attribution headers (`HTTP-Referer` / `X-OpenRouter-Title`); referer must be non-empty to appear in the dashboard |
| `REVIEW_MODEL` (alias `CLAUDE_MODEL`, still read) | `claude-haiku-4-5-20251001` | Reviewer model ID (an OpenRouter slug when `LLM_PROVIDER=openrouter`) |
| `MAX_RETRIES` | `3` | Max retries on 429/5xx errors (exponential backoff) |
| `MAX_INPUT_TOKENS` | `250000` | Over budget → drop file contexts and review diff-only; skip only if the diff alone still exceeds it (0 = disabled) |
| `ENABLE_BUNDLED_REVIEW` | `false` | Over-budget PR is split into directory bundles, each reviewed + judged, then merged/deduped, instead of skipped (2 calls per bundle) |
| `MAX_BUNDLES` | `8` | Skip if a bundled review would need more bundles (0 = unlimited) |
| `MAX_CONTEXT_FILES` | `20` | Max files to fetch full content for |
| `MAX_FILE_LINES` | `500` | Files over this line count get diff-only context |
| `MIN_CHANGED_FILES` | `0` (disabled) | Skip review if PR has fewer changed files |
| `MAX_CHANGED_FILES` | `200` | Skip review if PR has more changed files (0 = disabled) |
| `MIN_CHANGED_LINES` | `0` (disabled) | Skip review if PR has fewer changed lines |
| `MAX_CHANGED_LINES` | `3000` | Skip review if PR has more changed lines (0 = disabled) |
| `MAX_FINDINGS` | `0` (unlimited) | Cap findings the reviewer reports; appends a findings-limit instruction to the prompt |
| `ENABLE_SPLIT_CHECK` | `true` | Reviewer adds a "Can Be Split" section when the PR spans independent themes (set `false` to disable) |
| `ENABLE_TODO_SCAN` | `true` | Scan added lines for `TODO`/`FIXME`/`HACK` and append a "TODOs Introduced" section (skips `.md`/`.mdx`/`.txt`/`.rst` files and lines quoting the section name) |
| `AGENT_IDENTITY` | `BITBUCKET_USERNAME` | Name shown in review footers. Falls back to `BITBUCKET_USERNAME`, then `'Claude'` |
| `JUDGE_MODEL` (alias `JUDGING_MODEL`, still read) | `claude-sonnet-5` | Judge model for finding validation — on by default; set empty to disable |
| `REVIEW_EFFORT` / `JUDGE_EFFORT` | (model default) | Thinking effort for reviewer / judge (`low`\|`medium`\|`high`\|`xhigh`\|`max`) |
| `MAX_OUTPUT_TOKENS` | `32000` | Max output tokens per reviewer/judge call (raise for big PRs at high effort) |
| `MODEL_CONTEXT_TOKENS` | `0` (derive) | Context-window size for budgeting: replaces the reviewer's window and fills in for any other model the agent doesn't map (a mapped judge still caps) |
| `MAX_REPLY_COMMENTS` | `5` | Max agent replies per PR (0 = unlimited) |
| `ENABLE_REPLY_LIMIT_PER_REVIEW` | `false` | Count that limit per review instead of per PR, with a one-time limit note |
| `ENABLE_INLINE_REVIEWS` | `false` | Bitbucket only: post findings as inline threads plus one signed summary comment; legacy flow unchanged when off (see `docs/context/review/inline-engine.md`) |
| `ENABLE_INLINE_LOW_THREADS` / `AGENT_ACCOUNT_ID` / `MAX_FINDING_REPLIES` | `false` / empty / `5` | Inline reviews: threads for LOW findings; the agent account id when the lookup fails; max answers per finding thread |
| `SKIP_SOURCE_BRANCHES` / `SKIP_TARGET_BRANCHES` | `main,master,release/*,hotfix/*` / `main,master` | Branch-exclusion globs; per repo via `--skip-source-branches=` / `--skip-target-branches=` |
| `ONLY_TARGET_BRANCHES` | — (off) | When set, skip PRs whose target matches none of these globs (e.g. stacked PRs until retargeted); the skip lists win on overlap. Main-only repo: `SKIP_TARGET_BRANCHES=` + `ONLY_TARGET_BRANCHES=main` + `SKIP_SOURCE_BRANCHES=main,master`. See [skip-logic.md](docs/context/review/skip-logic.md) |
| `IGNORE_COMMENT_AUTHORS` | — (off) | Actor ids whose **comment** events skip the run before any VCS call (needs `--event`/`--comment-author`); pushes are never skipped. An ignored event never catches up a push a skip-if-locked CI lock dropped, so list an actor only when CI queues push events (Bitbucket `pullrequest:updated`). See [skip-logic.md](docs/context/review/skip-logic.md) |
| `TRIGGER_EVENT_KIND` | — (name rule) | From 0.0.46. `comment` \| `other`: overrides whether the event counts as a comment event. Set it per event, not job-wide, unless the job receives only comment events. See [skip-logic.md §7](docs/context/review/skip-logic.md) |
| `LAST_CHECKED_COMMIT` | — (off) | The `checked_commit` an earlier run reported for this PR; CI stores it per PR and passes it back, and a run on that same head goes to the reply check like a footer match. Prefer it over `--checked-commit` in CI. See [skip-logic.md §8](docs/context/review/skip-logic.md) |
| `ENABLE_TARGET_MERGE_CHECK` | `true` (Azure: on for `dev.azure.com`/`*.visualstudio.com`, off for other base URLs, when unset or empty) | Bitbucket and Azure DevOps: after the author merges the target branch, re-review only PR files whose diff changed since the last review (exact comparison, so files the target also changed always are); skip (`DEDUP_SKIP`, `dedup_source: target_merge`) when none did. `false` reviews the full delta as before. See [skip-logic.md §2](docs/context/review/skip-logic.md) |
| `ENABLE_INSTRUCTIONS_LOOKUP_RETRY` | `true` | Bitbucket: the `.agent-review-instructions.md` lookup retries a 429 after 3/8/24 s (a found symlink target on its own 35 s budget) and marks a failed lookup (`Prompt: default (lookup failed)`, `prompt_lookup: failed`). `false` restores the previous lookup (3/24/96 s on one 30 s budget, failure reported as not found). Temporary kill switch, like `ENABLE_TARGET_MERGE_CHECK`. See [composition.md](docs/context/prompt/composition.md) |
| `USAGE_RECORD_FILE` | — (off) | From 0.0.46. A path that receives only this run's usage record (overwritten each run), so any CI can find it without Jenkins env vars; delete it before the run (can also use `--usage-record-file`). See [usage-logging.md](docs/reference/usage-logging.md#finding-this-runs-record) |
| `DIFF_EXCLUDE_PATTERNS` | `*.lock,package-lock.json,yarn.lock,pnpm-lock.yaml,*.json,*.spec.ts` | Globs excluded from the reviewable diff |
| `ANTHROPIC_WORKSPACE_ID` | — | Sets the `anthropic-workspace-id` header; required for a user-scoped key (`sk-ant-usr-…`) that isn't bound to a workspace, unneeded for a workspace-scoped key |

See [docs/reference/env-vars.md](docs/reference/env-vars.md) for the complete list.

### Azure DevOps (experimental / WIP)

Select the adapter with `--vcs azure` or `VCS_PROVIDER=azure`. It implements the full
adapter interface and has been validated **end-to-end against a live Azure DevOps Services
(cloud) org** — PR info, diff reconstruction, context fetch, comment posting, and footer
dedup all confirmed — along with the `System.AccessToken` pipeline, reply, and delta-review
paths, all verified live. Still flagged WIP only for **Server / on-prem**. On construction it
prints a one-line WIP warning.

**Why the adapter reconstructs the diff.** Azure has no unified-diff REST endpoint — the
[`diffs/commits`](https://learn.microsoft.com/en-us/rest/api/azure/devops/git/diffs/get?view=azure-devops-rest-7.1)
API returns only a **file-level change list** (paths + change types, no line content), and the
PR web UI renders its +/- view client-side via an internal, undocumented endpoint. So the
adapter reconstructs a git-style unified diff from the `diffs/commits` list plus per-file blob
content (via the [`diff`](https://www.npmjs.com/package/diff) library) — the same approach
Microsoft's own tooling uses. Comments are modeled as threads. Two auth modes, selected by config: an OAuth
**Bearer** token (zero-PAT — e.g. a pipeline's `System.AccessToken`) or a **PAT** over HTTP
Basic. Provide one of `AZURE_ACCESS_TOKEN` or `AZURE_PAT`; the access token wins if both are set.

| Variable | Default | Description |
|----------|---------|-------------|
| `AZURE_BASE_URL` | `https://dev.azure.com` | API base URL. Point at an on-prem **Server** collection URL for self-hosted instances (can also use `--vcs-base-url`) |
| `AZURE_ORG` | *(required)* | Organization / collection name (can also use `--workspace`) |
| `AZURE_PROJECT` | *(required)* | Project name (can also use `--project`) |
| `AZURE_ACCESS_TOKEN` | *(one required)* | OAuth Bearer token — e.g. the Azure Pipelines built-in `System.AccessToken`. Zero-PAT. |
| `AZURE_PAT` | *(one required)* | Personal Access Token — scopes: Code (read) + Threads (read & write). Sent as HTTP Basic `base64(":{PAT}")` |

Repository is passed via `--repo-slug` (repo name or GUID). Example:

```bash
AZURE_ORG=my-org AZURE_PROJECT=my-project AZURE_PAT=xxxx \
  node dist/pr-review-agent.cjs --vcs azure --repo-slug my-repo --pr-id 42 --dry-run
```

#### CI integration (Azure Pipelines)

The Azure-native equivalent of the Jenkins hook: an [`azure/azure-pipelines.yml`](azure/azure-pipelines.yml)
build-validation pipeline that runs the agent on every PR, auto-filling repo / PR id / project /
org from built-in pipeline variables. Zero-PAT — it authenticates with the pipeline's own
`System.AccessToken`.

Setup:

1. **Trigger** — wire the pipeline as a **Branch Policy → Build Validation** on the target
   branch. ⚠️ The YAML `pr:` trigger does **not** fire for Azure Repos; you must use a branch
   policy. Set it **Optional** so an agent failure never blocks the PR.
2. **OAuth token** — enable **"Allow scripts to access the OAuth token"** on the job so
   `System.AccessToken` is exposed (this is the `AZURE_ACCESS_TOKEN` the agent reads).
3. **Permission** — grant the build service identity (`{Project} Build Service ({Org})`)
   **"Contribute to Pull Requests" = Allow** on the repo so it can post review comments.
4. **Secret** — add `ANTHROPIC_API_KEY` as a secret pipeline variable (mapped explicitly in
   the YAML `env:`; secrets are not auto-injected).
5. **Settings template** — keep [`azure/pr-review-settings.yml`](azure/pr-review-settings.yml) in the same folder as the pipeline YAML: both include it as `template: pr-review-settings.yml` (relative to the including file) for `AGENT_TAG` and the branch policy.

Prefer a stored PAT instead of the OAuth token? Swap `AZURE_ACCESS_TOKEN: $(System.AccessToken)`
for `AZURE_PAT: $(AZURE_PAT)` in the pipeline's `env:` block.

> **Verified-live status, first-setup gotchas, the CI repo-prompt mechanism, and the
> reply-flow setup** lives in the dedicated doc:
> [docs/reference/azure-devops.md](docs/reference/azure-devops.md).

### GitHub (experimental — same-repo PRs via GitHub Actions)

Select the adapter with `--vcs github` or `VCS_PROVIDER=github`. It implements the full
adapter interface for **same-repo** pull requests and is triggered by GitHub Actions. Fork
PRs are out of scope (they get a read-only token and no secrets). Reviews and replies are
flat **issue comments** — there is no comment threading and no inline comments yet.

| Variable | Default | Description |
|----------|---------|-------------|
| `GITHUB_BASE_URL` | `https://api.github.com` | API base URL. Point at `https://<host>/api/v3` for GitHub Enterprise Server (can also use `--vcs-base-url`) |
| `GITHUB_OWNER` | *(required)* | Repository owner — org or user (can also use `--workspace`) |
| `GITHUB_TOKEN` | *(required)* | Token with PR read/write. In Actions, the workflow-provided `GITHUB_TOKEN` secret |

Repository is passed via `--repo-slug` (the repo name). A very large PR whose diff GitHub's
PR endpoint refuses (HTTP 406) falls back to the `/compare` endpoint; past 3000 changed files
or a 25 MB diff the run is a clean **skip** (never an error — an AI review never gates a merge).

#### CI integration (GitHub Actions)

The GitHub-native equivalent of the Jenkins hook is
[`.github/workflows/pr-review.yml`](.github/workflows/pr-review.yml). It reviews on
`pull_request` (opened / synchronize / reopened, and `edited` when the base branch changed) and
replies on `issue_comment` (created), building and running the agent against the PR. Full wiring:
[docs/reference/github-actions.md](docs/reference/github-actions.md).

Key points:

- **Guards (job `if:`)** — `pull_request` only for same-repo heads whose PR author is `OWNER` /
  `MEMBER` / `COLLABORATOR`; `issue_comment` only on an open PR, from a non-`Bot` commenter who is
  `OWNER` / `MEMBER` / `COLLABORATOR`, then an API check that the head is in this repo (fork PRs are
  skipped). PRs opened by `dependabot[bot]` are never reviewed; PRs opened by other bots or
  non-collaborators wait for a trusted person's comment.
- **Own comments** — a comment posted with `GITHUB_TOKEN` starts no workflow run, so the agent does
  not re-trigger itself; the `Bot` guard also covers an agent posting through an App token.
- **Permissions** — `pull-requests: write` + `contents: read`; job-level `concurrency` per PR
  without `cancel-in-progress` (one running, one pending; a paid review is never cancelled).
- **Secrets** — `OPENROUTER_API_KEY` (the workflow sets `LLM_PROVIDER: openrouter`; with the
  default provider it is `ANTHROPIC_API_KEY`) plus the workflow-provided `GITHUB_TOKEN`.
- **Models** — this repo's own workflow runs reviewer, judge and replies all on
  `anthropic/claude-haiku-5.5` (`CLAUDE_MODEL`, `JUDGING_MODEL`, `REPLY_MODEL`), at effort `high` for reviewer and judge
  (`REVIEW_EFFORT`, `JUDGE_EFFORT`); OpenRouter receives it as `reasoning.effort`.
- **`AGENT_IDENTITY: github-actions[bot]`** — the name shown in review/reply footers.
- **`SKIP_TARGET_BRANCHES: ""`** — the GitHub flow targets `main` directly, so the `main,master`
  default would skip every PR; it is emptied for this path.

### How to Provide Environment Variables

There are three ways to supply credentials, depending on your environment:

**Option 1: `.env` file (local development)**

Create a `.env` file in the directory where you run the agent. The agent uses
`dotenv` to load it automatically.

```bash
cp .env.example .env
# edit .env with your values
npm run dev -- --repo-slug my-repo --pr-id 42
```

**Option 2: Inline environment variables (standalone / one-off runs)**

Export them before running, or pass them inline:

```bash
ANTHROPIC_API_KEY=sk-ant-... \
BITBUCKET_USERNAME=you@company.com \
BITBUCKET_TOKEN=ATATT3x... \
BITBUCKET_WORKSPACE=my-workspace \
  node dist/pr-review-agent.cjs --repo-slug my-repo --pr-id 42
```

**Option 3: CI/CD secrets (Jenkins, GitHub Actions, etc.)**

Use your CI platform's secret management. For Jenkins:

```groovy
withCredentials([
  string(credentialsId: 'anthropic-api-key', variable: 'ANTHROPIC_API_KEY'),
  string(credentialsId: 'bitbucket-token', variable: 'BITBUCKET_TOKEN'),
  string(credentialsId: 'bitbucket-username', variable: 'BITBUCKET_USERNAME')
]) {
  sh 'node dist/pr-review-agent.cjs --repo-slug $REPO --pr-id $PR_ID'
}
```

> **Note:** The `.env` file approach also works on CI — just create it as a
> build step from secrets. But inline env vars or `withCredentials` are preferred
> since they don't write secrets to disk.

---

## Customising the Review Prompt

The agent uses a **base template** with shared rules (scope, mandatory rules, forbidden,
output format) and fills in five customisable sections per repo. To customise, add a file
called `.agent-review-instructions.md` to the **root or `docs/` directory** of the target repo (not this repo). The agent checks the PR's source branch first, then the target branch.

**Monorepo fallback:** if every changed file in the PR lives under a single top-level
directory (e.g. `web-app/`), the agent also checks `<dir>/.agent-review-instructions.md`
and `<dir>/docs/.agent-review-instructions.md` after the repo-root locations.

The file can include any combination of these sections:

| Section | Purpose | Default if missing |
|---------|---------|-------------------|
| `## ROLE` | Reviewer persona | "Senior Architect and Production Gatekeeper" |
| `## REVIEW PRIORITIES` | Technology-specific checklist | Generic priorities (logic, safety, correctness) |
| `## SECURITY` | Security checklist | Generic OWASP-informed baseline (`DEFAULT_SECURITY`); a repo/stack section replaces it |
| `## EXCEPTIONS` | Things to skip during review | No exceptions |
| `## MENTAL MODEL` | Assumptions about the environment | Production load, real users, large dataset, 3am |

YAML frontmatter (`---` delimited) is stripped before parsing, so the same file can include
metadata for other tools (e.g. GitHub Copilot `.prompt.md` files) without affecting the agent.

Example for a Java/Spring Boot project:

```markdown
## ROLE
You are a Senior Backend Architect and Production Gatekeeper.

## REVIEW PRIORITIES (STRICT ORDER)

### 1. Behavioral Differences (Highest Priority)
- Logic changes
- Query semantics (Hibernate / GORM / SQL)
- Transaction boundary changes
- API contract changes

### 2. Production Safety
- N+1 queries
- Missing indexes
- Deadlock risk
- Unbounded loops / retries

### 3. Correctness
- Null handling
- Concurrency issues
- Transaction isolation assumptions

## MENTAL MODEL
- Production load
- Real users
- Real money
- Large dataset
- It is 3am
```

Any section you omit uses the default. A file with only `## REVIEW PRIORITIES` is perfectly
valid — the base role and mental model will be used automatically.

The agent fetches this file via the VCS API — no checkout required. Git symlinks are followed
automatically, so the file can be a symlink to a Copilot `.prompt.md` file (or vice versa).
See [docs/architecture/prompt-convention.md](docs/architecture/prompt-convention.md) for
details and more examples. Full example prompts are in the [`prompts/`](prompts/) directory:

| File | Stack | Format |
|------|-------|--------|
| `prompts/angular-ionic.txt` | Angular / Ionic / Capacitor | Agent only |
| `prompts/java-spring.txt` | Java / Spring Boot / Hibernate | Agent only |
| `prompts/angular-ionic-copilot.prompt.md` | Angular / Ionic / Capacitor | Copilot + Agent |
| `prompts/angular-copilot.prompt.md` | Angular (web) | Copilot + Agent |
| `prompts/java-spring-copilot.prompt.md` | Java / Spring Boot | Copilot + Agent |

The `.prompt.md` files include YAML frontmatter and a `## HOW TO REVIEW` section for
GitHub Copilot — see [docs/reference/copilot-integration.md](docs/reference/copilot-integration.md).

---

## Jenkins Integration

Two integration options are available:

**Option A: Generic Webhook Trigger (recommended)** — A single standalone Jenkins
job triggered by Bitbucket webhooks. Handles multiple repos with an allowlist filter.
No Jenkinsfile changes in target repos.

**Option B: Per-repo Jenkinsfile stage** — Each repo adds an `AI Review` stage to
its own pipeline. Triggered by the repo's existing multibranch pipeline on PR events.

### Pipeline Script

A reference pipeline script, taken from a working job and sanitised, is at
[`jenkins/pipeline.groovy`](jenkins/pipeline.groovy). Adapt its placeholders, shared library,
credentials and settings maps, then put it into **Job → Pipeline → Definition → Pipeline script**.

Key features:
- **`catchError`** — agent failures never break the build
- **`quietPeriod(30)`** — delays each build by 30 seconds
- **Per-PR `lock`** — one review per PR at a time; every event waits, so no push is dropped
- **Bot-comment filter** at the webhook trigger, matching access-token bots by `$.actor.type`
- **Checked-commit store** — `checked_commit` kept on the build and passed back as `LAST_CHECKED_COMMIT`
- **`SUCCESSFUL`-only build status** — one per run, describing what the run did; never gates a merge
- **Build display name** — `#42-my-workspace-my-app-709` for easy identification
- **`archiveArtifacts`** — saves `results.jsonl` per build
- **Model IDs via `--model`/`--judge-model` flags** — do NOT store as Jenkins credentials (masking corrupts the value)

See [docs/phases/phase-2-jenkins.md](docs/phases/phase-2-jenkins.md) for the setup guide, webhook configuration, and repo allowlist, and [docs/reference/jenkins.md](docs/reference/jenkins.md) for how the job runs, its settings and troubleshooting.

---

## Project Documentation

All design decisions, architecture, and per-phase plans live in [`docs/`](docs/):

| Doc | Contents |
|-----|----------|
| [docs/README.md](docs/README.md) | Phase status overview |
| [docs/architecture/overview.md](docs/architecture/overview.md) | Repo structure, tech stack |
| [docs/architecture/prompt-convention.md](docs/architecture/prompt-convention.md) | How `.agent-review-instructions.md` works |
| [docs/reference/env-vars.md](docs/reference/env-vars.md) | All environment variables |
| [docs/context/fetching/strategy.md](docs/context/fetching/strategy.md) | Context strategy + local drift-testing note |

---

## Troubleshooting

### 401 Unauthorized from Bitbucket

- **Wrong token type:** You need an Atlassian API token created at
  [id.atlassian.com](https://id.atlassian.com), not a Jira/Confluence-only token.
  When creating, make sure you select **Bitbucket** as the app and pick the right scopes.
- **Missing scopes:** The token must have `read:repository:bitbucket`,
  `read:pullrequest:bitbucket`, and `write:pullrequest:bitbucket`. Without
  `read:repository`, diffs and source files will return 401 even if PR metadata works.
- **Wrong email:** `BITBUCKET_USERNAME` must be the email you log into Atlassian with
  (check under Bitbucket → Personal Settings → Email Aliases).
- **Token has `=` in it:** If you test with `source .env` in bash, the `=` characters
  inside the token value will break shell parsing. The agent uses `dotenv` which handles
  this correctly, so always test via `npx tsx src/index.ts`, not by sourcing `.env`.

### 404 on diff/diffstat endpoints

Bitbucket's PR diff and diffstat endpoints return a **302 redirect**. Some HTTP clients
(including axios by default) strip auth headers on redirect. The agent handles this
automatically — if you see 404s, make sure you're running the latest code.

### Anthropic API errors

- **401 / "Invalid API key":** Double-check `ANTHROPIC_API_KEY` in your `.env`.
- **402 / "Insufficient credits":** The Anthropic API is pay-per-use, separate from
  any Claude.ai subscription. Add credits at
  [console.anthropic.com/settings/billing](https://console.anthropic.com/settings/billing).

---

## What the Agent Does NOT Do

- It does not checkout your code — everything goes through the VCS API
- It does not approve, merge, or modify PRs — it comments only
- It does not store diffs or file contents — stateless per run
