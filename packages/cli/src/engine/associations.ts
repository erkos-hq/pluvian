/**
 * Which resources a resource of another type names in one of its attributes: the
 * bucket that an encryption configuration is for, the role that an inline policy is
 * of. `.mustHaveAssociated()` and `.denyIfAssociated()` ask it.
 *
 * The value of the attribute is read as an expression (`resourcesNamed`), as the
 * graph rules read theirs (doc 10, "What a value names"). What it is for certain is
 * a link, and what it may be is one that there may be. A value that does not say
 * what it is can be any resource of the project.
 */
import {
  address,
  type NormalizedResource,
  type NormalizedValue,
} from '../hcl/model'
import { resourcesNamed } from '../hcl/resources-named'
import { put } from './graph-walk'
import { placesOf, scopeKey } from './graph'
import { addTo, inWords, reasonOf, whetherThere } from './reasons'
import { valuesAt } from './values'

/** Whether a resource is named. `label`: by a text that is its name in the
 *  Terraform files, and not by a reference. */
type Link =
  | { readonly kind: 'certain'; readonly by: 'reference' | 'label' }
  | {
      readonly kind: 'possible'
      readonly reason: string
      readonly detail?: string
    }
  | { readonly kind: 'none' }

export interface Associations {
  /** Whether a resource of `childType` names `r` in its `via`. */
  linkTo(r: NormalizedResource, childType: string, via: string): Link
}

/** What one text says of the resources of the project. */
interface Said {
  /** Those that it names, with whether it is that one for certain. */
  readonly links: readonly (readonly [name: string, certain: boolean])[]
  /** The labels that it can be. */
  readonly labels: readonly string[]
  /** As in the index, below. */
  readonly any: boolean
  readonly nameOf: ReadonlySet<string>
  readonly types: ReadonlySet<string>
}

/** What all resources of one type say in one attribute. A resource is here by its
 *  module instance (`scopeKey`), with its address or its label. */
interface Index {
  readonly certain: Set<string>
  /** By a text that is a label. A label can only be meant in its own instance. */
  readonly labels: Set<string>
  readonly labelsAnywhere: Set<string>
  /** With why it is not certain. */
  readonly possible: Map<string, Set<string>>
  /** Why a value can be any resource, of each type. */
  readonly any: Set<string>
  /** The same for a value that is the name of a resource by an attribute that others
   *  have too, by the type of that one: `aws_s3_bucket_acl.x.bucket` is a bucket. */
  readonly nameOf: Map<string, Set<string>>
  /** Which types of resource a value is one of. */
  readonly types: Map<string, Set<string>>
  /** Why a value can be any resource of a type, for each one that a rule asked
   *  about: `''` if none can. */
  readonly asked: Map<string, string>
}

function whyAny(index: Index, type: string): string {
  const had =
    index.asked.get(type) ??
    inWords([
      ...index.any,
      ...[...index.nameOf].flatMap(([of, why]) =>
        of === type ? [] : [...why],
      ),
      ...[...index.types].flatMap(([of, why]) =>
        mayHaveNameOf(of, type) ? [...why] : [],
      ),
    ])
  index.asked.set(type, had)
  return had
}

const providerOf = (type: string): string => type.slice(0, type.indexOf('_'))

/** Whether the `id` of a resource can be the name of one of another type: that of a
 *  part of it, as of `aws_s3_bucket_policy` for a bucket, or one that is there to
 *  make names, as `random_pet`. */
const mayHaveNameOf = (other: string, type: string): boolean =>
  other.startsWith(`${type}_`) || providerOf(other) !== providerOf(type)

/** The words of an attribute that is there to name something else: the bucket that
 *  the logs go to, the database that this one is a replica of, a tag. */
const ANOTHER =
  /(?:^|[._])(?:destination|labels|master_instance|parent|peer|replicas|source|tags|target)(?:[._]|$)/

/** Whether an attribute of a resource can have the name of another one of its type.
 *  Most say something of that one: `bucket`, `url`, `master_user_secret.secret_arn`. */
const mayNameAnother = (attribute: string | undefined): boolean =>
  attribute === undefined || ANOTHER.test(attribute)

/** A text with a directive, `%{ if … }`, is one that is not worked out. */
const asExpression = (value: NormalizedValue): NormalizedValue =>
  value.kind === 'literal' && String(value.value).includes('%{')
    ? { kind: 'unresolved', expr: String(value.value) }
    : value

/** Adds one to the few reasons that a map has for a key. */
function because(of: Map<string, Set<string>>, key: string, why: string): void {
  const reasons = of.get(key) ?? new Set()
  of.set(key, reasons)
  addTo(reasons, why)
}

export function associationsOf(
  resources: readonly NormalizedResource[],
): Associations {
  const byType = new Map<string, NormalizedResource[]>()
  for (const r of resources) put(byType, r.type, r)
  // A long text can name thousands that are not there, in each instance of its
  // module: they are left out once for the text.
  const names = new Set(resources.map(address))
  const labels = new Set(resources.map((r) => r.name))
  const declared = new Set(resources.map((r) => scopeKey(r.file, address(r))))
  /** Each text is the same in each instance of its module: it is read once. */
  const said = new Map<string, Said>()
  function saidIn(text: string): Said {
    const { sure, maybe, attributeOf, texts, unnamed } = resourcesNamed(text)
    const isName = (name: string): boolean =>
      !attributeOf.has(name) || !mayNameAnother(attributeOf.get(name))
    const all = [...sure, ...maybe]
    return {
      links: all
        .filter((name) => names.has(name))
        .map((name) => [name, sure.has(name) && isName(name)]),
      labels: [...texts].filter((label) => labels.has(label)),
      any: unnamed || !all.every(isName),
      nameOf: new Set([...attributeOf.keys()].map(typeOf)),
      types: new Set(all.map(typeOf)),
    }
  }

  function indexOf(childType: string, via: string): Index {
    const index: Index = {
      certain: new Set(),
      labels: new Set(),
      labelsAnywhere: new Set(),
      possible: new Map(),
      any: new Set(),
      nameOf: new Map(),
      types: new Map(),
      asked: new Map(),
    }
    for (const child of byType.get(childType) ?? [])
      for (const { value: written, maybe } of valuesAt(child, via)) {
        const value = asExpression(written)
        const whyMaybe = maybe && whetherThere(address(child), maybe)
        if (value.kind === 'literal') {
          const text = value.value
          if (typeof text !== 'string' || !labels.has(text)) continue
          const label = scopeKey(child.file, text)
          if (whyMaybe) because(index.possible, label, whyMaybe)
          else index.labels.add(label)
          index.labelsAnywhere.add(text)
          continue
        }
        const why = reasonOf(address(child), via, value)
        const says = said.get(value.expr) ?? saidIn(value.expr)
        said.set(value.expr, says)
        for (const [name, certain] of says.links)
          for (const place of placesOf(child.file, name, value))
            // Only to keep the index small, as `names`.
            if (!declared.has(place)) continue
            // A whole block names it (`mayBeLeftOut`): not in which attribute.
            else if (!certain || value.given || value.mayBeLeftOut)
              because(index.possible, place, why)
            else if (whyMaybe) because(index.possible, place, whyMaybe)
            else index.certain.add(place)
        for (const label of says.labels) {
          because(index.possible, scopeKey(child.file, label), why)
          index.labelsAnywhere.add(label)
        }
        if (says.any) addTo(index.any, why)
        for (const type of says.nameOf) because(index.nameOf, type, why)
        for (const type of says.types) because(index.types, type, why)
      }
    return index
  }

  /** Only what a rule asks for: each resource that a text names, in each attribute
   *  of each resource, would be too many. */
  const indexes = new Map<string, Index>()
  function indexFor(childType: string, via: string): Index {
    const key = `${childType}|${via}`
    const had = indexes.get(key) ?? indexOf(childType, via)
    indexes.set(key, had)
    return had
  }

  return {
    linkTo(r, childType, via) {
      const index = indexFor(childType, via)
      const own = scopeKey(r.file, address(r))
      const label = scopeKey(r.file, r.name)
      if (index.certain.has(own)) return { kind: 'certain', by: 'reference' }
      if (index.labels.has(label)) return { kind: 'certain', by: 'label' }
      const possible = [own, label].flatMap((key) => [
        ...(index.possible.get(key) ?? []),
      ])
      if (possible.length > 0)
        return {
          kind: 'possible',
          reason: `a resource of type ${childType} may name this one in its ${via} — cannot tell for certain`,
          detail: inWords(possible),
        }
      if (index.labelsAnywhere.has(r.name))
        return {
          kind: 'possible',
          reason: `literal-name association via ${via} is matched only by ${childType} in another module instance or root — cannot tell whether it names this resource`,
        }
      const any = whyAny(index, r.type)
      if (any)
        return {
          kind: 'possible',
          reason: `the ${via} of a resource of type ${childType} is not known — cannot tell whether it names this one`,
          detail: any,
        }
      return { kind: 'none' }
    },
  }
}

const typeOf = (name: string): string => name.slice(0, name.indexOf('.'))
