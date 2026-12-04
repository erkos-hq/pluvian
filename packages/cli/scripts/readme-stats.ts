/**
 * The README's headline numbers, computed from the code (dev/release tool — NOT
 * shipped). `gen-rule-docs.ts` writes them between the stats markers of
 * `README.md` and `packages/cli/README.md`; `check-docs` (CI) fails if the
 * committed files differ from what it writes; `tests/docs/readme-stats.test.ts`
 * (run by `npm run test:integration` and `coverage`, not by `npm test`) fails
 * on the same drift. Version and test counts are deliberately NOT here: they
 * were the first numbers to rot.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import * as ts from 'typescript'
import { PRESETS, rulesOf } from './presets'
import {
  AwsResource,
  AzureResource,
  DataResource,
  GcpResource,
} from '../src/vocabulary'

export interface Stats {
  readonly rules: number
  readonly presets: number
  readonly conditions: number
  readonly resourceTypes: number
}

export const STATS_START = '<!-- stats:start -->'
export const STATS_END = '<!-- stats:end -->'

/**
 * Members of a union type alias — read from the source with the TypeScript
 * parser, so the `Condition` union in `spec/rule.ts` stays the one catalog
 * (a regex over `kind:` would also count every nested object type).
 *
 * The count is the number of top-level members, and it is only the number of
 * conditions while each member is ONE object type. Anything else (a
 * parenthesised group, a reference to another union, an intersection) would be
 * counted as one whatever it hides, so it throws instead of understating.
 */
export function countUnionMembers(source: string, typeName: string): number {
  const file = ts.createSourceFile(
    'catalog.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
  )
  let members: readonly ts.TypeNode[] | undefined
  file.forEachChild((node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === typeName) {
      members = ts.isUnionTypeNode(node.type) ? node.type.types : [node.type]
    }
  })
  if (members === undefined) {
    throw new Error(`type ${typeName} not found in the given source`)
  }
  if (!members.every((m) => ts.isTypeLiteralNode(m))) {
    throw new Error(
      `type ${typeName}: every member must be a plain object type to be counted (found a group, a reference or an intersection)`,
    )
  }
  return members.length
}

/** Rules that validate, across every preset — the same definition the rule reference uses. */
export function countRules(): number {
  return PRESETS.reduce((n, p) => n + rulesOf(p).length, 0)
}

/** Recognized resource/data types: the engine's closed vocabulary (`KNOWN_TYPES` in `hcl/normalize.ts` is built from exactly these enums). */
export function countResourceTypes(): number {
  return new Set<string>([
    ...Object.values(AwsResource),
    ...Object.values(AzureResource),
    ...Object.values(GcpResource),
    ...Object.values(DataResource),
  ]).size
}

export function computeStats(): Stats {
  const ruleSource = readFileSync(
    join(__dirname, '..', 'src', 'spec', 'rule.ts'),
    'utf8',
  )
  return {
    rules: countRules(),
    presets: PRESETS.length,
    conditions: countUnionMembers(ruleSource, 'Condition'),
    resourceTypes: countResourceTypes(),
  }
}

/** One line (it sits inside a blockquote). Resource types round DOWN to the hundred. */
export function formatStats(s: Stats): string {
  const types = `${(Math.floor(s.resourceTypes / 100) * 100).toLocaleString('en-US')}+`
  return (
    `**${s.rules} rules** across ${s.presets} presets · ` +
    `**${s.conditions} rule conditions** · ` +
    `**${types} resource types** recognized (3 clouds)`
  )
}

/** Replace what sits between the stats markers; exactly one well-ordered pair, or throw. */
export function replaceStats(text: string, s: Stats): string {
  const start = text.indexOf(STATS_START)
  const end = text.indexOf(STATS_END)
  const unique =
    start !== -1 &&
    end !== -1 &&
    start === text.lastIndexOf(STATS_START) &&
    end === text.lastIndexOf(STATS_END) &&
    start + STATS_START.length <= end
  if (!unique) {
    throw new Error(
      `README stats block: expected exactly one ${STATS_START} … ${STATS_END} pair, in that order`,
    )
  }
  return (
    text.slice(0, start + STATS_START.length) + formatStats(s) + text.slice(end)
  )
}
