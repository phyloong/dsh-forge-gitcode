/**
 * Mapping of GitCode pull request, Actions, and approval reads onto the forge status vocabulary.
 *
 * GitCode's REST v5 answers in GitHub's shape: a pull request carries `mergeable`, `mergeable_state` with one boolean
 * per merge rule, `draft`, and `head`/`base` refs with commits, while checks come from the Actions v8 API filtered by
 * head commit. Nothing here is graded from GitLab's GraphQL vocabulary, which GitCode does not serve.
 */

import type {
  ChangeRequestCheck, ChangeRequestIssue, ChangeRequestReviewer, ChangeRequestSnapshot, ChangeRequestRef, CheckState, ChecksRollup,
  ForgeCheckId, ForgeRepository, Mergeability, MergeMethod, ReviewDecision, ReviewVerdict,
} from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import { avatarUrlOf, parseIssueUrl, repositoryOf } from './urls.ts'

/** A repository user as GitCode reports it on a pull request. */
const userSchema = z.object({
  login: z.string().nullish(),
  name: z.string().nullish(),
  avatar_url: z.string().nullish(),
})

/** The `head` or `base` side of a pull request. */
const sideSchema = z.object({
  ref: z.string(),
  sha: z.string().nullish(),
  label: z.string().nullish(),
  repo: z.object({ full_name: z.string().nullish() }).nullish(),
  user: userSchema.nullish(),
})

/** One merge rule GitCode reports in `mergeable_state`. */
export const mergeableStateSchema = z.object({
  merge_request_id: z.number().nullish(),
  conflict_passed: z.boolean().nullish(),
  ci_state_passed: z.boolean().nullish(),
  branch_missing_passed: z.boolean().nullish(),
  work_in_progress_passed: z.boolean().nullish(),
  merge_by_self_passed: z.boolean().nullish(),
  merged_by_user_passed: z.boolean().nullish(),
  non_ff_passed: z.boolean().nullish(),
  resolve_discussion_passed: z.boolean().nullish(),
  approval_reviewers_required_passed: z.boolean().nullish(),
  approval_reviewers_result: z.number().nullish(),
  approval_approvers_required_passed: z.boolean().nullish(),
  approval_approvers_result: z.number().nullish(),
  approval_testers_required_passed: z.boolean().nullish(),
  approval_testers_result: z.number().nullish(),
  all_depend_merge_request_merged_passed: z.boolean().nullish(),
  mr_state_passed: z.boolean().nullish(),
  check_tasks_num: z.number().nullish(),
  can_force_merge: z.boolean().nullish(),
  state: z.boolean().nullish(),
  reason: z.record(z.string(), z.string()).nullish(),
  merge_request_switch: z.object({
    merge_method: z.string().nullish(),
    disable_squash_merge: z.boolean().nullish(),
    can_force_merge: z.boolean().nullish(),
    can_reopen: z.boolean().nullish(),
    only_allow_merge_if_pipeline_succeeds: z.boolean().nullish(),
    only_allow_merge_if_all_discussions_are_resolved: z.boolean().nullish(),
    approval_required_reviewers_count: z.number().nullish(),
    review_mode: z.string().nullish(),
    disable_merge_by_self: z.boolean().nullish(),
  }).nullish(),
})

/** A pull request as `GET /repos/{owner}/{repo}/pulls/{number}` answers it. */
export const pullRequestSchema = z.object({
  id: z.number(),
  number: z.number(),
  state: z.string(),
  title: z.string(),
  body: z.string().nullish(),
  html_url: z.string(),
  draft: z.boolean().nullish(),
  merged: z.boolean().nullish(),
  merged_at: z.string().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  closed_at: z.string().nullish(),
  additions: z.number().nullish(),
  deletions: z.number().nullish(),
  changed_files: z.number().nullish(),
  comments: z.number().nullish(),
  commits: z.number().nullish(),
  mergeable: z.boolean().nullish(),
  mergeable_state: mergeableStateSchema.nullish(),
  user: userSchema.nullish(),
  head: sideSchema,
  base: sideSchema,
  labels: z.array(z.object({ name: z.string(), color: z.string().nullish() })).nullish(),
  requested_reviewers: z.array(userSchema).nullish(),
})

/** One pull request as a list answers it, which omits the merge rules. */
export const pullRequestListItemSchema = pullRequestSchema.partial({
  mergeable_state: true, additions: true, deletions: true, changed_files: true,
}).extend({ number: z.number(), state: z.string(), title: z.string(), html_url: z.string() })

/** One job of an Actions pipeline run. */
export const jobSchema = z.object({
  id: z.string(),
  name: z.string(),
  identifier: z.string().nullish(),
  status: z.string(),
  job_type: z.string().nullish(),
  start_time: z.number().nullish(),
  end_time: z.number().nullish(),
  exec_id: z.string().nullish(),
  steps: z.array(z.object({
    id: z.string(), name: z.string(), status: z.string(), sequence: z.number().nullish(),
    start_time: z.number().nullish(), end_time: z.number().nullish(),
  })).nullish(),
})

/** One Actions pipeline run. */
export const runSchema = z.object({
  workflow_run_id: z.string(),
  workflow_id: z.string().nullish(),
  workflow_name: z.string().nullish(),
  title: z.string().nullish(),
  status: z.string(),
  event: z.string().nullish(),
  run_number: z.number().nullish(),
  head_branch: z.string().nullish(),
  head_sha: z.string().nullish(),
  actor: userSchema.nullish(),
  start_time: z.number().nullish(),
  end_time: z.number().nullish(),
  pause_time: z.number().nullish(),
})

/** Statuses GitCode reports for a run, a job, or a step. */
const CHECK_STATES: Readonly<Record<string, CheckState>> = {
  COMPLETED: 'success',
  FAILED: 'failure',
  ERROR: 'failure',
  CANCELLED: 'cancelled',
  CANCELED: 'cancelled',
  CREATED: 'pending',
  PENDING: 'pending',
  RUNNING: 'pending',
  QUEUE: 'pending',
  QUEUED: 'pending',
  IGNORED: 'skipped',
  SKIPPED: 'skipped',
}

/**
 * Normalize a GitCode run, job, or step status.
 * @param status - status as GitCode spells it.
 * @param conclusion - optional finer outcome, as a completed job reports.
 * @returns the normalized check state; an unknown status reads as pending, since it has not settled.
 */
export function checkStateOf(status: string, conclusion?: string | null): CheckState {
  const upper = status.toUpperCase()
  if (upper === 'COMPLETED') {
    const settled = conclusion?.toUpperCase()
    if (settled === 'FAILURE' || settled === 'FAILED' || settled === 'ERROR') return 'failure'
    if (settled === 'CANCELLED' || settled === 'CANCELED') return 'cancelled'
    if (settled === 'SKIPPED' || settled === 'IGNORED') return 'skipped'
    if (settled === 'NEUTRAL') return 'neutral'
    return 'success'
  }
  return CHECK_STATES[upper] ?? 'pending'
}

/**
 * Roll the checks of one head commit up into their combined outcome.
 * @param checks - checks on the head commit.
 * @returns `none` without checks, `failure` when any failed, `pending` while any has not settled, else `success`.
 */
export function rollupOf(checks: readonly ChangeRequestCheck[]): ChecksRollup {
  if (checks.length === 0) return 'none'
  if (checks.some(check => check.state === 'failure')) return 'failure'
  if (checks.some(check => check.state === 'pending')) return 'pending'
  return 'success'
}

/**
 * Read whether a pull request can merge into its base without conflicts.
 *
 * GitCode reports `mergeable` as a boolean and `mergeable_state.conflict_passed` as the same fact from the merge
 * rules; either one naming a conflict is authoritative, and a null `mergeable` means GitCode has not computed it.
 * @param pull - parsed pull request.
 * @returns the mergeability.
 */
export function mergeabilityOf(pull: z.infer<typeof pullRequestSchema>): Mergeability {
  const rules = pull.mergeable_state
  if (rules?.conflict_passed === false) return 'conflicting'
  if (pull.mergeable === false) return 'conflicting'
  if (pull.mergeable === true) return 'mergeable'
  // A pull request GitCode has not finished checking reports null, which is unknown rather than conflicting.
  if (rules === null || rules === undefined) return 'unknown'
  if (rules.branch_missing_passed === false) return 'conflicting'
  return 'unknown'
}

/**
 * Read the lifecycle state of a pull request.
 * @param pull - parsed pull request.
 * @returns `merged` when GitCode reports a merge, else the open or closed state it spells.
 */
export function stateOf(pull: z.infer<typeof pullRequestSchema>): 'open' | 'closed' | 'merged' {
  if (pull.merged === true || (pull.merged_at !== null && pull.merged_at !== undefined && pull.merged_at !== '')) return 'merged'
  return pull.state.toLowerCase() === 'open' ? 'open' : 'closed'
}

/** Merge methods a GitCode repository accepts, in the order the provider offers them. */
const MERGE_METHODS: readonly MergeMethod[] = ['merge', 'squash', 'rebase']

/**
 * Read the merge methods the repository accepts.
 * @param pull - parsed pull request.
 * @returns the accepted methods; a repository that disables squashing omits `squash`.
 */
export function mergeMethodsOf(pull: z.infer<typeof pullRequestSchema>): readonly MergeMethod[] {
  return pull.mergeable_state?.merge_request_switch?.disable_squash_merge === true
    ? MERGE_METHODS.filter(method => method !== 'squash')
    : MERGE_METHODS
}

/**
 * Read the aggregate review decision from GitCode's approval rules and reviewer verdicts.
 *
 * GitCode records approvals as `approval_reviewers` results rather than as submitted reviews with verdicts, so the
 * decision is built from the reviewer verdicts this provider could read plus the approval rule's outcome.
 * @param pull - parsed pull request.
 * @param verdicts - verdicts of the reviewers that recorded one, by login.
 * @returns the aggregate decision.
 */
export function reviewDecisionOf(
  pull: ApprovalFacts, verdicts: ReadonlyMap<string, ReviewVerdict>,
): ReviewDecision {
  if ([...verdicts.values()].includes('changes-requested')) return 'changes-requested'
  const rules = pull.mergeable_state
  if (rules === null || rules === undefined) return 'none'
  // GitCode reports an approval count only when the repository requires approvals.
  const required = rules.merge_request_switch?.approval_required_reviewers_count ?? 0
  const approved = rules.approval_approvers_result ?? 0
  if (required > 0 && approved >= required) return 'approved'
  if (required > 0) return 'review-required'
  return 'none'
}

/**
 * The facts an aggregate review decision needs, which a full pull request and a list item both carry.
 */
export interface ApprovalFacts {
  readonly mergeable_state?: {
    readonly approval_approvers_result?: number | null
    readonly merge_request_switch?: { readonly approval_required_reviewers_count?: number | null } | null
  } | null
}

/**
 * Whether the host would merge the pull request now for the signed-in user.
 * @param pull - parsed pull request.
 * @param state - the pull request's lifecycle state.
 * @returns whether it is open, not a draft, and every blocking merge rule passed.
 */
export function mergeReadyOf(pull: z.infer<typeof pullRequestSchema>, state: ReturnType<typeof stateOf>): boolean {
  if (state !== 'open' || pull.draft === true) return false
  const rules = pull.mergeable_state
  if (rules === null || rules === undefined) return false
  // A rule GitCode reports as false blocks the merge; a rule it omits does not apply to this repository.
  const blocking = [
    rules.conflict_passed, rules.branch_missing_passed, rules.work_in_progress_passed, rules.mr_state_passed,
    rules.merged_by_user_passed, rules.resolve_discussion_passed,
  ]
  if (blocking.some(passed => passed === false)) return false
  if (rules.ci_state_passed === false && rules.merge_request_switch?.only_allow_merge_if_pipeline_succeeds === true) return false
  return pull.mergeable === true
}

/**
 * Read the reviewers of a pull request: those whose review is requested, then the approvers GitCode reports.
 * @param pull - parsed pull request.
 * @param host - host the avatars load from.
 * @param verdicts - verdicts of the reviewers that recorded one, by login.
 * @returns the reviewers, the author excluded.
 */
export function reviewersOf(
  pull: z.infer<typeof pullRequestSchema>, host: string, verdicts: ReadonlyMap<string, ReviewVerdict>,
): readonly ChangeRequestReviewer[] {
  const author = pull.user?.login ?? null
  const seen = new Set<string>([author ?? ''])
  const reviewers: ChangeRequestReviewer[] = []
  const push = (login: string | null | undefined, avatar: string | null | undefined, requested: boolean): void => {
    if (login === null || login === undefined || login === '' || seen.has(login)) return
    seen.add(login)
    reviewers.push({
      kind: 'user',
      login,
      avatarUrl: avatarUrlOf(host, avatar),
      requested,
      codeOwner: false,
      verdict: verdicts.get(login) ?? null,
      reviewedSha: null,
    })
  }
  for (const reviewer of pull.requested_reviewers ?? []) push(reviewer.login, reviewer.avatar_url, true)
  // GitCode's approval list carries who approved, which the merge rules only count.
  for (const login of verdicts.keys()) push(login, null, false)
  return reviewers
}


/**
 * Build the canonical web URL of a pull request from its host and repository.
 * @param ref - the pull request.
 * @returns the URL GitCode serves the pull request at.
 */
export function webUrlOf(ref: ChangeRequestRef): string {
  const { host, owner, name } = ref.repository
  return `https://${host}/${owner}/${name}/merge_requests/${ref.number}`
}

/**
 * Changed line counts of a pull request, which its detail does not carry.
 */
export interface LineCounts {
  /** Lines the pull request adds. */
  readonly additions: number
  /** Lines it deletes. */
  readonly deletions: number
}

/**
 * Read one pull request's snapshot from its parsed detail and its head checks.
 * @param ref - the pull request the snapshot describes.
 * @param pull - parsed pull request detail.
 * @param counts - changed line counts, summed from the pull request's file list.
 * @param checks - checks read for its head commit, in host order.
 * @param checksTruncated - whether more checks exist than `checks` holds.
 * @param canRerun - whether the signed-in user may rerun the failed checks.
 * @param verdicts - verdicts of the reviewers that recorded one, by login.
 * @param unresolvedThreads - unresolved review threads the host counts.
 * @param threadsTruncated - whether the host holds more threads than counted.
 * @returns the snapshot.
 */
export function snapshotOf(
  ref: ChangeRequestRef,
  pull: z.infer<typeof pullRequestSchema>,
  counts: LineCounts,
  linked: readonly ChangeRequestIssue[],
  checks: readonly ChangeRequestCheck[],
  checksTruncated: boolean,
  canRerun: boolean,
  verdicts: ReadonlyMap<string, ReviewVerdict>,
  unresolvedThreads: number,
  threadsTruncated: boolean,
): ChangeRequestSnapshot {
  const host = ref.repository.host
  const state = stateOf(pull)
  const closing = linked
  return {
    ref,
    url: pull.html_url,
    title: pull.title,
    state,
    draft: pull.draft === true,
    stateChanges: state === 'merged' ? [] : stateChangesOf(pull, state),
    author: pull.user?.login ?? null,
    headBranch: pull.head.ref,
    headSha: pull.head.sha ?? '',
    baseBranch: pull.base.ref,
    ...pull.base.sha === null || pull.base.sha === undefined || pull.base.sha === '' ? {} : { baseSha: pull.base.sha },
    additions: counts.additions,
    deletions: counts.deletions,
    mergeability: mergeabilityOf(pull),
    mergeReady: mergeReadyOf(pull, state),
    mergeMethods: mergeMethodsOf(pull),
    branchUpdates: [],
    reviewDecision: reviewDecisionOf(pull, verdicts),
    reviewers: reviewersOf(pull, host, verdicts),
    reviewersTruncated: false,
    canRequestReviews: false,
    checks,
    checksRollup: rollupOf(checks),
    checksTruncated,
    canRerunChecks: canRerun && checks.some(check => check.state === 'failure' && check.rerun !== null)
      && !checks.some(check => check.state === 'pending'),
    unresolvedThreads,
    threadsTruncated,
    closingIssues: closing,
    closingIssuesTruncated: false,
    updatedAt: pull.updated_at ?? pull.created_at ?? new Date(0).toISOString(),
    closedAt: state === 'open' ? null : pull.merged_at ?? pull.closed_at ?? null,
  }
}

/**
 * The changes of state GitCode lets the provider make from the current one.
 * @param pull - parsed pull request.
 * @param state - its lifecycle state.
 * @returns the available changes; a merged pull request has none.
 */
export function stateChangesOf(
  pull: z.infer<typeof pullRequestSchema>, state: ReturnType<typeof stateOf>,
): readonly ('ready' | 'draft' | 'close' | 'reopen')[] {
  if (state === 'merged') return []
  if (state === 'closed') return pull.mergeable_state?.merge_request_switch?.can_reopen === false ? [] : ['reopen']
  const changes: ('ready' | 'draft' | 'close' | 'reopen')[] = []
  if (pull.draft === true) changes.push('ready')
  else changes.push('draft')
  return [...changes, 'close']
}

/** A pull request run, reduced to the facts a check reports. */
export interface HeadRun {
  readonly runId: string
  readonly workflow: string | null
  readonly state: CheckState
  readonly url: string | null
  readonly startedAt: string | null
  readonly completedAt: string | null
}

/**
 * Read the check for one whole Actions run, which reruns as a unit.
 * @param run - parsed run.
 * @param ref - the pull request whose head it ran on.
 * @returns the check.
 */
export function checkOfRun(run: z.infer<typeof runSchema>, ref: ChangeRequestRef): ChangeRequestCheck {
  const completed = run.status.toUpperCase() === 'COMPLETED'
  return {
    name: run.workflow_name ?? run.title ?? 'workflow',
    state: checkStateOf(run.status),
    url: `https://${ref.repository.host}/${ref.repository.owner}/${ref.repository.name}/actions/runs/${run.workflow_run_id}`,
    workflow: run.workflow_name ?? null,
    startedAt: epochIso(run.start_time),
    completedAt: completed ? epochIso(run.end_time) : null,
    rerun: run.workflow_run_id as ForgeCheckId,
  }
}

/**
 * Read one job of a run as a check.
 * @param run - parsed run the job belongs to.
 * @param job - parsed job.
 * @param ref - the pull request whose head it ran on.
 * @returns the check.
 */
export function checkOfJob(run: z.infer<typeof runSchema>, job: z.infer<typeof jobSchema>, ref: ChangeRequestRef): ChangeRequestCheck {
  const completed = job.status.toUpperCase() === 'COMPLETED'
  return {
    name: job.name,
    state: checkStateOf(job.status),
    url: `https://${ref.repository.host}/${ref.repository.owner}/${ref.repository.name}/actions/runs/${run.workflow_run_id}`,
    workflow: run.workflow_name ?? null,
    startedAt: epochIso(job.start_time),
    completedAt: completed ? epochIso(job.end_time) : null,
    // GitCode retries a failed job on its own, so a job names its own id within its run.
    rerun: `${run.workflow_run_id}/${job.id}` as ForgeCheckId,
  }
}

/**
 * Convert an epoch-millisecond instant to ISO 8601.
 * @param value - epoch milliseconds, or null.
 * @returns the ISO 8601 time, or null.
 */
export function epochIso(value: number | null | undefined): string | null {
  return value === null || value === undefined || value <= 0 ? null : new Date(value).toISOString()
}

/** An issue GitCode links to a pull request, from its resolved issue list. */
export const linkedIssueSchema = z.object({
  number: z.union([z.string(), z.number()]),
  title: z.string().nullish(),
  state: z.string().nullish(),
  issue_state: z.string().nullish(),
  html_url: z.string().nullish(),
  url: z.string().nullish(),
  /** The issue's own repository, which is another repository for a cross-repository delivery. */
  repository: z.object({ full_name: z.string().nullish() }).nullish(),
})

/**
 * Read a linked issue.
 * @param issue - parsed linked issue.
 * @param ref - the pull request it is linked to.
 * @param host - host the issue page loads from.
 * @returns the issue.
 */
export function issueOf(issue: z.infer<typeof linkedIssueSchema>, ref: ChangeRequestRef, host: string): ChangeRequestIssue {
  const number = Number(issue.number)
  const url = issue.html_url ?? `https://${host}/${ref.repository.owner}/${ref.repository.name}/issues/${number}`
  return {
    // The host names the issue's own repository, which is another repository for an issue a cross-repository delivery
    // links; `repository.full_name` is authoritative, and the page URL is the fallback when it is absent.
    repository: repositoryOfIssueName(issue.repository?.full_name, host) ?? repositoryOfIssueUrl(url, host) ?? ref.repository,
    number: Number.isSafeInteger(number) && number > 0 ? number : 0,
    title: issue.title ?? '',
    state: (issue.state ?? issue.issue_state ?? '').toLowerCase() === 'closed' ? 'closed' : 'open',
    url,
  }
}

/**
 * Read the repository a linked issue names as `owner/repo`.
 * @param fullName - repository path the host reported, if any.
 * @param host - host the provider serves.
 * @returns the repository, or undefined when the host named none.
 */
function repositoryOfIssueName(fullName: string | null | undefined, host: string): ForgeRepository | undefined {
  if (fullName === null || fullName === undefined) return undefined
  const parts = fullName.split('/')
  if (parts.length < 2) return undefined
  const name = parts[parts.length - 1] as string
  const owner = parts.slice(0, -1).join('/')
  return { forge: 'gitcode', host, owner, name }
}

/**
 * Read the repository an issue page URL names.
 * @param url - issue page URL.
 * @param host - host the provider serves.
 * @returns the repository, or undefined when the URL is not an issue page on this host.
 */
function repositoryOfIssueUrl(url: string, host: string): ForgeRepository | undefined {
  const parsed = parseIssueUrl(url)
  if (parsed === undefined) return undefined
  const named = repositoryOf({ host: parsed.host, owner: parsed.owner, name: parsed.name })
  return named.host === host ? named : named
}

/** Re-export of the issue URL parser for callers that only need the reference. */
export { parseIssueUrl }
