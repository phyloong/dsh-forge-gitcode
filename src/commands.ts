/** The AtomGit CLI commands that bind pull requests to a Session through forge-session. */

import type { ForgeCommandArguments, ForgeCommandRule, ForgeCommandSelection } from '@deepseek-ai/dsh-experimental-forge-session'

/** A pull request web URL on any host, with an optional trailing path, query, or fragment. */
const PULL_REQUEST_URL = /^(https?:\/\/[^\s/]+\/(?:[^\s/]+\/)+merge_requests\/[1-9]\d*)(?:[/?#].*)?$/
/** A repository URL form `owner/repo` resolves against. */
const REPOSITORY_PATH = /^[\w.-]+(?:\/[\w.-]+)+$/
/** A `.`, `..`, or `-` path segment, which no repository path has. */
const DOT_SEGMENT = /\/(?:\.{1,2}|-)(?:\/|$)/
/**
 * A `--repo` value in the forms `gc` accepts: `owner/repo`, `owner/repo.git`, or a repository URL.
 *
 * The host of a URL form must be GitCode's own, because the lookup runs `gc api`, which reaches the one host its
 * credentials belong to and cannot be pointed at another. A URL naming a different host binds nothing rather than
 * looking up a same-named repository on GitCode, which would bind a pull request the command never named.
 */
const REPOSITORY_VALUE = /^(?:https?:\/\/gitcode\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?$/

/**
 * `gc pr create` prints the pull request it opens; every other `gc pr` subcommand that takes a pull request number acts
 * on the pull request a URL or a number with `--repo`/`-R` selects. `gc api` binds the pull request its REST path
 * names under `/pulls/`.
 *
 * The option groups are one flat table per kind, because that is what forge-session parses a command against: it does
 * not know which subcommand a word belongs to. Every option below is one `gc pr --help` reports, and where two
 * subcommands give one shorthand two meanings the long form of the loser is listed alone, so its long form still binds.
 * `--no-interactive` and `--no-update-check` are `gc`'s own persistent flags and appear on every subcommand.
 */
export const GC_COMMANDS: ForgeCommandRule = {
  id: 'gc',
  // Version 2 replaced the lookup, which asked `gc pr view` for `--jq`, a flag only `gc api` has, and widened the
  // option table to the flags `gc pr` actually accepts.
  version: 2,
  executable: 'gc',
  creates: [['pr', 'create']],
  references: {
    subcommands: [
      ['pr', 'view'], ['pr', 'checkout'], ['pr', 'close'], ['pr', 'merge'], ['pr', 'ready'], ['pr', 'reopen'],
      ['pr', 'diff'], ['pr', 'comments'], ['pr', 'review'], ['pr', 'comment'], ['pr', 'edit'], ['pr', 'issues'],
      ['pr', 'reviews'], ['pr', 'reply'], ['pr', 'label'], ['pr', 'test'],
    ],
    // Five shorthands carry two meanings across subcommands, and forge-session parses a command against this one flat
    // table, so each shorthand can keep only one. It keeps the meaning that belongs to a write command: a write that
    // ran but did not bind is missing from the Session for good, while a read that did not bind can be repeated in long
    // form. So `-c` is `--comment` (`pr close`, `pr review`), not `pr view`'s `--comments`; `-d` is `--discussion`
    // (`pr reply`), not `pr merge`'s `--delete-branch`; `-a` is `--add` (`pr label`), not `pr review`'s `--approve`;
    // `-r` is `--remove` (`pr label`), not `--request`/`--ready`; `-l` is `--labels` (`pr edit`), not `pr label`'s
    // `--list`. Every losing meaning stays reachable through its long form, which this table always lists.
    valueOptions: [
      '-R', '--repo',
      '-c', '--comment', '-F', '--comment-file', '--body-file', '-b', '--body', '--branch',
      '-t', '--title', '-H', '--head', '-B', '--base', '--path', '--position',
      '-d', '--discussion', '-m', '--method', '--milestone', '--time-format',
      '-l', '--labels', '--add-label', '--remove-label', '--replace-labels', '-a', '--add', '-r', '--remove',
      '--add-assignee', '--remove-assignee', '--add-reviewer', '--remove-reviewer',
      '--add-tester', '--remove-tester', '--mergers',
      '--draft', '--close-related-issue', '--fork',
      '-i', '--issue', '-L', '--limit', '--page', '--per-page', '--sort', '--direction', '-s', '--state',
      '--format', '--commit-message',
    ],
    flagOptions: [
      '--json', '--web', '-w', '--comments', '--wip', '--ready', '--approve', '--request', '--force',
      '--yes', '-y', '--delete-branch', '--list', '--fill', '-f', '--paginate',
      '--no-interactive', '--no-update-check',
    ],
  },
  apiRequests: {
    subcommands: [['api']],
    valueOptions: ['--method', '-X', '--field', '-f', '--header', '-H', '--input', '--jq'],
    flagOptions: ['--include', '--paginate', '--slurp', '--no-interactive', '--no-update-check'],
  },
  changeRequestPath: String.raw`\/(?:merge_requests|pull_requests|pulls|pull)\/\d+`,
  urlMembers: ['html_url', 'url', 'web_url'],
  select: command => command.kind === 'api-request' ? selectApiPullRequest(command) : selectPullRequest(command),
}

/**
 * Find the pull request a reference command names.
 * @param command - the command's subcommand, operands, and option values.
 * @returns the pull request's URL when the command names its host, a lookup when it names only the number, or
 * undefined when it names none.
 */
function selectPullRequest({ operands, values }: ForgeCommandArguments): ForgeCommandSelection | undefined {
  const [selector] = operands
  if (selector === undefined || operands.length !== 1) return undefined
  const url = PULL_REQUEST_URL.exec(selector)?.[1]
  if (url !== undefined) return { url }
  const repository = values.findLast(([option]) => option === '--repo' || option === '-R')?.[1]
  if (!/^[1-9]\d*$/.test(selector) || !Number.isSafeInteger(Number(selector)) || repository === undefined) return undefined
  const path = repositoryPathOf(repository)
  if (path === undefined) return undefined
  return { lookup: lookup(selector, path) }
}

/**
 * Reduce a `--repo` value to the `owner/repo` the REST path needs.
 * @param value - the option value as written.
 * @returns `owner/repo`, or undefined when the value names no repository this provider can reach.
 */
function repositoryPathOf(value: string): string | undefined {
  const match = REPOSITORY_VALUE.exec(value)
  if (match === null) return undefined
  const [, owner, name] = match
  const path = `${String(owner)}/${String(name)}`
  if (!REPOSITORY_PATH.test(path) || DOT_SEGMENT.test(`/${path}`)) return undefined
  return path
}

/**
 * Find the pull request an `gc api` endpoint names, such as `repos/owner/repo/pulls/12` or
 * `repos/owner%2Frepo/pulls/12/files`.
 * @param command - the command's operands.
 * @returns the pull request's URL when the endpoint names its repository in full, else undefined.
 */
function selectApiPullRequest({ operands }: ForgeCommandArguments): ForgeCommandSelection | undefined {
  const [endpoint] = operands
  if (endpoint === undefined || operands.length !== 1) return undefined
  // The repository path is either inlined with its own slashes, which is what the host accepts, or percent-encoded
  // with `%2F`, which some callers paste from another tool; both name the same repository.
  const match = /^(?:https?:\/\/[^/\s?#]+\/)?\/?(?:api\/v5\/)?repos\/((?:[^/?#\s]+\/)+?[^/?#\s]+)\/pulls\/([1-9]\d*)(?:[/?#].*)?$/.exec(endpoint)
  if (match === null) return undefined
  const [, encoded, number] = match
  const path = decoded(String(encoded))
  if (path === undefined || !REPOSITORY_PATH.test(path) || DOT_SEGMENT.test(`/${path}`)) return undefined
  const [owner, name] = path.split('/')
  if (owner === undefined || name === undefined) return undefined
  return { lookup: lookup(String(number), path) }
}

/**
 * A read-only command that prints exactly the pull request's URL.
 *
 * `gc api` carries this lookup and not `gc pr view`, because `--jq` is a flag of `gc api` alone: `gc pr view` rejects
 * it with exit code 2, which no binding recovers from. The REST path stays unencoded, since GitCode answers a
 * percent-encoded repository path with `HTTP 404`.
 * @param number - pull request number.
 * @param repository - repository as `owner/repo`.
 * @returns the command words.
 */
function lookup(number: string, repository: string): string[] {
  return ['gc', 'api', `repos/${repository}/pulls/${number}`, '--jq', '.html_url']
}

/** A repository path decoded from its URL encoding, or undefined when the encoding is malformed. */
function decoded(encoded: string): string | undefined {
  try {
    return decodeURIComponent(encoded)
  } catch (error) {
    void error // A malformed escape names no repository.
    return undefined
  }
}
