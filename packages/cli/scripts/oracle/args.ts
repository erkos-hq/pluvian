/** One OpenTofu process group per job: more would only crowd the machine. */
const MAX_JOBS = 32

/** The flags of `npm run corpus:label` (scripts/corpus-label.ts). */
export function labelArgs(
  argv: readonly string[],
  cores: number,
): { only: string; jobs: number } {
  let only = ''
  let jobs = Math.max(1, Math.min(8, cores - 1))
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--only') {
      // Nothing after it would relabel every case, and rewrite every label.
      const prefix = argv[++i]
      if (!prefix || prefix.startsWith('--'))
        throw new Error('--only takes the start of a case id')
      only = prefix
    } else if (argv[i] === '--jobs') {
      const n = argv[++i] ?? ''
      jobs = /^\d+$/.test(n) ? Number(n) : NaN
    } else
      throw new Error(
        `unknown argument ${argv[i]}; the flags are --only and --jobs`,
      )
  }
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > MAX_JOBS)
    throw new Error(`--jobs takes a whole number from 1 to ${MAX_JOBS}`)
  return { only, jobs }
}
