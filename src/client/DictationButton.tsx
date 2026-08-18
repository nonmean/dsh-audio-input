/**
 * The composer mic button (conversation.input.right seat, session scope).
 *
 * Owns the dictation lifecycle for the session it renders in: click to
 * start, click again to stop and commit the final transcript into the
 * composer draft. While dictation runs elsewhere, the button renders
 * disabled with an explanatory title. Live partials and errors render in the
 * dock chip (DictationChip), which reads the same module store.
 *
 * Polling: while the host phase is not idle (or an RPC is in flight), the
 * button polls /audio-input/status every 250 ms and merges the snapshot into
 * the shared store — partials stay fresh and helper-side failures surface
 * without any event channel.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { audioInputStart, audioInputStatus, audioInputStop } from './api.ts'
import {
  getAudioInputState, patchAudioInput, subscribeAudioInput,
} from './store.ts'
import { translate, useLocale } from './locales.ts'

/** The registration-side injected face: the session this button renders in. */
export interface DictationButtonInjected {
  /** Session id (the slot inject callback receives it). */
  readonly sessionId: string
  /** Marker field: no business face is shared with the apply world. */
  children?: never
}

/**
 * The standard-kit slice this component consumes (ui-conversation's session
 * standard kit: the public draft write path and the draft selector hook).
 * Declared structurally and read defensively — when absent, the transcript
 * stays visible in the dock chip instead of being committed.
 */
export interface DictationInputKit {
  inputActions: { setDraft(text: string): void }
  useInput: <T>(selector: (state: { draft: string }) => T) => T
}

/** Full component props (injected face + standard kit + locale seat). */
export type DictationButtonProps = DictationButtonInjected & Partial<DictationInputKit>

/** Poll cadence while dictation is active. */
const POLL_INTERVAL_MS = 250

/** A small inline mic glyph (no icon dependency). */
function MicIcon({ active }: { active: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      aria-hidden="true"
      style={{ display: 'block' }}
    >
      <rect x="5.5" y="1.5" width="5" height="7.5" rx="2.5" fill="currentColor" />
      <path
        d="M8 12.5c2.2 0 4-1.7 4-3.8V7.2M8 12.5c-2.2 0-4-1.7-4-3.8V7.2M8 12.5v2.2M5.2 14.7h5.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {active && <circle cx="12.2" cy="3.8" r="1.6" fill="#ff5252" />}
    </svg>
  )
}

/** The composer mic button. */
export function DictationButton({ sessionId, inputActions, useInput, }: DictationButtonProps) {
  const state = useSyncExternalStore(subscribeAudioInput, getAudioInputState)
  const [recording, setRecording] = useState(false)
  const [busy, setBusy] = useState(false)
  // The current draft at render time, kept in a ref for the click handler
  // (hooks cannot be called inside event handlers).
  const draft = useInput !== undefined ? useInput((s) => s.draft) : ''
  const draftRef = useRef(draft)
  draftRef.current = draft
  // Locale subscription keeps copy fresh on language switches.
  const _locale = useLocale()

  const status = state.status
  const phase = status?.phase ?? 'idle'
  const active = phase !== 'idle'
  const activeElsewhere = active && state.ownerSession !== sessionId
  const disabled = busy || (active && state.ownerSession !== sessionId)

  // Poll while dictation is active anywhere, while this button started it
  // (recording), or while an RPC is in flight. The `recording` term matters:
  // the start RPC's busy flip would otherwise stop polling before the first
  // status poll lands, leaving the store's phase stuck on 'idle' — which is
  // what made the second click look like a start instead of a stop.
  useEffect(() => {
    if (!active && !state.busy && !recording) return
    let cancelled = false
    const tick = async (): Promise<void> => {
      const result = await audioInputStatus()
      if (cancelled) return
      if (result.ok) {
        patchAudioInput({ status: result.value })
      } else {
        patchAudioInput({ localError: result.error })
      }
    }
    void tick()
    const id = setInterval(() => { void tick() }, POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [active, state.busy, recording])

  const handleClick = useCallback(async () => {
    if (disabled) return
    const hostPhase = getAudioInputState().status?.phase ?? 'idle'
    // Stop when this button started the dictation (local truth) OR the host
    // reports an active phase. The local `recording` flag is authoritative:
    // the host phase may lag behind the click, and a stale store phase must
    // never turn a stop click into a second start.
    if (recording || hostPhase === 'recording' || hostPhase === 'starting') {
      // Only the session that started dictation may stop it — unless this
      // button itself started it (recording), in which case proceed even if
      // the owner marker was clobbered by a transient error patch.
      if (!recording && getAudioInputState().ownerSession !== sessionId) return
      setBusy(true)
      try {
        const result = await audioInputStop()
        if (result.ok) {
          patchAudioInput({ status: null, ownerSession: null, localError: null })
          const transcript = result.transcript.trim()
          if (transcript !== '' && inputActions !== undefined) {
            const current = draftRef.current
            inputActions.setDraft(current.trim() === '' ? transcript : `${current.trimEnd()} ${transcript}`)
          }
          setRecording(false)
        } else {
          patchAudioInput({ localError: result.error })
        }
      } finally {
        setBusy(false)
      }
      return
    }
    // Start dictation in this session.
    setBusy(true)
    try {
      const result = await audioInputStart()
      if (result.ok) {
        setRecording(true)
        patchAudioInput({ ownerSession: sessionId, localError: null })
      } else {
        patchAudioInput({ localError: result.error })
      }
    } finally {
      setBusy(false)
    }
  }, [disabled, sessionId, inputActions, recording, state.ownerSession])

  const aria = recording
    ? translate('buttonAriaStop')
    : activeElsewhere
      ? translate('buttonAriaElsewhere')
      : busy
        ? translate('buttonAriaBusy')
        : translate('buttonAriaStart')

  return (
    <button
      type="button"
      aria-label={aria}
      title={activeElsewhere ? translate('chipActiveElsewhere') : undefined}
      onClick={() => { void handleClick() }}
      disabled={disabled}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 28,
        height: 28,
        padding: 0,
        border: 'none',
        borderRadius: 6,
        background: 'transparent',
        color: recording
          ? 'var(--dsw-alias-button-primary-fill)'
          : 'var(--dsw-alias-label-secondary)',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.45 : 1,
      }}
    >
      <MicIcon active={recording} />
    </button>
  )
}
