/**
 * GitCode remote URL and pull request URL parsing, and validation of the repository paths inlined into requests.
 *
 * GitCode serves change requests at `/<owner>/<repo>/merge_requests/<n>` while calling them pull requests in its API,
 * so both the web URL form and the API form are accepted.
 */

import type { ChangeRequestRef, ForgeRepository } from '@deepseek-ai/dsh-experimental-forge'

/** Characters GitCode permits in one owner or repository path segment. */
const SEGMENT = /^[A-Za-z0-9_.-]+$/

/** Host, owner, and repository addressed by a URL. */
export interface GitCodeLocation {
  /** Lowercase host name. */
  readonly host: string
  /** Owner or group path, with nested groups joined by `/`. */
  readonly owner: string
  /** Repository path without a `.git` suffix. */
  readonly name: string
}

/**
 * Check one owner or repository path segment.
 * @param value - candidate segment.
 * @returns whether GitCode permits the segment and it is not a dot path.
 */
export function isSegment(value: string): boolean {
  return SEGMENT.test(value) && value !== '.' && value !== '..'
}

/**
 * Split an owner and repository path, rejecting an empty or invalid segment.
 * @param host - host the path is on.
 * @param parts - path segments, the repository last.
 * @returns the owner and repository, or undefined.
 */
export function location(host: string, parts: readonly string[]): GitCodeLocation | undefined {
  if (parts.length < 2 || !parts.every(isSegment)) return undefined
  return { host: host.toLowerCase(), owner: parts.slice(0, -1).join('/'), name: parts.slice(-1).join('') }
}

/**
 * Validate a pull request before its repository path and number are inlined into an API path.
 * @param ref - pull request on a GitCode host.
 * @returns the repository's full path, `owner/repo`.
 * @throws when a path segment is not permitted or the number is not a positive integer.
 */
export function checkedRepository(ref: ChangeRequestRef): string {
  const { owner, name } = ref.repository
  if (!owner.split('/').every(isSegment) || !isSegment(name)) {
    throw new Error(`forge-gitcode: invalid repository ${JSON.stringify(`${owner}/${name}`)}`)
  }
  if (!Number.isSafeInteger(ref.number) || ref.number <= 0) {
    throw new Error(`forge-gitcode: invalid pull request number ${ref.number}`)
  }
  return `${owner}/${name}`
}

/**
 * The REST path prefix of a repository.
 *
 * GitCode answers `HTTP 404` for a request whose repository path is percent-encoded, so the path is inlined as its own
 * segments; {@link checkedRepository} has already refused every character that would need escaping.
 * @param owner - repository owner or group path.
 * @param name - repository name.
 * @returns `repos/<owner>/<name>`.
 */
export function repositoryPrefix(owner: string, name: string): string {
  return `repos/${owner}/${name}`
}

/**
 * The REST path prefix of a pull request.
 * @param ref - pull request on a GitCode host.
 * @returns `repos/<owner>/<name>/pulls/<number>`.
 * @throws as {@link checkedRepository} does.
 */
export function pullRequestPath(ref: ChangeRequestRef): string {
  return `${repositoryPrefix(ref.repository.owner, ref.repository.name)}/pulls/${ref.number}`
}

/**
 * The REST path prefix of the repository a pull request lives in.
 * @param ref - pull request on a GitCode host.
 * @returns `repos/<owner>/<name>`.
 * @throws as {@link checkedRepository} does.
 */
export function repositoryPath(ref: ChangeRequestRef): string {
  checkedRepository(ref)
  return repositoryPrefix(ref.repository.owner, ref.repository.name)
}

/**
 * Parse a Git remote URL. Accepts `http(s)://[user@]host[:port]/owner/repo`, `ssh://[user@]host[:port]/…`,
 * `git://host/…`, and the scp-like `[user@]host:owner/repo`, each with an optional `.git` suffix or trailing slash and
 * with nested owners in the path. HTTP(S) ports belong to the host identity; SSH and Git transport ports do not.
 * @param url - fetch or push URL as Git reports it.
 * @returns the location, or undefined for other URL shapes.
 */
export function parseRemoteUrl(url: string): GitCodeLocation | undefined {
  const trimmed = url.trim()
  const scheme = /^https?:\/\/(?:[^@/]+@)?([^/:]+(?::\d+)?)\/(.+)$/i.exec(trimmed)
    ?? /^(?:ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(trimmed)
  const scp = scheme === null ? /^(?:[^@/:]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(trimmed) : null
  const match = scheme ?? scp
  if (match === null) return undefined
  const [, host = '', path = ''] = match
  return location(host, path.replace(/\/+$/, '').replace(/\.git$/i, '').split('/'))
}

/**
 * Parse a pull request web URL such as `https://gitcode.com/owner/repo/merge_requests/12`.
 * GitCode serves the same change request at several paths — `merge_requests`, `pull_requests`, the plural `pulls`, and
 * the singular `pull` — so every spelling a reader may paste is accepted.
 * @param url - web URL of a pull request.
 * @returns the location and number, or undefined for other URLs.
 */
export function parsePullRequestUrl(url: string): (GitCodeLocation & { readonly number: number }) | undefined {
  const match = /^https?:\/\/([^/]+)\/(.+?)\/(?:merge_requests|pull_requests|pulls|pull)\/(\d+)(?:[/?#].*)?$/i.exec(url.trim())
  if (match === null) return undefined
  const [, host = '', path = '', digits = ''] = match
  const number = Number(digits)
  const parsed = location(host, path.split('/'))
  if (parsed === undefined || !Number.isSafeInteger(number) || number <= 0) return undefined
  return { ...parsed, number }
}

/**
 * Parse an issue web URL such as `https://gitcode.com/owner/repo/issues/12`.
 * @param url - web URL of an issue.
 * @returns the location and number, or undefined for other URLs.
 */
export function parseIssueUrl(url: string): (GitCodeLocation & { readonly number: number }) | undefined {
  const match = /^https?:\/\/([^/]+)\/(.+?)\/issues\/(\d+)(?:[/?#].*)?$/i.exec(url.trim())
  if (match === null) return undefined
  const [, host = '', path = '', digits = ''] = match
  const parsed = location(host, path.split('/'))
  return parsed === undefined ? undefined : { ...parsed, number: Number(digits) }
}

/**
 * Percent-encode each segment of a repository-relative path for a web or API URL.
 * @param path - repository-relative path.
 * @returns the encoded path with `/` kept between segments.
 */
export function encodedPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/')
}

/**
 * Build the repository of a location.
 * @param parsed - parsed host, owner, and repository.
 * @returns the repository of the `gitcode` family.
 */
export function repositoryOf(parsed: GitCodeLocation): ForgeRepository {
  return { forge: 'gitcode', host: parsed.host, owner: parsed.owner, name: parsed.name }
}

/**
 * Resolve an avatar URL the host names by its path, as it does for a stored avatar without a separate asset host.
 * @param host - GitCode host.
 * @param url - avatar URL as the host reports it.
 * @returns the absolute URL, or null when the host names none.
 */
export function avatarUrlOf(host: string, url: string | null | undefined): string | null {
  if (url === null || url === undefined || url === '') return null
  return url.startsWith('/') ? `https://${host}${url}` : url
}
