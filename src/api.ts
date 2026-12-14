/** GitCode REST reads and writes through `gc api`, with failures mapped to forge codes. */

import type { ForgeActionFailure, ForgeFailure } from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import { GcMissingError, GcOutputLimitError, GcTimeoutError, GcUnavailableError } from './gc.ts'
import type { GcOutput, GcRunner } from './gc.ts'

/** A parsed JSON answer, or why GitCode did not give one. */
export type ApiResult = { readonly ok: true; readonly body: unknown } | { readonly ok: false; readonly failure: ForgeFailure }

/**
 * The answer to a write: its parsed body once GitCode accepted it, else the HTTP status GitCode answered with, if
 * any, the body it answered with, and the failure.
 */
export type WriteResult =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly status: number | null; readonly body: unknown; readonly failure: ForgeActionFailure }

/** Most pages one listing reads, which bounds a list the host keeps growing. */
const PAGE_LIMIT = 100

/** Status code the CLI appends to the message of a failed request. */
const HTTP_STATUS = /\(HTTP (\d{3})\)|HTTP (\d{3})/

/** What the CLI prints for a host it has no credentials for, or GitCode for rejected credentials. */
const AUTHENTICATION = /\bUnauthenticated\b|401 Unauthorized|HTTP 401|invalid_token|bad credentials|Unauthorized/i

/** A refusal that names the request as too large for the host to answer. */
const TOO_LARGE = /\btoo large\b|\bresponse too big\b|HTTP 413|HTTP 406/i

/**
 * Reads and writes one GitCode host through a `gc` runner.
 *
 * `gc api` has no host selector: it sends every request to the host its own credential store is configured for, so a
 * provider instance is bound to that one host. The runner scrubs the variables that would redirect it, so the host
 * this instance serves is the host the CLI is signed in to.
 */
export class GitCodeApi {
  /**
   * @param gc - runner that executes `gc` on the host.
   * @param host - the one host this instance serves.
   */
  constructor(private readonly gc: GcRunner, readonly host: string) {}

  /**
   * Read a REST resource as JSON.
   * @param path - API path below `/api/v5/`, with its query.
   * @param signal - cancellation of the read.
   * @returns the parsed answer, or the mapped failure.
   */
  async rest(path: string, signal: AbortSignal): Promise<ApiResult> {
    const output = await this.attempt(['api', path], signal)
    return isFailure(output) ? { ok: false, failure: output } : parsed(output)
  }

  /**
   * Read a REST resource as text, such as a raw file.
   * @param path - API path below `/api/v5/`, with its query.
   * @param signal - cancellation of the read.
   * @returns the text, or the mapped failure.
   */
  async restText(path: string, signal: AbortSignal): Promise<string | ForgeFailure> {
    const output = await this.attempt(['api', path], signal)
    if (isFailure(output)) return output
    return output.exitCode === 0 ? output.stdout : failureOf(output)
  }

  /**
   * Read every page of a REST list by asking for one page at a time, which is the only reliable way: `--paginate`
   * alone answers with the last page only, and `--paginate --slurp` answers with an empty body on some endpoints.
   * @param path - API path below `/api/v5/`, with its query; it must not carry a `page` parameter.
   * @param signal - cancellation of the read.
   * @param pageSize - entries to ask for per page.
   * @returns the merged array, or the mapped failure.
   */
  async restAll(path: string, signal: AbortSignal, pageSize = 100): Promise<{ readonly ok: true; readonly body: unknown[] } | { readonly ok: false; readonly failure: ForgeFailure }> {
    const merged: unknown[] = []
    for (let page = 1; page <= PAGE_LIMIT; page += 1) {
      const separator = path.includes('?') ? '&' : '?'
      const query = `${path}${separator}per_page=${pageSize}&page=${page}`
      const output = await this.attempt(['api', query], signal)
      if (isFailure(output)) return { ok: false, failure: output }
      if (output.exitCode !== 0) return { ok: false, failure: failureOf(output) }
      const body = json(output.stdout)
      const entries = z.array(z.unknown()).safeParse(body)
      if (!entries.success) {
        return { ok: false, failure: { code: 'unavailable', message: 'GitCode returned output that is not a JSON array' } }
      }
      merged.push(...entries.data)
      // A page shorter than the requested size is the last one.
      if (entries.data.length < pageSize) return { ok: true, body: merged }
    }
    return { ok: true, body: merged }
  }

  /**
   * Send one REST write once, without retrying.
   * @param method - HTTP method.
   * @param path - API path below `/api/v5/`, with its query.
   * @param signal - cancellation of the write.
   * @param body - request body, sent as JSON through stdin.
   * @returns the parsed answer of an accepted write, or why GitCode did not accept it: HTTP 401 or a diagnostic about
   * credentials is `unauthenticated`, any other 4xx status is a refusal that changed nothing, `failed`, as is a `gc`
   * that cannot start; a 5xx status, an answer without a status, and a run past `timeoutMs` or the output limit are
   * `unknown`, since GitCode may have applied the write.
   */
  async write(method: string, path: string, signal: AbortSignal, body?: unknown): Promise<WriteResult> {
    let output: GcOutput
    const args = body === undefined
      ? ['api', path, '--method', method]
      : ['api', path, '--method', method, '--input', '-', '-H', 'Content-Type: application/json']
    try {
      output = await this.gc(args, signal, body === undefined ? undefined : JSON.stringify(body))
    } catch (error) {
      if (signal.aborted) throw signal.reason
      // A write that outlived its deadline or its output limit may have been applied.
      if (error instanceof GcTimeoutError || error instanceof GcOutputLimitError) {
        return { ok: false, status: null, body: undefined, failure: { code: 'unknown', message: error.message } }
      }
      if (error instanceof GcUnavailableError) return { ok: false, status: null, body: undefined, failure: { code: 'failed', message: error.message } }
      throw error
    }
    const answer = json(output.stdout)
    if (output.exitCode === 0) return { ok: true, body: answer }
    const { message } = failureOf(output)
    const status = statusOf(output.stderr)
    const code = status === 401 || (status === null && AUTHENTICATION.test(output.stderr)) ? 'unauthenticated'
      : status !== null && status < 500 ? 'failed' : 'unknown'
    return { ok: false, status, body: answer, failure: { code, message } }
  }

  /** Run `gc`, mapping a runner that cannot finish to a failure. */
  private async attempt(args: readonly string[], signal: AbortSignal): Promise<GcOutput | ForgeFailure> {
    try {
      return await this.gc(args, signal)
    } catch (error) {
      if (signal.aborted) throw signal.reason
      if (error instanceof GcOutputLimitError) return { code: 'too-large', message: error.message }
      if (error instanceof GcMissingError) return { code: 'tool-missing', message: error.message }
      if (error instanceof GcUnavailableError || error instanceof GcTimeoutError) return { code: 'unavailable', message: error.message }
      throw error
    }
  }
}

/** Whether the result of a runner is a mapped failure rather than a completed run. */
function isFailure(value: GcOutput | ForgeFailure): value is ForgeFailure {
  return 'code' in value
}

/** Parse the output of a request that may have failed. */
function parsed(output: GcOutput): ApiResult {
  if (output.exitCode !== 0) return { ok: false, failure: failureOf(output) }
  const body = json(output.stdout)
  return body === undefined ? { ok: false, failure: { code: 'unavailable', message: 'GitCode returned output that is not JSON' } } : { ok: true, body }
}

/**
 * Map a failed `gc api` run to a forge failure: HTTP 404 is `not-found`, a diagnostic about credentials or HTTP 401
 * is `unauthenticated`, an answer over the size limit is `too-large`, a rate limit is `rate-limited`, and anything else
 * is `unavailable` with GitCode's message.
 * @param output - the failed run.
 * @returns the failure.
 */
export function failureOf(output: GcOutput): ForgeFailure {
  const message = lastLine(output.stderr) ?? lastLine(output.stdout) ?? `gc exited with status ${output.exitCode}`
  const status = statusOf(output.stderr)
  if (status === 404) return { code: 'not-found', message }
  if (AUTHENTICATION.test(output.stderr) || status === 401) return { code: 'unauthenticated', message }
  if (TOO_LARGE.test(output.stderr) || status === 406 || status === 413) return { code: 'too-large', message }
  if (status === 429) return { code: 'rate-limited', message }
  return { code: 'unavailable', message }
}

/** The HTTP status a failed run reports, or null when it reports none. */
export function statusOf(stderr: string): number | null {
  const match = HTTP_STATUS.exec(stderr)
  const digits = match?.[1] ?? match?.[2]
  return digits === undefined ? null : Number(digits)
}

/** Parse JSON output, or undefined when it is not JSON. */
function json(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text)
    return value
  } catch (error) {
    void error // Output that is not JSON is reported by the caller.
    return undefined
  }
}

/** The last non-empty line of a stream, without the CLI's decoration. */
function lastLine(text: string): string | undefined {
  const lines = text.split('\n').map(line => line.replace(/^\s*(?:gc:|ERROR|Error)\s*/, '').trim()).filter(line => line.length > 0)
  return lines.at(-1)
}
