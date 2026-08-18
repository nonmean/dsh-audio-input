// dsh-audio-speech — macOS native speech capture for the dsh-audio-input
// plugin.
//
// Uses the Apple Speech framework (SFSpeechRecognizer) with an AVAudioEngine
// microphone tap. Speaks a line-delimited JSON protocol on stdout and accepts
// line-delimited JSON commands on stdin, so the harness host half can drive a
// long-lived helper process instead of re-requesting permissions per utterance.
//
// Output events (one JSON object per line, stdout):
//   {"type":"ready","locale":"en-US"}
//   {"type":"partial","seq":1,"text":"..."}
//   {"type":"final","seq":2,"text":"..."}
//   {"type":"stopped","seq":3,"text":"..."}
//   {"type":"error","code":"...","message":"..."}
// Input commands (one JSON object per line, stdin):
//   {"command":"stop"}   — end the audio request, flush the final, exit 0
//
// Exit codes: 0 clean stop, 1 runtime error, 2 speech permission denied,
// 3 microphone permission denied, 4 recognizer unavailable, 5 permission
// pending (non-interactive context — approve in System Settings and retry).
//
// The harness process and this helper share the launching app's TCC identity,
// so the macOS permission prompts appear once, attributed to the app that
// launched the harness (Terminal, iTerm, the IDE, ...).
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

// MARK: - Arguments

final class Options {
  var locale = "en-US"
  var onDevice = false
  var showIntermediate = true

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
  private var lastPartial = ""
  private var signalSource: DispatchSourceRead?

  init(options: Options) {
    self.options = options
    super.init()
  }

  /// Whether the engine is live (used by the signal handler).
  var isStarted: Bool { started }

  /// Entry point: resolve permissions, then start recognition and the stdin command loop.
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

    guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: options.locale)) else {
      fail(code: "recognizer-unavailable",
           message: "SFSpeechRecognizer unavailable for locale \(options.locale)")
      exit(4)
    }
    self.recognizer = recognizer

    // Watchdog: in non-interactive contexts (launchd agents, SSH sessions,
    // sandboxed CI) the TCC prompt never appears and requestAuthorization
    // never settles; report the pending state instead of hanging forever.
    DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [self] in
      if !started && !stopped {
        fail(code: "speech-permission-pending",
             message: "Speech recognition permission is still pending — approve it in "
               + "System Settings > Privacy & Security > Speech Recognition (and Microphone), then retry")
        exit(5)
      }
    }

    SFSpeechRecognizer.requestAuthorization { [self] status in
      switch status {
      case .authorized:
        requestMicrophonePermission()
      case .denied, .restricted, .notDetermined:
        fail(code: "speech-permission-denied",
             message: "Speech recognition permission denied (status \(status.rawValue)); "
               + "grant it in System Settings > Privacy & Security > Speech Recognition")
        exit(2)
      @unknown default:
        fail(code: "speech-permission-denied", message: "Unknown speech recognition authorization status")
        exit(2)
      }
    }

    RunLoop.main.run()
    fatalError("unreachable")
  }

  private func requestMicrophonePermission() {
    if #available(macOS 14.0, *) {
      AVAudioApplication.requestRecordPermission { [self] granted in
        if granted {
          startRecognition()
        } else {
          fail(code: "mic-permission-denied",
               message: "Microphone permission denied; grant it in System Settings > Privacy & Security > Microphone")
          exit(3)
        }
      }
    } else {
      startRecognition()
    }
  }

  private func startRecognition() {
    guard let recognizer else { return }
    if !recognizer.isAvailable {
      fail(code: "recognizer-unavailable", message: "Speech recognizer is not available")
      exit(4)
    }
    recognizer.supportsOnDeviceRecognition
      = options.onDevice && recognizer.supportsOnDeviceRecognition

    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = options.showIntermediate
    if options.onDevice { request.requiresOnDeviceRecognition = true }
    self.request = request

    let inputNode = engine.inputNode
    let format = inputNode.outputFormat(forBus: 0)
    do {
      inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
        request.append(buffer)
      }
      engine.prepare()
      try engine.start()
    } catch {
      fail(code: "engine-start-failed", message: "Failed to start audio engine: \(error.localizedDescription)")
      exit(1)
    }

    task = recognizer.recognitionTask(with: request) { [self] result, error in
      if let error {
        if (error as NSError).code == 216 && (error as NSError).domain == "kAFAssistantErrorDomain" {
          // endAudio() cancellation — the expected stop path.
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
        emitter.emit(emitter.nextEvent(type: "final", text: text))
        lastPartial = ""
        finishStopped()
      } else if options.showIntermediate && text != lastPartial {
        lastPartial = text
        emitter.emit(emitter.nextEvent(type: "partial", text: text))
      }
    }

    started = true
    emitter.emit(emitter.nextEvent(type: "ready", locale: options.locale))
    watchStdin()
  }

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

  func stop() {
    guard started, !stopping else { return }
    stopping = true
    request?.endAudio()
    // The final result callback (or the stop timeout below) finishes the flow.
    DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [self] in
      if !stopped {
        finishStopped()
      }
    }
  }

  private func finishStopped() {
    guard !stopped else { return }
    stopped = true
    stopCleanup()
    emitter.emit(emitter.nextEvent(type: "stopped", text: lastPartial))
    exit(0)
  }

  private func stopCleanup() {
    task?.cancel()
    engine.inputNode.removeTap(onBus: 0)
    engine.stop()
    request = nil
    task = nil
  }

  private func fail(code: String, message: String) {
    emitter.emit(emitter.nextEvent(type: "error", code: code, message: message))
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
