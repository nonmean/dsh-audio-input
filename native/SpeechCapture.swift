// dsh-audio-speech — macOS native speech capture for the dsh-audio-input
// plugin.
//
// Uses the Apple Speech framework (SFSpeechRecognizer) with an AVAudioEngine
// microphone tap. Two modes:
//
// LOCAL (default): spawned by the harness host half on the server Mac. Speaks
// a line-delimited JSON protocol on stdout and accepts line-delimited JSON
// commands on stdin. The harness drives one dictation session per process.
//
// REMOTE (--remote <base-url> --token <secret>): runs on a different Mac on
// the network (same binary, launched there). Captures THAT Mac's microphone
// and recognizes locally; the harness server drives it over HTTP — the
// helper polls {base}/audio-input/remote/commands for start/stop and posts
// events to {base}/audio-input/remote/events with a Bearer token. Only text
// travels the wire; the helper stays alive across dictation sessions.
//
// Output events (one JSON object per line, stdout — and POSTed in remote
// mode):
//   {"type":"ready","locale":"en-US"}
//   {"type":"partial","seq":1,"text":"..."}
//   {"type":"final","seq":2,"text":"..."}
//   {"type":"stopped","seq":3,"text":"..."}
//   {"type":"error","code":"...","message":"..."}
// Input commands (one JSON object per line, stdin, local mode only):
//   {"command":"stop"}   — end the audio request, flush the final, exit 0
//
// Exit codes: 0 clean stop, 1 runtime error, 2 speech permission denied,
// 3 microphone permission denied, 4 recognizer unavailable, 5 permission
// pending (non-interactive context — approve in System Settings and retry).
//
// The harness process and this helper share the launching app's TCC identity
// (in remote mode: whatever app launched the helper on the remote Mac), so
// the macOS permission prompts appear once, attributed to that app.
//
// NOTE: signal handlers MUST be registered from top-level code (direct
// signal() calls at file scope). On this toolchain, installing them from
// inside a function compiles and reports success but the handler never
// receives the signal (observed with Swift 6.0.3 / macOS 26).

import AVFoundation
import Foundation
import Speech

// MARK: - Protocol types

struct OutEvent: Encodable {
  let type: String
  var seq: Int?
  var text: String?
  var code: String?
  var message: String?
  var locale: String?
}

struct InCommand: Decodable {
  let command: String?
}

struct RemoteCommand: Decodable {
  let command: String?
  let locale: String?
}

struct RemoteResponse: Decodable {
  let ok: Bool?
  let command: RemoteCommand?
}

// MARK: - Arguments

final class Options {
  var locale = "en-US"
  var onDevice = false
  var showIntermediate = true
  var remoteBase: URL?
  var remoteToken: String?
  var stream = false

  static func parse(_ args: [String]) -> Options {
    let options = Options()
    var index = 1
    while index < args.count {
      switch args[index] {
      case "--locale":
        index += 1
        if index < args.count { options.locale = args[index] }
      case "--on-device":
        options.onDevice = true
      case "--no-intermediate":
        options.showIntermediate = false
      case "--remote":
        index += 1
        if index < args.count, let url = URL(string: args[index]) {
          options.remoteBase = url
        }
      case "--token":
        index += 1
        if index < args.count { options.remoteToken = args[index] }
      case "--stream":
        options.stream = true
      case "--help", "-h":
        printHelp()
        exit(0)
      default:
        break
      }
      index += 1
    }
    return options
  }

  private static func printHelp() {
    print("dsh-audio-speech [--locale <id>] [--on-device] [--no-intermediate]")
    print("                 [--remote <server-base-url> --token <secret>]")
    print("                 [--stream]  (read raw Int16 PCM from stdin)")
  }
}

// MARK: - Emitter

final class Emitter {
  private let lock = NSLock()
  private var counter = 0

  func emit(_ event: OutEvent) {
    lock.lock()
    defer { lock.unlock() }
    let data: Data
    do {
      data = try JSONEncoder().encode(event)
    } catch {
      return
    }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
    fflush(stdout)
  }

  func nextEvent(type: String, text: String? = nil, code: String? = nil, message: String? = nil, locale: String? = nil) -> OutEvent {
    lock.lock()
    counter += 1
    let seq = counter
    lock.unlock()
    return OutEvent(type: type, seq: seq, text: text, code: code, message: message, locale: locale)
  }
}

// MARK: - Speech capture

final class SpeechCapture: NSObject {
  private let options: Options
  private let emitter = Emitter()
  private let engine = AVAudioEngine()
  private var recognizer: SFSpeechRecognizer?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var started = false
  private var stopping = false
  private var stopped = false
  private var stopRequested = false
  private var lastPartial = ""
  private var signalSource: DispatchSourceRead?
  /// The command-poll loop occupies its queue forever (blocking while loop),
  /// so event POSTs need their OWN queue — a shared serial queue would starve.
  private let remoteCommandQueue = DispatchQueue(label: "dsh-audio-input.remote-commands")
  private let remoteEventQueue = DispatchQueue(label: "dsh-audio-input.remote-events")
  private var remoteLoopRunning = false
  /// Ephemeral session: a CLI helper must not write a disk cache (sandboxed
  /// contexts cannot open ~/Library/Caches/<name>/Cache.db and would abort).
  private static let session: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 3
    return URLSession(configuration: config)
  }()

  init(options: Options) {
    self.options = options
    super.init()
  }

  /// Whether the engine is live (used by the signal handler).
  var isStarted: Bool { started }

  /// Entry point: install the signal self-pipe, then run the selected mode.
  func run() -> Never {
    // Self-pipe: the signal handler (async-signal-safe) writes one byte; the
    // read source below converts it into a graceful stop on the main queue.
    // DispatchQueue must NOT be touched inside the handler itself — on this
    // toolchain a handler that references it never receives the signal.
    var fds: [Int32] = [0, 0]
    guard pipe(&fds) == 0 else {
      fail(code: "pipe-failed", message: "failed to create the signal pipe")
      exit(1)
    }
    signalReadFd = fds[0]
    signalWriteFd = fds[1]
    let source = DispatchSource.makeReadSource(fileDescriptor: signalReadFd, queue: .main)
    source.setEventHandler { [self] in
      var byte: UInt8 = 0
      _ = read(signalReadFd, &byte, 1)
      if self.isStarted {
        self.stop()
      } else {
        exit(0)
      }
    }
    source.resume()
    signalSource = source

    if options.remoteBase != nil {
      startRemoteLoop()
    } else if options.stream {
      beginPermissionFlow()
    } else {
      beginPermissionFlow()
      watchStdin()
    }

    RunLoop.main.run()
    fatalError("unreachable")
  }

  // MARK: - Permission flow

  /// Resolve speech + microphone permissions, then start recognition.
  /// TEST HOOK: DSH_AUDIO_SKIP_PERMISSIONS=1 skips both permission requests
  /// (sandboxed CI cannot reach the TCC prompt; the engine start itself then
  /// reports any real mic failure through the normal error event).
  private func beginPermissionFlow() {
    guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: options.locale)) else {
      fail(code: "recognizer-unavailable",
           message: "SFSpeechRecognizer unavailable for locale \(options.locale)")
      exit(4)
    }
    self.recognizer = recognizer
    if ProcessInfo.processInfo.environment["DSH_AUDIO_SKIP_PERMISSIONS"] == "1" {
      if options.stream {
        startStreamRecognition()
      } else {
        startRecognition()
      }
      return
    }

    let watchdogMs = Int(ProcessInfo.processInfo.environment["DSH_AUDIO_PERMISSION_WATCHDOG_MS"] ?? "") ?? 20_000
    // Watchdog: in non-interactive contexts (launchd agents, SSH sessions,
    // sandboxed CI) the TCC prompt never appears and requestAuthorization
    // never settles; report the pending state instead of hanging forever.
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(watchdogMs)) { [self] in
      if !started && !stopped && !stopRequested {
        fail(code: "speech-permission-pending",
             message: "Speech recognition permission is still pending — approve it in "
               + "System Settings > Privacy & Security > Speech Recognition (and Microphone), then retry")
        if options.remoteBase != nil {
          resetForNextSession()
        } else {
          exit(5)
        }
      }
    }

    SFSpeechRecognizer.requestAuthorization { [self] status in
      guard !stopRequested else {
        stopRequested = false
        return
      }
      switch status {
      case .authorized:
        requestMicrophonePermission()
      case .denied, .restricted, .notDetermined:
        fail(code: "speech-permission-denied",
             message: "Speech recognition permission denied (status \(status.rawValue)); "
               + "grant it in System Settings > Privacy & Security > Speech Recognition")
        if options.remoteBase != nil {
          resetForNextSession()
        } else {
          exit(2)
        }
      @unknown default:
        fail(code: "speech-permission-denied", message: "Unknown speech recognition authorization status")
        if options.remoteBase != nil {
          resetForNextSession()
        } else {
          exit(2)
        }
      }
    }
  }

  private func requestMicrophonePermission() {
    guard !stopRequested else {
      stopRequested = false
      return
    }
    if options.stream {
      // No microphone needed: audio arrives as PCM on stdin.
      startStreamRecognition()
      return
    }
    if #available(macOS 14.0, *) {
      AVAudioApplication.requestRecordPermission { [self] granted in
        guard !stopRequested else {
          stopRequested = false
          return
        }
        if granted {
          startRecognition()
        } else {
          fail(code: "mic-permission-denied",
               message: "Microphone permission denied; grant it in System Settings > Privacy & Security > Microphone")
          if options.remoteBase != nil {
            resetForNextSession()
          } else {
            exit(3)
          }
        }
      }
    } else {
      startRecognition()
    }
  }

  // MARK: - Recognition

  private func startRecognition() {
    guard let recognizer else { return }
    if !recognizer.isAvailable {
      fail(code: "recognizer-unavailable", message: "Speech recognizer is not available")
      if options.remoteBase != nil {
        resetForNextSession()
      } else {
        exit(4)
      }
      return
    }
    recognizer.supportsOnDeviceRecognition
      = options.onDevice && recognizer.supportsOnDeviceRecognition

    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = options.showIntermediate
    if options.onDevice { request.requiresOnDeviceRecognition = true }
    self.request = request

    let inputNode = engine.inputNode
    let format = inputNode.outputFormat(forBus: 0)
    // installTap raises an NSException (not a Swift error) on audio-device
    // edge cases; the ObjC trampoline converts it into a graceful failure.
    var tapFailure: String?
    DSHRunCatching({
      inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
        request.append(buffer)
      }
    }, { exception in
      tapFailure = exception.reason ?? exception.name.rawValue
    })
    if let tapFailure {
      fail(code: "engine-start-failed", message: "Failed to install the microphone tap: \(tapFailure)")
      if options.remoteBase != nil {
        resetForNextSession()
      } else {
        exit(1)
      }
      return
    }
    var startFailure: String?
    DSHRunCatching({ [self] in
      engine.prepare()
      do {
        try engine.start()
      } catch {
        startFailure = error.localizedDescription
      }
    }, { exception in
      startFailure = exception.reason ?? exception.name.rawValue
    })
    if let startFailure {
      fail(code: "engine-start-failed", message: "Failed to start audio engine: \(startFailure)")
      if options.remoteBase != nil {
        resetForNextSession()
      } else {
        exit(1)
      }
      return
    }

    task = recognizer.recognitionTask(with: request) { [self] result, error in
      if let error {
        let nsError = error as NSError
        if nsError.code == 216 && nsError.domain == "kAFAssistantErrorDomain" {
          // endAudio() cancellation — the expected stop path.
          finishStopped()
        } else if nsError.code == 1110 && nsError.domain == "kAFAssistantErrorDomain" {
          // "No speech detected": an empty final, not a failure.
          emitEvent(type: "final", text: "")
          finishStopped()
        } else {
          fail(code: "recognition-failed", message: "Speech recognition failed: \(error.localizedDescription)")
          stopCleanup()
          if options.remoteBase != nil {
            resetForNextSession()
          } else {
            exit(1)
          }
        }
        return
      }
      guard let result else { return }
      let text = result.bestTranscription.formattedString
      if result.isFinal {
        emitEvent(type: "final", text: text)
        lastPartial = ""
        finishStopped()
      } else if options.showIntermediate && text != lastPartial {
        lastPartial = text
        emitEvent(type: "partial", text: text)
      }
    }

    started = true
    emitEvent(type: "ready", locale: options.locale)
  }

  // MARK: - Stream mode (PCM on stdin)

  private struct StreamHeader: Decodable {
    let mode: String?
    let sampleRate: Double?
    let channels: Int?
    let format: String?
  }

  private func startStreamRecognition() {
    guard let recognizer else { return }
    if !recognizer.isAvailable {
      fail(code: "recognizer-unavailable", message: "Speech recognizer is not available")
      exit(4)
    }

    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = options.showIntermediate
    if options.onDevice { request.requiresOnDeviceRecognition = true }
    self.request = request

    task = recognizer.recognitionTask(with: request) { [self] result, error in
      if let error {
        let nsError = error as NSError
        if nsError.code == 216 && nsError.domain == "kAFAssistantErrorDomain" {
          // endAudio() cancellation — the expected stop path.
          finishStopped()
        } else if nsError.code == 1110 && nsError.domain == "kAFAssistantErrorDomain" {
          // "No speech detected": a normal outcome when dictation stops
          // without speech — an empty final, not a failure.
          emitEvent(type: "final", text: "")
          finishStopped()
        } else {
          fail(code: "recognition-failed", message: "Speech recognition failed: \(error.localizedDescription)")
          stopCleanup()
          exit(1)
        }
        return
      }
      guard let result else { return }
      let text = result.bestTranscription.formattedString
      if result.isFinal {
        emitEvent(type: "final", text: text)
        lastPartial = ""
        finishStopped()
      } else if options.showIntermediate && text != lastPartial {
        lastPartial = text
        emitEvent(type: "partial", text: text)
      }
    }

    started = true
    emitEvent(type: "ready", locale: options.locale)
    readStreamPCM()
  }

  /// Read the stream header line, then raw Int16 PCM until EOF; EOF ends the
  /// audio request (the recognition task delivers the final and exits).
  private func readStreamPCM() {
    guard let request else { return }
    let format = AVAudioFormat(
      commonFormat: .pcmFormatInt16,
      sampleRate: 16000,
      channels: 1,
      interleaved: true)
    guard let format else {
      fail(code: "stream-format-error", message: "cannot create the PCM input format")
      exit(1)
    }

    DispatchQueue.global(qos: .userInitiated).async { [self] in
      // 1. Header line (the host writes it before any PCM bytes). readLine()
      //    cannot be mixed with FileHandle reads on the same stream, so the
      //    header is parsed from the raw byte stream here.
      var headerAccumulator = Data()
      var headerLine: String?
      while headerLine == nil {
        let data = FileHandle.standardInput.readData(ofLength: 4096)
        if data.isEmpty {
          // EOF before any header: nothing to recognize.
          DispatchQueue.main.async { self.finishStopped() }
          return
        }
        headerAccumulator.append(data)
        if let newline = headerAccumulator.firstIndex(of: 0x0A) {
          headerLine = String(data: headerAccumulator[..<newline], encoding: .utf8)
          headerAccumulator.removeSubrange(...newline)
        }
      }
      if let headerLine,
         let header = try? JSONDecoder().decode(StreamHeader.self, from: Data(headerLine.utf8)),
         header.mode == "stream", header.sampleRate == 16000, header.channels == 1, header.format == "int16" {
        // Header matches the negotiated format.
      } else {
        DispatchQueue.main.async {
          self.fail(code: "stream-header-error", message: "unexpected stream header")
          self.exitAfterFailure()
        }
        return
      }

      // 2. PCM frames.
      var accumulator = headerAccumulator
      while true {
        let data = FileHandle.standardInput.readData(ofLength: 8192)
        if data.isEmpty {
          break // EOF: the host ended the session.
        }
        accumulator.append(data)
        let frames = accumulator.count / 2
        if frames == 0 { continue }
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)) else { continue }
        buffer.frameLength = AVAudioFrameCount(frames)
        accumulator.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
          if let base = raw.bindMemory(to: Int16.self).baseAddress {
            buffer.int16ChannelData?[0].update(from: base, count: frames)
          }
        }
        request.append(buffer)
        accumulator.removeFirst(frames * 2)
      }
      DispatchQueue.main.async { self.stop() }
    }
  }

  /// After a stream-header failure: report and exit (local-mode lifecycle).
  private func exitAfterFailure() {
    stopCleanup()
    exit(1)
  }

  // MARK: - Control

  func stop() {
    guard started, !stopping else { return }
    stopping = true
    request?.endAudio()
    // The final result callback (or the stop timeout below) finishes the flow.
    DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [self] in
      if stopping && !stopped {
        finishStopped()
      }
    }
  }

  private func finishStopped() {
    guard !stopped else { return }
    stopped = true
    stopCleanup()
    emitEvent(type: "stopped", text: lastPartial)
    if options.remoteBase != nil {
      // Stay alive for the next dictation session.
      resetForNextSession()
    } else {
      exit(0)
    }
  }

  /// Return the helper to the idle state (remote mode only).
  private func resetForNextSession() {
    started = false
    stopping = false
    stopped = false
    stopRequested = false
    lastPartial = ""
    request = nil
    task = nil
  }

  private func stopCleanup() {
    task?.cancel()
    engine.inputNode.removeTap(onBus: 0)
    engine.stop()
    request = nil
    task = nil
  }

  private func fail(code: String, message: String) {
    emitEvent(type: "error", code: code, message: message)
  }

  // MARK: - Event emission (stdout + remote POST)

  private func emitEvent(type: String, text: String? = nil, code: String? = nil, message: String? = nil, locale: String? = nil) {
    let event = emitter.nextEvent(type: type, text: text, code: code, message: message, locale: locale)
    emitter.emit(event)
    if options.remoteBase != nil {
      postRemoteEvent(event)
    }
  }

  private func postRemoteEvent(_ event: OutEvent) {
    guard let remoteBase = options.remoteBase else { return }
    remoteEventQueue.async { [self] in
      guard let url = URL(string: "audio-input/remote/events", relativeTo: remoteBase) else { return }
      var request = URLRequest(url: url)
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "content-type")
      if let token = options.remoteToken {
        request.setValue("Bearer \(token)", forHTTPHeaderField: "authorization")
      }
      do {
        request.httpBody = try JSONEncoder().encode(event)
      } catch {
        return
      }
      _ = syncRequest(request)
    }
  }

  // MARK: - Remote mode

  /// Poll the server for start/stop commands; run on a background thread.
  private func startRemoteLoop() {
    guard let remoteBase = options.remoteBase, !remoteLoopRunning else { return }
    remoteLoopRunning = true
    remoteCommandQueue.async { [self] in
      while remoteLoopRunning {
        let command = fetchRemoteCommand(base: remoteBase)
        if let command {
          DispatchQueue.main.async { self.handleRemoteCommand(command) }
        }
        Thread.sleep(forTimeInterval: 0.5)
      }
    }
  }

  private func fetchRemoteCommand(base: URL) -> RemoteCommand? {
    guard let url = URL(string: "audio-input/remote/commands", relativeTo: base) else { return nil }
    var request = URLRequest(url: url)
    request.httpMethod = "GET"
    request.timeoutInterval = 3
    if let token = options.remoteToken {
      request.setValue("Bearer \(token)", forHTTPHeaderField: "authorization")
    }
    guard let data = syncRequest(request), let response = try? JSONDecoder().decode(RemoteResponse.self, from: data) else {
      return nil
    }
    return response.command
  }

  private func handleRemoteCommand(_ command: RemoteCommand) {
    switch command.command {
    case "start":
      if !started && !stopping && !stopRequested {
        beginPermissionFlow()
      }
    case "stop":
      if started {
        stop()
      } else if !stopped {
        // Stop while the permission flow is pending: cancel the pending flow.
        stopRequested = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [self] in
          stopRequested = false
        }
      }
    default:
      break
    }
  }

  /// One synchronous HTTP request with a timeout (never on the main thread).
  private func syncRequest(_ request: URLRequest, timeout: TimeInterval = 3) -> Data? {
    let semaphore = DispatchSemaphore(value: 0)
    var result: Data?
    let task = SpeechCapture.session.dataTask(with: request) { data, _, _ in
      result = data
      semaphore.signal()
    }
    task.resume()
    _ = semaphore.wait(timeout: .now() + timeout)
    task.cancel()
    return result
  }

  // MARK: - Local stdin watch

  private func watchStdin() {
    DispatchQueue.global(qos: .userInitiated).async { [self] in
      while let line = readLine(strippingNewline: true) {
        guard let data = line.data(using: .utf8),
              let command = try? JSONDecoder().decode(InCommand.self, from: data),
              command.command == "stop" else { continue }
        DispatchQueue.main.async { self.stop() }
        return
      }
      // EOF: the harness died or closed the pipe — stop cleanly too.
      DispatchQueue.main.async { self.stop() }
    }
  }
}

// MARK: - Signal handling (top-level registration only — see file header note)

/// Read/write ends of the self-pipe woken by a termination signal.
private var signalReadFd: Int32 = -1
private var signalWriteFd: Int32 = -1

/// Async-signal-safe handler: wake the main queue through the pipe.
func handleTerminationSignal(_: Int32) {
  var byte: UInt8 = 1
  _ = write(signalWriteFd, &byte, 1)
}

let options = Options.parse(CommandLine.arguments)
let capture = SpeechCapture(options: options)
// NOTE: top-level registration only. On Swift 6.0.3 / macOS 26, signal()
// handlers installed from inside a function — and handlers whose bodies
// reference DispatchQueue — compile and report success but never receive
// the signal. The self-pipe keeps this handler to a single write() call.
signal(SIGTERM, handleTerminationSignal)
signal(SIGINT, handleTerminationSignal)
capture.run()