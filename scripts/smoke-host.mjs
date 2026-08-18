// Standalone smoke test for the host half: mounts the plugin on a minimal
// fake cordis context, exercises the three /audio-input routes end to end
// (status → start → recording → stop), and verifies the helper subprocess
// lifecycle. Run: node scripts/smoke-host.mjs
import { apply } from '../lib/index.js'

/** Minimal fake req with a JSON body. */
function fakeReq(method, body) {
  const req = { method }
  const chunks = [Buffer.from(JSON.stringify(body ?? {}))]
  req.on = (event, fn) => {
    if (event === 'data') for (const c of chunks) fn(c)
    if (event === 'end') setTimeout(fn, 0)
  }
  return req
}

/** Minimal fake res capturing the JSON payload. */
function fakeRes() {
  let payload = null
  let status = 0
  return {
    res: {
      writeHead(code) { status = code },
      end(text) { payload = JSON.parse(text) },
    },
    get payload() { return payload },
    get status() { return status },
  }
}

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

apply(ctx, { locale: 'en-US', onDevice: false })
console.log('routes registered:', [...routes.keys()].join(', '))

const call = async (path, body) => {
  const { res, payload, status } = (() => {
    const r = fakeRes()
    return { res: r.res, payload: () => r.payload, status: () => r.status }
  })()
  await routes.get(path)(fakeReq('POST', body), res)
  return { payload: payload(), status: status() }
}

const status1 = await call('/audio-input/status')
console.log('status#1:', JSON.stringify(status1.payload))
if (status1.payload.ok !== true) throw new Error('status#1 not ok')
if (status1.payload.status.phase !== 'idle') throw new Error('expected idle')
if (status1.payload.status.available !== true) throw new Error('expected available on macOS with built binary')

const start = await call('/audio-input/start', {})
console.log('start:', JSON.stringify(start.payload))
if (start.payload.ok !== true) throw new Error('start failed')

const status2 = await call('/audio-input/status')
console.log('status#2:', JSON.stringify(status2.payload))
if (status2.payload.status.phase !== 'recording') throw new Error('expected recording after start')

console.log('stopping (helper has no permission in this sandbox; stop flushes empty transcript)...')
const stop = await call('/audio-input/stop', {})
console.log('stop:', JSON.stringify(stop.payload))
if (stop.payload.ok !== true) throw new Error('stop failed')

const status3 = await call('/audio-input/status')
console.log('status#3:', JSON.stringify(status3.payload))
if (status3.payload.status.phase !== 'idle') throw new Error('expected idle after stop')

for (const dispose of disposers.reverse()) dispose()
console.log('SMOKE OK')
