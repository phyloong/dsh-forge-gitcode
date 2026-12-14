/**
 * Review threads of a GitCode pull request.
 *
 * GitCode keeps one comment list per pull request. A list entry says whether the comment is on the conversation or on
 * the diff, and carries only `diff_position.start_new_line` for a diff comment; the file path, the old side, the line
 * range, and whether the thread is outdated come only from
 * `GET /repos/{owner}/{repo}/pulls/comments/{id}`. So a diff comment is completed with one read of its own, while a
 * conversation comment needs none. Replies nest inside their parent comment's `reply` array and share the parent's
 * discussion.
 */

import type {
  ChangeRequestRef, ForgeCommentAuthor, ForgeCommentId, ForgeFailure, ForgeReviewComment, ForgeReviewData, ForgeReviewThread,
  ForgeReviewEvent, ForgeThreadId, ForgePendingReview, ForgeReviewId,
} from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import type { GitCodeApi } from './api.ts'
import { fileTextOf } from './diff.ts'
import { avatarUrlOf, repositoryPrefix } from './urls.ts'

/** Most comments one list read keeps. */
const COMMENT_PAGE = 100

/** A user as a comment reports it. */
const commentUserSchema = z.object({
  login: z.string().nullish(),
  name: z.string().nullish(),
  avatar_url: z.string().nullish(),
  type: z.string().nullish(),
})

/** One reply to a comment, which GitCode nests in the parent. */
const replySchema = z.object({
  id: z.number(),
  body: z.string(),
  created_at: z.string(),
  user: commentUserSchema.nullish(),
})

/** One entry of a pull request's comment list. */
export const commentSchema = z.object({
  id: z.number(),
  discussion_id: z.string().nullish(),
  body: z.string(),
  comment_type: z.string().nullish(),
  created_at: z.string(),
  updated_at: z.string().nullish(),
  resolved: z.boolean().nullish(),
  user: commentUserSchema.nullish(),
  diff_position: z.object({
    start_new_line: z.number().nullish(),
    end_new_line: z.number().nullish(),
    start_old_line: z.number().nullish(),
    end_old_line: z.number().nullish(),
    position_type: z.string().nullish(),
  }).nullish(),
  reply: z.array(replySchema).nullish(),
})

/**
 * A diff comment read on its own, which alone carries the file path, the old side, and whether it is outdated.
 */
export const diffCommentSchema = z.object({
  id: z.number(),
  discussion_id: z.string().nullish(),
  body: z.string(),
  comment_type: z.string().nullish(),
  created_at: z.string(),
  is_outdated: z.boolean().nullish(),
  resolved: z.boolean().nullish(),
  user: commentUserSchema.nullish(),
  position: z.object({
    base_sha: z.string().nullish(),
    start_sha: z.string().nullish(),
    head_sha: z.string().nullish(),
    old_path: z.string().nullish(),
    new_path: z.string().nullish(),
    position_type: z.string().nullish(),
    new_line: z.number().nullish(),
    old_line: z.number().nullish(),
  }).nullish(),
})

/** Fields of a comment's type that mark it as being on the diff rather than on the conversation. */
const DIFF_TYPES = new Set(['diff_comment', 'diffnote', 'diff_note'])

/**
 * Whether a comment type names a diff comment.
 * @param type - `comment_type` as GitCode spells it, in either the list's or the detail's spelling.
 * @returns whether the comment is on a line of the diff.
 */
export function isDiffComment(type: string | null | undefined): boolean {
  return type !== null && type !== undefined && DIFF_TYPES.has(type.toLowerCase())
}

/**
 * Build an author from a comment user.
 * @param host - host the avatar loads from.
 * @param user - the user, or null when the account no longer exists.
 * @returns the author, or null.
 */
export function authorOf(host: string, user: z.infer<typeof commentUserSchema> | null | undefined): ForgeCommentAuthor | null {
  const login = user?.login
  if (login === null || login === undefined || login === '') return null
  const type = (user?.type ?? '').toLowerCase()
  return { login, avatarUrl: avatarUrlOf(host, user?.avatar_url), bot: type === 'bot' || /\[bot\]$/i.test(login) }
}

/**
 * Read the review threads of a pull request at one head commit.
 *
 * A thread is one discussion: its first diff comment, with the replies GitCode nests in it. Semi-linear conversation
 * comments are not threads and are left to the activity read. A diff comment's file and old side come from its own
 * read; a comment the list marked `resolved` is resolved.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param headSha - head commit the read is at; the threads are returned only while it is still the head.
 * @param maxThreads - most threads to return.
 * @param maxBytes - most bytes of comment bodies to keep.
 * @param signal - cancellation of the read.
 * @returns the review data, or why it could not be read.
 */
export async function readReviewThreads(
  api: GitCodeApi, ref: ChangeRequestRef, headSha: string, maxThreads: number, maxBytes: number, signal: AbortSignal,
): Promise<ForgeReviewData | ForgeFailure> {
  const repository = repositoryPrefix(ref.repository.owner, ref.repository.name)
  const host = ref.repository.host
  const [detail, listed] = await Promise.all([
    api.rest(`${repository}/pulls/${ref.number}`, signal),
    api.restAll(`${repository}/pulls/${ref.number}/comments`, signal),
  ])
  if (!detail.ok) return detail.failure
  if (!listed.ok) return listed.failure
  const head = z.object({ head: z.object({ sha: z.string().nullish() }) }).safeParse(detail.body)
  if (!head.success) return { code: 'unavailable', message: 'unexpected GitCode response to the pull request read' }
  if (head.data.head.sha !== headSha) {
    return { code: 'stale', message: `the pull request head is ${String(head.data.head.sha)}, not ${headSha}` }
  }
  const entries = z.array(commentSchema).safeParse(listed.body)
  if (!entries.success) return { code: 'unavailable', message: 'unexpected GitCode response to the comment listing' }

  const threads: ForgeReviewThread[] = []
  let truncated = false
  let bytes = 0
  const seen = new Set<string>()
  for (const entry of entries.data) {
    if (!isDiffComment(entry.comment_type)) continue
    const discussion = entry.discussion_id ?? `comment-${entry.id}`
    if (seen.has(discussion)) continue
    seen.add(discussion)
    if (threads.length >= maxThreads) {
      truncated = true
      break
    }
    const complete = await readDiffComment(api, repository, entry, signal)
    if (complete === undefined) return { code: 'unavailable', message: `the position of comment ${entry.id} could not be read` }
    const position = complete.position
    const path = position?.new_path ?? position?.old_path ?? ''
    if (path === '') continue
    const side: 'L' | 'R' = position?.new_line != null ? 'R' : 'L'
    const line = position?.new_line ?? position?.old_line ?? 0
    const outdated = complete.is_outdated === true
    const comments: ForgeReviewComment[] = []
    for (const comment of [entry, ...(entry.reply ?? []).map(reply => ({ ...reply, comment_type: entry.comment_type, resolved: entry.resolved, diff_position: entry.diff_position, reply: null }))]) {
      bytes += Buffer.byteLength(comment.body)
      if (bytes > maxBytes) {
        truncated = true
        break
      }
      const author = authorOf(host, comment.user)
      comments.push({
        id: String(comment.id) as ForgeCommentId,
        author,
        body: comment.body,
        createdAt: comment.created_at,
        pending: false,
        url: `https://${host}/${ref.repository.owner}/${ref.repository.name}/merge_requests/${ref.number}#note_${comment.id}`,
        viewerCanEdit: false,
        viewerCanDelete: false,
      })
    }
    if (comments.length === 0) continue
    threads.push({
      id: discussion as ForgeThreadId,
      path,
      side,
      subject: 'line',
      // GitCode reports a comment against the commit it was written on and moves no line numbers afterwards, so a
      // thread that is not outdated is on the head, and an outdated one keeps only its written position.
      current: outdated ? null : { commit: headSha, startLine: line, endLine: line },
      original: position?.head_sha == null || position.head_sha === '' ? null : {
        commit: position.head_sha,
        startLine: line,
        endLine: line,
      },
      // The hunk the comment was written on, which the card shows when the thread no longer sits on the head; the host
      // keeps no hunk with the comment, so it is cut from the file's text at the commit the comment names.
      diffHunk: await hunkAt(api, ref, position, signal),
      resolved: complete.resolved === true || entry.resolved === true,
      viewerCanReply: false,
      viewerCanResolve: false,
      comments,
    })
  }

  const viewer = z.object({ user: z.object({ login: z.string().nullish() }).nullish() }).safeParse(detail.body)
  return {
    headSha,
    viewer: viewer.success ? viewer.data.user?.login ?? null : null,
    threads,
    truncated,
    // GitCode has no draft review: a comment is published when it is written.
    pendingReview: null as ForgePendingReview | null,
    viewerCanReview: false,
    reviewEvents: [] as readonly ForgeReviewEvent[],
  }
}

/**
 * Read one diff comment's full record, which carries its file and old side.
 * @param api - the host's API.
 * @param repository - encoded repository path within `repos/`.
 * @param entry - the comment as the listing reported it.
 * @param signal - cancellation of the read.
 * @returns the parsed detail, or undefined when it cannot be read.
 */
async function readDiffComment(
  api: GitCodeApi, repository: string, entry: z.infer<typeof commentSchema>, signal: AbortSignal,
): Promise<z.infer<typeof diffCommentSchema> | undefined> {
  const read = await api.rest(`${repository}/pulls/comments/${entry.id}`, signal)
  if (!read.ok) return undefined
  const parsed = diffCommentSchema.safeParse(read.body)
  if (!parsed.success) {
    // A comment whose detail lacks a position is served from the listing alone, without a file to place it on.
    const fallback = diffCommentSchema.safeParse({ ...entry, position: null })
    return fallback.success ? fallback.data : undefined
  }
  return parsed.data
}

/**
 * Cut the hunk around a thread's lines from the file's text at the commit the thread names.
 *
 * A comment records the lines and the commit but not the surrounding code, so a few lines either side are read from
 * that commit's file. A read that fails yields no hunk, which the card simply omits.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param position - the position the comment recorded, or null.
 * @param signal - cancellation of the read.
 * @returns the hunk text, or null when the file cannot be read.
 */
async function hunkAt(
  api: GitCodeApi,
  ref: ChangeRequestRef,
  position: { readonly new_path?: string | null; readonly old_path?: string | null; readonly new_line?: number | null; readonly old_line?: number | null; readonly head_sha?: string | null } | null | undefined,
  signal: AbortSignal,
): Promise<string | null> {
  const path = position?.new_path ?? position?.old_path
  const commit = position?.head_sha
  const line = position?.new_line ?? position?.old_line
  if (path === null || path === undefined || commit === null || commit === undefined) return null
  if (line === null || line === undefined || line <= 0) return null
  const text = await fileTextOf(api, ref, commit, path, signal)
  if (typeof text !== 'string') return null
  const lines = text.split('\n')
  const from = Math.max(1, line - HUNK_CONTEXT)
  const to = Math.min(lines.length, line + HUNK_CONTEXT)
  if (to < from) return null
  const body = lines.slice(from - 1, to).map(entry => (entry.startsWith('+') || entry.startsWith('-') ? entry : ` ${entry}`))
  return [`@@ -${from},${to - from + 1} +${from},${to - from + 1} @@`, ...body].join('\n')
}

/** Lines of context a hunk keeps on each side of the commented lines. */
const HUNK_CONTEXT = 3

/**
 * Count the unresolved diff threads of a pull request, for a status read.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param signal - cancellation of the count.
 * @returns the number of unresolved threads and whether the listing was cut short, or why it could not be read.
 */
export async function countUnresolved(
  api: GitCodeApi, ref: ChangeRequestRef, signal: AbortSignal,
): Promise<{ readonly unresolved: number; readonly truncated: boolean } | ForgeFailure> {
  const repository = repositoryPrefix(ref.repository.owner, ref.repository.name)
  const listed = await api.restAll(`${repository}/pulls/${ref.number}/comments`, signal)
  if (!listed.ok) return listed.failure
  const entries = z.array(commentSchema).safeParse(listed.body)
  if (!entries.success) return { code: 'unavailable', message: 'unexpected GitCode response to the comment listing' }
  const seen = new Set<string>()
  let unresolved = 0
  for (const entry of entries.data) {
    if (!isDiffComment(entry.comment_type) || entry.resolved === true) continue
    const discussion = entry.discussion_id ?? `comment-${entry.id}`
    if (seen.has(discussion)) continue
    seen.add(discussion)
    unresolved += 1
  }
  return { unresolved, truncated: entries.data.length > COMMENT_PAGE }
}

/** Re-export of the pending review id type for callers that only read it. */
export type { ForgePendingReview, ForgeReviewId }
