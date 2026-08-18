/**
 * Typed browser caller for the three /audio-input routes. Plain same-origin
 * JSON POSTs — no gateway envelope, no connection dependency.
 */

import type { DictationError, DictationStatus } from '../types.ts'

/** One /audio-input route response. */
type RouteResult<T> = { ok: true; value: T } | { ok: false; error: DictationError }

async function call<T>(path: string, body?: unknown): Promise<RouteResult<T>> {
  let response: Response
  try {
    response = await fetch(path, {
      method: 'POST',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch (cause) {
    return { ok: false, error: { code: 'transport-error', message: cause instanceof Error ? cause.message : String(cause) } }
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    return { ok: false, error: { code: 'bad-response', message: `HTTP ${response.status} from ${path}` } }
  }
  if (typeof payload !== 'object' || payload === null || !('ok' in payload)) {
    return { ok: false, error: { code: 'bad-response', message: `unexpected response from ${path}` } }
  }
  const record = payload as { ok: boolean; value?: unknown; error?: unknown; transcript?: unknown }
  if (record.ok === true) {
    return { ok: true, value: ('value' in record ? record.value : record) as T }
  }
  const error = record.error
  if (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string') {
    return { ok: false, error: error as DictationError }
  }
  return { ok: false, error: { code: 'bad-response', message: 'unexpected error payload' } }
}

/** Poll the full dictation snapshot. */
export function audioInputStatus(): Promise<RouteResult<DictationStatus>> {
  return call<DictationStatus>('/audio-input/status')
}

/** Begin dictation; optional per-call BCP 47 locale override. */
export async function audioInputStart(locale?: string): Promise<{ ok: true } | { ok: false; error: DictationError }> {
  return await call<{ ok: true }>('/audio-input/start', locale === undefined ? {} : { locale })
}

/** End dictation; resolves with the committed final transcript. */
export async function audioInputStop(): Promise<{ ok: true; transcript: string } | { ok: false; error: DictationError }> {
  const result = await call<{ ok: true; transcript: string }>('/audio-input/stop')
  if (result.ok) {
    const transcript = (result.value as { transcript?: unknown }).transcript
    return { ok: true, transcript: typeof transcript === 'string' ? transcript : '' }
  }
  return result
}

/** Open a browser-mic stream session (spawns the server-side --stream helper). */
export async function audioInputStreamStart(
  locale?: string,
): Promise<{ ok: true } | { ok: false; error: DictationError }> {
  return await call<{ ok: true }>('/audio-input/stream', locale === undefined ? {} : { locale })
}

/** Append one raw PCM chunk to the active stream session. */
export async function audioInputStreamChunk(
  bytes: ArrayBuffer,
): Promise<{ ok: true } | { ok: false; error: DictationError }> {
  let response: Response
  try {
    response = await fetch('/audio-input/stream-chunk', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes,
    })
  } catch (cause) {
    return { ok: false, error: { code: 'transport-error', message: cause instanceof Error ? cause.message : String(cause) } }
  }
  if (response.status === 409) {
    return { ok: false, error: { code: 'no-stream-session', message: 'no active stream session' } }
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    return { ok: false, error: { code: 'bad-response', message: `HTTP ${response.status} from /audio-input/stream-chunk` } }
  }
  if (typeof payload === 'object' && payload !== null && (payload as { ok?: unknown }).ok === true) {
    return { ok: true }
  }
  const error = (payload as { error?: unknown } | null)?.error
  if (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string') {
    return { ok: false, error: error as DictationError }
  }
  return { ok: false, error: { code: 'bad-response', message: 'unexpected response' } }
}