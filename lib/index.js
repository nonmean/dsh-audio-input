import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import z from "@deepseek-ai/schemastery";
//#region src/index.ts
/**
* dsh-audio-input host half.
*
* Dictation comes from one of two capture sources:
*
* LOCAL — a helper subprocess (native/bin/dsh-audio-speech) spawned by this
* host, using the SERVER Mac's microphone and Apple Speech framework.
*
* REMOTE — the same helper binary running on another Mac on the network
* (launched there with --remote <server-url> --token <secret>), using THAT
* Mac's microphone and Speech framework. Only text transcripts travel the
* wire; the remote helper polls for start/stop commands and posts events
* back, so no audio ever leaves the remote machine.
*
* The browser half reaches this half through five fenced JSON routes on the
* web server:
*
*   POST /audio-input/status          → { ok: true, status: DictationStatus }
*   POST /audio-input/start           → { ok: true } | { ok: false, error }
*     body: { locale?: string }
*   POST /audio-input/stop            → { ok: true, transcript } | { ok: false, error }
*   POST /audio-input/remote/events   → { ok: true }   (helper → host, token-gated)
*   GET  /audio-input/remote/commands → { ok: true, command } (helper ← host, token-gated)
*
* Routes are plain JSON in/out (same-origin for the browser, bearer-token
* for the remote helper), so the plugin needs no gateway or Typert
* machinery and works on any harness version that mounts the webserver.
*
* @module dsh-audio-input
*/
/** Stable Cordis plugin name (the loader row mounts this package). */
const name = "dsh-audio-input";
/** Config schema for the plugin row. */
const Config = z.object({
	locale: z.string().default("en-US"),
	onDevice: z.boolean().default(false),
	remoteToken: z.string().default(""),
	streamEnabled: z.boolean().default(true)
});
/** Ceiling for a stop() to flush the final transcript before giving up. */
const STOP_TIMEOUT_MS = 8e3;
/** Remote-helper heartbeat window: longer silence marks it disconnected. */
const REMOTE_TIMEOUT_MS = 8e3;
/** Helper binary shipped with this package (relative to lib/). */
const HELPER_RELATIVE = "../native/bin/dsh-audio-speech";
/** Request-body size bound of the POST routes. */
const MAX_BODY_BYTES = 64 * 1024;
/** Write one JSON response. */
function writeJson(res, status, body) {
	const text = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(text);
}
/** Read a bounded JSON request body. */
async function readJsonBody(req) {
	return await new Promise((resolve) => {
		const chunks = [];
		let total = 0;
		req.on("data", (chunk) => {
			total += chunk.length;
			if (total > MAX_BODY_BYTES) {
				resolve(null);
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			const text = Buffer.concat(chunks).toString("utf8");
			if (text.trim() === "") {
				resolve({});
				return;
			}
			try {
				const value = JSON.parse(text);
				resolve(typeof value === "object" && value !== null && !Array.isArray(value) ? value : null);
			} catch {
				resolve(null);
			}
		});
		req.on("error", () => resolve(null));
	});
}
/**
* The dictation controller: local helper subprocess + remote-helper registry,
* NDJSON protocol parsing, and the status snapshot the routes serve.
*/
var DictationController = class {
	locale;
	onDevice;
	remoteToken;
	streamEnabled;
	child;
	phase = "idle";
	source = null;
	partial = "";
	lastFinal = "";
	lastFinalSeq = 0;
	seq = 0;
	error = null;
	buffer = "";
	stderrTail = "";
	stopResolve;
	stopPromise;
	remoteLastSeen = 0;
	pendingCommands = [];
	streamIdleTimer;
	constructor(locale, onDevice, remoteToken, streamEnabled) {
		this.locale = locale;
		this.onDevice = onDevice;
		this.remoteToken = remoteToken;
		this.streamEnabled = streamEnabled;
	}
	/** Whether a remote helper is currently registered (heartbeat window). */
	remoteConnected() {
		return this.remoteToken !== "" && Date.now() - this.remoteLastSeen < REMOTE_TIMEOUT_MS;
	}
	/** Whether the local native helper is usable on this host. */
	helperAvailable() {
		if (process.platform !== "darwin") return false;
		return existsSync(this.helperBinary());
	}
	helperBinary() {
		const override = process.env.DSH_AUDIO_SPEECH_BIN;
		return override !== void 0 && override !== "" ? override : fileURLToPath(new URL(HELPER_RELATIVE, import.meta.url));
	}
	/** The full pollable snapshot. */
	status(clientAddress) {
		if (this.source === "remote" && !this.remoteConnected() && this.phase !== "idle") {
			this.phase = "idle";
			this.pendingCommands = [];
			if (this.error === null) this.error = {
				code: "remote-lost",
				message: "remote helper disconnected"
			};
			this.settleStop();
		}
		const available = this.helperAvailable();
		return {
			phase: this.phase,
			available,
			unavailableReason: available ? null : process.platform === "darwin" ? "native speech helper binary not found (run pnpm build:native)" : "native speech input requires macOS (Apple Speech framework)",
			locale: this.locale,
			partial: this.partial,
			lastFinal: this.lastFinal,
			lastFinalSeq: this.lastFinalSeq,
			seq: this.seq,
			error: this.error,
			source: this.phase === "idle" ? null : this.source,
			remoteConnected: this.remoteConnected(),
			streamSupported: this.streamEnabled && this.helperAvailable(),
			clientLoopback: clientAddress === void 0 || clientAddress === "127.0.0.1" || clientAddress === "::1" || clientAddress === "::ffff:127.0.0.1"
		};
	}
	/** Begin dictation: remote helper when registered, else the local helper. */
	async start(localeOverride) {
		if (this.phase !== "idle") return {
			ok: false,
			error: {
				code: "busy",
				message: `dictation already in phase ${this.phase}`
			}
		};
		const locale = localeOverride ?? this.locale;
		if (this.remoteConnected()) {
			this.phase = "starting";
			this.source = "remote";
			this.error = null;
			this.partial = "";
			this.lastFinal = "";
			this.lastFinalSeq = 0;
			this.pendingCommands = [{
				command: "start",
				locale
			}];
			return { ok: true };
		}
		if (this.remoteToken !== "") return {
			ok: false,
			error: {
				code: "remote-offline",
				message: "remote helper is not connected — run dsh-audio-speech --remote on the remote Mac"
			}
		};
		if (!this.helperAvailable()) return {
			ok: false,
			error: {
				code: "unavailable",
				message: this.status().unavailableReason ?? "audio input unavailable"
			}
		};
		this.phase = "starting";
		this.source = "local";
		this.error = null;
		this.partial = "";
		this.lastFinal = "";
		this.lastFinalSeq = 0;
		try {
			await this.spawnHelper(locale);
			this.phase = "recording";
			return { ok: true };
		} catch (cause) {
			this.phase = "idle";
			this.source = null;
			this.error = {
				code: "spawn-failed",
				message: cause instanceof Error ? cause.message : String(cause)
			};
			return {
				ok: false,
				error: this.error
			};
		}
	}
	/** End dictation: flush the final transcript, then tear the source down. */
	async stop() {
		if (this.phase !== "recording" && this.phase !== "starting") return {
			ok: false,
			error: {
				code: "not-recording",
				message: "no active dictation"
			}
		};
		this.phase = "stopping";
		try {
			const transcript = this.source === "remote" ? await this.finishRemote() : this.source === "stream" ? await this.finishStream() : await this.finishHelper();
			this.phase = "idle";
			this.source = null;
			return {
				ok: true,
				transcript
			};
		} catch (cause) {
			this.phase = "idle";
			this.source = null;
			this.error = {
				code: "stop-failed",
				message: cause instanceof Error ? cause.message : String(cause)
			};
			return {
				ok: false,
				error: this.error
			};
		}
	}
	/** Terminate any live local helper (service disposal / plugin unload). */
	dispose() {
		if (this.streamIdleTimer !== void 0) clearTimeout(this.streamIdleTimer);
		this.streamIdleTimer = void 0;
		this.terminateHelper();
	}
	/** Whether a request carries the configured remote token. */
	remoteAuthorized(req) {
		return this.remoteToken !== "" && req.headers.authorization === `Bearer ${this.remoteToken}`;
	}
	/** Refresh the remote helper's heartbeat. */
	remoteTouch() {
		this.remoteLastSeen = Date.now();
	}
	/** Take the oldest queued command for the polling helper (FIFO, one per poll). */
	takeRemoteCommand() {
		return this.pendingCommands.shift() ?? null;
	}
	/**
	* Apply one event posted by the remote helper. Events are honored only
	* while this host's dictation is in remote mode, so a stale helper cannot
	* write into a local session's state.
	*/
	applyRemoteEvent(body) {
		if (this.source !== "remote") return;
		const type = typeof body.type === "string" ? body.type : "";
		const seq = typeof body.seq === "number" ? body.seq : void 0;
		const text = typeof body.text === "string" ? body.text : void 0;
		const code = typeof body.code === "string" ? body.code : void 0;
		const message = typeof body.message === "string" ? body.message : void 0;
		this.applyEvent({
			type,
			seq,
			text,
			code,
			message
		});
	}
	async spawnHelper(locale) {
		const argv = [
			this.helperBinary(),
			"--locale",
			locale
		];
		if (this.onDevice) argv.push("--on-device");
		const child = spawn(argv[0], argv.slice(1), { stdio: [
			"pipe",
			"pipe",
			"pipe"
		] });
		this.child = child;
		this.buffer = "";
		this.stderrTail = "";
		child.stdout.on("data", (chunk) => this.consumeStdout(chunk.toString("utf8")));
		child.stderr.on("data", (chunk) => {
			this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4096);
		});
		child.on("exit", (code, signal) => this.onHelperExit(code, signal));
		child.on("error", (cause) => this.onHelperError(cause));
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	consumeStdout(chunk) {
		this.buffer += chunk;
		let nl;
		while ((nl = this.buffer.indexOf("\n")) >= 0) {
			const line = this.buffer.slice(0, nl).trim();
			this.buffer = this.buffer.slice(nl + 1);
			if (line === "") continue;
			try {
				this.applyEvent(JSON.parse(line));
			} catch {}
		}
	}
	applyEvent(event) {
		this.seq = Math.max(this.seq, event.seq ?? 0);
		switch (event.type) {
			case "ready":
				if (this.phase === "starting") this.phase = "recording";
				break;
			case "partial":
				if (event.text !== void 0) this.partial = event.text;
				break;
			case "final":
				if (event.text !== void 0) {
					this.partial = "";
					this.lastFinal = event.text;
					this.lastFinalSeq = event.seq ?? this.lastFinalSeq + 1;
				}
				this.settleStop();
				break;
			case "stopped":
				this.settleStop();
				break;
			case "error":
				this.error = {
					code: event.code ?? "helper-error",
					message: event.message ?? "native helper reported an error"
				};
				break;
			default: break;
		}
	}
	onHelperError(cause) {
		this.error = {
			code: "helper-spawn-error",
			message: cause.message
		};
		if (this.phase === "starting") this.phase = "idle";
		this.child = void 0;
	}
	onHelperExit(code, signal) {
		if (code !== 0 && this.phase !== "idle" && this.error === null) {
			const stderr = this.stderrTail.trim();
			this.error = {
				code: "helper-exited",
				message: `native helper exited with code ${code ?? signal ?? "unknown"}${stderr === "" ? "" : `: ${stderr}`}`
			};
		}
		this.child = void 0;
		if (this.phase === "recording" || this.phase === "starting") this.phase = "idle";
		this.settleStop();
	}
	settleStop() {
		const resolve = this.stopResolve;
		if (resolve === void 0) return;
		this.stopResolve = void 0;
		this.stopPromise = void 0;
		resolve(this.lastFinal);
	}
	/** Flush the final transcript by sending the stop command, bounded. */
	async finishHelper() {
		const child = this.child;
		if (child === void 0) return this.lastFinal;
		if (this.stopPromise === void 0) this.stopPromise = new Promise((resolve) => {
			this.stopResolve = resolve;
		});
		child.stdin.write("{\"command\":\"stop\"}\n");
		const transcript = await Promise.race([this.stopPromise, new Promise((resolve) => setTimeout(() => resolve(this.lastFinal), STOP_TIMEOUT_MS))]);
		await this.terminateHelper();
		return transcript;
	}
	/** Queue the stop for the remote helper and await its final, bounded. */
	async finishRemote() {
		this.pendingCommands = [{ command: "stop" }];
		if (this.stopPromise === void 0) this.stopPromise = new Promise((resolve) => {
			this.stopResolve = resolve;
		});
		return await Promise.race([this.stopPromise, new Promise((resolve) => setTimeout(() => resolve(this.lastFinal), STOP_TIMEOUT_MS))]);
	}
	/**
	* Whether browser-mic streaming is usable: enabled by config and the
	* native helper present on this (macOS) host.
	*/
	streamSupported() {
		return this.streamEnabled && this.helperAvailable();
	}
	/**
	* Open a stream session: spawn the helper in --stream mode (it reads raw
	* PCM from stdin instead of the microphone), write the stream header, and
	* wait for its ready event (speech authorization on this Mac).
	*/
	async startStream(localeOverride) {
		if (!this.streamSupported()) return {
			ok: false,
			error: {
				code: "stream-unavailable",
				message: "browser-mic streaming is not available on this host"
			}
		};
		if (this.phase !== "idle") return {
			ok: false,
			error: {
				code: "busy",
				message: `dictation already in phase ${this.phase}`
			}
		};
		const locale = localeOverride ?? this.locale;
		this.phase = "starting";
		this.source = "stream";
		this.error = null;
		this.partial = "";
		this.lastFinal = "";
		this.lastFinalSeq = 0;
		try {
			await this.spawnStreamHelper(locale);
			return { ok: true };
		} catch (cause) {
			this.phase = "idle";
			this.source = null;
			this.error = {
				code: "stream-spawn-failed",
				message: cause instanceof Error ? cause.message : String(cause)
			};
			return {
				ok: false,
				error: this.error
			};
		}
	}
	/**
	* Append one PCM chunk from the browser to the stream helper's stdin.
	* The inactivity timer treats a stalled browser as dead and closes the
	* session so the UI does not stay stuck in recording.
	*/
	writeChunk(chunk) {
		if (this.phase !== "recording" && this.phase !== "starting") return false;
		if (this.source !== "stream" || this.child === void 0) return false;
		this.child.stdin.write(chunk);
		if (this.streamIdleTimer !== void 0) clearTimeout(this.streamIdleTimer);
		this.streamIdleTimer = setTimeout(() => {
			this.streamIdleTimer = void 0;
			if (this.source === "stream" && this.phase !== "idle") {
				this.error = {
					code: "stream-stalled",
					message: "audio stream stalled (browser closed?) — dictation ended"
				};
				this.finishStream();
			}
		}, 15e3);
		return true;
	}
	async spawnStreamHelper(locale) {
		const argv = [
			this.helperBinary(),
			"--stream",
			"--locale",
			locale
		];
		if (this.onDevice) argv.push("--on-device");
		const child = spawn(argv[0], argv.slice(1), { stdio: [
			"pipe",
			"pipe",
			"pipe"
		] });
		this.child = child;
		this.buffer = "";
		this.stderrTail = "";
		child.stdout.on("data", (chunk) => this.consumeStdout(chunk.toString("utf8")));
		child.stderr.on("data", (chunk) => {
			this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4096);
		});
		child.on("exit", (code, signal) => this.onHelperExit(code, signal));
		child.on("error", (cause) => this.onHelperError(cause));
		child.stdin.write(JSON.stringify({
			mode: "stream",
			sampleRate: 16e3,
			channels: 1,
			format: "int16"
		}) + "\n");
	}
	/** End the stream session: close stdin (EOF ⇒ endAudio in the helper), await the final. */
	async finishStream() {
		if (this.streamIdleTimer !== void 0) clearTimeout(this.streamIdleTimer);
		this.streamIdleTimer = void 0;
		const child = this.child;
		if (child === void 0) return this.lastFinal;
		if (this.stopPromise === void 0) this.stopPromise = new Promise((resolve) => {
			this.stopResolve = resolve;
		});
		child.stdin.end();
		const transcript = await Promise.race([this.stopPromise, new Promise((resolve) => setTimeout(() => resolve(this.lastFinal), STOP_TIMEOUT_MS))]);
		await this.terminateHelper();
		return transcript;
	}
	/** Terminate the helper process tree and wait for quiescence, bounded. */
	async terminateHelper() {
		const child = this.child;
		this.child = void 0;
		if (child === void 0) return;
		child.kill("SIGTERM");
		await new Promise((resolve) => {
			const timer = setTimeout(resolve, 3e3);
			child.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	}
};
/** Mount the dictation routes on the web server. */
function registerRoutes(ctx, controller) {
	ctx.inject(["webServer"], (httpCtx) => {
		httpCtx.effect(() => {
			const disposers = [];
			disposers.push(httpCtx.webServer.register({
				kind: "exact",
				path: "/audio-input/status",
				handler: (req, res) => {
					writeJson(res, 200, {
						ok: true,
						status: controller.status(req.socket.remoteAddress)
					});
				}
			}));
			disposers.push(httpCtx.webServer.register({
				kind: "exact",
				path: "/audio-input/start",
				handler: async (req, res) => {
					if (req.method !== "POST") {
						writeJson(res, 405, {
							ok: false,
							error: {
								code: "method-error",
								message: "method not allowed"
							}
						});
						return;
					}
					const body = await readJsonBody(req);
					if (body === null) {
						writeJson(res, 400, {
							ok: false,
							error: {
								code: "bad-request",
								message: "expected a JSON object body"
							}
						});
						return;
					}
					const locale = typeof body.locale === "string" && body.locale.trim() !== "" ? body.locale : void 0;
					writeJson(res, 200, await controller.start(locale));
				}
			}));
			disposers.push(httpCtx.webServer.register({
				kind: "exact",
				path: "/audio-input/stop",
				handler: async (req, res) => {
					if (req.method !== "POST") {
						writeJson(res, 405, {
							ok: false,
							error: {
								code: "method-error",
								message: "method not allowed"
							}
						});
						return;
					}
					writeJson(res, 200, await controller.stop());
				}
			}));
			disposers.push(httpCtx.webServer.register({
				kind: "exact",
				path: "/audio-input/stream",
				handler: async (req, res) => {
					if (req.method !== "POST") {
						writeJson(res, 405, {
							ok: false,
							error: {
								code: "method-error",
								message: "method not allowed"
							}
						});
						return;
					}
					const body = await readJsonBody(req);
					if (body === null) {
						writeJson(res, 400, {
							ok: false,
							error: {
								code: "bad-request",
								message: "expected a JSON object body"
							}
						});
						return;
					}
					const locale = typeof body.locale === "string" && body.locale.trim() !== "" ? body.locale : void 0;
					writeJson(res, 200, await controller.startStream(locale));
				}
			}));
			disposers.push(httpCtx.webServer.register({
				kind: "exact",
				path: "/audio-input/stream-chunk",
				handler: async (req, res) => {
					if (req.method !== "POST") {
						writeJson(res, 405, {
							ok: false,
							error: {
								code: "method-error",
								message: "method not allowed"
							}
						});
						return;
					}
					const chunks = [];
					let total = 0;
					const body = await new Promise((resolve) => {
						req.on("data", (chunk) => {
							total += chunk.length;
							if (total > MAX_BODY_BYTES) {
								resolve(null);
								req.destroy();
								return;
							}
							chunks.push(chunk);
						});
						req.on("end", () => resolve(Buffer.concat(chunks)));
						req.on("error", () => resolve(null));
					});
					if (body === null) {
						writeJson(res, 413, {
							ok: false,
							error: {
								code: "payload-too-large",
								message: "chunk too large"
							}
						});
						return;
					}
					const accepted = controller.writeChunk(body);
					writeJson(res, accepted ? 200 : 409, accepted ? { ok: true } : {
						ok: false,
						error: {
							code: "no-stream-session",
							message: "no active browser-mic stream session"
						}
					});
				}
			}));
			disposers.push(httpCtx.webServer.register({
				kind: "exact",
				path: "/audio-input/remote/events",
				handler: async (req, res) => {
					if (req.method !== "POST") {
						writeJson(res, 405, {
							ok: false,
							error: {
								code: "method-error",
								message: "method not allowed"
							}
						});
						return;
					}
					if (!controller.remoteAuthorized(req)) {
						writeJson(res, 401, {
							ok: false,
							error: {
								code: "unauthorized",
								message: "invalid or missing remote token"
							}
						});
						return;
					}
					const body = await readJsonBody(req);
					if (body === null) {
						writeJson(res, 400, {
							ok: false,
							error: {
								code: "bad-request",
								message: "expected a JSON object body"
							}
						});
						return;
					}
					controller.remoteTouch();
					controller.applyRemoteEvent(body);
					writeJson(res, 200, { ok: true });
				}
			}));
			disposers.push(httpCtx.webServer.register({
				kind: "exact",
				path: "/audio-input/remote/commands",
				handler: (req, res) => {
					if (req.method !== "GET") {
						writeJson(res, 405, {
							ok: false,
							error: {
								code: "method-error",
								message: "method not allowed"
							}
						});
						return;
					}
					if (!controller.remoteAuthorized(req)) {
						writeJson(res, 401, {
							ok: false,
							error: {
								code: "unauthorized",
								message: "invalid or missing remote token"
							}
						});
						return;
					}
					controller.remoteTouch();
					writeJson(res, 200, {
						ok: true,
						command: controller.takeRemoteCommand()
					});
				}
			}));
			return () => {
				for (const dispose of disposers) dispose();
			};
		}, "dsh-audio-input: routes");
	});
}
/**
* Host plugin body: mount the dictation controller and its routes.
* @param ctx - host cordis root.
* @param config - plugin row config.
*/
function apply(ctx, config) {
	const controller = new DictationController(config.locale, config.onDevice, config.remoteToken, config.streamEnabled);
	ctx.effect(() => () => {
		controller.dispose();
	}, "dsh-audio-input: helper lifecycle");
	registerRoutes(ctx, controller);
}
//#endregion
export { Config, apply, name };
