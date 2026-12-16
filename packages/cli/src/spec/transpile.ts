import type { createJiti } from 'jiti'

// jiti names these types only for a module that is not CommonJS.
type Options = NonNullable<Parameters<typeof createJiti>[1]>
type Transform = NonNullable<Options['transform']>
type TransformOptions = Parameters<Transform>[0]

/**
 * Remember what a transpiler made of each file, while neither its text nor the
 * options change. In memory, and only for this process: an editor loads the spec
 * after each save, and the engine's own files are the same each time.
 */
export function remembering(
  transpile: (options: TransformOptions) => string,
): Transform {
  const last = new Map<string, { key: string; code: string }>()
  return (options) => {
    const file = options.filename ?? ''
    const key = JSON.stringify(options)
    const known = last.get(file)
    if (known?.key === key) return { code: known.code }
    const code = transpile(options)
    last.set(file, { key, code })
    return { code }
  }
}
