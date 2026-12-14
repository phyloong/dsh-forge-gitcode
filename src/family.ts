/**
 * Grouping of change requests into a delivery family: the set of pull requests, across repositories, that close or
 * reference the same issue.
 *
 * An issue is the unit of intent; a pull request is the unit of delivery. When one delivery spans several
 * repositories, its pull requests name the same issue, so the issue's identity — its repository and number — is what
 * joins them. GitCode keeps no reverse index from an issue to the pull requests that name it, so a family is built only
 * from the pull requests a caller asks about, never by enumerating an issue's pull requests.
 */

import { changeRequestKey } from '@deepseek-ai/dsh-experimental-forge'
import type { ChangeRequestIssue, ChangeRequestKey, ChangeRequestRef, ChangeRequestSnapshot, ForgeFailure } from '@deepseek-ai/dsh-experimental-forge'

/** Identity of one issue, which is the same wherever it is referenced from. */
export interface IssueKey {
  /** Lowercase host name. */
  readonly host: string
  /** Owner or namespace of the repository the issue lives in. */
  readonly owner: string
  /** Repository the issue lives in. */
  readonly name: string
  /** Host-assigned issue number. */
  readonly number: number
}

/**
 * Build the identity of an issue from a linked issue record.
 *
 * The host names the issue's own repository on the linked issue, so a pull request in one repository that closes an
 * issue in another still yields that other issue's identity; this is what makes cross-repository families possible.
 * @param issue - issue linked to a pull request.
 * @returns the issue's identity.
 */
export function issueKeyOf(issue: ChangeRequestIssue): IssueKey {
  return {
    host: issue.repository.host.toLowerCase(),
    owner: issue.repository.owner,
    name: issue.repository.name,
    number: issue.number,
  }
}

/**
 * Render an issue identity, for keys and for logs.
 * @param key - the issue's identity.
 * @returns `host/owner/name#number`.
 */
export function issueKeyString(key: IssueKey): string {
  return `${key.host}/${key.owner}/${key.name}#${key.number}`
}

/** One pull request of a family, as the family groups it. */
export interface FamilyMember {
  /** Canonical identity of the pull request. */
  readonly key: ChangeRequestKey
  /** The pull request's reference. */
  readonly ref: ChangeRequestRef
  /** Web page of the pull request. */
  readonly url: string
  /** Title as the author wrote it. */
  readonly title: string
  /** Lifecycle state. */
  readonly state: ChangeRequestSnapshot['state']
  /** Whether every check on its head commit succeeded. */
  readonly checksRollup: ChangeRequestSnapshot['checksRollup']
}

/** The pull requests of one delivery, joined by the issues they share. */
export interface DeliveryFamily {
  /** Issues that more than one of the grouped pull requests name, in first-seen order. */
  readonly issues: readonly IssueKey[]
  /** Pull requests, ordered by repository and then number, so the grouping is stable. */
  readonly members: readonly FamilyMember[]
  /** Whether every member is merged, which is when the delivery is complete. */
  readonly complete: boolean
  /** Whether the pull requests span more than one repository, which is what makes the family joint. */
  readonly crossRepository: boolean
}

/** A status read result the family grouping can use. */
export interface FamilyInput {
  /** The pull request the result belongs to. */
  readonly ref: ChangeRequestRef
  /** Its snapshot, or why it could not be read. */
  readonly result: ChangeRequestSnapshot | ForgeFailure
}

/**
 * Group pull requests into delivery families by the issues they share.
 *
 * Two pull requests belong to one family when they name at least one issue in common; the relation is transitive, so
 * pull requests joined through a chain of shared issues form one family. A pull request is a member of exactly one
 * family, and a pull request sharing no issue with another forms a family of one, which {@link DeliveryFamily.issues}
 * leaves empty because a shared issue is what defines the grouping.
 * @param inputs - status results to group, one per pull request.
 * @returns families ordered by their first member's repository and number; a pull request that could not be read is
 *   left out, since it names no issue.
 */
export function familiesOf(inputs: readonly FamilyInput[]): readonly DeliveryFamily[] {
  const read: { readonly ref: ChangeRequestRef; readonly snapshot: ChangeRequestSnapshot }[] = []
  for (const input of inputs) {
    if ('code' in input.result) continue
    read.push({ ref: input.ref, snapshot: input.result })
  }
  const issuesByMember = new Map<string, readonly IssueKey[]>()
  for (const member of read) {
    issuesByMember.set(keyOf(member.ref), uniqueIssues(member.snapshot.closingIssues.map(issueKeyOf)))
  }

  // Union-find over pull requests, joined by every shared issue.
  const parent = new Map<string, string>()
  const find = (node: string): string => {
    let current = node
    while (parent.get(current) !== undefined && parent.get(current) !== current) current = parent.get(current) as string
    return current
  }
  const union = (left: string, right: string): void => {
    const a = find(left)
    const b = find(right)
    if (a !== b) parent.set(a < b ? b : a, a < b ? a : b)
  }
  const firstOwner = new Map<string, string>()
  for (const member of read) {
    const key = keyOf(member.ref)
    parent.set(key, key)
    for (const issue of issuesByMember.get(key) ?? []) {
      const rendered = issueKeyString(issue)
      const owner = firstOwner.get(rendered)
      if (owner === undefined) firstOwner.set(rendered, key)
      else union(owner, key)
    }
  }

  const groups = new Map<string, { ref: ChangeRequestRef; snapshot: ChangeRequestSnapshot }[]>()
  for (const member of read) {
    const root = find(keyOf(member.ref))
    groups.set(root, [...groups.get(root) ?? [], member])
  }

  const issuesIn = (members: readonly { readonly snapshot: ChangeRequestSnapshot }[]): IssueKey[] => {
    if (members.length < 2) return []
    const counts = new Map<string, { key: IssueKey; count: number }>()
    for (const member of members) {
      for (const issue of uniqueIssues(member.snapshot.closingIssues.map(issueKeyOf))) {
        const rendered = issueKeyString(issue)
        const seen = counts.get(rendered)
        counts.set(rendered, { key: issue, count: (seen?.count ?? 0) + 1 })
      }
    }
    return [...counts.values()].filter(entry => entry.count > 1).map(entry => entry.key)
  }

  const families = [...groups.values()].map(members => {
    const ordered = [...members].sort((left, right) => compareRefs(left.ref, right.ref))
    const repositories = new Set(ordered.map(member => `${member.ref.repository.owner}/${member.ref.repository.name}`))
    return {
      issues: issuesIn(ordered),
      members: ordered.map(member => ({
        key: changeRequestKey(member.ref),
        ref: member.ref,
        url: member.snapshot.url,
        title: member.snapshot.title,
        state: member.snapshot.state,
        checksRollup: member.snapshot.checksRollup,
      })),
      complete: ordered.every(member => member.snapshot.state === 'merged'),
      crossRepository: repositories.size > 1,
    } satisfies DeliveryFamily
  })
  return families.sort((left, right) => {
    const a = left.members[0]
    const b = right.members[0]
    return a === undefined || b === undefined ? 0 : compareRefs(a.ref, b.ref)
  })
}

/** Order pull requests by repository, then number. */
function compareRefs(left: ChangeRequestRef, right: ChangeRequestRef): number {
  const a = `${left.repository.owner}/${left.repository.name}#${String(left.number).padStart(12, '0')}`
  const b = `${right.repository.owner}/${right.repository.name}#${String(right.number).padStart(12, '0')}`
  return a < b ? -1 : a > b ? 1 : 0
}

/** A stable key for a pull request reference. */
function keyOf(ref: ChangeRequestRef): string {
  return `${ref.repository.host}/${ref.repository.owner}/${ref.repository.name}#${ref.number}`
}

/**
 * Drop issues repeated within one pull request, which a body may name twice.
 * @param issues - the issues a pull request names, in host order.
 * @returns the issues without repeats.
 */
function uniqueIssues(issues: readonly IssueKey[]): readonly IssueKey[] {
  const seen = new Map<string, IssueKey>()
  for (const issue of issues) seen.set(issueKeyString(issue), issue)
  return [...seen.values()]
}

