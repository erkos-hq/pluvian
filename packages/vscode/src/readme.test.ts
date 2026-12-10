import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'

// README.md is the extension's page on the Marketplace and Open VSX.
const read = (rel: string): string =>
  fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')

describe('the store page (README.md)', () => {
  const readme = read('README.md')
  const { contributes } = JSON.parse(read('package.json')) as {
    contributes: {
      commands: { title: string }[]
      configuration: { properties: Record<string, { default: unknown }> }
    }
  }

  it('names the commands there are, and no other', () => {
    const named = [...readme.matchAll(/\*\*(pluvian: [^*]+)\*\*/g)].map(
      (m) => m[1],
    )
    expect([...new Set(named)].sort()).toEqual(
      contributes.commands.map(({ title }) => title).sort(),
    )
  })

  it('lists the settings there are, each once, with its default', () => {
    const rows = readme
      .split('\n')
      .filter((line) => /^\|\s*`?pluvian\./.test(line))
      .map((line) => line.split('|').map((cell) => cell.trim()))
      .map(([, name, value]) => `${name} ${value}`)
    expect(rows.sort()).toEqual(
      Object.entries(contributes.configuration.properties)
        .map(([name, setting]) => `\`${name}\` \`${String(setting.default)}\``)
        .sort(),
    )
  })

  // vsce rewrites a relative link from the repository root, not from this
  // folder, so it would open the wrong page.
  it('links with full https addresses, and only to files this repository has', () => {
    const targets = [
      ...readme.matchAll(
        /(?:\]\(|^\[[^\]]+\]:\s*|(?:src|href)=["'])([^)\s"']+)/gm,
      ),
    ].map((m) => m[1] ?? '')
    expect(targets.length).toBeGreaterThan(0)
    expect(targets.filter((t) => !t.startsWith('https://'))).toEqual([])
    const missing = targets
      .map(
        (t) =>
          /^https:\/\/github\.com\/erkos-hq\/pluvian\/(?:blob|tree)\/main\/([^#]+)/.exec(
            t,
          )?.[1],
      )
      .filter((file) => file !== undefined)
      .filter((file) => !fs.existsSync(path.join(__dirname, '../../..', file)))
    expect(missing).toEqual([])
  })
})
