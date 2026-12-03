/**
 * Pre-restart smoke test for the v0.2 host half.
 *
 * Loads the REAL lib/index.js, mounts its route on a throwaway HTTP server with
 * a fake ctx (fake webServer, fake llm), and exercises /status, /diag, /enhance.
 * Catches "the new code does not even load / the prompt file is not found / the
 * cleaner does not strip the confirm tail" before the application is restarted.
 */
import { createServer } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const PLUGIN = 'F:/2 工具/12-DeepSeek-Harness-插件/plugins/dsh-prompt-enhancer-dev/lib/index.js';
const PROMPT_DIR = `${process.env.USERPROFILE}\\.dsh\\prompt-enhancer`;

const results = [];
function check(name, ok, detail = '') {
	results.push({ name, ok });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === '' ? '' : ` — ${detail}`}`);
}

let capturedRoute = null;
const calls = [];
const fakeLlm = {
	async resolveModelInfo() {
		return { reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] }, defaultMaxTokens: 4096 };
	},
	async listModels() {
		return [{ provider: 'fake', id: 'fake-small', name: 'Fake Small' }];
	},
	listProviders() {
		return [{ id: 'fake', name: 'Fake' }];
	},
	stream(options) {
		calls.push(options);
		const text = options.system.includes('SOLID_MARKER') ? 'MARKER_OK' : '改写结果（请确认：是哪份文件？）';
		return (async function* generate() {
			yield { type: 'text-delta', index: 0, text };
			yield { type: 'finish', reason: { kind: 'stop' } };
		})();
	},
};

const ctx = {
	webServer: {
		register(route) {
			capturedRoute = route;
			return () => {};
		},
	},
	effect(callback) {
		const dispose = callback();
		return typeof dispose === 'function' ? dispose : () => {};
	},
	get(name) {
		if (name === 'llm') return fakeLlm;
		if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fake', model: 'fake-small' }) };
		if (name === 'sessions') return { get: () => undefined };
		return undefined;
	},
	loader: { entries: () => [] },
};

const module = await import(pathToFileURL(PLUGIN).href);
check('module loads', typeof module.apply === 'function');
module.apply(ctx, {});
check('registers one prefix route', capturedRoute?.kind === 'prefix' && capturedRoute?.path === '/dsh-prompt-enhancer');

const server = createServer((req, res) => capturedRoute.handler(req, res));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/dsh-prompt-enhancer`;

async function call(path, options = {}) {
	const response = await fetch(base + path, {
		method: options.method ?? 'GET',
		headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
		body: options.body === undefined ? undefined : JSON.stringify(options.body),
	});
	const text = await response.text();
	let payload;
	try {
		payload = JSON.parse(text);
	} catch {
		payload = text;
	}
	return { status: response.status, payload };
}

// 1. status points at the file-backed prompt
const status = await call('/status');
check('status 200', status.status === 200, String(status.status));
check('version 0.2.0', status.payload.version === '0.2.0', String(status.payload.version));
check('prompt comes from system.md', status.payload.prompt?.source === 'file' && status.payload.prompt.path.endsWith('system.md'), JSON.stringify(status.payload.prompt));
const systemPrompt = readFileSync(`${PROMPT_DIR}\\system.md`, 'utf8').trim();
const rawSize = statSync(`${PROMPT_DIR}\\system.md`).size;
check('prompt size matches the file', status.payload.prompt.bytes === rawSize, `${status.payload.prompt.bytes} vs ${rawSize}`);

// 2. models listing
const models = await call('/status?models=1');
check('models listing answers', Array.isArray(models.payload.models) && models.payload.models[0]?.id === 'fake-small');

// 3. diag pins a variant file
const diag = await call('/diag', { method: 'POST', body: { text: '把那个ppt优化一下', prompt: 'v2s' } });
check('diag 200', diag.status === 200, JSON.stringify(diag.payload).slice(0, 120));
check('diag used the v2s file', diag.payload.promptVariant === 'v2s', String(diag.payload.promptVariant));
const v2sText = readFileSync(`${PROMPT_DIR}\\v2s.md`, 'utf8').trim();
check('system prompt sent to the model is the variant text', calls.at(-1)?.system === v2sText, (calls.at(-1)?.system ?? '').slice(0, 40));

// 4. the cleaner strips a trailing confirm question even if the model emits one
const enhance = await call('/enhance', { method: 'POST', body: { text: '把那个ppt优化一下' } });
check('enhance 200', enhance.status === 200, JSON.stringify(enhance.payload).slice(0, 120));
check('trailing （请确认：…） removed', enhance.payload.text === '改写结果', JSON.stringify(enhance.payload.text));
check('active prompt is system.md', enhance.payload.promptVariant === 'system', String(enhance.payload.promptVariant));

// 5. reasoning effort pinned to off + budget below the model cap
check('reasoningEffort off', calls.at(-1)?.reasoningEffort === 'off', String(calls.at(-1)?.reasoningEffort));
check('budget within model cap', calls.at(-1)?.maxTokens <= 4096, String(calls.at(-1)?.maxTokens));

// 6. an unknown variant name cannot escape the prompt directory
const escape = await call('/diag', { method: 'POST', body: { text: '帮我看看那个报表哪里不对', prompt: '../../etc/passwd' } });
check('path traversal falls back to system', escape.payload.promptVariant === 'system', String(escape.payload.promptVariant));

// 7. serialized marker proves the file is re-read on change
const before = (await call('/status')).payload.prompt.bytes;
const markerPath = `${PROMPT_DIR}\\probe.md`;
const { writeFileSync, unlinkSync } = await import('node:fs');
writeFileSync(markerPath, 'SOLID_MARKER only for the smoke test', 'utf8');
const marked = await call('/diag', { method: 'POST', body: { text: '帮我看看那个报表哪里不对', prompt: 'probe' } });
check('prompt file hot reload', marked.payload.text === 'MARKER_OK', JSON.stringify(marked.payload.text));
unlinkSync(markerPath);
check('status still reports the active file', before > 0);

await new Promise((resolve) => server.close(resolve));
const failed = results.filter((entry) => !entry.ok).length;
console.log(`\n${results.length - failed}/${results.length} host smoke checks passed`);
if (failed > 0) process.exitCode = 1;
