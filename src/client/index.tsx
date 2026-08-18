/**
 * dsh-audio-input browser half.
 *
 * Two composer surfaces over one module store:
 *
 * 1. DictationButton — the mic toggle at the right end of the composer tool
 *    row (conversation.input.right). Click to start dictation in this
 *    session, click again to stop and commit the final transcript into the
 *    draft. Owns the lifecycle RPCs and the status polling.
 *
 * 2. DictationChip — the live-dictation strip above the composer card
 *    (conversation.input.dock): state label, live partial transcript, and
 *    surfaced errors. Purely a render of the shared store.
 *
 * The host half is reached through plain same-origin /audio-input routes, so
 * this bundle has no value imports beyond the platform module table (react,
 * cordis, ui-slots); everything else is type-only or inlined.
 */
import type { Context } from '@deepseek-ai/cordis'
import { DictationButton, type DictationButtonInjected } from './DictationButton.tsx'
import { DictationChip, type DictationChipInjected } from './DictationChip.tsx'
import {
  attachLocale, en, LOCALE_NS, zh, type AudioInputLocaleService,
} from './locales.ts'

/** The client slots service face (subset of the runtime SlotRegistry). */
export interface AudioInputSlotsService {
  register(options: {
    name: string
    id?: string
    order?: number
    locale?: string
    inject?: (...args: unknown[]) => object
  }, component: unknown): () => void
  /** Run a callback for each declaration lifetime of a slot (no-op while undeclared). */
  inject(key: string, callback: () => () => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    slots: AudioInputSlotsService
    locale: AudioInputLocaleService
  }
}

/**
 * Services required before mounting: NONE — an inject-less row starts in the
 * first boot wave. The slots/locale surfaces mount from a child fiber that
 * waits for those services.
 */
export const inject: string[] = []

/**
 * Client plugin body.
 * @param ctx - the client cordis context (slots/locale via child fiber).
 */
export function apply(ctx: Context): void {
  ctx.inject(['slots', 'locale'], (uiCtx) => {
    // Follow the DSH i18n system: register the plugin's dictionaries into the
    // shared locale registry; surfaces re-render on locale switches. Disposers
    // run on fiber disposal (HMR-safe).
    attachLocale(uiCtx.locale)
    uiCtx.effect(() => {
      const offZh = uiCtx.locale.register(LOCALE_NS, 'zh', zh)
      const offEn = uiCtx.locale.register(LOCALE_NS, 'en', en)
      return () => {
        offZh()
        offEn()
      }
    }, 'dsh-audio-input: dictionaries')

    // The mic button: right end of the composer tool row, before the send
    // button (contributed only while the row declares the seat).
    uiCtx.slots.inject('conversation.input.right', () => uiCtx.slots.register({
      name: 'conversation.input.right',
      id: 'audio-input',
      order: 100,
      inject: (sessionId: unknown): DictationButtonInjected => ({ sessionId: String(sessionId ?? '') }),
    }, DictationButton))

    // The live-transcript strip: a full-width row above the composer card.
    uiCtx.slots.inject('conversation.input.dock', () => uiCtx.slots.register({
      name: 'conversation.input.dock',
      id: 'audio-input',
      order: 100,
      inject: (): DictationChipInjected => ({}),
    }, DictationChip))
  })
}
