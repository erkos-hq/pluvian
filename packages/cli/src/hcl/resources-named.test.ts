import { describe, expect, it } from 'vitest'
import { firstNameIn, instancesNamed, resourcesNamed } from './resources-named'

const A = 'aws_subnet.a'
const B = 'aws_subnet.b'

/** What a text names, in one line: `a b? …` (`?`: perhaps, `…`: something else). */
const said = (text: string): string => {
  const { sure, maybe, attributeOf, unnamed } = resourcesNamed(text)
  const names = [...sure, ...[...maybe].map((name) => `${name}?`)]
  const more = unnamed || attributeOf.size > 0
  return [...names, ...(more ? ['…'] : [])].join(' ')
}
const cases = (rows: [code: string, names: string][]) =>
  it.each(rows)('${%s}: %s', (code, names) => {
    expect(said(`\${${code}}`)).toBe(names)
  })

describe('resourcesNamed: what a value is for certain', () => {
  cases([
    [`${A}.id`, A],
    [A, A],
    [`(${A}).id`, A],
    [`((${A}.id))`, A],
    [`${A}[0].id`, A],
    [`${A}["x"].id`, A],
    [`${A}[each.key].id`, A],
    [`${A}[local.names[count.index]].id`, A],
    [`${A}[*].id`, A],
    [`${A}.*.id`, A],
    [`${A}[*].id[0]`, A],
    [`"\${${A}.id}"`, A],
  ])
})

describe('resourcesNamed: a list, and the functions that keep what is in it', () => {
  cases([
    [`[${A}.id]`, A],
    [`[${A}.id, ${B}.id]`, `${A} ${B}`],
    [`["\${${A}.id}", "sg-1"]`, A],
    [`concat([${A}.id], [])`, A],
    [`concat([${A}.id], ${B}[*].id)`, `${A} ${B}`],
    [`concat([${A}.id], var.more)`, `${A} …`],
    [`toset([${A}.id])`, A],
    [`tolist(toset([${A}.id]))`, A],
    [`compact([${A}.id, ""])`, A],
    [`distinct(flatten([[${A}.id], [[${B}.id]]]))`, `${A} ${B}`],
    [`sort(reverse(setunion([${A}.id])))`, A],
    [`tostring(${A}.id)`, A],
    [`{ x = ${A}.id, y = ${B}.id }`, `${A} ${B}`],
    [`{\n  x = ${A}.id\n  y : ${B}.id\n}`, `${A} ${B}`],
    // A key of the second map can take the place of one of the first.
    [`merge({ x = ${A}.id }, { y = ${B}.id })`, `${A}? ${B}?`],
    [`values({ x = ${A}.id })`, A],
  ])
})

describe('resourcesNamed: one of a list', () => {
  cases([
    [`one([${A}.id])`, A],
    [`one(${A}[*].id)`, A],
    [`element(${A}[*].id, count.index)`, A],
    [`[${A}.id][0]`, A],
    [`values(${A})[0].id`, A],
    [`values(${A})[*].id`, A],
    [`concat([${A}.id], [])[0]`, A],
    [`{ x = ${A}.id }["x"]`, A],
    [`lookup(${A}, "x").id`, `${A}? …`],
    [`join("", ${A}[*].id)`, A],
    // One of several, or of a list that has more: perhaps.
    [`element([${A}.id, ${B}.id], count.index)`, `${A}? ${B}?`],
    [`[${A}.id, ${B}.id][0]`, `${A}? ${B}?`],
    [`one([${A}.id, "subnet-1"])`, `${A}?`],
    [`element(concat(${A}[*].id, tolist([""])), count.index)`, `${A}?`],
    [`element(compact([${A}.id, ""]), 0)`, A],
    [`element(concat([${A}.id], var.more), 0)`, `${A}? …`],
    [`lookup({ x = ${A}.id, y = ${B}.id }, var.k)`, `${A}? ${B}?`],
    [`lookup({ x = ${A}.id }, "x", ${B}.id)`, `${A}? ${B}?`],
    // Not that resource: a text with it in it.
    [`join(",", ${A}[*].id)`, `${A}?`],
  ])
})

describe('resourcesNamed: an entry that may be nothing', () => {
  cases([
    [`[var.x ? ${A}.id : null, ${A}.id][0]`, `${A}?`],
    [`{ k = ${A}.id, l = try(null, ${A}.id) }["l"]`, `${A}?`],
    [`concat(var.x ? [null] : [${A}.id], [${A}.id])[0]`, `${A}?`],
    // As a whole, the list has it for certain.
    [`[var.x ? ${A}.id : null, ${A}.id]`, A],
    [`compact([var.x ? ${A}.id : null, ${A}.id])[0]`, A],
    [`compact(flatten([for s in ${A} : [s.id, null]]))`, A],
  ])
})

// `x[*].id[0]` is of one entry, as `x[0].id` is.
describe('resourcesNamed: an index beside a splat', () => {
  cases([
    [`concat(${A}, ${B}).*.id[0]`, `${A}? ${B}?`],
    [`concat(${A}, ${B})[*].id[0]`, `${A}? ${B}?`],
    [`[${A}, ${B}][0][*].id`, `${A}? ${B}?`],
    [`${A}.*.id[0]`, A],
    [`${A}[*].id`, A],
    [`concat(${A}, ${B})[*].id`, `${A} ${B}`],
    // The variable of a `for` that goes over lists.
    [`[for p in [[${A}.id, ${B}.id]] : p[1]]`, `${A}? ${B}?`],
    [`[for p in [[${A}.id, ${B}.id]] : p]`, `${A} ${B}`],
    [`[for p in [[${A}.id]] : p[0]]`, A],
  ])
})

// One entry is the resource, and the other one may be nothing.
describe('resourcesNamed: one of a list in which one may be nothing', () => {
  cases([
    [`[one([for v in var.list : ${A}.id]), ${A}.id][0]`, `${A}?`],
    [`[one(compact([for v in [] : ${A}.id])), ${A}.id][0]`, `${A}?`],
    [`[one([for s in ${A} : s.id if s.public]), ${A}.id][0]`, `${A}?`],
    [
      `(var.x ? [one([for v in [] : ${A}.id]), ${A}.id] : [${A}.id])[0]`,
      `${A}?`,
    ],
    [`(var.x ? [${A}.id] : [${A}.arn])[0]`, A],
    // The whole list has it for certain.
    [`[one([for v in var.list : ${A}.id]), ${A}.id]`, A],
  ])
})

/** The texts that a value can be, and what it is another attribute of. */
describe('resourcesNamed: what else a value can be', () => {
  it.each<[string, string[], [string, string | undefined][], boolean?]>([
    [`\${var.x ? ${A}.id : "b"}`, ['b'], []],
    [`\${coalesce("b", "c")}`, ['b', 'c'], []],
    ['["b","c"]', ['b', 'c'], []],
    ['["b",5,null]', ['b', '5'], []],
    [
      `\${(var.x ? ${A} : ${B}).vpc_id}`,
      [],
      [
        [A, 'vpc_id'],
        [B, 'vpc_id'],
      ],
    ],
    ['b', ['b'], []],
    ['', [], []],
    [`\${${A}.id}`, [], []],
    [`\${${A}.vpc_id}`, [], [[A, 'vpc_id']]],
    [`\${${A}[0].vpc_id}`, [], [[A, 'vpc_id']]],
    [`\${${A}.zones[0]}`, [], [[A, 'zones']]],
    [`\${try(${A}.vpc_id, ${B}.id)}`, [], [[A, 'vpc_id']]],
    [`\${coalesce(${A}.vpc_id, ${A}.vpc_id)}`, [], [[A, 'vpc_id']]],
    [`\${${A}.tags.vpc_id}`, [], [[A, 'tags.vpc_id']]],
    [`\${${A}.logging[0].bucket}`, [], [[A, 'logging.bucket']]],
    // The key of a map is no part of it.
    [`\${{ source = ${A} }.source.vpc_id}`, [], [[A, 'vpc_id']], true],
    // One of another one, and one of two.
    [`\${[for t in ${A}.tags : t.vpc_id][0]}`, [], [[A, undefined]]],
    [`\${coalesce(${A}.vpc_id, ${A}.zone)}`, [], [[A, undefined]]],
    ['${join("-", ["b", "c"])}', [], [], true],
    [`\${join("-", [${A}.id, ${B}.id])}`, [], [], true],
    [`\${join("", [${A}.id, ${B}.id])}`, [], []],
    [`\${join("-", ${A}[*].id)}`, [], []],
    [`\${join("-", [${A}.id, ""])}`, [], [], true],
    // An escape is not worked out.
    ['${var.x ? "\\u0062" : "c"}', ['c'], [], true],
  ])('%s', (text, texts, attributeOf, unnamed = false) => {
    const named = resourcesNamed(text)
    expect([...named.texts]).toEqual(texts)
    expect([...named.attributeOf]).toEqual(attributeOf)
    expect(named.unnamed).toBe(unnamed)
  })

  // The attribute can be a key of the map, and of a text it is nothing.
  it.each([
    `\${{ a = ${A}.id }[var.k].other}`,
    '${[for v in ["b"] : v.other][0]}',
    `\${[for v in concat(${A}, var.more) : v.vpc_id]}`,
  ])('can be anything in %s', (text) => {
    expect(resourcesNamed(text).unnamed).toBe(true)
  })

  it('is not said of a text that is too long to read', () => {
    expect(resourcesNamed('x'.repeat(50_001)).unnamed).toBe(true)
  })
})

describe('resourcesNamed: the first that there is', () => {
  cases([
    [`try(${A}.id, null)`, A],
    [`try(${A}[0].id, "")`, A],
    [`coalesce(${A}.id, "")`, A],
    [`coalesce(null, ${A}.id)`, A],
    [`coalescelist([], [${A}.id, ${B}.id])`, `${A} ${B}`],
    [`try(${A}.id, ${B}.id)`, `${A}? ${B}?`],
    [`try(${A}.id, var.id)`, `${A}? …`],
    [`coalesce(var.id, ${A}.id)`, `${A}? …`],
    [`coalesce("subnet-1", ${A}.id)`, `${A}?`],
    // `try` gives the first that is no error, and `null` is none.
    [`try(null, ${A}.id)`, `${A}?`],
    [`try([${A}[0].id], [])`, A],
    [`try([for s in ${A} : s.id], [])`, A],
    [`coalesce({ dev = ${A}.id }[var.env], "")`, A],
    [`try(one(${A}[*].id), null)`, A],
    // A key or an index that a list or a map does not have is an error too.
    [`try({ dev = ${A}.id }[var.env], null)`, `${A}?`],
    [`try({ dev = [${A}.id] }.prod, [])`, `${A}?`],
    [`try([${A}.id][var.on], null)`, `${A}?`],
    [`try([{ dev = ${A}.id }[var.env]], [])`, `${A}?`],
    [`try(lookup({ dev = ${A}.id }, var.env), null)`, `${A}?`],
    [`try([for p in [[${A}.id]] : p[1]], [])`, `${A}?`],
    [`try([for p in [{ name = ${A}.id }] : p.id], [])`, `${A}?`],
    [`try(lookup({ dev = ${A}.id }, var.env, ${A}.id), null)`, A],
    [`{ dev = ${A}.id }[var.env]`, A],
    [`[{ dev = ${A}.id }[var.env], ${A}.id][0]`, A],
    // Texts that are nothing are entries of a list.
    [`coalescelist([for x in var.l : ""], ${A}[*].id)[0]`, `${A}?`],
    [`concat([for x in var.l : null], ${A}[*].id)[0]`, `${A}?`],
  ])
})

describe('resourcesNamed: a conditional', () => {
  cases([
    [`var.on ? ${A}.id : null`, `${A}?`],
    [`(var.on ? ${A}.id : null)`, `${A}?`],
    [`!var.on ? null : ${A}.id`, `${A}?`],
    [`var.on ? ${A}.id : ${B}.id`, `${A}? ${B}?`],
    [`var.on ? ${A}.id : var.id`, `${A}? …`],
    [`var.on ? var.a : var.b`, '…'],
    [`var.on ? "subnet-1" : null`, ''],
    // Both give it.
    [`var.on ? ${A}[0].id : ${A}[1].id`, A],
    [`var.on ? [${A}.id] : [${A}.id, ${B}.id]`, `${A} ${B}?`],
    // What the condition names is not what it gives.
    [`${B}.arn == "" ? ${A}.id : null`, `${A}?`],
    [`(var.on ? ${A} : ${B}).id`, `${A}? ${B}?`],
    [`one([var.on ? ${A}.id : null])`, `${A}?`],
  ])
})

describe('resourcesNamed: a `for` expression', () => {
  cases([
    [`[for s in ${A} : s.id]`, A],
    [`[for k, s in ${A} : s.id]`, A],
    [`{ for k, s in ${A} : k => s.id }`, A],
    [`{ for k, s in ${A} : k => s.id }["x"]`, A],
    [`{ for s in ${A} : s.zone => s.id... }`, A],
    [`[for s in ${A} : s.id][0]`, A],
    [`[for s in [${A}.id, ${B}.id] : s]`, `${A} ${B}`],
    [`[for s in ${A} : s.id if s.public]`, `${A}?`],
    [`[for k, s in ${A} : k]`, '…'],
    // There may be nothing to go over.
    [`[for s in ${A} : ${B}.id]`, `${B}?`],
    [`[for s in ${A} : [s.id, ${B}.id]]`, `${A}? ${B}?`],
    [`[for s in var.list : ${A}.id]`, `${A}?`],
    [`[for s in [for t in ${A} : t if t.public] : ${A}.id]`, `${A}?`],
    // What there is beside it does not take it away.
    [`[for s in concat([${A}.id], var.list) : s]`, `${A} …`],
    [`[for s in ${A}.zones : ${A}.id]`, `${A}?`],
    [`[for s in [] : ${A}.id]`, `${A}?`],
    [`{ for s in var.list : s => ${A}.id }`, `${A}?`],
    [`[for s in var.list : s.id]`, '…'],
    [`[for s in ${A} : [for t in [s] : t.id]]`, A],
  ])
})

describe('resourcesNamed: what it cannot be, or does not say', () => {
  cases([
    ['null', ''],
    ['""', ''],
    ['[]', ''],
    ['{}', ''],
    ['"subnet-1"', ''],
    ['["sg-1", "sg-2"]', ''],
    ['true', ''],
    ['12', ''],
    ['var.id', '…'],
    ['local.ids[0]', '…'],
    ['data.aws_subnet.x.id', '…'],
    ['module.vpc.subnet_id', '…'],
    ['each.value.id', '…'],
    ['uuid()', '…'],
    ['lookup(var.ids, "x")', '…'],
    [`format("%s", ${A}.id)`, `${A}? …`],
    [`replace(${A}.id, var.a, "")`, `${A}? …`],
  ])

  it.each([
    ['', ''],
    ['subnet-1', ''],
    [`x-\${${A}.id}`, `${A}? …`],
    [
      `%{ if var.on }\${${A}.id}%{ else }\${${B}.id}%{ endif }`,
      `${A}? ${B}? …`,
    ],
    // A list or a map that is one value is JSON.
    [`["\${${A}.id}","\${var.x}","sg-1"]`, `${A} …`],
    [`[["\${${A}.id}"]]`, A],
    [`{"x":"\${${A}.id}"}`, A],
    ['[]', ''],
    ['null', ''],
    ['{"x":1}', ''],
  ])('the text %j: %s', (text, names) => {
    expect(said(text)).toBe(names)
  })

  it('takes a text that cannot be read to name what is in it, perhaps', () => {
    expect(said(`\${foo(${A}.id}`)).toBe(`${A}? …`)
  })
})

// What is not read can be more than what is named in it, whatever that is.
describe('resourcesNamed: a name that is no resource, in what is not read', () => {
  cases([
    [`merge({ gw = ${A}.id }, route.value).gw`, `${A}? …`],
    [`replace(s.id, ${A}.id, "")`, `${A}? …`],
    [`[for s in ${B} : replace(s.id, ${A}.id, "")][0]`, `${A}? …`],
    [`unknown(${A}.id, each.value.s)`, `${A}? …`],
    [`${A}.id == "" ? route.value : ${B}.id`, `${B}? …`],
    ['route.value.id', '…'],
    ['ip_configuration.value.id', 'ip_configuration.value'],
  ])
})

describe('resourcesNamed: more than two that it can be', () => {
  cases([
    [`var.x ? (var.y ? ${A}.id : ${B}.id) : null`, `${A}? ${B}?`],
    [`[${A}.id, var.x ? ${B}.id : null][1]`, `${A}? ${B}?`],
    [`coalesce(${A}[0].id, ${A}[1].id, ${B}.id)`, `${A}? ${B}?`],
    [`try(${A}[0].id, ${A}[1].id, ${B}.id)`, `${A}? ${B}?`],
    [`coalesce(${A}[0].id, ${A}[1].id, ${A}[2].id)`, A],
    [`coalescelist([null], [${A}.id])[0]`, `${A}?`],
    [`coalesce(${A}.id, 1)`, `${A}?`],
    // No resource, but whether two are the same.
    [`${A}.id == var.id`, `${A}? …`],
  ])
})

describe('resourcesNamed: functions that keep what they are given', () => {
  cases([
    ...[
      'compact',
      'concat',
      'distinct',
      'flatten',
      'nonsensitive',
      'reverse',
      'sensitive',
      'setunion',
      'sort',
      'tolist',
      'toset',
    ].map((f): [string, string] => [`${f}([${A}.id])`, A]),
    [`tomap({ a = ${A}.id })`, A],
    [`values({ a = ${A}.id })`, A],
    [`tostring(${A}.id)`, A],
    [`${A}.self_link`, A],
  ])
})

// `aws_vpc.v.default_security_group_id` is no VPC.
describe('resourcesNamed: another attribute than what a resource is', () => {
  cases([
    [`${A}.arn`, A],
    [`${A}[0].name`, A],
    ['aws_kms_key.k.key_id', 'aws_kms_key.k'],
    ['aws_db_instance.d.identifier', 'aws_db_instance.d'],
    ['aws_lb.l.dns_name', 'aws_lb.l'],
    ['aws_lambda_function.f.qualified_arn', 'aws_lambda_function.f'],
    ['aws_s3_bucket.b.bucket_domain_name', 'aws_s3_bucket.b'],
    ['aws_s3_bucket.b.bucket_regional_domain_name', 'aws_s3_bucket.b'],
    ['google_service_account.s.email', 'google_service_account.s'],
    [`${A}.vpc_id`, `${A} …`],
    [`${A}.tags["o"]`, `${A} …`],
    [`${A}[*].tags.o`, `${A} …`],
    [`tolist(${A}.ids)[0]`, `${A}? …`],
    [`[for s in ${A} : s.vpc_id]`, `${A} …`],
    [`values(${A})[0].vpc_id`, `${A} …`],
    [`(var.x ? ${A} : ${B}).vpc_id`, `${A}? ${B}? …`],
    [`{ a = ${A} }.a.id`, A],
    [`{ a = ${A} }.a.vpc_id`, `${A} …`],
    [`{ a = ${A} }["a"].vpc_id`, `${A} …`],
    [`{ a = ${A} }.a.tags.id`, `${A} …`],
    // What took the field out of the map before: the step is no key of it.
    [`[for v in { a = ${A} } : v.vpc_id]`, `${A} …`],
    [`{ for k, v in { a = ${A} } : k => v.vpc_id }`, `${A} …`],
    [`[for v in merge({ a = ${A} }, {}) : v.vpc_id]`, `${A}? …`],
    [`[for s in { for k, s in ${A} : k => s } : s.vpc_id]`, `${A} …`],
    [`values({ a = ${A} })[*].vpc_id`, `${A} …`],
    [`values({ a = ${A} })[0].vpc_id`, `${A} …`],
    [`one(values({ a = ${A} })).vpc_id`, `${A} …`],
    [`lookup({ a = ${A} }, "a").vpc_id`, `${A} …`],
    [`(var.x ? { a = ${A} } : ${B}).vpc_id`, `${A}? ${B}? …`],
    // The route of a NAT instance.
    ['aws_instance.nat.primary_network_interface_id', 'aws_instance.nat'],
  ])
})

// `aws_subnet.a["x"]` is an instance, and `aws_subnet.a["x"]["vpc_id"]` is none.
describe('resourcesNamed: an attribute in brackets', () => {
  cases([
    [`${A}[0]["other"]["id"]`, `${A} …`],
    [`${A}["id"]`, A],
    [`${A}["vpc_id"]`, `${A} …`],
    [`${A}[0]["id"]`, A],
    [`${A}[0]["vpc_id"]`, `${A} …`],
    [`${A}[ "x" ].id`, A],
    [`${A}["x"]["id"]`, A],
    [`${A}["x"]["vpc_id"]`, `${A} …`],
    [`${A}[each.key]["vpc_id"]`, `${A} …`],
    [`${A}[each.key][var.x]`, `${A} …`],
    [`${A}[each.key].id`, A],
    [`${A}[*].id[count.index]`, A],
    [`${A}[*]["vpc_id"]`, `${A} …`],
    [`${A}["subnet_ids"][*]`, `${A} …`],
    [`${A}["subnet_ids"][0]`, `${A} …`],
    [`${A}["subnet_ids"].0`, `${A} …`],
    [`${A}.network_interface[0].id`, `${A} …`],
    [`${A}.network_interface["0"].id`, `${A} …`],
    [`${A}["x"][*].id`, A],
    [`[for s in ${A} : s["id"]]`, A],
    [`[for s in ${A} : s["vpc_id"]]`, `${A} …`],
    [`{ a = ${A} }["a"]["id"]`, A],
    [`{ a = ${A} }["a"]["vpc_id"]`, `${A} …`],
    // The function form of the same.
    [`lookup(${A}, "id")`, A],
    [`lookup(${A}, "vpc_id")`, `${A} …`],
    [`lookup({ a = ${A} }, "a").id`, A],
    [`lookup({ a = ${A} }, "b", ${B}).id`, `${A}? ${B}?`],
    [`merge(${A}, {}).vpc_id`, `${A}? …`],
    [`lookup({ a = ${A} }["a"], "vpc_id")`, `${A} …`],
    [`lookup({ a = ${A} }.a, "vpc_id", null)`, `${A}? …`],
  ])
})

describe('resourcesNamed: a field of a map', () => {
  cases([
    [`{ a = ${A}.id, b = ${B}.id }.b`, `${A}? ${B}?`],
    // One of them, and not each: whether the step is a key is not worked out.
    [`[{ a = ${A}.id, b = ${B}.id }][*].b`, `${A}? ${B}? …`],
    [`[for t in [{ a = ${A}.id, b = ${B}.id }] : t.b]`, `${A}? ${B}? …`],
    [`[for t in [{ a = ${A}.id }] : t.a]`, `${A} …`],
    [
      `[for t in concat([{ a = ${A}.id, b = ${B}.id }], var.x) : t.b]`,
      `${A}? ${B}? …`,
    ],
    [
      `values({ for k in ["x"] : k => { a = ${A}.id, b = ${B}.id } })[*].b`,
      `${A}? ${B}? …`,
    ],
    [`[for s in concat(${A}[*], ${B}[*]) : s.id]`, `${A} ${B}`],
    [`merge({ x = ${A}.id }, { x = ${B}.id }).x`, `${A}? ${B}? …`],
  ])
})

// There may be nothing to go over.
describe('resourcesNamed: all of a list', () => {
  cases([
    [`[${A}, ${B}][*].id`, `${A} ${B}`],
    [`[${A}, ${B}].*.id`, `${A} ${B}`],
    [`[${A}, ${B}][0].id`, `${A}? ${B}?`],
    [`${A}.0.id`, A],
    [`setintersection(${A}[*].id, ${B}[*].id)`, `${A}?`],
    [`[for s in ${A} : "\${s.id}"]`, A],
    [`[for s in ${A} : [for t in s[*] : s.id]]`, A],
    [`[for k in ${A} : [for k, v in ["x"] : k]]`, '…'],
  ])
})

describe('resourcesNamed: a `for` over a conditional', () => {
  cases([
    [`[for s in (var.x ? ["x"] : []) : ${A}.id]`, `${A}? …`],
    [`[for s in tolist(var.x ? ["x"] : []) : ${A}.id]`, `${A}? …`],
  ])
})

describe('resourcesNamed: a part of a list', () => {
  cases([
    [`slice(${A}[*].id, 0, 1)`, `${A}?`],
    [`slice(${A}[*].id, 0, var.on)`, `${A}?`],
    // What is taken away is not in it.
    [`setsubtract(${A}[*].id, ${B}[*].id)`, `${A}?`],
    [`setsubtract(${A}[*].id, var.x)`, `${A}?`],
    [`setintersection(${A}[*].id, var.x)`, `${A}?`],
    [`setintersection(var.x, ${A}[*].id)`, '…'],
  ])
})

describe('resourcesNamed: a name in letters that are not ASCII', () => {
  cases([
    ['aws_subnet.pú.id', 'aws_subnet.pú'],
    ['one([aws_subnet.pú.id])', 'aws_subnet.pú'],
    ['unknown(aws_subnet.pú.id)', 'aws_subnet.pú? …'],
    ['[for é in aws_subnet.pú : é.id]', 'aws_subnet.pú'],
  ])
})

describe('resourcesNamed: what a `for` goes over', () => {
  cases([
    [`[for s in var.x ? ${A} : ${B} : s.id][0]`, `${A}? ${B}? …`],
    [`[for s in (var.x ? ${A} : ${B}) : s.id]`, `${A}? ${B}? …`],
  ])
})

it('resourcesNamed: a list too deep to read is not known', () => {
  const deep = `${'['.repeat(60)}"\${${A}.id}"${']'.repeat(60)}`
  expect(said(deep)).toBe(`${A}? …`)
})

describe('resourcesNamed: a text made to be slow', () => {
  it.each([
    ['many brackets', `\${${'('.repeat(40_000)}${A}.id${')'.repeat(40_000)}}`],
    ['many calls', `\${${'one(['.repeat(900)}${A}.id${'])'.repeat(900)}}`],
    ['many conditionals', `\${${`var.a ? ${A}.id : `.repeat(400)}null}`],
    ['a long list', `\${[${`${A}.id, `.repeat(20_000)}]}`],
  ])('%s', (_, text) => {
    const start = performance.now()
    const { sure, maybe } = resourcesNamed(text)
    expect([...sure, ...maybe]).toEqual([A])
    expect(performance.now() - start).toBeLessThan(1_000)
  })
})

describe('resourcesNamed: what is only mentioned', () => {
  const mentioned = (code: string) => [
    ...resourcesNamed(`\${${code}}`).mentioned,
  ]

  it('is in a part that is not read', () => {
    expect(mentioned(`format("%s-a", ${A}.id)`)).toEqual([A])
    expect(mentioned(`"${'$'}{${A}.id}-a"`)).toEqual([A])
    expect(mentioned(`[${B}.id, format("%s-a", ${A}.id)]`)).toEqual([A])
    expect(mentioned(`var.x ? ${B}.id : format("%s-a", ${A}.id)`)).toEqual([A])
  })

  it('is not what the value may be', () => {
    expect(mentioned(`var.x ? ${A}.id : var.id`)).toEqual([])
    expect(mentioned(`try(${A}.id, var.id)`)).toEqual([])
    expect(mentioned(`${A}.vpc_id`)).toEqual([])
    // Nor where another part of it is only mentioned.
    const text = `format("%s-a", ${A}.id)`
    expect(mentioned(`var.x ? ${A}.id : ${text}`)).toEqual([])
    expect(mentioned(`var.x ? ${text} : ${A}.id`)).toEqual([])
    expect(mentioned(`var.x ? (var.y ? ${A}.id : null) : ${text}`)).toEqual([])
    expect(mentioned(`[${A}.id, ${text}]`)).toEqual([])
  })
})

describe('instancesNamed', () => {
  const keyOf = (text: string) => instancesNamed(text).get('aws_vpc.a')

  it.each([
    ['${aws_vpc.a["x"].id}', 'x'],
    ['${ aws_vpc.a [ "x y" ] . id }', 'x y'],
    ['${aws_vpc.a["x"]["id"]}', 'x'],
    ['${aws_vpc.a[""].id}', ''],
    ['${aws_vpc.a[0].id}', '0'],
    ['${aws_vpc.a["0"].id}', '0'],
    ['${aws_vpc.a.10.id}', '10'],
    ['${aws_vpc.a[10]}', '10'],
    // One letter, or a letter and its accent.
    ['${aws_vpc.a["\u00e9"].id}', '\u00e9'],
    ['${aws_vpc.a["e\u0301"].id}', '\u00e9'],
    ['${one([aws_vpc.a["x"].id, aws_vpc.b["y"].id])}', 'x'],
    ['${var.x ? aws_vpc.a["x"].id : aws_vpc.a["x"].arn}', 'x'],
  ])('is the key of the one that it names: %s', (text, key) => {
    expect(keyOf(text)).toBe(key)
  })

  it.each([
    '${aws_vpc.a.id}',
    '${aws_vpc.a["id"]}',
    '${aws_vpc.a[*].id}',
    '${aws_vpc.a.*.id[0]}',
    '${aws_vpc.a[var.k].id}',
    '${aws_vpc.a["x-${var.k}"].id}',
    '${aws_vpc.a["%{ if var.k }x%{ endif }"].id}',
    '${aws_vpc.a["\\u0078"].id}',
    '${aws_vpc.a[0 + 1].id}',
    '${aws_vpc.a[01].id}',
    '${aws_vpc.a.01.id}',
    '${aws_vpc.a["x\0y"].id}',
    '${aws_vpc.a["x\ny"].id}',
    '${aws_vpc.a[local.aws_vpc.a["x"].id].id}',
    '${var.x ? aws_vpc.a["x"].id : aws_vpc.a["y"].id}',
    '${[aws_vpc.a["x"].id, aws_vpc.a["y"].id, aws_vpc.a["y"].id][0]}',
    '${[aws_vpc.a["x"].id, aws_vpc.a.id][0]}',
    '${[aws_vpc.a.id, aws_vpc.a["x"].id][0]}',
    '${aws_vpc.ab["x"].id}',
    '${data.aws_vpc.a["x"].id}',
  ])('is none where the text does not say which: %s', (text) => {
    expect(keyOf(text)).toBeUndefined()
  })
})

describe('firstNameIn', () => {
  it.each([
    ['${aws_vpc.a.id}', 'aws_vpc.a', 'aws_vpc'],
    ['${ aws_vpc.réseau_a.id }', 'aws_vpc.réseau_a', 'aws_vpc'],
    ['x-${var.id}-${aws_vpc.a.id}', 'var.id', 'var'],
    ['${module.net.id}', 'module.net', 'module'],
    ['${jsonencode({ a = "${aws_vpc.a.id}/*" })}', 'aws_vpc.a', 'aws_vpc'],
  ])('is the first name right after a `${`: %s', (text, name, of) => {
    expect(firstNameIn(text)).toEqual({ name, of })
  })

  it.each(['aws_vpc.a', '${one(aws_vpc.a[*].id)}', '${path}'])(
    'is none: %s',
    (text) => {
      expect(firstNameIn(text)).toBeUndefined()
    },
  )
})
