/**
 * A text as Terraform reads it where a bool or a number is wanted. One that it
 * refuses stays a text, and so does a number such as `"+22"` or `"2.2e1"`.
 */
export function toBool(value: unknown): unknown {
  if (value === 'true' || value === '1') return true
  if (value === 'false' || value === '0') return false
  return value
}

export const toNumber = (value: unknown): unknown =>
  typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)
    ? Number(value)
    : value
