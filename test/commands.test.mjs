import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GC_COMMANDS } from '../lib/commands.js'

const select = (operands, values = []) => GC_COMMANDS.select({ kind: 'reference', subcommand: ['pr', 'view'], operands, values })

/** The lookup of a number and repository, which is the same for every reference subcommand and every API endpoint. */
const LOOKUP = ['gc', 'api', 'repos/o/r/pulls/9', '--jq', '.html_url']

test('a pull request URL binds directly', () => {
  assert.deepEqual(select(['https://gitcode.com/o/r/merge_requests/9']), {
    url: 'https://gitcode.com/o/r/merge_requests/9',
  })
})

test('a number with a repository resolves through a read-only lookup', () => {
  assert.deepEqual(select(['9'], [['-R', 'o/r']]), { lookup: LOOKUP })
})

test('a number without a repository names nothing', () => {
  assert.equal(select(['9'], []), undefined)
  assert.equal(select([], []), undefined)
  assert.equal(select(['9', '10'], [['-R', 'o/r']]), undefined)
  assert.equal(select(['0'], [['-R', 'o/r']]), undefined)
  assert.equal(select(['abc'], [['-R', 'o/r']]), undefined)
})

test('every --repo form gc accepts resolves to the same REST path', () => {
  // `gc` takes `owner/repo`, `owner/repo.git`, and a repository URL. All three name repo `o/r`, so the lookup must
  // reach the same endpoint for each.
  for (const value of ['o/r', 'o/r.git', 'https://gitcode.com/o/r']) {
    assert.deepEqual(select(['9'], [['--repo', value]]), { lookup: LOOKUP }, value)
  }
})

test('a --repo value that names no reachable repository binds nothing', () => {
  // The lookup splices the repository into `repos/{owner}/{repo}/pulls/{n}`, so a value that is not a repository path
  // would name an endpoint the command did not. A URL on another host is refused rather than looked up on GitCode,
  // since `gc api` cannot reach that host and a same-named repository there would bind a pull request nobody named.
  for (const value of ['../r', 'o/..', 'o', '', 'https://github.com/o/r', 'gitcode.com/o/r']) {
    assert.equal(select(['9'], [['--repo', value]]), undefined, value)
  }
})

test('an api endpoint names the pull request it addresses', () => {
  const chosen = GC_COMMANDS.select({
    kind: 'api-request',
    subcommand: ['api'],
    operands: ['repos/o/r/pulls/9/files'],
    values: [],
  })
  assert.deepEqual(chosen, { lookup: LOOKUP })
})

test('an api endpoint that names no pull request binds nothing', () => {
  for (const endpoint of ['repos/o/r/pulls', 'repos/o/r/issues/9', 'user', 'repos/o/r/pulls/0']) {
    assert.equal(GC_COMMANDS.select({
      kind: 'api-request', subcommand: ['api'], operands: [endpoint], values: [],
    }), undefined, endpoint)
  }
})

test('the lookup asks a subcommand that has --jq', () => {
  // `--jq` is a flag of `gc api` alone: `gc pr view --json --jq .html_url` exits 2, and forge-session then binds
  // nothing. The lookup must stay on the subcommand whose help lists the flag.
  const { lookup } = select(['9'], [['-R', 'o/r']])
  assert.deepEqual(lookup.slice(0, 2), ['gc', 'api'])
  assert.ok(lookup.includes('--jq'))
  assert.equal(lookup[lookup.indexOf('--jq') + 1], '.html_url')
  // The host answers a percent-encoded repository path with HTTP 404, so the lookup must leave it unencoded.
  assert.equal(lookup[2], 'repos/o/r/pulls/9')
})

test('the rule declares the commands it classifies', () => {
  assert.equal(GC_COMMANDS.executable, 'gc')
  assert.deepEqual(GC_COMMANDS.creates, [['pr', 'create']])
  assert.ok(GC_COMMANDS.references.subcommands.some(words => words.join(' ') === 'pr view'))
  assert.equal(GC_COMMANDS.changeRequestPath, String.raw`\/(?:merge_requests|pull_requests|pulls|pull)\/\d+`)
})

/**
 * Parse a command line the way forge-session does: every word after the executable must be a subcommand, an operand, a
 * declared value option with its value, or a declared flag, else the command binds nothing.
 */
function classify(commandLine) {
  const words = commandLine.trim().split(/\s+/).slice(1)
  for (const [group, kind] of [[GC_COMMANDS.references, 'reference'], [GC_COMMANDS.apiRequests, 'api-request']]) {
    const positional = []
    const values = []
    let pending
    let rejected = false
    for (const word of words) {
      if (pending !== undefined) {
        values.push([pending, word])
        pending = undefined
      } else if (!word.startsWith('-') || word === '-') positional.push(word)
      else {
        const split = word.indexOf('=')
        const option = split === -1 ? word : word.slice(0, split)
        if (group.valueOptions.includes(option)) {
          if (split === -1) pending = option
          else values.push([option, word.slice(split + 1)])
        } else if (!word.startsWith('--') && group.valueOptions.includes(word.slice(0, 2))) {
          values.push([word.slice(0, 2), word.slice(2)])
        } else if (!group.flagOptions.includes(option)) {
          rejected = true
          break
        }
      }
    }
    if (rejected || pending !== undefined) continue
    const subcommand = group.subcommands.find(sequence => sequence.every((word, index) => positional[index] === word))
    if (subcommand === undefined) continue
    return GC_COMMANDS.select({ kind, subcommand, operands: positional.slice(subcommand.length), values }, {})
  }
  return undefined
}

test('every gc pr subcommand that takes a number binds it', () => {
  const commands = [
    'gc pr view 9 -R o/r', 'gc pr view 9 -R o/r --json', 'gc pr view 9 -R o/r --comments',
    'gc pr view 9 -R o/r --web', 'gc pr view 9 -R o/r --time-format relative',
    'gc pr checkout 9 -R o/r -b fix', 'gc pr close 9 -R o/r -c done', 'gc pr close 9 -R o/r --comment done --yes',
    'gc pr merge 9 -R o/r -m squash --delete-branch', 'gc pr merge 9 -R o/r --method merge --delete-branch',
    'gc pr ready 9 -R o/r --ready', 'gc pr ready 9 -R o/r --wip --yes',
    'gc pr reopen 9 -R o/r', 'gc pr diff 9 -R o/r --json', 'gc pr comments 9 -R o/r -L 20',
    'gc pr review 9 -R o/r --approve', 'gc pr review 9 -R o/r -c ok',
    'gc pr review 9 -R o/r -F body.txt', 'gc pr review 9 -R o/r --request', 'gc pr review 9 -R o/r --force',
    'gc pr comment 9 -R o/r -b hi', 'gc pr comment 9 -R o/r -b hi --path src/a.ts --position 12',
    'gc pr comment 9 -R o/r -F body.txt',
    'gc pr edit 9 -R o/r --add-label bug', 'gc pr edit 9 -R o/r --title x --body y --draft true',
    'gc pr edit 9 -R o/r --add-reviewer alice', 'gc pr edit 9 -R o/r -l bug,ui',
    'gc pr edit 9 -R o/r --remove-label bug --replace-labels bug,ui --milestone 3',
    'gc pr issues 9 -R o/r', 'gc pr reviews 9 -R o/r', 'gc pr reply 9 -R o/r -b ok -d 123',
    'gc pr label 9 -R o/r -a bug', 'gc pr label 9 -R o/r -r bug', 'gc pr label 9 -R o/r --list',
    'gc pr test 9 -R o/r --force --yes',
  ]
  for (const command of commands) {
    assert.deepEqual(classify(command), { lookup: LOOKUP }, command)
  }
})

test('a shorthand belongs to the write command that shares it', () => {
  // forge-session parses one flat option table, so a shorthand that two subcommands define differently can keep only
  // one meaning. The write command keeps it: a write that ran without binding is lost for good.
  const writeShorthands = [
    ['gc pr close 9 -R o/r -c done', '-c', '--comment'],
    ['gc pr reply 9 -R o/r -d 1', '-d', '--discussion'],
    ['gc pr label 9 -R o/r -a bug', '-a', '--add'],
    ['gc pr label 9 -R o/r -r bug', '-r', '--remove'],
    ['gc pr edit 9 -R o/r -l bug', '-l', '--labels'],
  ]
  for (const [command, shorthand, long] of writeShorthands) {
    assert.deepEqual(classify(command), { lookup: LOOKUP }, `${shorthand} belongs to ${long}`)
  }
  // The losing meanings stay reachable in long form, so no command is unbindable outright.
  for (const command of [
    'gc pr view 9 -R o/r --comments', 'gc pr merge 9 -R o/r --delete-branch', 'gc pr review 9 -R o/r --approve',
    'gc pr ready 9 -R o/r --ready', 'gc pr label 9 -R o/r --list',
  ]) {
    assert.deepEqual(classify(command), { lookup: LOOKUP }, command)
  }
})

test("gc's own persistent flags do not stop a binding", () => {
  for (const command of [
    'gc pr close 9 -R o/r --yes --no-interactive',
    'gc pr merge 9 -R o/r --no-interactive --no-update-check',
    'gc api repos/o/r/pulls/9 --no-interactive',
  ]) {
    assert.deepEqual(classify(command), { lookup: LOOKUP }, command)
  }
})

test('a command that names no pull request binds nothing', () => {
  for (const command of [
    // `gc pr create` is a create command, not a reference, and prints the pull request it opens.
    'gc pr create -R o/r -t x -b y',
    // `gc pr list` names no pull request.
    'gc pr list -R o/r --state open -L 10',
    // `gc pr sync` names its own pull request with `--source-pr`, which is not the numeric operand.
    'gc pr sync 9 -R o/r',
    // `gc pr update` is not a subcommand; `gc pr` prints its help.
    'gc pr update 9 -R o/r',
  ]) {
    assert.equal(classify(command), undefined, command)
  }
})

test('the subcommands the rule lists are the ones gc has', () => {
  // `gc pr update` does not exist, and the help of `gc pr` is what answers it, so listing it would claim a command the
  // CLI refuses.
  const listed = GC_COMMANDS.references.subcommands.map(words => words.join(' '))
  assert.ok(!listed.includes('pr update'))
  for (const words of ['pr issues', 'pr reviews', 'pr reply', 'pr label', 'pr test']) assert.ok(listed.includes(words), words)
})

test('no option is listed as both a value option and a flag', () => {
  // forge-session throws while loading a rule that lists one option as both, which would take the plugin down instead
  // of merely failing to bind a command.
  for (const group of [GC_COMMANDS.references, GC_COMMANDS.apiRequests]) {
    const values = new Set(group.valueOptions)
    for (const option of group.flagOptions) assert.ok(!values.has(option), option)
    assert.equal(new Set(group.valueOptions).size, group.valueOptions.length, 'a value option is listed twice')
    assert.equal(new Set(group.flagOptions).size, group.flagOptions.length, 'a flag is listed twice')
  }
})
