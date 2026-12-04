/**
 * The preset registry — ONE list shared by the rule-reference generator
 * (`gen-rule-docs.ts`) and the README stats (`readme-stats.ts`), so a ninth
 * preset is added once and both pick it up. Dev/release tooling, NOT shipped.
 */
import { coreSecurity } from '../src/presets/core-security'
import { cisAws } from '../src/presets/cis-aws'
import { cisAzure } from '../src/presets/cis-azure'
import { cisGcp } from '../src/presets/cis-gcp'
import { pciDss } from '../src/presets/pci-dss'
import { soc2 } from '../src/presets/soc2'
import { nist80053 } from '../src/presets/nist-800-53'
import { dataProtection } from '../src/presets/data-protection'
import type { Rule } from '../src/spec/rule'

/** Preset metadata. `description` is the one piece of hand-written content —
 *  presets don't carry a self-description, so the generator annotates them. */
export interface PresetMeta {
  readonly file: string
  readonly title: string
  readonly description: string
  readonly builders: ReadonlyArray<{
    validate(i: number): { ok: boolean; value?: Rule }
  }>
}

export const PRESETS: PresetMeta[] = [
  {
    file: 'core-security',
    title: 'Core Security',
    description:
      'The 80% baseline shared across CIS, PCI DSS, SOC 2, NIST 800-53, and ' +
      'GDPR/LGPD. A composable `Rule[]` — spread alongside a framework pack:\n\n' +
      "```ts\nimport { coreSecurity, pciDss } from '@erkos/pluvian'\n" +
      'export const spec = [...coreSecurity, ...pciDss]\n```\n\n' +
      'Covers network exposure, encryption at rest, IAM least-privilege, ' +
      'audit logging, no hardcoded secrets, required tags, and provisioner ' +
      'denial. Cloud-neutral where possible (AWS-primary; Azure/GCP coverage ' +
      'comes from the per-cloud CIS presets). Each rule carries `.rationale()`.',
    builders: coreSecurity as PresetMeta['builders'],
  },
  {
    file: 'cis-aws',
    title: 'CIS AWS Foundations',
    description:
      'AWS-specific additions on top of `coreSecurity` aligned to the CIS ' +
      'Amazon Web Services Foundations Benchmark. Spread with coreSecurity:\n\n' +
      "```ts\nimport { coreSecurity, cisAws } from '@erkos/pluvian'\n" +
      'export const spec = [...coreSecurity, ...cisAws]\n```',
    builders: cisAws as PresetMeta['builders'],
  },
  {
    file: 'cis-azure',
    title: 'CIS Azure',
    description:
      'Azure-specific additions on top of `coreSecurity` aligned to the CIS ' +
      'Microsoft Azure Foundations. Spread with coreSecurity:\n\n' +
      "```ts\nimport { coreSecurity, cisAzure } from '@erkos/pluvian'\n" +
      'export const spec = [...coreSecurity, ...cisAzure]\n```',
    builders: cisAzure as PresetMeta['builders'],
  },
  {
    file: 'cis-gcp',
    title: 'CIS GCP',
    description:
      'GCP-specific additions on top of `coreSecurity` aligned to the CIS ' +
      'Google Cloud Platform Foundation Benchmark. Spread with coreSecurity:\n\n' +
      "```ts\nimport { coreSecurity, cisGcp } from '@erkos/pluvian'\n" +
      'export const spec = [...coreSecurity, ...cisGcp]\n```',
    builders: cisGcp as PresetMeta['builders'],
  },
  {
    file: 'pci-dss',
    title: 'PCI DSS',
    description:
      'PCI DSS v4.0 additions on top of `coreSecurity`: encrypt ALL resources ' +
      'at rest (not just RDS), all four S3 public-access-block flags, stricter ' +
      'backup retention (≥30 days), encrypted + non-local state, DynamoDB PITR, ' +
      'and no public DB endpoints.',
    builders: pciDss as PresetMeta['builders'],
  },
  {
    file: 'soc2',
    title: 'SOC 2',
    description: 'SOC 2 Trust Services additions on top of `coreSecurity`.',
    builders: soc2 as PresetMeta['builders'],
  },
  {
    file: 'nist-800-53',
    title: 'NIST 800-53',
    description: 'NIST SP 800-53 additions on top of `coreSecurity`.',
    builders: nist80053 as PresetMeta['builders'],
  },
  {
    file: 'data-protection',
    title: 'Data Protection',
    description:
      'Data-protection additions on top of `coreSecurity` (encryption + ' +
      'retention breadth beyond the core baseline).',
    builders: dataProtection as PresetMeta['builders'],
  },
]

/** Validate every builder in a preset into a normalized Rule[]. */
export function rulesOf(p: PresetMeta): Rule[] {
  const out: Rule[] = []
  p.builders.forEach((b, i) => {
    const v = b.validate(i)
    if (v.ok && v.value) out.push(v.value)
  })
  return out
}
