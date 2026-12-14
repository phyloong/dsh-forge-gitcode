import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findSiblings } from '../lib/siblings.js'
import { issueKeyString } from '../lib/family.js'

/** A runner that answers `gc issue prs` from a table keyed by issue number, recording every argv. */
function fakeGc(table) {
  const calls = []
  const run = async (args) => {
    calls.push(args)
    const number = args[2]
    const answer = table[number]
    if (answer === undefined) return { exitCode: 3, stdout: '', stderr: 'Error: HTTP 404: unknown error' }
    return { exitCode: 0, stdout: JSON.stringify(answer), stderr: '' }
  }
  return { run, calls }
}

const pr = (repo, n) => ({
  repository: { forge: 'gitcode', host: 'gitcode.com', owner: repo.split('/')[0], name: repo.split('/')[1] },
  number: n,
})
const issue = (repo, n) => ({
  repository: { forge: 'gitcode', host: 'gitcode.com', owner: repo.split('/')[0], name: repo.split('/')[1] },
  number: n,
  title: `issue ${n}`,
  state: 'open',
  url: `https://gitcode.com/${repo}/issues/${n}`,
})

test('the linked pull requests of one issue are the family, across repositories', async () => {
  const { run, calls } = fakeGc({
    1471: [
      { number: 2554, html_url: 'https://gitcode.com/Cangjie/cangjie_test/merge_requests/2554', title: 'test', state: 'open' },
      { number: 2489, html_url: 'https://gitcode.com/Cangjie/cangjie_compiler/merge_requests/2489', title: 'fix', state: 'open' },
    ],
  })
  const result = await findSiblings(run, pr('Cangjie/cangjie_compiler', 2489), new AbortController().signal,
    async () => [issue('Cangjie/cangjie_compiler', 1471)])
  assert.equal(result.code, undefined, JSON.stringify(result))
  assert.deepEqual(result.issues.map(issueKeyString), ['gitcode.com/Cangjie/cangjie_compiler#1471'])
  assert.deepEqual(
    result.siblings.map(s => `${s.ref.repository.owner}/${s.ref.repository.name}#${s.ref.number}`),
    ['Cangjie/cangjie_test#2554'],
  )
  assert.equal(result.truncated, false)
  assert.deepEqual(calls[0], ['issue', 'prs', '1471', '-R', 'Cangjie/cangjie_compiler', '--json'])
})

test('a sibling in another repository is addressed on that repository, not the starting one', async () => {
  const { run } = fakeGc({
    7: [{ number: 9, html_url: 'https://gitcode.com/other/repo/merge_requests/9', title: 'elsewhere', state: 'open' }],
  })
  const result = await findSiblings(run, pr('o/a', 1), new AbortController().signal,
    async () => [issue('o/spec', 7)])
  assert.equal(result.siblings[0].ref.repository.owner, 'other')
  assert.equal(result.siblings[0].ref.repository.name, 'repo')
})

test('the starting pull request never lists itself', async () => {
  const { run } = fakeGc({
    4: [{ number: 7, html_url: 'https://gitcode.com/o/a/merge_requests/7', title: 'self', state: 'open' }],
  })
  const result = await findSiblings(run, pr('o/a', 7), new AbortController().signal, async () => [issue('o/spec', 4)])
  assert.deepEqual(result.siblings, [])
})

test('a pull request with no linked issue has no family to walk', async () => {
  const { run, calls } = fakeGc({})
  const result = await findSiblings(run, pr('o/a', 1), new AbortController().signal, async () => [])
  assert.deepEqual(result.issues, [])
  assert.deepEqual(result.siblings, [])
  assert.equal(calls.length, 0, 'nothing else is read')
})

test('an issue whose links cannot be read marks the family incomplete', async () => {
  const { run } = fakeGc({})
  const result = await findSiblings(run, pr('o/a', 1), new AbortController().signal, async () => [issue('o/spec', 5)])
  assert.equal(result.truncated, true)
  assert.deepEqual(result.siblings, [])
})

test('several issues are each asked, and their pull requests combined without repeats', async () => {
  const { run, calls } = fakeGc({
    1: [{ number: 2, html_url: 'https://gitcode.com/o/b/merge_requests/2', title: 'b', state: 'open' }],
    3: [
      { number: 2, html_url: 'https://gitcode.com/o/b/merge_requests/2', title: 'b', state: 'open' },
      { number: 4, html_url: 'https://gitcode.com/o/c/merge_requests/4', title: 'c', state: 'open' },
    ],
  })
  const result = await findSiblings(run, pr('o/a', 1), new AbortController().signal,
    async () => [issue('o/spec', 1), issue('o/spec', 3)])
  assert.equal(calls.length, 2)
  assert.deepEqual(result.siblings.map(s => s.ref.number), [2, 4])
})

test('a failed link read of the starting pull request is reported, not treated as no family', async () => {
  const { run } = fakeGc({})
  const result = await findSiblings(run, pr('o/a', 1), new AbortController().signal, async () => undefined)
  assert.equal(result.code, 'unavailable')
})
