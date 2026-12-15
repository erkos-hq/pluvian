/**
 * How the access control lists of a Cloud Storage bucket name a member (the
 * `entity` of the JSON API). IAM has another spelling for the same one, and a
 * rule can deny either. What the rule denies is put in the spelling of a list,
 * not the other way round: `user-x` is `user:x` or `serviceAccount:x` in IAM,
 * and a finding then has the text that is in the file.
 */
import { GcpResource, type AnyResource } from '../vocabulary'

const LISTS: ReadonlySet<AnyResource> = new Set<AnyResource>([
  GcpResource.StorageBucketAccessControl,
  GcpResource.StorageBucketAcl,
  GcpResource.StorageDefaultObjectAcl,
])

/** A name that does not say whose it is: `start`, and an ID or a number. */
interface Opaque {
  readonly start: string
  /** Whether a text, also an empty one, can be a part of what comes after it. */
  readonly rest: (text: string) => boolean
}

/** A denied member, as a list names it. */
export interface Entity {
  readonly member: string
  readonly text: string
  /** The other names it may have in a list. */
  readonly opaque: readonly Opaque[]
}

const isNumber = (text: string): boolean => /^\d*$/.test(text)
/** An email has an `@`. A name with none is an ID. */
const isId = (text: string): boolean => !text.includes('@')

const USER: Opaque = { start: 'user-', rest: isId }
/** The teams of a project are groups with an ID too. */
const GROUP: Opaque = { start: 'group-', rest: isId }

/** How a list names the members of one kind. */
interface Kind {
  /** Before the email, the domain or the project's ID that IAM has too. */
  readonly start: string
  readonly opaque: readonly Opaque[]
}

/** By what IAM has before the first `:`. */
const KINDS: ReadonlyMap<string, Kind> = new Map<string, Kind>([
  ['user', { start: USER.start, opaque: [USER] }],
  ['serviceAccount', { start: USER.start, opaque: [USER] }],
  ['group', { start: GROUP.start, opaque: [GROUP] }],
  ['domain', { start: 'domain-', opaque: [] }],
  ...(['Owner', 'Editor', 'Viewer'] as const).map((team) => {
    // A list can have the number of a project; the form of IAM has its ID only.
    const start = `project-${team.toLowerCase()}s-`
    const opaque = [{ start, rest: isNumber }, GROUP]
    return [`project${team}`, { start, opaque }] as const
  }),
])

/** These members as a list names them, if `type` is such a list. */
export function entitiesOf(
  type: AnyResource,
  members: readonly string[],
): Entity[] {
  if (!LISTS.has(type)) return []
  // A spec is loaded without its types, so a denied value may be no text.
  return members.map(String).flatMap((member) => {
    const colon = member.indexOf(':')
    const kind = KINDS.get(member.slice(0, Math.max(colon, 0)))
    if (!kind) return []
    const { start, opaque } = kind
    return [{ member, text: start + member.slice(colon + 1), opaque }]
  })
}

/** Whether a name in a list, not the `text` of `entity`, may be of the same one. */
export const mayName = (entity: Entity, name: string): boolean =>
  entity.opaque.some(
    ({ start, rest }) =>
      name.startsWith(start) &&
      name.length > start.length &&
      rest(name.slice(start.length)),
  )

/** The same for a name of which only the two ends are known. */
export const mayNameInPart = (
  entity: Entity,
  { prefix, suffix }: { prefix: string; suffix: string },
): boolean =>
  entity.opaque.some(
    ({ start, rest }) =>
      (start.startsWith(prefix) ||
        (prefix.startsWith(start) && rest(prefix.slice(start.length)))) &&
      // What the first end leaves of the start can be in the second: `${…}ners-123`.
      (rest(suffix) ||
        [...start].some(
          (_, at) =>
            at >= prefix.length &&
            suffix.startsWith(start.slice(at)) &&
            rest(suffix.slice(start.length - at)),
        )),
  )
