import { describe, it, expect } from 'vitest'
import { buildGraph, scopeKey, soleInstance } from './graph'
import { ListInfo, NormalizedResource, NormalizedValue } from '../hcl/model'
import { buildScope, normalize } from '../hcl/normalize'
import { moduleInstance } from '../hcl/trace'

/** Build a NormalizedResource with the given type/name/file + attributes. */
const res = (
  type: string,
  name: string,
  attrs: Record<string, NormalizedValue> = {},
  file = 'main.tf',
): NormalizedResource => ({
  type: type as never,
  name,
  file,
  line: 1,
  ingress: [],
  tags: { kind: 'resolved', keys: [] },
  attributes: attrs,
})

/** Attach list-valued attrs (e.g. `network_interface_ids = [...]`) to a resource. */
const withLists = (
  r: NormalizedResource,
  lists: Record<string, ListInfo>,
): NormalizedResource => ({ ...r, lists })

/** An unresolved attribute that resolves to a resource ref (a graph edge). */
const ref = (expr: string, type: string, name: string): NormalizedValue => ({
  kind: 'unresolved',
  expr,
  resolvedRef: { type, name },
})

/** The engine's scoped node key for a resource declared in `file`. */
const addr = (type: string, name: string, file = 'main.tf') =>
  scopeKey(file, `${type}.${name}`)

// 7c test gate round 14: `buildAssociations` keys a ref by the one module
// instance it names; among several candidates it names none (n4).
describe('soleInstance — the one module instance a ref names', () => {
  const file = 'modules/x/main.tf'
  const ref = { type: 'aws_s3_bucket', name: 'b' }

  it('is the referring file’s own instance when the ref was not passed in', () => {
    expect(soleInstance(file, ref)).toBe(moduleInstance(file))
  })

  it('is the instance a passed-in ref came from', () => {
    expect(soleInstance(file, { ...ref, origin: 'env/prd' })).toBe('env/prd')
  })

  it('is the one candidate when there is one', () => {
    expect(soleInstance(file, { ...ref, origin: ['env/prd'] })).toBe('env/prd')
  })

  it('is none among several candidates', () => {
    expect(
      soleInstance(file, { ...ref, origin: ['env/prd', file] }),
    ).toBeUndefined()
  })
})

describe('buildGraph — graph construction', () => {
  it('builds a forward edge from a resolvedRef attribute', () => {
    const db = res('aws_db_instance', 'db', {
      subnet_id: ref('${aws_subnet.public.id}', 'aws_subnet', 'public'),
    })
    const subnet = res('aws_subnet', 'public')
    const g = buildGraph([db, subnet])
    // Forward: db → subnet (via subnet_id).
    expect(
      g.canReach(addr('aws_db_instance', 'db'), 'aws_subnet', 'forward'),
    ).toEqual({ reachable: true, conditional: false })
  })

  it('builds a reverse edge (who references this resource?)', () => {
    const db = res('aws_db_instance', 'db', {
      subnet_id: ref('${aws_subnet.public.id}', 'aws_subnet', 'public'),
    })
    const subnet = res('aws_subnet', 'public')
    const g = buildGraph([db, subnet])
    // Reverse from subnet: who points at me? → the db.
    expect(
      g.canReach(addr('aws_subnet', 'public'), 'aws_db_instance', 'reverse'),
    ).toEqual({ reachable: true, conditional: false })
  })

  it('a resource with no ref attributes has no outgoing edges', () => {
    const standalone = res('aws_s3_bucket', 'data', {
      bucket: { kind: 'literal', value: 'data' },
    })
    const g = buildGraph([standalone])
    expect(
      g.canReach(addr('aws_s3_bucket', 'data'), 'aws_iam_role', 'both'),
    ).toEqual({ reachable: false, conditional: false })
  })
})

describe('buildGraph — multi-hop traversal (the killer use case)', () => {
  // Topology: db → subnet → (reverse) route_table_association → route_table → route → IGW.
  // This is the "no DB in a public subnet" chain — 5 hops, bidirectional.
  const topology = (): NormalizedResource[] => [
    res('aws_db_instance', 'public_db', {
      subnet_id: ref('${aws_subnet.public.id}', 'aws_subnet', 'public'),
    }),
    res('aws_subnet', 'public'),
    // The association points AT the subnet (forward: assoc → subnet).
    res('aws_route_table_association', 'rta', {
      subnet_id: ref('${aws_subnet.public.id}', 'aws_subnet', 'public'),
      route_table_id: ref('${aws_route_table.rt.id}', 'aws_route_table', 'rt'),
    }),
    res('aws_route_table', 'rt'),
    // The route references the IGW (forward: rt → igw via gateway_id attr).
    // NOTE: routes are nested blocks, not top-level resources. For this test
    // we model the route's gateway_id as an attribute on the route_table
    // (simplification — the real flatten already extracts nested attrs).
    res('aws_route_table', 'rt', {
      gateway_id: ref(
        '${aws_internet_gateway.igw.id}',
        'aws_internet_gateway',
        'igw',
      ),
    }),
    res('aws_internet_gateway', 'igw'),
  ]

  it('a DB in a public subnet can reach an Internet Gateway (bidirectional)', () => {
    const g = buildGraph(topology())
    // db → forward → subnet → reverse → rta → forward → rt → forward → igw.
    expect(
      g.canReach(
        addr('aws_db_instance', 'public_db'),
        'aws_internet_gateway',
        'both',
      ),
    ).toEqual({ reachable: true, conditional: false })
  })

  it('forward-only traversal does NOT reach the IGW (needs reverse hops)', () => {
    const g = buildGraph(topology())
    // db → forward → subnet. Can't reverse to find the association.
    expect(
      g.canReach(
        addr('aws_db_instance', 'public_db'),
        'aws_internet_gateway',
        'forward',
      ),
    ).toEqual({ reachable: false, conditional: false })
  })

  it('a private DB (no route to an IGW) does NOT reach the Internet Gateway', () => {
    const privateTopology: NormalizedResource[] = [
      res('aws_db_instance', 'private_db', {
        subnet_id: ref('${aws_subnet.private.id}', 'aws_subnet', 'private'),
      }),
      res('aws_subnet', 'private'),
      res('aws_route_table_association', 'rta_private', {
        subnet_id: ref('${aws_subnet.private.id}', 'aws_subnet', 'private'),
        route_table_id: ref(
          '${aws_route_table.rt_private.id}',
          'aws_route_table',
          'rt_private',
        ),
      }),
      // Private route table routes to a NAT gateway, NOT an IGW.
      res('aws_route_table', 'rt_private', {
        nat_gateway_id: ref(
          '${aws_nat_gateway.nat.id}',
          'aws_nat_gateway',
          'nat',
        ),
      }),
      res('aws_nat_gateway', 'nat'),
    ]
    const g = buildGraph(privateTopology)
    expect(
      g.canReach(
        addr('aws_db_instance', 'private_db'),
        'aws_internet_gateway',
        'both',
      ),
    ).toEqual({ reachable: false, conditional: false })
  })
})

describe('buildGraph — module-scope isolation', () => {
  it('edges do NOT cross module boundaries (file-trace scoping)', () => {
    // A root DB referencing a root subnet (same module = same file).
    const rootDb = res(
      'aws_db_instance',
      'db',
      { subnet_id: ref('${aws_subnet.sub.id}', 'aws_subnet', 'sub') },
      'main.tf',
    )
    const rootSubnet = res('aws_subnet', 'sub', {}, 'main.tf')
    // A submodule IGW (different file-trace → different scope).
    const modIgw = res(
      'aws_internet_gateway',
      'igw',
      {},
      'modules/x/main.tf (x)',
    )

    const g = buildGraph([rootDb, rootSubnet, modIgw])
    // Root resources can reach root resources (same scope).
    expect(
      g.canReach(
        addr('aws_db_instance', 'db', 'main.tf'),
        'aws_subnet',
        'both',
      ),
    ).toEqual({ reachable: true, conditional: false })
    // Root resources CANNOT reach the submodule's IGW (different scope).
    expect(
      g.canReach(
        addr('aws_db_instance', 'db', 'main.tf'),
        'aws_internet_gateway',
        'both',
      ),
    ).toEqual({ reachable: false, conditional: false })
  })
})

describe('buildGraph — multiple edges from one resource', () => {
  it('a resource with multiple ref attrs creates multiple edges', () => {
    const ec2 = res('aws_instance', 'web', {
      subnet_id: ref('${aws_subnet.main.id}', 'aws_subnet', 'main'),
      vpc_security_group_ids: ref(
        '${aws_security_group.sg.id}',
        'aws_security_group',
        'sg',
      ),
    })
    const subnet = res('aws_subnet', 'main')
    const sg = res('aws_security_group', 'sg')
    const g = buildGraph([ec2, subnet, sg])
    // EC2 can reach both the subnet and the SG.
    expect(
      g.canReach(addr('aws_instance', 'web'), 'aws_subnet', 'forward'),
    ).toEqual({ reachable: true, conditional: false })
    expect(
      g.canReach(addr('aws_instance', 'web'), 'aws_security_group', 'forward'),
    ).toEqual({ reachable: true, conditional: false })
  })
})

describe('buildGraph — resource-type-aware edge classification (NAT subnet_id)', () => {
  it('aws_nat_gateway.subnet_id is structural, not a routing path', () => {
    // The documented false positive: a private DB egresses through a NAT.
    // The NAT is DEPLOYED in a public subnet (it needs a public IP), but
    // transit traffic does not follow the NAT's deployment subnet — it routes
    // TO the NAT via route tables. Classify by attr name + resource type so
    // NAT.subnet_id → structural (excluded from routing queries).
    const topo = (): NormalizedResource[] => [
      res('aws_db_instance', 'priv_db', {
        subnet_id: ref('${aws_subnet.priv.id}', 'aws_subnet', 'priv'),
      }),
      res('aws_subnet', 'priv'),
      res('aws_route_table_association', 'rta_priv', {
        subnet_id: ref('${aws_subnet.priv.id}', 'aws_subnet', 'priv'),
        route_table_id: ref(
          '${aws_route_table.rt_priv.id}',
          'aws_route_table',
          'rt_priv',
        ),
      }),
      res('aws_route_table', 'rt_priv', {
        nat_gateway_id: ref(
          '${aws_nat_gateway.nat.id}',
          'aws_nat_gateway',
          'nat',
        ),
      }),
      res('aws_nat_gateway', 'nat', {
        subnet_id: ref('${aws_subnet.pub.id}', 'aws_subnet', 'pub'),
      }),
      res('aws_subnet', 'pub'),
      res('aws_route_table_association', 'rta_pub', {
        subnet_id: ref('${aws_subnet.pub.id}', 'aws_subnet', 'pub'),
        route_table_id: ref(
          '${aws_route_table.rt_pub.id}',
          'aws_route_table',
          'rt_pub',
        ),
      }),
      res('aws_route_table', 'rt_pub', {
        gateway_id: ref(
          '${aws_internet_gateway.igw.id}',
          'aws_internet_gateway',
          'igw',
        ),
      }),
      res('aws_internet_gateway', 'igw'),
    ]
    const g = buildGraph(topo())
    expect(
      g.canReach(
        addr('aws_db_instance', 'priv_db'),
        'aws_internet_gateway',
        'both',
        ['routing'],
      ),
    ).toEqual({ reachable: false, conditional: false })
  })

  it('aws_db_instance.subnet_id stays routing (the governed case)', () => {
    const g = buildGraph([
      res('aws_db_instance', 'db', {
        subnet_id: ref('${aws_subnet.pub.id}', 'aws_subnet', 'pub'),
      }),
      res('aws_subnet', 'pub'),
      res('aws_route_table_association', 'rta', {
        subnet_id: ref('${aws_subnet.pub.id}', 'aws_subnet', 'pub'),
        route_table_id: ref(
          '${aws_route_table.rt.id}',
          'aws_route_table',
          'rt',
        ),
      }),
      res('aws_route_table', 'rt', {
        gateway_id: ref(
          '${aws_internet_gateway.igw.id}',
          'aws_internet_gateway',
          'igw',
        ),
      }),
      res('aws_internet_gateway', 'igw'),
    ])
    expect(
      g.canReach(
        addr('aws_db_instance', 'db'),
        'aws_internet_gateway',
        'both',
        ['routing'],
      ),
    ).toEqual({ reachable: true, conditional: false })
  })
})

describe('buildGraph — conditional edges (honest could-not-evaluate)', () => {
  const opaque = (expr: string): NormalizedValue => ({
    kind: 'unresolved',
    expr,
  })

  it('an unresolvable routing ref makes a routing query conditional (CNE)', () => {
    const g = buildGraph([
      res('aws_db_instance', 'db', {
        subnet_id: opaque('${var.subnet_id}'),
      }),
    ])
    expect(
      g.canReach(
        addr('aws_db_instance', 'db'),
        'aws_internet_gateway',
        'both',
        ['routing'],
      ),
    ).toEqual({ reachable: false, conditional: true })
  })

  it('a fully-resolved chain that misses the target is a definite pass', () => {
    const g = buildGraph([
      res('aws_db_instance', 'db', {
        subnet_id: ref('${aws_subnet.priv.id}', 'aws_subnet', 'priv'),
      }),
      res('aws_subnet', 'priv'),
      res('aws_nat_gateway', 'nat'),
    ])
    expect(
      g.canReach(
        addr('aws_db_instance', 'db'),
        'aws_internet_gateway',
        'both',
        ['routing'],
      ),
    ).toEqual({ reachable: false, conditional: false })
  })

  it('an unresolvable security ref does NOT make a routing query conditional', () => {
    const g = buildGraph([
      res('aws_db_instance', 'db', {
        vpc_security_group_ids: opaque('${var.sg}'),
      }),
    ])
    expect(
      g.canReach(
        addr('aws_db_instance', 'db'),
        'aws_internet_gateway',
        'both',
        ['routing'],
      ),
    ).toEqual({ reachable: false, conditional: false })
  })

  it('an unresolvable security ref makes a sharedWith query conditional', () => {
    const g = buildGraph([
      res('aws_db_instance', 'db', {
        vpc_security_group_ids: opaque('${var.sg}'),
      }),
    ])
    expect(
      g.sharedWith(
        addr('aws_db_instance', 'db'),
        'aws_security_group',
        'aws_lb',
      ),
    ).toEqual({ reachable: false, conditional: true })
  })

  it('an unresolvable encryption ref makes a reachableAttr query conditional', () => {
    const g = buildGraph([
      res('aws_s3_bucket', 'data', {
        kms_master_key_id: opaque('${var.key_id}'),
      }),
    ])
    expect(
      g.reachableAttr(
        addr('aws_s3_bucket', 'data'),
        'aws_kms_key',
        'key_manager',
        ['AWS'],
        'both',
      ),
    ).toEqual({ reachable: false, conditional: true })
  })
})

// n4: a ref passed into a module points at the resource where it was WRITTEN.
describe('buildGraph — a ref passed into a module (n4)', () => {
  const ROOT_FILE = 'env/prd/main.tf'
  const CHILD_FILE = 'env/prd › modules/db/main.tf (db)'
  const OTHER_FILE = 'env/prd › modules/other/main.tf (other)'
  const BOTH = [moduleInstance(CHILD_FILE), moduleInstance(ROOT_FILE)]
  const passed = (origin: string | readonly string[]): NormalizedValue => ({
    kind: 'unresolved',
    expr: '${aws_subnet.public.id}',
    resolvedRef: { type: 'aws_subnet', name: 'public', origin },
  })
  const routing = (g: ReturnType<typeof buildGraph>) =>
    g.canReach(
      addr('aws_db_instance', 'db', CHILD_FILE),
      'aws_subnet',
      'forward',
      ['routing'],
    )

  it('an edge to the origin instance’s resource', () => {
    const g = buildGraph([
      res(
        'aws_db_instance',
        'db',
        { subnet_id: passed('env/prd') },
        CHILD_FILE,
      ),
      res('aws_subnet', 'public', {}, ROOT_FILE),
    ])
    expect(routing(g)).toEqual({ reachable: true, conditional: false })
  })

  it('an ambiguous origin is no edge, and a query that follows it is conditional', () => {
    const g = buildGraph([
      res('aws_db_instance', 'db', { subnet_id: passed(BOTH) }, CHILD_FILE),
      res('aws_subnet', 'public', {}, ROOT_FILE),
      res('aws_subnet', 'public', {}, CHILD_FILE),
    ])
    expect(routing(g)).toEqual({ reachable: false, conditional: true })
  })

  // Found by the 7c quality gate: the bucket a query starts from never
  // visits the referring node, so marking only that node hid the ambiguity
  // (and a structural edge was not marked at all).
  it('an ambiguous structural ref makes a query from either candidate conditional', () => {
    const SSE = 'aws_s3_bucket_server_side_encryption_configuration'
    const g = buildGraph([
      res(
        SSE,
        'one',
        {
          bucket: {
            kind: 'unresolved',
            expr: '${aws_s3_bucket.this.id}',
            resolvedRef: { type: 'aws_s3_bucket', name: 'this', origin: BOTH },
          },
          kms_master_key_id: {
            kind: 'unresolved',
            expr: '${aws_kms_key.weak.arn}',
            resolvedRef: {
              type: 'aws_kms_key',
              name: 'weak',
              origin: 'env/prd',
            },
          },
        },
        CHILD_FILE,
      ),
      res('aws_s3_bucket', 'this', {}, ROOT_FILE),
      res('aws_s3_bucket', 'this', {}, CHILD_FILE),
      res('aws_s3_bucket', 'this', {}, OTHER_FILE),
      res('aws_s3_bucket', 'other', {}, ROOT_FILE),
      res(
        'aws_kms_key',
        'weak',
        { key_manager: { kind: 'literal', value: 'AWS' } },
        ROOT_FILE,
      ),
    ])
    const weakKey = (file: string, name = 'this') =>
      g.reachableAttr(
        addr('aws_s3_bucket', name, file),
        'aws_kms_key',
        'key_manager',
        ['AWS'],
        'both',
      )
    expect(weakKey(ROOT_FILE)).toEqual({ reachable: false, conditional: true })
    expect(weakKey(CHILD_FILE)).toEqual({ reachable: false, conditional: true })
    expect(weakKey(ROOT_FILE, 'other')).toEqual({
      reachable: false,
      conditional: false,
    })
    // Quality gate round 2: the same address in an unrelated module is not
    // a candidate — it keeps its verdict.
    expect(weakKey(OTHER_FILE)).toEqual({
      reachable: false,
      conditional: false,
    })
  })
})

// Quality gate round 2: a value that selects among resources — a directive's
// branches, a bare conditional's operands — names one of them, unknown which.
// A structural attr (`bucket`) was no edge and no mark: a `reachableAttr`
// query from either bucket passed (the directive form was a violation on
// `main`, the conditional form passed there too).
describe('buildGraph — a value that selects among resources', () => {
  const SSE = 'aws_s3_bucket_server_side_encryption_configuration'
  const graphOf = (bucket: string) => {
    const parsed = {
      variable: { c: [{}] },
      resource: {
        aws_s3_bucket: { a: [{}], b: [{}], c: [{}] },
        aws_kms_key: { k: [{ key_manager: 'AWS' }] },
        [SSE]: {
          s: [{ bucket, kms_master_key_id: '${aws_kms_key.k.arn}' }],
        },
      },
    }
    return buildGraph(
      normalize(parsed as never, 'main.tf', '', buildScope([parsed as never])),
    )
  }
  const weakKey = (g: ReturnType<typeof buildGraph>, name: string) =>
    g.reachableAttr(
      addr('aws_s3_bucket', name),
      'aws_kms_key',
      'key_manager',
      ['AWS'],
      'both',
    )

  it('either candidate is conditional; another resource keeps its verdict', () => {
    for (const bucket of [
      '%{if var.c}${aws_s3_bucket.a.id}%{else}${aws_s3_bucket.b.id}%{endif}',
      '${var.c ? aws_s3_bucket.a.id : aws_s3_bucket.b.id}',
    ]) {
      const g = graphOf(bucket)
      expect(weakKey(g, 'a')).toEqual({ reachable: false, conditional: true })
      expect(weakKey(g, 'b')).toEqual({ reachable: false, conditional: true })
      expect(weakKey(g, 'c')).toEqual({ reachable: false, conditional: false })
    }
  })

  // 7c test gate round 4: a function-call operand is open, and its refs are
  // still candidates — the bucket it names may reach the weak key.
  it('a ref inside an operand that calls a function is a candidate', () => {
    const g = graphOf(
      '${var.c ? one([aws_s3_bucket.b.id]) : aws_s3_bucket.a.id}',
    )
    expect(weakKey(g, 'a')).toEqual({ reachable: false, conditional: true })
    expect(weakKey(g, 'b')).toEqual({ reachable: false, conditional: true })
  })
})

// Quality gate round 3: marking every candidate NODE unknown spread the
// unknown to queries that reach that node over definite edges (g8, g9); an
// open conditional with no candidate marked even a structural attr (g21).
// A candidate is a POSSIBLE edge: a target reached over definite edges is
// reached; one reached only through a possible edge is conditional.
describe('buildGraph — a candidate is a possible edge', () => {
  const SSE = 'aws_s3_bucket_server_side_encryption_configuration'
  const graphOf = (parsed: Record<string, unknown>) =>
    buildGraph(
      normalize(parsed as never, 'main.tf', '', buildScope([parsed as never])),
    )
  const weakKey = (g: ReturnType<typeof buildGraph>, name: string) =>
    g.reachableAttr(
      addr('aws_s3_bucket', name),
      'aws_kms_key',
      'key_manager',
      ['AWS'],
      'both',
    )
  const sharesWithLb = (g: ReturnType<typeof buildGraph>) =>
    g.sharedWith(addr('aws_db_instance', 'db'), 'aws_security_group', 'aws_lb')

  it('a definite path keeps its verdict when a candidate edge reaches the same node (g8)', () => {
    const g = graphOf({
      variable: { use_cmk: [{}] },
      resource: {
        aws_s3_bucket: { a: [{}], b: [{}] },
        aws_kms_key: { shared: [{ key_manager: 'CUSTOMER' }] },
        [SSE]: {
          sa: [
            {
              bucket: '${aws_s3_bucket.a.id}',
              kms_master_key_id: '${aws_kms_key.shared.arn}',
            },
          ],
          sb: [
            {
              bucket: '${aws_s3_bucket.b.id}',
              kms_master_key_id:
                '${var.use_cmk ? aws_kms_key.shared.arn : null}',
            },
          ],
        },
      },
    })
    expect(weakKey(g, 'a')).toEqual({ reachable: false, conditional: false })
    expect(weakKey(g, 'b')).toEqual({ reachable: false, conditional: false })
  })

  it('a target reached only through a candidate edge is conditional', () => {
    const g = graphOf({
      variable: { use_cmk: [{}] },
      resource: {
        aws_s3_bucket: { a: [{}] },
        aws_kms_key: { weak: [{ key_manager: 'AWS' }] },
        [SSE]: {
          sa: [
            {
              bucket: '${aws_s3_bucket.a.id}',
              kms_master_key_id: '${var.use_cmk ? aws_kms_key.weak.arn : null}',
            },
          ],
        },
      },
    })
    expect(weakKey(g, 'a')).toEqual({ reachable: false, conditional: true })
  })

  it('an open conditional that names no resource adds nothing to a structural attr (g21)', () => {
    const g = graphOf({
      variable: { use_name_prefix: [{}], name: [{}] },
      resource: {
        aws_s3_bucket: {
          a: [{ bucket: '${var.use_name_prefix ? null : var.name}' }],
        },
        aws_kms_key: { k: [{ key_manager: 'CUSTOMER' }] },
        [SSE]: {
          sa: [
            {
              bucket: '${aws_s3_bucket.a.id}',
              kms_master_key_id: '${aws_kms_key.k.arn}',
            },
          ],
        },
      },
    })
    expect(weakKey(g, 'a')).toEqual({ reachable: false, conditional: false })
  })

  it('a security group another kind of resource may use is not shared with a load balancer (g9)', () => {
    const g = graphOf({
      variable: { c: [{}] },
      resource: {
        aws_security_group: { db: [{}], fn: [{}] },
        aws_db_instance: {
          db: [{ vpc_security_group_ids: ['${aws_security_group.db.id}'] }],
        },
        aws_lambda_function: {
          f: [
            {
              vpc_config: [
                {
                  security_group_ids: [
                    '${var.c ? aws_security_group.db.id : aws_security_group.fn.id}',
                  ],
                },
              ],
            },
          ],
        },
      },
    })
    expect(sharesWithLb(g)).toEqual({ reachable: false, conditional: false })
  })

  it('a load balancer that may use the database’s group is conditional — a list operand, a list item (g10, g14)', () => {
    for (const lb of [
      {
        security_groups:
          '${var.public ? [aws_security_group.a.id] : [aws_security_group.b.id]}',
      },
      {
        security_groups: [
          '${var.public ? aws_security_group.a.id : aws_security_group.b.id}',
        ],
      },
    ]) {
      const g = graphOf({
        variable: { public: [{}] },
        resource: {
          aws_security_group: { a: [{}], b: [{}] },
          aws_db_instance: {
            db: [{ vpc_security_group_ids: ['${aws_security_group.a.id}'] }],
          },
          aws_lb: { web: [lb] },
        },
      })
      expect(sharesWithLb(g)).toEqual({ reachable: false, conditional: true })
    }
  })

  // 7c test gate round 4: the queries' own branches, each pinned.
  it('a database that may use the load balancer’s group is conditional', () => {
    const g = graphOf({
      variable: { c: [{}] },
      resource: {
        aws_security_group: { a: [{}], b: [{}] },
        aws_db_instance: {
          db: [
            {
              vpc_security_group_ids: [
                '${var.c ? aws_security_group.a.id : aws_security_group.b.id}',
              ],
            },
          ],
        },
        aws_lb: { web: [{ security_groups: ['${aws_security_group.a.id}'] }] },
      },
    })
    expect(sharesWithLb(g)).toEqual({ reachable: false, conditional: true })
  })

  it('a load balancer does not share a group with itself, possible or not', () => {
    const g = graphOf({
      variable: { c: [{}] },
      resource: {
        aws_security_group: { a: [{}], b: [{}] },
        aws_lb: {
          web: [
            {
              security_groups: [
                '${var.c ? aws_security_group.a.id : aws_security_group.b.id}',
              ],
            },
          ],
        },
      },
    })
    expect(
      g.sharedWith(addr('aws_lb', 'web'), 'aws_security_group', 'aws_lb'),
    ).toEqual({ reachable: false, conditional: false })
  })

  it('a group only a list operand names is no group of another resource', () => {
    const g = graphOf({
      variable: { public: [{}] },
      resource: {
        aws_security_group: { a: [{}], b: [{}], c: [{}] },
        aws_lb: {
          web: [
            {
              security_groups:
                '${var.public ? [aws_security_group.a.id] : [aws_security_group.b.id]}',
            },
          ],
        },
        aws_db_instance: {
          db: [{ vpc_security_group_ids: ['${aws_security_group.c.id}'] }],
        },
      },
    })
    expect(
      g.sharedWith(
        addr('aws_lb', 'web'),
        'aws_security_group',
        'aws_db_instance',
      ),
    ).toEqual({ reachable: false, conditional: false })
  })

  it('a reference that is not a security group is not a shared group', () => {
    const g = graphOf({
      resource: {
        aws_security_group: { a: [{}] },
        aws_db_instance: {
          db: [{ description: '${aws_security_group.a.name}' }],
        },
        aws_lb: { web: [{ security_groups: ['${aws_security_group.a.id}'] }] },
      },
    })
    expect(sharesWithLb(g)).toEqual({ reachable: false, conditional: false })
  })

  it('an operand that may be any subnet leaves a routing query conditional', () => {
    const g = graphOf({
      variable: { c: [{}], subnet_id: [{}] },
      resource: {
        aws_subnet: { private: [{}] },
        aws_internet_gateway: { gw: [{}] },
        aws_instance: {
          web: [
            { subnet_id: '${var.c ? aws_subnet.private.id : var.subnet_id}' },
          ],
        },
      },
    })
    expect(
      g.canReach(addr('aws_instance', 'web'), 'aws_internet_gateway', 'both', [
        'routing',
      ]),
    ).toEqual({ reachable: false, conditional: true })
  })

  it('a reverse query follows only reverse edges, and only of the asked type', () => {
    const g = graphOf({
      variable: { sn: [{}] },
      resource: {
        aws_subnet: { private: [{}] },
        aws_internet_gateway: { gw: [{}] },
        aws_instance: {
          web: [{ subnet_id: '${aws_subnet.private.id}' }],
          // An unknown subnet, and a non-routing ref to `web`.
          jump: [
            { subnet_id: '${var.sn}', user_data: '${aws_instance.web.id}' },
          ],
        },
      },
    })
    const web = addr('aws_instance', 'web')
    expect(g.canReach(web, 'aws_subnet', 'reverse', ['routing'])).toEqual({
      reachable: false,
      conditional: false,
    })
    expect(
      g.canReach(web, 'aws_internet_gateway', 'both', ['routing']),
    ).toEqual({ reachable: false, conditional: false })
  })
})

// P1 follow-ups: what is not a live ref is never a definite edge.
describe('buildGraph — template text', () => {
  const db = (expr: string) =>
    res('aws_db_instance', 'db', { subnet_id: { kind: 'unresolved', expr } })
  const routing = (g: ReturnType<typeof buildGraph>) =>
    g.canReach(addr('aws_db_instance', 'db'), 'aws_subnet', 'forward', [
      'routing',
    ])

  it('a ref inside a directive branch may not be in the value: conditional', () => {
    const g = buildGraph([
      db('%{if var.on}${aws_subnet.public.id}%{endif}'),
      res('aws_subnet', 'public'),
    ])
    expect(routing(g)).toEqual({ reachable: false, conditional: true })
  })

  it('an escaped `$${…}` is text, not a ref', () => {
    const g = buildGraph([
      db('$${aws_subnet.public.id}-${join("", [])}'),
      res('aws_subnet', 'public'),
    ])
    expect(routing(g)).toEqual({ reachable: false, conditional: false })
  })
})

describe('buildGraph — list-valued reference edges', () => {
  // Real Terraform routes multi-value refs through list attrs (e.g.
  // `vpc_security_group_ids = [aws_security_group.a.id]`,
  // `network_interface_ids = [azurerm_network_interface.nic.id]`). The graph
  // must scan list items, not just scalar attributes — otherwise list-based
  // refs create no edge and the SG-shared / Azure-VM rules miss real topology.
  it('a list-valued ref creates a forward edge to each referenced resource', () => {
    const db = withLists(res('aws_db_instance', 'db'), {
      vpc_security_group_ids: {
        kind: 'resolved',
        items: [ref('${aws_security_group.sg.id}', 'aws_security_group', 'sg')],
      },
    })
    const sg = res('aws_security_group', 'sg')
    const g = buildGraph([db, sg])
    expect(
      g.canReach(
        addr('aws_db_instance', 'db'),
        'aws_security_group',
        'forward',
      ),
    ).toEqual({ reachable: true, conditional: false })
  })

  it('an opaque whole-list ref (var) degrades a security query to conditional', () => {
    // vpc_security_group_ids = var.sgs — the SG set is unknown. sharedWith
    // cannot rule out sharing → could-not-evaluate (never a false pass).
    const db = withLists(res('aws_db_instance', 'db'), {
      vpc_security_group_ids: { kind: 'unresolved' },
    })
    const g = buildGraph([db])
    expect(
      g.sharedWith(
        addr('aws_db_instance', 'db'),
        'aws_security_group',
        'aws_lb',
      ),
    ).toEqual({ reachable: false, conditional: true })
  })
})

describe('buildGraph — Azure VM → NIC → Public IP (cross-cloud graph)', () => {
  // The Azure analog of "no DB in a public subnet": a VM reaches a public IP
  // through its NIC. Two edge kinds: a list-valued NIC attachment
  // (network_interface_ids) + a nested-block public-IP ref
  // (ip_configuration.public_ip_address_id). Both must classify as routing
  // (network reachability) for denyIfReachable(['routing']) to follow them.
  const topology = (): NormalizedResource[] => [
    withLists(res('azurerm_linux_virtual_machine', 'vm'), {
      network_interface_ids: {
        kind: 'resolved',
        items: [
          ref(
            '${azurerm_network_interface.nic.id}',
            'azurerm_network_interface',
            'nic',
          ),
        ],
      },
    }),
    res('azurerm_network_interface', 'nic', {
      'ip_configuration.public_ip_address_id': ref(
        '${azurerm_public_ip.pub.id}',
        'azurerm_public_ip',
        'pub',
      ),
    }),
    res('azurerm_public_ip', 'pub'),
  ]

  it('a VM can reach a public IP through its NIC', () => {
    const g = buildGraph(topology())
    expect(
      g.canReach(
        addr('azurerm_linux_virtual_machine', 'vm'),
        'azurerm_public_ip',
        'both',
        ['routing'],
      ),
    ).toEqual({ reachable: true, conditional: false })
  })

  it('a VM whose NIC has no public IP does NOT reach a public IP', () => {
    const g = buildGraph([
      withLists(res('azurerm_linux_virtual_machine', 'vm'), {
        network_interface_ids: {
          kind: 'resolved',
          items: [
            ref(
              '${azurerm_network_interface.nic.id}',
              'azurerm_network_interface',
              'nic',
            ),
          ],
        },
      }),
      res('azurerm_network_interface', 'nic'),
    ])
    expect(
      g.canReach(
        addr('azurerm_linux_virtual_machine', 'vm'),
        'azurerm_public_ip',
        'both',
        ['routing'],
      ),
    ).toEqual({ reachable: false, conditional: false })
  })

  it('the violation path shows the VM → NIC → public-IP chain', () => {
    const g = buildGraph(topology())
    const path = g.pathTo(
      addr('azurerm_linux_virtual_machine', 'vm'),
      'azurerm_public_ip',
      'both',
      ['routing'],
    )
    expect(path).not.toBeNull()
    expect(path!.length).toBe(2)
  })
})
