/**
 * The composer mic button (conversation.input.right seat, session scope).
 *
 * Dictation source selection (first match wins):
 *
 *  1. remote — a remote helper is registered (status.remoteConnected): the
 *     server drives the helper running on another Mac (recognition there).
 *  2. stream — browser-mic streaming (status.streamSupported AND a secure
 *     context): the browser's own microphone is streamed to the server's
 *     Speech framework. Zero installation on the client machine — this is
 *     the default for everyone.
 *  3. local — the browser is on the server machine (status.clientLoopback):
 *     the server Mac's microphone via the native helper.
 *  4. blocked — a LAN client on plain HTTP: browsers refuse getUserMedia
 *     outside a secure context, and native-local would use the wrong mic.
 *     The button then explains the options (HTTPS/localhost or the remote
 *     helper) instead of silently misbehaving.
 *
 * Click to start, click again to stop and commit the final transcript into
 * the composer draft. While dictation runs elsewhere, the button renders
 * disabled. Live partials and errors render in the dock chip
 * (DictationChip), which reads the same module store.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  audioInputStart, audioInputStreamChunk, audioInputStreamStart, audioInputStatus, audioInputStop,
} from './api.ts'
import {
  getAudioInputState, patchAudioInput, subscribeAudioInput,
} from './store.ts'
import { startBrowserCapture, type BrowserCaptureHandle } from './browser-capture.ts'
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

/** Whether the page is a secure context (required for getUserMedia). */
function isSecureContext(): boolean {
  return typeof window === 'undefined' ? false : window.isSecureContext === true
}

/** The composer mic button. */
export function DictationButton({ sessionId, inputActions, useInput }: DictationButtonProps) {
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
  const captureRef = useRef<BrowserCaptureHandle | undefined>(undefined)
  const stoppingRef = useRef(false)

  const status = state.status
  const phase = status?.phase ?? 'idle'
  const active = phase !== 'idle'
  const activeElsewhere = active && state.ownerSession !== sessionId
  const disabled = busy || (active && state.ownerSession !== sessionId)

  // Which dictation source this browser should use.
  const mode = ((): 'remote' | 'stream' | 'local' | 'blocked' => {
    if (status?.remoteConnected === true) return 'remote'
    if (status?.streamSupported === true && isSecureContext()) return 'stream'
    if (status?.clientLoopback === true) return 'local'
    return 'blocked'
  })()

  // Poll while dictation is active anywhere (or an RPC is in flight).
  useEffect(() => {
    if (!active && !state.busy) return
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
  }, [active, state.busy])

  /** Stop the browser capture and commit the transcript via the stop RPC. */
  const stopAndCommit = useCallback(async (): Promise<void> => {
    stoppingRef.current = true
    captureRef.current?.stop()
    captureRef.current = undefined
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
      stoppingRef.current = false
      setBusy(false)
    }
  }, [inputActions])

  /** Stream flow: browser mic → chunked PCM → server recognition. */
  const startStream = useCallback(async (): Promise<void> => {
    const opened = await audioInputStreamStart()
    if (!opened.ok) {
      patchAudioInput({ localError: opened.error })
      return
    }
    setRecording(true)
    patchAudioInput({ ownerSession: sessionId, localError: null })
    try {
      const capture = await startBrowserCapture((bytes) => {
        if (stoppingRef.current) return
        void audioInputStreamChunk(bytes).then((result) => {
          if (!result.ok && !stoppingRef.current) {
            patchAudioInput({ localError: result.error })
            captureRef.current?.stop()
            captureRef.current = undefined
          }
        })
      })
      captureRef.current = capture
    } catch (cause) {
      // Mic permission denied, insecure context, or a browser quirk: close
      // the server session and surface the reason.
      setRecording(false)
      await audioInputStop().catch(() => undefined)
      patchAudioInput({
        ownerSession: null,
        localError: {
          code: 'mic-denied',
          message: cause instanceof Error
            ? `Browser microphone unavailable: ${cause.message}`
            : 'Browser microphone unavailable',
        },
      })
    }
  }, [sessionId])

  const handleClick = useCallback(async () => {
    if (disabled) return
    const hostPhase = getAudioInputState().status?.phase ?? 'idle'
    if (hostPhase === 'recording' || hostPhase === 'starting') {
      // Stop and commit into this session's draft.
      if (getAudioInputState().ownerSession !== sessionId) return
      setBusy(true)
      await stopAndCommit()
      return
    }
    // Start dictation.
    if (mode === 'blocked') {
      patchAudioInput({
        localError: {
          code: 'browser-mic-blocked',
          message: 'Your browser cannot use its microphone over plain HTTP on the LAN. '
            + 'Open the GUI via http://localhost:3080 (e.g. an SSH tunnel), add HTTPS, '
            + 'or run dsh-audio-speech --remote on this Mac for native dictation.',
        },
      })
      return
    }
    setBusy(true)
    try {
      if (mode === 'stream') {
        await startStream()
      } else {
        // remote or local: the server owns the capture.
        const result = await audioInputStart()
        if (result.ok) {
          setRecording(true)
          patchAudioInput({ ownerSession: sessionId, localError: null })
        } else {
          patchAudioInput({ localError: result.error })
        }
      }
    } finally {
      setBusy(false)
    }
  }, [disabled, sessionId, mode, startStream, stopAndCommit])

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
