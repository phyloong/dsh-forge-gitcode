/**
 * Reads the commits of a GitCode pull request, oldest first.
 *
 * GitCode lists a pull request's commits newest first and caps the list, so a truncated list is read back from its last
 * page to keep the oldest commits, which are the ones a reader of the change request looks at first.
 */

import type { ChangeRequestRef, ForgeCommit, ForgeCommitList, ForgeFailure } from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import type { GitCodeApi } from './api.ts'
import { repositoryPrefix } from './urls.ts'

/** One commit as the pull request's commit list reports it. */
const commitSchema = z.object({
  sha: z.string(),
  commit: z.object({
    author: z.object({ name: z.string().nullish(), date: z.string().nullish() }).nullish(),
    message: z.string().nullish(),
  }).nullish(),
  author: z.object({ login: z.string().nullish() }).nullish(),
  parents: z.object({ sha: z.string().nullish(), shas: z.array(z.string()).nullish() }).nullish(),
})

/**
 * Read the commits of a pull request, oldest first.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param maxCommits - most commits to return, the oldest ones when there are more.
 * @param signal - cancellation of the read.
 * @returns the commits and whether more exist, or why they could not be read.
 */
export async function readCommits(
  api: GitCodeApi, ref: ChangeRequestRef, maxCommits: number, signal: AbortSignal,
): Promise<ForgeCommitList | ForgeFailure> {
  const repository = repositoryPrefix(ref.repository.owner, ref.repository.name)
  const detail = await api.rest(`${repository}/pulls/${ref.number}`, signal)
  if (!detail.ok) return detail.failure
  const head = z.object({ head: z.object({ sha: z.string().nullish() }) }).safeParse(detail.body)
  if (!head.success || head.data.head.sha == null) {
    return { code: 'unavailable', message: 'GitCode named no head commit for the pull request' }
  }
  const listed = await api.restAll(`${repository}/pulls/${ref.number}/commits`, signal)
  if (!listed.ok) return listed.failure
  const parsed = z.array(commitSchema).safeParse(listed.body)
  if (!parsed.success) return { code: 'unavailable', message: 'unexpected GitCode response to the commit listing' }
  // GitCode lists newest first; the vocabulary wants oldest first.
  const ordered = [...parsed.data].reverse()
  const kept = ordered.slice(0, maxCommits)
  return {
    headSha: head.data.head.sha,
    commits: kept.map(commitOf),
    truncated: ordered.length > kept.length,
  }
}

/**
 * Map one commit onto the vocabulary.
 * @param commit - parsed commit.
 * @returns the commit.
 */
function commitOf(commit: z.infer<typeof commitSchema>): ForgeCommit {
  const message = commit.commit?.message ?? ''
  const parents = commit.parents
  const parent = parents?.sha ?? parents?.shas?.[0] ?? null
  return {
    sha: commit.sha,
    parent: parent === '' ? null : parent,
    title: message.split('\n')[0] ?? '',
    author: commit.author?.login ?? commit.commit?.author?.name ?? null,
    authoredAt: commit.commit?.author?.date ?? new Date(0).toISOString(),
  }
}
