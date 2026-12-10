/**
 * Which providers a directory uses: `denyFloatingProviderVersion` asks for a
 * version of those only. Terraform installs one, pinned or not, for a resource, a
 * data source, an import and a `provider` block (v1.9.8,
 * `addProviderRequirements`). What else is read here shows as well that one is
 * in use.
 */
import type { Hcl2JsonRoot } from './normalize'

const entriesOf = (o: unknown): [string, unknown][] =>
  o && typeof o === 'object' ? Object.entries(o) : []

const listOf = (o: unknown): Record<string, unknown>[] =>
  Array.isArray(o) ? o.filter((b) => b && typeof b === 'object') : []

/** The blocks of `{ <label>: [block, …] }`. */
const labelled = (o: unknown): Record<string, unknown>[] =>
  entriesOf(o).flatMap(([, blocks]) => listOf(blocks))

/** The first name of a reference: `aws` of `${aws.dr}`, `"aws.dr"` or
 *  `${aws.by_region[each.key]}`. None if it is no text, which Terraform
 *  refuses. */
const firstName = (ref: unknown): string[] => {
  if (typeof ref !== 'string') return []
  const [, name] = /^(?:\$\{\s*)?([\w-]+)/.exec(ref) ?? []
  return name ? [name] : []
}

/** `aws` of `aws_s3_bucket`, as Terraform reads a type. */
const ofType = (type: string): string => type.split('_', 1)[0] ?? type

/** The one of the resource at an address. One in a module is the module's. */
const ofAddress = (address: unknown): string[] =>
  firstName(address)
    .filter((type) => type !== 'module')
    .map(ofType)

/** `<namespace>/<name>/<provider>`, maybe after the host of a registry. On the
 *  hosts left out here, that is a folder of a repository. (GitLab has one.) */
const REGISTRY =
  /^(?!(?:github\.com|bitbucket\.org)\/)(?:[\w-]+(?:\.[\w-]+)+(?::\d+)?\/)?[\w-]+\/[\w-]+\/([a-z0-9]+)$/

/**
 * The providers that the address of a module names, for one that is not local,
 * so not followed: the last part in a registry, and what most repositories are
 * called, `terraform-<provider>-<name>`. The module can use others too.
 */
function namedBy(source: unknown): string[] {
  if (typeof source !== 'string' || source.startsWith('.')) return []
  const [address = ''] = source.split('?', 1)
  const named = address.matchAll(/(?:^|[/:])terraform-([a-z0-9]+)(?![a-z0-9])/g)
  const registry = REGISTRY.exec(address.split('//', 1)[0] ?? '')
  return [...named, ...(registry ? [registry] : [])].flatMap(
    ([, provider]) => provider ?? [],
  )
}

/**
 * The providers that the files of a directory use, by the name they have there.
 * One with another name than the type says (`provider = google-beta` on a
 * `google_…`) gives both: the type is still the one a rule is about.
 */
export const providersIn = (
  files: readonly { readonly parsed: Hcl2JsonRoot }[],
): ReadonlySet<string> => new Set(files.flatMap((f) => inFile(f.parsed)))

function inFile(parsed: Hcl2JsonRoot): string[] {
  const file = parsed as Record<string, unknown>
  const typed = [
    file.resource,
    file.data,
    file.ephemeral,
    file.action,
    ...labelled(file.check).map((check) => check.data),
  ].flatMap(entriesOf)
  return [
    ...entriesOf(file.provider).map(([name]) => name),
    ...typed.flatMap(([type, byName]) => [
      ofType(type),
      ...labelled(byName).flatMap((block) => firstName(block.provider)),
    ]),
    ...listOf(file.import).flatMap((block) => [
      ...ofAddress(block.to),
      ...firstName(block.provider),
    ]),
    ...listOf(file.removed).flatMap((block) => ofAddress(block.from)),
    ...labelled(file.module).flatMap((call) => [
      ...namedBy(call.source),
      ...entriesOf(call.providers).flatMap(([, ref]) => firstName(ref)),
    ]),
  ]
}
