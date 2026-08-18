// Standalone smoke test for the host half: mounts the plugin on a minimal
// fake cordis context and exercises every route:
//
//   1. LOCAL flow — status → start (spawns the real helper) → recording →
//      stop (flushes the transcript) → idle.
//   2. REMOTE flow — a simulated remote helper driven through the token-
//      gated /audio-input/remote/* endpoints: start queues a command, the
//      helper acks with ready/partial events, stop queues a command and the
//      helper's final resolves the transcript.
//   3. REAL HELPER — the compiled binary in --remote mode against a stub
//      HTTP server (command poll + event POST, permission watchdog
//      shortened via DSH_AUDIO_PERMISSION_WATCHDOG_MS).
//
// Run: node scripts/smoke-host.mjs
import { spawn } from 'node:child_process'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { apply } from '../lib/index.js'

const HELP = fileURLToPath(new URL('../native/bin/dsh-audio-speech', import.meta.url))

/** Minimal fake req with a JSON body (or none). */
function fakeReq(method, body) {
  const req = { method, headers: {} }
  if (body !== undefined) {
    const chunks = [Buffer.from(JSON.stringify(body))]
    req.on = (event, fn) => {
      if (event === 'data') for (const c of chunks) fn(c)
      if (event === 'end') setTimeout(fn, 0)
    }
  } else {
    req.on = () => {}
  }
  return req
}

/** Minimal fake res capturing the JSON payload. */
function fakeRes() {
  let raw = null
  let status = 0
  return {
    res: {
      writeHead(code) { status = code },
      end(text) { raw = text },
    },
    get payload() { try { return JSON.parse(raw) } catch { return null } },
    get raw() { return raw },
    get status() { return status },
  }
}

function routeHarness() {
  const routes = new Map()
  const disposers = []
  const httpCtx = {
    webServer: {
      register({ path, handler }) {
        routes.set(path, handler)
        const dispose = () => routes.delete(path)
        disposers.push(dispose)
        return dispose
      },
    },
    effect(fn, label) {
      const disposer = fn()
      disposers.push(disposer)
      return disposer
    },
  }
  const ctx = {
    inject(services, cb) { cb(httpCtx) },
    effect(fn, label) { return fn() },
  }
  const call = async (path, body, headers = {}) => {
    const r = fakeRes()
    const req = fakeReq(body === undefined ? 'GET' : 'POST', body)
    req.headers = headers
    await routes.get(path)(req, r.res)
    return { payload: r.payload, status: r.status, raw: r.raw }
  }
  return { call, routes, disposers, applyPlugin: (config) => apply(ctx, config) }
}

async function localFlow() {
  console.log('── local flow ──')
  const h = routeHarness()
  h.applyPlugin({ locale: 'en-US', onDevice: false, remoteToken: '' })

  const status1 = await h.call('/audio-input/status')
  if (!status1.payload.ok || status1.payload.status.phase !== 'idle') throw new Error('status#1')
  if (status1.payload.status.available !== true) throw new Error('expected available on macOS with built binary')
  if (status1.payload.status.source !== null) throw new Error('expected null source while idle')

  const helper = await h.call('/audio-input/helper')
  const magic = Buffer.from(helper.raw ?? '')
  if (magic.length < 4 || magic[0] !== 0xCF || magic[1] !== 0xFA || magic[2] !== 0xED || magic[3] !== 0xFE) {
    throw new Error('helper route did not serve the Mach-O binary (got ' + magic.length + ' bytes)')
  }

  const start = await h.call('/audio-input/start', {})
  if (start.payload.ok !== true) throw new Error('start failed')
  const status2 = await h.call('/audio-input/status')
  if (status2.payload.status.phase !== 'recording') throw new Error('expected recording')
  if (status2.payload.status.source !== 'local') throw new Error('expected local source')

  console.log('stopping (no mic permission in this sandbox; stop flushes empty transcript)...')
  const stop = await h.call('/audio-input/stop', {})
  if (stop.payload.ok !== true) throw new Error('stop failed')
  const status3 = await h.call('/audio-input/status')
  if (status3.payload.status.phase !== 'idle') throw new Error('expected idle after stop')
  console.log('local flow OK')
}

async function remoteFlow() {
  console.log('── remote flow (simulated helper) ──')
  const h = routeHarness()
  h.applyPlugin({ locale: 'en-US', onDevice: false, remoteToken: 'test-secret' })
  const auth = { authorization: 'Bearer test-secret' }

  // Offline refusal before any helper registers.
  const offline = await h.call('/audio-input/start', {})
  if (offline.payload.ok !== false || offline.payload.error.code !== 'remote-offline') {
    throw new Error('expected remote-offline: ' + JSON.stringify(offline.payload))
  }

  // Helper heartbeats by polling commands.
  const poll1 = await h.call('/audio-input/remote/commands', undefined, auth)
  if (!poll1.payload.ok || poll1.payload.command !== null) throw new Error('empty poll expected')

  // Start: server queues the start command for the helper.
  const start = await h.call('/audio-input/start', {})
  if (start.payload.ok !== true) throw new Error('remote start failed')
  let st = await h.call('/audio-input/status')
  if (st.payload.status.phase !== 'starting' || st.payload.status.source !== 'remote') {
    throw new Error('expected starting/remote: ' + JSON.stringify(st.payload.status))
  }
  if (st.payload.status.remoteConnected !== true) throw new Error('expected remoteConnected')

  const cmdStart = await h.call('/audio-input/remote/commands', undefined, auth)
  if (cmdStart.payload.command?.command !== 'start' || cmdStart.payload.command.locale !== 'en-US') {
    throw new Error('expected start command: ' + JSON.stringify(cmdStart.payload))
  }

  // Helper acks and streams.
  const ack = await h.call('/audio-input/remote/events', { type: 'ready', seq: 1 }, auth)
  if (ack.payload.ok !== true) throw new Error('ready ack failed')
  await h.call('/audio-input/remote/events', { type: 'partial', seq: 2, text: 'hello world' }, auth)
  st = await h.call('/audio-input/status')
  if (st.payload.status.phase !== 'recording') throw new Error('expected recording after ready')
  if (st.payload.status.partial !== 'hello world') throw new Error('expected partial text')

  // Stop: server queues stop; helper's final resolves the transcript.
  const stopPromise = h.call('/audio-input/stop', {})
  const cmdStop = await h.call('/audio-input/remote/commands', undefined, auth)
  if (cmdStop.payload.command?.command !== 'stop') throw new Error('expected stop command')
  await h.call('/audio-input/remote/events', { type: 'final', seq: 3, text: 'hello world' }, auth)
  await h.call('/audio-input/remote/events', { type: 'stopped', seq: 4 }, auth)
  const stop = await stopPromise
  if (stop.payload.ok !== true || stop.payload.transcript !== 'hello world') {
    throw new Error('remote stop failed: ' + JSON.stringify(stop.payload))
  }
  st = await h.call('/audio-input/status')
  if (st.payload.status.phase !== 'idle' || st.payload.status.source !== null) {
    throw new Error('expected idle after remote stop')
  }

  // Token gate: unauthorized requests are rejected.
  const bad1 = await h.call('/audio-input/remote/commands', undefined, {})
  if (bad1.status !== 401) throw new Error('expected 401 without token')
  const bad2 = await h.call('/audio-input/remote/events', { type: 'partial' }, { authorization: 'Bearer wrong' })
  if (bad2.status !== 401) throw new Error('expected 401 with wrong token')

  // Stale events from a helper are ignored once the session is local/idle.
  await h.call('/audio-input/remote/events', { type: 'partial', seq: 9, text: 'stale' }, auth)
  st = await h.call('/audio-input/status')
  if (st.payload.status.partial !== '') throw new Error('stale partial must be ignored')
  console.log('remote flow OK')
}

async function realHelperRemote() {
  console.log('── real helper --remote mode against stub server ──')
  const events = []
  let commands = [
    { ok: true, command: { command: 'start', locale: 'en-US' } },
  ]
  const server = http.createServer((req, res) => {
    const respond = (payload) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    }
    if (req.url === '/audio-input/remote/commands') {
      if (req.headers.authorization !== 'Bearer stub-token') {
        res.writeHead(401)
        res.end()
        return
      }
      const next = commands.shift() ?? { ok: true, command: null }
      // After the helper has reported its (sandbox) permission error, tell it to stop.
      if (events.some(e => e.type === 'error') && !commands.some(c => c.command?.command === 'stop')) {
        commands = [...commands, { ok: true, command: { command: 'stop' } }]
      }
      respond(next)
      return
    }
    if (req.url === '/audio-input/remote/events' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer stub-token') {
        res.writeHead(401)
        res.end()
        return
      }
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        try { events.push(JSON.parse(body)) } catch { /* ignore */ }
        respond({ ok: true })
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const child = spawn(HELP, ['--remote', `http://127.0.0.1:${port}`, '--token', 'stub-token'], {
    // Skip TCC permission requests: the sandbox cannot reach the permission
    // prompt (the TCC XPC raises an NSException there). The engine start
    // itself then reports any real mic failure via the normal error event.
    env: { ...process.env, DSH_AUDIO_PERMISSION_WATCHDOG_MS: '2000', DSH_AUDIO_SKIP_PERMISSIONS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  child.stdout.on('data', (c) => { stdout += c })
  child.stderr.on('data', (c) => { process.stderr.write(c) })

  // The helper must answer the start command with SOME event (ready when the
  // engine starts even without mic input, or a recognition/engine error) and
  // then keep polling — the remote loop mechanics are what this asserts.
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (events.length > 0) break
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  if (events.length === 0) {
    throw new Error('helper posted no events; stdout: ' + stdout)
  }
  if (events[0].type !== 'ready' && events[0].type !== 'error') {
    throw new Error('unexpected first event: ' + JSON.stringify(events[0]))
  }
  // The helper must stay alive after the event and keep polling (remote mode).
  await new Promise((resolve) => setTimeout(resolve, 1500))
  if (child.exitCode !== null) throw new Error('helper exited in remote mode: ' + child.exitCode)

  child.kill('SIGTERM')
  await new Promise((resolve) => child.once('exit', resolve))
  server.close()
  console.log('real helper remote mode OK (events:', events.map(e => e.type).join(','), ')')
}

await localFlow()
await remoteFlow()
await realHelperRemote()
console.log('SMOKE OK')