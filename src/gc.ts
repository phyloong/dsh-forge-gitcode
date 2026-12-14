/** Runs the AtomGit CLI on the host with a scrubbed, non-interactive environment that cannot redirect it to another host. */

import { tmpdir } from 'node:os'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { execa } from 'execa'

/** Complete output of one `gc` invocation that ran to an exit code. */
export interface GcOutput {
  /** Process exit code. */
  readonly exitCode: number
  /** Standard output without its final newline. */
  readonly stdout: string
  /** Standard error without its final newline. */
  readonly stderr: string
}

/** Runs `gc` with literal arguments; rejects when the process cannot run to an exit code. */
export type GcRunner = (args: readonly string[], signal: AbortSignal, input?: string) => Promise<GcOutput>

/** Resolved executable and limits for `gc`. */
export interface GcConfig {
  /** Executable name or absolute host path. */
  readonly gcCommand: string
  /** Deadline in milliseconds for one invocation. */
  readonly timeoutMs: number
  /** Maximum captured bytes per output stream. */
  readonly maxOutputBytes: number
}

/** Thrown when the `gc` executable cannot start. */
export class GcUnavailableError extends Error {
  override name = 'GcUnavailableError'
}

/** Thrown when no `gc` executable is found at the configured command. */
export class GcMissingError extends GcUnavailableError {
  override name = 'GcMissingError'
}

/** Thrown when one invocation outlives `timeoutMs`; the process is killed. */
export class GcTimeoutError extends Error {
  override name = 'GcTimeoutError'
}

/** Thrown when an output stream exceeds `maxOutputBytes`; the process is killed. */
export class GcOutputLimitError extends Error {
  override name = 'GcOutputLimitError'
}

/**
 * Variables that make the CLI choose another host, repository, remote, or credentials than the request names. Names
 * that contain KEY, PASSWORD, SECRET, or TOKEN are already absent from the scrubbed environment.
 *
 * `GC_TOKEN` and `GITCODE_TOKEN` are deliberately kept: they are the CLI's own documented credential source, and
 * `gc api` has no `--hostname` to fall back on, so the environment is the only way to reach a self-managed host.
 */
const REDIRECTING = [
  'GITCODE_REPO', 'GITCODE_ORG', 'GITCODE_REMOTE_ALIAS', 'GC_REPO', 'GC_ORG', 'GC_REMOTE_ALIAS', 'GIT_REMOTE_URL_VAR',
  'GIT_REMOTE_ALIAS', 'REMOTE_ALIAS', 'REMOTE_NICKNAME', 'GIT_REMOTE_NICKNAME', 'GITCODE_CI',
]

/**
 * Build a runner for `gc` on the host. The child inherits the scrubbed parent environment without the variables that
 * redirect the CLI to another repository, so `gc` authenticates from its own credential store; it runs in the
 * temporary directory, so no checkout's remotes choose a host. Prompts, update checks, and colors are disabled.
 * @param config - executable and limits.
 * @returns the runner.
 */
export function gcRunner(config: GcConfig): GcRunner {
  return async (args, signal, input) => {
    const env = scrubbedParentEnv()
    for (const name of REDIRECTING) Reflect.deleteProperty(env, name)
    const result = await execa(config.gcCommand, args, {
      env: { ...env, NO_COLOR: '1', CLICOLOR: '0' },
      extendEnv: false,
      cwd: tmpdir(),
      ...input === undefined ? { stdin: 'ignore' as const } : { input },
      reject: false,
      timeout: config.timeoutMs,
      cancelSignal: signal,
      maxBuffer: config.maxOutputBytes,
      // A raw file read prints the file's bytes, whose final newline is content.
      stripFinalNewline: false,
    })
    const command = ['gc', ...args.slice(0, 2)].join(' ')
    if (result.isCanceled) throw signal.reason
    if (result.timedOut) throw new GcTimeoutError(`${command} timed out after ${config.timeoutMs}ms`)
    if (result.isMaxBuffer) throw new GcOutputLimitError(`${command} output exceeds maxOutputBytes`)
    // A result without an exit code failed before the process ran; execa then names the cause in originalMessage,
    // without the command line that shortMessage repeats.
    if (result.exitCode === undefined) {
      if (result.code === 'ENOENT') throw new GcMissingError(`gc was not found: ${config.gcCommand}`)
      throw new GcUnavailableError(`gc could not start: ${String(result.originalMessage)}`)
    }
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }
  }
}
