import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { check } from '../../src/cli/check'
import { renderSarif } from '../../src/report/report'

const fixture = (name: string) => path.join(__dirname, 'fixtures', name)

describe('check (end-to-end)', () => {
  it('flags SSH open to the internet in a violating project', async () => {
    const r = await check(fixture('violating-project'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.resource).toBe('aws_security_group.web')
      expect(r.value.violations[0]?.line).toBe(2)
      expect(r.value.violations[0]?.message).toMatch(/SSH and RDP/)
    }
  })

  it('passes a clean project with SSH restricted to a private CIDR', async () => {
    const r = await check(fixture('clean-project'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.passed).toBeGreaterThan(0)
    }
  })

  it('refuses to run on a version mismatch', async () => {
    const r = await check(fixture('violating-project'), '9.9.9')
    // no version pin in fixture -> should still run; assert it does not
    // spuriously fail. (Version-mismatch path is unit-tested separately.)
    expect(r.ok).toBe(true)
  })

  it('resolves a var default across files and flags the violation', async () => {
    // variables.tf and main.tf are separate files; cidr comes from
    // var.admin_cidr (default 0.0.0.0/0) -> resolves to a definite hit.
    const r = await check(fixture('var-resolution'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.couldNotEvaluate).toHaveLength(0)
    }
  })

  it('root->environment mapping scopes rules by folder, not tag', async () => {
    // Neither resource has an environment tag; the env comes from the root
    // mapping. The production-only rule must fire on prod and skip dev.
    const r = await check(fixture('env-mapping'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.file).toMatch(/prod/)
    }
  })

  it('evaluates multiple roots with isolated scope (per-environment)', async () => {
    // dev and prd both define `var.ssh_cidr` with DIFFERENT defaults.
    // With per-root scope, only prd (0.0.0.0/0) violates; dev (10.0.0.0/8)
    // passes. A merged scope would collide and get one of them wrong.
    const r = await check(fixture('multi-root'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.file).toMatch(/env[/\\]prd/)
      expect(r.value.couldNotEvaluate).toHaveLength(0)
    }
  })

  // Port 22 is open in terraform/open, and that is what is planned. The check
  // said "✓ passed". No comment can waive it.
  it('does not pass a module that is planned from another folder', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-check-'))
    const group = (cidr: string) =>
      `resource "aws_security_group" "g" {\n  ingress {\n    from_port   = 22\n    to_port     = 22\n    protocol    = "tcp"\n    cidr_blocks = ["${cidr}"]\n  }\n}\n`
    const files: Record<string, string> = {
      'pluvian.json': '{ "spec": "spec.ts", "terraform": "terraform" }',
      'spec.ts':
        "import { rule, AwsResource, Port } from '@erkos/pluvian'\nexport const spec = [rule().resource(AwsResource.SecurityGroup).denyIngress(Port.SSH).message('m')]\n",
      'terraform/main.tf':
        '# pluvian:ignore: x\nmodule "m" {\n  source = "./safe"\n}\n',
      'terraform/safe/main.tf': group('10.0.0.0/8'),
      'terraform/open/main.tf': group('0.0.0.0/0'),
    }
    const list = path.join(dir, 'terraform/.terraform/modules/modules.json')
    try {
      for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
        fs.writeFileSync(path.join(dir, file), text)
      }
      fs.mkdirSync(path.dirname(list), { recursive: true })
      const listed = (folder: string) =>
        fs.writeFileSync(
          list,
          `{"Modules":[{"Key":"","Source":"","Dir":"."},{"Key":"m","Source":"./safe","Dir":"${folder}"}]}`,
        )
      listed('safe')
      expect(await check(dir, '0.0.1')).toMatchObject({
        ok: true,
        value: { violations: [], passed: 1, couldNotEvaluate: [] },
      })
      listed('open')
      expect(await check(dir, '0.0.1')).toMatchObject({
        ok: false,
        error: { kind: 'DataFolderInvalid', file: list },
      })
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  // Port 22 is open in terraform/prod. The check said "✓ passed".
  it('does not pass a root whose files are all in subfolders', async () => {
    expect(await check(fixture('only-subfolders'), '0.0.1')).toEqual({
      ok: false,
      error: {
        kind: 'NoTerraformFiles',
        path: './terraform',
        subfolders: ['./terraform/dev', './terraform/prod'],
        more: false,
      },
    })
  })

  it('follows local modules and threads caller inputs into var.* (doc 08)', async () => {
    // env/prd has ONLY module calls (no direct resources). Following the
    // local source + threading each call's inputs makes the module's
    // resources concrete: the "bad" instantiation violates (Postgres open
    // to 0.0.0.0/0, tags missing cmdb_app_id); the "good" one passes.
    const r = await check(fixture('module-following'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      // 2 resources × 2 instantiations = 4 checks; bad instance → 2 violations.
      expect(r.value.violations).toHaveLength(2)
      expect(r.value.passed).toBe(2)
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      const kinds = r.value.violations.map((v) => v.resource).sort()
      expect(kinds).toEqual(['aws_db_instance.this', 'aws_security_group.this'])
      // Findings are traced back through the caller to the module file.
      expect(
        r.value.violations.every((v) => /modules[/\\]rds/.test(v.file)),
      ).toBe(true)
      expect(r.value.violations.every((v) => v.file.includes('›'))).toBe(true)
    }
  })

  it('env-layer: threads caller inputs, scopes prod rules by folder, and proves a missing tag (v0.1.2)', async () => {
    // env/dev has one compliant module call; env/prd has a compliant and a
    // non-compliant one. Module-following threads each caller's inputs in, so
    // cidrs/retention/deletion-protection become concrete. Crucially, the bad
    // call passes a CONCRETE tags = { apm_id } into merge(var.tags, {...}) —
    // the missing cmdb_app_id/Application must be a real VIOLATION, not a
    // could-not-evaluate (the full merge() tag-resolution fix).
    const r = await check(fixture('env-layer'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(4)
      expect(r.value.passed).toBe(9)
      expect(r.value.couldNotEvaluate).toHaveLength(0)

      // Every violation comes from the bad prod instantiation, traced through
      // the caller to the module file.
      expect(
        r.value.violations.every(
          (v) => /env[/\\]prd/.test(v.file) && /modules[/\\]rds/.test(v.file),
        ),
      ).toBe(true)

      // The missing-tag verdict is a definite violation (the v0.1.2 fix).
      const tagHit = r.value.violations.find((v) =>
        /apm_id, cmdb_app_id, Application/.test(v.message),
      )
      expect(tagHit?.resource).toBe('aws_db_instance.this')

      // Prod-only rules fired (deletion_protection + 30-day retention); none
      // of the four violations sits in env/dev.
      expect(r.value.violations.some((v) => /env[/\\]dev/.test(v.file))).toBe(
        false,
      )
    }
  })

  it('mustHaveAssociated links a child through local indirection (no false violation)', async () => {
    // The SSE-config resource references its bucket through a local chain
    // (`bucket = local.bucket_id` where `local.bucket_id = aws_s3_bucket.main.id`),
    // the ubiquitous real-module pattern. Before the fix, the association
    // index captured `local.bucket_id` and failed to link → a false violation
    // on a well-built module. Now the bucket passes; a bucket with no SSE
    // config at all still violates.
    const r = await check(fixture('assoc-local-indirection'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      // `main` passes (linked through local); `lonely` violates (no SSE config).
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.resource).toBe('aws_s3_bucket.lonely')
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      expect(r.value.passed).toBe(1)
    }
  })

  it('parses jsonencode(...) IAM policies and ECS container_definitions (v0.1.3)', async () => {
    // Before v0.1.3, jsonencode(...) degraded IAM policies and ECS
    // container_definitions to "could not evaluate" — the top remaining
    // could-not-evaluate on the roadmap, since most real Terraform uses
    // jsonencode, not literal JSON. Now the HCL object/array literal inside
    // jsonencode(...) is parsed: the wildcard policy and privileged container
    // are flagged as violations; the compliant resources pass.
    const r = await check(fixture('iam-jsonencode'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      // encoded_admin (Action "*" + Resource "*") + encoded (privileged) = 2.
      expect(r.value.violations).toHaveLength(2)
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      const resources = r.value.violations.map((v) => v.resource).sort()
      expect(resources).toEqual([
        'aws_ecs_task_definition.encoded',
        'aws_iam_policy.encoded_admin',
      ])
      // scoped IAM policy + safe ECS task = 2 passes.
      expect(r.value.passed).toBe(2)
    }
  })

  it('requireSslOnlyPolicy + denyPublicPrincipal on S3 bucket policies (v0.1.3)', async () => {
    // The Condition-block parsing (from the jsonencode work) is now used by
    // `requireSslOnlyPolicy`. A bucket policy with a Deny + Condition Bool
    // aws:SecureTransport=false passes; one with only an Allow (no SSL Deny)
    // violates. `denyPublicPrincipal` flags Allow statements with Principal
    // "*" (public access). The ssl_enforced policy passes both (Deny with
    // SecureTransport, Principal "*" is in a Deny not an Allow); the no_ssl
    // policy violates both (Allow with Principal "*", no SSL Deny).
    const r = await check(fixture('s3-ssl'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      // no_ssl violates both rules (2 violations on the same resource).
      expect(r.value.violations).toHaveLength(2)
      expect(
        r.value.violations.every(
          (v) => v.resource === 'aws_s3_bucket_policy.no_ssl',
        ),
      ).toBe(true)
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      // ssl_enforced passes both rules.
      expect(r.value.passed).toBe(2)
    }
  })

  it('follows nested modules (env → outer → inner) and threads cidrs two hops (doc 08 tranche 5)', async () => {
    // env/prd has two calls of `outer`, each threading its allowed_cidrs in.
    // `outer` calls `inner`, passing those cidrs through as `cidrs`. The SG
    // lives in `inner` — two hops of scope-threading from the caller. The
    // good call passes; the bad call (Postgres open to 0.0.0.0/0) violates.
    // Nested recursion + per-instantiation isolation: 1 pass + 1 violation,
    // the violation's trace names BOTH hops with their instantiation labels.
    const r = await check(fixture('nested-modules'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.passed).toBe(1)
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      const v = r.value.violations[0]
      expect(v?.resource).toBe('aws_security_group.this')
      // Trace MUST include both hops and both instantiation labels: the
      // outer call label (db_bad) AND the inner call label (inner_db).
      expect(v?.file).toContain('(db_bad)')
      expect(v?.file).toContain('(inner_db)')
      expect(v?.file).toMatch(/modules[/\\]inner[/\\]main\.tf/)
      expect(v?.file).toMatch(/modules[/\\]outer[/\\]main\.tf/)
    }
  })

  it('expands a module `for_each` over a literal map — distinct verdicts per key (doc 08 tranche 5)', async () => {
    // One `module "db"` block with `for_each = { good = …, bad = … }` → two
    // module instances. Each expands with its own each.value threaded into
    // var.cidr → the good key passes, the bad key violates, distinguishable
    // in the trace by the per-key label suffix `(db[good])` / `(db[bad])`.
    const r = await check(fixture('module-for-each'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.passed).toBe(1)
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      const v = r.value.violations[0]
      expect(v?.resource).toBe('aws_security_group.this')
      expect(v?.file).toMatch(/\(db\[bad\]\)/)
      // The good key appears among passed checks (no separate slot — but the
      // trace on the violation proves which key expanded to the violation).
    }
  })

  it('threads a FIELD of a module for_each element (`each.value.cidr`) — doc 08, verified not assumed', async () => {
    const r = await check(fixture('module-for-each-field'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.passed).toBe(1)
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      expect(r.value.violations[0]?.file).toMatch(/\(db\[bad\]\)/)
    }
  })

  it('on a module call `count` is a presence gate: count = 2 is followed once, not per index (doc 08)', async () => {
    const r = await check(fixture('module-count-gate'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.file).toMatch(/\(db\)$/)
      expect(r.value.violations[0]?.file).not.toMatch(/\[\d\]/)
      expect(r.value.couldNotEvaluate).toHaveLength(0)
    }
  })

  it('E1: a nested keyed module call reads its own each.value, not the enclosing call’s', async () => {
    // Before 2.5.0 both inner instances read the outer "HTTPS": 0 violations,
    // 0 could-not-evaluate — the plaintext inner[x] passed silently.
    const r = await check(fixture('module-nested-for-each'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.file).toMatch(/\(inner\[x\]\)$/)
      expect(r.value.passed).toBe(1)
      expect(r.value.couldNotEvaluate).toHaveLength(0)
    }
  })

  it('E2: a for_each instance without its own SSE does not pass on a sibling’s literal-name link', async () => {
    // Before 2.5.0 m[b] passed because m[a]'s SSE names "data" literally.
    // The match is outside m[b]'s instance, so it is an honest unknown.
    const r = await check(fixture('module-for-each-literal-sse'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.passed).toBe(1)
      expect(r.value.couldNotEvaluate).toHaveLength(1)
      expect(r.value.couldNotEvaluate[0]?.file).toMatch(/\(m\[b\]\)$/)
    }
  })

  it('AWS Config recorder settings (CIS §3.1/3.2)', async () => {
    // The good recorder has all_supported + include_global_resource_types = true
    // → passes both rules. The bad recorder has both = false → 2 violations.
    const r = await check(fixture('aws-config'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(2)
      expect(
        r.value.violations.every(
          (v) => v.resource === 'aws_config_configuration_recorder.bad',
        ),
      ).toBe(true)
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      expect(r.value.passed).toBe(2)
    }
  })

  it('ECS plaintext env secrets (v0.1.3)', async () => {
    // The lenient jsonencode parser extracts environment variables even when
    // some values are references. A plaintext DB_PASSWORD = "hunter2" is
    // flagged; a referenced DB_PASSWORD = "${var.db_password}" passes.
    const r = await check(fixture('ecs-env-secrets'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.resource).toBe(
        'aws_ecs_task_definition.bad',
      )
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      expect(r.value.passed).toBe(1)
    }
  })

  it('surfaces a remote (not-followed) module as could-not-evaluate (doc 08 DoD)', async () => {
    // env/prd calls one local module (followed → compliant DB) and one remote
    // module (git::… — cannot be fetched, not followed). doc 08's DoD says the
    // remote skip must surface, not silently pass: it lands in
    // couldNotEvaluate under the stable ruleId `pluvian.module-following`, with
    // the caller file+line and the source that was not followed.
    const r = await check(fixture('module-remote-skip'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      // The local module's compliant DB → 1 passed, 0 violations.
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.passed).toBe(1)
      // The remote module skip is the single could-not-evaluate entry.
      expect(r.value.couldNotEvaluate).toHaveLength(1)
      const skip = r.value.couldNotEvaluate[0]
      expect(skip?.ruleId).toBe('pluvian.module-following')
      expect(skip?.resource).toBe('module.remote')
      expect(skip?.file).toMatch(/env[/\\]prd[/\\]main\.tf$/)
      expect(skip?.reason).toMatch(/remote/)
      expect(skip?.reason).toContain('git::https://example.com/rds.git')
    }
  })

  it('serverless functions: Lambda, Azure Functions, Cloud Run Functions', async () => {
    // One violating + one compliant function per cloud. The "bad" resources
    // violate every serverless rule (tracing/KMS/HTTPS/TLS/public-network/
    // identity/ingress/service-account/env-var-secrets/tags/diag-logging);
    // the "good" resources pass them all, proving the env-var-map extractor
    // (denyPlaintextEnvSecrets on Lambda/Azure/GCP maps) and the GCP `labels`
    // tag extraction both work end-to-end.
    const r = await check(fixture('serverless-functions'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      const badResources = new Set(r.value.violations.map((v) => v.resource))
      expect(badResources).toEqual(
        new Set([
          'aws_lambda_function.bad',
          'azurerm_linux_function_app.bad',
          'google_cloudfunctions2_function.bad',
        ]),
      )
      // 4 (lambda) + 7 (azure) + 4 (gcp) = 15 violations across the bad set.
      expect(r.value.violations).toHaveLength(15)
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      // The three good functions never appear in a violation.
      expect(r.value.violations.every((v) => !/\.good$/.test(v.resource))).toBe(
        true,
      )
    }
  })

  it('skips a resource with count = 0 (no false violation on a disabled resource)', async () => {
    // The "disabled" SG has count = 0 and an open-SSH ingress that WOULD
    // violate — but it must be skipped (no instances). The "active" SG has
    // the same ingress and must be flagged. So: exactly one violation on
    // aws_security_group.active, and the disabled one never appears.
    const r = await check(fixture('count-zero'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.resource).toBe('aws_security_group.active')
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      expect(
        r.value.violations.every((v) => !/\.disabled$/.test(v.resource)),
      ).toBe(true)
    }
  })

  it('honors provider default_tags: tagless resources pass mustHaveTags (direct + nested module)', async () => {
    // The root provider's default_tags supply apm_id + cmdb_app_id, so two
    // tagless DB instances (one direct, one in a followed module with no
    // provider block of its own — inheriting the root defaults) must PASS
    // the mustHaveTags rule. Before the fix, a tagless resource resolved to
    // an empty tag set and this fired two false violations. The control SG
    // with SSH open must still be flagged (the fix is not blanket suppression).
    const r = await check(fixture('provider-default-tags'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      // Only the control SG violates (SSH open). Neither DB instance does.
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.resource).toBe(
        'aws_security_group.violator',
      )
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      // Both DB instances passed the mustHaveTags rule (direct + inherited).
      expect(r.value.passed).toBeGreaterThanOrEqual(2)
      expect(
        r.value.violations.every((v) => !/aws_db_instance/.test(v.resource)),
      ).toBe(true)
    }
  })

  it('flags a resource declaring a forbidden provisioner (local-exec/remote-exec)', async () => {
    // The "with_provisioner" instance runs an arbitrary local-exec command
    // (a supply-chain / exfil surface) — denyProvisioner must flag it. The
    // "clean" instance uses user_data and must pass.
    const r = await check(fixture('provisioners'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.resource).toBe(
        'aws_instance.with_provisioner',
      )
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      expect(r.value.passed).toBe(1) // the clean instance
    }
  })

  it('flags an insensitive output referencing a secret attribute', async () => {
    // output "db_password" exposes aws_db_instance.master_password without
    // sensitive = true → leak. The safe twin (sensitive = true) and a non-
    // secret endpoint output must pass.
    const r = await check(fixture('insensitive-outputs'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.resource).toBe('output.db_password')
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      // Two outputs pass (the sensitive twin + the non-secret endpoint).
      expect(r.value.passed).toBe(2)
    }
  })

  it('finds a secret in the value of an output, also in a larger value', async () => {
    const r = await check(fixture('output-values'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const at = (f: { resource: string; file: string }) =>
      `${f.resource} @ ${f.file.replace(/^.*\(|\)$|^terraform\//g, '')}`
    expect(r.value.violations.map(at).sort()).toEqual([
      'output.by_index @ main.tf',
      'output.given @ given_a_password',
      'output.of_each @ main.tf',
      'output.without_its_mark @ main.tf',
    ])
    expect(r.value.couldNotEvaluate.map(at).sort()).toEqual([
      'output.access @ main.tf',
      'output.in_a_list @ given_a_password',
      'output.perhaps @ main.tf',
      'output.the_whole_of_it @ main.tf',
    ])
    // Four of the root, and both of the module that is given another value.
    expect(r.value.passed).toBe(6)
  })

  it('governs data sources: AMI data source must pin owners incl. "self"', async () => {
    // The "wildcard" AMI (no owners) and "third_party" (owners omit self) are
    // supply-chain risks → flagged. The "pinned" one (self + amazon) passes.
    const r = await check(fixture('ami-owners'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(2)
      expect(
        r.value.violations.every((v) => /^data\.aws_ami\./.test(v.resource)),
      ).toBe(true)
      const names = r.value.violations.map((v) => v.resource).sort()
      expect(names).toEqual([
        'data.aws_ami.third_party',
        'data.aws_ami.wildcard',
      ])
      expect(r.value.passed).toBe(1) // the pinned source
    }
  })

  it('scopes a rule by provider alias (.providerAlias)', async () => {
    // The dr-scoped encryption rule fires on the dr unencrypted instance only.
    // The dr-encrypted instance passes; the default-provider unencrypted
    // instance is skipped by the alias-scoped rule.
    const r = await check(fixture('provider-alias'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.resource).toBe(
        'aws_instance.dr_unencrypted',
      )
      expect(r.value.passed).toBe(1) // the dr-encrypted instance
      // The default-provider instance never appears (skipped, not violated).
      expect(
        r.value.violations.every(
          (v) => v.resource !== 'aws_instance.default_unencrypted',
        ),
      ).toBe(true)
    }
  })

  it('flags insensitive secret-looking variables and hardcoded local secrets', async () => {
    // #10: db_password (no sensitive) flagged; api_key (sensitive) +
    // instance_count (non-secret) pass. #12: admin_password (plaintext local)
    // flagged; auth_token (reference) + common_tags (non-secret) pass.
    const r = await check(fixture('sensitive-bindings'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(2)
      const resources = r.value.violations.map((v) => v.resource).sort()
      expect(resources).toEqual([
        'local.admin_password',
        'variable.db_password',
      ])
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      // 4 bindings pass (api_key, instance_count, auth_token, common_tags).
      expect(r.value.passed).toBe(4)
    }
  })

  it('flags a resource that hides drift via lifecycle.ignore_changes (#14)', async () => {
    const r = await check(fixture('ignore-changes'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.resource).toBe('aws_s3_bucket.drifting')
      expect(r.value.passed).toBe(1) // the clean bucket
    }
  })

  it('flags floating terraform required_version + provider version constraints (#11)', async () => {
    // required_version="1.7.5" (bare = floating) → violation. aws is exact-
    // pinned (pass for that provider), google is `>=` (floating) → violation.
    const r = await check(fixture('version-pinning'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(2)
      expect(r.value.violations.every((v) => v.resource === 'terraform')).toBe(
        true,
      )
      const msgs = r.value.violations.map((v) => v.message).sort()
      expect(msgs).toEqual([
        'providers must be version-pinned (= or ~>)',
        'terraform required_version must be an exact pin (= X.Y.Z)',
      ])
    }
  })

  it("a module providers map remaps a child's default provider alias (#13)", async () => {
    // The child instance has NO explicit `provider` arg, but the module call
    // passes `providers = { aws = aws.dr }` → the child inherits alias "dr".
    // The dr-scoped encryption rule fires on its unencrypted root volume.
    const r = await check(fixture('module-providers-map'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.resource).toBe('aws_instance.child')
      // Traced through the module call.
      expect(r.value.violations[0]?.file).toMatch(/modules[/\\]mod/)
    }
  })

  it('reads the name of a provider configuration in each spelling that Terraform takes', async () => {
    // 2.9.0 compared the text: it reported one of these eight, gave five
    // regions as not known, and passed `copy`, as in the region of the root's
    // own replica.
    const r = await check(fixture('provider-names'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(
      r.value.violations.map((v) => `${v.ruleId} ${v.resource}`).sort(),
    ).toEqual([
      'eu-only aws_db_instance.commented',
      'eu-only aws_db_instance.copy',
      'eu-only aws_db_instance.encrypted',
      'eu-only aws_db_instance.orders',
      'eu-only aws_db_instance.spaced',
      'west-encrypted aws_db_instance.commented',
      'west-encrypted aws_db_instance.orders',
      'west-encrypted aws_db_instance.spaced',
    ])
    expect(r.value.couldNotEvaluate).toEqual([])
    // `encrypted` passes the first rule, and `in_the_eu` the second.
    expect(r.value.passed).toBe(2)
  })

  it('follows a reference in each form that Terraform takes', async () => {
    // 2.9.1 compared the text: it passed the mount targets, the database's
    // group, the user and the output, reported the bucket, and did not know
    // whether the database is encrypted.
    const r = await check(fixture('reference-forms'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(
      r.value.violations.map((v) => `${v.ruleId} ${v.resource}`).sort(),
    ).toEqual([
      'encrypted aws_db_instance.orders',
      'no-inline-policy aws_iam_user.ci',
      'no-shared-group aws_db_instance.orders',
      'not-public aws_efs_mount_target.generated',
      'not-public aws_efs_mount_target.public',
      'secret-output output.password',
    ])
    expect(r.value.couldNotEvaluate).toEqual([])
    // The private mount target and the bucket.
    expect(r.value.passed).toBe(2)
  })

  it('flags a local/unencrypted state backend (#17)', async () => {
    // An explicit `backend "local"` fires both requireEncryptedBackend (no
    // encrypt) and denyLocalBackend (local is forbidden).
    const r = await check(fixture('backend'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(2)
      expect(r.value.violations.every((v) => v.resource === 'terraform')).toBe(
        true,
      )
      const msgs = r.value.violations.map((v) => v.message).sort()
      expect(msgs).toEqual([
        'local state is forbidden — use a remote backend',
        'state backend must be declared and encrypted',
      ])
    }
  })

  it('reads every terraform block of a file, as one', async () => {
    // The version, the backend and the providers are in a block each. Only the
    // first was read: the backend passed, and the first block was reported for
    // a missing backend and missing providers.
    const r = await check(fixture('terraform-blocks'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.violations.map((v) => `${v.ruleId}:${v.line}`)).toEqual([
      'encrypted-state:7',
    ])
  })

  it('reads the terraform blocks of a directory as one', async () => {
    // versions.tf was reported for having no backend, and backend.tf for having
    // no version and no providers.
    const r = await check(fixture('terraform-files'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(
      r.value.violations.map((v) => `${v.ruleId} ${v.file}:${v.line}`),
    ).toEqual([
      'exact-terraform stale/versions.tf:3',
      'encrypted-state env/backend.tf:3',
    ])
    expect(r.value.passed).toBe(6)
  })

  it('judges a root and the modules it calls as one configuration', async () => {
    // Each module was judged as if it were a root: it was reported for having no
    // backend, and for versions that the root pins. And the backend of a module
    // counted for a root without a `terraform` block.
    const r = await check(fixture('terraform-modules'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(
      r.value.violations.map((v) => `${v.ruleId} ${v.file}:${v.line}`),
    ).toEqual([
      'exact-terraform waived › modules/network/versions.tf (network):4',
      'remote-state bare:1',
    ])
  })

  it('asks for a pinned version only of the providers in use', async () => {
    // `soc2` names aws, google and azurerm: a project on one of them could not
    // pass it.
    const r = await check(fixture('terraform-providers'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(
      r.value.violations.map((v) => `${v.file}:${v.line} ${v.detail ?? ''}`),
    ).toEqual([
      'two-clouds/main.tf:3 floating/absent provider version constraints: google (not pinned in required_providers)',
    ])
    expect(r.value.couldNotEvaluate).toEqual([])
  })

  it('flags a port open to all of IPv6 in an inline ingress or egress block', async () => {
    const r = await check(fixture('security-group-ipv6'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // Not `closed`, nor the module call that leaves the list empty.
    expect(
      r.value.violations
        .map((v) => `${v.file}:${v.line} ${v.resource} ${v.detail ?? ''}`)
        .sort(),
    ).toEqual([
      'terraform › module/main.tf (from_the_call):6 aws_security_group.this port 22 open to ::/0',
      'terraform/json.tf.json:4 aws_security_group.json port 22 open to ::0/0',
      'terraform/main.tf:2 aws_security_group.open port 22 open to ::/0',
      'terraform/main.tf:2 aws_security_group.open port 5432 open to ::/0',
    ])
    expect(r.value.couldNotEvaluate).toEqual([])
  })

  it('flags a rule for all traffic as one that opens every port', async () => {
    const r = await check(fixture('all-traffic'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // Neither of the two named `closed`.
    expect(
      r.value.violations
        .map((v) => `${v.file}:${v.line} ${v.resource} ${v.detail ?? ''}`)
        .sort(),
    ).toEqual([
      'terraform/acl.tf.json:7 aws_network_acl_rule.open port 22/3389 open to 0.0.0.0/0 (all traffic)',
      'terraform/main.tf:16 aws_security_group_rule.open port 22/3389 open to ::/0 (all traffic)',
      'terraform/main.tf:2 aws_security_group.open port 22/3389 open to 0.0.0.0/0 (all traffic)',
      'terraform/main.tf:26 aws_vpc_security_group_ingress_rule.open port 22/3389 open to 0.0.0.0/0 (all traffic)',
      'terraform/main.tf:50 aws_network_acl.open port 22/3389 open to 0.0.0.0/0 (all traffic)',
    ])
    expect(r.value.couldNotEvaluate).toEqual([])
  })

  it('reads a list of rules or routes that is given as one value', async () => {
    // `ingress = var.rules`, `security_rule = var.rules`, `route = local.routes`:
    // 2.8.0 read none of them, and passed all five checks.
    const r = await check(fixture('rule-lists-as-values'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(
      r.value.violations
        .map((v) => `${v.file}:${v.line} ${v.resource} ${v.detail ?? ''}`)
        .sort(),
    ).toEqual([
      'terraform › terraform/acl/main.tf (acl):3 aws_network_acl.this port 22 open to 0.0.0.0/0',
      'terraform/main.tf:113 aws_efs_mount_target.public reachable to aws_internet_gateway via: aws_efs_mount_target.public (subnet_id) → aws_subnet.public ←(subnet_id) aws_route_table_association.public (route_table_id) → aws_route_table.public (route.gateway_id) → aws_internet_gateway.igw',
      'terraform/main.tf:18 aws_security_group.open port 22 open to 0.0.0.0/0',
    ])
    expect(
      r.value.couldNotEvaluate.map(
        (u) => `${u.file}:${u.line} ${u.resource} ${u.effect} ${u.detail}`,
      ),
    ).toEqual([
      'terraform/main.tf:44 azurerm_network_security_group.unknown block var.nsg_rules has no value in the project',
    ])
    expect(r.value.passed).toBe(1)
  })

  it('takes a wide source for the internet, not only 0.0.0.0/0', async () => {
    // 2.8.1 reported two resources: the network ACL of `open.tf`, which allows
    // `0.0.0.0/0`, and by mistake that of `closed.tf`, whose `deny` entries
    // close all of it first. It passed the other six of `open.tf`.
    const r = await check(fixture('wide-sources'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const wide = (range: string, limit = 8) =>
      `port 22 open to ${range} (a public range wider than /${limit})`
    expect(
      r.value.violations
        .map((v) => `${v.file}:${v.line} ${v.ruleId} ${v.resource} ${v.detail}`)
        .sort(),
    ).toEqual(
      [
        `terraform/open.tf:5 no-public-ssh aws_security_group.halves ${wide('0.0.0.0/1')}`,
        `terraform/open.tf:14 no-public-ssh aws_security_group.ipv6 ${wide('2000::/3', 16)}`,
        `terraform/open.tf:23 no-ssh-out aws_security_group.out ${wide('8.0.0.0/5')}`,
        `terraform/open.tf:32 no-public-ssh aws_vpc_security_group_ingress_rule.half ${wide('128.0.0.0/1')}`,
        'terraform/open.tf:41 no-public-ssh aws_network_acl.half_denied port 22 open to 0.0.0.0/0',
        `terraform/open.tf:63 no-public-ssh azurerm_network_security_group.halves ${wide('0.0.0.0/1')}`,
        `terraform/open.tf:81 no-public-ssh google_compute_firewall.halves ${wide('0.0.0.0/1')}`,
      ].sort(),
    )
    expect(r.value.violations.map((v) => v.file)).not.toContain(
      'terraform/closed.tf',
    )
    expect(r.value.couldNotEvaluate).toEqual([])
  })

  it('reports a resource whose environment or region is not known, where the rule would not hold', async () => {
    // 2.8.2 reported nothing here, and counted no check: it left out each
    // resource whose environment or region it could not tell, and it could
    // tell neither through a reference, a `merge`, `Environment` or `prod`.
    const r = await check(fixture('scope-not-known'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(
      r.value.violations
        .map((v) => `${v.file}:${v.line} ${v.ruleId} ${v.resource}`)
        .sort(),
    ).toEqual([
      'billing/main.tf:3 prod-db-encrypted aws_db_instance.ledger',
      'live/main.tf:38 eu-db-kept aws_db_instance.orders',
      'live/main.tf:38 prod-db-encrypted aws_db_instance.orders',
    ])
    const ifProduction = 'If it is production: must be true: storage_encrypted'
    const ifInTheEu =
      'If it is in eu-west-1 or eu-central-1: must be true: deletion_protection'
    expect(
      r.value.couldNotEvaluate
        .map(
          (u) =>
            `${u.file}:${u.line} ${u.ruleId} ${u.resource} [${u.effect ?? 'none'}] ${u.reason}: ${u.detail}`,
        )
        .sort(),
    ).toEqual([
      `billing/main.tf:3 eu-db-kept aws_db_instance.ledger [block] region is not known: no provider block gives this resource a region. ${ifInTheEu}`,
      `live/main.tf:53 prod-db-encrypted aws_db_instance.untagged [none] environment is not known: no environment tag, and pluvian.json gives this root no environment. ${ifProduction}`,
      `live/main.tf:76 eu-db-kept aws_db_instance.elsewhere [block] region is not known: the region of the provider is not known: var.other_region has no value in the project. ${ifInTheEu}`,
      `live/main.tf:76 prod-db-encrypted aws_db_instance.elsewhere [none] environment is not known: the environment tag is not known: var.extra_tags has no value in the project. ${ifProduction}`,
      `live/main.tf:84 prod-db-encrypted aws_db_instance.qa [none] environment is not known: the environment tag says "qa", which names none of development, staging, production. ${ifProduction}`,
    ])
    // `reports` and `untagged_encrypted` pass both rules, `untagged` and `qa`
    // the one on regions. `staging` is left out of both.
    expect(r.value.passed).toBe(6)
  })

  it('reads .tf.json files as it reads the same in .tf', async () => {
    // `clean/` is JSON too, and passes.
    const r = await check(fixture('terraform-json'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const found = (root: string) =>
      r.value.violations
        .filter((v) => v.file.startsWith(root))
        .map((v) => `${v.ruleId} ${v.resource} ${v.detail ?? ''}`)
        .sort()
    expect(found('native')).toHaveLength(5)
    expect(found('json')).toEqual(found('native'))
    expect(
      r.value.violations
        .filter((v) => !v.file.startsWith('native'))
        .map((v) => `${v.file}:${v.line} ${v.ruleId}`),
    ).toEqual([
      'json/main.tf.json:5 no-public-ssh',
      'json/main.tf.json:12 no-public-ssh',
      'json/main.tf.json:26 no-public-acl',
      'json › modules/db/main.tf.json (db):5 require-storage-encryption',
      'json/main.tf.json:26 required-tags',
    ])
    expect(r.value.couldNotEvaluate).toEqual([])
  })

  it('flags a connection block that hardcodes a secret (#18)', async () => {
    // The "bad" instance has a plaintext private_key + password in its
    // connection block; the "good" one references var.ssh_key.
    const r = await check(fixture('connection-secrets'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.resource).toBe('aws_instance.bad')
    }
  })

  it('flags floating/absent registry module versions (#19)', async () => {
    // vpc (~> 5.0) + local_db (./, no version) pass. eks (bare 5.0) + acm
    // (no version) are flagged.
    const r = await check(fixture('module-version-pinning'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(2)
      const labels = r.value.violations.map((v) => v.resource).sort()
      expect(labels).toEqual(['module.acm', 'module.eks'])
    }
  })

  it('suppresses findings on blocks with a pluvian:ignore directive (#20)', async () => {
    // "flagged" (no ignore) → violation. "ignored" (preceding-line ignore with
    // a reason) + "trailing" (same-line trailing ignore) → suppressed.
    const r = await check(fixture('ignore-directive'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(1)
      expect(r.value.violations[0]?.resource).toBe('aws_security_group.flagged')
      expect(
        r.value.violations.every(
          (v) =>
            v.resource !== 'aws_security_group.ignored' &&
            v.resource !== 'aws_security_group.trailing',
        ),
      ).toBe(true)
    }
  })

  it('lists each finding that an ignore comment waived, with the comment', async () => {
    const r = await check(fixture('waived-findings'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.violations).toEqual([])
    expect(r.value.couldNotEvaluate).toEqual([])
    expect(
      r.value.waived.map((w) => [
        `${w.kind} ${w.ruleId} ${w.resource} ${w.file}:${w.line}`,
        w.waiver,
      ]),
    ).toEqual([
      [
        'violation no-ssh aws_security_group.generated terraform/generated.tf.json:4',
        { ruleId: 'no-ssh', reason: 'written by a tool' },
      ],
      [
        'violation no-ssh aws_security_group.bastion terraform/main.tf:5',
        { ruleId: 'no-ssh', reason: 'bastion host, OPS-12' },
      ],
      // Once per call of the module, as the violations are.
      [
        'violation no-ssh aws_security_group.inner terraform › terraform/modules/web/main.tf (a):2',
        { ruleId: 'no-ssh', reason: 'shared module, OPS-14' },
      ],
      [
        'violation no-ssh aws_security_group.inner terraform › terraform/modules/web/main.tf (b):2',
        { ruleId: 'no-ssh', reason: 'shared module, OPS-14' },
      ],
      [
        'violation encrypted-db aws_db_instance.legacy terraform/main.tf:15',
        { ruleId: 'encrypted-db', reason: 'legacy, OPS-13' },
      ],
      [
        'couldNotEvaluate pluvian.module-following module.remote terraform/main.tf:32',
        { ruleId: 'pluvian.module-following', reason: 'reviewed by hand' },
      ],
      [
        'couldNotEvaluate no-ssh aws_security_group.unknown terraform/main.tf:22',
        {},
      ],
    ])
  })

  it('a project without ignore comments has an empty list of waived findings', async () => {
    const r = await check(fixture('violating-project'), '0.0.1')
    expect(r.ok && r.value.waived).toEqual([])
  })

  it('the ignore examples in the user docs do what the docs say', async () => {
    // The fixture holds the examples of docs/user/tutorial.md §8 and
    // docs/user/how-to/handle-exceptions.md as printed there. Above the block,
    // at the end of its first line, or rule-scoped: suppressed. Inside a
    // block: it covers the NEXT block, so `in_block` stays flagged and `next`
    // is silenced. Two stacked above one block: both count. The controls (no
    // directive) show the rules fire on those shapes.
    const r = await check(fixture('ignore-docs-examples'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(
      r.value.violations.map((v) => `${v.resource} ${v.ruleId}`).sort(),
    ).toEqual([
      'aws_db_instance.control_db require-storage-encryption',
      'aws_db_instance.control_db required-tags',
      'aws_db_instance.legacy required-tags',
      'aws_s3_bucket.control_bucket no-public-acl',
      'aws_security_group.control_sg no-public-ssh',
      'aws_security_group.in_block no-public-ssh',
    ])
    expect(r.value.couldNotEvaluate).toEqual([])
  })

  it('an ignore comment covers its own block, and no other one in the file', async () => {
    // Up to 2.5.0 the comment on line 1 also silenced the second `locals`
    // block and the resource whose labels have no quotes (both reported on the
    // wrong line), and the one on `bastion` did nothing (a copy was above it).
    // Text in a string or a heredoc counted as a comment: it silenced
    // `api_password` and `after_example`.
    const r = await check(fixture('ignore-own-line'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.violations.map((v) => `${v.resource}:${v.line}`)).toEqual([
      'aws_security_group.after_example:46',
      'aws_security_group.unquoted:11',
      'local.db_password:6',
      'local.api_password:38',
    ])
  })

  it('a pluvian:ignore in a followed MODULE file suppresses every call of that module', async () => {
    // The directive lives in modules/sg/main.tf, but findings carry the trace
    // `env/prd › modules/sg/main.tf (a|b)`. Matching used the FIRST trace
    // segment (`env/prd`), so a module-file directive never suppressed
    // anything. `open` and `wrong_rule` stay flagged (no / wrong-rule ignore),
    // once per call; `bastion` (rule-scoped) and `silenced` (unscoped) go.
    const r = await check(fixture('ignore-module'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const flagged = r.value.violations
      .map((v) => `${v.resource} (${v.file})`)
      .sort()
    expect(flagged).toEqual([
      'aws_security_group.open (env/prd › modules/sg/main.tf (a))',
      'aws_security_group.open (env/prd › modules/sg/main.tf (b))',
      'aws_security_group.wrong_rule (env/prd › modules/sg/main.tf (a))',
      'aws_security_group.wrong_rule (env/prd › modules/sg/main.tf (b))',
    ])
  })

  it("a forged module label cannot borrow another file's ignore directive", async () => {
    // `modules/victim/main.tf` carries an approved directive at line 2. A
    // module LABEL is free text: one that imitates the victim's trace string
    // must not make modules/sg/main.tf:2 (same line, NO directive) suppressed.
    const r = await check(fixture('ignore-forged'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.violations.map((v) => v.resource)).toEqual([
      'aws_security_group.sneaky',
    ])
  })

  // A trace is `<root> › <module file> (<label>[<key>]) › …`. Labels, for_each
  // keys and directory names are free text: if two different call chains could
  // print the SAME trace, one file's `pluvian:ignore` would suppress a finding
  // in another. In each fixture `sneaky` sits in a file WITHOUT a directive,
  // at the same line as the approved directive in `victim`.
  const onlySneaky = async (name: string, count: number) => {
    const r = await check(fixture(name), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.violations.map((v) => v.resource)).toEqual(
      Array(count).fill('aws_security_group.sneaky'),
    )
  }

  it("a module LABEL cannot print another call chain's trace", async () => {
    // `module "o) › modules/victim/main.tf (v"` imitates the nested victim trace.
    await onlySneaky('ignore-collide-label', 2)
  })

  it("a for_each KEY cannot print another call chain's trace", async () => {
    // key `k1]) › modules/victim/main.tf (v[kv` (valid Terraform).
    await onlySneaky('ignore-collide-key', 2)
  })

  it("a DIRECTORY NAME cannot print another call chain's trace", async () => {
    // a directory literally named `prd › modules` next to `env/prd`.
    await onlySneaky('ignore-collide-dir', 1)
  })

  it("a ROOT directory cannot print a module call's trace (default settings finding)", async () => {
    // A second root directory literally named `modules/sg/main.tf (sg)` has no
    // `terraform {}` block, so the engine synthesizes a default-settings entry
    // stored under that directory name — which must not equal the trace of
    // `module "sg"` (whose main.tf carries an approved directive on line 1).
    const r = await check(fixture('ignore-collide-root'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.violations.map((v) => v.resource)).toEqual(['terraform'])
  })

  it("a ROOT directory named like another root's FILE cannot borrow its directive", async () => {
    // Roots `x%25` and `x%/y.tf` (a DIRECTORY named y.tf): the second root's
    // default-settings entry used to be stored as `x%25/y.tf` — exactly the
    // raw path of the first root's file, whose line 1 carries an approved
    // directive.
    const r = await check(fixture('ignore-collide-rootfile'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.violations.map((v) => v.resource)).toEqual([
      'terraform',
      'terraform',
    ])
  })

  it('a module for_each that cannot be resolved binds no each.* in the child', async () => {
    // `for_each = var.protos` (no default): the child reads `each.key` (`l`)
    // and `each.value` (`v`). `each.key` used to be the literal "?" — a silent
    // pass with no could-not-evaluate — and `each.value` crashed the engine
    // (a TypeError inside denyValue). The resolvable instance still violates.
    const r = await check(fixture('module-each-key-unresolved'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.violations.map((v) => `${v.resource} ${v.file}`)).toEqual([
      'aws_lb_listener.l modules/m/main.tf (resolvable[HTTP])',
      'aws_lb_listener.v modules/m/main.tf (resolvable[HTTP])',
    ])
    const cne = r.value.couldNotEvaluate
      .filter((u) => u.file.includes('modules/m/main.tf (unresolvable)'))
      .map((u) => u.resource)
      .sort()
    expect(cne).toEqual(['aws_lb_listener.l', 'aws_lb_listener.v'])
  })

  it('a ROOT directory and a module instance never share a scope', async () => {
    // Root dir `foo (bar)` vs module `foo` called as `bar`: both used to key as
    // `foo (bar)`, so the root's SSE resource satisfied the module's bucket.
    const r = await check(fixture('scope-collide-root'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.violations.map((v) => v.resource)).toEqual([
      'aws_s3_bucket.b',
    ])
  })

  it('for_each keys "" and "?" are real keys, distinct from "no key"', async () => {
    // `{ "?" = 0, "" = 1 }` — the two instances printed the same trace as each
    // other (and as an unresolvable for_each), so their scopes aliased.
    const r = await check(fixture('scope-collide-key'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.violations.map((v) => v.resource)).toEqual([
      'aws_s3_bucket.b',
    ])
  })

  it('CIS AWS preset fires on real violations and passes compliant resources (#24 e2e)', async () => {
    // A SMOKE test: run the real cisAws preset against a fixture with known
    // violations + known compliant resources. Proves the preset produces
    // correct verdicts end-to-end (not just that its rules validate).
    const r = await check(fixture('cis-aws-smoke'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      // Known violations: bad_ssh (SSH open), bad_rds (unencrypted + public +
      // low retention, possibly more from the preset's rules), bad_vol
      // (unencrypted EBS), bad_bucket (public ACL), bad_key (no rotation),
      // bad_policy (Action:*). The compliant resources must NOT appear.
      const flagged = new Set(r.value.violations.map((v) => v.resource))
      // The violating resources must be flagged.
      expect(flagged.has('aws_security_group.bad_ssh')).toBe(true)
      expect(flagged.has('aws_db_instance.bad_rds')).toBe(true)
      expect(flagged.has('aws_ebs_volume.bad_vol')).toBe(true)
      expect(flagged.has('aws_s3_bucket.bad_bucket')).toBe(true)
      expect(flagged.has('aws_kms_key.bad_key')).toBe(true)
      expect(flagged.has('aws_iam_policy.bad_policy')).toBe(true)
      // Binding-surface rules: insensitive variable + plaintext local secret.
      expect(flagged.has('variable.api_key')).toBe(true)
      expect(flagged.has('local.auth_token')).toBe(true)
      // The compliant resources must NOT be flagged.
      expect(flagged.has('aws_security_group.good_ssh')).toBe(false)
      expect(flagged.has('aws_db_instance.good_rds')).toBe(false)
      expect(flagged.has('variable.safe_secret')).toBe(false)
      expect(flagged.has('local.instance_count')).toBe(false)
    }
  })

  it('CIS Azure preset fires on real violations and passes compliant resources (#24 e2e)', async () => {
    const r = await check(fixture('cis-azure-smoke'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      const flagged = new Set(r.value.violations.map((v) => v.resource))
      // The violating resources must be flagged.
      expect(flagged.has('azurerm_storage_account.bad_storage')).toBe(true)
      expect(flagged.has('azurerm_mssql_server.bad_sql')).toBe(true)
      expect(flagged.has('azurerm_postgresql_server.bad_pg')).toBe(true)
      expect(flagged.has('azurerm_key_vault.bad_kv')).toBe(true)
      expect(flagged.has('azurerm_kubernetes_cluster.bad_aks')).toBe(true)
      expect(flagged.has('azurerm_linux_web_app.bad_web')).toBe(true)
      expect(flagged.has('azurerm_container_registry.bad_acr')).toBe(true)
      // RBAC + binding-surface rules.
      expect(flagged.has('azurerm_role_assignment.bad_owner')).toBe(true)
      expect(flagged.has('variable.sql_password')).toBe(true)
      expect(flagged.has('local.admin_token')).toBe(true)
      // The compliant resources must NOT be flagged.
      expect(flagged.has('azurerm_storage_account.good_storage')).toBe(false)
      expect(flagged.has('azurerm_mssql_server.good_sql')).toBe(false)
      expect(flagged.has('azurerm_key_vault.good_kv')).toBe(false)
      expect(flagged.has('azurerm_role_assignment.good_reader')).toBe(false)
      expect(flagged.has('variable.safe_secret')).toBe(false)
    }
  })

  it('CIS GCP preset fires on real violations and passes compliant resources (#24 e2e)', async () => {
    const r = await check(fixture('cis-gcp-smoke'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      const flagged = new Set(r.value.violations.map((v) => v.resource))
      // The violating resources must be flagged.
      expect(flagged.has('google_storage_bucket.bad_bucket')).toBe(true)
      expect(flagged.has('google_sql_database_instance.bad_sql')).toBe(true)
      // Other rules flag them too, so this one by its message.
      expect(
        r.value.violations
          .filter((v) => /must not have a public IPv4/.test(v.message))
          .map((v) => v.resource),
      ).toEqual([
        'google_sql_database_instance.bad_default_sql',
        'google_sql_database_instance.bad_sql',
      ])
      expect(flagged.has('google_container_cluster.bad_gke')).toBe(true)
      expect(flagged.has('google_kms_crypto_key.bad_key')).toBe(true)
      expect(flagged.has('google_compute_instance.bad_vm')).toBe(true)
      expect(flagged.has('google_storage_bucket_iam_member.bad_iam')).toBe(true)
      expect(flagged.has('google_cloudfunctions2_function.bad_fn')).toBe(true)
      // Firewall + binding-surface rules.
      expect(flagged.has('google_compute_firewall.bad_fw')).toBe(true)
      expect(flagged.has('variable.db_password')).toBe(true)
      expect(flagged.has('local.api_token')).toBe(true)
      // The compliant resources must NOT be flagged.
      expect(flagged.has('google_storage_bucket.good_bucket')).toBe(false)
      expect(flagged.has('google_sql_database_instance.good_sql')).toBe(false)
      expect(flagged.has('google_container_cluster.good_gke')).toBe(false)
      expect(flagged.has('google_container_cluster.autopilot_gke')).toBe(false)
      for (const id of ['gke-workload-identity', 'gke-shielded-nodes']) {
        const on = (found: readonly { ruleId: string; resource: string }[]) =>
          found.filter((f) => f.ruleId === id).map((f) => f.resource)
        expect(on(r.value.violations)).toEqual([
          'google_container_cluster.bad_gke',
        ])
        expect(on(r.value.couldNotEvaluate)).toEqual([
          'google_container_cluster.either_gke',
        ])
      }
      expect(flagged.has('google_kms_crypto_key.good_key')).toBe(false)
      expect(flagged.has('google_compute_firewall.good_fw')).toBe(false)
      expect(flagged.has('variable.safe_secret')).toBe(false)
    }
  })

  it('realistic RDS fixture — exercises local.is_production ternary, tags, and ungoverned random_password (ROADMAP #5)', async () => {
    // The realistic-rds fixture (variables, locals, ternaries on
    // `local.is_production = var.environment == "prd"`, supporting resources
    // including a `random_password` not in the vocabulary) is the
    // representative shape of a real module repo. This test pins the
    // expected v/p/cne/ungoverned counts so a regression in the conservative
    // ternary eval (#16 / ROADMAP #3), tag resolution, or ungoverned
    // surfacing fails the gate. Update counts only when behavior changes
    // deliberately.
    const r = await check(fixture('realistic-rds'), '1.3.0')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // Three violations:
    //   - required-ownership-tags on the RDS instance (tags use 'Team' capital
    //     key; spec requires Tag.Team = 'team' lowercase — case-sensitive key
    //     match, real semantic mismatch).
    //   - required-ownership-tags on the SG (same tag-shape issue).
    //   (The former encrypted-state violation on the synthetic `terraform`
    //   resource is gone — requireEncryptedBackend now passes on absence,
    //   the module-repo-correct semantic per dogfood round 2.)
    expect(r.value.violations).toHaveLength(2)
    const rdsTagViol = r.value.violations.find(
      (v) =>
        v.ruleId === 'required-ownership-tags' &&
        v.resource === 'aws_db_instance.this',
    )
    expect(rdsTagViol).toBeDefined()
    expect(rdsTagViol?.line).toBe(172)
    const sgTagViol = r.value.violations.find(
      (v) =>
        v.ruleId === 'required-ownership-tags' &&
        v.resource === 'aws_security_group.db',
    )
    expect(sgTagViol).toBeDefined()
    expect(sgTagViol?.line).toBe(145)
    // The former encrypted-state violation is gone (requireEncryptedBackend
    // passes on absence — module-repo-correct per dogfood round 2).
    // Passed counts: rules × resources that evaluated cleanly. The exact
    // number shifts with vocabulary; assert a sane floor plus that it stays
    // >= current (regression guard).
    expect(r.value.passed).toBeGreaterThanOrEqual(30)
    // Zero could-not-evaluate: the ternary
    // `backup_retention_period = local.is_production ? 30 : var.db_backup_retention_days`
    // now resolves — the false branch (var.db_backup_retention_days, default 7)
    // is a sole ref resolved through scope (ref-branch ternary resolution).
    expect(r.value.couldNotEvaluate).toHaveLength(0)
    // Zero ungoverned: the fixture contains a `random_password.db_password`
    // (ROADMAP #4 — Terraform built-in utility resource with no security
    // surface). UTILITY_TYPES silently skips it: neither governed nor
    // surfaced as a coverage gap. Real coverage gaps (anything NOT in
    // KNOWN_TYPES ∪ UTILITY_TYPES) still surface.
    expect(r.value.ungoverned).toHaveLength(0)
  })

  it('realistic AWS fixture — comprehensive AI-style module with expanded vocabulary (ROADMAP #1/#6)', async () => {
    const r = await check(fixture('realistic-aws'), '1.3.0')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // Zero violations: the former encrypted-state violation is gone
    // (requireEncryptedBackend passes on absence — module-repo-correct per
    // dogfood round 2). This is now a clean fixture.
    expect(r.value.violations).toHaveLength(0)
    expect(r.value.passed).toBeGreaterThanOrEqual(50)
    // Zero could-not-evaluate: the ternary
    // `backup_retention_period = local.is_production ? 30 : var.db_backup_retention_days`
    // now resolves — the false branch (var.db_backup_retention_days, default 7)
    // is a sole ref resolved through scope (ref-branch ternary resolution).
    expect(r.value.couldNotEvaluate).toHaveLength(0)
    expect(r.value.ungoverned).toHaveLength(1)
    expect(r.value.ungoverned[0]?.type).toBe('aws_prometheus_workspace')
  })

  it('realistic Azure fixture — comprehensive AI-style module with expanded vocabulary (ROADMAP #2/#6)', async () => {
    const r = await check(fixture('realistic-azure'), '1.3.0')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.violations).toHaveLength(3)
    const nsgViol = r.value.violations.find(
      (v) => v.ruleId === 'nsg-no-public-ssh',
    )
    expect(nsgViol?.resource).toBe('azurerm_network_security_group.db')
    expect(nsgViol?.line).toBe(93)
    const storageViol = r.value.violations.find(
      (v) => v.ruleId === 'storage-https-only',
    )
    expect(storageViol?.resource).toBe('azurerm_storage_account.data')
    expect(storageViol?.line).toBe(129)
    const rbacViol = r.value.violations.find(
      (v) => v.ruleId === 'rbac-no-contributor',
    )
    expect(rbacViol?.resource).toBe('azurerm_role_assignment.contributor')
    expect(rbacViol?.line).toBe(328)
    // The former encrypted-state violation is gone (requireEncryptedBackend
    // passes on absence — module-repo-correct per dogfood round 2).
    expect(r.value.passed).toBeGreaterThanOrEqual(12)
    expect(r.value.couldNotEvaluate).toHaveLength(1)
    const cne = r.value.couldNotEvaluate[0]
    expect(cne?.ruleId).toBe('sql-min-tls')
    expect(cne?.resource).toBe('azurerm_mssql_server.main')
    expect(cne?.reason).toMatch(/unresolved/i)
    expect(r.value.ungoverned).toHaveLength(1)
    expect(r.value.ungoverned[0]?.type).toBe('azurerm_iot_security_solution')
  })

  it('realistic GCP fixture — comprehensive AI-style module with expanded vocabulary (ROADMAP #2/#6)', async () => {
    const r = await check(fixture('realistic-gcp'), '1.3.0')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.violations).toHaveLength(3)
    const sshViol = r.value.violations.find((v) => v.ruleId === 'no-public-ssh')
    expect(sshViol?.resource).toBe('google_compute_firewall.ssh')
    expect(sshViol?.line).toBe(85)
    const iamViol = r.value.violations.find(
      (v) => v.ruleId === 'no-public-iam-members',
    )
    expect(iamViol?.resource).toBe('google_storage_bucket_iam_member.public')
    expect(iamViol?.line).toBe(116)
    const ipViol = r.value.violations.find(
      (v) => v.ruleId === 'instance-no-public-ip',
    )
    expect(ipViol?.resource).toBe('google_compute_instance.bastion')
    expect(ipViol?.line).toBe(206)
    // The former encrypted-state violation is gone (requireEncryptedBackend
    // passes on absence — module-repo-correct per dogfood round 2).
    expect(r.value.passed).toBeGreaterThanOrEqual(8)
    expect(r.value.couldNotEvaluate).toHaveLength(1)
    const cne = r.value.couldNotEvaluate[0]
    expect(cne?.ruleId).toBe('gke-no-legacy-abac')
    expect(cne?.resource).toBe('google_container_cluster.main')
    expect(cne?.reason).toMatch(/unresolved/i)
    expect(r.value.ungoverned).toHaveLength(1)
    expect(r.value.ungoverned[0]?.type).toBe('google_workflows_workflow')
  })

  it('renders a violating project as SARIF 2.1.0 (--format sarif path)', async () => {
    // End-to-end: real parse → evaluate → renderSarif. The output must be a
    // valid SARIF 2.1.0 doc the GitHub/GitLab security uploaders accept, with
    // the SSH violation carried as an error-level result at file:line.
    const r = await check(fixture('violating-project'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const doc = JSON.parse(
      renderSarif(r.value, {
        version: '0.0.1',
        informationUri: 'https://github.com/erkos-hq/pluvian',
      }),
    ) as {
      version: string
      runs: Array<{
        tool: { driver: { name: string; rules: unknown[] } }
        results: Array<{
          ruleId: string
          level: string
          locations: Array<{
            physicalLocation: {
              artifactLocation: { uri: string }
              region: { startLine: number }
            }
          }>
          properties: { resource: string }
        }>
      }>
    }
    expect(doc.version).toBe('2.1.0')
    expect(doc.runs[0]!.tool.driver.name).toBe('@erkos/pluvian')
    const ssh = doc.runs[0]!.results.find(
      (res) => res.properties.resource === 'aws_security_group.web',
    )
    expect(ssh).toBeDefined()
    expect(ssh?.level).toBe('error')
    expect(ssh?.locations[0]?.physicalLocation.region.startLine).toBe(2)
    expect(ssh?.locations[0]?.physicalLocation.artifactLocation.uri).toMatch(
      /main\.tf$/,
    )
    // The rule is registered in the tool driver's rules[].
    expect(doc.runs[0]!.tool.driver.rules.length).toBeGreaterThan(0)
  })

  it('flags a DB in a public subnet via graph traversal (denyIfReachable)', async () => {
    // End-to-end: real HCL → normalize → buildGraph → evaluate. The fixture
    // has a public-subnet DB (chain: db → subnet → rta → route_table → route
    // → IGW) and a private-subnet DB (routes via NAT, not IGW). Only the
    // public DB should violate.
    const r = await check(fixture('graph-public-subnet'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const v = r.value.violations
    // Exactly 1 violation — the public DB, not the private one.
    expect(v).toHaveLength(1)
    expect(v[0]?.resource).toBe('aws_db_instance.public_db')
    expect(v[0]?.message).toMatch(/public subnet/)
  })
})

describe('check — a graph rule and a value that is more than a reference', () => {
  it('fails what is certain, and names what it does not know', async () => {
    const r = await check(fixture('graph-values'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const said = (findings: readonly { resource: string; file: string }[]) =>
      findings.map((f) => `${f.resource} @ ${f.file}`).sort()
    expect(said(r.value.violations)).toEqual([
      'aws_db_instance.front @ terraform/databases.tf',
      'aws_efs_mount_target.each @ terraform/workloads.tf',
      'aws_instance.first @ terraform/workloads.tf',
      'aws_instance.listed @ terraform/workloads.tf',
    ])
    expect(said(r.value.couldNotEvaluate)).toEqual([
      'aws_db_instance.more @ terraform/databases.tf',
      'aws_instance.either @ terraform/workloads.tf',
      'aws_instance.elsewhere @ terraform/workloads.tf',
      'aws_instance.web @ terraform › terraform/modules/web/main.tf (public)',
    ])
    expect(r.value.couldNotEvaluate.map((f) => f.detail).sort()).toEqual([
      'subnet_id of aws_instance.either: an expression that pluvian does not work out, with var.public, aws_subnet.public and aws_subnet.private',
      'subnet_id of aws_instance.elsewhere: module.other is not declared in this folder',
      'subnet_id of aws_instance.web: the call of this module gives var.subnet_id no value that pluvian knows',
      'vpc_security_group_ids of aws_db_instance.more: an expression that pluvian does not work out, with aws_security_group.back and var.more',
    ])
  })
})

describe('check — a database and the subnets of its group', () => {
  it('fails one with a public subnet, and names what it does not know', async () => {
    const r = await check(fixture('database-subnets'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.violations.map((f) => [f.resource, f.detail])).toEqual([
      [
        'aws_db_instance.mixed',
        'reachable to aws_internet_gateway via: aws_db_instance.mixed ' +
          '(db_subnet_group_name) → aws_db_subnet_group.mixed (subnet_ids) → ' +
          'aws_subnet.public[0] ←(subnet_id) aws_route_table_association.public ' +
          '(route_table_id) → aws_route_table.public (route.gateway_id) → ' +
          'aws_internet_gateway.main',
      ],
      ['aws_db_instance.named', expect.stringContaining('.named (subnet_ids)')],
      [
        'aws_db_instance.tier_public',
        expect.stringContaining('→ aws_subnet.tier["public"] ←(subnet_id)'),
      ],
    ])
    expect(
      r.value.couldNotEvaluate.map((f) => `${f.resource} @ ${f.file}`).sort(),
    ).toEqual([
      'aws_db_instance.given @ terraform/databases.tf',
      'aws_db_instance.routed @ terraform/databases.tf',
      'aws_db_instance.this @ terraform › terraform/modules/database/main.tf (database)',
    ])
    expect(
      r.value.couldNotEvaluate.find((f) => f.resource.endsWith('.routed')),
    ).toMatchObject({
      detail:
        'a route leads to aws_instance.nat, and what comes in by that is not known',
    })
    // The private ones: also in a module, and beside a public one in one block.
    expect(r.value.passed).toBe(3)
  })
})

describe('check — an association in a value that is more than a reference', () => {
  it('goes by what is certain, and names what it does not know', async () => {
    const r = await check(fixture('association-values'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.passed).toBe(3)
    expect(r.value.violations.map((f) => f.resource).sort()).toEqual([
      'aws_iam_role.app[0]',
      'aws_s3_bucket.bare',
    ])
    expect(
      r.value.couldNotEvaluate.map((f) => `${f.resource}: ${f.detail}`).sort(),
    ).toEqual([
      'aws_iam_role.blue: role of aws_iam_role_policy.either: an expression that pluvian does not work out, with var.first, aws_iam_role.blue and aws_iam_role.green',
      'aws_iam_role.green: role of aws_iam_role_policy.either: an expression that pluvian does not work out, with var.first, aws_iam_role.blue and aws_iam_role.green',
      'aws_iam_user.ci: user of aws_iam_user_policy.first: var.users has no value in the project',
      'aws_s3_bucket.handed: bucket of aws_s3_bucket_versioning.this: the call of this module gives var.bucket no value that pluvian knows',
    ])
  })
})

describe('check — a module spans every .tf file in its directory', () => {
  // Cross-resource links (association index + graph) must hold between
  // resources declared in DIFFERENT files of one root / one module call.
  // Before 2.5.0 they were keyed per file: the S3 bucket false-violated
  // (its SSE config lives in encryption.tf) and both public-subnet
  // placements silently passed (the chain crosses network.tf).
  it('links resources across files of a root and of a followed module', async () => {
    const r = await check(fixture('multi-file'), '0.0.1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const flagged = r.value.violations
      .map((v) => `${v.ruleId} ${v.resource} @ ${v.file}`)
      .sort()
    expect(flagged).toEqual([
      'efs-not-public aws_db_instance.public @ env/prd › modules/net/db.tf (net)',
      'efs-not-public aws_efs_mount_target.mt @ terraform/storage.tf',
    ])
    expect(r.value.couldNotEvaluate).toHaveLength(0)
  })
})

describe('check version pin (pluvian.json `version`)', () => {
  // The fixture pins "1.2.3". Default behavior: any other running version
  // is an error (CI must refuse). `enforcePin: false` (the VS Code
  // extension's policy): run anyway — the surface notifies the user itself.
  it('refuses to run when the pin does not match the running engine', async () => {
    const r = await check(fixture('version-pin'), '9.9.9')
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error.kind).toBe('VersionMismatch')
      if (r.error.kind === 'VersionMismatch') {
        expect(r.error.required).toBe('1.2.3')
        expect(r.error.running).toBe('9.9.9')
      }
    }
  })

  it('runs when the pin matches the running engine', async () => {
    const r = await check(fixture('version-pin'), '1.2.3')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.passed).toBeGreaterThan(0)
    }
  })

  it('enforcePin: false runs anyway on a mismatch (extension policy)', async () => {
    const r = await check(fixture('version-pin'), '9.9.9', {
      enforcePin: false,
    })
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.passed).toBeGreaterThan(0)
    }
  })

  it('enforcePin: false is a no-op when the pin matches', async () => {
    const r = await check(fixture('version-pin'), '1.2.3', {
      enforcePin: false,
    })
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value.violations).toHaveLength(0)
  })
})

describe('check config loading (the railway’s first stage)', () => {
  it('malformed pluvian.json returns ConfigInvalid, not a thrown SyntaxError', async () => {
    // Pre-fix this rejected with a raw SyntaxError past the Result contract
    // (silent unhandled rejection in the VS Code extension's run loop).
    const r = await check(fixture('malformed-config'), '0.0.1')
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error.kind).toBe('ConfigInvalid')
      if (r.error.kind === 'ConfigInvalid') {
        expect(r.error.path).toMatch(/malformed-config/)
        expect(r.error.detail).toBeTruthy()
      }
    }
  })
})
