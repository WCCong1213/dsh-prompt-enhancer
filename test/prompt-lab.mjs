/**
 * Prompt A/B lab for dsh-prompt-enhancer.
 *
 * Calls the plugin's diagnostic route (same model call as the button, but a
 * prompt variant can be pinned), so prompt quality can be compared without
 * touching the composer.
 *
 *   node prompt-lab.mjs <baseUrl> [variant,variant,...]
 */
const base = (process.argv[2] ?? 'http://127.0.0.1:5370') + '/dsh-prompt-enhancer';
const variants = (process.argv[3] ?? 'v1,system').split(',').map((value) => value.trim()).filter(Boolean);

const drafts = [
	{ label: '短·报表', text: '帮我看看那个报表哪里不对' },
	{ label: '短·PPT（上次翻车的场景）', text: '把那个ppt优化一下' },
	{ label: '多要求·脚本', text: '这个脚本跑不起来 帮我修一下 参数别动' },
	{ label: '口语·进度', text: '已经重启了，现在你检查一下任务的进度' },
	{ label: '审计·函证', text: '帮我写个函证' },
	{ label: '英文', text: 'make the export faster' },
];

async function post(path, body) {
	const response = await fetch(base + path, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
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

const status = await fetch(base + '/status?models=1').catch(() => null);
if (status === null) {
	console.log('宿主不可达，检查端口');
	process.exit(1);
}
const statusBody = await status.json();
console.log('plugin version:', statusBody.version, '| prompt:', JSON.stringify(statusBody.prompt));
if (Array.isArray(statusBody.models)) {
	console.log('models:', statusBody.models.map((entry) => entry.error ? `${entry.provider}!(err)` : `${entry.provider}/${entry.id}`).join(', '));
}
console.log('');

for (const draft of drafts) {
	console.log(`=== ${draft.label} ===`);
	console.log(`草稿(${draft.text.length} 字): ${draft.text}`);
	for (const variant of variants) {
		const { status: code, payload } = await post('/diag', { text: draft.text, prompt: variant });
		if (payload?.ok === true) {
			console.log(`\n[${variant}] ${payload.text.length} 字 / ${payload.elapsedMs}ms / ${payload.model}`);
			console.log(payload.text);
		} else {
			console.log(`\n[${variant}] FAIL ${code} ${JSON.stringify(payload).slice(0, 160)}`);
		}
	}
	console.log('');
}
