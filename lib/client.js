/**
 * Browser half of dsh-prompt-enhancer (提示词增强).
 *
 * One control in `conversation.input.right` (the composer's compact tool row,
 * right before the submit action) with three states:
 *
 *   idle   ✨ 增强  — rewrite the current draft through the Host route
 *   busy   spinner — click again to cancel (the draft is left untouched)
 *   done   ↺ 还原  — restore the original draft, one click
 *
 * The draft is read through the standard `useInput` prop and written through
 * `inputActions.setDraft` (the documented whole-draft replace: newlines split
 * paragraphs, the caret lands at the end). The button hides itself while the
 * draft is empty, and a backup retires as soon as the user edits the draft
 * themselves, so "restore" can never swallow typing that came after.
 */
window.__ModuleLoader__.load({
	id: 'dsh-prompt-enhancer',
	factory: (require) => {
		const React = require('react');
		const h = React.createElement;

		const VERSION = '0.2.0';
		const API = '/dsh-prompt-enhancer';
		const MIN_CHARS = 2;
		const TOAST_MS = 9000;

		const LOCALE_NS = 'dsh-prompt-enhancer';
		const DICTS = {
			'zh-CN': {
				enhance: '增强',
				restore: '还原',
				enhancing: '增强中',
				titleIdle: '增强提示词：把草稿改写成更清晰、更具体的提示词',
				titleBusy: '正在增强，点击取消',
				titleDone: '还原为原始草稿',
				titleDisabled: '输入内容后可增强',
				toastUnchanged: '草稿已经足够清晰，未做改动',
				toastFailed: '增强失败',
				toastOffline: '宿主未响应，请稍后再试',
				toastNoAction: '当前输入框不支持写入',
				toastDraftChanged: '草稿已改动，本次增强结果已放弃',
			},
			en: {
				enhance: 'Enhance',
				restore: 'Undo',
				enhancing: 'Enhancing',
				titleIdle: 'Enhance prompt: rewrite the draft into a clearer, more specific prompt',
				titleBusy: 'Enhancing — click to cancel',
				titleDone: 'Restore the original draft',
				titleDisabled: 'Type something to enhance it',
				toastUnchanged: 'The draft is already clear — nothing changed',
				toastFailed: 'Enhance failed',
				toastOffline: 'The host did not answer — try again shortly',
				toastNoAction: 'This composer cannot accept programmatic text',
				toastDraftChanged: 'The draft changed — this enhancement was discarded',
			},
		};

		/** Invisible placeholders the Lexical editor may hold, which trim() keeps. */
		const INVISIBLE = /[\u200b-\u200d\ufeff]/g;
		const normalize = (value) => (typeof value === 'string' ? value.replace(INVISIBLE, '').trim() : '');

		const STYLE = `
.dsh-pe-root{position:relative;display:inline-flex;align-items:center}
.dsh-pe-btn{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 8px;border-radius:999px;
  border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);
  font:inherit;font-size:12px;line-height:1;cursor:pointer;white-space:nowrap;
  transition:background .15s ease,color .15s ease,border-color .15s ease,opacity .15s ease}
.dsh-pe-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.dsh-pe-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dsh-pe-btn:disabled{opacity:.5;cursor:default}
.dsh-pe-btn[data-state="busy"]{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.dsh-pe-btn[data-state="done"]{color:var(--dsw-alias-brand-primary)}
.dsh-pe-btn[data-state="error"]{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.dsh-pe-icon{display:block;width:14px;height:14px;flex:none}
.dsh-pe-spin{animation:dsh-pe-spin 1s linear infinite;transform-origin:50% 50%}
@keyframes dsh-pe-spin{to{transform:rotate(360deg)}}
.dsh-pe-toast{position:fixed;z-index:60;max-width:280px;padding:8px 10px;border-radius:10px;
  background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);
  border:1px solid var(--dsw-alias-border-l2);box-shadow:0 8px 24px rgba(0,0,0,.18);
  font-size:12px;line-height:1.45;cursor:pointer}
.dsh-pe-toast[data-tone="error"]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
@media (max-width:640px){.dsh-pe-label{display:none}}
`;

		const Sparkle = () => h('svg', {
			className: 'dsh-pe-icon', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
		},
		h('path', { d: 'M8 1.6l1.28 3.5a2 2 0 0 0 1.22 1.22L14 7.6l-3.5 1.28a2 2 0 0 0-1.22 1.22L8 13.6l-1.28-3.5a2 2 0 0 0-1.22-1.22L2 7.6l3.5-1.28A2 2 0 0 0 6.72 5.1L8 1.6z', fill: 'currentColor' }),
		h('path', { d: 'M12.6 1.2l.45 1.2 1.2.45-1.2.45-.45 1.2-.45-1.2-1.2-.45 1.2-.45.45-1.2z', fill: 'currentColor', opacity: .7 }));

		const Spinner = () => h('svg', {
			className: 'dsh-pe-icon dsh-pe-spin', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
		},
		h('circle', { cx: 8, cy: 8, r: 6, stroke: 'currentColor', strokeWidth: 2, opacity: .25 }),
		h('path', { d: 'M14 8a6 6 0 0 0-6-6', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }));

		const Undo = () => h('svg', {
			className: 'dsh-pe-icon', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
		},
		h('path', { d: 'M3.2 7.4h6.1a3.4 3.4 0 0 1 0 6.8H6.7', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }),
		h('path', { d: 'M5.7 4.6L2.9 7.4l2.8 2.8', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }));

		/** One mount ping: proves the browser half really rendered, not just registered. */
		let pinged = false;
		function ping() {
			if (pinged) return;
			pinged = true;
			try {
				fetch(`${API}/alive`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ version: VERSION }),
				}).catch(() => {});
			} catch {
				/* diagnostics must never break the control */
			}
		}

		return {
			inject: ['slots'],
			apply(ctx) {
				let t = (key) => DICTS['zh-CN'][key] ?? key;
				try {
					const locale = ctx.get('locale');
					if (locale && typeof locale.register === 'function') {
						for (const [id, dict] of Object.entries(DICTS)) {
							try {
								locale.register(LOCALE_NS, id, dict);
							} catch {
								/* a duplicate namespace keeps the first owner's text */
							}
						}
						if (typeof locale.bind === 'function') {
							const bound = locale.bind(LOCALE_NS);
							t = (key) => bound(key);
						}
					}
				} catch {
					/* the locale service is optional; the built-in text still works */
				}

				const translate = t;

				function PromptEnhancer(props) {
					const { useInput, inputActions, sessionId } = props;
					const draft = normalize(typeof useInput === 'function' ? useInput((state) => state?.draft) : '');
					const phase = typeof useInput === 'function' ? useInput((state) => state?.phase) : 'plain';

					const [status, setStatus] = React.useState('idle');
					const [backup, setBackup] = React.useState(null);
					const busyRef = React.useRef(null);
					const toastTimer = React.useRef(null);
					const toastNodeRef = React.useRef(null);
					const buttonRef = React.useRef(null);
					/** The last draft this component has seen, for the "did the user type while we were busy" guard. */
					const draftRef = React.useRef(draft);
					draftRef.current = draft;
					/**
					 * The write we just made through inputActions.setDraft. The editor
					 * publishes asynchronously, so the draft is briefly still the OLD
					 * text; without this handshake the backup-invalidation effect would
					 * fire on that stale render and kill the undo state instantly.
					 */
					const pendingRef = React.useRef(null);

					/**
					 * The toast lives on document.body, not in the composer row: the
					 * composer is a flex toolbar with clipped/transformed ancestors, and a
					 * message rendered there either wraps the row or gets clipped.
					 */
					const clearToast = React.useCallback(() => {
						if (toastTimer.current !== null) {
							clearTimeout(toastTimer.current);
							toastTimer.current = null;
						}
						const node = toastNodeRef.current;
						toastNodeRef.current = null;
						if (node !== null) node.remove();
					}, []);

					const showToast = React.useCallback((message, tone) => {
						clearToast();
						const node = document.createElement('div');
						node.className = 'dsh-pe-toast';
						node.setAttribute('role', 'status');
						node.addEventListener('click', () => clearToast());
						document.body.appendChild(node);
						toastNodeRef.current = node;
						node.dataset.tone = tone ?? 'info';
						node.textContent = message;
						try {
							const rect = buttonRef.current?.getBoundingClientRect?.();
							if (rect && rect.width > 0) {
								node.style.right = `${Math.max(12, window.innerWidth - rect.right)}px`;
								node.style.bottom = `${Math.max(12, window.innerHeight - rect.top + 8)}px`;
							} else {
								node.style.right = '24px';
								node.style.bottom = '96px';
							}
						} catch {
							node.style.right = '24px';
							node.style.bottom = '96px';
						}
						toastTimer.current = setTimeout(() => clearToast(), TOAST_MS);
					}, [clearToast]);

					// A new session never inherits the previous session's backup or error.
					React.useEffect(() => {
						busyRef.current?.abort?.();
						busyRef.current = null;
						pendingRef.current = null;
						setStatus('idle');
						setBackup(null);
						clearToast();
					}, [sessionId, clearToast]);

					// Editing the enhanced draft yourself retires the backup.
					React.useEffect(() => {
						if (status !== 'done' || backup === null) return;
						const pending = pendingRef.current;
						if (pending !== null && !pending.settled) {
							// The editor has not published the replacement yet.
							if (draft === backup.text) return;
							pending.settled = true;
							if (draft === pending.enhanced) return;
						}
						if (draft !== backup.enhanced) {
							setStatus('idle');
							setBackup(null);
						}
					}, [draft, status, backup]);

					React.useEffect(() => () => {
						busyRef.current?.abort?.();
						if (toastTimer.current !== null) clearTimeout(toastTimer.current);
						const node = toastNodeRef.current;
						toastNodeRef.current = null;
						if (node !== null) node.remove();
					}, []);

					React.useEffect(() => {
						ping();
					}, []);

					const inputMutable = phase !== 'submitting' && phase !== 'adjudicating';
					const canEnhance = draft.length >= MIN_CHARS && inputMutable;
					const canWrite = typeof inputActions?.setDraft === 'function';

					if (status === 'idle' && !canEnhance) return null;

					const run = async () => {
						const controller = new AbortController();
						const sent = draft;
						busyRef.current = controller;
						setStatus('busy');
						clearToast();
						try {
							const response = await fetch(`${API}/enhance`, {
								method: 'POST',
								headers: { 'content-type': 'application/json' },
								body: JSON.stringify({ text: sent, sessionId }),
								signal: controller.signal,
							});
							const payload = await response.json().catch(() => ({}));
							if (controller.signal.aborted) return;
							if (payload?.ok !== true || typeof payload.text !== 'string') {
								throw Object.assign(new Error(payload?.message ?? `HTTP ${response.status}`), { code: payload?.code });
							}
							if (!canWrite) {
								showToast(translate('toastNoAction'), 'error');
								setStatus('idle');
								return;
							}
							if (payload.unchanged === true) {
								showToast(translate('toastUnchanged'), 'info');
								setStatus('idle');
								return;
							}
							// The user kept typing while the rewrite was in flight: applying it
							// now would silently drop that work.
							if (normalize(draftRef.current) !== sent) {
								showToast(translate('toastDraftChanged'), 'info');
								setStatus('idle');
								return;
							}
							pendingRef.current = { enhanced: payload.text, settled: false };
							inputActions.setDraft(payload.text);
							setBackup({ text: sent, enhanced: payload.text });
							setStatus('done');
						} catch (error) {
							if (controller.signal.aborted || error?.name === 'AbortError') {
								setStatus('idle');
								return;
							}
							const message = error?.message ? `${translate('toastFailed')}：${error.message}` : translate('toastOffline');
							showToast(message, 'error');
							setStatus('idle');
						} finally {
							if (busyRef.current === controller) busyRef.current = null;
						}
					};

					const restore = () => {
						if (!canWrite) {
							showToast(translate('toastNoAction'), 'error');
							return;
						}
						pendingRef.current = null;
						inputActions.setDraft(backup?.text ?? '');
						setBackup(null);
						setStatus('idle');
					};

					const onClick = () => {
						if (status === 'busy') {
							busyRef.current?.abort?.();
							busyRef.current = null;
							setStatus('idle');
							return;
						}
						if (status === 'done') {
							restore();
							return;
						}
						void run();
					};

					const state = status;
					const label = status === 'busy' ? translate('enhancing') : status === 'done' ? translate('restore') : translate('enhance');
					const title = status === 'busy' ? translate('titleBusy') : status === 'done' ? translate('titleDone') : translate('titleIdle');
					const disabled = status === 'idle' && !canEnhance;
					const icon = status === 'busy' ? h(Spinner) : status === 'done' ? h(Undo) : h(Sparkle);

					return h(React.Fragment, null,
						h('style', { 'data-plugin-css': 'dsh-prompt-enhancer' }, STYLE),
						h('span', { className: 'dsh-pe-root' },
							h('button', {
								ref: buttonRef,
								type: 'button',
								className: 'dsh-pe-btn',
								'data-dsh-prompt-enhancer': 'button',
								'data-state': state,
								title,
								'aria-label': title,
								disabled,
								onClick,
							}, icon, h('span', { className: 'dsh-pe-label' }, label))));
				}

				ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
					name: 'conversation.input.right',
					id: 'prompt-enhancer',
					order: 5,
				}, PromptEnhancer));
			},
		};
	},
});
