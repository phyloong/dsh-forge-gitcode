/**
 * Writes to a GitCode pull request: comments, review decisions, thread resolution, and state changes.
 *
 * Routes were verified against the live host: `PUT /pulls/{n}/merge` merges, `POST /pulls/{n}/review` records a review
 * decision, `POST /pulls/{n}/reviewers` requests reviewers, and a comment is `POST /pulls/{n}/comments`, with an inline
 * comment naming `path` and the new-side line as `position`.
 */

import type {
  ChangeRequestRef, ForgeActionFailure, ForgeReviewersRequest, ForgeReviewRequest, ForgeReviewResult, ForgeReviewWrite,
  ForgeReviewWriteResult, MergeRequest, ChangeRequestStateChange,
} from '@deepseek-ai/dsh-experimental-forge'
import type { GitCodeApi } from './api.ts'
import { pullRequestPath, repositoryPrefix } from './urls.ts'

/** What a GitCode review decision is called on the wire. */
const REVIEW_EVENTS: Readonly<Record<string, string>> = {
  approve: 'APPROVE',
  'request-changes': 'REQUEST_CHANGES',
  comment: 'COMMENT',
}

/**
 * Add a comment to a pull request's conversation.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param body - Markdown source of the comment.
 * @param signal - cancellation of the write.
 * @returns undefined once GitCode saved it, else why it did not.
 */
export async function addComment(
  api: GitCodeApi, ref: ChangeRequestRef, body: string, signal: AbortSignal,
): Promise<ForgeActionFailure | undefined> {
  const written = await api.write('POST', `${pullRequestPath(ref)}/comments`, signal, { body })
  if (written.ok) return undefined
  return written.failure
}

/**
 * Publish a comment or a completed review.
 *
 * GitCode has no draft review: a submitted review is one `POST /pulls/{n}/review` carrying the decision and the review
 * body, and each inline comment is a separate `POST /pulls/{n}/comments` that names its file and new-side line. A
 * refused review leaves any comment already written in place, which the caller reports as `unknown`.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param request - the comment or review to publish.
 * @param signal - cancellation of the write.
 * @returns the published review's URL, or why it was not published.
 */
export async function submitReview(
  api: GitCodeApi, ref: ChangeRequestRef, request: ForgeReviewRequest, signal: AbortSignal,
): Promise<ForgeReviewResult> {
  const read = await api.rest(pullRequestPath(ref), signal)
  if (!read.ok) return { ok: false, code: 'failed', message: read.failure.message }
  const current = readHead(read.body)
  if (current !== request.headSha) {
    return { ok: false, code: 'stale', message: `the pull request head is ${String(current)}, not ${request.headSha}` }
  }
  if (request.kind === 'comment') {
    const written = await addComment(api, ref, request.comment.body, signal)
    return written === undefined ? { ok: true, url: urlOfComment(ref) } : { ok: false, code: 'failed', message: written.message }
  }
  let inline = 0
  for (const comment of request.comments) {
    const written = await api.write('POST', `${pullRequestPath(ref)}/comments`, signal, {
      body: comment.body,
      path: comment.path,
      position: comment.endLine,
    })
    if (!written.ok) {
      return { ok: false, code: inline === 0 ? 'failed' : 'unknown', message: written.failure.message }
    }
    inline += 1
  }
  const event = REVIEW_EVENTS[request.event] ?? 'COMMENT'
  const written = await api.write('POST', `${pullRequestPath(ref)}/review`, signal, {
    event,
    body: request.body,
    ...request.event === 'approve' ? { approve: true } : {},
  })
  if (!written.ok) {
    // Comments already written stay, so the outcome is not a clean refusal.
    return { ok: false, code: inline === 0 ? 'failed' : 'unknown', message: written.failure.message }
  }
  return { ok: true, url: urlOfReview(ref) }
}

/**
 * Apply one write to the threads or the pending review.
 *
 * GitCode keeps no draft review, so a pending write is `unsupported`; a reply joins the thread's discussion, and
 * resolving a thread marks its discussion resolved.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param write - the write to apply.
 * @param signal - cancellation of the write.
 * @returns whether the write was applied, or why not.
 */
export async function writeReview(
  api: GitCodeApi, ref: ChangeRequestRef, write: ForgeReviewWrite, signal: AbortSignal,
): Promise<ForgeReviewWriteResult> {
  const read = await api.rest(pullRequestPath(ref), signal)
  if (!read.ok) return { ok: false, code: 'failed', message: read.failure.message }
  const current = readHead(read.body)
  if (current !== write.headSha) {
    return { ok: false, code: 'stale', message: `the pull request head is ${String(current)}, not ${write.headSha}` }
  }
  switch (write.kind) {
    case 'reply': {
      if (write.pending) return { ok: false, code: 'unsupported', message: 'GitCode keeps no draft review to reply into' }
      const written = await api.write('POST', `${pullRequestPath(ref)}/comments`, signal, {
        body: write.body,
        discussion_id: String(write.thread),
      })
      return written.ok ? { ok: true } : { ok: false, code: 'failed', message: written.failure.message }
    }
    case 'resolve': {
      const route = write.resolved ? 'resolve' : 'unresolve'
      const written = await api.write('POST', `${pullRequestPath(ref)}/comments/${String(write.thread)}/${route}`, signal)
      return written.ok ? { ok: true } : { ok: false, code: 'failed', message: written.failure.message }
    }
    case 'edit-comment': {
      const written = await api.write('PATCH', `${repositoryOf(ref)}/pulls/comments/${String(write.comment)}`, signal, {
        body: write.body,
      })
      return written.ok ? { ok: true } : { ok: false, code: 'failed', message: written.failure.message }
    }
    case 'delete-comment': {
      const written = await api.write('DELETE', `${repositoryOf(ref)}/pulls/comments/${String(write.comment)}`, signal)
      return written.ok ? { ok: true } : { ok: false, code: 'failed', message: written.failure.message }
    }
    case 'add-pending':
      return { ok: false, code: 'unsupported', message: 'GitCode keeps no draft review to add a comment to' }
    case 'submit-pending':
    case 'discard-pending':
      return { ok: false, code: 'unsupported', message: 'GitCode keeps no draft review to publish or discard' }
    default:
      return { ok: false, code: 'unsupported', message: 'unsupported review write' }
  }
}

/**
 * Merge a pull request while its head is still the confirmed commit.
 *
 * GitCode's merge takes the method and, when given, the expected head; a head that moved is refused as `stale`.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param request - the confirmed merge.
 * @param signal - cancellation of the write.
 * @returns undefined once merged, else why it was not.
 */
export async function merge(
  api: GitCodeApi, ref: ChangeRequestRef, request: MergeRequest, signal: AbortSignal,
): Promise<ForgeActionFailure | undefined> {
  const written = await api.write('PUT', `${pullRequestPath(ref)}/merge`, signal, {
    merge_method: request.method,
    sha: request.headSha,
  })
  if (written.ok) return undefined
  return written.status === 409 ? { code: 'stale', message: written.failure.message } : written.failure
}

/**
 * Change a pull request's state: its draft flag, or opening and closing it.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param change - the change to make.
 * @param signal - cancellation of the write.
 * @returns undefined once GitCode accepted it, else why it did not.
 */
export async function changeState(
  api: GitCodeApi, ref: ChangeRequestRef, change: ChangeRequestStateChange, signal: AbortSignal,
): Promise<ForgeActionFailure | undefined> {
  if (change === 'ready' || change === 'draft') {
    const written = await api.write('PATCH', pullRequestPath(ref), signal, { draft: change === 'draft' })
    return written.ok ? undefined : written.failure
  }
  const written = await api.write('PATCH', pullRequestPath(ref), signal, { state: change === 'close' ? 'closed' : 'open' })
  return written.ok ? undefined : written.failure
}

/**
 * Request reviews from more accounts.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param request - the reviewers to ask.
 * @param signal - cancellation of the write.
 * @returns undefined once GitCode accepted it, else why it did not.
 */
export async function requestReviews(
  api: GitCodeApi, ref: ChangeRequestRef, request: ForgeReviewersRequest, signal: AbortSignal,
): Promise<ForgeActionFailure | undefined> {
  const logins = request.reviewers.map(reviewer => reviewer.login)
  if (logins.length === 0) return undefined
  const written = await api.write('POST', `${pullRequestPath(ref)}/reviewers`, signal, { reviewers: logins })
  return written.ok ? undefined : written.failure
}

/**
 * Rerun the failed jobs of a run.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param runId - the run whose failed jobs to retry, as a check named it.
 * @param signal - cancellation of the write.
 * @returns undefined once GitCode accepted it, else why it did not.
 */
export async function rerunChecks(
  api: GitCodeApi, ref: ChangeRequestRef, runId: string, signal: AbortSignal,
): Promise<ForgeActionFailure | undefined> {
  const written = await api.write('POST', `/api/v8/${repositoryOf(ref)}/actions/runs/${runId}/retry`, signal)
  return written.ok ? undefined : written.failure
}

/** The head commit a pull request detail names. */
function readHead(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('head' in body)) return undefined
  const head = body.head
  if (typeof head !== 'object' || head === null || !('sha' in head)) return undefined
  return typeof head.sha === 'string' ? head.sha : undefined
}

/** The API path of the repository a pull request lives in. */
function repositoryOf(ref: ChangeRequestRef): string {
  return repositoryPrefix(ref.repository.owner, ref.repository.name)
}

/** The canonical URL of a published review. */
function urlOfReview(ref: ChangeRequestRef): string {
  const { host, owner, name } = ref.repository
  return `https://${host}/${owner}/${name}/merge_requests/${ref.number}`
}

/** The canonical URL of a published comment. */
function urlOfComment(ref: ChangeRequestRef): string {
  return urlOfReview(ref)
}
