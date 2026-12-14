/**
 * Reads the checks of a pull request's head commit from the GitCode Actions v8 API.
 *
 * GitCode's v8 run listing ignores `head_sha` and `sha` and filters only by branch, so checks are read per branch and
 * kept for the head commit here. A run records `pull_request_id`, which ties it to one pull request even when several
 * share a branch.
 */

import type { ChangeRequestCheck, ChangeRequestRef, ForgeFailure } from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import type { GitCodeApi } from './api.ts'
import { checkOfJob, checkOfRun, jobSchema, runSchema } from './status.ts'
import { repositoryPrefix } from './urls.ts'

/** Most runs one branch read asks for. */
const RUN_PAGE = 100

/** Most jobs one run keeps, whose listing reports itself truncated past it. */
const JOB_LIMIT = 100

/**
 * A run as the listing reports it, which names the pull request it belongs to.
 *
 * `pull_request_id` is a string carrying the pull request number, not the numeric database id the detail endpoint
 * reports as `id`, so it is compared against the change request's number.
 */
const listedRunSchema = runSchema.extend({ pull_request_id: z.union([z.string(), z.number()]).nullish() })

/** The envelope GitCode wraps a run listing in. */
const runsEnvelope = z.object({
  total_count: z.number().nullish(),
  workflow_runs: z.array(listedRunSchema),
})

/** The envelope GitCode wraps a job listing in. */
const jobsEnvelope = z.object({
  total_count: z.number().nullish(),
  jobs: z.array(jobSchema),
})

/** Checks read for one head commit. */
export interface HeadChecks {
  readonly checks: readonly ChangeRequestCheck[]
  readonly truncated: boolean
}

/**
 * Read the checks that ran for one commit of one branch.
 *
 * A run counts when its `head_sha` is the commit; a run that names a `pull_request_id` must also name the change
 * request's own number, since GitCode records the number there rather than the internal database id. Each run
 * contributes its jobs as checks, because GitCode retries a failed job on its own; a run whose jobs cannot be read
 * contributes one check of its own.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param headSha - head commit whose checks to read.
 * @param branch - head branch of the pull request, which the run listing filters by.
 * @param signal - cancellation of the read.
 * @returns the checks in run order and whether a listing was cut short, or why the runs could not be read.
 */
export async function readHeadChecks(
  api: GitCodeApi, ref: ChangeRequestRef, headSha: string, branch: string, signal: AbortSignal,
): Promise<HeadChecks | ForgeFailure> {
  const repository = repositoryPrefix(ref.repository.owner, ref.repository.name)
  const listed = await api.rest(`/api/v8/${repository}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=${RUN_PAGE}`, signal)
  if (!listed.ok) return listed.failure
  const parsed = runsEnvelope.safeParse(listed.body)
  if (!parsed.success) return { code: 'unavailable', message: 'unexpected GitCode response to the run listing' }
  // `pull_request_id` carries the pull request number, so a run belongs to this change request when it matches.
  const runs = parsed.data.workflow_runs.filter(run =>
    run.head_sha === headSha && (run.pull_request_id == null || Number(run.pull_request_id) === ref.number),
  )
  const checks: ChangeRequestCheck[] = []
  let truncated = parsed.data.total_count != null && parsed.data.total_count > RUN_PAGE
  for (const run of runs) {
    const jobs = await api.rest(`/api/v8/${repository}/actions/runs/${run.workflow_run_id}/jobs?per_page=${JOB_LIMIT}`, signal)
    const listedJobs = jobs.ok ? jobsEnvelope.safeParse(jobs.body) : undefined
    if (listedJobs === undefined || !listedJobs.success) {
      checks.push(checkOfRun(run, ref))
      continue
    }
    const kept = listedJobs.data.jobs.slice(0, JOB_LIMIT)
    if (listedJobs.data.jobs.length > JOB_LIMIT) truncated = true
    if (kept.length === 0) checks.push(checkOfRun(run, ref))
    else for (const job of kept) checks.push(checkOfJob(run, job, ref))
  }
  return { checks, truncated }
}
