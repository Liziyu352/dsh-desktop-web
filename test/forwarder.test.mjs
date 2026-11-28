/**
 * Exercise the network listener: allowlist parsing, wildcard binding, and a
 * real connection through whichever backend is available on this machine.
 *
 * Run with `node test/forwarder.test.mjs` (plain Node, no dependencies).
 * `socat` is used when installed; the built-in relay is checked either way.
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

// --- parsing ---------------------------------------------------------------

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

// --- listeners -------------------------------------------------------------

/** A target that echoes what it receives, standing in for the gate. */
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

/** One round trip through a port. */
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
		...(forced === 'relay' ? { binary: null } : {}),
	})
	check(`${forced} backend selected`, forwarder.kind === forced, `kind=${forwarder.kind} notes=${notes.join(' | ')}`)
	check(`${forced} reports a real port`, Number.isInteger(forwarder.port) && forwarder.port > 0, `port=${String(forwarder.port)}`)
	check(`${forced} forwards a round trip`, (await roundTrip(forwarder.port)) === 'ECHO:hello')
	await forwarder.stop()
	// The port must actually be released, or a restart would collide with itself.
	check(`${forced} releases its port`, (await roundTrip(forwarder.port)).startsWith('ERR') || (await roundTrip(forwarder.port)) === 'TIMEOUT')
	await echo.close()
}

// A list of allowlisted ranges is an OR: `socat` reads repeated `range=`
// options as AND, so a second entry must not narrow the listener to nothing.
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

// Loopback is added to a named allowlist, so the operator does not lock
// themselves out of their own gate by naming only the LAN.
for (const forced of socat === undefined ? ['relay'] : ['socat', 'relay']) {
	const echo = await startEcho()
	const forwarder = await startForwarder({
		listenPort: 0,
		targetPort: echo.port,
		acl: '10.0.0.0/8',
		log: () => {},
		...(forced === 'relay' ? { binary: null } : {}),
	})
	const result = await roundTrip(forwarder.port)
	check(`${forced} keeps loopback reachable for a LAN-only allowlist`, result === 'ECHO:hello', `result=${result}`)
	await forwarder.stop()
	await echo.close()
}

// `forceProxy` withdraws that exception: the named list then governs this
// machine too, and the local test client must be refused. The socat path logs
// the refusal; the relay path drops the socket. Either way the round trip must
// not complete.
for (const forced of socat === undefined ? ['relay'] : ['socat', 'relay']) {
	const echo = await startEcho()
	const forwarder = await startForwarder({
		listenPort: 0,
		targetPort: echo.port,
		acl: '10.0.0.0/8',
		forceProxy: true,
		log: () => {},
		...(forced === 'relay' ? { binary: null } : {}),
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
