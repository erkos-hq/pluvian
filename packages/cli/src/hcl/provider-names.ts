/**
 * The names of provider configurations: the `alias` of a provider block, and
 * where a file refers to one, in the `provider` of a resource or the `providers`
 * of a module call. Terraform reads names there, not text: `aws . west`, the same
 * with a comment in it, and `"aws . west"` are all the configuration `aws.west`.
 * They are written in that one form right after parsing, once for each file, so
 * that all that looks a configuration up by its name finds it: its region, its
 * default tags, its alias.
 */
import { matchBracket, partOf, readCode } from './expression'
import type { Hcl2JsonRoot } from './normalize'
import { namingProviders } from './providers'

/** What hcl2json gives for an expression, without the `${…}` around it. */
const codeOf = (written: string) => {
  const read = readCode(
    written.startsWith('${') ? written.slice(2, -1) : written,
  )
  return read && partOf(read, 0)
}

/** `aws`, or `aws.west`, which can have a key as in `aws.west.0`. */
const NAME =
  /^([\p{ID_Continue}-]+)(?:\s*\.\s*([\p{ID_Continue}-]+)(\s*\.\s*\d+)?)?$/u

/**
 * The name of the configuration that a reference is to (`aws.west`, `aws`), as
 * hcl2json gives it: with `${…}` around it, or without in quotes and for a name
 * in `providers`. Undefined for what is none to Terraform, as `(aws.west)` and
 * `aws["west"]` are.
 *
 * In OpenTofu a configuration with `for_each` has instances, and a reference
 * ends with the key of one: `aws.west["a"]`, or `aws.west.0`. All of them come
 * from one block, so the name is that of the block. What the block takes from
 * its key is `each.key` there, which has no value, so it is not known.
 */
export function providerName(written: string): string | undefined {
  const read = codeOf(written)
  if (!read) return undefined
  const open = read.mask.indexOf('[')
  const key = open === -1 ? undefined : partOf(read, open).mask
  const [, provider, alias, number] =
    NAME.exec(partOf(read, 0, open === -1 ? undefined : open).code) ?? []
  if (alias === undefined) return key === undefined ? provider : undefined
  const isOneKey =
    key === undefined ||
    (number === undefined && matchBracket(key, 0) === key.length - 1)
  return isOneKey ? `${provider}.${alias}` : undefined
}

/** One name in quotes, with nothing but parentheses around it. */
const QUOTED_NAME = /^[(\s]*"([\p{ID_Continue}-]+)"[)\s]*$/u

/**
 * The alias of a provider block: `west` for `("west")` too. Undefined for any
 * other expression.
 */
function aliasName(written: string): string | undefined {
  const read = codeOf(written)
  return read ? QUOTED_NAME.exec(read.code)?.[1] : undefined
}

/**
 * What hcl2json gives for a file, with the names of provider configurations in
 * one form. Changes it in place: nothing else has it yet. `textOf` is for a file
 * that hcl2json did not read: what it would have made of the text of a name.
 */
export function withProviderNames(
  root: Hcl2JsonRoot,
  textOf: (text: string) => string = (text) => text,
): Hcl2JsonRoot {
  const named = (written: unknown, nameIn = providerName): unknown => {
    if (typeof written !== 'string') return written
    const text = textOf(written)
    return nameIn(text) ?? text
  }
  const { configurations, references, calls } = namingProviders(root)
  for (const block of configurations)
    if ('alias' in block) block.alias = named(block.alias, aliasName)
  for (const block of references)
    if ('provider' in block) block.provider = named(block.provider)
  for (const call of calls) {
    const given = call.providers
    if (given && typeof given === 'object' && !Array.isArray(given))
      call.providers = Object.fromEntries(
        Object.entries(given).map(([name, ref]) => [named(name), named(ref)]),
      )
  }
  return root
}
