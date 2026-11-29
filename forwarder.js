/**
 * dsh-desktop-web — the listener that puts the Web build on the network.
 *
 * The Harness Web server refuses to bind a wildcard address on purpose: binding
 * every interface at once would expose remote code execution to whatever
 * network the machine is attached to. So something else has to own `0.0.0.0`,
 * and that something is this module.
 *
 * `socat` is the documented tool for the job, and it is used when present: it
 * is small, it is already installed on the machines this plugin targets, and
 * its `range=` option rejects connections from addresses outside the allowlist
 * before they reach the gate. When `socat` is absent — Windows, a minimal
 * container — the same listener is built on `node:net` so the feature still
 * works, with the same allowlist enforced in JavaScript.
 *
 * @module dsh-desktop-web/forwarder
 */

import { execFileSync, spawn } from 'node:child_process'
import { createServer, isIPv4, Socket } from 'node:net'

/**
 * Loopback as one range.
 *
 * Browsers on this machine reach the published port through loopback, so the
 * allowlist would otherwise lock the operator out of their own gate as soon as
 * it names a network that does not include `127.0.0.0/8`.
 */
const LOOPBACK_RANGE = { bits: 8, mask: 0xff000000, network: 0x7f000000 }

/** How long `socat` gets to prove itself before the built-in relay takes over. */
const SOCAT_START_TIMEOUT = 2_000

/** Where `socat` usually lives, most specific first. */
const SOCAT_CANDIDATES = ['/usr/bin/socat', '/usr/local/bin/socat', '/bin/socat', '/opt/homebrew/bin/socat']

/**
 * Locate `socat` without assuming a shell.
 *
 * A missing binary is not an error: the caller falls back to the built-in
 * relay, so this only ever reports what it found.
 * @returns the absolute path, or undefined.
 */
export function findSocat() {
	if (process.platform === 'win32') return undefined
	for (const candidate of SOCAT_CANDIDATES) {
		try {
			execFileSync(candidate, ['-V'], { stdio: 'ignore', timeout: 1_000 })
			return candidate
		} catch {}
	}
	try {
		const found = execFileSync('sh', ['-c', 'command -v socat'], { encoding: 'utf8', timeout: 1_000 }).trim()
		if (found !== '') return found
	} catch {}
	return undefined
}

/**
 * Parse one IPv4 address or `address/bits` into a comparable network range.
 *
 * Only IPv4 is supported. A half-understood IPv6 rule would silently allow more
 * than it should, so anything else is reported as rejected instead of guessed.
 * @param text - one entry from the settings page.
 * @returns the range, or undefined when the entry is not usable.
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
 * Turn the settings text into usable ranges.
 *
 * Splits on commas, semicolons and whitespace, because an operator typing a
 * list uses whichever separator comes to mind.
 * @param text - the raw setting.
 * @returns the parsed ranges and the entries that were rejected.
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
 * Decide whether a peer address is inside the allowlist.
 * @param address - the socket's remote address, possibly IPv4-mapped.
 * @param ranges - parsed ranges; an empty list allows everyone.
 * @returns true when the peer may connect.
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
 * Start a `socat` TCP listener that forwards into the gate.
 *
 * `-d -d` makes `socat` log its bind, which is the only portable proof that the
 * port actually came up; a silent process could still be failing to bind.
 * @param options - listener facts.
 * @returns a handle once `socat` reports it is listening.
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
		// `socat` prefixes every line with `date socat[pid] <severity> `, so the
		// severity is not at the start of the line.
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
 * Start the built-in TCP relay with the same allowlist semantics.
 * @param options - listener facts.
 * @returns a handle once the socket is bound.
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
 * Pick a free TCP port.
 *
 * `socat` cannot report the ephemeral port it picked when asked for port 0, so
 * a wildcard choice is resolved here first and handed over as a number.
 *
 * This is a known race, accepted deliberately: closing this probe releases the
 * port, so another process can take it before `socat` binds. Losing it reports a
 * bind failure and falls back to the relay — it cannot silently serve on the
 * wrong port. The alternatives are worse: parsing `socat`'s own log for the port
 * it chose is more brittle than the race, and refusing to start would break the
 * meaning of port 0. Registered as H1 in `changelog/0011-hacks.md`.
 * @returns the port number.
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
 * Start the network listener for the gate.
 *
 * `socat` is preferred; the relay is the fallback. The returned `kind` names
 * which one is running so the caller can report it instead of guessing.
 * @param options - listener facts.
 * @returns the running handle.
 */
export async function startForwarder(options) {
	const { targetPort, acl = '', log = () => {} } = options
	const listenPort = options.listenPort === 0 || options.listenPort === undefined
		? await freePort()
		: options.listenPort
	const { ranges, rejected } = parseRanges(acl)
	for (const entry of rejected) log(`forwarder: ignoring ${JSON.stringify(entry)}, not an IPv4 address or CIDR block`)
	// An empty allowlist means everyone, so loopback needs no help there. A
	// named list otherwise gets loopback added, unless the operator asked for
	// the list to apply to this machine as well.
	// A list that already covers loopback needs no addition; adding it twice
	// would also push the listener onto the relay for no reason.
	//
	// Adding loopback is a deliberate trade of strictness for reachability, not
	// a technical necessity: without it, saving a LAN-only list would lock the
	// operator out of the very settings page they typed it into. `forceProxy`
	// is the way back to a literal list. Registered as H2 in
	// `changelog/0011-hacks.md`.
	const coversLoopback = ranges.some(({ range }) => range.bits <= LOOPBACK_RANGE.bits
		&& ((LOOPBACK_RANGE.network & range.mask) >>> 0) === range.network)
	const effective = ranges.length === 0 || options.forceProxy === true || coversLoopback
		? ranges
		: [...ranges, { range: LOOPBACK_RANGE, text: '127.0.0.0/8' }]
	const binary = options.binary === undefined ? findSocat() : options.binary
	// `socat` treats repeated `range=` options as AND, not OR: asking for
	// `range=10.0.0.0/8,range=127.0.0.0/8` accepts only an address inside both,
	// which is no address at all, and every connection is refused. One range
	// therefore stays with `socat`; a list falls through to the relay, whose
	// matcher is the OR the allowlist means.
	//
	// The visible consequence is that the same setting picks a different backend
	// depending on how many ranges it names. That is why the reason is logged.
	// Registered as H3 in `changelog/0011-hacks.md`.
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
	} else {
		log('forwarder: socat is not installed; using the built-in relay')
	}
	return startRelay({ listenPort, targetPort, ranges, log })
}
