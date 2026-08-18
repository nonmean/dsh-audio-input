# dsh-audio-input

**Speak into the DeepSeek Harness Web GUI composer.** A DSH web plugin that
adds a microphone button to the message input; dictation is transcribed
**on your Mac** with the native Apple Speech framework
(`SFSpeechRecognizer` + `AVAudioEngine`) — no cloud API key, no audio
leaves the machine (unless you choose server-based recognition).

## What you get

- A **mic button** at the right end of the composer tool row
  (`conversation.input.right`). Click to start dictation, click again to
  stop and insert the final transcript into the draft.
- A **live-transcript strip** above the composer card
  (`conversation.input.dock`) showing the partials as you speak and any
  surfaced errors.
- One dictation session at a time; if you start dictation and switch
  sessions, the button in other sessions stays disabled until it finishes.

## Requirements

- macOS (14+ recommended; the Apple Speech framework is macOS-only)
- The DeepSeek Harness Web profile (`dsh web`)
- Xcode Command Line Tools are needed only to rebuild the native helper from
  source — the shipped binary is already compiled.

## Install

The plugin ships a compiled native helper, so installation needs no build
step. From anywhere:

```bash
dsh plugin --profile web add link:/path/to/dsh-audio-input
```

That installs the package into `~/.dsh/profiles/web`, appends
`dsh-audio-input` to the profile's bundle layers (its `cordis.patch.yml`
inserts the `audio-input` host row), and the browser half is picked up
through the package's `dsh.client` declaration. **Restart `dsh web`**
after installing.

### First use: permissions

macOS asks once for **Speech Recognition** and **Microphone** access. The
prompt is attributed to the app that launched the harness (Terminal, iTerm,
the IDE, …) — approve both. If you missed the prompt or denied it:

- System Settings → Privacy & Security → **Speech Recognition** → allow
- System Settings → Privacy & Security → **Microphone** → allow

If the helper reports `speech-permission-pending` (non-interactive launch
contexts), grant the permissions and click the mic again.

### Configuration

Optional row config in your profile's `cordis.patch.yml`:

```yaml
- id: audio-input
  config:
    locale: 'en-US'    # BCP 47 recognizer locale (default en-US)
    onDevice: false    # true = force on-device recognition (offline)
    remoteToken: ''    # shared secret enabling remote dictation (see below)
```

## Remote dictation (another Mac)

When you open the GUI from another Mac on the same network, the mic button
listens to **that Mac's** microphone and recognizes speech **on that Mac** —
no audio travels the intranet, only text. The recognition still uses the
Apple Speech framework, running locally on the remote Mac via the same helper
binary.

1. **On the server Mac**, set a shared secret in the profile's
   `cordis.patch.yml` (any value, treat it like a password):

   ```yaml
   - id: audio-input
     config:
       remoteToken: 'your-shared-secret'
   ```

   and restart `dsh web`.

2. **On the remote Mac**, copy the helper binary (it's in the plugin repo at
   `native/bin/dsh-audio-speech`, or build it with `pnpm build:native`)
   and run it once — it stays alive and answers the mic button:

   ```bash
   ./dsh-audio-speech --remote http://<dsh-server-ip>:3080 --token 'your-shared-secret'
   # or from another Mac over ssh: ssh user@mac './dsh-audio-speech --remote ... &'
   ```

3. Use the mic button as usual — the chip shows “Listening on the remote
   Mac…”. macOS asks for **Speech Recognition** and **Microphone** permission
   on the remote Mac the first time (attributed to whatever launched the
   helper there).

How it works: the helper polls `/audio-input/remote/commands` on the server
every 0.5 s for start/stop (bearer-token authenticated) and POSTs
partial/final/error events back; the server merges them into the same status
snapshot the browser polls. If no helper is registered, `start` reports a
clear `remote-offline` error instead of silently using the server Mac's mic.
The helper survives individual dictation sessions and recovers from
recognition errors without exiting; kill it with Ctrl-C when done.

The remote endpoints are enabled only when `remoteToken` is set — with the
default empty value every request is rejected. The local (server-Mac mic)
mode is unaffected: it is used whenever no remote helper is connected.

## How it works

```
┌──────────────────────────┐      POST /audio-input/status|start|stop
│  dsh web (host half)     │ ◄────────────────────────────────┐
│  lib/index.js            │                                  │
│  └─ DictationController  │                                  │
│     spawns + parses NDJSON stdout                           │
└────────────┬─────────────┘                                  │
             │ stdin {"command":"stop"} / EOF / SIGTERM       │
┌────────────▼─────────────┐      JSON lines on stdout       │
│ native/bin/dsh-audio-    │ ────────────────────────────────┘
│ speech (Swift helper)    │
│  SFSpeechRecognizer      │
│  + AVAudioEngine tap     │
└──────────────────────────┘
```

- **Host half** (`src/index.ts`): a cordis plugin that registers three
  same-origin JSON routes on the web server and owns one helper subprocess
  per dictation session. The browser polls `/audio-input/status` while
  dictation is active, so partials stream and helper-side errors surface
  without any event channel.
- **Native helper** (`native/SpeechCapture.swift`): captures the
  microphone with `AVAudioEngine`, streams buffers into
  `SFSpeechAudioBufferRecognitionRequest`, and speaks a line-delimited
  JSON protocol (partial/final/stopped/error events; `stop` command on
  stdin). Graceful shutdown on stdin EOF, the stop command, or SIGTERM
  (async-signal-safe self-pipe).
- **Browser half** (`src/client/`): two composer-slot entries over one
  module store — the mic button owns the lifecycle RPCs and the commit-into-
  draft action; the dock chip renders live partials and errors. Like the
  shipped `dsh-lan-access` plugin it is dependency-light: only the frozen
  platform module table (`react`, cordis, ui-slots) is external in the
  client bundle.

### Why webserver routes and not the Typert gateway?

The plugin targets the Web profile only and needs no shared assembly: plain
routes are version-proof (they work on any harness that mounts the
webserver) and trivially debuggable with `curl`.

## Build from source

```bash
pnpm build          # tsdown: lib/index.js (host) + lib/client.js (browser)
pnpm build:native   # swiftc: native/bin/dsh-audio-speech (needs Xcode CLT)
pnpm typecheck      # tsc --noEmit
```

`lib/` and `native/bin/` are committed so GitHub installs work without a
build step; rebuild after source changes.

## Debugging

```bash
# The routes answer immediately — no browser needed:
curl -s -X POST http://127.0.0.1:3080/audio-input/status
curl -s -X POST http://127.0.0.1:3080/audio-input/start -H 'content-type: application/json' -d '{}'
curl -s -X POST http://127.0.0.1:3080/audio-input/stop
```

Override the helper binary with `DSH_AUDIO_SPEECH_BIN=/path/to/binary` on
the `dsh web` process.

## License

MIT