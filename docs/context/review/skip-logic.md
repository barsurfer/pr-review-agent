---
type: domain
topic: All skip mechanisms — dedup (footer + CI checked commit), delta pre-check, branch exclusion/allow-list, thresholds, trigger pre-check, per-provider CI wiring
---

# Skip Logic

All mechanisms that cause the agent to exit without posting a review. Related: [review/fsm.md](fsm.md) | [practices.md](../practices.md)

---

## 1. Commit Hash Deduplication

Every review comment ends with a footer:
```
*Reviewed by Claude (claude-haiku-4-5-20251001) | Prompt: repo | Review #2 | Commit: a1b2c3d4e5f6 | Build: 919a10b*
```
`Commit:` is the PR source commit (dedup anchor); `Build:` is the agent's own deployed
commit (runtime `git rev-parse` in its checkout, `-dirty` suffix on local uncommitted runs).
When a CI job URL is available (`BUILD_URL`), `Review #N` is a markdown link to that build —
Bitbucket renders HTML comments as visible text, so the job link rides on the footer instead
of a hidden comment. Off-CI it's plain `Review #N`.
Detection (`hasReviewFooter`) accepts footers with or without `Build:` **and** with or without
the `Review #N` link — older and non-CI footers still dedup correctly.

The hash is read from the **last** footer-pattern line of the comment (`extractCommitHash`, same pattern as `hasReviewFooter`), never from the first `Commit: <hex>` anywhere in the body: finding text above the footer can contain one (`Commit: fix bug` reads as `f`), which made dedup miss and the delta base bogus. While the old and new readings are compared on real PRs, a disagreement logs a `Footer commit … differs from legacy first match …` warning; the footer value is used.

On re-trigger, `CHECK_PREVIOUS_REVIEWS` parses this footer and compares the commit hash against the current PR source commit (`PRInfo.sourceCommit`). If they match: same commit, no new code → fall through to `CHECK_REPLIES` instead of calling Claude. The footer only moves when a review is posted; a head checked without a post can be recognised through the checked commit CI passes back (§8).

**Invariant:** The footer regex must remain stable. Changing the format silently breaks dedup for all PRs reviewed before the change.

**Known limit:** the agent recognises its own reviews by the footer line, not by comment author, so a human comment that quotes a full agent footer on a line of its own is treated as a review today, and the suggested-fix strip (which also keys on the footer, as the last non-empty line) does not change that.

`--force` (no value) = `re-review` mode: bypasses dedup, keeps prior review context.  
`--force clean` = strips prior review from context before calling Claude.  
In CI write `--force="$FORCE"` (or `--force=$FORCE`): an unquoted empty value vanishes in the shell and leaves a bare `--force`, which means re-review on every event.

---

## 2. Delta Diff Pre-Check

When the commit hash has changed (new commits pushed), before calling Claude, the agent fetches the **commit-to-commit diff** (`VCSAdapter.getCommitDiff(fromCommit, toCommit)`) between the last-reviewed commit and the current head.

After applying `filterDiff()` with `DIFF_EXCLUDE_PATTERNS`:
- **Zero lines remain** → no review call; falls through to `CHECK_REPLIES` — answers a pending developer reply (→ `REPLY`), else `DEDUP_SKIP`. No reviewer tokens.
- **Lines remain** → proceed with the delta review, and retain the delta (`ctx.deltaDiff`) to feed the reviewer as a **"Changes Since Your Last Review"** section (see [fetching/strategy.md](../fetching/strategy.md)) so the model sees exactly which lines are new/fixed, not just the full PR diff.

This is deterministic — it does not rely on Claude to detect that nothing changed. Catches commits that only add tests, lock files, translations, or other excluded file types.

**Target merge** (`ENABLE_TARGET_MERGE_CHECK`, default on; Bitbucket and Azure DevOps, GitHub unchanged; the text below describes Bitbucket, Azure differences are in the Azure paragraph at the end of this section). The delta is three-dot (`/diff/{head}..{footerCommit}`), so after the author merges the target branch it holds everything the target gained. After the zero-line check (unchanged), when the delta has a file none of whose paths (new path, plus the old path of a rename or delete) is in the PR's file list (data already in hand, so a normal fix commit makes no extra call), the agent fetches both PR diffs pinned to commits: as of the reviewed commit (`getPrDiffAt(footerCommit, prInfo.targetCommit)`) and as of the head the delta ends at (`getPrDiffAt(prInfo.sourceCommit, prInfo.targetCommit)`, the same commit the delta was requested with). The PR diff fetched by PR id may belong to another head, so it is not used for the decision; the review itself still uses it, untouched. That is two GETs (plus redirects) on a merge-shaped delta, on the check's own clients with a 30 s retry budget each (one for the API calls, one for the redirect hops), so they never spend the retry budget of required calls; at most 60 s of added retry waits per run (47 s without `Retry-After`), see [vcs/adapter.md](../vcs/adapter.md). Both are compared unfiltered: `DIFF_EXCLUDE_PATTERNS` applies only to the delta that is reviewed, because the filter keys on a rename's old path and would hide a PR file renamed from an excluded name while the delta still holds it. An excluded file that changed between the two PR diffs has no delta section, so it changes nothing; but an odd header in an excluded file (e.g. a quoted lockfile path) now makes the check fail open. Then, in order: an unreadable section in any of the three diffs gives up (below); when no delta file is outside the pinned current PR diff (the file list was stale), the full delta is kept; every delta file that also has a section in the pinned current diff must end at the same blob in both (the post-image id of the `index` line, shortest prefix of at least 7 characters; an `index` line on one side only also fails, none on either side passes), otherwise the check keeps the full delta (`Target merge check skipped: the PR diff does not end at the same file versions as the delta …`); finally the two pinned PR diffs are compared per file (`changedPrFiles`, `src/review/target-merge.ts`). If any of the three diffs (delta, old PR diff, pinned current PR diff) has a section whose paths cannot be read unambiguously (a git-quoted header, a header with more than one ` b/`, or more `diff --git` headers than parsed files, e.g. a type change under one path; any other `diff ` header at the start of a line, such as a combined `diff --cc` / `diff --combined` section, counts as unreadable too), the check gives up and keeps the full delta (`Target merge check skipped: …`, one warning). The comparison is exact: a file is unchanged only when its two sections match line for line. The one tolerance is the `index` line in a section with hunks, compared as (old blob, new blob, mode) by shortest blob prefix of at least 7 characters (abbreviations grow); a section without hunks (binary, mode-only, pure rename) needs a string-identical `index` line, since nothing else proves the blob. Everything else is changed, with no normalisation of any kind:
- a file on one side only (a rename marks its old and new paths, read from `rename from`/`rename to` or `---`/`+++`);
- any text difference: whitespace, a trailing `\r`, a `,`/`;` flip, a moved line, a `\ No newline` marker, a mode or rename header, a different binary blob;
- a changed base blob: the target also edited the file, so it is always changed, even when the PR's change lines are identical, and it counts as target-touched for the confirmation rule below, but only when both PR diffs show it under the same path without a rename or copy (only that path is marked, never a rename's other name).

Reporting a file as changed is always safe (it is reviewed); unchanged must be provable. So after a target merge a PR file the target also touched is always re-reviewed (its delta section only), and a merge that touches none of the PR's files is skipped without a model call. The delta keeps only the changed files:
- nothing dropped → today's delta, the same string;
- some dropped → the reviewer gets the kept sections only (`Target merge: delta narrowed to M of K file(s): …`);
- nothing left → no review call: `CHECK_REPLIES` answers a pending reply (`REPLY`), else `DEDUP_SKIP` with `skip_reason: target branch merged in; PR diff unchanged since the last review and no unanswered questions`; `dedup_source: target_merge`, head marked (§8).

A narrowed 0-finding re-review whose prior review had findings (or one is still open) posts no confirmation only when the reviewer reports nothing resolved (`delta_stats.resolved` = 0: a fix made while resolving the conflict still gets its confirmation), the narrowing dropped at least one file and every kept file is one whose base blob changed (the target touched it), the delta was not dropped as larger than the PR diff, and the head is a merge whose first parent is the reviewed commit (`getCommitParents`, one more GET, asked only then): `NO_NEW_FINDINGS` with `skip_reason: Re-review after a target-branch merge found no new findings`. Any other push (a fix commit on top, a rebase, a kept file the target did not touch) posts as today. **Fail open:** flag `false`, an adapter without the methods (GitHub, Azure), no `targetCommit`, a failed or empty pinned PR-diff fetch (either of the two), an unreadable diff section, an inconsistent pinned head, any error in the comparison, or a failed parents lookup → today's behaviour, one warning at most. A normal fix commit (every delta file is a PR file) makes no extra call; one that reverts a file out of the PR has a delta file outside the PR, so it costs the same two GETs (every section is kept). The check runs the same in `--dry-run`, which only never marks. **Known gaps:** a merge that touched only PR files keeps the full delta, and a kept file the target also changed still carries the target's hunks (noise); two merges in one push always post.

**Fallback:** If the commit-to-commit diff API call fails (e.g. force-push removed the old commit), the agent falls back to the full PR diff flow. On Azure the footer's abbreviated hash is also looked up in the PR's iterations (from 0.0.46), so a force-push alone no longer fails the delta (unverified live); a delta that still fails falls back on every event until a review posts, and `checked_commit` is withheld meanwhile (§8).

**Azure DevOps target merge.** Same shared code (`narrowTargetMergeDelta`, `changedPrFiles`, `headIsMergeOnReviewed`), same switch, same record fields; what differs is where the diffs come from. Live-validated on one playground repo (cloud Services): merge plus small commit narrows to the small commit, a merge-only push skips, a target edit to a PR file outside the PR hunk keeps that file (and sets `mergeNarrowed`, which makes the run merge-quiet eligible), and the 12-character footer hash works. Differences from Bitbucket:
- The two pinned PR diffs are built from the `diffs/commits` change list alone (`getPrDiffAt`: base = target tip, `diffCommonCommit=true`), as hunk-less sections whose `index <originalObjectId>..<objectId>` line is the evidence, so the comparison is by blob id (a file is unchanged only when both ids match). One call per pinned diff (it pages through `$top=1000` until the server sends `allChangesIncluded: true` or an empty page, because live Azure omits the field on every page but the last; a 50-page cap throws so a server that ignores `$skip` fails open), no file fetches; a merge-shaped delta costs 2 `diffs/commits` calls, plus 1 `commits` call for the parents when merge-quiet applies. There is no retry client and no 60 s retry allowance: a 429 or any error keeps the full delta.
- The delta from `getCommitDiff` carries an `index` line per file only while the check is enabled, so the head-blob guard can run; with `ENABLE_TARGET_MERGE_CHECK=false` the Azure delta is byte-identical to before.
- The footer hash (12 characters) is resolved to a full SHA before any call, because Azure answers 400 to an abbreviated id; the lookup is memoized.
- Target tip is the PR's `lastMergeTargetCommit`, which lags the branch tip until the source branch is pushed; a missing value skips the check.
- A file listed without its blob ids makes the pinned diff throw, so the delta is kept in full. Merge-quiet uses the first parent exactly as on Bitbucket (`getCommitParents` = `GET commits/{sha}`).
- Default: ENABLE_TARGET_MERGE_CHECK set explicitly wins; unset means on for Azure cloud (base URL host `dev.azure.com` or `*.visualstudio.com`) and off for any other base URL (on-prem Server is not live-verified). Bitbucket stays on by default.
- Known limit: binary, oversized (over 400k characters), submodule and mode-only PR changes are not in the Azure delta (the reviewer never sees them), so they do not stop a skip; a merge plus only such a change skips as target_merge.
- Every Azure delta carries `index <originalObjectId>..<objectId>` lines while the check is on (matching Bitbucket diffs); the `delta > full diff` size guard then compares it with a full diff that has none, about 22 tokens per file, which can only tip a borderline case toward the full-diff review.
- Not verified live: on-prem Server, criss-cross merges, a `$top` cap below 1000, a stale `lastMergeTargetCommit`. An abbreviated hash matching several commits fails open to the full diff.

---

## 3. Branch Exclusion

Checked in `CHECK_BRANCHES` before any diff is fetched.

| Env var | CLI | Default | Effect |
|---------|-----|---------|--------|
| `SKIP_SOURCE_BRANCHES` | `--skip-source-branches=<list>` | `main,master,release/*,hotfix/*` | Skip if PR source branch matches |
| `SKIP_TARGET_BRANCHES` | `--skip-target-branches=<list>` | `main,master` | Skip if PR target branch matches |
| `ONLY_TARGET_BRANCHES` | `--only-target-branches=<list>` | *(empty = off)* | When set, skip if PR target branch matches **none** of the patterns |

Patterns support `*` wildcard (e.g. `release/*` matches `release/1.5.0`). Set to empty string to disable. All three lists use the same matcher and the same parsing (comma-separated, entries trimmed, empty entries dropped).

**Per-repo arguments:** CI env vars are usually shared by every repo the job serves, so each list also has a CLI flag. Unlike `--event` / `--checked-commit`, an empty flag value is a real setting, not a fallback:
- flag absent → the env var, else the default (unchanged);
- flag with a value → replaces the env var, parsed exactly like it;
- flag with an empty value → empty list, so that check is off. This is how a main-only repo turns off the default `main,master` target skip.

Write an empty value as `--skip-target-branches=`. The separate form `--skip-target-branches ""` works only when the empty string really reaches the agent: an unquoted empty variable (`--skip-target-branches $EMPTY`) vanishes in the shell, and the flag then swallows the next argument as its value (`--skip-target-branches --only-target-branches=main` sets the skip list to `--only-target-branches=main` and leaves the allow-list unset). When the value comes from a variable, use the `=` form (`--only-target-branches="$TARGETS"`). It never swallows the next argument, but an empty variable still disables that list, the same trap as an empty env var (below), so pass a flag only from the job of the repo it is meant for.

**Rollout rule:** commander rejects an unknown flag with exit 1, so an agent bundle older than these flags fails every run that passes them (a CI step that tolerates failure, such as the reference Jenkins pipeline's `catchError`, hides it). Add the flags to a job only once the bundle it runs (for the reference Jenkins job, `main`'s) contains them, and remove them **before** rolling the bundle back. Same rule as `--checked-commit` (§8).

**Rationale:** Merge-back PRs (`main→develop`) and release PRs (`feature→main`) are intentionally excluded — the former are noise, the latter are gated by human review.

**Precedence** (evaluated in this order; first hit wins):
1. `SKIP_SOURCE_BRANCHES` matches source → SKIP (`source branch "X" matches SKIP_SOURCE_BRANCHES`)
2. `SKIP_TARGET_BRANCHES` matches target → SKIP (`target branch "X" matches SKIP_TARGET_BRANCHES`). If `ONLY_TARGET_BRANCHES` also lists that target, one warning line says the skip list wins.
3. `ONLY_TARGET_BRANCHES` set and target matches none → SKIP (`target branch "X" is not in ONLY_TARGET_BRANCHES (<list>)`)
4. otherwise → `FETCH_DIFF`

Deny wins: the skip lists keep their exact meaning whatever `ONLY_TARGET_BRANCHES` holds, and a target in both lists is a contradiction whose safe reading is "don't review". `--force` does not bypass branch checks. `--benchmark` clears all three lists (branch names there are placeholders).

**Recipes:**

| Repo model | Arguments (or the matching env vars) | Result |
|---|---|---|
| Main-only (trunk) | `--skip-target-branches= --only-target-branches=main --skip-source-branches=main,master` (your trunk: `main` or `master`) | PRs into the trunk are reviewed, including `hotfix/*` and `release/*` sources (the source default would skip them, and in a trunk-only repo they land). Stacked PRs (target = another feature branch) are skipped until retargeted to the trunk. |
| Git-flow | defaults + `--only-target-branches=develop,release/*` | feature→develop and fix→release/* are reviewed. Release/hotfix→main is skipped as today. Feature→feature (stacked) is skipped until retargeted to `develop`. |
| Today's behaviour | pass none of the flags and leave `ONLY_TARGET_BRANCHES` unset | Unchanged |

**Empty-value trap (env vars):** an explicitly empty variable stays empty (the default applies only when the variable is unset). If a shared Jenkins job defines `SKIP_TARGET_BRANCHES` as an always-passed parameter, every repo gets `''`, which silently disables the `main,master` default for git-flow repos too. Set it per repo: as an argument in that repo's job, or with `withEnv`, not as a job-wide parameter.

**How "until retargeted" works:** it needs a CI trigger that fires when a PR's destination changes. The agent side is generic: a skipped PR has no posted review, so `CHECK_PREVIOUS_REVIEWS` finds no footer and runs a first review. (A PR that was already reviewed at the same head before the retarget is a `DEDUP_SKIP`, not a re-review against the new target; with a stored checked commit, so is one whose last run at that head posted nothing — see §8.) Without a retarget trigger, a skipped stacked PR waits for its next push or comment, and if none comes it can merge unreviewed. Which CI setups fire on a retarget is in the wiring table (§9): Bitbucket webhooks do (`pullrequest:updated`); the shipped GitHub workflow does, through `pull_request` `edited` filtered to a base change (not yet run live); Azure DevOps and Bitbucket Pipelines are unverified (believed not to). Unverified: whether Bitbucket Cloud retargets a stacked PR automatically when its destination branch is deleted on merge, and sends the event if so. A CI lock that drops events (skip-if-locked) can also drop the retarget event; the PR is then reviewed on its next push or comment.

---

## 4. Size Thresholds

Checked in `CHECK_THRESHOLDS` against **reviewable** counts — files/lines that survive
`DIFF_EXCLUDE_PATTERNS` filtering. Excluded files (locks, i18n bundles, specs) do not
count toward the limits, so a PR bloated by excluded churn is still reviewed.

A PR whose diff is 100% excluded files exits earlier, in `FETCH_DIFF`, with
`no reviewable changes after exclusions` — no thresholds checked, no API call.

| Env var | Default | Behavior |
|---------|---------|----------|
| `MIN_CHANGED_FILES` | `0` (disabled) | Skip if PR has fewer files |
| `MAX_CHANGED_FILES` | `200` | Skip if PR has more files |
| `MIN_CHANGED_LINES` | `0` (disabled) | Skip if PR has fewer lines |
| `MAX_CHANGED_LINES` | `3000` | Skip if PR has more lines |
| `MAX_INPUT_TOKENS` | `250000` | Skip if estimated input tokens exceed the budget (this or the context window minus `MAX_OUTPUT_TOKENS`, whichever is smaller) after dropping file contexts |

All can be overridden via CLI flags (`--min-changed-files`, etc.). `0` disables the threshold. With `ENABLE_BUNDLED_REVIEW` on, `MAX_CHANGED_FILES`/`MAX_CHANGED_LINES` don't skip, and a PR still over the input budget is reviewed in directory bundles instead (skipped only past `MAX_BUNDLES`; see [fsm.md](fsm.md)).

**Rationale for upper bounds:** Very large PRs (>200 files, >3000 lines) produce unreliable reviews and high token costs. Teams should split such PRs.

---

## 5. Reply Limit

Once the agent has replied `MAX_REPLY_COMMENTS` times (default: 5) on a PR, further developer questions are logged but not answered. Prevents runaway token usage on contentious PRs or adversarial follow-ups.

Set `MAX_REPLY_COMMENTS=0` to disable.

**What the limit ends.** At `CHECK_REPLIES` (no review ran, or a review ran and returned `NO_CHANGE`) the run stops with the reply unanswered: `DEDUP_SKIP` / `reply limit reached (n/N)` on the pure dedup path, and the upstream `NO_CHANGE` label and reason kept when a review ran (the paid run is not relabelled as a dedup). At the 0-finding re-review gate in `JUDGE_REVIEW` the limit does not end the run: it logs `Unanswered dev reply, but reply limit reached (n/N) — finishing the re-review without answering` and continues as if no reply were open, so the result is `NO_NEW_FINDINGS` (prior clean, or a quiet target merge) or a posted re-review. Before this fix both stops were `DEDUP_SKIP`, which discarded a paid re-review and repeated on every push.

**`REPLY_MODE=off`.** `CHECK_REPLIES` skips before fetching replies: `DEDUP_SKIP` with `no new commits; replies are off (REPLY_MODE=off)` (the checked-commit and target-merge prefixes are kept: `head already checked by an earlier run; replies are off ...`), no limit check and no note; an upstream `NO_CHANGE` keeps its label. See [replies.md](replies.md#reply-mode).

**Per-review count (`ENABLE_REPLY_LIMIT_PER_REVIEW` / `--reply-limit-per-review`, default off).** Both checks count only agent replies (reply footer) dated after the supersede-boundary review, so a newly posted review starts a fresh budget. `CHECK_REPLIES` makes one extra `getRepliesToReviewComments(prId, reviewIds, true)` call for this (no adapter change); the gate reads its own discussion. `MAX_REPLY_COMMENTS=0` still means unlimited and makes no extra call. See [replies.md](replies.md#reply-limit-note).

---

## 5b. Content-filter refusal

When the reviewer or judge call is refused (`ContentFilterError`, see [../llm/structured-output.md](../llm/structured-output.md)), the run posts one notice and ends `SKIP` with exit 0; it never posts FAILED and never gates the merge. Benchmark runs do not post: a reviewer refusal ends the run as an error as before, and a judge refusal proceeds with the unjudged findings.

- **Legacy.** `POST_FILTER_NOTICE` posts the approved notice (`src/review/content-filter.ts`) as a top-level comment with the normal review footer plus the fixed marker line `*Review not completed: content filter*` above it, so the commit-hash dedup stops a second post on the same head, comment-triggered runs included. `CHECK_PREVIOUS_REVIEWS` filters notices out of `previousReviews` (the same-head check reads them first), so the next push is a full first review with `review_number` counting only real reviews, and a reply is never answered from a notice. The head counts as checked (`checked_commit`).
- **Judge refused:** the same notice. Exception (owner-approved): a clean reviewer whose judge ran only to validate breadth/second-look/lens candidates still posts the clean review, the refusal is recorded, and those extra findings are dropped without a note.
- **Section judge refused** (`lens_judge:<name>`): never retried, priced and recorded in `content_filter`, produces no section and no block for that review, and never posts the notice. **Lens-only re-review judge refused:** the run falls back to the ordinary 0-finding re-review gate as if those candidates did not exist, recorded in `content_filter` (stage `judge`), no notice.
- **Bundled:** a refused bundle (reviewer or judge) is skipped and the others go on; the merged review then ends its Findings section with `Some files were not reviewed because the model's safety filters declined them.` No bundle producing a review while at least one was refused (all refused, or the rest NO_CHANGE or overflowed) posts the notice. A re-review whose other bundles are clean still posts the partial note (the quiet gate is skipped) and does not mark the head checked.
- **Breadth, second look, lens:** the pass is dropped like any failed pass (status stays `failed`) and the refusal is recorded.
- **Reply refused (legacy and inline):** the thread gets the short reply `I can't answer this one: the review model's safety filters declined it.` so the question counts as answered and is never re-sent (legacy: with the reply footer, `action: REPLY`; inline: with the normal answer marker; a refused multi-thread batch is split once, each thread re-asked in its own smaller call, and only a thread whose own call is refused gets the decline; a refused single-thread call is declined directly; every refusal is recorded). A clean re-review that was diverted to the refused reply still posts. The refusal is recorded; if the decline itself cannot be posted, legacy ends `SKIP`.
- **Record:** `action: SKIP` plus the `content_filter` array ([../../reference/usage-logging.md](../../reference/usage-logging.md)); the refused request's usage is priced into `cost_usd`.

---

## 6. Oversized Diff (fetch failure) — GitHub

When an adapter cannot fetch a PR's complete diff because it exceeds the provider's size ceilings, it throws `PrTooLargeError` (`src/vcs/adapter.ts`); `FETCH_DIFF` catches it and exits as a clean **SKIP**, never an ERROR — an AI review never gates a merge, so an unreviewable PR fails open.

Currently only `GitHubAdapter` raises it. GitHub's PR diff endpoint returns **406** past its render limits (~300 files / 20k lines / 1 MB); the adapter falls back to the `/compare` endpoint (no size ceiling), bounded by **>3000 changed files** and a **25 MB** download cap — either breach → `PrTooLargeError`. See [../vcs/adapter.md](../vcs/adapter.md). A non-size compare failure is a genuine error (run → ERROR, retried), not a skip.

---

## 7. Trigger Pre-Check (`IGNORE_COMMENT_AUTHORS`)

`CHECK_TRIGGER`, the first FSM state, runs before any VCS or model call. Off unless CI passes what started the run.

| Env var | CLI | Default | Effect |
|---------|-----|---------|--------|
| `TRIGGER_EVENT` | `--event <name>` | empty | What started the run, e.g. `pullrequest:comment_created`. Logged (`Trigger: …`) and recorded (`trigger` in `results.jsonl`). |
| `TRIGGER_COMMENT_AUTHOR` | `--comment-author <id>` | empty | Account id of the event **actor**. Logged and recorded. |
| `TRIGGER_EVENT_KIND` | `--event-kind <kind>` | empty (name rule) | From 0.0.46. `comment` or `other`: whether this event is a comment event, whatever its name. Overrides the name rule below. Case-insensitive, trimmed; any other value logs one warning and is ignored. |
| `IGNORE_COMMENT_AUTHORS` | none | empty (off) | Comma list of account ids. A comment event whose actor is listed → SKIP, exit 0. |

CLI wins over env; an empty or whitespace CLI value (how CI systems pass an unset parameter) falls back to the env value.

**Skips only when all hold:** a non-empty ignore list, a non-empty author, and a **comment event**. An author without an event never skips (one warning when the list is set); an event without an author never skips. A list set with neither value given warns once that it is inactive.

**What counts as a comment event:**
- With `TRIGGER_EVENT_KIND` set, the kind decides: `comment` makes any event a comment event, even one with no name, and `other` makes no event one. A kind given without an event or author has no effect.
- Otherwise the name decides: it contains `comment` (case-insensitive), or it is exactly `note`, `Note Hook` or `pull_request_review` (case-insensitive; these three from 0.0.46). That covers Bitbucket `pullrequest:comment_*`, GitHub `issue_comment`, `pull_request_review_comment` and `pull_request_review`, Azure `ms.vss-code.git-pullrequest-comment-event`, and GitLab `note` / `Note Hook`. Per-provider names: §9.
- A push or PR-update event is never a comment event by name: Bitbucket `pullrequest:created` / `pullrequest:updated`, GitHub `pull_request` / `push`, Azure `git.pullrequest.*` / `git.push` / `PullRequest`, GitLab `merge_request_event` / `Merge Request Hook` / `Push Hook`. Providers send an actor with every PR event (the pusher on Bitbucket `pullrequest:updated`), so a listed bot's push (Renovate etc.) is still reviewed.
- Not comment events by name: GitHub `pull_request_review_thread`, and `pull_request_review.submitted` (pass `github.event_name`, not `github.event.action` or `name.action`). Use `TRIGGER_EVENT_KIND` for these or for any name a relay invents.
- **Set the kind per event, never as a job-wide constant**, unless the job only ever receives comment events (an Azure reply pipeline fed by the comment service hook, a relay that forwards only notes). `TRIGGER_EVENT_KIND=comment` on a job that also runs on pushes makes a listed author's push skippable.

**Matching:** exact, after trim → strip one surrounding `{…}` → trim → lowercase on both sides. No wildcard, no substring (`bot` does not match `bot2`).

**Which id to pass:** the event **actor**, never the PR author and never the comment's original author. With the PR author, listing a bot would silence humans' comments on that bot's PRs. On Bitbucket `comment_resolved` / `comment_reopened` the actor is the person acting, which is the intent ("ignore events caused by this account"). Use a stable id, not a display name (mutable, not unique, may contain commas). The id field per provider is in §9.
- Bitbucket: `$.actor.uuid` from the webhook body (`account_id` works equally well; the matcher handles both), not `display_name` or `nickname`. A repository access token acts as an `app_user` with a different uuid in every repository, so no id list covers it; filter such bots in CI by `$.actor.type` instead (see [jenkins.md](../../reference/jenkins.md#bot-comment-filter)).
- The matcher lowercases both sides, which suits Bitbucket uuids, GitHub numeric ids and logins, Azure GUIDs and GitLab numeric ids. Avoid case-sensitive ids such as GitHub `node_id`.
- GitHub: filter commenters in the workflow's job `if:` rather than with `IGNORE_COMMENT_AUTHORS`, as the shipped workflow does. Under the default `queue: single`, an Actions concurrency group keeps at most one pending run, so an ignored run can replace a queued push run; `queue: max` keeps them all but is not used by the shipped workflow (see [github-actions.md](../../reference/github-actions.md#concurrency)).
- Azure: `resource.comment.author.id` (a GUID) from the comment service hook's payload, which the sample reply pipeline passes; how to find the agent's own GUID: [azure-devops.md](../../reference/azure-devops.md#skip-the-agents-own-comments-ignore_comment_authors).

Example, Bitbucket webhook + Jenkins Generic Webhook Trigger ([jenkins.md](../../reference/jenkins.md#webhook-variables)): the trigger variable `TRIGGER_COMMENT_AUTHOR` (JSONPath `$.actor.uuid`) reaches the agent directly, and the header variable `x_event_key` (`X-Event-Key`) is passed on as the event:

```groovy
withEnv(["TRIGGER_EVENT=${env.x_event_key ?: ''}"]) { sh 'node pr-review-agent.cjs ...' }
```

In CI prefer this env form over `--event` / `--comment-author` / `--event-kind`: an older bundle exits 1 on these unknown flags (rollout rule, §8).

**Caveat: an ignored event never catches up a dropped push.** An ignored comment event exits without looking at the PR. Today any event catches up: a comment event on a PR whose head moved reviews the new head. If CI dropped the preceding push event (Bitbucket `pullrequest:updated`, GitHub `pull_request` `synchronize`, an Azure build-validation run; a per-PR lock with skip-if-locked drops events that arrive during a run), the new head stays unreviewed until the next non-ignored event (push, human comment, retarget); if none comes, the PR can merge unreviewed. So:
- List an author only when CI **queues** rather than drops push events.
- Prefer listing bots that never comment in response to a push.
- Do not list the agent's own id under a dropping lock: its own comment event, fired when a long run posts, is often the event that catches up a push dropped during that run. The same applies to other review bots that comment on pushes, and to filtering these events in CI before the agent runs.
- Once bot comments are ignored or filtered, queue comment events too: a developer reply dropped by the lock otherwise waits for the next push or human comment. The reference Jenkins pipeline queues every event (see [jenkins.md](../../reference/jenkins.md#per-pr-lock)).

**Other cases:**

| Case | Behaviour |
|---|---|
| Push dropped by a skip-if-locked CI lock, then an ignored comment event | The new head is not reviewed until the next non-ignored event (see caveat) |
| `--force` / `--force clean` + listed author on a comment event | Runs anyway, one log line — the manual-replay lever |
| `--dry-run` | The list still applies (record has `dry_run: true`) |
| `--benchmark` / `--validate-prompt` | No check; no `trigger` field |
| A listed bot replies in the agent's thread | That run is skipped; the reply is still answered on the next non-ignored run (`CHECK_REPLIES` reads content, not triggers). The list suppresses runs, not replies |
| Agent account shared with a human | Do not list it: that human's comment events would stop triggering replies until the next event |
| `--vcs gitlab` / `VCS_PROVIDER=gitlab` | From 0.0.46, rejected at startup with one error line, exit 1, no record. The adapter is a stub, so the run never reaches `CHECK_TRIGGER`, whatever the event or author |
| `TRIGGER_EVENT_KIND=comment` with no event name and a listed author | SKIP; `skip_reason` reads `comment event by "<author>" …`, and the missing-event warning is not logged |

The agent's own comments are not auto-ignored: `AGENT_IDENTITY` / `BITBUCKET_USERNAME` never equal a webhook actor id, and looking the id up would cost a VCS call before the decision.

**Record:** `action: SKIP`, `skip_reason: '<event> by "<author>" matches IGNORE_COMMENT_AUTHORS'`, `review_number: 0`, PR fields `unknown`, `diff_size: null`, `cost_usd: 0`, and `trigger: { event, comment_author }`, plus `event_kind` only when `TRIGGER_EVENT_KIND` / `--event-kind` was given with a valid value (also on runs that are not skipped). The log line becomes `Trigger: <event> by <author> (event kind: <kind>)` in that case only. No distinct exit code — CI tells skipped from reviewed by `action` (see [usage-logging.md](../../reference/usage-logging.md#telling-skipped-from-reviewed-in-ci)).

---

## 8. Checked Commit from CI (`LAST_CHECKED_COMMIT`)

**Rule:** the head counts as already reviewed if it equals the last review footer's `Commit:` (§1, unchanged) **or** the checked commit passed by CI.

The footer only moves when a review is posted. After a no-post ending (`NO_NEW_FINDINGS`, a structured `NO_CHANGE`, a quiet reply, a reply limit) the footer still names an older commit, so every later event on the same head re-pays the delta review. The agent reports the head it genuinely checked as `checked_commit`; CI stores it per PR and passes it back on the next run.

| Env var | CLI | Default | Effect |
|---------|-----|---------|--------|
| `LAST_CHECKED_COMMIT` | `--checked-commit <hash>` | empty (off) | The `checked_commit` an earlier run reported for this PR. 12 to 64 hex characters (SHA-1 or SHA-256 heads), trimmed, case-insensitive; anything else logs one warning and is treated as unset. |

CLI wins over env; an empty or whitespace CLI value falls back to the env value. In CI use the env var (rollout rule below). If you do use the flag, write it as `--checked-commit="$X"`: an unquoted empty variable vanishes in the shell, and the flag then swallows the next argument as its value. The same applies to `--event` / `--comment-author` / `--event-kind`.

**Where it is read:** only in `CHECK_PREVIOUS_REVIEWS`, when previous reviews exist, the run is not forced and the footer same-commit check missed. `--force clean` / `--force re-review` are forced; CI's empty `--force ''` is not (the CLI runs it as `off`).
- **Match** → `CHECK_REPLIES`, exactly like the same-commit path: a pending reply is answered (`REPLY`), the reply limit applies (its own `skip_reason`), else `DEDUP_SKIP` with `skip_reason: head already checked by an earlier run and no unanswered questions`. The record gets `dedup_source: checked_commit`. One log line: `Source commit <head12> already checked by an earlier run (checked commit) — checking for unanswered replies...`.
- **Matching** is a prefix rule, because the stored value's length depends on the VCS: the shorter of value and head (at least 12 characters) must prefix the longer.
- **No match** (stale value, a newer push) → one log line (`Checked commit <value12> is not the current head <head12> — ignoring it`) and today's path.
- It never changes the delta base (`footerCommit..head`), and nothing else reads it. A first review, a footer match and a forced run never consult it, and log nothing about it. Dry-run consults it (read-only, like the footer) but never marks.

**Output: `checked_commit`.** The record carries `checked_commit` (the full `source_commit`) only when the run's head was genuinely checked:

| Marked (present) | Never marked (absent) |
|---|---|
| Review posted (`REVIEW` / `RE_REVIEW`) | Any `SKIP` or `ERROR` run, including an error after a mark (reply fetch, reply generation, reply post) and a reviewer response whose `findings` is null or not a list (it errors like a missing key) |
| Footer same-commit, zero-reviewable delta, target-merge skip (§2) or checked-commit match, ending `DEDUP_SKIP` or `REPLY` | `--dry-run`, `--benchmark`, `--force clean` / `--force re-review` |
| Coherent structured `NO_CHANGE` (`no_change: true`, zero findings), with or without a reply | A regex-only or self-contradicting `NO_CHANGE` (`no_change` plus findings, a bare `NO_CHANGE` line inside a finding) |
| `NO_NEW_FINDINGS`, single-pass or bundled, including the target-merge one (§2) | `POST_REVIEW`'s "empty or NO_CHANGE after cleanup" skip |
| 0-finding re-review that answers a reply, when the prior review was clean and nothing is still open, or when the target-merge rule (§2) would have suppressed the confirmation | The same reply when the prior review had findings or one is still open (today's next-event confirmation post is kept) |
| Pre-post race (another run already posted for this head) | A bundled run with an unreviewed file or a self-contradicting `NO_CHANGE` bundle |

Why a field and not `action`: `NO_CHANGE`, `REPLY` and `DEDUP_SKIP` each mix trustworthy endings with untrustworthy ones, and storing the head of a `SKIP` would suppress the review once the skip condition lifts. With nothing set, `checked_commit` is the only record change: an additive key on checked runs. Posted reviews carry it too; the footer already covers them, so CI needs no special case.

**CI contract** (the agent cannot check any of it):
1. **Key:** `vcs` + `workspace` + `repo_slug` + `pr_id` from the record. A head hash alone is shared by PRs from one source branch. `workspace` is the provider's owner scope: the Bitbucket workspace (`--workspace`, else `BITBUCKET_WORKSPACE`), the Azure organization (`AZURE_ORG`; the project is not recorded, and Azure PR ids are believed unique per organization, unverified), the GitHub owner from 0.0.46 (`--workspace`, else `GITHUB_OWNER`; bundles up to 0.0.45 logged `BITBUCKET_WORKSPACE` there, usually empty, so a GitHub key stored from those records changes once).
2. **This run's record:** `results.jsonl` appends and a run that fails before writing (argument or config error, crash) writes nothing, so the last line can belong to an earlier run in a reused working directory. Pick one:
   - **Jenkins:** the record whose `jenkins.job` / `jenkins.build` equal `$JOB_NAME` / `$BUILD_NUMBER`. Jenkins sets both.
   - **Any other CI, same recipe:** export `JOB_NAME`, `BUILD_NUMBER` and `BUILD_URL` to the agent from the CI's own run ids (per provider in §9). The record's `jenkins` field is built from exactly these three variables (null when all are empty), so the Jenkins recipe works unchanged, and the footer's `Review #N` links to the run.
   - **Any CI, no matching:** run in a fresh working directory, or delete `results.jsonl` before the run, then read its single line and check that its key (item 1) is this PR's.
   - **Any CI, own file (from 0.0.46):** set `USAGE_RECORD_FILE` to a path that receives only this run's record (overwritten, written next to the `results.jsonl` append, so not with `--log-usage false`). Delete it before the run: a run that fails before writing leaves the previous file. An older bundle ignores the variable and writes no file, so CI stores nothing (fail open).
3. **Store:** if that record has a non-empty `checked_commit`, overwrite the PR's value with it; otherwise store nothing. From 0.0.46 the agent emits it only for a 12–64 hex head (the input rule), so a provider that reports an empty or odd head never yields a storable value. Ignore `action` and the exit code. Never take the head from the webhook payload or from a CI variable such as a merge commit. Store inside the per-PR serialisation. Jenkins example: a declarative `post` section runs after a `lock` inside `steps` has released, so a queued build of the same PR could read before the write.
4. **Read:** at run start, inside the per-PR serialisation, not when the webhook is queued. Pass it as `LAST_CHECKED_COMMIT`. **Fail open:** if the value is missing, the read fails or the value is malformed, pass nothing (today's behaviour).
5. **Concurrency:** an older run finishing last is harmless. Its head was genuinely checked for this PR, and a newer head won't match it (at most one extra review). PR info (and so `checked_commit`) is read once, before the diff; the delta and file contexts are pinned to that head. The PR diff itself is re-read by PR id, so a push in between makes the reviewed content newer than `checked_commit`, the safe direction (at most one extra review). Unverified: whether any provider's PR diff endpoint can lag behind the head its PR API already reports.
6. **Optional hardening (retarget):** store the record's `target_branch` alongside, and withhold the value when the PR's current destination differs.
7. **Rollback:** stop passing the value. If the CLI flag is used, stop before rolling back the bundle.
8. **Store choice is CI's.** Jenkins: build variables on the build (for ephemeral agents such as a fresh pod per build; read by a bounded walk back through previous builds), a per-PR file on persistent storage, or a Bitbucket commit build status with a per-PR key. A build status must be `SUCCESSFUL` only: it can count toward "minimum successful builds", and the AI review must never gate a merge. Trade-offs and snippets: [jenkins.md](../../reference/jenkins.md#checked-commit-state). Other providers: §9.

The input is VCS-agnostic: it compares with `PRInfo.sourceCommit`. Bitbucket and GitHub always fill it. Azure takes `lastMergeSourceCommit`; from 0.0.46 a PR without it fails the run (`ERROR`, retried on the next event) instead of reporting `''` (whether an active PR can lack it is unverified). An empty head (possible up to 0.0.45) never matches a checked commit; from 0.0.46 it is also never emitted as `checked_commit` (older records can carry `""`, so CI stores only a non-empty value). GitLab is rejected at startup (§7).

**Rollout rule:** commander rejects an unknown option with exit 1, and CI wrappers that tolerate a failed step (Jenkins `catchError`, Azure `continueOnError`, GitHub `continue-on-error`) hide the failure. A bundle without this change therefore fails every run that passes `--checked-commit`, even with an empty value. Pass the flag only once the bundle you run contains it, and stop passing it **before** any bundle rollback. The env var has no such hazard, so it is the recommended CI path. The same applies to `--event` / `--comment-author` / `--event-kind` (§7): in CI prefer `TRIGGER_EVENT` / `TRIGGER_COMMENT_AUTHOR` / `TRIGGER_EVENT_KIND`.

**Known limitations:**
- **Retarget.** Today a same-head retarget is already deduped when the last *posted* footer names that head. The checked commit extends this to no-post endings: once CI stores head H, retargeting the PR without a push skips the review of the new target's diff, where today that event re-reviews (the footer names an older head). Mitigation: contract item 6.
- **Shared heads.** Correctness across PRs that share a head depends on CI keying per PR (item 1).
- **Deleted review.** Once CI stores head H (any posted review does, as does any later run at H), deleting the agent's latest review no longer brings a re-review at H: the older footer misses but the stored H matches. Today that event re-reviews. H was reviewed, so nothing unreviewed is skipped; use `--force` to re-review a head CI has stored.

---

## 9. Per-Provider Wiring

What CI passes for §3, §7 and §8, per setup. The agent logic is the same everywhere; only the names, ids and stores differ. Values marked unverified were not tested live.

| CI setup | Comment events (`TRIGGER_EVENT`) | Push events | Actor id (`TRIGGER_COMMENT_AUTHOR`) | Retarget starts a run? | Checked-commit store | This run's record (§8 item 2) | Reference |
|---|---|---|---|---|---|---|---|
| Bitbucket Cloud webhook + Jenkins | `pullrequest:comment_created`, `_updated`, `_deleted`, `_resolved`, `_reopened` (header `X-Event-Key`) | `pullrequest:created`, `pullrequest:updated` | `$.actor.uuid` (or `account_id`); access-token bots by `$.actor.type` in CI | Yes: `pullrequest:updated` | Build variables, a per-PR file, or a per-PR commit build status (`SUCCESSFUL` only) | Match `jenkins.job` / `jenkins.build`; Jenkins sets `JOB_NAME` / `BUILD_NUMBER` / `BUILD_URL` | [jenkins.md](../../reference/jenkins.md) |
| Bitbucket Pipelines (`pull-requests:`) | None: no comment trigger, so replies wait for the next push | Every run is a push to the PR's source branch; no event name to pass | None (`BITBUCKET_STEP_TRIGGERER_UUID` is the pusher; do not feed it to the ignore list) | No (unverified) | None native; leave `LAST_CHECKED_COMMIT` unset (every run is a new head, so it saves almost nothing) | Each step starts in a fresh container: the single line; `BUILD_NUMBER=$BITBUCKET_BUILD_NUMBER` optional | — |
| GitHub Actions | `issue_comment`, `pull_request_review_comment`, `pull_request_review`: pass `${{ github.event_name }}`. The shipped workflow subscribes to `issue_comment` only and passes no trigger env (it filters in the job `if:`) | `pull_request` (`opened`, `synchronize`, `reopened`) | `${{ github.event.sender.login }}` or `sender.id`; filter commenters in the job `if:`, not with `IGNORE_COMMENT_AUTHORS` (§7) | Yes in the shipped workflow: `pull_request` type `edited`, filtered in the job `if:` to `github.event.changes.base` (not yet run live) | Recommended: per-PR commit status on the checked head; the shipped workflow stores none | Hosted runners start clean: `rm -f results.jsonl` and read the single line, or `USAGE_RECORD_FILE` (0.0.46+); or `JOB_NAME=${{ github.workflow }}`, `BUILD_NUMBER=${{ github.run_id }}-${{ github.run_attempt }}`, `BUILD_URL=${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}` | [github-actions.md](../../reference/github-actions.md) |
| Azure DevOps: build validation + "Pull request commented on" service hook | `ms.vss-code.git-pullrequest-comment-event`, the live-validated service-hook event of the reply trigger, classified as a comment by name. The sample reply pipeline passes it as a literal, because only that hook starts it (the payload's `eventType` is unverified and unused). The reply pipeline receives only comment events, so `TRIGGER_EVENT_KIND=comment` (0.0.46+) is safe there | Build validation runs per push, with no event name (`$(Build.Reason)` = `PullRequest`, never a comment event) | `resource.comment.author.id` (GUID) from the payload, passed by the sample reply pipeline; none in build validation | Unverified whether a target-branch change re-queues build validation | None shipped; recommended PR properties, alternative build tags (both unverified) | `JOB_NAME=$(Build.DefinitionName)`, `BUILD_NUMBER=$(Build.BuildId)`, `BUILD_URL=$(System.CollectionUri)$(System.TeamProjectId)/_build/results?buildId=$(Build.BuildId)` (both samples map them); self-hosted agents can reuse the directory, so also `rm -f results.jsonl` (the samples do) or use `USAGE_RECORD_FILE` (0.0.46+) | [azure-devops.md](../../reference/azure-devops.md) |
| GitLab | **Unsupported:** `--vcs gitlab` exits 1 at startup from 0.0.46 (stub adapter; older bundles fail the run at the first adapter call). The name rule already treats `note` / `Note Hook` as comment events for a future adapter; MR pipelines (`merge_request_event`) have no comment source, so notes would need a webhook relay | — | — | — | — | — | — |

Other CI systems on Bitbucket webhooks (TeamCity, Buildkite, a relay) get the same event names and actor ids as the Jenkins row. They need the same three pieces: per-PR serialisation, a per-PR store and this run's record. TeamCity sets `BUILD_NUMBER` itself, so also export `JOB_NAME` before matching on `jenkins`.
