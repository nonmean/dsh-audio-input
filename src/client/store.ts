/**
 * Shared dictation UI state, module-scoped so the composer button (which owns
 * the lifecycle verbs) and the dock chip (which renders the live transcript)
 * read one snapshot without prop drilling. Polling lives in the button; the
 * chip only subscribes.
 */

import type { DictationStatus } from '../types.ts'

/** Local UI state on top of the host snapshot. */
export interface AudioInputUiState {
  /** Last polled host status (null until the first poll settles). */
  status: DictationStatus | null
  /** Session id that started the current dictation, if any. */
  ownerSession: string | null
  /** A start/stop RPC is in flight. */
  busy: boolean
  /** Last local RPC failure (host status.error is separate). */
  localError: { code: string; message: string } | null
}

const initial: AudioInputUiState = {
  status: null,
  ownerSession: null,
  busy: false,
  localError: null,
}

let state: AudioInputUiState = initial
const listeners = new Set<() => void>()

/** Current snapshot (uSES-safe). */
export function getAudioInputState(): AudioInputUiState {
  return state
}

/** Subscribe to snapshot changes. */
export function subscribeAudioInput(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** Replace the snapshot. */
export function setAudioInputState(next: AudioInputUiState): void {
  state = next
  for (const fn of [...listeners]) fn()
}

/** Merge a partial update into the snapshot. */
export function patchAudioInput(patch: Partial<AudioInputUiState>): void {
  setAudioInputState({ ...state, ...patch })
}

/** Whether a dictation session is active anywhere (any phase but idle). */
export function audioInputActive(): boolean {
  return state.status !== null && state.status.phase !== 'idle'
}
