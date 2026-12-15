import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GitCodeProvider } from '../lib/provider.js'
import { GitCodeApi } from '../lib/api.js'
import { readHeadChecks } from '../lib/checks.js'
import { GcMissingError } from '../lib/gc.js'

/** A runner that answers from a table of endpoint fragments, and records every argv it was given. */
function fakeRunner(table) {
  const calls = []
  const run = async (args) => {
    calls.push(args)
    const url = args[1]
    for (const [needle, build] of table) {
      if (url.includes(needle)) {
        const answer = build(url)
        return { exitCode: answer.exit ?? 0, stdout: answer.out ?? '', stderr: answer.err ?? '' }
      }
    }
    return { exitCode: 3, stdout: '', stderr: 'Error: HTTP 404: unknown error' }
  }
  return { run, calls }
}

const REF = { repository: { forge: 'gitcode', host: 'gitcode.com', owner: 'o', name: 'r' }, number: 7 }

const detail = {
  id: 999,
  number: 7,
  state: 'open',
  title: 'T',
  body: 'Closes #12',
  html_url: 'https://gitcode.com/o/r/merge_requests/7',
  draft: false,
  merged: false,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-02T00:00:00Z',
  head: { ref: 'feat', sha: 'b'.repeat(40) },
  base: { ref: 'main', sha: 'a'.repeat(40) },
  mergeable: true,
  mergeable_state: {
    conflict_passed: true, ci_state_passed: true, branch_missing_passed: true, work_in_progress_passed: true,
    mr_state_passed: true, merged_by_user_passed: true, resolve_discussion_passed: true,
    merge_request_switch: { approval_required_reviewers_count: 0, can_reopen: true },
  },
  user: { login: 'author' },
}

test('a snapshot reads the detail, sums the file list, and reads the branch runs', async () => {
  const files = [
    { filename: 'a.go', additions: 5, deletions: 2, patch: { diff: '@@ -1 +1 @@\n-a\n+b' } },
    { filename: 'b.go', additions: 3, deletions: 1, patch: { diff: '@@ -2 +2 @@\n-c\n+d' } },
  ]
  const runs = {
    total_count: 1,
    workflow_runs: [{ workflow_run_id: 'run1', workflow_name: 'CI', status: 'COMPLETED', head_sha: 'b'.repeat(40), pull_request_id: '7', start_time: 1, end_time: 2 }],
  }
  const jobs = { total_count: 2, jobs: [
    { id: 'j1', name: 'Lint', status: 'COMPLETED', start_time: 1, end_time: 2 },
    { id: 'j2', name: 'Test', status: 'FAILED', start_time: 1, end_time: 2 },
  ] }
  const { run, calls } = fakeRunner([
    ['/actions/runs?branch=', () => ({ out: JSON.stringify(runs) })],
    ['/jobs?', () => ({ out: JSON.stringify(jobs) })],
    ['/pulls/7/files', () => ({ out: JSON.stringify(files) })],
    ['/pulls/7/comments', () => ({ out: '[]' })],
    ['/pulls/7/issues', () => ({ out: JSON.stringify([
      { number: '12', title: 'Spec', state: 'open', html_url: 'https://gitcode.com/o/r/issues/12', repository: { full_name: 'o/r' } },
      { number: '3', title: 'Elsewhere', state: 'open', html_url: 'https://gitcode.com/other/spec/issues/3', repository: { full_name: 'other/spec' } },
    ]) })],
    ['/pulls/7', () => ({ out: JSON.stringify(detail) })],
  ])
  const provider = new GitCodeProvider(run, ['gitcode.com'], { maxOutputBytes: 1e6, maxReviewThreads: 50, maxCommits: 10, maxConcurrentRequests: 2 })
  const snapshot = (await provider.fetch([REF], new AbortController().signal)).values().next().value
  assert.equal(snapshot.code, undefined, JSON.stringify(snapshot))
  assert.equal(snapshot.additions, 8)
  assert.equal(snapshot.deletions, 3)
  assert.equal(snapshot.state, 'open')
  assert.equal(snapshot.mergeability, 'mergeable')
  assert.equal(snapshot.mergeReady, true)
  assert.deepEqual(snapshot.checks.map(c => [c.name, c.state]), [['Lint', 'success'], ['Test', 'failure']])
  assert.equal(snapshot.checksRollup, 'failure')
  assert.deepEqual(snapshot.closingIssues.map(i => i.number), [12, 3])
  // A linked issue keeps the repository it names, which is what joins a cross-repository delivery.
  assert.deepEqual(
    snapshot.closingIssues.map(i => `${i.repository.owner}/${i.repository.name}#${i.number}`),
    ['o/r#12', 'other/spec#3'],
  )
  // The repository path is inlined unescaped, which is the form the host answers.
  assert.ok(calls.some(args => args[1] === 'repos/o/r/pulls/7/files?per_page=100&page=1'), JSON.stringify(calls.map(c => c[1])))
})

test('a mergeable draft is not merge ready', async () => {
  const { run } = fakeRunner([
    ['/pulls/7/files', () => ({ out: '[]' })],
    ['/pulls/7/comments', () => ({ out: '[]' })],
    ['/pulls/7/issues', () => ({ out: '[]' })],
    ['/pulls/7', () => ({ out: JSON.stringify({ ...detail, draft: true }) })],
    ['/actions/runs?branch=', () => ({ out: JSON.stringify({ workflow_runs: [] }) })],
  ])
  const provider = new GitCodeProvider(run, ['gitcode.com'], { maxOutputBytes: 1e6, maxReviewThreads: 50, maxCommits: 10, maxConcurrentRequests: 2 })
  const snapshot = (await provider.fetch([REF], new AbortController().signal)).values().next().value
  assert.equal(snapshot.mergeReady, false)
  assert.deepEqual(snapshot.stateChanges, ['ready', 'close'])
})

test('a run whose pull request id names another change request is skipped', async () => {
  const runs = { workflow_runs: [
    { workflow_run_id: 'r1', status: 'COMPLETED', head_sha: 'b'.repeat(40), pull_request_id: '8', start_time: 1, end_time: 2 },
    { workflow_run_id: 'r2', status: 'COMPLETED', head_sha: 'b'.repeat(40), pull_request_id: '7', start_time: 1, end_time: 2 },
  ] }
  const { run, calls } = fakeRunner([
    ['/jobs?', () => ({ out: JSON.stringify({ jobs: [{ id: 'j', name: 'J', status: 'COMPLETED' }] }) })],
    ['/actions/runs?branch=', () => ({ out: JSON.stringify(runs) })],
  ])
  const api = new GitCodeApi(run, 'gitcode.com')
  const result = await readHeadChecks(api, REF, 'b'.repeat(40), 'feat', new AbortController().signal)
  assert.deepEqual(result.checks.map(c => c.name), ['J'])
  assert.ok(calls.every(args => !args[1].includes('/runs/r1/')), 'the foreign run must not be read')
})

test('a head that moved is reported stale rather than read', async () => {
  const { run } = fakeRunner([
    ['/pulls/7', () => ({ out: JSON.stringify(detail) })],
  ])
  const provider = new GitCodeProvider(run, ['gitcode.com'], { maxOutputBytes: 1e6, maxReviewThreads: 50, maxCommits: 10, maxConcurrentRequests: 2 })
  const diff = await provider.diff(REF, 'c'.repeat(40), new AbortController().signal)
  assert.deepEqual(diff.code, 'stale')
})

test('an unauthenticated run reports a sign-in command', async () => {
  const { run } = fakeRunner([
    ['user', () => ({ exit: 4, err: 'Error: HTTP 401: 401 Unauthorized' })],
  ])
  const provider = new GitCodeProvider(run, ['gitcode.com'], { maxOutputBytes: 1e6, maxReviewThreads: 50, maxCommits: 10, maxConcurrentRequests: 2 })
  const readiness = await provider.readiness('gitcode.com', new AbortController().signal)
  assert.equal(readiness.state, 'unauthenticated')
  // The command names the host the panel reports on: `gc auth login` without `--hostname` signs in whichever host the
  // CLI picks, which need not be this one.
  assert.deepEqual(readiness.signIn, { command: 'gc auth login --hostname gitcode.com' })
})

test('a missing gc reports tool-missing, which is the whole dependency', async () => {
  // The provider owns no networking: every read and write is a `gc` process, so an absent CLI is not a degraded
  // provider but no provider, and readiness has to say so rather than report an empty pull request list.
  const run = async () => { throw new GcMissingError('gc was not found: gc') }
  const provider = new GitCodeProvider(run, ['gitcode.com'], { maxOutputBytes: 1e6, maxReviewThreads: 50, maxCommits: 10, maxConcurrentRequests: 2 })
  const readiness = await provider.readiness('gitcode.com', new AbortController().signal)
  assert.equal(readiness.state, 'tool-missing')
  assert.match(readiness.message, /gc was not found/)
  assert.equal(readiness.signIn, null)
})

test('a run table answers every page until a short one', async () => {
  const pages = new Map([[1, Array.from({ length: 2 }, (_, i) => ({ n: i }))]])
  const { run, calls } = fakeRunner([
    ['page=1', () => ({ out: JSON.stringify(pages.get(1)) })],
    ['page=2', () => ({ out: '[]' })],
  ])
  const api = new GitCodeApi(run, 'gitcode.com')
  const all = await api.restAll('repos/o/r/pulls/7/files', new AbortController().signal, 2)
  assert.equal(all.ok, true)
  assert.equal(all.body.length, 2)
  assert.equal(calls.length, 2, 'stops at the first short page')
})

test('a host the provider does not serve is refused without a request', async () => {
  const { run, calls } = fakeRunner([])
  const provider = new GitCodeProvider(run, ['gitcode.com'], { maxOutputBytes: 1e6, maxReviewThreads: 50, maxCommits: 10, maxConcurrentRequests: 2 })
  const foreign = { repository: { forge: 'gitcode', host: 'other.example', owner: 'o', name: 'r' }, number: 7 }
  const failure = await provider.readDescription(foreign, new AbortController().signal)
  assert.equal(failure.code, 'unavailable')
  assert.equal(calls.length, 0)
})
