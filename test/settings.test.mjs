/**
 * The settings page's status line.
 *
 * `describeStatus` is the only place that phrases the deployment, and it has
 * four distinct states — nothing running, gate up but loopback-only, gate
 * published through socat, gate published through the built-in relay. Getting
 * one of them wrong tells the reader their gate is running when it is not, so
 * each is asserted here by evaluating the function out of `client.js` without a
 * React runtime.
 *
 * Run with `node test/settings.test.mjs`.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const source = readFileSync(join(root, 'client.js'), 'utf8')

/**
 * Evaluate one function declaration out of the browser bundle.
 *
 * The bundle is a `__ModuleLoader__` payload, not a module, so the function is
 * cut out by brace matching and rebuilt with `new Function`.
 * @param name - the function declaration to extract.
 * @returns the function.
 */
function extract(name) {
	const marker = `function ${name}(`
	const start = source.indexOf(marker)
	if (start < 0) throw new Error(`client.js: no \`${marker}\` found`)
	let depth = 0
	for (let i = source.indexOf('{', start); i < source.length; i += 1) {
		if (source[i] === '{') depth += 1
		else if (source[i] === '}') {
			depth -= 1
			if (depth === 0) {
				const body = source.slice(start, i + 1)
				return new Function(`${body}; return ${name}`)()
			}
		}
	}
	throw new Error(`client.js: \`${marker}\` never closes`)
}

let failures = 0
const check = (label, actual, expected) => {
	if (actual === expected) console.log(`ok   ${label}`)
	else {
		failures += 1
		console.error(`FAIL ${label}\n     expected: ${expected}\n     actual:   ${actual}`)
	}
}

const zh = {
	statusReady: '密码门已就绪',
	statusOff: '密码门未启动',
	statusSocat: 'socat',
	statusRelay: '内置转发',
	statusLoopback: '仅本机，未对外发布',
	gatePortShort: '密码门',
	statusWhere: '可从这里访问：',
}
const say = (key) => zh[key] ?? key
const describeStatus = extract('describeStatus')

check(
	'nothing reported yet reads as stopped',
	describeStatus(undefined, say),
	'密码门未启动',
)
check(
	'a gate with no port reads as stopped',
	describeStatus({ gatePort: null, publicPort: null, forwarder: null }, say),
	'密码门未启动',
)
check(
	'a loopback-only gate names its port and says it is local',
	describeStatus({ gatePort: 40555, publicPort: null, forwarder: null }, say),
	'密码门已就绪 · 密码门 :40555 — 仅本机，未对外发布',
)
check(
	'a relay deployment shows both ports in order',
	describeStatus({ gatePort: 39000, publicPort: 39001, forwarder: 'relay' }, say),
	'密码门已就绪 · 内置转发 :39001 → :39000',
)
check(
	'a socat deployment names socat',
	describeStatus({ gatePort: 39000, publicPort: 39001, forwarder: 'socat' }, say),
	'密码门已就绪 · socat :39001 → :39000',
)
check(
	'a published deployment lists the reachable addresses',
	describeStatus(
		{ gatePort: 39000, publicPort: 39001, forwarder: 'relay', addresses: ['192.168.1.178', '10.0.0.5'] },
		say,
	),
	'密码门已就绪 · 内置转发 :39001 → :39000\n可从这里访问： http://192.168.1.178:39001  http://10.0.0.5:39001',
)
check(
	'a published deployment with no known address omits the second line',
	describeStatus({ gatePort: 39000, publicPort: 39001, forwarder: 'socat', addresses: [] }, say),
	'密码门已就绪 · socat :39001 → :39000',
)

if (failures > 0) {
	console.error(`\n${failures} check(s) failed`)
	process.exit(1)
}
console.log('\nall settings checks pass')
