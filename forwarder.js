/**
 * dsh-desktop-web —— 把 Web 构建暴露到网络上的监听器。
 *
 * Harness 的 Web 服务器刻意拒绝绑定通配地址：一次绑定所有网卡，会把远程代码执行
 * 暴露给机器所接入的任何网络。所以必须有另一个东西来接管 `0.0.0.0`，这个东西就是本模块。
 *
 * `socat` 是完成这项工作的既定工具，存在时优先使用：它小巧，已经装在本插件面向的
 * 机器上，而且它的 `range=` 选项会在连接到达密码门之前，就拒绝白名单之外地址的连接。
 * 当 `socat` 不存在时（Windows、精简容器），同样的监听器会用 `node:net` 搭起来，
 * 功能照常，只是同样的白名单改由 JavaScript 来执行。
 *
 * @module dsh-desktop-web/forwarder
 */

import { execFileSync, spawn } from 'node:child_process'
import { createServer, isIPv4, Socket } from 'node:net'

/**
 * 把回环地址表示为一个网段。
 *
 * 本机上的浏览器通过回环地址访问对外端口，因此一旦白名单写了一个不含
 * `127.0.0.0/8` 的网段，操作者就会被自己挡在密码门之外。
 */
const LOOPBACK_RANGE = { bits: 8, mask: 0xff000000, network: 0x7f000000 }

/** 在内置中继接管之前，给 `socat` 多长时间自证可用。 */
const SOCAT_START_TIMEOUT = 2_000

/**
 * 判断一个名字或路径能不能当作 `socat` 执行。
 *
 * 把裸名字交给 `execFileSync` 就是让操作系统按 `PATH` 解析，这正是我们要的：
 * 一个写死的位置表必然漏掉 NixOS、`~/.local/bin`、Homebrew ARM 前缀、
 * 以及任何用户自己装的位置，而它漏掉时的表现和"没装 socat"一模一样。
 * @param binary - 裸名字或绝对路径。
 * @returns 可执行时返回 true。
 */
function runnable(binary) {
	try {
		execFileSync(binary, ['-V'], { stdio: 'ignore', timeout: 1_000 })
		return true
	} catch {
		return false
	}
}

/**
 * 定位 `socat`。
 *
 * 两条路径，没有第三条：
 *
 * 1. 设置里的 `socatPath` 给了值，就只认它。用户显式指定时不做任何回退——
 *    悄悄换一个二进制执行，会让人以为自己的配置生效了。
 * 2. 没给值，就让 `PATH` 解析裸名字 `socat`。
 *
 * 找不到二进制文件不算错误：调用方会回退到内置中继，所以这里只报告找到了什么。
 * 不按平台硬编码路径，也不假设 `sh` 存在（Windows 上没有）。
 * @param preferred - 设置里的显式路径或名字；空值表示走 `PATH`。
 * @returns 可用于 `spawn` 的二进制名，或 undefined。
 */
export function findSocat(preferred) {
	const asked = typeof preferred === 'string' ? preferred.trim() : ''
	if (asked !== '') return runnable(asked) ? asked : undefined
	return runnable('socat') ? 'socat' : undefined
}

/**
 * 把一个 IPv4 地址或 `address/bits` 解析为可比较的网段。
 *
 * 只支持 IPv4。对 IPv6 规则一知半解会静默放行超出预期的内容，
 * 所以其他形式一律报告为拒绝，而不是猜测。
 * @param text - 设置页里的一条输入。
 * @returns 网段；条目不可用返回 undefined。
 */
export function parseRange(text) {
	const trimmed = String(text ?? '').trim()
	if (trimmed === '') return undefined
	const slash = trimmed.indexOf('/')
	const address = slash === -1 ? trimmed : trimmed.slice(0, slash)
	if (!isIPv4(address)) return undefined
	const bits = slash === -1 ? 32 : Number(trimmed.slice(slash + 1))
	if (!Number.isInteger(bits) || bits < 0 || bits > 32) return undefined
	const octets = address.split('.').map(Number)
	const value = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0
	const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
	return { bits, mask, network: (value & mask) >>> 0 }
}

/**
 * 把设置文本转换成可用的网段列表。
 *
 * 用逗号、分号和空白切分，因为操作者输入列表时想到什么分隔符就会用什么。
 * @param text - 原始设置值。
 * @returns 解析出的网段以及被拒绝的条目。
 */
export function parseRanges(text) {
	const parts = String(text ?? '').split(/[\s,;]+/u).filter((part) => part !== '')
	const ranges = []
	const rejected = []
	for (const part of parts) {
		const range = parseRange(part)
		if (range === undefined) rejected.push(part)
		else ranges.push({ range, text: part })
	}
	return { ranges, rejected }
}

/**
 * 判断对端地址是否在白名单内。
 * @param address - 套接字的远端地址，可能是 IPv4 映射形式。
 * @param ranges - 已解析的网段；空列表放行所有人。
 * @returns 对端可以连接时返回 true。
 */
export function allows(address, ranges) {
	if (ranges.length === 0) return true
	if (typeof address !== 'string' || address === '') return false
	const plain = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
	if (!isIPv4(plain)) return false
	const octets = plain.split('.').map(Number)
	const value = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0
	return ranges.some(({ range }) => ((value & range.mask) >>> 0) === range.network)
}

/**
 * 启动一个转发到密码门的 `socat` TCP 监听器。
 *
 * `-d -d` 让 `socat` 把绑定结果打进日志，这是端口确实起来的唯一可移植证据；
 * 一个沉默的进程仍可能绑定失败。
 * @param options - 监听器所需信息。
 * @returns `socat` 报告正在监听后返回句柄。
 */
function startSocat(options) {
	const { binary, listenPort, targetPort, ranges, log } = options
	const listen = ['TCP4-LISTEN:' + String(listenPort), 'fork', 'reuseaddr']
	for (const { text } of ranges) listen.push(`range=${text}`)
	const args = ['-d', '-d', listen.join(','), `TCP:127.0.0.1:${String(targetPort)}`]
	const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })

	const stop = () => new Promise((done) => {
		if (child.exitCode !== null) {
			done()
			return
		}
		try { child.kill('SIGTERM') } catch {}
		const timer = setTimeout(() => {
			try { child.kill('SIGKILL') } catch {}
			done()
		}, 1_000)
		child.once('exit', () => {
			clearTimeout(timer)
			done()
		})
	})

	return new Promise((resolve, reject) => {
		let settled = false
		let pending = ''
		const timer = setTimeout(() => {
			if (settled) return
			settled = true
			try { child.kill('SIGTERM') } catch {}
			reject(new Error(`socat did not report its listener within ${String(SOCAT_START_TIMEOUT)} ms`))
		}, SOCAT_START_TIMEOUT)
		const succeed = () => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			resolve({ port: listenPort, kind: 'socat', stop })
		}
		const fail = (reason) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			void stop()
			reject(new Error(reason))
		}
		// `socat` 每行都以 `date socat[pid] <severity> ` 开头，所以
		// 严重级别并不在行首。
		const inspect = (line) => {
			if (line.includes('listening on')) succeed()
			else if (/socat\[\d+\]\s+E\s/u.test(line)) fail(line.trim())
		}
		for (const stream of [child.stdout, child.stderr]) {
			stream.setEncoding('utf8')
			stream.on('data', (chunk) => {
				pending += chunk
				for (let at = pending.indexOf('\n'); at !== -1; at = pending.indexOf('\n')) {
					const line = pending.slice(0, at)
					pending = pending.slice(at + 1)
					inspect(line)
					if (line.includes(' E ')) log(`forwarder[socat]: ${line.trim()}`)
				}
			})
		}
		child.once('error', (error) => fail(error.message))
		child.once('exit', (code, signal) => {
			fail(`socat exited with ${signal === null ? `code ${String(code)}` : `signal ${String(signal)}`}`)
		})
	})
}

/**
 * 用相同的白名单语义启动内置 TCP 中继。
 * @param options - 监听器所需信息。
 * @returns 套接字绑定后返回句柄。
 */
function startRelay(options) {
	const { listenPort, targetPort, ranges, log } = options
	const server = createServer((incoming) => {
		const peer = incoming.remoteAddress
		if (!allows(peer, ranges)) {
			log(`forwarder: refused ${String(peer)} (outside the allowlist)`)
			incoming.destroy()
			return
		}
		const outgoing = new Socket()
		outgoing.connect(targetPort, '127.0.0.1')
		incoming.pipe(outgoing)
		outgoing.pipe(incoming)
		incoming.on('error', () => outgoing.destroy())
		outgoing.on('error', () => incoming.destroy())
	})
	return new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen(listenPort, '0.0.0.0', () => {
			server.removeListener('error', reject)
			resolve({
				port: server.address().port,
				kind: 'relay',
				stop: () => new Promise((done) => {
					server.closeAllConnections?.()
					server.close(() => done())
				}),
			})
		})
	})
}

/**
 * 挑一个空闲的 TCP 端口。
 *
 * 当被要求使用端口 0 时，`socat` 无法回报它选中的临时端口，所以这里先定好
 * 通配端口，再以具体数字交给它。
 *
 * 这里有一个已知竞态，我们有意接受：关闭探测套接字会释放端口，所以在 `socat`
 * 绑定之前，别的进程可能抢走它。抢走时会报绑定失败并回退到中继——不会悄悄在
 * 错误的端口上提供服务。替代方案更糟：解析 `socat` 自己的日志来取它选中的端口，
 * 比这个竞态更脆弱；直接拒绝启动则会破坏端口 0 的含义。在 `docs/hacks.md`
 * 中登记为 H1。
 * @returns 端口号。
 */
function freePort() {
	return new Promise((resolve, reject) => {
		const probe = createServer()
		probe.once('error', reject)
		probe.listen(0, '0.0.0.0', () => {
			const address = probe.address()
			const port = typeof address === 'object' && address !== null ? address.port : 0
			probe.close(() => resolve(port))
		})
	})
}

/**
 * 为密码门启动网络监听器。
 *
 * 优先用 `socat`，中继作为回退。返回的 `kind` 说明实际跑的是哪一个，
 * 于是调用方可以直接报告，不必猜测。
 * @param options - 监听器所需信息。
 * @param options.listenPort - 对外端口；0 或省略表示自己挑一个。
 * @param options.targetPort - 密码门在回环上监听的端口。
 * @param options.acl - 设置页填写的来源白名单文本。
 * @param options.forceProxy - 是否让白名单同样约束本机。
 * @param options.socatPath - 设置页显式指定的 `socat`；空值表示走 `PATH`。
 * @param options.log - 接收诊断信息的回调。
 * @returns 运行中的句柄。
 */
export async function startForwarder(options) {
	const { targetPort, acl = '', log = () => {} } = options
	const listenPort = options.listenPort === 0 || options.listenPort === undefined
		? await freePort()
		: options.listenPort
	const { ranges, rejected } = parseRanges(acl)
	for (const entry of rejected) log(`forwarder: ignoring ${JSON.stringify(entry)}, not an IPv4 address or CIDR block`)
	// 空白名单意味着所有人，所以那里不需要额外放行回环。
	// 否则具名列表会被加上回环，除非操作者明确要求
	// 这份列表同样适用于本机。
	// 已经覆盖回环的列表无需再加；重复添加还会
	// 让监听器毫无必要地落到中继上。
	//
	// 加上回环是一种刻意用严格性换可达性的取舍，并非
	// 技术上的必需：不加的话，保存一份仅含局域网的列表，就会把
	// 操作者锁在自己刚刚输入这份列表的设置页之外。`forceProxy`
	// 是回到字面列表的办法。在
	// `docs/hacks.md` 中登记为 H2。
	const coversLoopback = ranges.some(({ range }) => range.bits <= LOOPBACK_RANGE.bits
		&& ((LOOPBACK_RANGE.network & range.mask) >>> 0) === range.network)
	const effective = ranges.length === 0 || options.forceProxy === true || coversLoopback
		? ranges
		: [...ranges, { range: LOOPBACK_RANGE, text: '127.0.0.0/8' }]
	const binary = findSocat(options.socatPath)
	// `socat` 把重复的 `range=` 选项当作 AND 而不是 OR：
	// `range=10.0.0.0/8,range=127.0.0.0/8` 只接受同时落在两个网段内的地址，
	// 那等于没有地址，于是所有连接都被拒绝。因此单个网段
	// 继续交给 `socat`；多个网段则落到中继，它的
	// 匹配器才是白名单想要的 OR 语义。
	//
	// 可见的后果是：同一份设置会因所列网段数量不同而选中不同的后端。
	// 所以要把原因写进日志。
	// 在 `docs/hacks.md` 中登记为 H3。
	if (effective.length > 1) {
		log('forwarder: more than one range, so the built-in relay enforces the allowlist')
		return startRelay({ listenPort, targetPort, ranges: effective, log })
	}
	if (binary !== undefined && binary !== null) {
		try {
			return await startSocat({ binary, listenPort, targetPort, ranges: effective, log })
		} catch (error) {
			log(`forwarder: socat could not start (${error.message}); using the built-in relay`)
		}
	} else if (options.socatPath !== undefined && String(options.socatPath).trim() !== '') {
		// 显式指定却不可执行，与"没装"是两件事：前者是配置错误，必须说出来，
		// 否则用户会以为自己已经换掉了内置中继。
		log(`forwarder: the configured socat ${JSON.stringify(String(options.socatPath))} is not executable; using the built-in relay`)
	} else {
		log('forwarder: socat is not installed; using the built-in relay')
	}
	return startRelay({ listenPort, targetPort, ranges: effective, log })
}
