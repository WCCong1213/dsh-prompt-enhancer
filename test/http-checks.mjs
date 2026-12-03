/**
 * Host-route edge checks for dsh-prompt-enhancer.
 * Usage: node http-checks.mjs http://127.0.0.1:30401
 */
const base = (process.argv[2] ?? 'http://127.0.0.1:30401') + '/dsh-prompt-enhancer';

const cases = [
	{
		name: 'status',
		path: '/status',
		expect: 200,
	},
	{
		name: 'forged origin is rejected',
		path: '/enhance',
		method: 'POST',
		headers: { origin: 'https://evil.example' },
		body: { text: 'hello there' },
		expect: 403,
	},
	{
		name: 'cross-site fetch is rejected',
		path: '/enhance',
		method: 'POST',
		headers: { 'sec-fetch-site': 'cross-site' },
		body: { text: 'hello there' },
		expect: 403,
	},
	{
		name: 'empty draft is a client error',
		path: '/enhance',
		method: 'POST',
		body: { text: '   ' },
		expect: 400,
	},
	{
		name: 'oversized draft is refused',
		path: '/enhance',
		method: 'POST',
		body: { text: 'x'.repeat(13000) },
		expect: 400,
	},
	{
		name: 'GET on the enhance route is refused',
		path: '/enhance',
		expect: 405,
	},
	{
		name: 'unknown sub-path',
		path: '/nope',
		expect: 404,
	},
	{
		name: 'OPTIONS preflight from the desktop origin',
		path: '/enhance',
		method: 'OPTIONS',
		headers: { origin: 'dsh-app://app' },
		expect: 204,
	},
	{
		name: 'desktop origin dsh-app://app is accepted',
		path: '/enhance',
		method: 'POST',
		headers: { origin: 'dsh-app://app' },
		body: { text: '把那个脚本修一下' },
		expect: 200,
	},
];

let failures = 0;
for (const testCase of cases) {
	const response = await fetch(base + testCase.path, {
		method: testCase.method ?? 'GET',
		headers: { 'content-type': 'application/json', ...(testCase.headers ?? {}) },
		body: testCase.body === undefined ? undefined : JSON.stringify(testCase.body),
	});
	const text = await response.text();
	let payload;
	try {
		payload = JSON.parse(text);
	} catch {
		payload = text;
	}
	const ok = response.status === testCase.expect;
	if (!ok) failures += 1;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${testCase.name}: status ${response.status} (expected ${testCase.expect})`);
	console.log('     ' + JSON.stringify(payload).slice(0, 260));
}

const status = await (await fetch(base + '/status')).json();
console.log('\nstatus summary:', JSON.stringify({
	version: status.version,
	llm: status.llm,
	model: status.model,
	client: status.client,
	lastRunOk: status.lastRun?.ok,
	lastRunMs: status.lastRun?.elapsedMs,
	lastRunSource: status.lastRun?.routeSource,
}, null, 2));
console.log(failures === 0 ? '\nall host checks passed' : `\n${failures} host checks failed`);
if (failures > 0) process.exitCode = 1;
