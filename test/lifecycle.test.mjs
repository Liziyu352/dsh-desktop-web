/**
 * 守护退出清理：宿主停下来的三种方式都必须收掉转发器。
 *
 * 这条测试来自一次真实的残留：用 `kill` 停掉测试实例后，宿主已经没了，`socat`
 * 还占着对外端口。原因是 `process.once('exit')` 在信号终止时根本不执行，而且
 * 那个钩子只装在 `startServer()` 里——`web` 模式下这一行从不启动子进程，所以
 * 它从来没有安装过任何清理钩子。详见 `changelog/0015-orphaned-listener.md`。
 *
 * `installExitHooks` 不导出，所以这里把它从 `index.js` 里取出（大括号配对），
 * 和两个替身一起塞进子进程求值。三种场景各起一个子进程，因为要观察的是
 * **进程怎么结束**（退出码还是信号），这在自己的进程里做不到。
 *
 * 运行方式：`node test/lifecycle.test.mjs`。
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const source = readFileSync(join(root, 'index.js'), 'utf8')

/**
 * 从 `index.js` 中取出一个函数声明。
 * @param name - 函数名。
 * @returns 源码文本（含 `function …` 到配对的右大括号）。
 */
function extract(name) {
	const marker = `function ${name}(`
	const start = source.indexOf(marker)
	if (start < 0) throw new Error(`index.js: no \`${marker}\` found`)
	let depth = 0
	for (let i = source.indexOf('{', start); i < source.length; i += 1) {
		if (source[i] === '{') depth += 1
		else if (source[i] === '}') {
			depth -= 1
			if (depth === 0) return source.slice(start, i + 1)
		}
	}
	throw new Error(`index.js: \`${marker}\` never closes`)
}

let failures = 0
/**
 * 报告一条断言结果。
 * @param ok - 是否通过。
 * @param label - 断言说明。
 * @param detail - 失败时附带的证据。
 */
function check(ok, label, detail) {
	const suffix = ok || detail === undefined ? '' : `  (${detail})`
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${suffix}`)
	if (!ok) failures += 1
}

const hooks = extract('installExitHooks')
const dir = mkdtempSync(join(tmpdir(), 'dsh-hook-'))

/**
 * 在子进程里跑一个场景。
 * @param kind - `natural` / `signal` / `hosted`。
 * @returns 子进程状态与写下的标记行。
 */
function run(kind) {
	const out = join(dir, `${kind}.log`)
	const script = join(dir, `${kind}.mjs`)
	writeFileSync(script, `
import { appendFileSync } from 'node:fs'

const OUT = ${JSON.stringify(out)}
const HOOKED = Symbol.for('dsh-desktop-web.hooked')
const note = (what) => appendFileSync(OUT, what + '\\n')
const stopGate = () => note('gate')
const stopServer = () => note('server')

${hooks}

const kind = ${JSON.stringify(kind)}
// 事件循环必须还有活：信号是异步投递的，脚本一结束进程就自然退出，
// 钩子根本没机会执行（不设 keepalive 时实测什么都不会被记录）。
setInterval(() => {}, 1000)
if (kind === 'hosted') {
	// 宿主自己已经处理 SIGTERM：这时我们的钩子不该把信号重发给进程，
	// 否则宿主的关闭流程会被腰斩。
	process.on('SIGTERM', () => {
		note('host')
		setTimeout(() => process.exit(0), 150)
	})
	installExitHooks({})
	// 装两次：重复安装不得让清理跑两遍。
	installExitHooks({})
	process.kill(process.pid, 'SIGTERM')
} else {
	installExitHooks({})
	installExitHooks({})
	if (kind === 'signal') process.kill(process.pid, 'SIGTERM')
	else process.exit(0)
}
`, 'utf8')
	const result = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 20_000 })
	const lines = existsSync(out) ? readFileSync(out, 'utf8').split('\n').filter((line) => line !== '') : []
	return { result, lines }
}

// 一、正常退出：`exit` 钩子够用。
{
	const { result, lines } = run('natural')
	check(result.status === 0, 'natural exit keeps the exit code', `status=${String(result.status)} signal=${String(result.signal)}`)
	check(lines.includes('gate'), 'natural exit stops the password gate', lines.join(','))
	check(lines.includes('server'), 'natural exit stops the desktop child', lines.join(','))
	check(lines.filter((line) => line === 'gate').length === 1, 'installing twice does not clean up twice', lines.join(','))
}

// 二、被信号终止：`exit` 钩子不执行，信号钩子必须接管。
{
	const { result, lines } = run('signal')
	check(lines.includes('gate'), 'SIGTERM still stops the password gate', lines.join(','))
	check(lines.includes('server'), 'SIGTERM still stops the desktop child', lines.join(','))
	// 原本没人管这个信号，所以清理完必须把它重新发给自己，默认处置照旧生效。
	check(result.signal === 'SIGTERM', 'SIGTERM is re-raised so the process still dies', `status=${String(result.status)} signal=${String(result.signal)}`)
	check(lines.filter((line) => line === 'gate').length === 1, 'SIGTERM cleans up exactly once', lines.join(','))
}

// 三、宿主自己处理该信号：不重发，让宿主的流程走完。
{
	const { result, lines } = run('hosted')
	check(lines.includes('gate'), 'hosted case still stops the password gate', lines.join(','))
	check(lines.includes('host'), 'the host handler ran', lines.join(','))
	check(result.signal === null && result.status === 0, 'a host handler keeps ownership of the signal', `status=${String(result.status)} signal=${String(result.signal)}`)
}

rmSync(dir, { recursive: true, force: true })

if (failures === 0) console.log('all lifecycle checks pass')
else {
	console.error(`${String(failures)} lifecycle check(s) failed`)
	process.exitCode = 1
}
