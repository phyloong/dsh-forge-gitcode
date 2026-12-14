/**
 * Reads the activity of a GitCode pull request: conversation comments, review notes, commits, and state changes.
 *
 * GitCode records a change of state in `operate_logs` rather than as a note, and a diff comment's file is not needed
 * here, so activity reads the comment list and the operation log together and orders them by time.
 */

import type {
  ChangeRequestActivity, ChangeRequestActivityItem, ChangeRequestRef, ForgeCommentAuthor, ForgeFailure,
} from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import type { GitCodeApi } from './api.ts'
import { authorOf, commentSchema, isDiffComment } from './review.ts'
import { repositoryPrefix } from './urls.ts'

/** Most entries one activity read returns, the latest ones when there are more. */
const ACTIVITY_LIMIT = 100

/** One entry of the operation log GitCode keeps for a pull request. */
const operateLogSchema = z.object({
  id: z.number(),
  content: z.string().nullish(),
  action: z.string().nullish(),
  action_type: z.string().nullish(),
  created_at: z.string().nullish(),
  discussion_id: z.string().nullish(),
  user: z.object({ login: z.string().nullish(), avatar_url: z.string().nullish(), name: z.string().nullish() }).nullish(),
})

/**
 * Map an operation log action onto the activity kinds the vocabulary names.
 * @param action - `action` or `action_type` as GitCode spells it.
 * @returns the kind, or undefined for an action with no kind of its own.
 */
function actionKind(action: string): ChangeRequestActivityItem['kind'] | undefined {
  const lower = action.toLowerCase()
  if (lower === 'merge' || lower === 'merged') return 'merged'
  if (lower === 'close' || lower === 'closed') return 'closed'
  if (lower === 'reopen' || lower === 'reopened') return 'reopened'
  if (lower === 'commit') return 'commit'
  if (lower === 'review_requested' || lower === 'reviewer') return 'review-requested'
  return undefined
}

/**
 * Read a pull request's conversation comments and state changes, oldest first.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param signal - cancellation of the read.
 * @returns the activity, or why it could not be read.
 */
export async function readActivity(
  api: GitCodeApi, ref: ChangeRequestRef, signal: AbortSignal,
): Promise<ChangeRequestActivity | ForgeFailure> {
  const repository = repositoryPrefix(ref.repository.owner, ref.repository.name)
  const host = ref.repository.host
  const [comments, logs, detail] = await Promise.all([
    api.restAll(`${repository}/pulls/${ref.number}/comments`, signal),
    api.restAll(`${repository}/pulls/${ref.number}/operate_logs`, signal),
    api.rest(`${repository}/pulls/${ref.number}`, signal),
  ])
  if (!comments.ok) return comments.failure
  if (!detail.ok) return detail.failure
  const listed = z.array(commentSchema).safeParse(comments.body)
  if (!listed.success) return { code: 'unavailable', message: 'unexpected GitCode response to the comment listing' }
  const operations = logs.ok ? z.array(operateLogSchema).safeParse(logs.body) : undefined
  const viewer = z.object({ user: z.object({ login: z.string().nullish() }).nullish() }).safeParse(detail.body)

  type Timed = ChangeRequestActivityItem & { readonly at: string }
  const items: Timed[] = []
  // One diff thread is one review, so its comments are counted into a single entry keyed by its discussion.
  const reviewByDiscussion = new Map<string, number>()
  for (const entry of listed.data) {
    const actor = authorOf(host, entry.user)
    const at = entry.created_at
    if (isDiffComment(entry.comment_type)) {
      const discussion = entry.discussion_id ?? `comment-${entry.id}`
      const index = reviewByDiscussion.get(discussion)
      if (index !== undefined) {
        const existing = items[index]
        if (existing !== undefined && existing.kind === 'review') {
          items[index] = { ...existing, comments: existing.comments + (entry.reply?.length ?? 0) + 1 }
        }
        continue
      }
      reviewByDiscussion.set(discussion, items.length)
      items.push({
        kind: 'review', verdict: 'commented', body: '', comments: (entry.reply?.length ?? 0) + 1,
        url: `https://${host}/${ref.repository.owner}/${ref.repository.name}/merge_requests/${ref.number}`, at, actor,
      })
      continue
    }
    items.push({
      kind: 'comment',
      body: entry.body,
      url: `https://${host}/${ref.repository.owner}/${ref.repository.name}/merge_requests/${ref.number}#note_${entry.id}`,
      at,
      actor,
    })
  }
  for (const log of operations?.success === true ? operations.data : []) {
    const at = log.created_at ?? new Date(0).toISOString()
    const actor: ForgeCommentAuthor | null = log.user?.login == null
      ? null
      : { login: log.user.login, avatarUrl: log.user.avatar_url ?? null, bot: /\[bot\]$/i.test(log.user.login) }
    const kind = actionKind(log.action ?? log.action_type ?? '')
    if (kind === 'commit') continue
    if (kind === 'merged' || kind === 'closed' || kind === 'reopened') {
      items.push({ kind, at, actor })
      continue
    }
    if (kind === 'review-requested') {
      items.push({ kind, reviewer: null, at, actor })
      continue
    }
    const text = (log.content ?? '').trim()
    if (text !== '') items.push({ kind: 'other', text, at, actor })
  }

  items.sort((left, right) => Date.parse(left.at) - Date.parse(right.at))
  const kept = items.length > ACTIVITY_LIMIT ? items.slice(-ACTIVITY_LIMIT) : items
  return {
    items: kept,
    truncated: items.length > ACTIVITY_LIMIT,
    viewerCanComment: viewer.success && viewer.data.user?.login != null,
  }
}
