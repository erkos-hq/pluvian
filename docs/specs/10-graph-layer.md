# 10 — Graph Layer (dependency-graph rules)

Status: **Implemented (v1.9.26–29).** This document defined a new capability for
the pluvian engine: a **multi-hop dependency graph** over normalized resources,
enabling rule conditions that traverse chains of references (e.g. "no database
in a public subnet" requires walking `db → subnet → route_table → route → igw`).
It is the natural next capability after the per-resource + single-hop
association model in `06-engine-architecture.md`, and the one class of controls
no static Terraform tool currently does well.

Shipped: `buildGraph` + three conditions (`denyIfReachable`,
`denyIfSharedWith`, `denyIfReachableAttr`), bidirectional BFS, edge-type
classification (routing/security/encryption/structural), resource-type-aware
classification (`aws_nat_gateway.subnet_id` → structural), conditional edges
(honest `couldNotEvaluate` on partially-unresolvable chains), list-valued edge
traversal (`res.lists`), violation path detail for all three conditions, and the
first Azure graph rule (`no-vm-public-ip-reachable`: VM → NIC → public IP). The
doc below is the original design; where the implementation diverged (edge types,
conditional edges, list traversal, path detail), the divergences are noted
inline and the code (`src/engine/graph.ts`, `buildGraph`) is authoritative. Since
2.10.0, a reference inside something larger counts too: see "What a value names".

Read `06-engine-architecture.md` first — this doc extends its model.

## The problem: per-resource + single-hop is not enough

pluvian today evaluates each resource in isolation, with ONE cross-resource
primitive: `mustHaveAssociated` / `denyIfAssociated` (single-hop: "does a
child resource reference me via attribute X?"). This covers most CIS controls
— encryption, tags, ports, IAM, block presence. But a class of real-world
security controls requires **multi-hop traversal** through a chain of resource
references:

- **"No database in a public subnet"** — `aws_db_instance.subnet_id` →
  `aws_subnet` → `aws_route_table_association` (reverse: who references this
  subnet?) → `aws_route_table` → `aws_route.gateway_id` →
  `aws_internet_gateway`. Five hops, alternating forward + reverse.
- **"No shared SG between a public LB and a private DB"** — an
  `aws_security_group` referenced by both an `aws_lb` (public) and an
  `aws_db_instance` (private) → lateral-movement risk. Requires bidirectional
  traversal from the SG.
- **"A bucket must not use a KMS key that turns rotation off"** —
  `aws_s3_bucket` ← its encryption configuration → `aws_kms_key` → check the
  `enable_key_rotation` attribute.

AI-generated Terraform is notorious for these patterns — the LLM doesn't
understand network topology or transitive security implications. This is
exactly where a graph-aware governance tool adds unique value over Checkov /
TFSec (which are per-resource, not graph-traversing).

## Design principle: the graph is a post-normalize index

The graph does NOT replace the normalizer or the association index. It is a
**new index** built from the existing `NormalizedResource[]`, alongside the
association index (`engine/associations.ts` since 2.10.0):

```
normalize() → NormalizedResource[]
                ↓
    associationsOf()  →  Associations (single-hop)
    buildGraph()      →  ResourceGraph (multi-hop, NEW)
                ↓
    EvalContext { associations, graph, ... }
                ↓
    evaluate() — existing conditions use associations;
                 new conditions use graph
```

The existing conditions (`mustHaveAssociated`, `denyIfAssociated`) keep using
the association index (simpler, proven, sufficient for single-hop). Only the
new graph-aware conditions use the graph. This is additive — no existing rule
or condition changes behavior.

## The graph model

### Nodes

Each node is a normalized resource, identified by its scoped address
(`${moduleInstance(file)}\0${type}.${name}`, built by `scopeKey` in
`engine/graph.ts`). The module-instance scope (the file trace with its last
`.tf` replaced by its directory — `hcl/trace.ts`) isolates module instances;
a root directory and a followed-module instance live in disjoint key spaces
(a module key carries a NUL before its call label, so a root directory named
`foo (bar)` never aliases module `foo` called as `bar`) —
the same isolation principle as the v1.9.21 association-index fix. *(As
shipped through 2.4.4 the key was the raw file trace, which also split one
module across its `.tf` files and broke cross-file chains; fixed in 2.5.0.)* A graph edge from a root resource cannot
traverse into a submodule's resources (and vice-versa) unless connected
through a module-output edge (reserved for a future iteration).

### Edges

An edge represents a resource-reference relationship extracted from an
attribute: "What a value names" says which attributes have one. *(2.9.2:)* a
pattern here has to match the plain form only (`aws_subnet.a.id`): the other
forms that Terraform takes are written so right after parsing
(`hcl/references.ts`):

```typescript
interface GraphEdge {
  /** The resource that carries the reference (the source). */
  readonly from: string   // scoped address: `${file}|${type}.${name}`
  /** The resource being referenced (the target). */
  readonly to: string     // scoped address
  /** The attribute on `from` that carries the reference. */
  readonly via: string    // e.g. 'subnet_id', 'security_group_ids', 'gateway_id'
  /** Whether the reference chain was fully resolved. If false, traversal
   *  through this edge yields could-not-evaluate (not a definite verdict). */
  readonly conditional: boolean
}
```

**Edge types (shipped v1.9.27, refined through v1.9.29).** Each edge is
classified by its referencing attribute's semantic type — `routing` (network
reachability: subnet membership, a database's subnet group (2.10.0), route-table targeting, NIC
attachment, public IP), `security` (SG/NSG attachment), `encryption` (KMS targeting), or
`structural` (everything else, plus per-resource-type overrides like
`aws_nat_gateway.subnet_id`). `denyIfReachable` follows `routing` edges only;
`denyIfSharedWith` follows `security` from this resource, and any reference from the
other one; `denyIfReachableAttr` follows all. This
prevents false-positive over-connection (e.g. `vpc_id` linking every VPC
resource through the VPC node is `structural`, not a routing path). The
classification is resource-type-aware (`LINKS_BY_TYPE`) so a
deployment-ref that *reads* like a routing attr (`subnet_id` on a NAT gateway)
is correctly treated as structural. Additionally, **list-valued attrs are
traversed** (`res.lists`, not just scalar attributes) — so
`vpc_security_group_ids = [...]` and `network_interface_ids = [...]` create real
edges. An **unresolvable** typed edge degrades a query to `couldNotEvaluate`
(never a false pass).

### What a value names (2.10.0)

A pattern that looks for `type.name` in a text either misses a reference that is
inside something larger, or takes the first one for the whole value. So the value
of a typed attribute (the table `LINKS`) is read as an expression
(`hcl/resources-named.ts`), with three answers:

| The text | Is | What the graph has |
|---|---|---|
| `aws_subnet.a.id`, `element(aws_subnet.a[*].id, 0)`, `one([x])`, `try(x, null)` | `x` for certain | an edge |
| `var.on ? a : b`, `concat([a], [b])[0]` | one of those that it names | an edge that there **may** be, to each |
| `var.id`, `module.net.subnet_id`, `data.…`, `lower(x)`, `aws_vpc.v.default_security_group_id` | what it does not say | a value that is **not known** (`Open`) |

- **What is not listed is not known.** The reader has a list of functions that
  give what their arguments have. Any other one can give anything.
- **Another attribute of a resource is not that resource.** `aws_nat_gateway.n.subnet_id`
  is a subnet, and pluvian does not follow it. `id`, `arn`, `name` and the like are
  the resource (`IS_THE_RESOURCE`). An edge to that resource stays, as before
  2.10.0: an instance in the subnet of another instance is as public as that one.
- **An attribute without a type is a dependency** (`structural`, `depend`).
  `.denyIfReachableAttr()` follows it, `.denyIfSharedWith()` does for the other
  resource, and `.denyIfReachable()` does not. It is read as an expression too: an edge
  to what it names for certain, and one that there may be to each side of a
  conditional. But what is not known says nothing here: nearly every resource has such
  a value in its name or its description. Nor does a resource that is only `mentioned`
  in a part that is not read, as in a policy that has the ARN of a bucket and of a key.
  Counted, the mentioned ones add 90 could-not-evaluate to the 428 that three such
  rules have in 498 public folders, and no violation.
- **Such an attribute also has an edge to the first name in its text**, right after a
  `${`. It need not be a resource: two that name `module.bucket.id` are linked by it.
  A `var`, a `local`, a `data`, `terraform.workspace`, `path.module`, `count.index` and
  `each.value` are no such name (`NO_THING`): they are not one thing that both have.
- **`each.value` is the resource that `for_each` names**, if it names one and
  nothing more. It is written so right after parsing (`hcl/references.ts`).
- **A block that may not be there** (2.11.0). Each value is read with the outermost
  block round it that may not be there (`maybe` on `Held`, `engine/values.ts`). What it
  names for certain is then an edge that there may be, and the finding names the block.
  The same reference in a block that is there is certain. For `denyIfReachableAttr`, a
  value that it looks for in such a block is one that is not known.
- **What the call of a module gives** (`given` on a value) has the names of a module
  that called this one, and does not say of which. So its edges are ones that there
  may be: to the resource of that name here, and in each caller. A reference that
  the module wrote beside it is certain: with
  `for_each = [{ cidr = var.r, gateway = aws_internet_gateway.g.id }]`, only the
  first field is given. Each value is worked out a second time without what the call
  gave (`hcl/without-given.ts`), and has to be the same.

**The association rules read their values the same way** (`engine/associations.ts`),
with two differences. A text can be a resource, by its label (`texts`). And they take
one step, so the question is whether the value can be the name of *this* resource:

- An attribute of `a` is `a`: `aws_s3_bucket.a.bucket`, `aws_sqs_queue.a.url`,
  `aws_rds_cluster.a.master_user_secret[0].secret_arn`. For a rule on another type it is
  not known, as it can be the name of one of those.
- An attribute that is there to name something else is not known. Its words say so
  (`ANOTHER`): `aws_s3_bucket.a.logging[0].target_bucket`, `replicate_source_db`,
  `parent_id`, a tag.
- The `id` of a resource of another type is that resource, and not this one:
  `aws_api_gateway_stage.s.arn` says nothing of a load balancer. But it can have the name
  of this one if it is a part of it (`aws_s3_bucket_policy.a.id` is the name of the
  bucket) or of another provider (`random_pet.a.id`): not known.

A value that is not known counts for each resource of the project, as it can come from
anywhere.

**A value that is only one of several is no way between them.** With
`subnet_id = var.on ? private : public`, the resource may be in either subnet, but
a neighbour in the private one does not come to the public one by it. An edge
from an attribute that takes one resource has its value as `choice`, and a walk
does not come in by one edge of a choice and go out by another one.

**A value of another resource can count too.** An association with
`subnet_id = var.id` can be that of any subnet. It counts for a subnet of the same
module instance only where the association itself leads to what the rule looks for,
and where the subnet has no association that is certain: a subnet has one at most.
An association of which the table leads there only by a value that is not known
does not count.

### Where a way goes (2.10.0)

A way goes along an edge in both directions: from a subnet to the association that
names it, and on to its table. Three kinds of edge are different (`LINKS`,
`LINKS_BY_TYPE`):

| Edge | A way | Why |
|---|---|---|
| A database → its subnet group (`db_subnet_group_name`) → each of the `subnet_ids` | goes along it, and not back (`oneWay`) | A database can be put in each subnet of its group. But a machine in one of them is not in the others. |
| A route table or a route → what it leads to: a gateway, a peering, a network interface | starts or ends there for certain, and may go on (`onward`) | A private subnet sends its traffic to a machine that does the work of a NAT gateway, in a public subnet. That does not make the private one public. But a firewall in the same place lets in what comes from the internet, and the files do not say which of the two it is. |
| Something in a subnet → the subnet (`subnet_id`) | goes along it, ends there on the way back, and may go on (`isIn`) | From a subnet, a way goes on by its route table. A machine with an interface in a public subnet too can be a firewall, or not. And a machine without a public IP does not have that of its neighbour. |

For the last two kinds, a resource has a place of its own for each route that leads to
it, and for each subnet that it is in (`endOf`), with an edge that there may be to the
resource itself, or for something in a subnet, from the subnet to it. So a question can
start at a peering, and one that looks for a peering finds it. A way that goes on from
there is could-not-evaluate: `a route leads to aws_instance.nat, and what comes in by
that is not known`.

Three things are never a way on: the subnet of a NAT gateway, a NAT or egress-only
gateway that more than one route leads to, and an endpoint for S3 or DynamoDB, though each
route table can have an association with the same one.

All three kinds are also a dependency, in both directions, for the rules that follow
those.

A subnet group is named by a reference, or by a text that is the `name` of one of the
same module instance: `db_subnet_group_name = "main"`. If more than one has that name,
as in two regions, it is could-not-evaluate.

**Two instances of one block are two subnets.** `aws_subnet.all["private"].id` names
another one than `aws_subnet.all["public"].id`, so each has a place of its own
(`instanceAt`), and no way goes from the one to the other by the block itself. What names
the whole block, or does not say which of them (`[*]`, `[count.index]`, `[var.k]`), says it
of each. Two of them can have more than that in common, so a way from the one to the other
is could-not-evaluate:

- for subnets, the same route table, if neither has an association of its own. One
  association with `[count.index]` can give all of them one table, or each its own. Without
  one, they have the main table of the network.
- one thing that can be in several of them, or one for each that leads to the same
  (`joinsSeveral`): a load balancer with a `dynamic` block over the subnets, a transit
  gateway or peering that a route of each table leads to, also one that is not known.
  Interfaces with `count` always can, as one machine can have them all, also one that is
  not in the files. In a module that the one of the block calls, a resource can be one for
  each call, so there `count` is not asked. Not a NAT gateway: nothing comes in by one.

The second one counts if the value names the block without a key, or names nothing. All
this is for subnets and route tables (`byKey`), and for `.denyIfReachable()`: for
`.denyIfReachableAttr()` they are one block.

A value of a resource with `count` is another one for each instance too. So where such a
resource can join two others, `[a, b][count.index]` leads to both (`linkChoices`), and not
to one side only as a conditional does.

**One walk answers for all resources.** Each step can be taken in both ways, and so
can what is ruled out. So the graph walks from what the rule looks for, over the
edges that are certain: a resource that this walk comes to is a violation. Another
walk goes over all edges, from there and from the values that are not known: a
resource that only this one comes to is could-not-evaluate. (A walk before it finds
which unknown values of other resources count.) The finding names the values that
are not known on the shortest way there, five at most (`detail`).

What this does not see:

- The instances of the resource that has a value are one node: one association with
  `for_each` leads from each of its subnets to each of its tables. And a key that is not
  a plain text or number is that of each instance.
- An association with `count` or `for_each` counts for each subnet of the block that it
  names, also where it is for some of them only.
- A module output is not known (`module.net.subnet_id`): its resource is not
  followed into the module.
- A value that is not known and names nothing counts for the resources of its own
  module instance only. The one exception: it can join the instances of a block in a module
  that calls this one. Two values that a call gives to one resource, and that are not known,
  count as one there.
- A resource whose `count` is known to be 0 is not in the graph, so a value that
  names it is could-not-evaluate.
- Of the groups of subnets, only those of `db_subnet_group_name` are followed:
  `aws_db_subnet_group` and `aws_docdb_subnet_group`. A cluster instance that names its
  cluster and no group is not followed to the group of the cluster.
- A database without a group is in the default one of its account, which no file says.
  A text that no group of the project has as its name says nothing either.
- An `aws_vpc_endpoint` that lists its `route_table_ids` itself is no link: only the
  association is.
- A way over a peering to the internet gateway of the other network is
  could-not-evaluate, though AWS lets no traffic through there.

### Bidirectional adjacency

The graph supports traversal in BOTH directions:

- **Forward edges:** resource A's attribute points at resource B → edge `A → B`.
  Example: `db.subnet_id → aws_subnet.private`.
- **Reverse edges:** who points AT resource A? → edges `? → A`.
  Example: `aws_route_table_association` whose `subnet_id` matches
  `aws_subnet.private` → edge `association → subnet`.

Both are built from the same edge set; the reverse index is just the edges
keyed by `to` instead of `from`.

```typescript
interface ResourceGraph {
  /** Edges FROM each address (forward adjacency). */
  readonly forward: Map<string, GraphEdge[]>
  /** Edges TO each address (reverse adjacency). */
  readonly reverse: Map<string, GraphEdge[]>

  /** BFS: all addresses reachable from `start`, following edges in the
   *  given direction(s). Returns the set of reachable addresses + whether
   *  any path was conditional (unresolvable). */
  reachable(start: string, direction: 'forward' | 'reverse' | 'both'): ReachResult

  /** Does any resource of `targetType` appear in the reachable set? */
  canReach(start: string, targetType: string, direction: 'forward' | 'reverse' | 'both'): ReachResult

  /** The shortest path from `start` to any resource of `targetType`
   *  (for violation detail — "here is the chain that makes this public"). */
  pathTo(start: string, targetType: string, direction: 'forward' | 'reverse' | 'both'): GraphEdge[] | null
}

interface ReachResult {
  readonly reachable: boolean
  readonly conditional: boolean  // not reached, but it may be (2.10.0: with `because`)
}
```

The `direction` parameter is key for the DB-in-public-subnet case:
- Start at `aws_db_instance` → forward to `aws_subnet` (via `subnet_id`).
- From `aws_subnet` → **reverse** to find `aws_route_table_association` (who references this subnet?).
- From the association → forward to `aws_route_table` (via `route_table_id`).
- From route_table → forward through nested route blocks → `aws_route.gateway_id` → `aws_internet_gateway`.

So the traversal uses `direction: 'both'` — it walks forward AND reverse to
thread the chain.

## Edge construction (`buildGraph`)

```typescript
function buildGraph(resources: NormalizedResource[]): ResourceGraph {
  const forward = new Map<string, GraphEdge[]>()
  const reverse = new Map<string, GraphEdge[]>()

  for (const res of resources) {
    const fromAddr = assocKey(res.file, `${res.type}.${res.name}`)
    for (const [attr, value] of Object.entries(res.attributes)) {
      if (value.kind === 'unresolved' && value.resolvedRef) {
        const toAddr = assocKey(res.file, `${value.resolvedRef.type}.${value.resolvedRef.name}`)
        const edge: GraphEdge = { from: fromAddr, to: toAddr, via: attr, conditional: false }
        addEdge(forward, fromAddr, edge)
        addEdge(reverse, toAddr, edge)
      }
      // Also check the RESOURCE_REF fallback.
      // And the unresolvable-var case → conditional edge.
    }
  }
  return { forward, reverse, reachable, canReach, pathTo }
}
```

This was the first form. Since 2.10.0 a typed attribute is read as an expression
("What a value names"), as the association rules read theirs, and so is one without a
type. The graph is the generalized form (all edges, not just the one `via` per
condition).

## New condition types

### `denyIfReachable`

The core graph-aware condition. Fires if the resource can reach a target
type through any chain of references.

```typescript
| {
    readonly kind: 'denyIfReachable'
    readonly targetType: AnyResource
    readonly direction?: 'forward' | 'reverse' | 'both'  // default: 'both'
  }
```

Evaluation:
```typescript
function evalDenyIfReachable(c, r, ctx): ConditionOutcome {
  const start = assocKey(r.file, `${r.type}.${r.name}`)
  const result = ctx.graph.canReach(start, c.targetType, c.direction ?? 'both')
  if (result.reachable)
    return { kind: 'violation', detail: `reachable to ${c.targetType}` }
  if (result.conditional)
    return { kind: 'cannotEvaluate', reason: `whether there is a path to ${c.targetType} is not known` }
  return { kind: 'pass' }
}
```

### `denyIfSharedWith`

Bidirectional: fires if this resource shares a referenced resource (e.g. a
security group) with a resource of a different trust level.

```typescript
| {
    readonly kind: 'denyIfSharedWith'
    readonly sharedType: AnyResource     // e.g. aws_security_group
    readonly otherType: AnyResource      // e.g. aws_lb (the "public" side)
  }
```

Evaluation: find all resources of `sharedType` that reference this resource
(reverse). For each, check if any resource of `otherType` also references it
(reverse from the shared resource). If yes → the SG is shared between this
resource and the other type → violation.

## Degradation rules (the discipline stays)

| Situation | Edge state | Query result | Evaluator outcome |
|---|---|---|---|
| Chain fully resolved (all refs concrete) | All edges certain | `reachable: true` | **violation** |
| A way to the target over an edge that there may be, or to a value that is not known (2.10.0) | Some edges `possible`, or an `Open` value | `reachable: false, conditional: true, because` | **could-not-evaluate** |
| The attribute that `denyIfReachableAttr` reads is not known, or not the same in each instance (2.10.0) | All edges certain | `reachable: false, conditional: true, because` | **could-not-evaluate** |
| No path exists | No edges to traverse | both `false` | **pass** (definite absence) |

This preserves pluvian's core discipline: **never a guess, never a false
verdict.** A partially-resolved chain degrades to CNE, not a violation and
not a pass.

## The worked examples

### Example 1: No DB in a public subnet

```ts
rule()
  .id('no-db-in-public-subnet')
  .resource(AwsResource.DbInstance)
  .denyIfReachable(AwsResource.InternetGateway)
  .message('Database instances must not be in a public subnet')
  .rationale('CIS AWS — isolate data stores from direct internet access')
```

The graph traversal (direction: 'both'):
1. `aws_db_instance.this` → forward via `db_subnet_group_name` → `aws_db_subnet_group.main` (2.10.0: before, the rule passed every database that names its group)
2. `aws_db_subnet_group.main` → forward via `subnet_ids` → `aws_subnet.a`
3. `aws_subnet.a` → **reverse** → `aws_route_table_association` (whose `subnet_id` matches)
4. association → forward via `route_table_id` → `aws_route_table.main`
5. route_table → forward through nested `route` block → `gateway_id` → `aws_internet_gateway.igw`
6. Target type `aws_internet_gateway` reached → **violation**.

If any edge in the chain is unresolvable (e.g. `subnet_ids = var.x` with no
default) → **could-not-evaluate**.

### Example 2: No shared SG between public LB and private DB

```ts
rule()
  .id('no-sg-shared-lb-db')
  .resource(AwsResource.DbInstance)
  .denyIfSharedWith(AwsResource.SecurityGroup, AwsResource.Lb)
  .message('DB security groups must not be shared with public load balancers')
  .rationale('Lateral-movement prevention — isolate trust boundaries')
```

The graph traversal:
1. `aws_db_instance.this` → reverse → find `aws_security_group` referenced by this DB (via `vpc_security_group_ids`).
2. For each SG → reverse → is it also referenced by an `aws_lb`?
3. If yes → the SG bridges a public LB and a private DB → **violation**.

### Example 3: A bucket must not use a key that turns rotation off

This is a graph traversal + attribute check (the condition traverses to the
KMS key, then checks its `enable_key_rotation` attribute). This requires a new
condition type that combines traversal with an attribute check:

```ts
| {
    readonly kind: 'denyIfReachableAttr'
    readonly targetType: AnyResource
    readonly attr: AnyAttribute
    readonly values: (string | number)[]
  }
```

Traversal to `targetType` → check its `attr` → if in `values` → violation.

```ts
rule()
  .id('bucket-key-rotation')
  .resource(AwsResource.S3Bucket)
  .denyIfReachableAttr(AwsResource.KmsKey, AwsAttribute.EnableKeyRotation, 'false')
  .message('A bucket must not use a KMS key that turns rotation off')
```

It checks what is written. A key that leaves `enable_key_rotation` out does not rotate
either, and passes: a rule on the keys themselves (`.mustBeTrue()`) reports it.

*(Until 2.10.0 the example, and a rule of `dataProtection`, asked for
`key_manager = "AWS"`. No `aws_kms_key` has that attribute: AWS says who manages a key,
and only the data source `aws_kms_key` gives it. So the rule never failed.)*

## Performance

- **Graph construction:** O(R × A) where R = resources, A = avg attributes per resource. For 1200 resources × ~10 attrs = ~12k iterations. Sub-10ms (same class as the association index).
- **Query (BFS/DFS):** O(V + E) per rule since 2.10.0, not per resource: one walk
  back from the target answers for all of them ("What a value names"). `denyIfSharedWith`
  looks only at the groups of its own resource.

## Module boundaries

Edges are scoped by `scopeKey(file, address)` — the module-instance scope
shared with the association index (2.5.0; the v1.9.21 fix keyed by file). A forward edge from a root resource
can only reach resources in the same module instance. Cross-module
references (via `module.x.y` outputs) are a future edge type
(`module-output`) — not in v1.

This prevents the cross-module aliasing false-positive that v1.9.21 fixed
for associations: a submodule's `aws_iam_role_policy` referencing
`aws_iam_role.this` only links to the role in its OWN module.

## Relationship to existing architecture

| Existing | Graph layer relationship |
|---|---|
| `associationsOf` (single-hop) | The graph generalizes it (multi-hop). Both coexist; existing conditions use associations, new conditions use graph. |
| `resourcesNamed` | Shared since 2.10.0 — it says which resources the text of a value names. |
| `scopeKey` (module-instance scoping; `assocKey` before 2.5.0) | Shared — module isolation for graph edges and associations. |
| `conditionalBlocks` | Same degradation principle (conditional → CNE) extended to graph edges. |
| `EvalContext` | Gets a new `graph` field alongside `associations`. |

## Implementation phases

1. **`buildGraph` + `ResourceGraph`** — the data structure + BFS/DFS queries.
   No conditions yet; unit-test the graph construction against hand-built
   `NormalizedResource[]` with known topology.
2. **`denyIfReachable`** — the first condition evaluator. Integration-test
   against `.tf` fixtures with known public/private subnet topology (a
   violating fixture + a passing fixture).
3. **`denyIfSharedWith`** — the SG-shared condition.
4. **`denyIfReachableAttr`** — traversal + attribute check (KMS key rotation).
5. **Pre-computed public-subnet set** — the perf optimization for the hottest
   query. *(2.10.0: not needed, as one walk answers for all resources.)*
6. **Edge types** (future) — `references` / `attached` / `routes` for rules
   that need to distinguish the semantic nature of connections.

## What this doc does NOT decide

- **Module-output edges.** Cross-module graph traversal (a root resource
  reaching into a followed module's resources via `module.x.y` outputs) is
  reserved for a future iteration. v1 is intra-module only.
- **The exact `.tf` fixture set.** The implementation TDD phase will
  design fixtures with known topology (violating: DB in public subnet;
  passing: DB in private subnet with NAT gateway; conditional: subnet_id
  via unresolved var).
- **Cross-cloud graph rules.** The initial conditions target AWS (the
  subnet/route/IGW topology is AWS-specific). Azure/GCP equivalents
  (NSG/subnet, GCP firewall/network) follow the same graph model but need
  cloud-specific edge extraction.

## See also

- `06-engine-architecture.md` — the pipeline, ROP rules, the association
  model this extends.
- `02-spec-dsl.md` — the Condition discriminated union (this doc adds new
  members).
- `docs/ROADMAP.md` → "Future directions" → "v2 graph layer" — the
  roadmap entry this design satisfies.
