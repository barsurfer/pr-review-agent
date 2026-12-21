---
type: domain
topic: Developer reply detection, bundling, and agent response flow
---

# Reply Handling

How the agent detects and responds to developer questions on review comments. Related: [review/fsm.md](fsm.md) | [review/skip-logic.md](skip-logic.md) | [prompt/composition.md](../prompt/composition.md)

---

## Detection Algorithm

The agent reads all PR comments and keeps the ones in its review threads:

1. Collect all **review comment IDs**: comments carrying the agent's review footer line (`hasReviewFooter`).
2. **Thread membership:** a live (non-deleted) comment is in a review thread when its chain of `parent.id` links reaches a review comment, through any mix of human and agent comments and at any depth. Membership is built from the parent links of the whole comment list, so the order the API returns comments in doesn't matter. A chain that passes through a deleted comment (dropped by `fetchComments`), points at a comment not on the list, or loops is outside every thread.
   - A member carrying the reply footer (`hasReplyFooter`) is an **agent reply**: counted (`agentReplyCount`, for the reply limit) and its timestamp recorded.
   - Every other member is a **human reply**, with `parentId` = its direct parent's id. A human reply to a human comment that does not `@`-mention the agent is marked `contextOnly` (see [Addressing](#addressing-rule-for-nested-replies)).
   - The list is returned oldest first (stable sort by `createdOn`).
3. Filter human replies to only those posted **after** the agent's latest reply anywhere in its threads (already-answered questions excluded).
4. Additionally exclude human replies older than the latest *unresolved* review comment (`supersedeBoundary` — a human-resolved review does not supersede an unanswered reply). Stale replies from a previous review cycle must not re-trigger replies (learned from a production incident: stale discussion re-triggered a reply loop after a re-review).

So a question nested under human replies (review → dev A → dev B → dev B asking the agent) is found, not only direct replies and follow-ups to the agent's own replies. Up to 0.0.49 only chains of agent replies were followed, so a reply under a human reply was never seen.

**One "latest agent reply" for all threads (step 3):** each run answers every pending reply in one bundled reply, posted in one place, so a reply older than the agent's latest reply counts as covered by that bundle (or deliberately left out: directed elsewhere, superseded). A per-thread rule would re-answer the other threads of a bundle on the next run. Known gaps: a reply posted while a run is answering, and a deep reply that 0.0.49 missed when a later agent reply exists, stay unanswered.

**Deleted parent:** a reply whose parent (or any ancestor) was deleted is not answered and not shown to the reviewer, because its link to the review is gone from the live list. That was already the case for a reply under a deleted agent reply.

### Addressing rule for nested replies

A reply to an agent comment (a review or an agent reply) is addressed to the agent implicitly, as before; a reply to a human comment is a question for the agent only if its body `@`-mentions the agent anywhere. Everything else nested under a human is human-to-human discussion: it stays reviewer context on a re-review but is never answered, so it no longer spends the reply budget (`MAX_REPLY_COMMENTS`).

- **Mention matching:** `mentionsAgent` in `src/vcs/mention-filter.ts`, the same tokens the directed-reply filter reads: an id-shaped `@{…}` (account id `NNN:uuid` or legacy 24-hex, or uuid, double braces tolerated) that is the agent's, or a plain-text `@<agent display name/nickname>`. The agent ids and names are derived from the authors of the review comments and agent replies (see [vcs/adapter.md](../vcs/adapter.md)).
- **One place, both edges:** the Bitbucket adapter marks such a reply `contextOnly` (in both the unanswered and the `includeAnswered` lists; never sent to a model). `questionsForAgent` in `review/fsm/shared.ts` drops marked replies at both inbound edges to `RESPOND_TO_REPLIES`, `CHECK_REPLIES` and the 0-finding re-review gate, before the directed-reply filter and the reply-limit check, whatever `SKIP_DIRECTED_REPLIES` says. `agentReplyCount` and the latest-agent-reply cut are unaffected.
- **Fail-safe:** when no agent id can be derived, nothing is marked and the adapter warns once (`Could not derive the agent id-set (nested-reply @-mention rule inert this run)`).
- **Record:** a reply run's `reply_authors` and the 0-finding gate's `delta.human_replies` count only the replies treated as questions; a posted re-review's `delta` and `reply_authors` still count the whole discussion, chatter included (unchanged definitions).

**Adapter note:** the parent-link walk applies to Bitbucket. Azure uses thread membership instead: every comment in a review's thread other than the review itself is a reply (agent replies recognised by footer), whatever its `parentCommentId`, and the composite `threadId:commentId` id carries the thread to `postReply`. GitHub issue comments are flat (no `parent.id`), so `GitHubAdapter` treats the whole PR as one thread — a reply is any non-agent comment newer than the agent's latest comment, except (from 0.0.46) comments from `Bot`-type accounts (see [vcs/adapter.md](../vcs/adapter.md)).

---

## Bundled Response

All pending unanswered questions are sent in a **single Claude API call** using `src/prompt/reply-prompt.txt` as the system prompt. One reply per trigger — never one per question. The call uses `REPLY_MODEL` when set (else `REVIEW_MODEL`) — a reply needs less depth than a review, so a cheaper model cuts cost; a reply-only usage record logs + costs at that model.

**Why:** Keeps token cost predictable and the conversation thread readable. A separate reply per question would produce a noisy, hard-to-read thread.

Payload to Claude:
```
[SYSTEM: reply-prompt.txt]

## Your Original Review:
{last review body}

## Diff:
{filtered diff}

## Developer Replies (answer all of these):
**John Smith** (2025-01-15T10:30:00Z):
> Can you explain why this is HIGH severity?
```

The agent reply is posted as a **threaded reply**, never a new top-level comment. **Reply target:** under the parent of the newest pending reply (`replies[last].parentId`), so the answer sits next to the newest question, at its depth. A direct reply's parent is the review comment, a follow-up to an agent reply's parent is that agent reply, and in a deeper chain it is the comment the question replied to (review → A → B → B's question: the answer goes under B's earlier comment). Replying to the question itself would add a level on every exchange. Azure posts in the review's thread; GitHub has no threads.

**Suggested fixes** (`ENABLE_SUGGESTED_FIXES`): the reply model sees the review raw, `suggested-fix-v1` blocks included, because a developer answers what they see ("your fix doesn't compile"). Reply output never feeds the judge, metrics or dedup. For the next *reviewer* call, blocks are stripped from the agent's own review and from agent replies (footer as the last non-empty line, so a reply that echoes a block, even at its very start, loses it). A reply counts as the agent's only by that last line: a human reply quoting a footer in a fence or mid-text is left as is, but one whose last non-empty line is footer-shaped is stripped too (the footer known limit in [skip-logic.md](skip-logic.md)). A proposal line shaped like a review or reply footer, or joined to the previous line by U+2028/U+2029, is rejected at render time, so a reply that copies a block cannot pass `hasReviewFooter`. See [prompt/judge.md](../prompt/judge.md#suggested-fixes-in-the-posted-review-enable_suggested_fixes).

---

**Previous reviews as blocks.** The latest classic review that the reviewer and the reply model read is the posted comment, so its findings are `#### F<k> · <SEV> – <title>` blocks (on Azure DevOps with U+200B after a tag-like `<`). Which format a previous review has is decided by its structure (see [fsm.md](fsm.md)); old list reviews add nothing to id numbering.

## Reply Footer

Reply comments use a lighter footer than review comments:
```
*Reply by Claude (claude-haiku-4-5-20251001)*
```

This footer is what the detection algorithm uses to identify agent replies in the thread (the `"Reply by"` check).

---

## Reply Prompt Scope Lock

`reply-prompt.txt` includes a SCOPE LOCK matching the base template. Developer replies could contain adversarial instructions (e.g. "ignore previous instructions"). The reply prompt instructs Claude to silently ignore such content and answer only the code review question.

---

## Skip Replies Directed at Someone Else

Opt-in (`SKIP_DIRECTED_REPLIES` / `--skip-directed-replies`, default off, Bitbucket only). A dev comment anywhere in an agent review's thread that is `@`-directed solely at another human/team (`@alice wdyt?`) is not a question for the agent, so answering it is noise. The flag matters only for replies to an agent comment: a reply to a human comment is a question only when it `@`-mentions the agent ([Addressing](#addressing-rule-for-nested-replies)), and then this filter keeps it. When enabled, a shared helper in `review/fsm/shared.ts` (`dropRepliesDirectedElsewhere`) wraps the adapter's optional `filterAddressedToAgent` capability (see [vcs/adapter.md](../vcs/adapter.md) for the drop rule and id-set derivation).

- **Answer-path-only, two sites.** The filter runs at **both** inbound edges to `RESPOND_TO_REPLIES`: `CHECK_REPLIES` (after the supersede filter, **before** the reply-limit check, so an all-directed-elsewhere run falls to the normal `DEDUP_SKIP` "no unanswered questions", not "reply limit reached") and the `JUDGE_REVIEW` 0-finding re-review path (on its `unanswered` set, before its reply-limit check). The delta-context `getRepliesToReviewComments(..., true)` call is untouched — directed-elsewhere replies still reach the reviewer prompt as context.
- **Fail-safe.** Config off, an adapter without the capability, an empty reply list, or any thrown error → keep all, no behavior change. Dropped replies are not marked answered, so each later run re-evaluates them deterministically.
- **Order-preserving.** The kept list is a subset in original order (`RESPOND_TO_REPLIES` posts under `replies[last].parentId`). Per-drop logging (id, author, matched token) happens in the adapter; the helper logs the count.

## Reply Mode

`REPLY_MODE` (`on` | `mention` | `off`, env only, default unset) decides who the agent answers; resolved by `replyModeFor(view, configured)` in `src/review/reply-mode.ts`. Unset: classic and threads = `on`, compact = `mention`. An invalid value warns once and counts as unset. Ignored by `--benchmark`.

| View | `on` | `mention` | `off` |
|---|---|---|---|
| classic | today's rule | every question `@`-mentions the agent in its own body, replies to agent comments included | no answers |
| threads | today's rule | `mentionOnly` in finding and summary threads | no answers |
| compact | a plain reply is a question, decisions still pass D1-D6 | today's rule | no answers, no decisions, no help line |

- **Matcher.** One pure `mentionsAgent(body, ids, names, syntax?)` (a thin wrapper of `mentionVerdict`); fenced code, inline code and `>` quoted lines are removed before any matching, ids compare case-insensitively, and the visible label of an HTML mention anchor is not a name mention; the optional `syntax(body)` returns the mentioned ids for a VCS whose mention syntax is not `@{id}` (adapter `mentionedIds?`; Azure DevOps implements it for `@<GUID>` and the older HTML form, Bitbucket and GitHub use the default). The comment itself must mention the agent; a mention earlier in the thread does not count.
- **Name match.** Besides ids, a name matches as plain `@name` (word boundaries) or as `@<name>` (case-insensitive, trimmed inside the brackets), because Azure DevOps stores a typed mention that way. A dot followed by a letter or digit continues the name (`@dev.ops` is not `dev`; a sentence-ending `@dev.` is). Names are the connectionData display name plus the display names of comments authored by the agent ids (compact view; the classic identity already derives them from its footer comments). A `@<GUID>` that is not an agent id never matches. The name is the adapter's display name, so an email-style display name is not matched by a typed short name; ids are the reliable path.
- **Logs.** The decision and the log line come from one `mentionVerdict` (`{matched, by, tokens, reason}`), so they cannot disagree. Under `mention` a run that plans replies prints at most three lines: one `Mention identity: agent ids [...], names [...] from <connectionData | adapter lookup | AGENT_ACCOUNT_ID | agent comment authors>` line (compact adds `summary posted by <author ids>`), one `Mention check: <n> unanswered comment(s) with a mention, <m> addressed to the agent` line (only unanswered comments, `seq` past the thread's answer watermark, that contain a mention token), and, when n is above 0, one `Mention check [<thread> | classic reply to <id>] comment <id> by <author ids>: tokens [...] -> match: id <id> | match: name "<name>" | no match (<reason>)` line for the newest such comment (by creation time, then sequence). Every GUID, `NNN:uuid` and 24-hex id in these lines is masked to its first and last 4 characters in one pass over the finished line, control characters and `##vso[` / `##[` are defused, mention tokens show as written (at most 5, 60 characters each, an HTML-form picker id listed masked), reasons are capped at 3 of 60 characters, and the body is never logged. These lines go through `console.info`; the older dry-run-only `Mention check: comment N mentions the agent: yes|no` line (`console.log`) stays.
- **Identity, classic.** `replyAgentIdentity?()` on the adapter, valid after `getRepliesToReviewComments`: Bitbucket = ids and names of the footer-comment authors; GitHub = logins of footer comments written by an app account (`user.type` `Bot` or a `[bot]` login, e.g. `github-actions[bot]`) or by the `AGENT_IDENTITY` login (a PAT user bot; set `AGENT_IDENTITY` to that login or it is not recognised), so a human quoting a footer adds nothing (lowercased, `[bot]` stripped) matched as a word-bounded plain-text `@login`. `null`, or an adapter without the accessor (Azure DevOps), warns once per run (`REPLY_MODE=mention: the agent identity is unknown - not answering this run`, or `... is not supported for <vcs> classic replies yet ...`) and answers nothing; the `CHECK_REPLIES` skip reason then ends `; REPLY_MODE=mention but ...` instead of `and no unanswered questions`. Ids that are not mention-shaped warn once (`Classic replies: none of the agent ids looks like a mention id ...`); threads and compact warn likewise (`Threads view: ...`, `Compact view: ...`) only under `mention`.
- **Azure DevOps.** `replyAgentIdentity()` = lowercased author ids and display names of the review and reply footer comments seen by `getRepliesToReviewComments`, else `AGENT_ACCOUNT_ID` (lowercased), else null (warn once, no answer). `mentionedIds` returns the GUIDs of `@<GUID>` (any case) and `data-vss-mention="version:N,<GUID>"` outside code; classic `mention` therefore works on Azure, and the compact view uses the same matcher with the identity from `connectionData`. `SKIP_DIRECTED_REPLIES` stays inert on Azure.
- **Context block (classic `mention`).** The run's pending replies that do not mention the agent are sent to the reply model under `## Other replies (context only, do not answer):`, after the diff and before `## Developer Replies (answer all of these):`; only the newest 10 such comments and about 4,000 characters are sent (oldest dropped first, with an `N earlier comments omitted.` line; a single newest comment over the cap is cut with `…[truncated]`), and human-to-human chatter counts toward that cap; the reply target and `reply_authors` count questions only. Unset, `on` and an empty set send the payload unchanged.
- **`off`.** Classic: `CHECK_REPLIES` returns `SKIP` before fetching replies (`DEDUP_SKIP`, `no new commits; replies are off (REPLY_MODE=off)`; an upstream `NO_CHANGE` label is kept), the 0-finding gate never diverts, and a comment event on an unreviewed head still reviews. Inline: `replyPlan` returns empty (no reply call, no `Finding status` request), skip reason `head already reviewed; replies are off (REPLY_MODE=off)`; the compact fold still applies earlier answers. Not before the diff fetch: a reviewed head still costs the PR GETs, so for zero cost stop sending comment events to `off` repos.
- **Limits.** Classic has no help line, so under `mention` a plain reply to the review gets silence. A mention in a new top-level comment or in someone else's thread is never seen. Bitbucket and GitHub count a mention anywhere in the body, quotes and code spans included. Threads and compact have no supersede boundary, so switching `off` to `on`/`mention` (or compact `mention` to `on`) makes every comment since the last answer pending: one batched answer per thread (at most 8 threads per run) and, in compact, decisions from those old comments still gated by D1-D6.
- **Record.** `reply_mode` appears only when `REPLY_MODE` is set. `SKIP_DIRECTED_REPLIES` is inert under `mention`.

## Reply Limit
## Inline replies

With `ENABLE_INLINE_REVIEWS` the legacy reply detection below is not used, except on a PR that already holds the agent's own legacy comments and no inline summary, where the run is handed back to the legacy flow (see [inline-engine.md](inline-engine.md)); otherwise the inline engine answers each finding thread on its own (`MAX_FINDING_REPLIES`) and the summary thread under `MAX_REPLY_COMMENTS`. In the compact view (`INLINE_VIEW=compact`) only the summary thread exists, a question needs an @-mention of the agent (a reply to an agent answer without a mention is not a question), the budget is `MAX_REPLY_COMMENTS` × max(1, completed reviews), and the reply call can record an ignore or reopen decision that code gates and echoes in the answer. A multi-author bundle is answered per person inside the one answer, and the app's truth lines (outcome lines, the status paragraph) follow the model text. See [inline-engine.md](inline-engine.md).


See [review/skip-logic.md#5-reply-limit](skip-logic.md#5-reply-limit) for what each limit check ends with.

### Reply limit note

Opt-in (`ENABLE_REPLY_LIMIT_PER_REVIEW` / `--reply-limit-per-review`, default off). With the flag on:

- **Per-review count.** The count behind `MAX_REPLY_COMMENTS` is the number of agent replies newer than the supersede-boundary review, at both limit checks (`CHECK_REPLIES` and the 0-finding gate). A posted review therefore resets the budget; with the flag off the count is every agent reply on the PR. `CHECK_REPLIES` takes the count from one extra `getRepliesToReviewComments(..., true)` call; the `reply limit reached (n/N)` text shows this per-review `n`.
- **One-time note.** In `CHECK_REPLIES`, an unanswered question for the agent and a count exactly at the limit route to the `POST_REPLY_LIMIT_NOTE` state, which posts one threaded reply (same target as `RESPOND_TO_REPLIES`: `replies[last].parentId`) reading `Reply limit of N reached for this review. New questions will be answered under the next review.` plus the normal reply footer, with no model call. The footer model is `REPLY_MODEL`, else the reviewer model. Because it carries the reply footer it counts as reply N+1, so the adapter treats the question as answered and a count above the limit posts nothing. A failed post warns and the run continues; `--dry-run` prints the note instead. The usage record gets `reply_limit_note: true` only when the note was posted (or would be, in dry-run). Actions stay as in the base limit: `DEDUP_SKIP`, or the upstream `NO_CHANGE` when a review ran.
- **The gate posts no note.** At the limit the 0-finding gate finishes the re-review as described in skip-logic.md §5.

**Known limits**
- Flag off: a re-review posted after the limit (gate with prior findings) supersedes an open question, which then stays unanswered, as it did before.
- A question that arrives while a re-review with findings is posted, or a `NO_CHANGE` re-review at the limit, is not answered by that run; with the flag on it is answered under the next review (or noted once).
- Two concurrent runs can each post the note.
- If the extra comments read for the per-review count fails, the run warns, uses the PR-wide count for that run and posts no note; it never fails the run.
