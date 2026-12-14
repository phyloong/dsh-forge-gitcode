---
description: "Serve the experimental forge registry for GitCode hosts through the AtomGit CLI on the host."
kind: "package-reference"
---

# dsh-forge-gitcode

## Summary

Read GitCode.com pull requests for `ctx.forge` with the AtomGit CLI (`gc`, also installed as `gitcode`) that is already
signed in on the host. Each poll reads state, changed lines, checks from the Actions v8 API, reviewer approvals, merge
rules, unresolved threads, and closing issues; the changes view reads the diff pinned to the head, the commits, and the
review threads. It writes conversation comments, review decisions, thread resolutions, and merges.

GitCode calls these change requests **pull requests** and serves their pages under `merge_requests/`.

## Why this is not a GitLab provider clone

GitCode's REST v5 answers in **GitHub's** shape, not GitLab's. The mapping was written against GitCode's own fields:

| Concern | GitCode reality |
|---|---|
| Change request route | `repos/{owner}/{repo}/pulls/{number}` |
| Repository path in a URL | Inlined **unescaped**: `repos/o/r/pulls/7`. A percent-encoded path answers `HTTP 404`. |
| Review threads | `pulls/{n}/comments`; a list entry is a discussion whose replies nest in `reply` |
| Inline comment detail | The list carries only line numbers; `pulls/comments/{id}` carries `new_path`, `old_path`, `base_sha`, `is_outdated`, `position` |
| Checks | Actions **v8** API: `/api/v8/repos/{o}/{r}/actions/runs?branch=…` filtered to `head_sha` locally |
| Merge rules | `mergeable` plus `mergeable_state` with one boolean per rule |
| Changed lines | Not on the detail; summed from `pulls/{n}/files` |
| Approvals | Counts in `mergeable_state`; there is no `reviews`/`approvals`/`notes` endpoint |
| Draft review | None; a comment is published when it is written |

## Install

This is a DSH bundle: it declares `dsh.bundle.patch`, so installing it inserts one `forge-gitcode` row beside the forge
registry that the Forge bundle already mounts. Nothing else has to be edited.

```bash
cd dsh-forge-gitcode
npm test    # builds lib/ and runs the offline suite; lib/index.js is the bundle entry
```

Then install the directory as a bundle, either of these two ways:

- In DSH open **Plugins → Add plugin** and choose this directory.
- Or use the Plugin Manager's `install_bundle` action with the absolute path as `target`.

The row it inserts is:

```yaml
- id: forge-gitcode
  name: 'dsh-forge-gitcode'
  config:
    hosts: [gitcode.com]
```

The package is `private` and unscoped, so it cannot collide with a published package. After installing, sign in with
`gc auth login` if you have not, then open a GitCode pull request in the Forge panel.

The provider runs `gc` as a host process. Sign in once with `gc auth login`. `gc api` sends every request to the host
its own credentials belong to, so a provider instance reads and writes **only the first configured host**; the other
hosts only have their URLs served.

### Configuration

| Key | Default | Meaning |
|---|---|---|
| `gcCommand` | `gc` | Executable name or absolute host path |
| `hosts` | `[gitcode.com]` | Hosts served; only the first is reachable |
| `timeoutMs` | `30000` | Deadline for one `gc` invocation |
| `maxOutputBytes` | `8388608` | Captured bytes per stream, and combined bytes of one review read |
| `maxReviewThreads` | `1000` | Most threads one review read returns |
| `maxCommits` | `250` | Most commits a listing returns, the oldest ones |
| `maxConcurrentRequests` | `4` | Bound for concurrent `gc` processes |

## Delivery families across repositories

A delivery that spans several repositories ships as several pull requests that name the **same issue**. Opening one of
them should show the others beside it, so `provider.familiesFor(ref, signal)` walks from one pull request to its family:

```ts
const family = await provider.familiesFor(compilerPr, signal)
// family.issues    → [gitcode.com/Cangjie/cangjie_compiler#1471]
// family.siblings  → [Cangjie/cangjie_test#2554]
```

`src/family.ts` also offers `familiesOf(results)` for grouping snapshots a caller already holds, which costs nothing.

### How the walk works, and why

The walk is two calls per linked issue: the pull request's own links, then the pull requests those issues link.

| Step | Call | Why |
|---|---|---|
| 1. The starting pull request's issues | `pulls/{n}/issues` | Authoritative: resolves closing keywords host-side and names each issue's own `repository.full_name` |
| 2. The pull requests of each issue | `gc issue prs <n> -R <owner>/<repo> --json` | Returns every pull request linked to one issue, across repositories, in one call |

**Measured: ≈1.3 s per direction, symmetric, `truncated: false`.** Step 2 is the host's own link table; the two earlier
attempts were both wrong and are recorded here so they are not retried:

- **Listing a repository's pull requests and reading each one's issues** took *over three minutes* for two
  repositories and still missed a sibling past its enumeration bound (200 s, zero siblings, `truncated: true`).
- **`pulls?search=<number>`** narrows server-side and is fast, but it is a text match, not a link check: searching
  `1471` in `Cangjie/cangjie_test` also returns `#2772`, whose only relation is `cangjie_runtime#1450`. Every hit would
  need a confirming read, and the repository set has to be enumerated by owner because no cross-repository pull
  request search exists.

`gc issue prs` needs no confirmation step: it answers with the issue's linked pull requests as the host records them.

### Where the data comes from

The issue page renders `linked_merge_requests` from GitCode's issue-and-PR service, which is reached through the site's
`/issuepr/api/v1/...` proxy and is not part of the public `/api/v5` surface that `gc api` exposes; the v5 issue object
carries no such field, and `issues/{n}/linked_merge_requests`, `/related_merge_requests`, and `/pulls` all answer 404.
The CLI's `issue prs` command reaches that service, so the provider uses it rather than re-deriving the family by
search. Its answer matches the issue page exactly: for `Cangjie/cangjie_compiler#1471`, both name
`Cangjie/cangjie_compiler#2489` and `Cangjie/cangjie_test#2554`.

### Bounds

- **The host's link table is authoritative.** A pull request that merely mentions an issue URL in its body is not a
  sibling; only a recorded link is. `Cangjie/cangjie_compiler#2412` and `Cangjie/cangjie_runtime#2035` cite issue
  `1471` in their bodies but link `#1178`, so neither belongs to its family.
- **An unreadable link list marks the family incomplete.** `truncated` reports that rather than presenting a partial
  family as complete.
- **The issue listing is authoritative, not the body.** Reading the body with a regular expression would flatten every
  issue onto the pull request's own repository and hide the cross-repository case entirely.

## Understand the implementation

| Source | Responsibility |
|---|---|
| `src/index.ts` | Configuration validation, provider registration, and command rule registration |
| `src/gc.ts` | The `gc` runner: scrubbed environment, timeout, output limit |
| `src/api.ts` | REST reads and writes, explicit paging, failure mapping |
| `src/urls.ts` | Remote and pull-request URL parsing, unescaped repository paths |
| `src/status.ts` | Pull request schema and the mapping onto the status vocabulary |
| `src/checks.ts` | Head checks from the Actions v8 API |
| `src/review.ts` | Threads from comments, with a per-comment position read |
| `src/diff.ts` | Pinned patches, comparisons, merge bases, file text, line counts |
| `src/activity.ts` | Conversation comments, review notes, and operation log entries |
| `src/viewer.ts` | Per-repository lists of the signed-in user's pull requests |
| `src/writes.ts` | Comments, reviews, thread writes, merges, state changes |
| `src/commands.ts` | The `gc` command rule that forge-session binds pull requests by |
| `src/family.ts` | Grouping of pull requests into cross-repository delivery families by shared issue |
| `src/siblings.ts` | The walk from one pull request to its family, through the issue link table |

## Known limitations

- **`familiesFor` costs about a second.** It makes one `gc issue prs` call per linked issue, so a panel should call it
  when a pull request is opened rather than on every poll.
- **The three lists use the host's own scopes.** Without a repository, each list reads `user/pulls?scope=`, with the
  values the dashboard's pull request page uses: `created_by_me` for `authored`, `need_my_approve` for
  `review-requested`, and `need_my_review` for `involved`. Measured here, `need_my_approve` is a subset of
  `need_my_review`, so `involved` already contains everything awaiting approval. `assigned_to_me` exists too but no
  `ForgeViewerFilter` names it.
- **A scoped listing ignores `state` and empties when given one.** The query always asks `state=all` and applies the
  requested state here; `user/pulls?state=open&scope=need_my_review` answers nothing while `state=all` answers 15.
- **An out-of-date thread carries its hunk.** The host keeps no hunk with a comment, so it is cut from the file's text
  at the commit the comment names; the panel shows that excerpt rather than omitting the card's context.
- **No draft review.** `submit-pending`, `discard-pending`, and `add-pending` report `unsupported`; a review is written
  as one decision plus its inline comments.
- **No automatic merge or branch update** through the API, so snapshots carry no `autoMerge` and offer no
  `branchUpdates`.
- **A review that fails after writing its inline comments reports `unknown`**, because those comments are already on
  the host.
- `reactions`, viewed-file marks, and image rewriting in descriptions are not read.

## Dev note

`npm test` runs the offline suite. `GC_LIVE=1 npm test` adds the live smoke test, which needs a signed-in `gc` and
reads `atomgit-cli/cli#660` and its linked issue.
