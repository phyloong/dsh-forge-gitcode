import assert from 'node:assert/strict'
import { test } from 'node:test'
import { familiesOf, issueKeyOf, issueKeyString } from '../lib/family.js'

const ref = (owner, name, number) => ({ repository: { forge: 'gitcode', host: 'gitcode.com', owner, name }, number })
const issue = (owner, name, number) => ({ repository: { forge: 'gitcode', host: 'gitcode.com', owner, name }, number, title: '', state: 'open', url: '' })
const snap = (r, issues, state = 'open', rollup = 'success') => ({
  ref: r, url: `u${r.number}`, title: `t${r.number}`, state, draft: false, author: 'a',
  headBranch: 'h', headSha: 'b'.repeat(40), baseBranch: 'main', additions: 1, deletions: 0,
  mergeability: 'mergeable', mergeReady: false, mergeMethods: ['merge'], branchUpdates: [],
  reviewDecision: 'none', reviewers: [], reviewersTruncated: false, canRequestReviews: false,
  checks: [], checksRollup: rollup, checksTruncated: false, canRerunChecks: false,
  unresolvedThreads: 0, threadsTruncated: false, closingIssues: issues, closingIssuesTruncated: false,
  updatedAt: '2026-01-01T00:00:00Z', closedAt: null,
})

test('pull requests in two repositories that close one issue form a joint family', () => {
  const shared = issue('org', 'spec', 42)
  const a = ref('org', 'server', 1)
  const b = ref('org', 'client', 7)
  const families = familiesOf([
    { ref: a, result: snap(a, [shared]) },
    { ref: b, result: snap(b, [shared]) },
  ])
  assert.equal(families.length, 1)
  const [family] = families
  assert.equal(family.crossRepository, true)
  assert.equal(family.complete, false)
  assert.deepEqual(family.issues.map(issueKeyString), ['gitcode.com/org/spec#42'])
  assert.deepEqual(family.members.map(m => `${m.ref.repository.name}#${m.ref.number}`), ['client#7', 'server#1'])
})

test('the same number in different repositories stays two issues', () => {
  assert.equal(issueKeyString(issueKeyOf(issue('org', 'a', 42))), 'gitcode.com/org/a#42')
  assert.equal(issueKeyString(issueKeyOf(issue('org', 'b', 42))), 'gitcode.com/org/b#42')
  const one = ref('org', 'server', 1)
  const two = ref('org', 'server', 2)
  const families = familiesOf([
    { ref: one, result: snap(one, [issue('org', 'specA', 42)]) },
    { ref: two, result: snap(two, [issue('org', 'specB', 42)]) },
  ])
  assert.equal(families.length, 2, 'different issues do not join')
})

test('the relation is transitive across a chain of shared issues', () => {
  const a = ref('o', 'r1', 1)
  const b = ref('o', 'r2', 2)
  const c = ref('o', 'r3', 3)
  const x = issue('o', 'spec', 1)
  const y = issue('o', 'spec', 2)
  const families = familiesOf([
    { ref: a, result: snap(a, [x]) },
    { ref: b, result: snap(b, [x, y]) },
    { ref: c, result: snap(c, [y]) },
  ])
  assert.equal(families.length, 1)
  assert.equal(families[0].members.length, 3)
  assert.equal(families[0].crossRepository, true)
})

test('one pull request closing several issues belongs to one family', () => {
  const r = ref('o', 'r', 1)
  const families = familiesOf([{ ref: r, result: snap(r, [issue('o', 's', 1), issue('o', 's', 2)]) }])
  assert.equal(families.length, 1)
  assert.deepEqual(families[0].issues, [], 'a family of one shares no issue')
  assert.equal(families[0].crossRepository, false)
})

test('a family is complete only when every member is merged', () => {
  const shared = issue('o', 'spec', 9)
  const a = ref('o', 'r1', 1)
  const b = ref('o', 'r2', 2)
  const merged = familiesOf([
    { ref: a, result: snap(a, [shared], 'merged') },
    { ref: b, result: snap(b, [shared], 'merged') },
  ])
  assert.equal(merged[0].complete, true)
  const half = familiesOf([
    { ref: a, result: snap(a, [shared], 'merged') },
    { ref: b, result: snap(b, [shared], 'open') },
  ])
  assert.equal(half[0].complete, false)
})

test('an unreadable pull request is left out rather than guessed', () => {
  const a = ref('o', 'r1', 1)
  const b = ref('o', 'r2', 2)
  const families = familiesOf([
    { ref: a, result: snap(a, [issue('o', 'spec', 1)]) },
    { ref: b, result: { code: 'not-found', message: 'gone' } },
  ])
  assert.equal(families.length, 1)
  assert.equal(families[0].members.length, 1)
})

test('the same issue named twice in one pull request counts once', () => {
  const shared = issue('o', 'spec', 3)
  const a = ref('o', 'r1', 1)
  const b = ref('o', 'r2', 2)
  const families = familiesOf([
    { ref: a, result: snap(a, [shared, shared]) },
    { ref: b, result: snap(b, [shared]) },
  ])
  assert.equal(families.length, 1)
  assert.deepEqual(families[0].issues.map(issueKeyString), ['gitcode.com/o/spec#3'])
})
