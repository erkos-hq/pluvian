/**
 * What a resource made as a copy of another can take from it. Left out, such
 * an attribute can have the source's value, not the provider's default, and the
 * source may be anywhere: neither a violation nor a pass is known.
 */
import type { NormalizedResource } from '../hcl/model'
import {
  GcpAttribute,
  GcpResource,
  type AnyAttribute,
  type AnyResource,
} from '../vocabulary'

interface CopiedAttribute {
  readonly type: AnyResource
  readonly attr: AnyAttribute
  /** The blocks that make the resource a copy. */
  readonly by: readonly string[]
  /** The block it is in. Written without it, the provider's default holds. */
  readonly block: string
  readonly reason: string
}

const COPIED: readonly CopiedAttribute[] = [
  {
    type: GcpResource.SqlDatabaseInstance,
    attr: GcpAttribute.Ipv4Enabled,
    by: ['clone', 'point_in_time_restore_context'],
    block: 'settings.ip_configuration',
    reason: 'a clone or a point-in-time restore can take it from its source',
  },
]

/**
 * Why the value of `attr`, which `r` leaves out, may be the source's, or
 * undefined if it is not. A block that may not be there (`conditionalBlocks`)
 * is enough to make `r` a copy. It is not enough to give the default, and
 * neither is a block inside it.
 */
export function copiedReason(
  r: NormalizedResource,
  attr: AnyAttribute,
): string | undefined {
  const blocks = r.blocks ?? []
  const maybe = r.conditionalBlocks ?? []
  const copied = COPIED.find(
    (c) =>
      c.type === r.type &&
      c.attr === attr &&
      c.by.some((b) => blocks.includes(b) || maybe.includes(b)) &&
      !(
        blocks.includes(c.block) &&
        !maybe.some((b) => c.block.startsWith(`${b}.`))
      ),
  )
  return copied && `${attr} is left out: ${copied.reason}`
}
