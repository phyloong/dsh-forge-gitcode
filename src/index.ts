/**
 * Registers the GitCode provider of `ctx.forge`, which reads and writes pull requests through the AtomGit CLI on the
 * host, and, while forge-session runs, the `gc` commands that bind pull requests to a Session.
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
// Type-only: the Loader's `loader/volatile-update` event and the optional `settings` service.
import type {} from '@deepseek-ai/cordis-plugin-loader'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-experimental-forge'
import type {} from '@deepseek-ai/dsh-experimental-forge-session'
import type {} from '@deepseek-ai/dsh-settings'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { GC_COMMANDS } from './commands.ts'
import { gcRunner } from './gc.ts'
import { GitCodeProvider } from './provider.ts'

export const name = 'forge-gitcode'
export const inject = ['forge']

/** Host name pattern, with an optional port. */
const HOST = /^[a-z\d.-]+(?::\d+)?$/i

/** AtomGit CLI executable and read limits. */
export interface Config {
  /** AtomGit CLI executable name or absolute host path. */
  gcCommand?: string
  /**
   * Host names this provider serves, at least one. The provider reads and writes only the first host, because `gc api`
   * sends every request to the host its own credentials belong to; listing another host serves its URLs without
   * reaching it. Editable live: the provider registers again with the new list.
   */
  hosts: Volatile<string[]>
  /** Deadline in milliseconds for one `gc` invocation. */
  timeoutMs?: number
  /** Maximum captured bytes per `gc` output stream and combined JSON bytes of one review read. */
  maxOutputBytes?: number
  /** Most review threads one review read returns, which reports itself truncated past it. */
  maxReviewThreads?: number
  /** Most commits one pull request commit listing returns, the oldest ones when there are more. */
  maxCommits?: number
  /** Most `gc` processes one status fetch runs at once. */
  maxConcurrentRequests?: number
}

export const Config = z.object({
  gcCommand: z.string().default('gc'),
  hosts: z.array(z.string().pattern(HOST)).min(1).default(['gitcode.com']).volatile(),
  timeoutMs: z.number().default(30_000),
  maxOutputBytes: z.number().default(8_388_608),
  maxReviewThreads: z.number().default(1_000),
  maxCommits: z.number().default(250),
  maxConcurrentRequests: z.number().default(4),
})

export function apply(ctx: Context, config: Config): void {
  const resolved = config as Required<Config>
  if (resolved.gcCommand.trim().length === 0) throw new Error('forge-gitcode: gcCommand must not be empty')
  if (!Number.isSafeInteger(resolved.timeoutMs) || resolved.timeoutMs <= 0 || resolved.timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`forge-gitcode: timeoutMs must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  for (const key of ['maxOutputBytes', 'maxReviewThreads', 'maxCommits', 'maxConcurrentRequests'] as const) {
    if (!Number.isSafeInteger(resolved[key]) || resolved[key] <= 0) throw new Error(`forge-gitcode: ${key} must be a positive safe integer`)
  }
  const gc = gcRunner(resolved)
  // A list the registry refuses, because another provider serves one of its hosts, throws here: the Loader logs it and
  // the previous list keeps being served.
  const registration = ctx.forge.register(new GitCodeProvider(gc, resolved.hosts.get(), resolved))
  ctx.effect(() => async () => { await registration() }, 'forge-gitcode: provider')
  ctx.on('loader/volatile-update', () => {
    registration.replace(new GitCodeProvider(gc, resolved.hosts.get(), resolved))
  })
  // The Forge panel draws the host list on this row's Plugins page.
  ctx.inject(['settings'], (scope) => { scope.effect(() => scope.settings.configure({ auto: false }, ctx.fiber)) })
  ctx.inject(['forgeSession'], (scope) => {
    scope.forgeSession.registerCommands(GC_COMMANDS)
  })
}
