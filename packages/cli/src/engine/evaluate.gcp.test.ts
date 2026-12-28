import { describe, it, expect } from 'vitest'
import { evaluate } from './evaluate'
import { NormalizedResource, NormalizedValue, ListInfo } from '../hcl/model'
import { GcpResource, IamMember } from '../vocabulary'
import { cisGcp } from '../presets/cis-gcp'

/**
 * Engine contract for the v1.9 GCP niche rules (ROADMAP #6):
 * Cloud Audit Logs config presence, GKE Shielded Nodes, BigQuery public
 * access. Each reuses an existing condition (`requireResource` /
 * `mustBeTrue` / `denyValue`) — the BigQuery multi-block case adds
 * list-awareness to `denyValue`. These tests import the `cisGcp` preset,
 * find each rule by id, and confirm it fires (violate) / passes on
 * hand-built NormalizedResources.
 */

const res = (
  type: GcpResource,
  name: string,
  attributes: Record<string, NormalizedValue> = {},
  lists: Record<string, ListInfo> = {},
): NormalizedResource => ({
  type,
  name,
  file: 'main.tf',
  line: 1,
  ingress: [],
  tags: { kind: 'resolved', keys: [] },
  attributes,
  lists,
})

const lit = (v: string | number | boolean): NormalizedValue => ({
  kind: 'literal',
  value: v,
})

const ruleById = (id: string) =>
  cisGcp.find((r) => {
    const v = r.validate(0)
    return v.ok && v.value.id === id
  })!

const run = (ruleId: string, resources: NormalizedResource[]) => {
  const builder = ruleById(ruleId)
  const validated = builder.validate(0)
  if (!validated.ok) throw new Error('rule did not validate')
  return evaluate([validated.value], resources)
}

describe('evaluate — cisGcp v1.9 niche rules (ROADMAP #6)', () => {
  describe('require-audit-config (project-level presence)', () => {
    it('passes when a google_project_iam_audit_config exists', () => {
      const r = run('require-audit-config', [
        res(GcpResource.ProjectIamAuditConfig, 'audit'),
      ])
      expect(r.violations).toHaveLength(0)
      expect(r.passed).toBe(1)
    })
    it('violates when no audit config exists (absent)', () => {
      const r = run('require-audit-config', [
        res(GcpResource.StorageBucket, 'b'),
      ])
      expect(r.violations).toHaveLength(1)
      expect(r.violations[0]?.resource).toBe(GcpResource.ProjectIamAuditConfig)
    })
  })

  describe('gke-shielded-nodes', () => {
    it('passes a cluster with enable_shielded_nodes = true', () => {
      const r = run('gke-shielded-nodes', [
        res(GcpResource.ContainerCluster, 'c', {
          enable_shielded_nodes: lit(true),
        }),
      ])
      expect(r.violations).toHaveLength(0)
      expect(r.passed).toBe(1)
    })
    it('flags a cluster that leaves enable_shielded_nodes out (its default differs across provider versions)', () => {
      const r = run('gke-shielded-nodes', [
        res(GcpResource.ContainerCluster, 'c', {}),
      ])
      expect(r.violations).toHaveLength(1)
    })
    it('flags a cluster that explicitly disables shielded nodes', () => {
      const r = run('gke-shielded-nodes', [
        res(GcpResource.ContainerCluster, 'c', {
          enable_shielded_nodes: lit(false),
        }),
      ])
      expect(r.violations).toHaveLength(1)
    })
  })

  // Google always has both features on there, and does not let anyone turn them off
  // (docs.cloud.google.com/kubernetes-engine/docs/resources/autopilot-standard-feature-comparison).
  // The provider even refuses `enable_shielded_nodes` beside `enable_autopilot`.
  describe.each([
    ['gke-workload-identity', 'missing workload_identity_config block'],
    ['gke-shielded-nodes', 'must be true: enable_shielded_nodes'],
  ])('%s and an Autopilot cluster', (id, broken) => {
    const cluster = (enable_autopilot?: NormalizedValue) =>
      res(GcpResource.ContainerCluster, 'c', {
        ...(enable_autopilot && { enable_autopilot }),
      })
    it('does not apply to one', () => {
      expect(run(id, [cluster(lit(true))])).toMatchObject({
        violations: [],
        couldNotEvaluate: [],
        passed: 0,
      })
    })
    it('flags a Standard cluster', () => {
      for (const standard of [cluster(), cluster(lit(false))]) {
        const r = run(id, [standard])
        expect(r.violations.map((v) => v.detail)).toEqual([broken])
        expect(r.couldNotEvaluate).toEqual([])
      }
    })
    it('is could-not-evaluate where that is not known, and says why', () => {
      const r = run(id, [
        cluster({
          kind: 'unresolved',
          expr: '${var.autopilot}',
          because: 'var.autopilot has no value in the project',
        }),
      ])
      expect(r.violations).toEqual([])
      expect(r.couldNotEvaluate).toMatchObject([
        {
          reason: 'enable_autopilot is not known',
          detail: `the value of enable_autopilot is not known: var.autopilot has no value in the project. If enable_autopilot is not true: ${broken}`,
        },
      ])
    })
  })

  it('says only that enable_autopilot is not known, where nothing says why', () => {
    const r = run('gke-shielded-nodes', [
      res(GcpResource.ContainerCluster, 'c', {
        enable_autopilot: { kind: 'unresolved', expr: '${var.autopilot}' },
      }),
    ])
    expect(r.couldNotEvaluate.map((c) => c.detail)).toEqual([
      'the value of enable_autopilot is not known. If enable_autopilot is not true: must be true: enable_shielded_nodes',
    ])
  })

  // Google does not list them among what Autopilot always has on.
  it('the other GKE rules apply to an Autopilot cluster too', () => {
    const gke = cisGcp
      .map((b, i) => b.validate(i))
      .flatMap((r) => (r.ok ? [r.value] : []))
      .filter(
        (r) =>
          r.target.kind === 'resource' &&
          r.target.types.includes(GcpResource.ContainerCluster),
      )
    expect(gke).toHaveLength(4)
    const r = evaluate(gke, [
      res(GcpResource.ContainerCluster, 'c', {
        enable_autopilot: lit(true),
        enable_legacy_abac: lit(true),
      }),
    ])
    expect(r.violations.map((v) => v.message)).toEqual([
      'GKE clusters must use private nodes',
      'GKE clusters must disable legacy ABAC',
    ])
  })

  describe('bigquery-no-public-access', () => {
    it('flags a standalone dataset access granting allAuthenticatedUsers', () => {
      const r = run('bigquery-no-public-access', [
        res(GcpResource.BigqueryDatasetAccess, 'public', {
          special_group: lit(IamMember.AllAuthenticatedUsers),
        }),
      ])
      expect(r.violations).toHaveLength(1)
    })
    it('passes a standalone access granting a specific user', () => {
      const r = run('bigquery-no-public-access', [
        res(GcpResource.BigqueryDatasetAccess, 'owner', {
          user_email: lit('owner@example.com'),
        }),
      ])
      expect(r.violations).toHaveLength(0)
    })
    it('flags a dataset with an inline access block granting allAuthenticatedUsers', () => {
      // Single inline block → flattened to a scalar `access.special_group`
      // attribute; denyValue fires on it.
      const r = run('bigquery-no-public-access', [
        res(GcpResource.BigqueryDataset, 'ds', {
          'access.special_group': lit(IamMember.AllAuthenticatedUsers),
        }),
      ])
      expect(r.violations).toHaveLength(1)
    })
    it('flags a multi-block dataset whose PUBLIC grant is in a later block', () => {
      // Repeated `access {}` blocks: each block uses a different field, so
      // each flattened key is a scalar — the public `access.special_group`
      // (from the 2nd block) is now captured (was dropped when the flattener
      // took only v[0]).
      const r = run('bigquery-no-public-access', [
        res(GcpResource.BigqueryDataset, 'ds', {
          'access.user_by_email': lit('owner@example.com'),
          'access.special_group': lit(IamMember.AllAuthenticatedUsers),
        }),
      ])
      expect(r.violations).toHaveLength(1)
    })
    it('flags a multi-block dataset where special_group recurs (list-aware denyValue)', () => {
      // special_group appears in TWO blocks; the flattener aggregates them
      // into `lists.access.special_group`. denyValue must inspect list items
      // and fire if ANY matches the denylist (the public grant).
      const r = run('bigquery-no-public-access', [
        res(
          GcpResource.BigqueryDataset,
          'ds',
          {},
          {
            'access.special_group': {
              kind: 'resolved',
              items: [
                { kind: 'literal', value: 'projectOwners' },
                { kind: 'literal', value: IamMember.AllAuthenticatedUsers },
              ],
            },
          },
        ),
      ])
      expect(r.violations).toHaveLength(1)
    })
    it('passes a multi-block dataset whose recurring special_group is never public', () => {
      const r = run('bigquery-no-public-access', [
        res(
          GcpResource.BigqueryDataset,
          'ds',
          {},
          {
            'access.special_group': {
              kind: 'resolved',
              items: [
                { kind: 'literal', value: 'projectOwners' },
                { kind: 'literal', value: 'projectReaders' },
              ],
            },
          },
        ),
      ])
      expect(r.violations).toHaveLength(0)
      expect(r.couldNotEvaluate).toHaveLength(0)
    })
    it('degrades to could-not-evaluate when a list item is unresolved', () => {
      const r = run('bigquery-no-public-access', [
        res(
          GcpResource.BigqueryDataset,
          'ds',
          {},
          {
            'access.special_group': {
              kind: 'resolved',
              items: [
                { kind: 'literal', value: 'projectOwners' },
                { kind: 'unresolved', expr: '${var.grp}' },
              ],
            },
          },
        ),
      ])
      expect(r.violations).toHaveLength(0)
      expect(r.couldNotEvaluate).toHaveLength(1)
    })
  })
})
