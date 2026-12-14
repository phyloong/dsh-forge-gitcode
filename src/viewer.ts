/**
 * Reads the lists of a signed-in user's pull requests.
 *
 * GitCode has no cross-repository pull request query: its list endpoint is per repository, and `reviewer` and
 * `assignee` filters answer nothing. The provider therefore offers viewer lists for one repository at a time and reads
 * them per repository, which is what `ForgeViewerCapability.maxItems` bounds and what a query's `repository` names.
 */

import type {
  ChangeRequestRef, ChangeRequestSummary, ForgeCommentAuthor, ForgeFailure, ForgeViewerFilter, ForgeViewerList, ForgeViewerOrder,
  ForgeViewerQuery, ReviewVerdict,
} from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import type { GitCodeApi } from './api.ts'
import { avatarUrlOf, repositoryPrefix } from './urls.ts'
import { reviewDecisionOf } from './status.ts'

/** The lists this provider reads. */
export const VIEWER_FILTERS: ReadonlySet<ForgeViewerFilter> = new Set(['review-requested', 'authored', 'involved'])

/** Most pull requests one read returns: GitCode's page maximum. */
export const VIEWER_PAGE = 100

/** One pull request as a list answers it. */
const listItemSchema = z.object({
  number: z.number(),
  state: z.string(),
  title: z.string(),
  html_url: z.string(),
  draft: z.boolean().nullish(),
  merged: z.boolean().nullish(),
  merged_at: z.string().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  user: z.object({ login: z.string().nullish(), name: z.string().nullish(), avatar_url: z.string().nullish() }).nullish(),
  head: z.object({ ref: z.string(), sha: z.string().nullish() }).nullish(),
  base: z.object({ ref: z.string(), sha: z.string().nullish() }).nullish(),
  mergeable: z.boolean().nullish(),
  mergeable_state: z.object({
    ci_state_passed: z.boolean().nullish(),
    conflict_passed: z.boolean().nullish(),
    approval_approvers_result: z.number().nullish(),
    merge_request_switch: z.object({ approval_required_reviewers_count: z.number().nullish() }).nullish(),
  }).nullish(),
})

/** The GitHub-style `state` value GitCode's list endpoint accepts for each state. */
function listStateOf(state: 'open' | 'closed' | 'merged'): string {
  return state === 'open' ? 'open' : state === 'merged' ? 'merged' : 'closed'
}

/** The `sort` and `direction` GitCode's list endpoint takes for one order. */
function orderOf(order: ForgeViewerOrder): { readonly sort: string; readonly direction: string } {
  if (order === 'updated') return { sort: 'updated', direction: 'desc' }
  if (order === 'newest') return { sort: 'created', direction: 'desc' }
  return { sort: 'created', direction: 'asc' }
}

/**
 * Read one list of a signed-in user's pull requests in one repository.
 *
 * GitCode reports no per-user review list, so `review-requested`, `authored`, and `involved` all read the repository's
 * pull requests and narrow them to the ones the signed-in user authored or is named in; a pull request naming the user
 * among its approval results counts as involved, and one that is open and not authored or approved by the user counts
 * as a review request when the repository requires approvals.
 * @param api - the host's API.
 * @param query - the list to read.
 * @param viewer - login of the signed-in user.
 * @param signal - cancellation of the read.
 * @returns the list, or why it could not be read.
 */
export async function readViewerList(
  api: GitCodeApi, query: ForgeViewerQuery, viewer: string, signal: AbortSignal,
): Promise<ForgeViewerList | ForgeFailure> {
  if (query.repository === null) {
    return {
      code: 'unsupported',
      message: 'GitCode has no cross-repository pull request query; name one repository to read a list',
    }
  }
  const repository = repositoryPrefix(query.repository.owner, query.repository.name)
  const order = orderOf(query.order)
  const read = await api.restAll(
    `${repository}/pulls?state=${listStateOf(query.state)}&sort=${order.sort}&direction=${order.direction}`,
    signal,
  )
  if (!read.ok) return read.failure
  const parsed = z.array(listItemSchema).safeParse(read.body)
  if (!parsed.success) return { code: 'unavailable', message: 'unexpected GitCode response to the pull request list' }

  const repositoryRef = { ...query.repository, forge: 'gitcode', host: api.host }
  const summaries: ChangeRequestSummary[] = []
  for (const item of parsed.data) {
    const author = item.user?.login ?? null
    if (query.author !== null && author !== query.author) continue
    const isAuthor = author === viewer
    const approved = (item.mergeable_state?.approval_approvers_result ?? 0) > 0
    const required = (item.mergeable_state?.merge_request_switch?.approval_required_reviewers_count ?? 0) > 0
    if (query.filter === 'authored' && !isAuthor) continue
    if (query.filter === 'review-requested' && (isAuthor || !required || approved)) continue
    if (query.filter === 'involved' && (isAuthor || (!required && !approved))) continue
    if (summaries.length >= query.limit) break
    const ref: ChangeRequestRef = { repository: repositoryRef, number: item.number }
    // GitCode lists the pull request without its review threads, so a list item carries no per-reviewer verdicts.
    const verdicts = new Map<string, ReviewVerdict>()
    summaries.push({
      ref,
      state: listStateOfItem(item),
      url: item.html_url,
      title: item.title,
      draft: item.draft === true,
      author: authorOfList(api.host, item.user),
      headSha: item.head?.sha ?? '',
      checksRollup: item.mergeable_state?.ci_state_passed === false ? 'failure'
        : item.mergeable_state?.ci_state_passed === true ? 'success' : 'none',
      reviewDecision: reviewDecisionOf(item, verdicts),
      viewerReview: null,
      viewerRequest: query.filter === 'review-requested' ? { team: null } : null,
      updatedAt: item.updated_at ?? item.created_at ?? new Date(0).toISOString(),
      createdAt: item.created_at ?? new Date(0).toISOString(),
    })
  }
  return { viewer, items: summaries, total: summaries.length }
}

/**
 * Read the lifecycle state of a listed pull request.
 * @param item - parsed list item.
 * @returns `merged` when GitCode reports a merge, else open or closed as it spells the state.
 */
function listStateOfItem(item: z.infer<typeof listItemSchema>): 'open' | 'closed' | 'merged' {
  if (item.merged === true || (item.merged_at != null && item.merged_at !== '')) return 'merged'
  return item.state.toLowerCase() === 'open' ? 'open' : 'closed'
}

/**
 * Build a list author from a user.
 * @param host - host the avatar loads from.
 * @param user - the user, or null.
 * @returns the author, or null when GitCode names none.
 */
function authorOfList(
  host: string, user: { readonly login?: string | null; readonly avatar_url?: string | null } | null | undefined,
): ForgeCommentAuthor | null {
  const login = user?.login
  if (login === null || login === undefined || login === '') return null
  return { login, avatarUrl: avatarUrlOf(host, user?.avatar_url), bot: /\[bot\]$/i.test(login) }
}

/**
 * Read the login of the signed-in user.
 * @param api - the host's API.
 * @param signal - cancellation of the read.
 * @returns the login, or why it could not be read.
 */
export async function readViewerName(api: GitCodeApi, signal: AbortSignal): Promise<string | ForgeFailure> {
  const read = await api.rest('user', signal)
  if (!read.ok) return read.failure
  const parsed = z.object({ login: z.string().nullish() }).safeParse(read.body)
  const login = parsed.success ? parsed.data.login : null
  return login === null || login === undefined || login === ''
    ? { code: 'unavailable', message: 'GitCode named no signed-in user' }
    : login
}

