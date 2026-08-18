/**
 * dsh-audio-input host half.
 *
 * Owns one long-lived helper subprocess (native/bin/dsh-audio-speech, built
 * from native/SpeechCapture.swift) that drives the Apple Speech framework
 * (SFSpeechRecognizer over an AVAudioEngine microphone tap) and speaks a
 * line-delimited JSON protocol on stdout. The browser half reaches this half
 * through three fenced JSON routes on the web server:
 *
 *   POST /audio-input/status   → { ok: true, status: DictationStatus }
 *   POST /audio-input/start    → { ok: true } | { ok: false, error }
 *     body: { locale?: string }
 *   POST /audio-input/stop     → { ok: true, transcript } | { ok: false, error }
 *
 * Routes are plain JSON in/out (same-origin, like the shipped /lan-access
 * plugin), so the plugin needs no gateway or Typert machinery and works on
 * any harness version that mounts the webserver.
 *
 * @module dsh-audio-input
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type { DictationError, DictationPhase, DictationStatus } from './types.ts'

export type { DictationError, DictationPhase, DictationStatus } from './types.ts'

/** Plugin row config for `audio-input`. */
export interface AudioInputConfig {
  /** Default BCP 47 recognizer locale. */
  locale: string
  /** Force on-device recognition (offline; narrower language support). */
  onDevice: boolean
}

/** Stable Cordis plugin name (the loader row mounts this package). */
export const name = 'dsh-audio-input'

/** Config schema for the plugin row. */
export const Config: z<AudioInputConfig> = z.object({
  locale: z.string().default('en-US'),
  onDevice: z.boolean().default(false),
})

/** One webserver service slice this plugin reads (structural subset). */
export interface AudioInputWebServer {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    webServer: AudioInputWebServer
  }
}

/** One NDJSON event emitted by the native helper. */
interface HelperEvent {
  type: string
  seq?: number
  text?: string
  code?: string
  message?: string
}

/** Ceiling for a stop() to flush the final transcript before forced termination. */
const STOP_TIMEOUT_MS = 8_000
/** Retained stderr tail surfaced in failure diagnostics. */
const STDERR_TAIL = 4096
/** Helper binary shipped with this package (relative to lib/). */
const HELPER_RELATIVE = '../native/bin/dsh-audio-speech'
/** Request-body size bound of the POST routes. */
const MAX_BODY_BYTES = 64 * 1024

/** Write one JSON response. */
function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(text)
}

/** Read a bounded JSON request body. */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  return await new Promise((resolve) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        resolve(null)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') {
        resolve({})
        return
      }
      try {
        const value = JSON.parse(text)
        resolve(typeof value === 'object' && value !== null && !Array.isArray(value)
          ? value as Record<string, unknown>
          : null)
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })
}

/**
 * The dictation controller: helper subprocess lifecycle, NDJSON protocol
 * parsing, and the status snapshot the routes serve.
 */
class DictationController {
  private child: ChildProcessWithoutNullStreams | undefined
  private phase: DictationPhase = 'idle'
  private partial = ''
  private lastFinal = ''
  private lastFinalSeq = 0
  private seq = 0
  private error: DictationError | null = null
  private buffer = ''
  private stderrTail = ''
  private stopResolve: ((transcript: string) => void) | undefined
  private stopPromise: Promise<string> | undefined

  constructor(
    private readonly locale: string,
    private readonly onDevice: boolean,
  ) {}

  /** Whether the native helper is usable on this host. */
  private helperAvailable(): boolean {
    if (process.platform !== 'darwin') return false
    return existsSync(this.helperBinary())
  }

  private helperBinary(): string {
    const override = process.env.DSH_AUDIO_SPEECH_BIN
    return override !== undefined && override !== ''
      ? override
      : fileURLToPath(new URL(HELPER_RELATIVE, import.meta.url))
  }

  /** The full pollable snapshot. */
  status(): DictationStatus {
    const available = this.helperAvailable()
    return {
      phase: this.phase,
      available,
      unavailableReason: available
        ? null
        : process.platform === 'darwin'
          ? 'native speech helper binary not found (run pnpm build:native)'
          : 'native speech input requires macOS (Apple Speech framework)',
      locale: this.locale,
      partial: this.partial,
      lastFinal: this.lastFinal,
      lastFinalSeq: this.lastFinalSeq,
      seq: this.seq,
      error: this.error,
    }
  }

  /** Begin dictation: spawn the native helper. */
  async start(localeOverride?: string): Promise<{ ok: true } | { ok: false; error: DictationError }> {
    if (!this.helperAvailable()) {
      const unavailable = this.status().unavailableReason
      return { ok: false, error: { code: 'unavailable', message: unavailable ?? 'audio input unavailable' } }
    }
    if (this.phase !== 'idle') {
      return { ok: false, error: { code: 'busy', message: `dictation already in phase ${this.phase}` } }
    }
    const locale = localeOverride ?? this.locale
    this.phase = 'starting'
    this.error = null
    this.partial = ''
    this.lastFinal = ''
    this.lastFinalSeq = 0
    try {
      await this.spawnHelper(locale)
      this.phase = 'recording'
      return { ok: true }
    } catch (cause) {
      this.phase = 'idle'
      this.error = { code: 'spawn-failed', message: cause instanceof Error ? cause.message : String(cause) }
      return { ok: false, error: this.error }
    }
  }

  /** End dictation: flush the final transcript, then tear the helper down. */
  async stop(): Promise<{ ok: true; transcript: string } | { ok: false; error: DictationError }> {
    if (this.phase !== 'recording' && this.phase !== 'starting') {
      return { ok: false, error: { code: 'not-recording', message: 'no active dictation' } }
    }
    this.phase = 'stopping'
    try {
      const transcript = await this.finishHelper()
      this.phase = 'idle'
      return { ok: true, transcript }
    } catch (cause) {
      this.phase = 'idle'
      this.error = { code: 'stop-failed', message: cause instanceof Error ? cause.message : String(cause) }
      return { ok: false, error: this.error }
    }
  }

  /** Terminate any live helper (service disposal / plugin unload). */
  dispose(): void {
    void this.terminateHelper()
  }

  private async spawnHelper(locale: string): Promise<void> {
    const argv = [this.helperBinary(), '--locale', locale]
    if (this.onDevice) argv.push('--on-device')
    const child = spawn(argv[0] as string, argv.slice(1), {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    this.buffer = ''
    this.stderrTail = ''
    child.stdout.on('data', (chunk: Buffer) => this.consumeStdout(chunk.toString('utf8')))
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL)
    })
    child.on('exit', (code, signal) => this.onHelperExit(code, signal))
    child.on('error', (cause) => this.onHelperError(cause))
    // The helper may still be resolving permissions; give spawn errors a
    // beat to surface before the start() resolves as recording.
    await new Promise<void>(resolve => setTimeout(resolve, 50))
  }

  private consumeStdout(chunk: string): void {
    this.buffer += chunk
    let nl: number
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (line === '') continue
      try {
        this.applyEvent(JSON.parse(line) as HelperEvent)
      } catch {
        // Non-JSON noise from the helper is ignored.
      }
    }
  }

  private applyEvent(event: HelperEvent): void {
    this.seq = Math.max(this.seq, event.seq ?? 0)
    switch (event.type) {
      case 'partial':
        if (event.text !== undefined) this.partial = event.text
        break
      case 'final':
        if (event.text !== undefined) {
          this.partial = ''
          this.lastFinal = event.text
          this.lastFinalSeq = event.seq ?? this.lastFinalSeq + 1
        }
        break
      case 'error':
        this.error = {
          code: event.code ?? 'helper-error',
          message: event.message ?? 'native helper reported an error',
        }
        break
      default:
        break
    }
  }

  private onHelperError(cause: Error): void {
    this.error = { code: 'helper-spawn-error', message: cause.message }
    if (this.phase === 'starting') this.phase = 'idle'
    this.child = undefined
  }

  private onHelperExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (code !== 0 && this.phase !== 'idle' && this.error === null) {
      const stderr = this.stderrTail.trim()
      this.error = {
        code: 'helper-exited',
        message: `native helper exited with code ${code ?? signal ?? 'unknown'}${stderr === '' ? '' : `: ${stderr}`}`,
      }
    }
    this.child = undefined
    if (this.phase === 'recording' || this.phase === 'starting') {
      this.phase = 'idle'
    }
    this.settleStop()
  }

  private settleStop(): void {
    const resolve = this.stopResolve
    if (resolve === undefined) return
    this.stopResolve = undefined
    this.stopPromise = undefined
    resolve(this.lastFinal)
  }

  /** Flush the final transcript by sending the stop command, bounded. */
  private async finishHelper(): Promise<string> {
    const child = this.child
    if (child === undefined) return this.lastFinal
    if (this.stopPromise === undefined) {
      this.stopPromise = new Promise<string>(resolve => {
        this.stopResolve = resolve
      })
    }
    child.stdin.write('{"command":"stop"}\n')
    const transcript = await Promise.race([
      this.stopPromise,
      new Promise<string>(resolve => setTimeout(() => resolve(this.lastFinal), STOP_TIMEOUT_MS)),
    ])
    await this.terminateHelper()
    return transcript
  }

  /** Terminate the helper process tree and wait for quiescence, bounded. */
  private async terminateHelper(): Promise<void> {
    const child = this.child
    this.child = undefined
    if (child === undefined) return
    child.kill('SIGTERM')
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 3000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}

/** Mount the three /audio-input routes on the web server. */
function registerRoutes(ctx: Context, controller: DictationController): void {
  ctx.inject(['webServer'], (httpCtx) => {
    httpCtx.effect(() => {
      const disposers: Array<() => void> = []

      disposers.push(httpCtx.webServer.register({
        kind: 'exact',
        path: '/audio-input/status',
        handler: (_req, res) => {
          writeJson(res, 200, { ok: true, status: controller.status() })
        },
      }))

      disposers.push(httpCtx.webServer.register({
        kind: 'exact',
        path: '/audio-input/start',
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
            return
          }
          const body = await readJsonBody(req)
          if (body === null) {
            writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'expected a JSON object body' } })
            return
          }
          const locale = typeof body.locale === 'string' && body.locale.trim() !== ''
            ? body.locale
            : undefined
          const result = await controller.start(locale)
          writeJson(res, 200, result)
        },
      }))

      disposers.push(httpCtx.webServer.register({
        kind: 'exact',
        path: '/audio-input/stop',
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
            return
          }
          const result = await controller.stop()
          writeJson(res, 200, result)
        },
      }))

      return () => {
        for (const dispose of disposers) dispose()
      }
    }, 'dsh-audio-input: routes')
  })
}

/**
 * Host plugin body: mount the dictation controller and its routes.
 * @param ctx - host cordis root.
 * @param config - plugin row config.
 */
export function apply(ctx: Context, config: AudioInputConfig): void {
  const controller = new DictationController(config.locale, config.onDevice)
  ctx.effect(() => () => {
    controller.dispose()
  }, 'dsh-audio-input: helper lifecycle')
  registerRoutes(ctx, controller)
}
