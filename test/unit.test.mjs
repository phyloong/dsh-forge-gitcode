import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseRemoteUrl, parsePullRequestUrl, isSegment, repositoryPrefix, pullRequestPath, encodedPath } from '../lib/urls.js'
import { checkStateOf, rollupOf, mergeabilityOf, stateOf } from '../lib/status.js'
import { colorOf as colorOfDesc } from '../lib/description.js'
import { joinPatches } from '../lib/diff.js'
import { isDiffComment } from '../lib/review.js'
import { isCommit } from '../lib/diff.js'

test('remote URLs of every Git form map to one repository', () => {
  const forms = [
    'https://gitcode.com/owner/repo.git',
    'https://gitcode.com/owner/repo',
    'git@gitcode.com:owner/repo.git',
    'ssh://git@gitcode.com/owner/repo.git',
    'git://gitcode.com/owner/repo.git',
    'https://gitcode.com/owner/repo/',
  ]
  for (const url of forms) {
    const parsed = parseRemoteUrl(url)
    assert.equal(parsed?.host, 'gitcode.com', url)
    assert.equal(parsed?.owner, 'owner', url)
    assert.equal(parsed?.name, 'repo', url)
  }
})

test('nested owners and ports are kept', () => {
  const parsed = parseRemoteUrl('https://gitcode.example.com:8443/group/sub/app.git')
  assert.deepEqual(parsed, { host: 'gitcode.example.com:8443', owner: 'group/sub', name: 'app' })
})

test('invalid remotes name no repository', () => {
  assert.equal(parseRemoteUrl('not a url'), undefined)
  assert.equal(parseRemoteUrl('https://gitcode.com/onlyowner'), undefined)
  assert.equal(parseRemoteUrl('https://gitcode.com/../repo'), undefined)
})

test('pull request URLs accept the three served path spellings', () => {
  for (const path of ['merge_requests', 'pull_requests', 'pulls']) {
    const parsed = parsePullRequestUrl(`https://gitcode.com/owner/repo/${path}/12?x=1`)
    assert.equal(parsed?.number, 12, path)
    assert.equal(parsed?.owner, 'owner', path)
  }
  assert.equal(parsePullRequestUrl('https://gitcode.com/owner/repo/issues/12'), undefined)
  assert.equal(parsePullRequestUrl('https://gitcode.com/owner/repo/merge_requests/0'), undefined)
})

test('the repository prefix stays unescaped, which is what the host accepts', () => {
  assert.equal(repositoryPrefix('owner', 'repo'), 'repos/owner/repo')
  assert.equal(pullRequestPath({ repository: { forge: 'gitcode', host: 'gitcode.com', owner: 'o', name: 'r' }, number: 7 }), 'repos/o/r/pulls/7')
  assert.equal(encodedPath('a/b c'), 'a/b%20c')
})

test('path segments reject dot paths', () => {
  assert.equal(isSegment('ok-name_1.x'), true)
  assert.equal(isSegment('..'), false)
  assert.equal(isSegment('.'), false)
})

test('check states settle the way GitCode reports them', () => {
  assert.equal(checkStateOf('COMPLETED'), 'success')
  assert.equal(checkStateOf('COMPLETED', 'FAILURE'), 'failure')
  assert.equal(checkStateOf('FAILED'), 'failure')
  assert.equal(checkStateOf('CANCELLED'), 'cancelled')
  assert.equal(checkStateOf('RUNNING'), 'pending')
  assert.equal(checkStateOf('QUEUE'), 'pending')
  assert.equal(checkStateOf('SOMETHING_NEW'), 'pending')
  assert.equal(checkStateOf('IGNORED'), 'skipped')
})

test('the rollup favours failure over pending', () => {
  assert.equal(rollupOf([]), 'none')
  assert.equal(rollupOf([{ state: 'success' }, { state: 'pending' }]), 'pending')
  assert.equal(rollupOf([{ state: 'success' }, { state: 'failure' }]), 'failure')
  assert.equal(rollupOf([{ state: 'success' }, { state: 'skipped' }]), 'success')
})

test('a conflict rule outranks a stale mergeable flag', () => {
  assert.equal(mergeabilityOf({ mergeable: true, mergeable_state: { conflict_passed: false } }), 'conflicting')
  assert.equal(mergeabilityOf({ mergeable: false, mergeable_state: null }), 'conflicting')
  assert.equal(mergeabilityOf({ mergeable: true, mergeable_state: { conflict_passed: true } }), 'mergeable')
  assert.equal(mergeabilityOf({ mergeable: null, mergeable_state: null }), 'unknown')
})

test('a merged pull request is merged even when the flag is null', () => {
  assert.equal(stateOf({ state: 'merged', merged: true }), 'merged')
  assert.equal(stateOf({ state: 'merged', merged: null, merged_at: '2026-01-01T00:00:00Z' }), 'merged')
  assert.equal(stateOf({ state: 'open', merged: false }), 'open')
  assert.equal(stateOf({ state: 'closed', merged: false }), 'closed')
})

test('only full object names are commits', () => {
  assert.equal(isCommit('a'.repeat(40)), true)
  assert.equal(isCommit('a'.repeat(7)), false)
  assert.equal(isCommit('z'.repeat(40)), false)
})

test('label colors normalize to six lowercase digits', () => {
  assert.equal(colorOfDesc('#B60205'), 'b60205')
  assert.equal(colorOfDesc('b60205'), 'b60205')
  assert.equal(colorOfDesc('nope'), null)
  assert.equal(colorOfDesc(null), null)
})

test('joined patches carry one Git header per file', () => {
  const patch = joinPatches([
    { filename: 'a.txt', previousFilename: null, patch: '@@ -1 +1 @@\n-x\n+y' },
    { filename: 'b.txt', previousFilename: 'old-b.txt', patch: null },
  ])
  assert.match(patch, /^diff --git a\/a\.txt b\/a\.txt$/m)
  assert.match(patch, /^diff --git a\/old-b\.txt b\/b\.txt$/m)
  assert.equal(patch.trimEnd().split('\n').at(-1), '+++ b/b.txt')
})

test('the list and detail spellings of a diff comment both count', () => {
  assert.equal(isDiffComment('diff_comment'), true)
  assert.equal(isDiffComment('DiffNote'), true)
  assert.equal(isDiffComment('pr_comment'), false)
  assert.equal(isDiffComment(null), false)
})
