import type {
  ListInfo,
  NormalizedResource,
  NormalizedValue,
} from '../hcl/model'
import { NOT_KNOWN } from './reasons'

type Values = Pick<NormalizedResource, 'attributes' | 'lists'>

const itemsOf = (list: ListInfo | undefined): readonly NormalizedValue[] =>
  list?.kind === 'unresolved' ? [NOT_KNOWN] : (list?.items ?? [])

/** The values of an attribute: one, or each item of a list. An attribute that more
 *  than one block has is a list of what they have. */
export function valuesAt(r: Values, via: string): readonly NormalizedValue[] {
  const one = r.attributes[via]
  const items = itemsOf(r.lists?.[via])
  return one ? [one, ...items] : items
}

/** Those of all attributes. Real Terraform routes multi-value refs through lists
 *  (vpc_security_group_ids, network_interface_ids). */
export function* attributeValues(
  r: Values,
): Generator<[via: string, value: NormalizedValue]> {
  yield* Object.entries(r.attributes)
  for (const [via, list] of Object.entries(r.lists ?? {}))
    for (const item of itemsOf(list)) yield [via, item]
}
