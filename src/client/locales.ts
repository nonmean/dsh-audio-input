/**
 * zh/en copy for the audio-input surface, registered into the DSH locale
 * registry under the plugin namespace. Mirrors the dsh-lan-access locale
 * pattern: a structural locale-service face, uSES-safe re-renders, and a
 * browser-language fallback when the service is absent (standalone/test
 * compositions).
 */
import { useSyncExternalStore } from 'react'

/** Locale dictionary key space (one key per UI string). */
export type AudioInputDict = {
  buttonAriaStart: string
  buttonAriaStop: string
  buttonAriaBusy: string
  buttonAriaElsewhere: string
  chipRecording: string
  chipRecordingRemote: string
  chipRecordingStream: string
  chipStarting: string
  chipStopping: string
  chipError: string
  chipUnavailable: string
  chipActiveElsewhere: string
  chipCommitted: string
}

/** Simplified Chinese copy. */
export const zh: AudioInputDict = {
  buttonAriaStart: '开始语音输入',
  buttonAriaStop: '停止语音输入',
  buttonAriaBusy: '语音输入处理中',
  buttonAriaElsewhere: '语音输入已在其他会话中激活',
  chipRecording: '正在聆听…',
  chipRecordingRemote: '正在通过远程 Mac 聆听…',
  chipRecordingStream: '正在通过本机浏览器聆听…',
  chipStarting: '正在启动语音识别…',
  chipStopping: '正在结束…',
  chipError: '语音输入出错',
  chipUnavailable: '语音输入不可用',
  chipActiveElsewhere: '语音输入已在其他会话中激活',
  chipCommitted: '已插入转写',
}

/** English copy. */
export const en: AudioInputDict = {
  buttonAriaStart: 'Start dictation',
  buttonAriaStop: 'Stop dictation',
  buttonAriaBusy: 'Dictation in progress',
  buttonAriaElsewhere: 'Dictation is active in another session',
  chipRecording: 'Listening…',
  chipRecordingRemote: 'Listening on the remote Mac…',
  chipRecordingStream: 'Listening through this browser…',
  chipStarting: 'Starting speech recognition…',
  chipStopping: 'Finishing…',
  chipError: 'Dictation error',
  chipUnavailable: 'Dictation unavailable',
  chipActiveElsewhere: 'Dictation is active in another session',
  chipCommitted: 'Transcript inserted',
}

/** The plugin's locale namespace (dictionary registry key). */
export const LOCALE_NS = 'audio-input'

/** The locale service face this plugin consumes (subset of LocaleRuntime). */
export interface AudioInputLocaleService {
  getSnapshot(): { active: string }
  subscribe(fn: () => void): () => void
  register(ns: string, locale: string, dict: Record<string, string>): () => void
}

let service: AudioInputLocaleService | undefined

/** Bind the locale service (apply time); surfaces re-render on locale switches. */
export function attachLocale(locale: AudioInputLocaleService): void {
  service = locale
}

/** Current active locale id ('zh' | 'en'), or a browser-language guess. */
export function activeLocale(): string {
  if (service !== undefined) return service.getSnapshot().active
  if (typeof navigator !== 'undefined') {
    const primary = (navigator.language ?? '').toLowerCase().split('-')[0]
    if (primary === 'zh') return 'zh'
  }
  return 'en'
}

/** React subscription seam for the active locale (useSyncExternalStore). */
export function subscribeLocale(fn: () => void): () => void {
  return service?.subscribe(fn) ?? (() => {})
}

/** Resolve one copy key in the active locale. */
export function translate(key: keyof AudioInputDict): string {
  const dict = activeLocale() === 'zh' ? zh : en
  return dict[key] ?? String(key)
}

/** React hook: re-render on locale switches (useSyncExternalStore). */
export function useLocale(): string {
  return useSyncExternalStore(subscribeLocale, activeLocale)
}