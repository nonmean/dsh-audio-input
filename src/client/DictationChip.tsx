/**
 * The live-dictation strip (conversation.input.dock seat, session scope):
 * renders while dictation is active anywhere, showing the state label, the
 * live partial transcript, and the last surfaced error. Purely a render of
 * the shared store — lifecycle verbs live on the composer mic button.
 */
import { useSyncExternalStore } from 'react'
import {
  getAudioInputState, subscribeAudioInput,
} from './store.ts'
import { translate, useLocale } from './locales.ts'

/** The registration-side injected face (empty — the chip owns no verbs). */
export interface DictationChipInjected {
  /** Marker field: no business face is shared with the apply world. */
  children?: never
}

/** Full component props of the chip. */
export type DictationChipProps = DictationChipInjected

/** A small pulsing mic glyph. */
function MicGlyph() {
  return (
    <svg
      width="12"
      height="12"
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
    </svg>
  )
}

/** The live-dictation strip above the composer card. */
export function DictationChip(_props: DictationChipProps) {
  const state = useSyncExternalStore(subscribeAudioInput, getAudioInputState)
  // Locale subscription keeps copy fresh on language switches.
  const _locale = useLocale()
  const status = state.status
  const error = state.localError ?? status?.error ?? null
  const active = status !== null && status.phase !== 'idle'

  if (!active && error === null) return null

  const label = error !== null
    ? translate('chipError')
    : status?.phase === 'starting'
      ? translate('chipStarting')
      : status?.phase === 'stopping'
        ? translate('chipStopping')
        : status?.source === 'remote'
          ? translate('chipRecordingRemote')
          : status?.source === 'stream'
            ? translate('chipRecordingStream')
            : translate('chipRecording')

  const partial = status?.partial ?? ''

  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 6,
        maxWidth: '100%',
        padding: '4px 8px',
        borderRadius: 6,
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l2)',
        color: error !== null
          ? 'var(--dsw-alias-danger-text)'
          : 'var(--dsw-alias-label-secondary)',
        fontSize: 12,
        lineHeight: '18px',
        overflow: 'hidden',
      }}
    >
      <span style={{ display: 'inline-flex', alignItems: 'center', flex: 'none', paddingTop: 3 }}>
        <MicGlyph />
      </span>
      <span style={{ flex: 'none', whiteSpace: 'nowrap' }}>{label}</span>
      <span style={{
        flex: '1 1 auto',
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        color: error !== null ? 'inherit' : 'var(--dsw-alias-label-primary)',
      }}>
        {error !== null ? error.message : (partial !== '' ? partial : '​')}
      </span>
    </div>
  )
}