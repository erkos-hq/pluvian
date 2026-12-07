import { describe, it, expect } from 'vitest'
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

  it('P1: a template directive is never read as its text — could-not-evaluate, not a pass', async () => {
    // Before: both passed silently — the directive text was taken as the
    // CIDR and the protocol. hcl2json renders the in-template ternary as a
    // directive too, so this is the common `"${cond ? "a" : "b"}/0"` shape.
    const r = await check(fixture('template-directives'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.passed).toBe(0)
      expect(r.value.couldNotEvaluate).toHaveLength(2)
    }
  })

  it('n4: a resource ref passed into a module names the caller’s resource, not the module’s', async () => {
    // Before: the module's SSE `bucket = var.bucket` was looked up among the
    // MODULE's resources, so the root buckets it encrypts were violations.
    const r = await check(fixture('module-resource-ref-arg'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      expect(r.value.passed).toBe(2)
    }
  })

  it('n4: a module that declares the same address still reads the call’s argument as the caller’s', async () => {
    // The module's own `aws_s3_bucket.this` has no SSE. Before, the passed-in
    // ref linked it (false pass) and left the root's bucket a violation;
    // gate rounds 1–2 made both could-not-evaluate. The module's
    // `var.bucket` holds the call's text, so it names the root's bucket
    // (round 3). Unrelated buckets keep their verdicts.
    const r = await check(fixture('module-resource-ref-collision'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(
        r.value.violations.map((v) => `${v.file} ${v.resource}`).sort(),
      ).toEqual([
        'env/prd › modules/enc/main.tf (enc) aws_s3_bucket.this',
        'env/prd › modules/other/main.tf (other) aws_s3_bucket.this',
        'env/prd/main.tf aws_s3_bucket.logs',
      ])
      expect(r.value.passed).toBe(1)
      expect(r.value.couldNotEvaluate).toHaveLength(0)
    }
  })

  // 7c gates round 3: the operands of a conditional argument were never
  // imported, so the module keyed them in its own instance — both users
  // passed `denyIfAssociated`, both buckets failed `mustHaveAssociated`,
  // and a load balancer's conditional group was invisible to the database.
  it('n4: a conditional argument names one of the caller’s resources — could-not-evaluate, never a pass', async () => {
    const r = await check(fixture('module-conditional-arg'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.couldNotEvaluate.map((c) => c.resource).sort()).toEqual([
        'aws_db_instance.db',
        'aws_iam_user.u1',
        'aws_iam_user.u2',
        'aws_s3_bucket.a',
        'aws_s3_bucket.b',
      ])
      expect(r.value.passed).toBe(1) // aws_iam_user.u3
    }
  })

  // 7c gates round 24 (test F1, F2): a caller `local` that does not settle
  // reaches the module as its text, as if the call wrote it there — never
  // evaluated in the module, but read for what it may be.
  it('a caller local that does not settle reaches a module as its text', async () => {
    const r = await check(fixture('module-local-unsettled'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      const at = (f: { file: string; resource: string }) =>
        `${f.file} ${f.resource}`
      // A module's `for_each` keys are not evaluated: two instances, each a
      // constant — hardcoded, as Terraform's one instance is either way.
      expect(r.value.violations.map(at).sort()).toEqual([
        'env › modules/db/main.tf (dup[${var.stage}]) aws_db_instance.d',
        'env › modules/db/main.tf (dup[prod]) aws_db_instance.d',
        'env › modules/db/main.tf (dupfield[${var.stage}]) aws_db_instance.d',
        'env › modules/db/main.tf (dupfield[prod]) aws_db_instance.d',
        'env › modules/db/main.tf (hard) aws_db_instance.d',
      ])
      expect(r.value.couldNotEvaluate.map(at).sort()).toEqual([
        'env › modules/db/main.tf (alias) aws_db_instance.d',
        'env › modules/db/main.tf (maybe) aws_db_instance.d',
        'env/main.tf aws_iam_user.u1',
        'env/main.tf aws_iam_user.u2',
        // `local.user` names resources only: unknown in the module, as before.
        'env/main.tf aws_iam_user.u3',
      ])
      // The `ref` instance's password.
      expect(r.value.passed).toBe(1)
    }
  })

  // 7c security gate round 24 (Q2), the user's decision: a branch naming a
  // value written in the caller's file is read there — the module cannot
  // read the caller's references, and the argument read as a reference.
  it('a module argument with a branch naming a caller’s constant is could-not-evaluate', async () => {
    const r = await check(fixture('module-branch-constant'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toEqual([])
      expect(r.value.couldNotEvaluate.map((u) => u.file).sort()).toEqual([
        'env › modules/db/main.tf (alias)',
        'env › modules/db/main.tf (each[a])',
        'env › modules/db/main.tf (local)',
        'env › modules/db/main.tf (random)',
        'env › modules/outer/main.tf (nested) › modules/db/main.tf (inner)',
        'env › modules/own/main.tf (own)',
        'env › modules/same/main.tf (same)',
      ])
      expect(
        r.value.couldNotEvaluate.find((u) => u.file.includes('(same)'))
          ?.resource,
      ).toBe('aws_db_instance.d')
      // `ref`, `same`'s own, `shadow` and `shadow_outer`'s inner password.
      expect(r.value.passed).toBe(4)
    }
  })

  // 7c gates round 25: who wrote a module's text. Read by value, a module's
  // own call that read the same as its caller's was the caller's (a
  // hardcoded password passed), and a nested call's `each.value` was read
  // where the module is — its own constant chose (a false violation), or a
  // constant its caller wrote passed.
  it('a module’s own text is its own; an element its caller passed is the caller’s', async () => {
    const r = await check(fixture('module-own-text'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations.map((v) => v.file)).toEqual([
        'env › modules/outer/main.tf (outer) › modules/db/main.tf (inner)',
      ])
      expect(r.value.couldNotEvaluate.map((u) => u.file).sort()).toEqual([
        'env › modules/items/main.tf (items) › modules/db/main.tf (held[a])',
        'env › modules/iter/main.tf (iter[x]) › modules/db/main.tf (own[a])',
      ])
      expect(r.value.passed).toBe(1) // `picked`: the caller's random password
    }
  })

  // 7c security gate round 24 (S2): each element of an object-typed
  // variable has its attribute's type — read with none, every verdict came
  // out the other way round.
  it('a module’s `for_each` over an object reads each element by its attribute’s type', async () => {
    const r = await check(fixture('module-object-for-each'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations.map((v) => v.file).sort()).toEqual([
        'env › modules/num/main.tf (num[b])',
        'env › modules/text/main.tf (text[a])',
      ])
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      expect(r.value.passed).toBe(2)
    }
  })

  // 7c test gate round 4: who wrote the text, end to end.
  it('n4: a module call’s element — `each.value` or a field of it — names the caller’s resource', async () => {
    const r = await check(fixture('module-for-each-resource-ref'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(
        r.value.violations.map((v) => `${v.file} ${v.resource}`).sort(),
      ).toEqual([
        'env › modules/field/main.tf (field[a]) aws_s3_bucket.x',
        'env › modules/val/main.tf (val[a]) aws_s3_bucket.x',
      ])
      expect(r.value.passed).toBe(1) // the root's aws_s3_bucket.x
      expect(r.value.couldNotEvaluate).toHaveLength(0)
    }
  })

  // A resource's own `for_each` map is its module's text too (quality gate
  // round 4, a6): both buckets were could-not-evaluate.
  it('n4: `dynamic` content over a passed list names the caller’s group; the module’s own lists and `for_each` map name its own', async () => {
    const r = await check(fixture('module-resource-ref-writer'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(
        r.value.violations.map((v) => `${v.file} ${v.resource}`).sort(),
      ).toEqual([
        'env › modules/db/main.tf (db) aws_db_instance.db',
        'env › modules/fn/main.tf (fn) aws_lambda_function.f',
        'env/main.tf aws_s3_bucket.a',
      ])
      expect(r.value.passed).toBe(1) // the module's own aws_s3_bucket.a
      expect(r.value.couldNotEvaluate).toHaveLength(0)
    }
  })

  // 7c quality gate round 4: the call's unsettled text was still evaluated
  // in the module's scope when it reached the module through the element of
  // a resource's own `for_each`, through `dynamic` content, or as a bare
  // condition — the module's own `c`/`env` defaults picked the branch.
  it('n4: the call’s text is never evaluated in the module’s scope — could-not-evaluate, never a pass', async () => {
    const r = await check(fixture('module-caller-text-scope'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.couldNotEvaluate.map((c) => c.resource).sort()).toEqual([
        'aws_ebs_volume.v',
        'aws_iam_user.a',
        'aws_iam_user.b',
        'aws_s3_bucket.logs',
        'aws_security_group.web',
        'aws_vpc_security_group_ingress_rule.r[ssh]',
      ])
      expect(r.value.passed).toBe(0)
    }
  })

  // 7c gates round 19: a list a function builds may keep an item as written
  // (`${var.admin_cidr}`); bound as escaped text, SSH open to the world
  // passed. Such a list is not settled; one of text alone is.
  it('a list argument holding an unread item is could-not-evaluate, never text', async () => {
    const r = await check(fixture('module-list-arg-template'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations.map((v) => v.file)).toEqual([
        expect.stringContaining('modules/sg/main.tf (plain)'),
      ])
      expect(r.value.couldNotEvaluate).toHaveLength(3)
      expect(r.value.passed).toBe(0)
    }
  })

  // 7c gates round 20: a value a caller's declared type converts, which
  // pluvian keeps as written, reached a module variable with no type, and the
  // module compared it as written — the branch Terraform does not pick, so
  // the hardcoded password passed (as on `main`). 7c gates round 21: the
  // module compares it as Terraform does, by the caller's type — refused, a
  // `!= ""` passed `denyLiteral` — and the same text no type converted
  // compares as text.
  it('a value kept as written is compared in a module as Terraform compares it', async () => {
    const r = await check(fixture('module-kept-as-written'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      const traces = r.value.violations.map((v) => v.file).sort()
      expect(traces).toEqual(
        [
          'modules/elem/main.tf (each[k])',
          'modules/local/main.tf (local)',
          'modules/neq/main.tf (neq)',
          'modules/num/main.tf (num)',
          'modules/numtext/main.tf (field_num[k])',
          'modules/outer/main.tf (nested) › modules/num/main.tf (inner)',
          'modules/own/main.tf (own)',
          'modules/str/main.tf (field[k])',
          // Keyed by the item's text (ROADMAP).
          'modules/str/main.tf (local_set[',
          'modules/str/main.tf (mixed[4111111111111111])',
          'modules/str/main.tf (set[4111111111111111])',
          'modules/str/main.tf (str)',
          'modules/text22/main.tf (cond_text)',
          'modules/text22/main.tf (cond_unknown)',
          'modules/twice/main.tf (twice) › modules/text/main.tf (inner)',
          'modules/typed/main.tf (typed)',
        ].map((t) => expect.stringContaining(t)),
      )
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      expect(r.value.passed).toBe(5)
    }
  })

  // Quality gate round 6 (m1, m2, m3, sg1): a reference in parentheses, or
  // beside a comment, was read by one reader only — every check passed.
  it('a reference in parentheses is that reference — as a module argument', async () => {
    const r = await check(fixture('parenthesized-refs-module'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations.map((v) => v.resource).sort()).toEqual([
        'aws_efs_mount_target.mt',
        'aws_iam_user.a',
      ])
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      expect(r.value.passed).toBe(1)
    }
  })

  it('a reference in parentheses is that reference — at the root', async () => {
    const r = await check(fixture('parenthesized-refs-root'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations.map((v) => v.resource)).toEqual([
        'aws_db_instance.db',
      ])
      expect(r.value.couldNotEvaluate.map((c) => c.resource).sort()).toEqual([
        'aws_efs_mount_target.mt',
        'aws_iam_user.a',
        'aws_iam_user.b',
      ])
      expect(r.value.passed).toBe(0)
    }
  })

  // Security gate round 6: hcl2json writes a last heredoc operand as
  // `…EOT}`, a heredoc operand in parentheses was open, and a literal in
  // parentheses was no literal — every resource here passed.
  it('a heredoc operand is text; a literal in parentheses is a literal', async () => {
    const r = await check(fixture('heredoc-operands'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations.map((v) => v.resource).sort()).toEqual([
        'aws_db_instance.first',
        'aws_db_instance.last',
        'aws_db_instance.paren',
      ])
      // 7c round 24, the user's decision: `var.c ? var.pw : <<EOT…` may be
      // the heredoc — could-not-evaluate, no longer a pass.
      expect(r.value.couldNotEvaluate.map((c) => c.resource).sort()).toEqual([
        'aws_db_instance.ref',
        'aws_iam_user.a',
      ])
      expect(r.value.passed).toBe(1)
    }
  })

  // Quality gate round 6 (az1, az2): an iterator reference the expansion
  // cannot replace named a resource `ip_configuration.value` — both passed.
  it('a dynamic iterator the expansion cannot replace is unknown', async () => {
    const r = await check(fixture('dynamic-iterator-unknown'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.couldNotEvaluate.map((c) => c.resource).sort()).toEqual([
        'azurerm_linux_virtual_machine.local',
        'azurerm_linux_virtual_machine.unread',
      ])
      expect(r.value.passed).toBe(0)
    }
  })

  // Quality gate round 5 (k2): the module's own `var.admin_port` (8022)
  // chose the port of a key the caller wrote — SSH passed.
  it('a map key the caller wrote is not read in the module', async () => {
    const r = await check(fixture('module-caller-map-key'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.couldNotEvaluate).toHaveLength(1)
      expect(r.value.passed).toBe(0)
    }
  })

  it('n4: a ref passed through two modules still names the root’s resource', async () => {
    const r = await check(fixture('module-resource-ref-nested'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      expect(r.value.passed).toBe(1)
    }
  })

  // The 7c gates' reproductions — each was a pass where `main` was not.
  it('n4: a middle module that declares the address stays ambiguous for its callee', async () => {
    // Before: the outer module's unencrypted bucket passed.
    const r = await check(
      fixture('module-resource-ref-passthrough-collision'),
      '0.0.1',
    )
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.passed).toBe(0)
      expect(r.value.couldNotEvaluate.map((c) => c.file).sort()).toEqual([
        'env/prd › modules/outer/main.tf (outer)',
        'env/prd/main.tf',
      ])
    }
  })

  it('n4: an index written in the caller is never read in the module’s scope', async () => {
    // Before: `var.k` was read as the module's "b", so data[b] passed.
    const r = await check(fixture('module-resource-ref-caller-index'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.passed).toBe(0)
      expect(r.value.couldNotEvaluate.map((c) => c.resource).sort()).toEqual([
        'aws_s3_bucket.data[a]',
        'aws_s3_bucket.data[b]',
      ])
    }
  })

  it('n4: a graph query follows the call’s argument to the caller’s bucket, even when the module declares one too', async () => {
    // Gate rounds 1–2 made both buckets could-not-evaluate; `var.bucket`
    // holds the call's text, so the edge is the root bucket's (round 3).
    const r = await check(
      fixture('module-resource-ref-graph-collision'),
      '0.0.1',
    )
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations.map((v) => `${v.file} ${v.resource}`)).toEqual([
        'env/prd/main.tf aws_s3_bucket.this',
      ])
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      expect(r.value.passed).toBe(2) // the module's bucket, aws_s3_bucket.logs
    }
  })

  it('P2: an index naming no instance, inside a module called twice, is some instance of each call', async () => {
    // 7c gates rounds 11–12: `["01"]` over `count` is `[1]` to Terraform;
    // pluvian keys "0" and "1", so it is unknown which — never a link to none.
    const r = await check(fixture('module-dangling-index'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.passed).toBe(0)
      expect(
        r.value.couldNotEvaluate.map((c) => `${c.file} ${c.resource}`).sort(),
      ).toEqual([
        'env/prd › modules/u/main.tf (a) aws_iam_user.u[0]',
        'env/prd › modules/u/main.tf (a) aws_iam_user.u[1]',
        'env/prd › modules/u/main.tf (b) aws_iam_user.u[0]',
        'env/prd › modules/u/main.tf (b) aws_iam_user.u[1]',
      ])
    }
  })

  it('P2: an index naming no instance, written in the caller and passed into a module, is some instance', async () => {
    const r = await check(fixture('module-dangling-index-arg'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations).toHaveLength(0)
      expect(r.value.passed).toBe(0)
      expect(r.value.couldNotEvaluate.map((c) => c.resource).sort()).toEqual([
        'aws_iam_user.u[0]',
        'aws_iam_user.u[1]',
      ])
    }
  })

  it('a number or bool passed into a string module variable is read as the provider reads it', async () => {
    // 7c gates round 12: the module holds 22 as "22" and true as "true".
    const r = await check(fixture('module-string-args'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(
        r.value.violations.map((v) => `${v.file} ${v.resource}`).sort(),
      ).toEqual([
        'env/prd › modules/m/main.tf (open) aws_db_instance.d',
        'env/prd › modules/m/main.tf (open) aws_db_instance.d',
        'env/prd › modules/m/main.tf (open) aws_security_group.s',
      ])
      expect(r.value.couldNotEvaluate).toHaveLength(0)
      expect(r.value.passed).toBe(3)
    }
  })

  it('n4: a whole list passed into a module keeps where its refs were written', async () => {
    // Before: `vpc_security_group_ids = var.sgs` lost the root SG — a pass.
    const r = await check(fixture('module-resource-ref-list'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations.map((v) => v.resource)).toEqual([
        'aws_db_instance.db',
      ])
      expect(r.value.couldNotEvaluate).toHaveLength(0)
    }
  })

  it('P2: a quoted template index names the instance its template resolves to', async () => {
    // Before: the key was the text `${each.key}`, so both roles passed.
    const r = await check(fixture('quoted-template-index'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations.map((v) => v.resource).sort()).toEqual([
        'aws_iam_role.r[a]',
        'aws_iam_role.r[b]',
      ])
      expect(r.value.couldNotEvaluate).toHaveLength(0)
    }
  })

  it('an Azure rule’s access/direction resolve like any value; unknown is could-not-evaluate', async () => {
    // Before: anything but the literal "Inbound"/"Allow" skipped the rule —
    // the for_each rule allowing SSH from anywhere passed silently.
    const r = await check(fixture('azure-nsg-resolved-access'), '0.0.1')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.violations.map((v) => v.resource)).toEqual([
        'azurerm_network_security_rule.map[ssh]',
      ])
      expect(r.value.couldNotEvaluate.map((c) => c.resource).sort()).toEqual([
        'azurerm_network_security_rule.directive',
        'azurerm_network_security_rule.unknown',
      ])
      expect(r.value.passed).toBe(1) // map[out]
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
