import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GitCodeApi } from '../lib/api.js'
import { readViewerList } from '../lib/viewer.js'

/** Answer from a route table keyed by a substring of the request URL. */
function fakeApi(table) {
  const calls = []
  const run = async (args) => {
    const url = args[1]
    calls.push(url)
    for (const [needle, build] of table) {
      if (url.includes(needle)) {
        const answer = build(url)
        return { exitCode: answer.exit ?? 0, stdout: answer.out ?? '', stderr: answer.err ?? '' }
      }
    }
    return { exitCode: 3, stdout: '', stderr: 'Error: HTTP 404: Not Found' }
  }
  return { api: new GitCodeApi(run, 'gitcode.com'), calls }
}

const userPull = (repo, number, extra = {}) => ({
  number,
  web_url: `https://gitcode.com/${repo}/merge_requests/${number}`,
  title: `PR ${number}`,
  state: 'open',
  draft: false,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-02T00:00:00Z',
  user: { login: 'me' },
  ...extra,
})

const query = (over) => ({ host: 'gitcode.com', filter: 'authored', repository: null, limit: 100, state: 'open', order: 'updated', author: null, ...over })

test('a query without a repository reads the cross-repository list', async () => {
  const { api, calls } = fakeApi([
    ['user/pulls?state=all&scope=created_by_me', () => ({ out: JSON.stringify([
      userPull('Cangjie/cangjie_compiler', 2489),
      userPull('Cangjie/cangjie_test', 2554),
    ]) })],
  ])
  const list = await readViewerList(api, query({}), 'me', new AbortController().signal)
  assert.equal(list.code, undefined, JSON.stringify(list))
  assert.equal(list.items.length, 2)
  assert.deepEqual(
    list.items.map(i => `${i.ref.repository.owner}/${i.ref.repository.name}#${i.ref.number}`),
    ['Cangjie/cangjie_compiler#2489', 'Cangjie/cangjie_test#2554'],
  )
  assert.ok(calls.some(url => url.startsWith('user/pulls')))
})

test('a repository query reads that repository, not the cross-repository list', async () => {
  const { api, calls } = fakeApi([
    ['repos/o/r/pulls?', () => ({ out: JSON.stringify([{
      number: 3, html_url: 'https://gitcode.com/o/r/merge_requests/3', title: 'x', state: 'open', user: { login: 'me' },
      head: { ref: 'b', sha: 'a'.repeat(40) }, mergeable: true,
    }]) })],
  ])
  const list = await readViewerList(api, query({ repository: { owner: 'o', name: 'r' } }), 'me', new AbortController().signal)
  assert.equal(list.code, undefined)
  assert.equal(list.items.length, 1)
  assert.equal(list.items[0].ref.repository.name, 'r')
  assert.ok(calls.every(url => !url.startsWith('user/pulls')))
})

test('a review-requested list asks the host for the approving scope', async () => {
  const { api, calls } = fakeApi([
    ['scope=need_my_approve', () => ({ out: JSON.stringify([userPull('o/r', 1, { user: { login: 'other' } })]) })],
  ])
  const list = await readViewerList(api, query({ filter: 'review-requested' }), 'me', new AbortController().signal)
  assert.equal(list.code, undefined)
  assert.deepEqual(list.items.map(i => i.ref.number), [1])
  assert.deepEqual(list.items[0].viewerRequest, { team: null })
  assert.ok(calls.some(url => url.includes('scope=need_my_approve')))
})

test('the involved list asks for the reviewing scope, which already contains the approving one', async () => {
  const { api, calls } = fakeApi([
    ['scope=need_my_review', () => ({ out: JSON.stringify([userPull('o/r', 2, { user: { login: 'other' } })]) })],
  ])
  const list = await readViewerList(api, query({ filter: 'involved' }), 'me', new AbortController().signal)
  assert.deepEqual(list.items.map(i => i.ref.number), [2])
  assert.deepEqual(list.items[0].viewerRequest, null)
  assert.ok(calls.some(url => url.includes('scope=need_my_review')))
})

test('the state is applied here because the host empties a scoped listing given one', async () => {
  const { api, calls } = fakeApi([
    ['scope=created_by_me', () => ({ out: JSON.stringify([
      userPull('o/r', 1, { state: 'open' }),
      userPull('o/r', 2, { state: 'merged' }),
    ]) })],
  ])
  const list = await readViewerList(api, query({ state: 'open' }), 'me', new AbortController().signal)
  assert.deepEqual(list.items.map(i => i.ref.number), [1], 'the merged one is filtered out here')
  assert.ok(calls.every(url => url.includes('state=all')), 'the query asks for every state')
})

test('another account pull requests are left out of the authored list', async () => {
  const { api } = fakeApi([
    ['scope=created_by_me', () => ({ out: JSON.stringify([
      userPull('o/r', 1),
      userPull('o/r', 2, { user: { login: 'someone-else' } }),
    ]) })],
  ])
  const list = await readViewerList(api, query({}), 'me', new AbortController().signal)
  assert.deepEqual(list.items.map(i => i.ref.number), [1])
})

test('the order and the limit are applied to the cross-repository list', async () => {
  const { api } = fakeApi([
    ['scope=created_by_me', () => ({ out: JSON.stringify([
      userPull('o/r', 1, { updated_at: '2026-12-01T00:00:00Z' }),
      userPull('o/r', 2, { updated_at: '2026-12-05T00:00:00Z' }),
    ]) })],
  ])
  const list = await readViewerList(api, query({ limit: 1, order: 'updated' }), 'me', new AbortController().signal)
  assert.equal(list.items.length, 1)
  assert.equal(list.items[0].ref.number, 2, 'the most recently updated one is first')
  assert.equal(list.total, 2)
})
