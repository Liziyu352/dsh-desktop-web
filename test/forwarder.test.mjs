/**
 * 演练网络监听器：白名单解析、通配绑定，以及经由本机可用后端的真实连接。
 *
 * 运行方式：`node test/forwarder.test.mjs`（纯 Node，无依赖）。
 * 装了 `socat` 就使用它；无论哪种情况都会检查内置中继。
 */

import { createServer, connect } from 'node:net'
import { allows, findSocat, parseRange, parseRanges, startForwarder } from '../forwarder.js'

let failures = 0
function check(name, ok, detail = '') {
	if (ok) {
		console.log(`ok   ${name}`)
		return
	}
	failures += 1
	console.log(`FAIL ${name}${detail === '' ? '' : `\n${detail}`}`)
}

// --- 解析 ---------------------------------------------------------------

const sixteen = parseRange('192.168.0.0/16')
check('CIDR parses', sixteen?.bits === 16 && sixteen?.network === 0xc0a80000, JSON.stringify(sixteen))
const single = parseRange('10.51.123.216')
check('bare address parses as /32', single?.bits === 32 && single?.network === 0x0a337bd8, JSON.stringify(single))
check('zero-length mask parses', parseRange('0.0.0.0/0')?.mask === 0)
check('slash-less trailing space tolerated', parseRange(' 192.168.1.1 ')?.bits === 32)
check('non-IPv4 rejected', parseRange('example.com') === undefined)
check('IPv6 rejected', parseRange('fe80::1') === undefined)
check('out-of-range bits rejected', parseRange('10.0.0.0/33') === undefined)
check('empty rejected', parseRange('') === undefined)

const parsed = parseRanges('192.168.0.0/16, 10.51.123.216 10.241.75.220;bad!')
check('mixed separators split', parsed.ranges.length === 3, JSON.stringify(parsed.ranges.map((entry) => entry.text)))
check('bad entry reported', parsed.rejected.length === 1 && parsed.rejected[0] === 'bad!', JSON.stringify(parsed.rejected))

check('inside /16 allowed', allows('192.168.5.4', parsed.ranges))
check('exact address allowed', allows('10.51.123.216', parsed.ranges))
check('outside all ranges refused', !allows('172.17.0.1', parsed.ranges))
check('empty allowlist allows everyone', allows('8.8.8.8', []))
check('IPv4-mapped address unwrapped', allows('::ffff:192.168.5.4', parsed.ranges))
check('garbage address refused when a list exists', !allows('not-an-address', parsed.ranges))
check('empty address refused when a list exists', !allows('', parsed.ranges))

// --- 监听器 -------------------------------------------------------------

/** 一个把收到的内容原样回显的目标，充当密码门。 */
function startEcho() {
	const server = createServer((socket) => {
		socket.on('data', (chunk) => socket.write(`ECHO:${chunk.toString('utf8')}`))
	})
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => resolve({
			port: server.address().port,
			close: () => new Promise((done) => server.close(() => done())),
		}))
	})
}

/** 经由某个端口的一次往返。 */
function roundTrip(port) {
	return new Promise((resolve) => {
		const socket = connect(port, '127.0.0.1')
		const timer = setTimeout(() => {
			socket.destroy()
			resolve('TIMEOUT')
		}, 5_000)
		socket.on('data', (chunk) => {
			clearTimeout(timer)
			socket.destroy()
			resolve(chunk.toString('utf8'))
		})
		socket.on('error', (error) => {
			clearTimeout(timer)
			resolve(`ERR ${error.message}`)
		})
		socket.write('hello')
	})
}

// 一条确定不可执行的路径：`startForwarder` 见到配置值不可执行时会退回中继，
// 这正是需要覆盖的那条分支。
const NO_SOCAT = '/nonexistent/socat-for-tests'

const socat = findSocat()
console.log(`note socat ${socat === undefined ? 'is not installed' : `found at ${socat}`}`)

for (const forced of socat === undefined ? ['relay'] : ['socat', 'relay']) {
	const echo = await startEcho()
	const notes = []
	const forwarder = await startForwarder({
		listenPort: 0,
		targetPort: echo.port,
		acl: '127.0.0.0/8',
		log: (message) => notes.push(message),
		...(forced === 'relay' ? { socatPath: NO_SOCAT } : {}),
	})
	check(`${forced} backend selected`, forwarder.kind === forced, `kind=${forwarder.kind} notes=${notes.join(' | ')}`)
	check(`${forced} reports a real port`, Number.isInteger(forwarder.port) && forwarder.port > 0, `port=${String(forwarder.port)}`)
	check(`${forced} forwards a round trip`, (await roundTrip(forwarder.port)) === 'ECHO:hello')
	await forwarder.stop()
	// 端口必须真的被释放，否则重启时会和自己冲突。
	check(`${forced} releases its port`, (await roundTrip(forwarder.port)).startsWith('ERR') || (await roundTrip(forwarder.port)) === 'TIMEOUT')
	await echo.close()
}

// 网段白名单是 OR：`socat` 把重复的 `range=`
// 选项当 AND，所以第二个条目不能把监听器收窄到空集。
for (const acl of ['127.0.0.0/8 10.0.0.0/8', '10.0.0.0/8,127.0.0.0/8']) {
	const echo = await startEcho()
	const notes = []
	const forwarder = await startForwarder({
		listenPort: 0,
		targetPort: echo.port,
		acl,
		log: (message) => notes.push(message),
	})
	const result = await roundTrip(forwarder.port)
	check(`two ranges stay an OR (${acl})`, result === 'ECHO:hello', `kind=${forwarder.kind} result=${result} notes=${notes.join(' | ')}`)
	await forwarder.stop()
	await echo.close()
}

// 具名白名单会被加上回环，这样操作者
// 就不会因为只写了局域网而把自己锁在门外。
for (const forced of socat === undefined ? ['relay'] : ['socat', 'relay']) {
	const echo = await startEcho()
	const forwarder = await startForwarder({
		listenPort: 0,
		targetPort: echo.port,
		acl: '10.0.0.0/8',
		log: () => {},
		...(forced === 'relay' ? { socatPath: NO_SOCAT } : {}),
	})
	const result = await roundTrip(forwarder.port)
	check(`${forced} keeps loopback reachable for a LAN-only allowlist`, result === 'ECHO:hello', `result=${result}`)
	await forwarder.stop()
	await echo.close()
}

// `forceProxy` 撤销这个例外：具名列表此后也管理
// 本机，本地测试客户端必须被拒绝。socat 路径会记录
// 拒绝日志；中继路径则直接丢掉套接字。无论哪条路径，往返都
// 不能完成。
for (const forced of socat === undefined ? ['relay'] : ['socat', 'relay']) {
	const echo = await startEcho()
	const forwarder = await startForwarder({
		listenPort: 0,
		targetPort: echo.port,
		acl: '10.0.0.0/8',
		forceProxy: true,
		log: () => {},
		...(forced === 'relay' ? { socatPath: NO_SOCAT } : {}),
	})
	const result = await roundTrip(forwarder.port)
	check(`${forced} refuses loopback when forceProxy is on`, result !== 'ECHO:hello', `result=${result}`)
	await forwarder.stop()
	await echo.close()
}

if (failures === 0) console.log('all forwarder checks pass')
else {
	console.log(`${failures} forwarder check(s) failed`)
	process.exitCode = 1
}
