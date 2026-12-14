/** The AtomGit CLI commands that bind pull requests to a Session through forge-session. */

import type { ForgeCommandArguments, ForgeCommandRule, ForgeCommandSelection } from '@deepseek-ai/dsh-experimental-forge-session'

/** A pull request web URL on any host, with an optional trailing path, query, or fragment. */
const PULL_REQUEST_URL = /^(https?:\/\/[^\s/]+\/(?:[^\s/]+\/)+merge_requests\/[1-9]\d*)(?:[/?#].*)?$/
/** A repository URL form `owner/repo` resolves against. */
const REPOSITORY_PATH = /^[\w.-]+(?:\/[\w.-]+)+$/
/** A `.`, `..`, or `-` path segment, which no repository path has. */
const DOT_SEGMENT = /\/(?:\.{1,2}|-)(?:\/|$)/

/**
 * `gc pr create` prints the pull request it opens; `gc pr view`, `gc pr update`, `gc pr checkout`, `gc pr close`,
 * `gc pr merge`, `gc pr ready`, and `gc pr reopen` act on the pull request a URL or a number with `--repo`/`-R`
 * selects. `gc api` binds the pull request its REST path names under `/pulls/`.
 */
export const GC_COMMANDS: ForgeCommandRule = {
  id: 'gc',
  version: 1,
  executable: 'gc',
  creates: [['pr', 'create']],
  references: {
    subcommands: [
      ['pr', 'view'], ['pr', 'update'], ['pr', 'checkout'], ['pr', 'close'], ['pr', 'merge'], ['pr', 'ready'],
      ['pr', 'reopen'], ['pr', 'diff'], ['pr', 'comments'], ['pr', 'review'], ['pr', 'comment'], ['pr', 'edit'],
    ],
    valueOptions: [
      '-R', '--repo', '--body', '-b', '--body-file', '--title', '-t', '--head', '-H', '--base', '-B', '--path',
      '--position', '--discussion', '-d', '--method', '-m', '--labels', '-l', '--issue', '--comment', '-c',
      '--comment-file', '--format', '--page', '--per-page', '--limit', '-L', '--sort', '--direction', '--state',
    ],
    flagOptions: [
      '--json', '--web', '-w', '--draft', '-f', '--yes', '-y', '--delete-branch', '--force', '--approve',
      '--request', '--wip', '-r', '--ready', '--paginate',
    ],
  },
  apiRequests: {
    subcommands: [['api']],
    valueOptions: ['--method', '-X', '--field', '-f', '--header', '-H', '--input', '--jq', '--output'],
    flagOptions: ['--include', '--paginate', '--slurp'],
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
  if (!REPOSITORY_PATH.test(repository) || DOT_SEGMENT.test(`/${repository}`)) return { lookup: lookup(selector, repository) }
  return { lookup: lookup(selector, repository) }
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
 * @param number - pull request number.
 * @param repository - repository as `owner/repo`.
 * @returns the command words.
 */
function lookup(number: string, repository: string): string[] {
  return ['gc', 'pr', 'view', number, '-R', repository, '--json', '--jq', '.html_url']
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
