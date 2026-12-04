/**
 * 设置页的状态行。
 *
 * `describeStatus` 是唯一组织部署措辞的地方，它有四种不同状态——什么都没跑、
 * 密码门已起但仅回环、经 socat 对外发布、经内置中继对外发布。写错其中一种，
 * 就会告诉读者密码门在跑而实际没跑，所以这里把函数从 `client.js` 中取出求值，
 * 无需 React runtime，逐一断言。
 *
 * 运行方式：`node test/settings.test.mjs`。
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const source = readFileSync(join(root, 'client.js'), 'utf8')

/**
 * 从浏览器 bundle 中求值出一个函数声明。
 *
 * 这个 bundle 是 `__ModuleLoader__` 的载荷，不是模块，所以函数靠大括号配对切出，
 * 再用 `new Function` 重建。
 * @param name - 要提取的函数声明。
 * @returns 该函数。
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
