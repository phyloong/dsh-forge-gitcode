---
description: "Serve the experimental forge registry for GitCode hosts through the AtomGit CLI on the host."
kind: "package-reference"
---

# @deepseek-ai/dsh-forge-gitcode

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

## Use this package

Mount the provider after the forge registry:

```yaml
- name: '@deepseek-ai/dsh-experimental-forge'
- name: '@deepseek-ai/dsh-forge-gitcode'
  config:
    hosts: [gitcode.com]
```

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

## Known limitations

- **Viewer lists are per repository.** GitCode has no cross-repository pull request query, and its `reviewer` and
  `assignee` filters answer nothing, so `countForViewer` reports `unsupported` and a list read must name a repository.
- **No draft review.** `submit-pending`, `discard-pending`, and `add-pending` report `unsupported`; a review is written
  as one decision plus its inline comments.
- **No automatic merge or branch update** through the API, so snapshots carry no `autoMerge` and offer no
  `branchUpdates`.
- **A review that fails after writing its inline comments reports `unknown`**, because those comments are already on
  the host.
- `reactions`, viewed-file marks, and image rewriting in descriptions are not read.

## Dev note

`npm test` runs the offline suite. `GC_LIVE=1 npm test` adds the live smoke test, which needs a signed-in `gc` and
reads `atomgit-cli/cli#660`.
