window.__ModuleLoader__.load({
	id: "dsh-audio-input",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		//#region src/client/api.ts
		async function call(path, body) {
			let response;
			try {
				response = await fetch(path, {
					method: "POST",
					headers: body === void 0 ? void 0 : { "content-type": "application/json" },
					body: body === void 0 ? void 0 : JSON.stringify(body)
				});
			} catch (cause) {
				return {
					ok: false,
					error: {
						code: "transport-error",
						message: cause instanceof Error ? cause.message : String(cause)
					}
				};
			}
			let payload;
			try {
				payload = await response.json();
			} catch {
				return {
					ok: false,
					error: {
						code: "bad-response",
						message: `HTTP ${response.status} from ${path}`
					}
				};
			}
			if (typeof payload !== "object" || payload === null || !("ok" in payload)) return {
				ok: false,
				error: {
					code: "bad-response",
					message: `unexpected response from ${path}`
				}
			};
			const record = payload;
			if (record.ok === true) return {
				ok: true,
				value: "value" in record ? record.value : record
			};
			const error = record.error;
			if (typeof error === "object" && error !== null && typeof error.code === "string") return {
				ok: false,
				error
			};
			return {
				ok: false,
				error: {
					code: "bad-response",
					message: "unexpected error payload"
				}
			};
		}
		/** Poll the full dictation snapshot. */
		function audioInputStatus() {
			return call("/audio-input/status");
		}
		/** Begin dictation; optional per-call BCP 47 locale override. */
		async function audioInputStart(locale) {
			return await call("/audio-input/start", locale === void 0 ? {} : { locale });
		}
		/** End dictation; resolves with the committed final transcript. */
		async function audioInputStop() {
			const result = await call("/audio-input/stop");
			if (result.ok) {
				const transcript = result.value.transcript;
				return {
					ok: true,
					transcript: typeof transcript === "string" ? transcript : ""
				};
			}
			return result;
		}
		//#endregion
		//#region src/client/store.ts
		let state = {
			status: null,
			ownerSession: null,
			busy: false,
			localError: null
		};
		const listeners = /* @__PURE__ */ new Set();
		/** Current snapshot (uSES-safe). */
		function getAudioInputState() {
			return state;
		}
		/** Subscribe to snapshot changes. */
		function subscribeAudioInput(fn) {
			listeners.add(fn);
			return () => {
				listeners.delete(fn);
			};
		}
		/** Replace the snapshot. */
		function setAudioInputState(next) {
			state = next;
			for (const fn of [...listeners]) fn();
		}
		/** Merge a partial update into the snapshot. */
		function patchAudioInput(patch) {
			setAudioInputState({
				...state,
				...patch
			});
		}
		//#endregion
		//#region src/client/locales.ts
		/**
		* zh/en copy for the audio-input surface, registered into the DSH locale
		* registry under the plugin namespace. Mirrors the dsh-lan-access locale
		* pattern: a structural locale-service face, uSES-safe re-renders, and a
		* browser-language fallback when the service is absent (standalone/test
		* compositions).
		*/
		/** Simplified Chinese copy. */
		const zh = {
			buttonAriaStart: "开始语音输入",
			buttonAriaStop: "停止语音输入",
			buttonAriaBusy: "语音输入处理中",
			buttonAriaElsewhere: "语音输入已在其他会话中激活",
			chipRecording: "正在聆听…",
			chipRecordingRemote: "正在通过远程 Mac 聆听…",
			chipStarting: "正在启动语音识别…",
			chipStopping: "正在结束…",
			chipError: "语音输入出错",
			chipUnavailable: "语音输入不可用",
			chipActiveElsewhere: "语音输入已在其他会话中激活",
			chipCommitted: "已插入转写"
		};
		/** English copy. */
		const en = {
			buttonAriaStart: "Start dictation",
			buttonAriaStop: "Stop dictation",
			buttonAriaBusy: "Dictation in progress",
			buttonAriaElsewhere: "Dictation is active in another session",
			chipRecording: "Listening…",
			chipRecordingRemote: "Listening on the remote Mac…",
			chipStarting: "Starting speech recognition…",
			chipStopping: "Finishing…",
			chipError: "Dictation error",
			chipUnavailable: "Dictation unavailable",
			chipActiveElsewhere: "Dictation is active in another session",
			chipCommitted: "Transcript inserted"
		};
		/** The plugin's locale namespace (dictionary registry key). */
		const LOCALE_NS = "audio-input";
		let service;
		/** Bind the locale service (apply time); surfaces re-render on locale switches. */
		function attachLocale(locale) {
			service = locale;
		}
		/** Current active locale id ('zh' | 'en'), or a browser-language guess. */
		function activeLocale() {
			if (service !== void 0) return service.getSnapshot().active;
			if (typeof navigator !== "undefined") {
				if ((navigator.language ?? "").toLowerCase().split("-")[0] === "zh") return "zh";
			}
			return "en";
		}
		/** React subscription seam for the active locale (useSyncExternalStore). */
		function subscribeLocale(fn) {
			return service?.subscribe(fn) ?? (() => {});
		}
		/** Resolve one copy key in the active locale. */
		function translate(key) {
			return (activeLocale() === "zh" ? zh : en)[key] ?? String(key);
		}
		/** React hook: re-render on locale switches (useSyncExternalStore). */
		function useLocale() {
			return (0, react.useSyncExternalStore)(subscribeLocale, activeLocale);
		}
		//#endregion
		//#region src/client/DictationButton.tsx
		/**
		* The composer mic button (conversation.input.right seat, session scope).
		*
		* Owns the dictation lifecycle for the session it renders in: click to
		* start, click again to stop and commit the final transcript into the
		* composer draft. While dictation runs elsewhere, the button renders
		* disabled with an explanatory title. Live partials and errors render in the
		* dock chip (DictationChip), which reads the same module store.
		*
		* Polling: while the host phase is not idle (or an RPC is in flight), the
		* button polls /audio-input/status every 250 ms and merges the snapshot into
		* the shared store — partials stay fresh and helper-side failures surface
		* without any event channel.
		*/
		/** Poll cadence while dictation is active. */
		const POLL_INTERVAL_MS = 250;
		/** A small inline mic glyph (no icon dependency). */
		function MicIcon({ active }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("svg", {
				width: "14",
				height: "14",
				viewBox: "0 0 16 16",
				"aria-hidden": "true",
				style: { display: "block" },
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("rect", {
						x: "5.5",
						y: "1.5",
						width: "5",
						height: "7.5",
						rx: "2.5",
						fill: "currentColor"
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
						d: "M8 12.5c2.2 0 4-1.7 4-3.8V7.2M8 12.5c-2.2 0-4-1.7-4-3.8V7.2M8 12.5v2.2M5.2 14.7h5.6",
						fill: "none",
						stroke: "currentColor",
						strokeWidth: "1.3",
						strokeLinecap: "round",
						strokeLinejoin: "round"
					}),
					active && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("circle", {
						cx: "12.2",
						cy: "3.8",
						r: "1.6",
						fill: "#ff5252"
					})
				]
			});
		}
		/** The composer mic button. */
		function DictationButton({ sessionId, inputActions, useInput }) {
			const state = (0, react.useSyncExternalStore)(subscribeAudioInput, getAudioInputState);
			const [recording, setRecording] = (0, react.useState)(false);
			const [busy, setBusy] = (0, react.useState)(false);
			const draft = useInput !== void 0 ? useInput((s) => s.draft) : "";
			const draftRef = (0, react.useRef)(draft);
			draftRef.current = draft;
			useLocale();
			const active = (state.status?.phase ?? "idle") !== "idle";
			const activeElsewhere = active && state.ownerSession !== sessionId;
			const disabled = busy || active && state.ownerSession !== sessionId;
			(0, react.useEffect)(() => {
				if (!active && !state.busy && !recording) return;
				let cancelled = false;
				const tick = async () => {
					const result = await audioInputStatus();
					if (cancelled) return;
					if (result.ok) patchAudioInput({ status: result.value });
					else patchAudioInput({ localError: result.error });
				};
				tick();
				const id = setInterval(() => {
					tick();
				}, POLL_INTERVAL_MS);
				return () => {
					cancelled = true;
					clearInterval(id);
				};
			}, [
				active,
				state.busy,
				recording
			]);
			const handleClick = (0, react.useCallback)(async () => {
				if (disabled) return;
				const hostPhase = getAudioInputState().status?.phase ?? "idle";
				if (recording || hostPhase === "recording" || hostPhase === "starting") {
					if (!recording && getAudioInputState().ownerSession !== sessionId) return;
					setBusy(true);
					try {
						const result = await audioInputStop();
						if (result.ok) {
							patchAudioInput({
								status: null,
								ownerSession: null,
								localError: null
							});
							const transcript = result.transcript.trim();
							if (transcript !== "" && inputActions !== void 0) {
								const current = draftRef.current;
								inputActions.setDraft(current.trim() === "" ? transcript : `${current.trimEnd()} ${transcript}`);
							}
							setRecording(false);
						} else patchAudioInput({ localError: result.error });
					} finally {
						setBusy(false);
					}
					return;
				}
				setBusy(true);
				try {
					const result = await audioInputStart();
					if (result.ok) {
						setRecording(true);
						patchAudioInput({
							ownerSession: sessionId,
							localError: null
						});
					} else patchAudioInput({ localError: result.error });
				} finally {
					setBusy(false);
				}
			}, [
				disabled,
				sessionId,
				inputActions,
				recording,
				state.ownerSession
			]);
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				"aria-label": recording ? translate("buttonAriaStop") : activeElsewhere ? translate("buttonAriaElsewhere") : busy ? translate("buttonAriaBusy") : translate("buttonAriaStart"),
				title: activeElsewhere ? translate("chipActiveElsewhere") : void 0,
				onClick: () => {
					handleClick();
				},
				disabled,
				style: {
					display: "inline-flex",
					alignItems: "center",
					justifyContent: "center",
					width: 28,
					height: 28,
					padding: 0,
					border: "none",
					borderRadius: 6,
					background: "transparent",
					color: recording ? "var(--dsw-alias-button-primary-fill)" : "var(--dsw-alias-label-secondary)",
					cursor: disabled ? "default" : "pointer",
					opacity: disabled ? .45 : 1
				},
				children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(MicIcon, { active: recording })
			});
		}
		//#endregion
		//#region src/client/DictationChip.tsx
		/**
		* The live-dictation strip (conversation.input.dock seat, session scope):
		* renders while dictation is active anywhere, showing the state label, the
		* live partial transcript, and the last surfaced error. Purely a render of
		* the shared store — lifecycle verbs live on the composer mic button.
		*/
		/** A small pulsing mic glyph. */
		function MicGlyph() {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("svg", {
				width: "12",
				height: "12",
				viewBox: "0 0 16 16",
				"aria-hidden": "true",
				style: { display: "block" },
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("rect", {
					x: "5.5",
					y: "1.5",
					width: "5",
					height: "7.5",
					rx: "2.5",
					fill: "currentColor"
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
					d: "M8 12.5c2.2 0 4-1.7 4-3.8V7.2M8 12.5c-2.2 0-4-1.7-4-3.8V7.2M8 12.5v2.2M5.2 14.7h5.6",
					fill: "none",
					stroke: "currentColor",
					strokeWidth: "1.3",
					strokeLinecap: "round",
					strokeLinejoin: "round"
				})]
			});
		}
		/** The live-dictation strip above the composer card. */
		function DictationChip(_props) {
			const state = (0, react.useSyncExternalStore)(subscribeAudioInput, getAudioInputState);
			useLocale();
			const status = state.status;
			const error = state.localError ?? status?.error ?? null;
			if (!(status !== null && status.phase !== "idle") && error === null) return null;
			const label = error !== null ? translate("chipError") : status?.phase === "starting" ? translate("chipStarting") : status?.phase === "stopping" ? translate("chipStopping") : status?.source === "remote" ? translate("chipRecordingRemote") : translate("chipRecording");
			const partial = status?.partial ?? "";
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				role: "status",
				"aria-live": "polite",
				style: {
					display: "flex",
					alignItems: "flex-start",
					gap: 6,
					maxWidth: "100%",
					padding: "4px 8px",
					borderRadius: 6,
					background: "var(--dsw-alias-bg-layer-1)",
					border: "1px solid var(--dsw-alias-border-l2)",
					color: error !== null ? "var(--dsw-alias-danger-text)" : "var(--dsw-alias-label-secondary)",
					fontSize: 12,
					lineHeight: "18px",
					overflow: "hidden"
				},
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						style: {
							display: "inline-flex",
							alignItems: "center",
							flex: "none",
							paddingTop: 3
						},
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(MicGlyph, {})
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						style: {
							flex: "none",
							whiteSpace: "nowrap"
						},
						children: label
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						style: {
							flex: "1 1 auto",
							minWidth: 0,
							overflow: "hidden",
							textOverflow: "ellipsis",
							whiteSpace: "nowrap",
							color: error !== null ? "inherit" : "var(--dsw-alias-label-primary)"
						},
						children: error !== null ? error.message : partial !== "" ? partial : "​"
					})
				]
			});
		}
		//#endregion
		//#region src/client/index.tsx
		/**
		* Services required before mounting: NONE — an inject-less row starts in the
		* first boot wave. The slots/locale surfaces mount from a child fiber that
		* waits for those services.
		*/
		const inject = [];
		/**
		* Client plugin body.
		* @param ctx - the client cordis context (slots/locale via child fiber).
		*/
		function apply(ctx) {
			ctx.inject(["slots", "locale"], (uiCtx) => {
				attachLocale(uiCtx.locale);
				uiCtx.effect(() => {
					const offZh = uiCtx.locale.register(LOCALE_NS, "zh", zh);
					const offEn = uiCtx.locale.register(LOCALE_NS, "en", en);
					return () => {
						offZh();
						offEn();
					};
				}, "dsh-audio-input: dictionaries");
				uiCtx.slots.inject("conversation.input.right", () => uiCtx.slots.register({
					name: "conversation.input.right",
					id: "audio-input",
					order: 100,
					inject: (sessionId) => ({ sessionId: String(sessionId ?? "") })
				}, DictationButton));
				uiCtx.slots.inject("conversation.input.dock", () => uiCtx.slots.register({
					name: "conversation.input.dock",
					id: "audio-input",
					order: 100,
					inject: () => ({})
				}, DictationChip));
			});
		}
		//#endregion
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});

//# sourceMappingURL=client.js.map