/**
 * Finds the pull requests that belong to the same delivery as one pull request.
 *
 * A delivery that spans repositories ships as several pull requests naming the same issue, so the walk is: read the
 * pull request's linked issues, then ask, per issue, which pull requests name it.
 *
 * GitCode answers that second question through the AtomGit CLI's `issue prs`, which returns every pull request linked
 * to one issue — across repositories, in one call, in well under a second. The public v5 REST API exposes no such
 * route, and the alternatives were measured and rejected:
 *
 * - Listing a repository's pull requests and reading each one's issues took over three minutes for two repositories
 *   and still missed a sibling past its enumeration bound.
 * - `pulls?search=<number>` narrows server-side but is a text match, not a link check: searching `1471` also returns a
 *   pull request whose only relation is `#1450`, so every hit would need a confirming read.
 *
 * Reading the CLI's answer keeps the walk to one call per issue.
 */

import type { ChangeRequestIssue, ChangeRequestRef, ForgeFailure, ForgeRepository } from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import type { GcRunner } from './gc.ts'
import { issueKeyOf, issueKeyString } from './family.ts'
import type { IssueKey } from './family.ts'

/** A sibling the walk found. */
export interface SiblingCandidate {
  /** The pull request. */
  readonly ref: ChangeRequestRef
  /** Title as the host reports it. */
  readonly title: string
  /** Lifecycle state as the host reports it. */
  readonly state: string
}

/** What the walk produced, and what bounded it. */
export interface SiblingResult {
  /** Issues the starting pull request links, which the family is built around. */
  readonly issues: readonly IssueKey[]
  /** The other pull requests that name one of those issues, excluding the starting one. */
  readonly siblings: readonly SiblingCandidate[]
  /**
   * Whether an issue's linked pull requests could not be read, so a sibling may be missing; a family read with this set
   * is incomplete rather than known to have no other members.
   */
  readonly truncated: boolean
}

/** One pull request as `gc issue prs --json` reports it. */
const linkedPullSchema = z.object({
  number: z.number(),
  html_url: z.string(),
  title: z.string().nullish(),
  state: z.string().nullish(),
})

/**
 * Find the pull requests that share an issue with `ref`.
 * @param gc - runner that executes `gc` on the host.
 * @param readIssues - reads the issues one pull request links, which the provider supplies.
 * @param ref - the pull request whose family to find.
 * @param signal - cancellation of the walk.
 * @returns the issues and the siblings, or why the walk could not start.
 */
export async function findSiblings(
  gc: GcRunner,
  ref: ChangeRequestRef,
  signal: AbortSignal,
  readIssues: (ref: ChangeRequestRef, signal: AbortSignal) => Promise<readonly ChangeRequestIssue[] | undefined>,
): Promise<SiblingResult | ForgeFailure> {
  const issues = await readIssues(ref, signal)
  if (issues === undefined) return { code: 'unavailable', message: 'the pull request links could not be read' }
  if (issues.length === 0) return { issues: [], siblings: [], truncated: false }

  const self = `${ref.repository.owner}/${ref.repository.name}#${ref.number}`
  const found = new Map<string, SiblingCandidate>()
  let truncated = false
  for (const issue of issues) {
    const linked = await linkedPullRequests(gc, issue, signal)
    if (linked === undefined) {
      truncated = true
      continue
    }
    for (const pull of linked) {
      const parsed = parsePullRequestUrl(pull.html_url, ref.repository.host)
      if (parsed === undefined) continue
      const identity = `${parsed.repository.owner}/${parsed.repository.name}#${parsed.number}`
      if (identity === self || found.has(identity)) continue
      found.set(identity, { ref: parsed, title: pull.title ?? '', state: pull.state ?? 'open' })
    }
  }

  const siblings = [...found.values()].sort((left, right) => compareCandidates(left.ref, right.ref))
  return { issues: issues.map(issueKeyOf), siblings, truncated }
}

/**
 * Read the pull requests linked to one issue, through the CLI's `issue prs`.
 *
 * The command is asked for JSON so the answer names each pull request's page, which carries the repository a
 * cross-repository sibling lives in.
 * @param gc - runner that executes `gc` on the host.
 * @param issue - the issue whose links to read.
 * @param signal - cancellation of the read.
 * @returns the linked pull requests, or undefined when the command did not answer with a list.
 */
async function linkedPullRequests(
  gc: GcRunner, issue: ChangeRequestIssue, signal: AbortSignal,
): Promise<readonly z.infer<typeof linkedPullSchema>[] | undefined> {
  const repository = `${issue.repository.owner}/${issue.repository.name}`
  let output
  try {
    output = await gc(['issue', 'prs', String(issue.number), '-R', repository, '--json'], signal)
  } catch (error) {
    if (signal.aborted) throw signal.reason
    void error
    return undefined
  }
  if (output.exitCode !== 0) return undefined
  const parsed = z.array(linkedPullSchema).safeParse(jsonOf(output.stdout))
  return parsed.success ? parsed.data : undefined
}

/**
 * Read a pull request reference from its page URL.
 * @param url - pull request page URL, as the CLI reports it.
 * @param host - host the provider serves.
 * @returns the reference, or undefined when the URL names no pull request.
 */
function parsePullRequestUrl(url: string, host: string): ChangeRequestRef | undefined {
  const match = /^https?:\/\/([^/]+)\/(.+?)\/(?:merge_requests|pull_requests|pulls|pull)\/(\d+)(?:[/?#].*)?$/i.exec(url)
  if (match === null) return undefined
  const [, urlHost = '', path = '', digits = ''] = match
  const number = Number(digits)
  if (!Number.isSafeInteger(number) || number <= 0) return undefined
  const parts = path.split('/')
  if (parts.length < 2) return undefined
  const repository: ForgeRepository = {
    forge: 'gitcode',
    host: urlHost.toLowerCase() === host.toLowerCase() ? host : urlHost.toLowerCase(),
    owner: parts.slice(0, -1).join('/'),
    name: parts[parts.length - 1] as string,
  }
  return { repository, number }
}

/** Parse JSON output, or undefined when it is not JSON. */
function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    void error
    return undefined
  }
}

/** Order two candidates by repository, then number. */
function compareCandidates(left: ChangeRequestRef, right: ChangeRequestRef): number {
  const a = `${left.repository.owner}/${left.repository.name}#${String(left.number).padStart(12, '0')}`
  const b = `${right.repository.owner}/${right.repository.name}#${String(right.number).padStart(12, '0')}`
  return a < b ? -1 : a > b ? 1 : 0
}
