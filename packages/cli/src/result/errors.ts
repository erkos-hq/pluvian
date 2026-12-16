/** The failure track: operational failures only (doc 06, Rule 1). */

export interface RuleValidationError {
  /** Counted from 0; a message for a person counts from 1. */
  readonly ruleIndex: number
  /** The rule's own `.id()`, if it has a valid one. The problem of an id that
   *  two rules have goes without it, as it names the id itself. */
  readonly ruleId?: string
  readonly problem: string
}

export type EngineError =
  | { readonly kind: 'ConfigNotFound'; readonly path: string }
  | {
      readonly kind: 'ConfigInvalid'
      readonly path: string
      readonly detail: string
    }
  | {
      readonly kind: 'VersionMismatch'
      readonly required: string
      readonly running: string
    }
  | {
      readonly kind: 'SpecLoadFailed'
      readonly path: string
      readonly detail: string
    }
  | { readonly kind: 'SpecInvalid'; readonly errors: RuleValidationError[] }
  | { readonly kind: 'PathNotFound'; readonly path: string }
  | {
      /** A `terraform` path with no Terraform files directly in it. */
      readonly kind: 'NoTerraformFiles'
      /** As `pluvian.json` would name it: `./terraform`. */
      readonly path: string
      /** Folders below it that have some, named the same way: ten at most, and
       *  never `modules` and the like (`isNeverRoot`). */
      readonly subfolders: readonly string[]
      /** Whether there may be others. */
      readonly more: boolean
    }
  | {
      readonly kind: 'ParseFailed'
      readonly file: string
      readonly detail: string
    }
  | {
      /** What is in a root's `.terraform` folder can lead the plan to other files
       *  than those that are checked (`data-folder.ts`). */
      readonly kind: 'DataFolderInvalid'
      readonly file: string
      readonly detail: string
    }
