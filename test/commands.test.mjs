import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GC_COMMANDS } from '../lib/commands.js'

const select = (operands, values = []) => GC_COMMANDS.select({ kind: 'reference', subcommand: ['pr', 'view'], operands, values })

test('a pull request URL binds directly', () => {
  assert.deepEqual(select(['https://gitcode.com/o/r/merge_requests/9']), {
    url: 'https://gitcode.com/o/r/merge_requests/9',
  })
})

test('a number with a repository resolves through a read-only lookup', () => {
  const chosen = select(['9'], [['-R', 'o/r']])
  assert.deepEqual(chosen, {
    lookup: ['gc', 'pr', 'view', '9', '-R', 'o/r', '--json', '--jq', '.html_url'],
  })
})

test('a number without a repository names nothing', () => {
  assert.equal(select(['9'], []), undefined)
  assert.equal(select([], []), undefined)
  assert.equal(select(['9', '10'], [['-R', 'o/r']]), undefined)
  assert.equal(select(['0'], [['-R', 'o/r']]), undefined)
  assert.equal(select(['abc'], [['-R', 'o/r']]), undefined)
})

test('a repository path with a dot segment resolves through the lookup, not a URL guess', () => {
  assert.deepEqual(select(['9'], [['--repo', '../r']]), {
    lookup: ['gc', 'pr', 'view', '9', '-R', '../r', '--json', '--jq', '.html_url'],
  })
})

test('an api endpoint names the pull request it addresses', () => {
  const chosen = GC_COMMANDS.select({
    kind: 'api-request',
    subcommand: ['api'],
    operands: ['repos/o/r/pulls/9/files'],
    values: [],
  })
  assert.deepEqual(chosen, { lookup: ['gc', 'pr', 'view', '9', '-R', 'o/r', '--json', '--jq', '.html_url'] })
})

test('an api endpoint that names no pull request binds nothing', () => {
  for (const endpoint of ['repos/o/r/pulls', 'repos/o/r/issues/9', 'user', 'repos/o/r/pulls/0']) {
    assert.equal(GC_COMMANDS.select({
      kind: 'api-request', subcommand: ['api'], operands: [endpoint], values: [],
    }), undefined, endpoint)
  }
})

test('the rule declares the commands it classifies', () => {
  assert.equal(GC_COMMANDS.executable, 'gc')
  assert.deepEqual(GC_COMMANDS.creates, [['pr', 'create']])
  assert.ok(GC_COMMANDS.references.subcommands.some(words => words.join(' ') === 'pr view'))
  assert.equal(GC_COMMANDS.changeRequestPath, String.raw`\/(?:merge_requests|pull_requests|pulls|pull)\/\d+`)
})
