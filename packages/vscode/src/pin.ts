// The version that `pluvian.json` pins, if it is not the one of the engine in
// this extension. The editor checks all the same (spec 11), and says so for as
// long as the two differ. Pure: no `vscode` import.
import { pinStatus } from '@erkos/pluvian'

export interface PinMismatch {
  readonly pinned: string
  readonly running: string
}

/** Any difference counts, as the CLI runs exactly the version of the pin. */
export function pinMismatch(
  pinned: string | undefined,
  running: string,
): PinMismatch | undefined {
  return pinned !== undefined && pinned !== running
    ? { pinned, running }
    : undefined
}

/**
 * What to say about it. A pin is repository text, and a notification renders
 * `[text](command:…)` as a link: so only an exact version is repeated.
 */
function say(
  { pinned, running }: PinMismatch,
  code: (text: string) => string,
): string {
  const status = pinStatus(pinned, running)
  const pin = status === 'not exact' ? 'no exact version' : code(pinned)
  const what =
    status === 'newer'
      ? 'To check with the same version, update the pluvian extension.'
      : `${status === 'older' ? 'To raise the pin' : 'To write one'}, ` +
        `run in the project's folder: ${code(`npx @erkos/pluvian@${running} update`)}`
  return `pluvian.json pins ${pin}, the editor checks with ${code(running)}. ${what}`
}

export const pinNote = (mismatch: PinMismatch): string =>
  say(mismatch, (text) => text)

/** The same for a hover. As code, nothing in it is taken for an address. */
export const pinNoteMarkdown = (mismatch: PinMismatch): string =>
  say(mismatch, (text) => `\`${text}\``)
