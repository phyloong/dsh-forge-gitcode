# AGENTS.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repository is

`@phyloong-ai/dsh-forge-gitcode` is a DSH plugin/bundle that registers GitCode as a forge provider beside the GitHub and GitLab providers the host already ships. It implements the `ForgeProvider` contract from `@deepseek-ai/dsh-experimental-forge`.

It owns no HTTP client and no credential handling. Every read and write runs the AtomGit CLI (`gc`) that is installed and signed in on the host, through the single runner in `src/gc.ts`. The CLI's credential store is the only place a token lives, so do not add `fetch`, token configuration, or credential plumbing.

## Commands

```bash
npm install         # installs dev deps; `prepare` also builds lib/
npm run build       # tsc -p tsconfig.build.json -> lib/ (ships in the published package)
npm run typecheck   # tsc -p tsconfig.json, no emit
npm test            # builds, then runs node --test "test/*.test.mjs" offline
GC_LIVE=1 npm test  # adds the live smoke tests; needs a signed-in `gc`
```

There is no lint script.

Run one test file with `npm run build && node --test test/provider.test.mjs`, and one test with
`node --test --test-name-pattern="stale" test/provider.test.mjs`.

Tests import from `../lib/*.js`, never from `src/`, so a build must precede any direct `node --test` run. `npm test` does that for you.

## Commits

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `chore:`, ...). The subject must be a short summary of the change; do not enumerate files, steps, or individual edits. Never add a `Co-Authored-By` trailer.

## How the plugin plugs into DSH

`src/index.ts` is the Cordis entry point. It exports `name`, `inject: ['forge']`, a schemastery `Config`, and `apply(ctx, config)`, which:

- validates the config and creates the `GcRunner`;
- registers one `GitCodeProvider` with `ctx.forge.register(...)`, and re-registers it with `registration.replace(...)` when `loader/volatile-update` fires (`hosts` is a `Volatile` setting);
- optionally registers the `gc` command rule with `ctx.forgeSession.registerCommands(GC_COMMANDS)` when the forge-session plugin is present;
- optionally marks the provider's settings page with `scope.settings.configure({ auto: false }, ...)`.

`cordis.patch.yml` is the bundle patch that inserts the plugin row after the forge registry. The user-facing documentation — install, configuration table, GitCode limitations, implementation table — lives in `README.md`; keep it in sync with behavior changes.

## Layering

- `src/provider.ts` is the only implementation of the forge contract. It checks that a host is served, fans one snapshot out to checks, threads, line counts, and linked issues, and delegates every operation.
- `src/api.ts` is the REST transport: runs `gc api`, pages listings one page at a time, parses JSON, and maps failures. Feature modules build paths and parse bodies; they do not spawn processes.
- `src/gc.ts` is the only place a process is started. It scrubs the environment, removes variables that redirect the CLI to another repository, runs in the temp directory, and enforces `timeoutMs` and `maxOutputBytes`.
- Feature modules each own one read or write concern: `status.ts` (schemas and status vocabulary), `urls.ts`, `checks.ts`, `review.ts`, `diff.ts`, `activity.ts`, `commits.ts`, `description.ts`, `viewer.ts`, `writes.ts`, `commands.ts`, `family.ts`, `siblings.ts`.
- Pure mapping lives in `status.ts`, `urls.ts`, and `family.ts`, and is the easiest layer to unit-test without a runner.

## Constraints to preserve

**One host per instance.** `gc api` has no host selector: it sends every request to the host its credentials belong to. `GitCodeApi` therefore binds `hosts[0]`, and additional hosts only make their URLs parse and display. Reads and writes for another host must return `unavailable` through `hostFailure`/`writable`; do not try to reach it.

**Read failures and write failures are different.** A read returns a `ForgeFailure` code (`not-found`, `unauthenticated`, `too-large`, `stale`, `rate-limited`, `unsupported`, `tool-missing`, `unavailable`) rather than throwing. A write distinguishes a refusal that changed nothing (4xx → `failed`) from an outcome that may have been applied (5xx, timeout, output limit → `unknown`). Never collapse `unknown` into `failed`, and never invent a success.

**Some GitCode behavior that looks wrong is the host's behavior.** The code comments record these deliberately; do not "fix" them:

- A percent-encoded repository path answers `HTTP 404`, so `repos/<owner>/<repo>` is inlined unescaped and every path segment is validated first (`urls.ts`).
- A scoped `user/pulls` listing empties when `state` is passed; ask for `state=all` and filter locally (`viewer.ts`).
- `pulls/{n}/files` nests its patch in an object, while `compare` reports a string; the two shapes use separate schemas (`diff.ts`).
- The Actions run listing ignores `head_sha`/`sha` and filters only by branch, so checks are filtered locally by head commit and `pull_request_id` (`checks.ts`).
- `--jq` exists only on `gc api`, not `gc pr view`, so the command-binding lookup must stay on `gc api ... --jq .html_url` (`commands.ts`).
- GitCode serves change requests at `merge_requests` but calls them pulls in the API; both spellings are accepted.

**The `gc` command rule is a flat option table.** forge-session parses an entire command against one table per command kind, so a shorthand shared by two subcommands can keep only one meaning. The write command keeps it, because a write that ran without binding is lost, while a read can be repeated in long form. Value and flag option lists must stay disjoint; a duplicate makes the rule throw at load time. Bump `version` when the lookup or table meaning changes.

**Do not simulate unsupported GitCode features.** There is no draft review, automatic merge, or branch update. Return `unsupported` (or offer nothing) instead of imitating success. `writes.ts` and `README.md` list what the host actually exposes.

**CLI safety is deliberate.** `gcRunner` deletes redirecting variables, disables prompts and colors, and keeps `GC_TOKEN`/`GITCODE_TOKEN` because they are the CLI's documented credential source. `stripFinalNewline` stays false because a raw file read's final newline is content.

**Delivery families are read on demand, not displayed.** `family.ts` groups snapshots by shared issue, and `siblings.ts` walks from one pull request to its siblings with `gc issue prs`. The provider exposes `familiesFor`, but the host panel currently has no place to show the result — do not assume the feature is surfaced.

## Testing conventions

- Use the built-in `node:test` runner with `node:assert/strict`; there is no test framework dependency.
- Offline tests inject a fake `GcRunner` — a function or route table keyed by a fragment of the API path — and assert on the argv the code produced. They never spawn `gc`.
- Only `test/live.test.mjs` touches the host, gated by `GC_LIVE=1`. It reads `atomgit-cli/cli#660` and the two `Cangjie` pull requests; keep those fixtures valid or update both assertion and comment together.
- Validate every host response with a zod schema and report an unexpected shape as `unavailable`; do not let parsing throw through the provider contract.
- Match the existing documentation style: a short module header, and `@param`/`@returns` JSDoc on exported functions and types.

## Packaging notes

- `lib/` is generated and git-ignored. The published package ships `lib/`, `src/`, `locale/`, `cordis.patch.yml`, and `icon.svg`; a registry install runs no build step because the built output is included.
- `package.json` deliberately has no `engines.dsh` (removed in `73b2406`). Compatibility falls back to the declared `dsh-*` peers, which pin the required 0.3 line; do not re-add it.
- `maxConcurrentRequests` is declared, validated, and passed into the provider, but nothing currently enforces it (`p-limit` is also declared but unimported). Do not assume concurrent `gc` processes are bounded until it is wired.
