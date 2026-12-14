/**
 * Diffs, file texts, and commit comparisons of a GitCode pull request.
 *
 * GitCode serves a pull request's changed files with one hunk per file, which is enough for the files the host keeps
 * whole but not for a file it collapsed or found too large. `compare` answers both directions at once: it lists every
 * changed file with its patch and names the `merge_base_commit`, which is the commit the old side of the diff shows.
 */

import type { ChangeRequestRef, ForgeFailure } from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import type { GitCodeApi } from './api.ts'
import { repositoryPrefix } from './urls.ts'

/** A full Git object name. */
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

/**
 * Whether a string is a full commit object name.
 * @param value - candidate object name.
 * @returns whether it is a full SHA-1 or SHA-256 object name.
 */
export function isCommit(value: string): boolean {
  return COMMIT.test(value)
}

/**
 * One changed file as the pull request's file list reports it.
 *
 * This endpoint nests the hunk body in a `patch` object that also says whether the host collapsed the file, while the
 * comparison endpoint reports the same body as a bare string; the two are read by different schemas for that reason.
 */
const changedFileSchema = z.object({
  filename: z.string(),
  status: z.string().nullish(),
  additions: z.number().nullish(),
  deletions: z.number().nullish(),
  changes: z.number().nullish(),
  previous_filename: z.string().nullish(),
  patch: z.object({
    diff: z.string().nullish(),
    old_path: z.string().nullish(),
    new_path: z.string().nullish(),
    new_file: z.boolean().nullish(),
    renamed_file: z.boolean().nullish(),
    deleted_file: z.boolean().nullish(),
    too_large: z.boolean().nullish(),
  }).nullish(),
  truncated: z.boolean().nullish(),
})

/** One changed file as a comparison reports it. */
const comparedFileSchema = z.object({
  filename: z.string(),
  status: z.string().nullish(),
  additions: z.number().nullish(),
  deletions: z.number().nullish(),
  previous_filename: z.string().nullish(),
  patch: z.string().nullish(),
})

/** A comparison of two commits. */
export const compareSchema = z.object({
  merge_base_commit: z.object({ sha: z.string() }).nullish(),
  files: z.array(comparedFileSchema),
  truncated: z.boolean().nullish(),
})

/**
 * Join per-file patches into one unified patch with Git's `a/` and `b/` prefixes.
 * @param files - changed files with their patch bodies, in the order to emit them.
 * @returns the joined patch.
 */
export function joinPatches(
  files: readonly { readonly filename: string; readonly previousFilename?: string | null; readonly patch: string | null | undefined }[],
): string {
  const parts: string[] = []
  for (const file of files) {
    const body = file.patch ?? ''
    const oldPath = file.previousFilename ?? file.filename
    const header = `diff --git a/${oldPath} b/${file.filename}\n`
    if (body === '') {
      // A binary file or an empty change reports no hunks, which Git still names with a header.
      parts.push(`${header}--- a/${oldPath}\n+++ b/${file.filename}\n`)
      continue
    }
    parts.push(`${header}--- a/${oldPath}\n+++ b/${file.filename}\n${body.endsWith('\n') ? body : `${body}\n`}`)
  }
  return parts.join('')
}

/**
 * Read the pull request's diff pinned to `headSha`.
 *
 * GitCode lists a pull request's files against its recorded merge base, so the read names the head and compares that
 * head with the merge base to place the patches on the commits the caller asked for.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param headSha - head commit the diff must describe.
 * @param base - the base commit the latest status recorded, which the comparison starts from when given.
 * @param signal - cancellation of the read.
 * @returns the patch, or why it could not be read.
 */
export async function readDiff(
  api: GitCodeApi, ref: ChangeRequestRef, headSha: string, base: string | undefined, signal: AbortSignal,
): Promise<string | ForgeFailure> {
  const repository = repositoryPrefix(ref.repository.owner, ref.repository.name)
  const head = await api.rest(`${repository}/pulls/${ref.number}`, signal)
  if (!head.ok) return head.failure
  const detail = z.object({ head: z.object({ sha: z.string().nullish() }) }).safeParse(head.body)
  if (!detail.success) return { code: 'unavailable', message: 'unexpected GitCode response to the pull request read' }
  if (detail.data.head.sha !== headSha) {
    return { code: 'stale', message: `the pull request head is ${String(detail.data.head.sha)}, not ${headSha}` }
  }
  const start = base !== undefined && isCommit(base) ? base : await mergeBaseOf(api, ref, headSha, signal)
  if (typeof start !== 'string') return start
  const compared = await api.rest(`${repository}/compare/${start}...${headSha}`, signal)
  if (!compared.ok) return compared.failure
  const parsed = compareSchema.safeParse(compared.body)
  if (!parsed.success) return { code: 'unavailable', message: 'unexpected GitCode response to the comparison' }
  if (parsed.data.truncated === true) {
    return { code: 'too-large', message: `the changes of ${ref.number} exceed what GitCode compares at once` }
  }
  return joinPatches(parsed.data.files.map(file => ({
    filename: file.filename, previousFilename: file.previous_filename, patch: file.patch,
  })))
}

/**
 * Read the merge base of a pull request's head with its base branch.
 *
 * GitCode has no merge-base endpoint, but `compare` names the `merge_base_commit` for the pair it compared.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param headSha - head commit to find the merge base of.
 * @param signal - cancellation of the read.
 * @returns the merge base commit, or why it could not be read.
 */
async function mergeBaseOf(
  api: GitCodeApi, ref: ChangeRequestRef, headSha: string, signal: AbortSignal,
): Promise<string | ForgeFailure> {
  const repository = repositoryPrefix(ref.repository.owner, ref.repository.name)
  const detail = await api.rest(`${repository}/pulls/${ref.number}`, signal)
  if (!detail.ok) return detail.failure
  const sides = z.object({ base: z.object({ sha: z.string().nullish() }) }).safeParse(detail.body)
  const baseSha = sides.success ? sides.data.base.sha : null
  if (baseSha === null || baseSha === undefined || baseSha === '') {
    return { code: 'unavailable', message: 'GitCode named no base commit for the pull request' }
  }
  const compared = await api.rest(`${repository}/compare/${baseSha}...${headSha}`, signal)
  if (!compared.ok) return compared.failure
  const parsed = compareSchema.safeParse(compared.body)
  if (!parsed.success) return { code: 'unavailable', message: 'unexpected GitCode response to the comparison' }
  const mergeBase = parsed.data.merge_base_commit?.sha
  return mergeBase === undefined || mergeBase === '' ? baseSha : mergeBase
}

/**
 * Read the merge base of two commits in a repository.
 * @param api - the host's API.
 * @param ref - the pull request whose repository to read.
 * @param base - the base commit.
 * @param head - the head commit.
 * @param signal - cancellation of the read.
 * @returns the merge base, or why it could not be read.
 */
export async function readMergeBase(
  api: GitCodeApi, ref: ChangeRequestRef, base: string, head: string, signal: AbortSignal,
): Promise<string | ForgeFailure> {
  const repository = repositoryPrefix(ref.repository.owner, ref.repository.name)
  const compared = await api.rest(`${repository}/compare/${base}...${head}`, signal)
  if (!compared.ok) return compared.failure
  const parsed = compareSchema.safeParse(compared.body)
  if (!parsed.success) return { code: 'unavailable', message: 'unexpected GitCode response to the comparison' }
  const mergeBase = parsed.data.merge_base_commit?.sha
  return mergeBase === undefined || mergeBase === '' ? base : mergeBase
}

/**
 * Read the patch from `base` to `head`, which descends from it.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param base - the earlier commit.
 * @param head - the later commit.
 * @param signal - cancellation of the read.
 * @returns the patch, or why it could not be read.
 */
export async function comparePatch(
  api: GitCodeApi, ref: ChangeRequestRef, base: string, head: string, signal: AbortSignal,
): Promise<string | ForgeFailure> {
  const repository = repositoryPrefix(ref.repository.owner, ref.repository.name)
  const compared = await api.rest(`${repository}/compare/${base}...${head}`, signal)
  if (!compared.ok) return compared.failure
  const parsed = compareSchema.safeParse(compared.body)
  if (!parsed.success) return { code: 'unavailable', message: 'unexpected GitCode response to the comparison' }
  if (parsed.data.truncated === true) {
    return { code: 'too-large', message: `the changes from ${base} to ${head} exceed what GitCode compares at once` }
  }
  return joinPatches(parsed.data.files.map(file => ({
    filename: file.filename, previousFilename: file.previous_filename, patch: file.patch,
  })))
}

/**
 * Read the text of one file at one commit.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param commit - commit to read the file at.
 * @param path - repository-relative path.
 * @param signal - cancellation of the read.
 * @returns the text, or why it could not be read.
 */
export async function fileTextOf(
  api: GitCodeApi, ref: ChangeRequestRef, commit: string, path: string, signal: AbortSignal,
): Promise<string | ForgeFailure> {
  const repository = repositoryPrefix(ref.repository.owner, ref.repository.name)
  return await api.restText(`${repository}/raw/${path.split('/').map(encodeURIComponent).join('/')}?ref=${commit}`, signal)
}

/**
 * Sum the changed lines of a pull request from its file list, which is the only place GitCode reports them.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param signal - cancellation of the read.
 * @returns the totals, or why they could not be read.
 */
export async function lineCountsOf(
  api: GitCodeApi, ref: ChangeRequestRef, signal: AbortSignal,
): Promise<{ readonly additions: number; readonly deletions: number } | ForgeFailure> {
  const repository = repositoryPrefix(ref.repository.owner, ref.repository.name)
  const read = await api.restAll(`${repository}/pulls/${ref.number}/files`, signal)
  if (!read.ok) return read.failure
  const parsed = z.array(changedFileSchema).safeParse(read.body)
  if (!parsed.success) return { code: 'unavailable', message: 'unexpected GitCode response to the file listing' }
  return {
    additions: parsed.data.reduce((total, file) => total + (file.additions ?? 0), 0),
    deletions: parsed.data.reduce((total, file) => total + (file.deletions ?? 0), 0),
  }
}

