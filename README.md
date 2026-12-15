---
description: "GitCode pull requests for the DSH forge registry, through the AtomGit CLI on the host."
kind: "package-reference"
---

# @phyloong-ai/dsh-forge-gitcode

Adds GitCode to the DSH change-request panel, beside the GitHub and GitLab it already supports. It reads and writes
GitCode pull requests through the [AtomGit CLI](https://gitcode.com/atomgit-cli/cli) (`gc`) that is signed in on the
host.

## Install

The AtomGit CLI is the prerequisite, and the only one besides DSH itself:

```bash
npm install -g --ignore-scripts atomgit-cli@latest   # provides `gc`
gc auth login --hostname gitcode.com
gc api user --jq .login                              # confirms the sign-in
```

Then install the bundle, either from the registry or from a checkout:

```bash
dsh plugin --profile web add @phyloong-ai/dsh-forge-gitcode   # from the registry
```

From a checkout instead, build first and add the directory through **Plugins → Add plugin**:

```bash
npm install && npm test    # builds lib/ and runs the offline suite
```

The published package ships its built `lib/`, so an install from the registry runs no build step and needs no
TypeScript toolchain.

The provider owns no HTTP client. It runs `gc` for every read and write, so the CLI's own credential store is the only
place a token lives: this package never reads, forwards, or stores one, and `gc auth logout` revokes the plugin's access
with it. The cost of that choice is that `gc` must be installed on the host that runs DSH, and that only the host the
CLI is signed in to is reachable — see the limitations below.

The bundle inserts one row beside the forge registry the Forge bundle already mounts — no other configuration file
needs editing:

```yaml
- id: forge-gitcode
  name: '@phyloong-ai/dsh-forge-gitcode'
  config:
    hosts: [gitcode.com]
```

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `gcCommand` | `gc` | Executable name or absolute path |
| `hosts` | `[gitcode.com]` | Hosts served; only the first is reachable (see limitations) |
| `timeoutMs` | `30000` | Deadline for one `gc` invocation |
| `maxOutputBytes` | `8388608` | Captured bytes per stream, and per review read |
| `maxReviewThreads` | `1000` | Most threads one review read returns |
| `maxCommits` | `250` | Most commits a listing returns, the oldest ones |
| `maxConcurrentRequests` | `4` | Bound for concurrent `gc` processes |

## What it does

**Reads** — status (state, draft, mergeability, merge readiness, merge methods, approvals, reviewers), checks from the
Actions API, review threads with their positions, the diff pinned to the head, commits, description and labels,
activity, and the signed-in user's pull request lists.

**Writes** — conversation comments, review decisions (`comment`, `approve`, `request-changes`), inline review comments,
thread replies and resolution, draft/ready and open/closed transitions, reviewer requests, failed-check reruns, and
merges.

**Lists** — three cross-repository lists, matching the scopes GitCode's own dashboard offers:

| DSH list | GitCode scope |
|---|---|
| Authored | `created_by_me` |
| Review requested | `need_my_approve` |
| Involved | `need_my_review` |

## Limits of the CLI dependency

The AtomGit CLI is a hard prerequisite, and these limits follow from that rather than from this plugin:

- **`gc` must be on the host that runs DSH.** It is resolved from `PATH`, or from `gcCommand` when that names an
  absolute path. An absent or unstartable executable makes readiness report `tool-missing` and every read fail; the
  panel says so instead of showing an empty pull request list. `gc` is an independently published CLI, so install it
  before this plugin and keep it updated separately.
- **One host per installation.** `gc api` has no host selector and sends every request to the host its credentials
  belong to. Listing more hosts serves their URLs but does not reach them.
- **A `gc` version that lacks a subcommand this plugin calls fails only that feature.** The commands used are `api`,
  `pr *`, `issue prs`, and `auth login`; a build missing one of them surfaces as a mapped failure on the action that
  needs it, not as a load-time error. `gc version --json` reports what is installed.

## Limitations

These come from GitCode's API, not from this plugin:

- **No automatic merge, branch update, or draft review.** GitCode exposes no API for them, so the panel offers none
  rather than simulating success. A review is published as one decision plus its inline comments.
- **`review-requested` and `involved` cannot be narrowed per repository beyond the scope GitCode reports.** When a
  list names a repository, its pull requests are filtered from what that repository reports.
- **Delivery families are not shown in the panel.** `familiesFor` groups pull requests that name the same issue across
  repositories, and it works, but the panel's change-request detail tabs are fixed and offer no extension point, so
  there is no place to display the result yet.

## Implementation

| Source | Responsibility |
|---|---|
| `src/index.ts` | Configuration, provider registration, command rule |
| `src/gc.ts` | Runs `gc`: scrubbed environment, timeout, output limit |
| `src/api.ts` | REST reads and writes, paging, failure mapping |
| `src/urls.ts` | Remote and pull request URL parsing |
| `src/status.ts` | Pull request schema and status mapping |
| `src/checks.ts` | Head checks from the Actions v8 API |
| `src/review.ts` | Threads, comment positions, outdated hunks |
| `src/diff.ts` | Pinned patches, comparisons, merge bases, file text |
| `src/activity.ts` | Conversation, reviews, and operation log |
| `src/commits.ts` | Commit listing |
| `src/description.ts` | Description and labels |
| `src/viewer.ts` | The signed-in user's lists |
| `src/writes.ts` | Comments, reviews, merges, state changes |
| `src/commands.ts` | `gc` commands that bind a Session |
| `src/family.ts`, `src/siblings.ts` | Cross-repository delivery families (implemented, not displayed) |

Some GitCode behaviours look wrong but are what the host does; the code comments record them so they are not
"fixed" later. The most costly: a percent-encoded repository path answers `HTTP 404`, a scoped listing returns nothing
when `state` is also passed, and `pulls/{n}/files` nests its patch in an object while `compare` reports a string.

## Development

```bash
npm test              # offline suite
GC_LIVE=1 npm test    # adds the live smoke test; needs a signed-in gc
```

The live suite reads `atomgit-cli/cli#660` and `Cangjie/cangjie_compiler#2489`.
