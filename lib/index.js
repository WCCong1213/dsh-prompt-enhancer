/**
 * Host half of dsh-prompt-enhancer (提示词增强).
 *
 * The browser half owns the composer button; this half owns everything the
 * browser cannot do safely or cheaply:
 *
 *   POST /dsh-prompt-enhancer/enhance  — rewrite one draft into a clearer prompt
 *   POST /dsh-prompt-enhancer/diag     — same call with a prompt variant / model override
 *   GET  /dsh-prompt-enhancer/status   — diagnostics (model route, prompt in use, last run)
 *   POST /dsh-prompt-enhancer/alive    — the browser half's mount ping
 *
 * The rewrite is an INDEPENDENT model call: it is not a session turn, it never
 * writes to the session log, and it never reads conversation history — only the
 * system prompt plus the current draft (the same contract WorkBuddy's
 * EnhancePrompt uses).
 *
 * The system prompt is a FILE (`<dsh home>/prompt-enhancer/system.md`), read on
 * demand and cached by mtime. Editing the prompt therefore takes effect on the
 * next click — no restart — which is what makes prompt tuning practical.
 */
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const inject = ['webServer'];

const VERSION = '0.2.0';
const ROUTE_ROOT = '/dsh-prompt-enhancer';
const CLIENT_ID = 'dsh-prompt-enhancer';

/** The Desktop renderer runs on this protocol and forwards requests to the Host. */
const DESKTOP_ORIGIN = 'dsh-app://app';
/** Hard ceilings so one click can never stream a whole book. */
const MAX_INPUT_CHARS = 12000;
const MIN_INPUT_CHARS = 2;
const BODY_MAX_BYTES = 64 * 1024;

const DEFAULT_CONFIG = {
	/** Pin the rewrite to one route; empty means "follow the session, then the default model". */
	provider: '',
	model: '',
	/** Whole-call budget in milliseconds. */
	timeoutMs: 60000,
	/** Upper bound for the output budget; the effective value also follows model metadata. */
	maxTokens: 8192,
	/** Extra instruction appended to the system prompt, for team conventions. */
	extraInstruction: '',
	/** Directory holding system.md and any A/B variants; empty uses <dsh home>/prompt-enhancer. */
	promptDir: '',
};

/**
 * The rewrite contract, adapted from the WorkBuddy EnhancePrompt design:
 * a two-layer prompt whose first rule is a language lock, plus worked examples
 * that suppress "let me explain how you should word it" meta answers.
 */
const LEGACY_PROMPT_V1 = `你是一名资深提示词工程专家，服务的对象是一个能读写文件、执行命令、联网检索的工作型 AI 助手（DeepSeek Harness）。
用户会把还没发出去的草稿交给你。你的唯一任务：把草稿改写成一条更清晰、更具体、可以直接执行的提示词。

改写规则（优先级从高到低）：
1. 语言锁定：输出的语言必须与草稿语言完全一致。草稿是中文就输出中文，草稿是英文就输出英文。不得附带任何关于"应该用什么语言回复"的说明。
2. 忠于原意：保留用户给出的全部意图、事实、数字、日期、路径、专有名词和约束条件。不得新增用户没提供的事实，不得删除关键限定。
3. 补全执行要素：目标是什么、作用范围（对象/文件/目录/系统）、交付物形式、验收标准、必要的边界与禁止项。只补充必然成立的常识性要素；确实缺失又影响执行的信息，用一句很短的括号追问标出，例如（请确认：范围是全部工作区还是仅 src 目录？），不要编造。
4. 直接可执行：用祈使句写"要做什么"，不要写成教程、不要解释方法步骤、不要输出代码、不要自问自答。
5. 不回答问题：草稿里若有疑问，把疑问改得更精确，而不是替用户作答。
6. 压缩冗余：删掉口语填充词、重复表达和情绪化措辞；多项要求用简洁的分行或短横线列表。
7. 长度控制：一般不超过原文的 3 倍且不超过 800 字符；原文本身已超过 800 字符时，只做结构化整理，不得扩写。
8. 已经足够好就少改：草稿若已清晰完整，只做最小幅度的措辞整理，不要为了改而改。
9. 只输出改写结果：不要前言、不要解释、不要"改写后："之类的标签、不要引号包裹、不要 Markdown 代码块围栏。

示例一
草稿：帮我看看那个报表哪里不对
改写：检查当前工作区里的财务报表文件，逐项核对表内加总、跨表勾稽和上下期一致性，列出每一处不平或异常的数字、位置与可能原因，并给出修改建议。

示例二
草稿：这个脚本跑不起来 帮我修一下
改写：运行工作区中的脚本，复现报错并贴出完整错误信息；定位根因后直接修复代码，保持原有功能与接口不变，最后重新运行验证通过并说明改动点。`;

/**
 * Built-in fallback prompt (v2).
 *
 * v1 was rejected on three concrete defects, each now a hard rule:
 *   - a bracketed "（请确认：…）" question appended to the rewritten prompt,
 *     which the user had to delete by hand every time;
 *   - self-assigned delivery instructions the user never asked for
 *     ("完成后说明改动点");
 *   - generic best-practice laundry lists (font sizes, alignment, colour) that
 *     turned a vague draft into a template nobody wrote.
 * Structure now follows the draft instead of always expanding.
 */
const BUILTIN_PROMPT = `你是一名提示词改写员，不是助手。用户把还没发出去的草稿交给你，你只做一件事：把它改写成一条更准确、更可执行的提示词，然后交回去。

硬性规则（违反任何一条都算失败）：
1. 语言锁定：草稿用什么语言，输出就用什么语言，不附带任何关于语言的说明。
2. 不提问、不求补充：正文里不要出现「请确认：…」「（待补充）」「需要你告诉我…」这类话。信息不足就用中性的通用说法带过（例如"工作区里的相关文件"），让用户自己补。
3. 不加元指令：不要写「完成后说明改动点」「失败时报告原因」这类关于怎么交付、怎么汇报的话；不要前言、不要"改写说明"、不要引号或代码块。
4. 不编细节：只写用户提到的、或这件事必然包含的内容。列举具体项时最多 2 项，多一项就是编造。模糊需求不许自动升级成"最佳实践清单"（字体字号、对齐、留白、配色这类一律不要）。
5. 保住原话：路径、数字、名称、时间、限制和否定条件必须原样保留；用户的口气不要改成公文腔。
6. 不回答问题、不替用户做决定：草稿里的疑问要改写得更精确，而不是回答它。

长度与结构跟着草稿走：
- 一句话的模糊草稿：输出 1 段，不超过 120 字；只做三件事——把含糊的动作说清、点明对象、写清要交出什么结果。
- 两三个要求的草稿：2–4 行短横线分点，不超过 300 字。
- 已经很长的草稿：只整理结构和去重，不扩写，长度不超过原文。
- 草稿已经清楚：原样返回，最多改几个词。

只输出改写后的提示词本身。

示例一（模糊短句 → 精炼）
草稿：帮我看看那个报表哪里不对
改写：检查工作区里的报表文件，指出不对的地方：哪些数字不平、哪几处前后对不上，并给出行号和原因。

示例二（模糊需求 → 不要堆模板）
草稿：把那个ppt优化一下
改写：优化工作区里的 PPT：让论点和层级更清楚，页面不挤、重点突出；原有事实和数据不要动。

示例三（多要求 → 分点）
草稿：这个脚本跑不起来 帮我修一下 参数别动
改写：
- 运行脚本，复现报错并保留完整错误信息
- 找出根因后修改代码，原有功能和调用参数保持不变
- 改完重新运行，确认脚本能正常跑完

示例四（英文草稿仍用英文）
草稿：make the export faster
改写：Profile the export path and cut its runtime: find the slowest step, fix it without changing the output format, then re-run the export and confirm the output is identical.`;

// ── system prompt: file-backed, hot reloaded ─────────────────────────────────

function promptDirOf(config) {
	if (typeof config.promptDir === 'string' && config.promptDir !== '') return config.promptDir;
	const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
		? process.env.DSH_HOME
		: join(homedir(), '.dsh');
	return join(home, 'prompt-enhancer');
}

const promptCache = new Map();

/** Read one prompt file, cached by mtime+size so a click always sees the latest edit. */
function readPromptFile(path) {
	try {
		const stat = statSync(path);
		const cached = promptCache.get(path);
		if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
		const text = readFileSync(path, 'utf8').trim();
		if (text === '') return undefined;
		const fresh = { text, mtimeMs: stat.mtimeMs, size: stat.size };
		promptCache.set(path, fresh);
		return fresh;
	} catch {
		return undefined;
	}
}

/**
 * Resolve the system prompt for one call.
 * `system` is the active file; a variant name is only reachable from the diag
 * route, so a client can never pick an arbitrary path.
 */
function resolvePrompt(config, variant) {
	const dir = promptDirOf(config);
	const name = typeof variant === 'string' && /^[a-z0-9_-]{1,32}$/i.test(variant) ? variant : 'system';
	const path = join(dir, `${name}.md`);
	const file = readPromptFile(path);
	if (file !== undefined) {
		return { text: file.text, source: 'file', path, bytes: file.size, variant: name };
	}
	if (name === 'v1') {
		return {
			text: LEGACY_PROMPT_V1,
			source: 'builtin',
			path,
			bytes: Buffer.byteLength(LEGACY_PROMPT_V1, 'utf8'),
			variant: 'v1',
		};
	}
	return {
		text: BUILTIN_PROMPT,
		source: 'builtin',
		path,
		bytes: Buffer.byteLength(BUILTIN_PROMPT, 'utf8'),
		variant: 'builtin',
	};
}

// ── small helpers ────────────────────────────────────────────────────────────

function appError(code, message) {
	const error = new Error(message);
	error.code = code;
	return error;
}

function header(headers, name) {
	const value = headers[name];
	return typeof value === 'string' ? value : undefined;
}

function authority(value) {
	try {
		return new URL(`http://${value}`);
	} catch {
		return undefined;
	}
}

function canonicalAuthority(raw, parsed) {
	const port = parsed.port !== '' ? parsed.port : new URL(`https://${raw}`).port;
	return port === '' ? parsed.hostname : `${parsed.hostname}:${port}`;
}

function isLoopback(hostname) {
	const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
	return host === 'localhost' || host === '::1' || host === '127.0.0.1' || host.startsWith('127.');
}

/** Loopback-only + same-origin trust fence, plus the Desktop protocol origin. */
function trustedRequest(req, trustedHosts) {
	const host = header(req.headers, 'host');
	if (host === undefined) return false;
	const parsedHost = authority(host);
	if (parsedHost === undefined) return false;
	const listed = trustedHosts.some((entry) => {
		const parsed = authority(entry);
		if (parsed === undefined) return false;
		return canonicalAuthority(entry, parsed) === parsed.hostname
			? parsed.hostname === parsedHost.hostname
			: parsed.host === parsedHost.host;
	});
	if (!isLoopback(parsedHost.hostname) && !listed) return false;
	if (header(req.headers, 'sec-fetch-site') === 'cross-site') return false;
	const origin = header(req.headers, 'origin');
	if (origin === undefined) return true;
	if (origin === DESKTOP_ORIGIN) return true;
	try {
		return new URL(origin).host === parsedHost.host;
	} catch {
		return false;
	}
}

/** Read the Host's own trusted-host list so a custom bind address keeps working. */
function sourceTrustedHosts(ctx) {
	for (const entry of ctx.loader?.entries?.() ?? []) {
		if (entry.options.name !== '@deepseek-ai/dsh-client-connection') continue;
		const value = entry.fiber?.config?.trustedHosts;
		if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value;
	}
	return [];
}

function json(res, status, body, origin) {
	res.statusCode = status;
	res.setHeader('content-type', 'application/json; charset=utf-8');
	res.setHeader('cache-control', 'no-store');
	if (typeof origin === 'string' && origin !== '') {
		res.setHeader('access-control-allow-origin', origin);
		res.setHeader('vary', 'origin');
	}
	res.end(JSON.stringify(body));
}

function readJson(req, maxBytes = BODY_MAX_BYTES) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on('data', (chunk) => {
			size += chunk.length;
			if (size > maxBytes) {
				reject(appError('bad_request', `请求体超过 ${maxBytes} 字节`));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => {
			try {
				const raw = Buffer.concat(chunks).toString('utf8').trim();
				resolve(raw === '' ? {} : JSON.parse(raw));
			} catch {
				reject(appError('bad_request', '请求体不是合法 JSON'));
			}
		});
		req.on('error', (cause) => reject(appError('bad_request', cause?.message ?? '读取请求体失败')));
	});
}

function withTimeout(promise, ms, code = 'timeout') {
	let timer;
	return Promise.race([
		promise,
		new Promise((_, reject) => {
			timer = setTimeout(() => reject(appError(code, `超过 ${ms}ms 未完成`)), ms);
			if (typeof timer.unref === 'function') timer.unref();
		}),
	]).finally(() => clearTimeout(timer));
}

// ── model route ──────────────────────────────────────────────────────────────

/**
 * A model pin written as `model.json` next to the prompt files.
 *
 * The same reason the prompt is a file: trying a different model for this one
 * call should not cost an application restart. Deleting the file restores the
 * normal chain.
 */
function readRoutePin(config) {
	const path = join(promptDirOf(config), 'model.json');
	const file = readPromptFile(path);
	if (file === undefined) return undefined;
	try {
		const parsed = JSON.parse(file.text);
		if (typeof parsed?.provider === 'string' && parsed.provider !== ''
			&& typeof parsed?.model === 'string' && parsed.model !== '') {
			return { provider: parsed.provider, model: parsed.model, source: 'pin' };
		}
	} catch {
		/* a malformed pin is ignored rather than failing the click */
	}
	return undefined;
}

/**
 * Resolve which model performs the rewrite.
 * 1. `model.json` next to the prompt files (experiments, no restart)
 * 2. an explicit plugin config pin
 * 3. the session's own current route (so the button honours the composer's model)
 * 4. the profile's default model selection
 */
function selectRoute(ctx, config, sessionId) {
	const pinned = readRoutePin(config);
	if (pinned !== undefined) return pinned;
	if (typeof config.provider === 'string' && config.provider !== ''
		&& typeof config.model === 'string' && config.model !== '') {
		return { provider: config.provider, model: config.model, source: 'config' };
	}
	try {
		const session = typeof sessionId === 'string' && sessionId !== ''
			? ctx.get('sessions')?.get?.(sessionId)
			: undefined;
		const context = session?.requestContext?.();
		if (context && typeof context.provider === 'string' && typeof context.model === 'string') {
			return { provider: context.provider, model: context.model, source: 'session' };
		}
	} catch {
		/* the session may have no request header yet — fall through */
	}
	try {
		const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
		if (selection && typeof selection.provider === 'string' && typeof selection.model === 'string') {
			return { provider: selection.provider, model: selection.model, source: 'default' };
		}
	} catch {
		/* no default-model service in this composition */
	}
	return { provider: '', model: '', source: 'none' };
}

/**
 * Pick the output budget from the model's own metadata.
 *
 * A thinking model spends tokens on reasoning BEFORE any visible text: a fixed
 * small budget would be eaten whole and the call would fail as `truncated` with
 * nothing to show. So: disable thinking when the model advertises an `off`
 * effort, otherwise give it a large budget, and never exceed the model's own
 * default cap.
 */
async function chooseControls(llm, route, config) {
	const ceiling = Number.isFinite(config.maxTokens) && config.maxTokens > 0 ? config.maxTokens : 8192;
	let controls = { maxTokens: Math.min(2048, ceiling) };
	try {
		const info = await withTimeout(llm.resolveModelInfo(route.provider, route.model), 1500, 'model_info_timeout');
		const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : [];
		const canDisable = efforts.some((effort) => effort?.id === 'off');
		const thinkingOnly = efforts.length > 0 && !canDisable;
		if (canDisable) controls = { ...controls, reasoningEffort: 'off' };
		const budget = thinkingOnly ? Math.min(8192, ceiling) : Math.min(2048, ceiling);
		const cap = typeof info?.defaultMaxTokens === 'number' && info.defaultMaxTokens > 0
			? Math.min(budget, info.defaultMaxTokens)
			: budget;
		controls = { ...controls, maxTokens: Math.max(256, cap) };
	} catch {
		/* metadata unavailable: keep the conservative budget */
	}
	return controls;
}

// ── the model call ───────────────────────────────────────────────────────────

async function callModel(llm, route, controls, draft, signal) {
	const options = {
		provider: route.provider,
		model: route.model,
		system: controls.system,
		messages: [{
			role: 'user',
			content: [{ type: 'text', text: `<draft>\n${draft}\n</draft>\n\n只输出改写后的提示词本身。` }],
		}],
		maxTokens: controls.maxTokens,
		signal,
	};
	if (controls.reasoningEffort !== undefined) options.reasoningEffort = controls.reasoningEffort;

	let text = '';
	let finish;
	let usage;
	for await (const chunk of llm.stream(options)) {
		if (signal.aborted) throw appError('cancelled', '已取消');
		if (chunk.type === 'text-delta') text += chunk.text;
		else if (chunk.type === 'usage') usage = chunk.usage;
		else if (chunk.type === 'finish') finish = chunk.reason;
	}

	if (finish?.kind === 'error') {
		throw appError('llm_error', finish.failure?.message ?? '模型调用失败');
	}
	if (finish?.kind === 'aborted') {
		throw appError(signal.aborted ? 'timeout' : 'aborted', finish.failure?.message ?? '模型调用被中断');
	}
	if (finish?.kind === 'max-tokens') {
		throw appError('truncated', '输出被截断（推理占满了预算）');
	}
	return { text, usage };
}

/** Strip the wrappers models like to add around a rewritten prompt. */
function cleanResult(raw) {
	let text = typeof raw === 'string' ? raw.trim() : '';
	const fenced = /^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?```$/.exec(text);
	if (fenced !== null) text = fenced[1].trim();
	text = text.replace(/^(改写后(的)?提示词|优化后(的)?提示词|增强后(的)?提示词|改写结果|提示词|enhanced prompt|rewritten prompt)\s*[:：]\s*/i, '');
	text = text.replace(/^["'“”「」『』]+/, '').replace(/["'“”「」『』]+$/, '');
	// Safety net for the v1 defect: a trailing "（请确认：…）" question the user
	// would otherwise have to delete by hand. The prompt forbids it; this catches
	// a model that ignores the instruction.
	text = text.replace(/[（(]\s*(请确认|待确认|需要确认|confirm|to confirm|please confirm)[^）)]{0,160}[）)]\s*$/i, '');
	text = text.replace(/\n{3,}/g, '\n\n').trim();
	return text;
}

function normalizeDraft(value) {
	if (typeof value !== 'string') return '';
	// The composer's editor may hold invisible placeholders that trim() keeps.
	return value.replace(/[\u200b-\u200d\ufeff]/g, '').trim();
}

/** Rewrite one draft; returns the text plus the route and prompt that produced it. */
async function enhance(ctx, config, rawText, sessionId, options = {}) {
	const draft = normalizeDraft(rawText);
	if (draft.length < MIN_INPUT_CHARS) throw appError('empty', '草稿太短，没有可增强的内容');
	if (draft.length > MAX_INPUT_CHARS) throw appError('too_long', `草稿超过 ${MAX_INPUT_CHARS} 字符，请先精简`);

	const llm = ctx.get('llm');
	if (!llm || typeof llm.stream !== 'function') throw appError('llm_unavailable', '当前 profile 没有可用的模型服务');

	const route = options.route ?? selectRoute(ctx, config, sessionId);
	if (route.provider === '' || route.model === '') throw appError('no_route', '没有找到可用的模型，请先在输入框选择模型');

	const prompt = resolvePrompt(config, options.variant);
	const controls = await chooseControls(llm, route, config);
	const extra = typeof config.extraInstruction === 'string' ? config.extraInstruction.trim() : '';
	controls.system = extra === '' ? prompt.text : `${prompt.text}\n\n${extra}`;

	const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_CONFIG.timeoutMs;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	if (typeof timer.unref === 'function') timer.unref();

	const startedAt = Date.now();
	try {
		let attempt;
		try {
			attempt = await callModel(llm, route, controls, draft, controller.signal);
		} catch (error) {
			// One bounded retry only for a truncated answer: the budget was the
			// problem, not the request, so re-sending is worth the wait.
			if (error?.code !== 'truncated') throw error;
			const retryBudget = Math.min(32768, Math.max(controls.maxTokens * 2, 8192));
			attempt = await callModel(llm, route, { ...controls, maxTokens: retryBudget }, draft, controller.signal);
		}

		const text = cleanResult(attempt.text);
		if (text === '') throw appError('empty_result', '模型没有返回可用内容');
		return {
			text,
			unchanged: text === draft,
			provider: route.provider,
			model: route.model,
			routeSource: route.source,
			promptVariant: prompt.variant,
			promptSource: prompt.source,
			elapsedMs: Date.now() - startedAt,
			usage: attempt.usage,
		};
	} catch (error) {
		if (controller.signal.aborted && (error?.code === undefined || error?.code === 'aborted' || error?.code === 'cancelled')) {
			throw appError('timeout', `超过 ${Math.round(timeoutMs / 1000)} 秒仍未完成`);
		}
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

// ── plugin ───────────────────────────────────────────────────────────────────

export function apply(ctx, rawConfig = {}) {
	const config = { ...DEFAULT_CONFIG, ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}) };
	const state = {
		alive: { lastPing: 0, count: 0, version: '' },
		lastRun: null,
	};

	ctx.effect(() => ctx.webServer.register({
		kind: 'prefix',
		path: ROUTE_ROOT,
		handler: async (req, res) => {
			const origin = header(req.headers, 'origin');
			const allowedOrigin = origin === DESKTOP_ORIGIN ? origin : undefined;

			if (!trustedRequest(req, sourceTrustedHosts(ctx))) {
				json(res, 403, { ok: false, code: 'forbidden', message: '请求未通过 Host/Origin 信任校验' }, allowedOrigin);
				return;
			}

			if (req.method === 'OPTIONS') {
				res.statusCode = 204;
				res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
				res.setHeader('access-control-allow-headers', 'content-type');
				if (allowedOrigin !== undefined) res.setHeader('access-control-allow-origin', allowedOrigin);
				res.end();
				return;
			}

			const path = (req.url ?? '/').split('?')[0];
			const action = path.slice(ROUTE_ROOT.length).replace(/\/+$/, '');

			try {
				if (action === '/status' && req.method === 'GET') {
					const llm = ctx.get('llm');
					const route = selectRoute(ctx, config, '');
					const prompt = resolvePrompt(config);
					const url = new URL(req.url ?? ROUTE_ROOT, 'http://127.0.0.1');
					const payload = {
						ok: true,
						plugin: CLIENT_ID,
						version: VERSION,
						llm: Boolean(llm && typeof llm.stream === 'function'),
						model: { provider: route.provider, model: route.model, source: route.source },
						config: {
							provider: config.provider,
							model: config.model,
							timeoutMs: config.timeoutMs,
							maxTokens: config.maxTokens,
							promptDir: promptDirOf(config),
						},
						prompt: { variant: prompt.variant, source: prompt.source, path: prompt.path, bytes: prompt.bytes },
						client: state.alive,
						lastRun: state.lastRun,
					};
					if (url.searchParams.get('models') === '1' && llm && typeof llm.listModels === 'function') {
						const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : [];
						const catalog = [];
						for (const provider of providers) {
							try {
								const models = await llm.listModels(provider.id);
								for (const model of models) catalog.push({ provider: provider.id, id: model.id, name: model.name });
							} catch (error) {
								catalog.push({ provider: provider.id, error: error?.message ?? String(error) });
							}
						}
						payload.models = catalog;
					}
					json(res, 200, payload, allowedOrigin);
					return;
				}

				if (action === '/alive' && req.method === 'POST') {
					const body = await readJson(req);
					state.alive = { lastPing: Date.now(), count: state.alive.count + 1, version: typeof body.version === 'string' ? body.version : '' };
					json(res, 200, { ok: true }, allowedOrigin);
					return;
				}

				/**
				 * Diagnostic twin of /enhance: same call, but a prompt variant and a
				 * model route can be pinned so prompt/model quality can be compared
				 * without touching the composer. Never used by the button.
				 */
				if (action === '/diag' && req.method === 'POST') {
					const body = await readJson(req);
					const variant = typeof body.prompt === 'string' ? body.prompt : '';
					let route;
					if (body.model !== null && typeof body.model === 'object'
						&& typeof body.model.provider === 'string' && typeof body.model.model === 'string') {
						route = { provider: body.model.provider, model: body.model.model, source: 'diag' };
					}
					try {
						const result = await enhance(ctx, config, body.text, '', { variant, route });
						json(res, 200, { ok: true, ...result }, allowedOrigin);
					} catch (error) {
						const code = typeof error?.code === 'string' ? error.code : 'internal_error';
						json(res, 400, { ok: false, code, message: error?.message ?? String(error) }, allowedOrigin);
					}
					return;
				}

				if (action === '/enhance') {
					if (req.method !== 'POST') {
						json(res, 405, { ok: false, code: 'method_not_allowed', message: '请使用 POST' }, allowedOrigin);
						return;
					}
					const body = await readJson(req);
					const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
					try {
						const result = await enhance(ctx, config, body.text, sessionId);
						state.lastRun = { at: Date.now(), ok: true, ...result };
						json(res, 200, { ok: true, ...result }, allowedOrigin);
					} catch (error) {
						const code = typeof error?.code === 'string' ? error.code : 'internal_error';
						state.lastRun = { at: Date.now(), ok: false, code, message: error?.message ?? String(error) };
						const status = code === 'empty' || code === 'too_long' || code === 'bad_request' ? 400
							: code === 'llm_unavailable' || code === 'no_route' ? 503
								: code === 'timeout' ? 504
									: 500;
						json(res, status, { ok: false, code, message: error?.message ?? String(error) }, allowedOrigin);
					}
					return;
				}

				json(res, 404, { ok: false, code: 'not_found', message: `未知路径 ${path}` }, allowedOrigin);
			} catch (error) {
				const code = typeof error?.code === 'string' ? error.code : 'internal_error';
				json(res, code === 'bad_request' ? 400 : 500, { ok: false, code, message: error?.message ?? String(error) }, allowedOrigin);
			}
		},
	}), 'prompt-enhancer: routes');
}
