/**
 * Smoke test against the live GitCode host. It needs a signed-in `gc` and is skipped unless `GC_LIVE=1` is set, so the
 * default run stays offline and deterministic.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { GitCodeProvider } from '../lib/provider.js'
import { gcRunner } from '../lib/gc.js'
import { issueKeyString } from '../lib/family.js'

const enabled = process.env.GC_LIVE === '1'
const skip = enabled ? undefined : 'set GC_LIVE=1 with a signed-in gc to run the live smoke test'

test('the live host answers a status, a diff, and a review read', { skip }, async () => {
  const gc = gcRunner({ gcCommand: 'gc', timeoutMs: 30_000, maxOutputBytes: 8_388_608 })
  const provider = new GitCodeProvider(gc, ['gitcode.com'], {
    maxOutputBytes: 8_388_608, maxReviewThreads: 1000, maxCommits: 250, maxConcurrentRequests: 4,
  })
  const signal = new AbortController().signal
  const readiness = await provider.readiness('gitcode.com', signal)
  assert.equal(readiness.state, 'ready')

  const ref = { repository: { forge: 'gitcode', host: 'gitcode.com', owner: 'atomgit-cli', name: 'cli' }, number: 660 }
  const snapshot = (await provider.fetch([ref], signal)).values().next().value
  assert.equal(snapshot.code, undefined, JSON.stringify(snapshot))
  assert.ok(snapshot.headSha.length === 40)
  assert.ok(snapshot.additions > 0)
  // PR 660 runs the repository's CI on its head commit, so the checks read must not be empty.
  assert.ok(snapshot.checks.length > 0, 'the head commit runs checks')
  assert.equal(snapshot.checksRollup, 'success')

  const diff = await provider.diff(ref, snapshot.headSha, signal)
  assert.equal(typeof diff, 'string')
  assert.ok(diff.includes('diff --git '), 'a unified patch names its files')

  const review = await provider.readReview(ref, snapshot.headSha, signal)
  assert.equal(review.code, undefined, JSON.stringify(review))

  const commits = await provider.commits(ref, signal)
  assert.ok(commits.commits.length > 0)
  assert.equal(commits.commits.at(-1).sha, snapshot.headSha)

  // PR 660 closes atomgit-cli/cli#510, which the host reports on its own endpoint with the issue's repository.
  assert.deepEqual(
    snapshot.closingIssues.map(issue => `${issue.repository.owner}/${issue.repository.name}#${issue.number}`),
    ['atomgit-cli/cli#510'],
  )
})

test('the two pull requests that share one issue find each other', { skip }, async () => {
  const gc = gcRunner({ gcCommand: 'gc', timeoutMs: 30_000, maxOutputBytes: 8_388_608 })
  const provider = new GitCodeProvider(gc, ['gitcode.com'], {
    maxOutputBytes: 8_388_608, maxReviewThreads: 1000, maxCommits: 250, maxConcurrentRequests: 4,
  })
  const signal = new AbortController().signal
  // A real delivery that spans repositories: Cangjie/cangjie_compiler#2489 and Cangjie/cangjie_test#2554 both name
  // Cangjie/cangjie_compiler#1471, so either one must lead to the other.
  const compilerPr = { repository: { forge: 'gitcode', host: 'gitcode.com', owner: 'Cangjie', name: 'cangjie_compiler' }, number: 2489 }
  const testPr = { repository: { forge: 'gitcode', host: 'gitcode.com', owner: 'Cangjie', name: 'cangjie_test' }, number: 2554 }
  const expected = { repository: { forge: 'gitcode', host: 'gitcode.com', owner: 'Cangjie', name: 'cangjie_test' }, number: 2554 }

  const fromCompiler = await provider.familiesFor(compilerPr, signal)
  assert.equal(fromCompiler.code, undefined, JSON.stringify(fromCompiler))
  assert.deepEqual(fromCompiler.issues.map(issueKeyString), ['gitcode.com/Cangjie/cangjie_compiler#1471'])
  assert.equal(fromCompiler.truncated, false)
  assert.ok(
    fromCompiler.siblings.some(sibling => sibling.ref.repository.name === 'cangjie_test' && sibling.ref.number === 2554),
    `expected the test pull request among ${JSON.stringify(fromCompiler.siblings.map(s => s.ref.number))}`,
  )

  // The walk is symmetric: the sibling finds the other one back.
  const fromTest = await provider.familiesFor(testPr, signal)
  assert.equal(fromTest.code, undefined, JSON.stringify(fromTest))
  assert.ok(
    fromTest.siblings.some(sibling => sibling.ref.repository.name === 'cangjie_compiler' && sibling.ref.number === 2489),
    `expected the compiler pull request among ${JSON.stringify(fromTest.siblings.map(s => s.ref.number))}`,
  )
  void expected
})

test('the signed-in account is named', { skip }, async () => {
  const login = execFileSync('gc', ['api', 'user', '--jq', '.login'], { encoding: 'utf8' }).trim()
  assert.match(login, /^[A-Za-z0-9_.-]+$/)
})
