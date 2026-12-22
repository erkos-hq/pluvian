import { describe, expect, it } from 'vitest'
import { INSTANCES, shownIn, type Shown } from './shown'

const D = 'aws_db_instance.d'
/** One with a `count`, one with a `for_each`, and one that is alone. */
const C = 'aws_db_instance.c'
const F = 'aws_db_instance.f'
const ONE = 'aws_db_instance.one'
const S = 'data.aws_secretsmanager_secret_version.s.secret_string'

/** One attribute in one word: `password` as it is, `password!` without its mark,
 *  `password?` in part or perhaps, `*` for the whole resource. */
const inWord = ({ attribute = '*', how }: Shown): string =>
  `${attribute}${{ plain: '', unmarked: '!', part: '?' }[how]}`

const said = (raw: unknown, names: Record<string, unknown> = {}): string =>
  shownIn(
    raw,
    new Map([
      ...Object.entries(names),
      [
        INSTANCES,
        new Map([
          [C, 'index'],
          [D, 'index'],
          [F, 'key'],
        ]),
      ],
    ]),
  )
    .map(inWord)
    .sort()
    .join(' ')

const cases = (rows: [code: string, shown: string][]) =>
  it.each(rows)('${%s}: %s', (code, shown) => {
    const locals = { 'local.f': `\${${F}}`, 'local.counted': `\${${C}}` }
    expect(said(`\${${code}}`, locals)).toBe(shown)
  })

describe('shownIn: one attribute of a resource', () => {
  cases([
    [`${D}.password`, 'password'],
    [`(${D}.password)`, 'password'],
    [`"\${${D}.password}"`, 'password'],
    [`${D} . password`, 'password'],
    [`${D}[0].password`, 'password'],
    [`${D}.0.password`, 'password'],
    [`${D}["a"].password`, 'password'],
    [`${ONE}["password"]`, 'password'],
    [`${ONE}["password"].x`, 'password'],
    // A number is the index of an instance, also in quotes.
    [`${ONE}["0"].password`, 'password'],
    [`local.counted["1"].password`, 'password'],
    [`${F}["password"]`, '*'],
    [`${D}[var.k].password`, 'password'],
    [`${D}[length(var.names) - 1].password`, 'password'],
    [`${D}[0]["password"]`, 'password'],
    [`${D}[*].password`, 'password'],
    [`${D}.*.password`, 'password'],
    [`${D}[*].password[0]`, 'password'],
    [`${D}.password # its note`, 'password'],
    [`${D}.master_user_secret[0].secret_arn`, 'master_user_secret'],
    [`${D}.größe`, 'größe'],
    [S, 'secret_string'],
  ])

  it('says the type, with the word before that of a data source', () => {
    const typeOf = (code: string) => shownIn(`\${${code}}`, new Map())[0]?.type
    expect(typeOf(`${D}.password`)).toBe('aws_db_instance')
    expect(typeOf(S)).toBe('data.aws_secretsmanager_secret_version')
    expect(typeOf('ephemeral.random_password.a.result')).toBe(
      'ephemeral.random_password',
    )
    expect(typeOf('module.db.password')).toBe('module')
  })
})

describe('shownIn: nonsensitive() and issensitive()', () => {
  cases([
    [`nonsensitive(${D}.password)`, 'password!'],
    [`(nonsensitive((${D}[0].password)))`, 'password!'],
    [`nonsensitive(${D}[*].password)[0]`, 'password!'],
    [`nonsensitive("a-\${${D}.password}")`, 'password?'],
    [`nonsensitive(jsondecode(${S})["user"])`, 'secret_string?'],
    [`nonsensitive(try(${D}.password, ""))`, 'password?'],
    [`try(nonsensitive(${D}.password), "")`, 'password?'],
    [`issensitive(${D}.password)`, ''],
    [`issensitive(${D})`, ''],
  ])
})

describe('shownIn: a larger value', () => {
  cases([
    [`"a-\${${D}.password}"`, 'password?'],
    [`"\${${D}.endpoint}:\${${D}.password}"`, 'endpoint? password?'],
    [`[${D}.password]`, 'password?'],
    [`[[${D}.password]]`, 'password?'],
    [`{ p = ${D}.password }`, 'password?'],
    [`{ (${D}.password) = 1 }`, 'password?'],
    [`try(${D}.password, null)`, 'password?'],
    [`sensitive(${D}.password)`, 'password?'],
    [`sha256(${D}.password)`, 'password?'],
    [`length(${D}.password)`, 'password?'],
    [`concat([${D}.password]...)`, 'password?'],
    [`provider::aws::f(${D}.password)`, 'password?'],
    [`f([${D}.endpoint, { a = ${D}.password }])`, 'endpoint? password?'],
    [`jsondecode(${S}).password`, 'secret_string?'],
    [`jsondecode(${S})["password"]`, 'secret_string?'],
    [`var.a ? ${D}.password : null`, 'password?'],
    [`var.a ? null : ${D}.password`, 'password?'],
    [`var.a ? 1 : var.b ? 2 : ${D}.password`, 'password?'],
    [`${D}.password == "x" ? 1 : 2`, 'password?'],
    [`${D}.password == ""`, 'password?'],
    [`!${D}.password`, 'password?'],
    [`1 + ${D}.password`, 'password?'],
    [`(${D}.password + 1) * 2`, 'password?'],
    [`<<EOT\nhost\n\${${D}.password}\nEOT`, 'password?'],
    [`var.a ? <<-EOT\n  \${${D}.password}\n  EOT\n : ""`, 'password?'],
    [`"%{ if var.a }\${${D}.password}%{ endif }"`, 'password?'],
    [`"%{ if ${D}.password != "" }a%{ endif }"`, 'password?'],
    [`"%{~ if ${D}.password != "" ~}a%{~ endif ~}"`, 'password?'],
  ])

  cases([
    [`1 < ${D}.password`, 'password?'],
    [`{ ${D}.password }`, 'password?'],
    [`lookup(${F}, var.k).endpoint`, 'endpoint?'],
    [`flatten(${F})`, '*?'],
    [`[for x in ${D}]`, ''],
    [`data.aws_secretsmanager_secret_version[0]`, ''],
    [`data["a"].x.y`, ''],
    [`aws_db_instance["a"].password`, ''],
  ])

  it('is not what an escape or a plain text says', () => {
    expect(said(`see $\${${D}.password}`)).toBe('')
    expect(said(`\${f("${D}.password")}`)).toBe('')
    expect(said(`\${${D}.endpoint # not ${D}.password\n}`)).toBe('endpoint')
    expect(said(`${D}.password`)).toBe('')
    // A text that starts as a list does, and is none.
    expect(said(`[\${${D}.password}]`)).toBe('password?')
  })
})

describe('shownIn: the whole of a resource', () => {
  cases([
    [D, '*'],
    [`${D}[0]`, '*'],
    [`${D}["password"]`, '*'],
    [`${D}[*]`, '*'],
    [`[${D}]`, '*?'],
    [`{ a = ${D} }`, '*?'],
    [`values(${D})`, '*?'],
    [`one(${D}[*])`, '*?'],
    [`try(${D}[0], null)`, '*?'],
    [`jsonencode(${D})`, '*?'],
    [`merge(${D}, { a = 1 })`, '*?'],
  ])

  describe('and one attribute of that', () => {
    cases([
      [`one(${D}).password`, 'password?'],
      [`one(${D}).endpoint`, 'endpoint?'],
      [`one(${D}[*]).endpoint`, 'endpoint?'],
      [`try(${D}[0], null).endpoint`, 'endpoint?'],
      [`element(${D}, 0).endpoint`, 'endpoint?'],
      [`lookup(${D}, "password", null)`, 'password?'],
      [`lookup(${D}, "endpoint", ${D}.password)`, 'endpoint? password?'],
      [`values(${D})[0].endpoint`, 'endpoint?'],
      [`values(${D})[*].endpoint`, 'endpoint?'],
      [`merge(${D}, { a = 1 }).endpoint`, 'endpoint?'],
      [`{ a = ${D} }.a.endpoint`, 'endpoint'],
      [`{ a = { b = ${D} } }["a"].b.endpoint`, 'endpoint'],
    ])
  })

  describe('is not in a number of them, their keys, or an answer about them', () => {
    cases([
      [`length(${D})`, ''],
      [`keys(${D})`, ''],
      [`${D} == null`, ''],
      [`length(${D}) > 0 ? ${D}[0].endpoint : null`, 'endpoint?'],
      [`${D} != null ? 1 : 2`, ''],
      [`"%{ if ${D} != null }a%{ endif }"`, ''],
    ])
  })

  describe('may be one that a key of a map gives', () => {
    cases([
      // The map is made by a function, so its keys are not known.
      [`zipmap(["a"], [${D}]).a`, '*? a?'],
      [`zipmap(["a"], [${D}]).a.password`, '*? a? password?'],
      [`merge({ a = ${D} }, {}).a.endpoint`, 'endpoint?'],
      [`merge({ a = ${D} }, {})[var.k].endpoint`, 'endpoint?'],
      [`[for d in merge({ a = ${D} }, {}) : d.endpoint]`, 'endpoint?'],
      [`[for d in { a = [${D}] } : d[*].endpoint]`, 'endpoint?'],
      [`values({ a = ${D} })[0].endpoint`, 'endpoint?'],
    ])
  })
})

describe('shownIn: a resource with a for_each, whose instances have a key', () => {
  cases([
    [F, '*'],
    [`${F}["a"]`, '*'],
    [`${F}["a"].password`, 'password'],
    [`${F}[each.key]["password"]`, 'password'],
    // Not the attribute "a": what is picked has a password too.
    [`local.f.a`, '*'],
    [`local.f["a"]`, '*'],
    [`local.f.a.password`, 'password'],
    [`local.f["a"].endpoint`, 'endpoint'],
    [`local.f[var.k].endpoint`, 'endpoint'],
    [`[${F}][0].a`, '*?'],
    [`[${F}][0].a.endpoint`, 'endpoint?'],
    [`[${F}][*].a[0].endpoint`, 'endpoint?'],
    [`one([${F}]).a.password`, 'password?'],
    [`[[${F}]][0][0].a.endpoint`, 'endpoint?'],
    [`concat([${F}], [])[0].a.endpoint`, 'endpoint?'],
    [`flatten([[${F}]])[0].a.password`, 'password?'],
    [`merge(${F}, {}).a.password`, 'password?'],
    [`merge(${F}, {})["a"].endpoint`, 'endpoint?'],
    [`values(${F})[0].endpoint`, 'endpoint?'],
    [`values({ x = ${F} })[0].a.endpoint`, 'endpoint?'],
    [`[for d in ${F} : d.endpoint]`, 'endpoint?'],
    [`[for d in merge(${F}, {}) : d.endpoint]`, 'endpoint?'],
    [`[for d in [${F}] : d.a.password]`, 'password?'],
    [`{ for k, d in ${F} : k => d }.a.password`, 'password?'],
    [`lookup(${F}, "a", null).endpoint`, 'endpoint?'],
  ])
})

describe('shownIn: a value that is any attribute of an instance', () => {
  cases([
    [`values(${ONE})[0]`, '*?'],
    [`"\${values(${ONE})[0]}-x"`, '*?'],
    [`values(${C}[0])[2]`, '*?'],
    [`"\${values(${F}["a"])[2]}-x"`, '*?'],
    [`[for k, v in ${ONE} : "\${k}=\${v}"]`, '*?'],
    [`[for k, v in ${C}[0] : v]`, '*?'],
    [`length(values(${ONE}))`, ''],
    // A step into any attribute is not the attribute of that name.
    [`${C}[0][var.k]`, '*?'],
    [`${C}[0][var.k].password`, '*? password?'],
    [`try(${ONE}, null)[var.k].tags.password`, '*? password? tags?'],
    [`contains(values(${ONE}), "x")`, ''],
    // Two that differ in one thing are both kept.
    [`concat([${F}], [${ONE}])[0]["a"].password`, 'a? password?'],
    [`concat([{ a = ${ONE} }], [${ONE}])[0].a.password`, 'a? password?'],
    [`concat(${F}, [${F}])[0].password`, '*? password?'],
    [`concat([${ONE}], [aws_rds_cluster.r])`, '*? *?'],
    // An attribute with no name is not the whole of the resource.
    [`zipmap([""], [${ONE}])[""]`, '*? ?'],
    [`[${ONE}, ${ONE}[""]]`, '*? ?'],
    [`zipmap(["*"], [${ONE}])["*"]`, '*? *?'],
    // A list that a function gives is counted as it is in it.
    [`"a-\${concat([${ONE}], [])[0][2]}"`, '*?'],
    [`"a-\${${C}[*][0][1]}"`, '*?'],
    // `[*]` makes a list of one that is alone.
    [`one(${ONE}[*]).endpoint`, 'endpoint?'],
    [`[for d in ${ONE}[*] : d.endpoint]`, 'endpoint?'],
    [`[${ONE}][*][0].endpoint`, 'endpoint?'],
    [`{ a = ${ONE} }[*][0].a.password`, 'password?'],
    [`{ a = ${C} }[*][0].a[0].password`, 'password?'],
    [`local.f[*][0].a.password`, 'password'],
    // `flatten` takes the instances out of all of a resource with a `count`.
    [`"\${values(flatten([${C}, 1])[0])[2]}"`, '*?'],
    [`[for k, v in flatten([${C}])[0] : "\${v}"]`, '*?'],
    [`flatten([${C}])[0].endpoint`, 'endpoint?'],
    [`flatten([[${ONE}]])[0].endpoint`, 'endpoint?'],
    // A list in a map is not taken apart, and which is in which is not known.
    [`flatten([{ a = [${ONE}] }])[0].a[0].endpoint`, '*? a? endpoint?'],
  ])
})

describe('shownIn: a whole resource in a text', () => {
  cases([
    [`"a-\${jsonencode(${D})}"`, '*?'],
    [`<<EOT\n\${jsonencode(${D})}\nEOT`, '*?'],
    [`{ (jsonencode(${D})) = 1 }`, '*?'],
    [`{ for i in [1] : jsonencode(${D}) => i }`, '*?'],
    [`"%{ if jsonencode(${D}) != "" }a%{ endif }"`, ''],
    [`jsonencode(${D}) == "" ? 1 : 2`, ''],
    // Only a function makes a text of it.
    [`"a-\${${D}}"`, ''],
  ])
})

describe('shownIn: a for', () => {
  cases([
    [`[for d in ${D} : d.password]`, 'password?'],
    [`[for d in ${D} : d.endpoint]`, 'endpoint?'],
    [`[for d in ${D} : d]`, '*?'],
    [`[for p in ${D}[*].password : p]`, 'password?'],
    [`{ for k, d in ${D} : k => d.password }`, 'password?'],
    [`{ for k, d in ${D} : k => d.endpoint }`, 'endpoint?'],
    [
      `{ for k, d in ${D} : k => { a = d.arn, e = d.endpoint } }`,
      'arn? endpoint?',
    ],
    [`{ for d in ${D} : d.password => 1 }`, 'password?'],
    [`{ for d in ${D} : d.arn => d.endpoint... }`, 'arn? endpoint?'],
    [`[for k, d in ${D} : k]`, ''],
    [`[for d in ${D} : 1 if d.password != ""]`, 'password?'],
    [`[for d in ${D} : 1 if d != null]`, ''],
    [`[for d in values(${D}) : [d.arn]]`, 'arn?'],
    [`flatten([for d in ${D} : [for e in [d] : e.arn]])`, 'arn?'],
    [`[for d in var.a ? ${D} : [] : d.endpoint]`, 'endpoint?'],
    [`[for d in provider::aws::f(${C}) : d.endpoint]`, '*? endpoint?'],
    [`{ for k, d in ${D} : k => d }["a"].endpoint`, 'endpoint?'],
    [`{ for k, d in ${D} : k => d }.a.password`, 'password?'],
    [`"%{ for d in ${D} }\${d.password}%{ endfor }"`, 'password?'],
    [`"%{ for k, d in ${D} ~}\${d.endpoint}%{ endfor }"`, 'endpoint?'],
    // The variable is not the type of the same name.
    [`[for aws_db_instance in [1] : aws_db_instance.d.password]`, ''],
  ])
})

describe('shownIn: a local', () => {
  const names = {
    'local.pw': `\${${D}.password}`,
    'local.again': '${local.pw}',
    'local.pws': `\${${D}[*].password}`,
    'local.db': `\${${D}}`,
    'local.map': { p: `\${${D}.password}`, e: `\${${D}.endpoint}`, n: 1 },
    'local.deep': { db: { p: `\${${D}.password}`, e: 'x' } },
    'local.made': `\${{ p = ${D}.password, e = ${D}.endpoint }}`,
    'local.list': [`\${${D}.password}`, 'x'],
    'local.keys': { '${local.pw}': 1 },
    'local.any': { '${var.k}': `\${${D}.password}`, e: 'x' },
    'local.data': `\${jsondecode(${S})}`,
    'local.round': '${local.trip}',
    'local.trip': '${[local.round, local.pw]}',
    'local.plain': 'x',
  }
  it.each([
    ['local.pw', 'password'],
    ['local.again', 'password'],
    ['nonsensitive(local.again)', 'password!'],
    ['local.pws[0]', 'password'],
    ['local.db.password', 'password'],
    ['local.db.endpoint', 'endpoint'],
    ['local.db', '*'],
    ['local.map.p', 'password'],
    ['local.map["p"]', 'password'],
    ['local.map.e', 'endpoint'],
    ['local.map.n', ''],
    ['local.map.none', ''],
    ['local.map[var.k]', 'endpoint? password?'],
    ['local.map', 'endpoint? password?'],
    ['local.deep.db.p', 'password'],
    ['local.deep.db.e', ''],
    ['local.deep.db', 'password?'],
    ['local.made.p', 'password'],
    ['local.made.e', 'endpoint'],
    ['local.list[0]', 'password?'],
    ['local.keys', 'password?'],
    ['local.any.e', 'password?'],
    ['local.any.p', 'password?'],
    ['local.data["password"]', 'secret_string?'],
    ['local.round', 'password?'],
    ['local.plain', ''],
    ['local.none', ''],
    ['local.none.of', 'of'],
    ['[local.pw]', 'password?'],
    ['"a-${local.pw}"', 'password?'],
    ['try(local.pw, null)', 'password?'],
    ['[for p in local.pws : p]', 'password?'],
  ])('${%s}: %s', (code, shown) => {
    expect(said(`\${${code}}`, names)).toBe(shown)
  })

  it('is an instance in brackets, where the declarations are not known', () => {
    const read = (code: string) =>
      shownIn(`\${${code}}`).map(inWord).sort().join(' ')
    // Most often it is: `aws_db_instance.all["a"].password`.
    expect(read(`${ONE}["a"].password`)).toBe('password')
    expect(read(`${ONE}["password"]`)).toBe('*')
  })

  it('is all of a resource of the caller, that may have a count', () => {
    const given = (code: string) =>
      shownIn(`\${${code}}`, new Map([['var.given', `\${${C}}`]]))
        .map(inWord)
        .sort()
        .join(' ')
    expect(given('var.given')).toBe('*')
    // An instance, or one of its attributes, which a text can have.
    expect(given('var.given[0]')).toBe('* *?')
    expect(given('"a-${var.given[0]}"')).toBe('*?')
    expect(given('var.given[0].endpoint')).toBe('*? endpoint endpoint?')
    expect(given('var.given[0]["password"]')).toBe('*? password password?')
    // The caller's resource may have a `for_each`.
    expect(given('var.given.a')).toBe('*? a')
    expect(given('var.given[0].tags.password')).toBe('*? password? tags tags?')
    expect(given('var.given.a.password')).toBe('a password?')
    expect(given('var.given["a"].endpoint')).toBe('a endpoint?')
  })

  it('is one of the caller in what the call of the module gives', () => {
    const own = { ...names, 'var.given': '${try(local.pw, "")}' }
    expect(said('${var.given}', own)).toBe('')
    expect(said(`\${[var.given, local.map.p]}`, own)).toBe('password?')
    const plain = { 'var.given': `\${${D}.password}` }
    expect(said('${var.given}', plain)).toBe('password')
  })
})

describe('shownIn: a value that is a list or a map', () => {
  it('has what each part of it has', () => {
    expect(said([`\${${D}.password}`, 1, null, true])).toBe('password?')
    expect(said({ a: { b: [`\${${D}.password}`] } })).toBe('password?')
    expect(said({ a: `\${${D}}` })).toBe('*?')
    expect(said({ [`\${${D}.password}`]: 1 })).toBe('password?')
    expect(said(undefined)).toBe('')
    expect(said(7)).toBe('')
  })
})

describe('shownIn: what is long, deep, or not read', () => {
  const PART = 'password?'

  it('has all that it names', () => {
    let nested: unknown = { p: `\${${D}.password}` }
    for (let i = 0; i < 60; i++) nested = { a: nested }
    expect(said(nested)).toBe(PART)
    const deep = '['.repeat(200) + `${D}.password` + ']'.repeat(200)
    expect(said(`\${${deep}}`)).toBe(PART)
    const long = `[${'"x", '.repeat(20_000)}${D}[0].password]`
    expect(said(`\${${long}}`)).toBe(PART)
    expect(said(`\${[${D}.password}`)).toBe(PART)
    expect(said(`\${f("a, ${D}.password)}`)).toBe(PART)
    // What is not read can be all of a resource, of which a step gives an attribute.
    const unread = { 'local.unread': `\${f("a, \${${D}})}` }
    expect(said('${local.unread.endpoint}', unread)).toBe('*? endpoint?')
    const locals = { 'local.pw': `\${${D}.password}` }
    expect(
      said(`\${${'['.repeat(200)}local.pw${']'.repeat(200)}}`, locals),
    ).toBe(PART)
  })

  it('takes no long time', () => {
    const names: Record<string, unknown> = { 'local.n0': `\${${D}.password}` }
    for (let i = 1; i < 60; i++)
      names[`local.n${i}`] = [`\${local.n${i - 1}}`, `\${local.n${i - 1}}`]
    const many = Array.from({ length: 5_000 }, (_, i) => `${D}.a${i % 50}`)
    const start = performance.now()
    expect(said('${local.n59}', names)).toBe(PART)
    said(`\${[${many.join(', ')}]}`)
    said(`\${${'['.repeat(20_000)}`)
    said(`\${${`${D}[`.repeat(4_000)}`)
    said(`\${${'var.a ? 1 : '.repeat(4_000)}${D}.password}`)
    expect(performance.now() - start).toBeLessThan(2_000)
  })

  it('takes no long time for a chain of locals, each in lists and maps', () => {
    const chain = (first: string): Record<string, unknown> => {
      const names: Record<string, unknown> = { 'local.l0': first }
      for (let i = 1; i <= 120; i++) {
        const l = `local.l${i - 1}`
        names[`local.l${i}`] = `\${concat(${l}, [${l}], [{ x = ${l} }])}`
      }
      return names
    }
    const start = performance.now()
    expect(said('${local.l120}', chain(`\${[${D}.password]}`))).toBe(PART)
    expect(said('${local.l120}', chain(`\${[${ONE}]}`))).toBe('*?')
    expect(said('${local.l120[0][0].password}', chain(`\${[${ONE}]}`))).toBe(
      '*? password?',
    )
    // Beyond ten lists and maps around a resource, what a step picks is not known.
    const around = (n: number): string => {
      const names: Record<string, unknown> = { 'local.d0': `\${${C}}` }
      for (let i = 1; i <= n; i++)
        names[`local.d${i}`] = `\${tolist([local.d${i - 1}])}`
      return said(`\${local.d${n}${'[0]'.repeat(n + 1)}.password}`, names)
    }
    expect(around(10)).toBe('password?')
    expect(around(11)).toBe('*? password?')
    const inMaps = (n: number): string => {
      const names: Record<string, unknown> = { 'local.m0': `\${${ONE}}` }
      for (let i = 1; i <= n; i++)
        names[`local.m${i}`] = `\${tomap({ x = local.m${i - 1} })}`
      return said(`\${local.m${n}${'.x'.repeat(n)}.password}`, names)
    }
    expect(inMaps(10)).toBe('password?')
    expect(inMaps(11)).toBe('*? password? x?')
    expect(performance.now() - start).toBeLessThan(2_000)
  })
})
