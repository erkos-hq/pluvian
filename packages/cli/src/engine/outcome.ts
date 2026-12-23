/** What a condition of a rule says of a resource, or of one value of it. */
export type NotKnown = {
  kind: 'cannotEvaluate'
  reason: string
  detail?: string
}
export type ConditionOutcome =
  { kind: 'pass' } | { kind: 'violation'; detail: string } | NotKnown
