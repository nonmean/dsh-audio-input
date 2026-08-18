/**
 * Wire payloads of the /audio-input routes, shared by the host half (emits)
 * and the browser half (consumes). Everything here is plain JSON.
 */

/** One dictation lifecycle phase. */
export type DictationPhase = 'idle' | 'starting' | 'recording' | 'stopping'

/** Where the current dictation's audio is captured and recognized. */
export type DictationSource = 'local' | 'remote'

/** A stable, machine-readable audio-input failure. */
export interface DictationError {
  readonly code: string
  readonly message: string
}

/** Full host-side dictation status snapshot (polled by the browser half). */
export interface DictationStatus {
  /** Current dictation phase. */
  readonly phase: DictationPhase
  /** Whether the native helper is usable on this host (macOS + binary). */
  readonly available: boolean
  /** Why the helper is unavailable, when it is. */
  readonly unavailableReason: string | null
  /** Active recognizer locale. */
  readonly locale: string
  /** Latest partial transcript while recording ('' when none yet). */
  readonly partial: string
  /** Final transcript of the most recently completed dictation. */
  readonly lastFinal: string
  /** Monotonic sequence of lastFinal; 0 until the first final lands. */
  readonly lastFinalSeq: number
  /** Monotonic helper event counter (diagnostics). */
  readonly seq: number
  /** Last surfaced error, if any. */
  readonly error: DictationError | null
  /**
   * Capture source of the current dictation: the server Mac's microphone
   * (local helper) or a remote Mac's (helper running there with --remote).
   * Null while idle.
   */
  readonly source: DictationSource | null
  /** Whether a remote helper is currently registered (heartbeat window). */
  readonly remoteConnected: boolean
}
