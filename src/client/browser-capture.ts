/**
 * Browser microphone capture for stream mode: getUserMedia →
 * ScriptProcessorNode → windowed-average downsample to 16 kHz mono →
 * little-endian Int16 PCM chunks (4096 frames = 256 ms = 8 KB each).
 *
 * getUserMedia requires a secure context (HTTPS or localhost) — the caller
 * checks window.isSecureContext before invoking this.
 */

/** Stop handle for an active capture. */
export interface BrowserCaptureHandle {
  stop(): void
}

/** Target sample rate the Speech framework input expects. */
export const STREAM_SAMPLE_RATE = 16000
/** Output frames per chunk (256 ms at 16 kHz). */
const CHUNK_FRAMES = 4096

/** Start capturing the browser microphone and emit Int16 chunks. */
export async function startBrowserCapture(
  onChunk: (bytes: ArrayBuffer) => void,
): Promise<BrowserCaptureHandle> {
  if (typeof navigator === 'undefined' || navigator.mediaDevices?.getUserMedia === undefined) {
    throw new Error('this browser does not support microphone capture')
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  })

  const AudioContextCtor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (AudioContextCtor === undefined) {
    stream.getTracks().forEach(track => track.stop())
    throw new Error('this browser does not support Web Audio')
  }
  const context = new AudioContextCtor()
  const source = context.createMediaStreamSource(stream)
  // Deprecated but universally supported; a worklet would need an extra
  // module URL, which the closure-factory bundle cannot conveniently serve.
  const processor = context.createScriptProcessor(4096, 1, 1)
  const inputRate = context.sampleRate
  const ratio = inputRate / STREAM_SAMPLE_RATE

  let running = true
  let sum = 0
  let count = 0
  let carry = 0
  let pending: number[] = []

  const flushChunk = (): void => {
    if (pending.length === 0) return
    const bytes = new Uint8Array(pending.length * 2)
    for (let i = 0; i < pending.length; i++) {
      const sample = pending[i]
      const value = sample < 0 ? sample * 32768 : sample * 32767
      const clamped = Math.max(-32768, Math.min(32767, value)) | 0
      bytes[i * 2] = clamped & 0xff
      bytes[i * 2 + 1] = (clamped >> 8) & 0xff
    }
    pending = []
    onChunk(bytes.buffer)
  }

  processor.onaudioprocess = (event) => {
    if (!running) return
    const input = event.inputBuffer.getChannelData(0)
    for (let i = 0; i < input.length; i++) {
      sum += input[i]
      count += 1
      carry += ratio
      if (carry >= 1) {
        pending.push(sum / count)
        sum = 0
        count = 0
        carry -= 1
        if (pending.length >= CHUNK_FRAMES) flushChunk()
      }
    }
  }

  source.connect(processor)
  processor.connect(context.destination)
  if (context.state === 'suspended') {
    void context.resume().catch(() => {})
  }

  return {
    stop(): void {
      if (!running) return
      running = false
      try { processor.disconnect() } catch { /* already gone */ }
      try { source.disconnect() } catch { /* already gone */ }
      stream.getTracks().forEach(track => track.stop())
      void context.close().catch(() => {})
    },
  }
}
