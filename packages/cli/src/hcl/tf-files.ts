/**
 * Which files Terraform reads, by their name: `.tf`, in its own syntax, and
 * `.tf.json`, in JSON (`tf-json.ts`).
 */
const TF_FILE = /\.tf(?:\.json)?$/

/** Whether a path ends as one, whatever comes before. */
export const endsAsTf = (file: string): boolean => TF_FILE.test(file)

export const isTfJson = (file: string): boolean => file.endsWith('.tf.json')

/** Not a file whose name starts with a dot: Terraform leaves it out. */
export const isTfFile = (name: string): boolean =>
  endsAsTf(name) && !name.startsWith('.')

/** Terraform puts what such a file says over what the other files say. */
export const isOverrideFile = (name: string): boolean =>
  /(?:^|_)override\.tf(?:\.json)?$/.test(name)
