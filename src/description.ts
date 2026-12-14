/**
 * Reads a pull request's description, labels, and upload addresses.
 *
 * GitCode serves a repository upload at `https://gitcode.com/<owner>/<repo>/raw/<branch>/<path>` or through
 * `raw.gitcode.com`, and a description inlines it by either address, so an upload needs no session-scoped rewrite.
 */

import type { ChangeRequestDescription, ChangeRequestLabel, ChangeRequestRef, ForgeFailure } from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import type { GitCodeApi } from './api.ts'
import { pullRequestSchema } from './status.ts'
import { pullRequestPath } from './urls.ts'

/** Most labels one description read returns. */
const LABEL_LIMIT = 100

/**
 * Read a pull request's description, labels, and creation time.
 * @param api - the host's API.
 * @param ref - the pull request.
 * @param signal - cancellation of the read.
 * @returns the description, or why it could not be read.
 */
export async function readDescription(
  api: GitCodeApi, ref: ChangeRequestRef, signal: AbortSignal,
): Promise<ChangeRequestDescription | ForgeFailure> {
  const read = await api.rest(pullRequestPath(ref), signal)
  if (!read.ok) return read.failure
  const parsed = pullRequestSchema.safeParse(read.body)
  if (!parsed.success) return { code: 'unavailable', message: 'unexpected GitCode response to the description read' }
  const labels: ChangeRequestLabel[] = (parsed.data.labels ?? []).slice(0, LABEL_LIMIT)
    .map(label => ({ name: label.name, color: colorOf(label.color) }))
  return {
    body: parsed.data.body ?? '',
    labels,
    labelsTruncated: (parsed.data.labels ?? []).length > LABEL_LIMIT,
    // GitCode inlines an upload by its own absolute address, which a browser loads without the host session.
    images: {},
    imagesExpireAt: null,
    createdAt: parsed.data.created_at ?? new Date(0).toISOString(),
  }
}

/**
 * Normalize a label color to six hexadecimal digits without `#`.
 * @param color - color as GitCode reports it, with or without `#`.
 * @returns the normalized color, or null when it is not a six-digit color.
 */
export function colorOf(color: string | null | undefined): string | null {
  if (color === null || color === undefined) return null
  const digits = color.replace(/^#/, '')
  return /^[0-9a-fA-F]{6}$/.test(digits) ? digits.toLowerCase() : null
}

/** The label list schema, exported for the status read that counts labels. */
export const labelListSchema = z.array(z.object({ name: z.string(), color: z.string().nullish() }))
