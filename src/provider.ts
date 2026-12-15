/**
 * GitCode implementation of the forge provider contract, read and written through the AtomGit CLI on the host.
 *
 * GitCode's REST v5 answers in GitHub's shape, not GitLab's: change requests live under `/pulls/`, reviews are one
 * `POST /pulls/{n}/review`, threads are comments with nested replies, and checks come from the Actions v8 API. The
 * mapping below is therefore written against GitCode's own fields rather than translated from the GitLab provider.
 */

import { changeRequestKey } from '@deepseek-ai/dsh-experimental-forge'
import type {
  ChangeRequestActivity, ChangeRequestIssue, ChangeRequestDescription, ChangeRequestKey, ChangeRequestRef,
  ChangeRequestSnapshot, ChangeRequestStateChange, ForgeActionFailure, ForgeCommitList, ForgeFailure, ForgeProvider, ForgeReadiness,
  ForgeRepository, ForgeRerunRequest, ForgeReviewData, ForgeReviewerCandidate, ForgeReviewersRequest, ForgeReviewRequest,
  ForgeReviewResult, ForgeReviewWrite, ForgeReviewWriteResult, ForgeViewerCapability, ForgeViewerFilter, ForgeViewerList,
  ForgeViewerQuery, MergeRequest,
} from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import { readActivity } from './activity.ts'
import { GitCodeApi } from './api.ts'
import { readHeadChecks } from './checks.ts'
import { readCommits } from './commits.ts'
import { comparePatch, fileTextOf, lineCountsOf, readDiff, readMergeBase, isCommit } from './diff.ts'
import { readDescription } from './description.ts'
import type { GcRunner } from './gc.ts'
import { countUnresolved, readReviewThreads } from './review.ts'
import { findSiblings } from './siblings.ts'
import type { SiblingResult } from './siblings.ts'
import { issueOf, linkedIssueSchema, pullRequestSchema, snapshotOf } from './status.ts'
import { encodedPath, parsePullRequestUrl, parseRemoteUrl, pullRequestPath, repositoryOf, repositoryPath, repositoryPrefix } from './urls.ts'
import { readViewerList, readViewerName, VIEWER_FILTERS, VIEWER_PAGE } from './viewer.ts'
import { addComment, changeState, merge, requestReviews, rerunChecks, submitReview, writeReview } from './writes.ts'

/** Bounds of one provider's reads and caches. */
interface GitCodeLimits {
  /** Maximum combined JSON bytes one review read keeps. */
  readonly maxOutputBytes: number
  /** Most review threads one review read returns. */
  readonly maxReviewThreads: number
  /** Most commits one commit listing returns. */
  readonly maxCommits: number
  /** Most pull requests one status fetch reads at once. */
  readonly maxConcurrentRequests: number
}

/** Reads and writes GitCode pull requests through a `gc` runner. */
export class GitCodeProvider implements ForgeProvider {
  readonly forge = 'gitcode'
  readonly hosts: readonly string[]
  readonly label = 'GitCode'
  readonly changeRequestNoun = 'pull-request'
  readonly viewer: ForgeViewerCapability
  private readonly api: GitCodeApi
  private readonly served: ReadonlySet<string>
  /** Login of the signed-in user, as the latest read named it. */
  private viewerName: string | undefined

  /**
   * @param gc - runner that executes `gc` on the host.
   * @param hosts - host names this provider serves, such as `gitcode.com`.
   * @param limits - read and cache bounds.
   */
  constructor(private readonly gc: GcRunner, hosts: readonly string[], private readonly limits: GitCodeLimits) {
    this.hosts = [...new Set(hosts.map(host => host.toLowerCase()))]
    if (this.hosts.length === 0) throw new Error('forge-gitcode: at least one host is required')
    this.served = new Set(this.hosts)
    // `gc api` sends every request to the one host its credentials belong to, so one instance serves one host.
    this.api = new GitCodeApi(gc, this.hosts[0] as string)
    this.viewer = { hosts: this.hosts, filters: VIEWER_FILTERS, maxItems: VIEWER_PAGE }
  }

  async listForViewer(query: ForgeViewerQuery, signal: AbortSignal): Promise<ForgeViewerList | ForgeFailure> {
    const failure = this.hostFailure(query.host)
    if (failure !== undefined) return failure
    if (!Number.isSafeInteger(query.limit) || query.limit <= 0 || query.limit > VIEWER_PAGE) {
      throw new Error(`forge-gitcode: viewer list limit must be a positive integer no greater than ${VIEWER_PAGE}`)
    }
    const viewer = await this.viewerOf(signal)
    if (typeof viewer !== 'string') return viewer
    return await readViewerList(this.api, query, viewer, signal)
  }

  async countForViewer(host: string, signal: AbortSignal): Promise<ReadonlyMap<ForgeViewerFilter, number> | ForgeFailure> {
    const failure = this.hostFailure(host)
    if (failure !== undefined) return failure
    const viewer = await this.viewerOf(signal)
    if (typeof viewer !== 'string') return viewer
    // Each list is the host's own scope across repositories, so every one counts what it names.
    const counts = new Map<ForgeViewerFilter, number>()
    for (const filter of ['authored', 'review-requested', 'involved'] as const) {
      const list = await readViewerList(this.api, {
        host, filter, repository: null, limit: VIEWER_PAGE, state: 'open', order: 'updated', author: null,
      }, viewer, signal)
      if ('code' in list) return list
      counts.set(filter, list.total)
    }
    return counts
  }

  async readDescription(ref: ChangeRequestRef, signal: AbortSignal): Promise<ChangeRequestDescription | ForgeFailure> {
    const failure = this.hostFailure(ref.repository.host)
    if (failure !== undefined) return failure
    return await readDescription(this.api, ref, signal)
  }

  async readActivity(ref: ChangeRequestRef, signal: AbortSignal): Promise<ChangeRequestActivity | ForgeFailure> {
    const failure = this.hostFailure(ref.repository.host)
    if (failure !== undefined) return failure
    return await readActivity(this.api, ref, signal)
  }

  async addComment(ref: ChangeRequestRef, body: string, signal: AbortSignal): Promise<ForgeActionFailure | undefined> {
    const refused = this.writable(ref.repository.host, null)
    if (refused !== undefined) return refused
    return await addComment(this.api, ref, body, signal)
  }

  repositoryFromRemote(url: string): ForgeRepository | undefined {
    const parsed = parseRemoteUrl(url)
    return parsed === undefined || !this.served.has(parsed.host) ? undefined : repositoryOf(parsed)
  }

  changeRequestFromUrl(url: string): ChangeRequestRef | undefined {
    const parsed = parsePullRequestUrl(url)
    return parsed === undefined || !this.served.has(parsed.host) ? undefined : { repository: repositoryOf(parsed), number: parsed.number }
  }

  changeRequestUrl(ref: ChangeRequestRef): string {
    const { host, owner, name } = ref.repository
    return `https://${host}/${owner}/${name}/merge_requests/${ref.number}`
  }

  async fetch(
    refs: readonly ChangeRequestRef[], signal: AbortSignal,
  ): Promise<ReadonlyMap<ChangeRequestKey, ChangeRequestSnapshot | ForgeFailure>> {
    const results = new Map<ChangeRequestKey, ChangeRequestSnapshot | ForgeFailure>()
    for (const ref of refs) {
      const failure = this.hostFailure(ref.repository.host)
      results.set(changeRequestKey(ref), failure ?? await this.snapshot(ref, signal))
    }
    return results
  }

  async fetchChecks(ref: ChangeRequestRef, signal: AbortSignal): Promise<ChangeRequestSnapshot | ForgeFailure> {
    const failure = this.hostFailure(ref.repository.host)
    if (failure !== undefined) return failure
    return await this.snapshot(ref, signal)
  }

  async findByHead(repository: ForgeRepository, branch: string, signal: AbortSignal): Promise<readonly ChangeRequestRef[]> {
    const failure = this.hostFailure(repository.host)
    if (failure !== undefined) throw new Error(failure.message)
    const path = repositoryPrefix(repository.owner, repository.name)
    const read = await this.api.restAll(`${path}/pulls?state=open&head=${encodeURIComponent(branch)}`, signal)
    if (!read.ok) throw new Error(`forge-gitcode: head branch lookup failed: ${read.failure.message}`)
    const parsed = z.array(z.object({ number: z.number(), head: z.object({ ref: z.string() }).nullish() })).safeParse(read.body)
    if (!parsed.success) throw new Error('forge-gitcode: unexpected GitCode response to the head branch lookup')
    return parsed.data.filter(item => item.head?.ref === branch).map(item => ({ repository, number: item.number }))
  }

  async readiness(host: string, signal: AbortSignal): Promise<ForgeReadiness> {
    const failure = this.hostFailure(host)
    if (failure !== undefined) return { state: 'unavailable', message: failure.message, signIn: null }
    const read = await this.api.rest('user', signal)
    if (read.ok) return { state: 'ready', message: null, signIn: null }
    if (read.failure.code === 'unauthenticated') {
      // `gc auth login --hostname` signs in one host without touching the others, so the command names the host the
      // panel is reporting on rather than whichever host the CLI would otherwise pick.
      return {
        state: 'unauthenticated',
        message: read.failure.message,
        signIn: { command: `gc auth login --hostname ${this.api.host}` },
      }
    }
    if (read.failure.code === 'tool-missing') return { state: 'tool-missing', message: read.failure.message, signIn: null }
    return { state: 'unavailable', message: read.failure.message, signIn: null }
  }

  async markReady(ref: ChangeRequestRef, signal: AbortSignal): Promise<ForgeActionFailure | undefined> {
    return await this.changeState(ref, 'ready', signal)
  }

  async changeState(ref: ChangeRequestRef, change: ChangeRequestStateChange, signal: AbortSignal): Promise<ForgeActionFailure | undefined> {
    const refused = this.writable(ref.repository.host, null)
    if (refused !== undefined) return refused
    return await changeState(this.api, ref, change, signal)
  }

  async merge(ref: ChangeRequestRef, request: MergeRequest, signal: AbortSignal): Promise<ForgeActionFailure | undefined> {
    const refused = this.writable(ref.repository.host, request.headSha)
    if (refused !== undefined) return refused
    return await merge(this.api, ref, request, signal)
  }

  async submitReview(ref: ChangeRequestRef, request: ForgeReviewRequest, signal: AbortSignal): Promise<ForgeReviewResult> {
    const refused = this.writable(ref.repository.host, request.headSha)
    if (refused !== undefined) return { ok: false, code: 'failed', message: refused.message }
    return await submitReview(this.api, ref, request, signal)
  }

  async readReview(ref: ChangeRequestRef, headSha: string, signal: AbortSignal): Promise<ForgeReviewData | ForgeFailure> {
    const failure = this.hostFailure(ref.repository.host)
    if (failure !== undefined) return failure
    return await readReviewThreads(
      this.api, ref, headSha, this.limits.maxReviewThreads, this.limits.maxOutputBytes, signal,
    )
  }

  async writeReview(ref: ChangeRequestRef, write: ForgeReviewWrite, signal: AbortSignal): Promise<ForgeReviewWriteResult> {
    const refused = this.writable(ref.repository.host, write.headSha)
    if (refused !== undefined) return { ok: false, code: 'failed', message: refused.message }
    return await writeReview(this.api, ref, write, signal)
  }

  async rerunChecks(ref: ChangeRequestRef, request: ForgeRerunRequest, signal: AbortSignal): Promise<ForgeActionFailure | undefined> {
    const refused = this.writable(ref.repository.host, request.headSha)
    if (refused !== undefined) return refused
    const snapshot = await this.snapshot(ref, signal)
    if ('code' in snapshot) return { code: 'failed', message: snapshot.message }
    const runId = snapshot.checks.find(check => check.state === 'failure' && check.rerun !== null)?.rerun
    if (runId === undefined || runId === null) return { code: 'failed', message: 'GitCode reported no failed check to rerun' }
    return await rerunChecks(this.api, ref, String(runId).split('/')[0] as string, signal)
  }

  async requestReviews(ref: ChangeRequestRef, request: ForgeReviewersRequest, signal: AbortSignal): Promise<ForgeActionFailure | undefined> {
    const refused = this.writable(ref.repository.host, null)
    if (refused !== undefined) return refused
    return await requestReviews(this.api, ref, request, signal)
  }

  async reviewerCandidates(ref: ChangeRequestRef, query: string, signal: AbortSignal): Promise<readonly ForgeReviewerCandidate[] | ForgeFailure> {
    const failure = this.hostFailure(ref.repository.host)
    if (failure !== undefined) return failure
    const read = await this.api.restAll(`${repositoryPath(ref)}/collaborators`, signal)
    if (!read.ok) return read.failure
    const parsed = z.array(z.object({ login: z.string().nullish(), name: z.string().nullish(), avatar_url: z.string().nullish() })).safeParse(read.body)
    if (!parsed.success) return { code: 'unavailable', message: 'unexpected GitCode response to the collaborator read' }
    const needle = query.trim().toLowerCase()
    return parsed.data
      .filter(user => user.login != null && (needle === '' || user.login.toLowerCase().includes(needle) || (user.name ?? '').toLowerCase().includes(needle)))
      .slice(0, 20)
      .map(user => ({ login: user.login as string, name: user.name ?? null, avatarUrl: user.avatar_url ?? null, suggested: false }))
  }

  async diff(ref: ChangeRequestRef, headSha: string, signal: AbortSignal, base?: string): Promise<string | ForgeFailure> {
    const failure = this.hostFailure(ref.repository.host)
    if (failure !== undefined) return failure
    if (!isCommit(headSha)) throw new Error(`forge-gitcode: invalid head commit ${JSON.stringify(headSha)}`)
    return await readDiff(this.api, ref, headSha, base, signal)
  }

  async fileText(ref: ChangeRequestRef, commit: string, path: string, signal: AbortSignal): Promise<string | ForgeFailure> {
    const failure = this.hostFailure(ref.repository.host)
    if (failure !== undefined) return failure
    if (!isCommit(commit)) throw new Error(`forge-gitcode: invalid commit ${JSON.stringify(commit)}`)
    return await fileTextOf(this.api, ref, commit, path, signal)
  }

  fileUrl(ref: ChangeRequestRef, commit: string, path: string): string {
    const { host, owner, name } = ref.repository
    return `https://${host}/${owner}/${name}/blob/${commit}/${encodedPath(path)}`
  }

  async commits(ref: ChangeRequestRef, signal: AbortSignal): Promise<ForgeCommitList | ForgeFailure> {
    const failure = this.hostFailure(ref.repository.host)
    if (failure !== undefined) return failure
    return await readCommits(this.api, ref, this.limits.maxCommits, signal)
  }

  async compare(ref: ChangeRequestRef, base: string, head: string, signal: AbortSignal): Promise<string | ForgeFailure> {
    const failure = this.hostFailure(ref.repository.host)
    if (failure !== undefined) return failure
    if (!isCommit(base) || !isCommit(head)) throw new Error(`forge-gitcode: invalid commits ${JSON.stringify(`${base}..${head}`)}`)
    return await comparePatch(this.api, ref, base, head, signal)
  }

  async mergeBase(ref: ChangeRequestRef, base: string, head: string, signal: AbortSignal): Promise<string | ForgeFailure> {
    const failure = this.hostFailure(ref.repository.host)
    if (failure !== undefined) return failure
    if (!isCommit(base) || !isCommit(head)) throw new Error(`forge-gitcode: invalid commits ${JSON.stringify(`${base}..${head}`)}`)
    return await readMergeBase(this.api, ref, base, head, signal)
  }

  /**
   * Read one pull request's snapshot: its detail, its head checks, its reviewer verdicts, and its unresolved threads.
   */
  private async snapshot(ref: ChangeRequestRef, signal: AbortSignal): Promise<ChangeRequestSnapshot | ForgeFailure> {
    const read = await this.api.rest(pullRequestPath(ref), signal)
    if (!read.ok) return read.failure
    const parsed = pullRequestSchema.safeParse(read.body)
    if (!parsed.success) return { code: 'unavailable', message: 'unexpected GitCode response to the pull request read' }
    const detail = parsed.data
    const [checks, threads, counts, linked] = await Promise.all([
      readHeadChecks(this.api, ref, detail.head.sha ?? '', detail.head.ref, signal),
      countUnresolved(this.api, ref, signal),
      lineCountsOf(this.api, ref, signal),
      this.linkedIssues(ref, signal),
    ])
    const verdicts = new Map<string, import('@deepseek-ai/dsh-experimental-forge').ReviewVerdict>()
    const checkList = 'code' in checks ? [] : checks.checks
    const unresolved = 'code' in threads ? 0 : threads.unresolved
    return snapshotOf(
      ref,
      detail,
      'code' in counts ? { additions: 0, deletions: 0 } : counts,
      linked,
      checkList,
      'code' in checks ? true : checks.truncated,
      true,
      verdicts,
      unresolved,
      'code' in threads ? true : threads.truncated,
    )
  }

  /**
   * Find the pull requests that belong to the same delivery as `ref`, which are the ones naming an issue it names.
   *
   * This is a read on demand, for a panel that opens one pull request and wants its siblings beside it: the walk lists
   * the owners' repositories and searches them concurrently, which costs seconds rather than the minutes a
   * pull-request-at-a-time scan costs, and it confirms every candidate by the issues the candidate reports itself.
   * @param ref - the pull request whose family to find.
   * @param signal - cancellation of the walk.
   * @returns the issues it links and its confirmed siblings, or why the walk could not start.
   */
  async familiesFor(ref: ChangeRequestRef, signal: AbortSignal): Promise<SiblingResult | ForgeFailure> {
    const failure = this.hostFailure(ref.repository.host)
    if (failure !== undefined) return failure
    return await findSiblings(this.gc, ref, signal, this.linkedIssuesOf.bind(this))
  }

  /**
   * Read the issues a pull request is linked to, which GitCode reports on its own endpoint and which name the issue's
   * own repository even when it lives elsewhere.
   */
  private async linkedIssues(ref: ChangeRequestRef, signal: AbortSignal): Promise<readonly ChangeRequestIssue[]> {
    const read = await this.linkedIssuesOf(ref, signal)
    return read ?? []
  }

  /**
   * Read the issues a pull request is linked to as forge issues, or undefined when the read failed.
   */
  private async linkedIssuesOf(ref: ChangeRequestRef, signal: AbortSignal): Promise<readonly ChangeRequestIssue[] | undefined> {
    const read = await this.api.restAll(`${pullRequestPath(ref)}/issues`, signal)
    if (!read.ok) return undefined
    const parsed = z.array(linkedIssueSchema).safeParse(read.body)
    if (!parsed.success) return undefined
    const issues: ChangeRequestIssue[] = []
    for (const entry of parsed.data) {
      const number = Number(entry.number)
      if (!Number.isSafeInteger(number) || number <= 0) continue
      issues.push(issueOf(entry, ref, ref.repository.host))
    }
    return issues
  }

  /** The login of the signed-in user, read once and kept. */
  private async viewerOf(signal: AbortSignal): Promise<string | ForgeFailure> {
    if (this.viewerName !== undefined) return this.viewerName
    const named = await readViewerName(this.api, signal)
    if (typeof named !== 'string') return named
    this.viewerName = named
    return named
  }

  /** Refuse an action on a host this provider does not serve. */
  private writable(host: string, headSha: string | null): ForgeActionFailure | undefined {
    const failure = this.hostFailure(host)
    if (failure !== undefined) return { code: 'failed', message: failure.message }
    if (headSha !== null && !isCommit(headSha)) throw new Error(`forge-gitcode: invalid head commit ${JSON.stringify(headSha)}`)
    return undefined
  }

  private hostFailure(host: string): ForgeFailure | undefined {
    return this.served.has(host.toLowerCase()) ? undefined : {
      code: 'unavailable',
      message: `forge-gitcode does not serve ${host}; add it to the provider's hosts setting`,
    }
  }
}
