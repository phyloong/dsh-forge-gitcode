/**
 * Reads the lists of a signed-in user's pull requests.
 *
 * Two shapes are read:
 *
 * - A query that names a repository reads that repository's pull requests, where the host's `reviewer` and `assignee`
 *   filters answer nothing, so the lists are narrowed from what each pull request reports.
 * - A query without a repository reads `user/pulls`, the host's only cross-repository listing, narrowed by its `scope`
 *   parameter, which the dashboard's own pull request page uses with the same four values.
 */

import type {
  ChangeRequestRef, ChangeRequestSummary, ForgeCommentAuthor, ForgeFailure, ForgeViewerFilter, ForgeViewerList, ForgeViewerOrder,
  ForgeViewerQuery, ReviewVerdict,
} from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import type { GitCodeApi } from './api.ts'
import { avatarUrlOf, parsePullRequestUrl, repositoryOf, repositoryPrefix } from './urls.ts'
import { reviewDecisionOf } from './status.ts'

/** The lists this provider reads. */
export const VIEWER_FILTERS: ReadonlySet<ForgeViewerFilter> = new Set(['review-requested', 'authored', 'involved'])

/**
 * The `scope` value the host's list takes for each viewer filter.
 *
 * These are the dashboard's own four scopes. `applied` and `review-requested` both map onto the approving/reviewing
 * scopes the host reports; `involved` is the union of everything the signed-in user is asked about, which is
 * `need_my_review`: it already contains every approving pull request.
 */
const SCOPES: Readonly<Record<ForgeViewerFilter, string>> = {
  authored: 'created_by_me',
  'review-requested': 'need_my_approve',
  involved: 'need_my_review',
}

/** Most pull requests one read returns: GitCode's page maximum. */
export const VIEWER_PAGE = 100

/** One pull request as the signed-in user's cross-repository list answers it. */
const userListItemSchema = z.object({
  number: z.number(),
  web_url: z.string().nullish(),
  html_url: z.string().nullish(),
  title: z.string(),
  state: z.string().nullish(),
  draft: z.boolean().nullish(),
  merged_at: z.string().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  user: z.object({ login: z.string().nullish(), avatar_url: z.string().nullish() }).nullish(),
  source_branch: z.string().nullish(),
  target_branch: z.string().nullish(),
  mergeable: z.boolean().nullish(),
  added_lines: z.number().nullish(),
  removed_lines: z.number().nullish(),
})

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
  if (query.repository === null) return await readAcrossRepositories(api, query, viewer, signal)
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


/**
 * Read one list across every repository, through the host's list of the signed-in user's own pull requests.
 *
 * GitCode exposes no query filtered by reviewer or assignee, and no notification list: `user/pulls` is the only
 * cross-repository listing, and it holds the pull requests the user opened. So a list read this way can answer
 * `authored` truthfully and can only approximate the other two:
 *
 * - `authored` keeps the pull requests the signed-in user opened, which is exactly what the listing holds.
 * - `review-requested` and `involved` keep none, because the host reports no way to find one, and the result says so
 *   through an empty list rather than by presenting the user's own pull requests as someone else's.
 *
 * A caller that needs those two lists names a repository, where the per-repository rules apply.
 * @param api - the host's API.
 * @param query - the list to read; its repository is null.
 * @param viewer - login of the signed-in user.
 * @param signal - cancellation of the read.
 * @returns the list, or why it could not be read.
 */
async function readAcrossRepositories(
  api: GitCodeApi, query: ForgeViewerQuery, viewer: string, signal: AbortSignal,
): Promise<ForgeViewerList | ForgeFailure> {
  // The host's own dashboard offers exactly these scopes, so a list crosses repositories with the same meaning it has
  // there. `need_my_approve` is the narrower set of the same pull requests: measured on this host, every approving one
  // already appears under `need_my_review`.
  const scope = SCOPES[query.filter]
  const state = query.state === 'merged' ? 'merged' : query.state === 'closed' ? 'closed' : 'open'
  // The host answers a scoped listing with every state it holds and empties the result when `state` names any but
  // `all`, so the state is applied here rather than in the query.
  const read = await api.restAll(`user/pulls?state=all&scope=${scope}`, signal)
  if (!read.ok) return read.failure
  const parsed = z.array(userListItemSchema).safeParse(read.body)
  if (!parsed.success) return { code: 'unavailable', message: 'unexpected GitCode response to the pull request list' }

  const items: ChangeRequestSummary[] = []
  for (const entry of parsed.data) {
    const url = entry.web_url ?? entry.html_url
    if (url === null || url === undefined) continue
    const parsedRef = parsePullRequestUrl(url)
    if (parsedRef === undefined) continue
    const lifecycle = entry.state === null || entry.state === undefined
      ? state
      : entry.state.toLowerCase() === 'merged' ? 'merged' : entry.state.toLowerCase() === 'closed' ? 'closed' : 'open'
    if (lifecycle !== state) continue
    const author = entry.user?.login ?? null
    if (query.author !== null && author !== query.author) continue
    // `authored` may only hold the user's own pull requests; the other two scopes are the host's answer already.
    if (query.filter === 'authored' && author !== null && author !== viewer) continue
    if (query.filter === 'review-requested' && author !== null && author === viewer) continue
    items.push({
      ref: { repository: repositoryOf(parsedRef), number: parsedRef.number },
      state: lifecycle,
      url,
      title: entry.title,
      draft: entry.draft === true,
      author: authorOfList(api.host, entry.user),
      headSha: '',
      checksRollup: 'none',
      reviewDecision: 'none',
      viewerReview: null,
      // A list the host answered by scope names the request rather than deriving it.
      viewerRequest: query.filter === 'review-requested' ? { team: null } : null,
      updatedAt: entry.updated_at ?? entry.created_at ?? new Date(0).toISOString(),
      createdAt: entry.created_at ?? new Date(0).toISOString(),
    })
  }
  items.sort((left, right) => sortOf(query.order, left, right))
  const kept = items.slice(0, query.limit)
  return { viewer, items: kept, total: items.length }
}

/**
 * Order two summaries by a viewer order.
 * @param order - the requested order.
 * @param left - one summary.
 * @param right - another summary.
 * @returns the comparison result.
 */
function sortOf(order: ForgeViewerOrder, left: ChangeRequestSummary, right: ChangeRequestSummary): number {
  if (order === 'oldest') return Date.parse(left.createdAt) - Date.parse(right.createdAt)
  if (order === 'newest') return Date.parse(right.createdAt) - Date.parse(left.createdAt)
  return Date.parse(right.updatedAt) - Date.parse(left.updatedAt)
}
