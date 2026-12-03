/**
 * Offline harness for the browser half of dsh-prompt-enhancer.
 *
 * Runs the REAL lib/client.js inside jsdom with real React 18, a fake slot
 * context, a fake InputState store and a fake fetch, then drives every state
 * transition the button has:
 *
 *   hidden → idle → busy → done → restore
 *   hidden → idle → busy → cancel
 *   done → (user edits) → backup retired
 *   error / unchanged → idle + toast
 */
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';

const CLIENT_PATH = process.argv[2]
	?? 'F:/2 工具/12-DeepSeek-Harness-插件/plugins/dsh-prompt-enhancer-dev/lib/client.js';

const results = [];
function check(name, ok, detail = '') {
	results.push({ name, ok, detail });
	if (!ok) console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
	else console.log(`ok    ${name}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── jsdom ────────────────────────────────────────────────────────────────────
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
	url: 'http://127.0.0.1:30401/',
	pretendToBeVisual: true,
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.MouseEvent = dom.window.MouseEvent;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// ── fake InputState store ────────────────────────────────────────────────────
const store = {
	state: { draft: '', phase: 'plain', draftRev: 0 },
	listeners: new Set(),
	set(patch, delayMs = 0) {
		const apply = () => {
			store.state = { ...store.state, ...patch, draftRev: store.state.draftRev + 1 };
			for (const listener of store.listeners) listener();
		};
		if (delayMs > 0) setTimeout(apply, delayMs);
		else apply();
	},
	subscribe(listener) {
		store.listeners.add(listener);
		return () => store.listeners.delete(listener);
	},
};
function useInput(selector) {
	return React.useSyncExternalStore(
		store.subscribe,
		() => selector(store.state),
		() => selector(store.state),
	);
}

// The real setDraft publishes asynchronously (the editor commits, then the
// store publishes), which is exactly the window the report handshake covers.
const inputActions = {
	async setDraft(text) {
		store.set({ draft: text }, 25);
	},
};

// ── fake locale (registers the plugin's dictionaries, binds zh-CN) ───────────
const localeDicts = new Map();
const fakeLocale = {
	register(ns, id, dict) {
		localeDicts.set(`${ns}:${id}`, dict);
		return () => {};
	},
	bind(ns) {
		return (key) => localeDicts.get(`${ns}:zh-CN`)?.[key] ?? key;
	},
};

// ── fake fetch ───────────────────────────────────────────────────────────────
let fetchMode = 'ok';         // ok | error | unchanged
let fetchDelay = 60;
let enhancedText = '检查当前工作区里的报表文件，逐项核对表内加总与跨表勾稽，列出异常数字与原因。';
const fetchCalls = [];
let abortCount = 0;

globalThis.fetch = (url, init = {}) => new Promise((resolve, reject) => {
	fetchCalls.push({ url, body: init.body });
	const payload = fetchMode === 'error'
		? { ok: false, code: 'timeout', message: '超过 60 秒仍未完成' }
		: fetchMode === 'unchanged'
			? { ok: true, unchanged: true, text: JSON.parse(init.body).text }
			: { ok: true, unchanged: false, text: enhancedText };
	const timer = setTimeout(() => {
		resolve({ ok: true, status: 200, json: async () => payload });
	}, fetchDelay);
	if (init.signal !== undefined) {
		init.signal.addEventListener('abort', () => {
			abortCount += 1;
			clearTimeout(timer);
			const error = new Error('aborted');
			error.name = 'AbortError';
			reject(error);
		}, { once: true });
	}
});

// ── load the real client half ────────────────────────────────────────────────
let captured = null;
globalThis.window.__ModuleLoader__ = { load: (mod) => { captured = mod; } };
new Function(fs.readFileSync(CLIENT_PATH, 'utf8'))();

check('client module loads and registers its id', captured?.id === 'dsh-prompt-enhancer', String(captured?.id));

const client = captured.factory((name) => {
	if (name === 'react') return React;
	throw new Error(`unexpected require(${name})`);
});

let Component = null;
const registered = [];
const fakeCtx = {
	get: (name) => (name === 'locale' ? fakeLocale : undefined),
	slots: {
		inject(name, callback) { registered.push(name); callback(); return () => {}; },
		register(options, component) {
			registered.push(`${options.name}#${options.id}@${options.order}`);
			Component = component;
			return () => {};
		},
	},
};
client.apply(fakeCtx);

check('injects into conversation.input.right', registered.includes('conversation.input.right'));
check('registers id prompt-enhancer with order 5', registered.includes('conversation.input.right#prompt-enhancer@5'));
check('locale registered for zh-CN and en', localeDicts.has('dsh-prompt-enhancer:zh-CN') && localeDicts.has('dsh-prompt-enhancer:en'));

// ── render ───────────────────────────────────────────────────────────────────
const container = document.getElementById('root');
const root = createRoot(container);
await act(async () => {
	root.render(React.createElement(Component, { useInput, inputActions, sessionId: 'session-1' }));
});

const button = () => container.querySelector('[data-dsh-prompt-enhancer="button"]');
const toastNode = () => document.querySelector('.dsh-pe-toast');
const click = async (node) => {
	await act(async () => {
		node.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
		await sleep(0);
	});
};
const setDraftByUser = async (text) => {
	await act(async () => { store.set({ draft: text }, 5); await sleep(20); });
};

// 1. empty draft hides the control
check('hidden while the draft is empty', button() === null);

// 2. typing reveals it
await setDraftByUser('帮我看看那个报表哪里不对');
check('appears once the draft has text', button() !== null);
check('idle state and 增强 label', button()?.dataset.state === 'idle' && button()?.textContent.includes('增强'));

// 3. click → busy → done
await click(button());
check('busy while the request is in flight', button()?.dataset.state === 'busy', String(button()?.dataset.state));
check('busy label says 增强中', button()?.textContent.includes('增强中'));
await act(async () => { await sleep(fetchDelay + 60); });
const enhanceCalls = fetchCalls.filter((call) => call.url.includes('/enhance'));
const aliveCalls = fetchCalls.filter((call) => call.url.includes('/alive'));
check('mount pings the host alive route', aliveCalls.length === 1 && JSON.parse(aliveCalls[0].body).version === '0.1.0');
check('fetch posted the draft', enhanceCalls.length === 1 && JSON.parse(enhanceCalls[0].body).text === '帮我看看那个报表哪里不对', JSON.stringify(enhanceCalls.map((c) => c.url)));
check('done state after a successful rewrite', button()?.dataset.state === 'done', String(button()?.dataset.state));
check('done label says 还原', button()?.textContent.includes('还原'));
check('draft replaced with the rewrite', store.state.draft === enhancedText, store.state.draft);

// 4. restore puts the original back
await click(button());
await act(async () => { await sleep(40); });
check('restore returns the original draft', store.state.draft === '帮我看看那个报表哪里不对', store.state.draft);
check('back to idle after restore', button()?.dataset.state === 'idle');

// 5. cancel: click twice while busy
enhancedText = '检查工作区中的报表文件并逐项核对勾稽关系。';
await click(button());
await click(button());
await act(async () => { await sleep(40); });
check('cancel aborts the request', abortCount >= 1, String(abortCount));
check('cancel leaves state idle', button()?.dataset.state === 'idle');
check('cancel leaves the draft untouched', store.state.draft === '帮我看看那个报表哪里不对', store.state.draft);

// 6. editing the enhanced draft retires the backup
await act(async () => { await sleep(20); });
await click(button());
await act(async () => { await sleep(fetchDelay + 60); });
check('rewrite applied again', store.state.draft === enhancedText, store.state.draft);
await setDraftByUser(`${enhancedText}（我自己又加了一句）`);
await act(async () => { await sleep(40); });
check('manual edit retires the backup', button()?.dataset.state === 'idle' && store.state.draft.endsWith('（我自己又加了一句）'), String(button()?.dataset.state));

// 7. a failed call reports a toast and stays idle
fetchMode = 'error';
await click(button());
await act(async () => { await sleep(fetchDelay + 60); });
check('error returns to idle', button()?.dataset.state === 'idle', String(button()?.dataset.state));
check('error toast is shown', toastNode() !== null && toastNode().textContent.includes('增强失败'), toastNode()?.textContent ?? 'none');
check('error keeps the draft', store.state.draft.endsWith('（我自己又加了一句）'), store.state.draft);

// 8. unchanged answer explains itself instead of pretending to rewrite
fetchMode = 'unchanged';
await click(toastNode() ?? button());
await act(async () => { await sleep(fetchDelay + 60); });
await click(button());
await act(async () => { await sleep(fetchDelay + 60); });
check('unchanged keeps idle and shows the notice', button()?.dataset.state === 'idle' && (toastNode()?.textContent ?? '').includes('已经足够清晰'), toastNode()?.textContent ?? 'none');

// 9. busy phases hide the action (but an applied rewrite stays restorable)
store.set({ phase: 'submitting' });
await act(async () => { await sleep(10); });
check('hidden while the composer is submitting', button() === null);
store.set({ phase: 'plain' });
await act(async () => { await sleep(10); });

const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
await act(async () => { root.unmount(); });
if (failed.length > 0) process.exitCode = 1;
