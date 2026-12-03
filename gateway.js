/**
 * dsh-desktop-web — the password gate in front of a loopback Web build.
 *
 * The Web build authenticates with a launch token carried in the URL. That
 * token is only usable from a machine that can reach the server, so exposing
 * the port changes nothing about who may read it: anyone on the network can
 * connect, and a plaintext token in a URL is a credential anyone can copy.
 *
 * This module turns the token into something only a password holder can read.
 * The browser never receives the password-bound secret directly: it asks for
 * an envelope, derives the same key locally, and opens it. The password itself
 * is never transmitted, and no request here carries it.
 *
 * The envelope is built on the server with `node:crypto`; the browser opens it
 * with the dependency-free implementation in `browser-crypto.js`, because a
 * LAN address such as `http://192.168.1.5:39000` is not a secure context and
 * `crypto.subtle` is unavailable there.
 *
 * @module dsh-desktop-web/gateway
 */

import { createHash, createHmac, randomBytes, pbkdf2Sync, createCipheriv, timingSafeEqual } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import { BROWSER_CRYPTO_SOURCE } from './browser-crypto.js'

/** PBKDF2 rounds the page and the server agree on. */
const DEFAULT_ITERATIONS = 210_000

/** Lower bound a client may ask for; below this the work factor is useless. */
const MIN_ITERATIONS = 10_000

/** Upper bound a client may ask for; above this a page could stall the host. */
const MAX_ITERATIONS = 600_000

/** Bytes of salt the page must supply. */
const SALT_BYTES = 16

/** Bytes in the AES-256 key and in the HMAC key. */
const KEY_BYTES = 32

/**
 * The cookie the Web build sets once a token has been accepted.
 *
 * The name is `dsh-auth-` plus a hash of the authority, so the suffix is not a
 * value this gateway computes — it only asks whether such a cookie is present.
 * A request that carries none has never completed the form, and the gate sends
 * it to the form instead of letting the Web build answer 401.
 */
const SESSION_COOKIE = /^dsh-auth-[A-Za-z0-9_-]{43}$/u

/**
 * Whether a request is a browser navigating to a page.
 *
 * Only `GET` navigation counts. Fetching an asset or calling the API without a
 * session must still reach the Web build, because that is what produces the
 * 401 the client code expects; answering those with a redirect would turn a
 * recoverable state into a parse error.
 *
 * The `Accept` fallback is a guess for clients that send no fetch metadata —
 * registered as H8 in `changelog/0011-hacks.md`.
 * @param request - the incoming request.
 * @returns true when a human clicked a link or typed the address.
 */
function wantsPage(request) {
	if (request.method !== 'GET') return false
	const mode = request.headers['sec-fetch-mode']
	if (mode !== undefined) return mode === 'navigate'
	// Browsers that send no fetch metadata still announce the HTML they accept.
	return (request.headers.accept ?? '').includes('text/html')
}

/**
 * Derive the envelope keys from the password.
 *
 * The output is split in two: the leading 32 bytes drive AES-256-CTR, the
 * trailing 32 authenticate the envelope. Deriving both from one PBKDF2 call
 * keeps the page to a single expensive computation.
 * @param password - the operator's password.
 * @param salt - the per-request salt the page chose.
 * @param iterations - PBKDF2 rounds.
 * @returns the 64-byte key material.
 */
function derive(password, salt, iterations) {
	return pbkdf2Sync(password, salt, iterations, KEY_BYTES * 2, 'sha256')
}

/**
 * Seal the launch token for one page, binding it to the salt the page chose.
 *
 * The plaintext is `salt || token`, so a wrong password fails the constant-time
 * salt check after the tag check already rejected the envelope. Two independent
 * checks mean a page cannot be tricked into redirecting with a garbage token.
 * @param password - the operator's password.
 * @param salt - 16 bytes sent by the page.
 * @param token - the launch token to hide.
 * @param iterations - PBKDF2 rounds.
 * @returns the envelope fields, each base64.
 */
function seal(password, salt, token, iterations) {
	const material = derive(password, salt, iterations)
	const iv = randomBytes(16)
	const plain = Buffer.concat([salt, Buffer.from(token, 'utf8')])
	const cipher = createCipheriv('aes-256-ctr', material.subarray(0, KEY_BYTES), iv)
	const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
	const tag = createHmac('sha256', material.subarray(KEY_BYTES))
		.update(Buffer.concat([salt, iv, ciphertext]))
		.digest()
	return {
		iv: iv.toString('base64'),
		ciphertext: ciphertext.toString('base64'),
		tag: tag.toString('base64'),
		iterations,
	}
}

/**
 * Reject a request that did not come from the page this gateway serves.
 *
 * The page is served from the same origin, so a cross-site `Origin` is never
 * legitimate here. `sec-fetch-site` catches the navigations that omit `Origin`.
 * @param headers - the request headers.
 * @returns true when the request may proceed.
 */
function sameOrigin(headers) {
	if (headers['sec-fetch-site'] === 'cross-site') return false
	const origin = headers.origin
	if (origin === undefined) return true
	try {
		const host = headers.host
		if (host === undefined) return false
		return new URL(origin).host === host
	} catch {
		return false
	}
}

/**
 * Render the login page.
 *
 * The crypto implementation is inlined rather than imported: the page must work
 * with no second request, and the Host fence in front of the Web build rejects
 * assets requested under an authority the deployment never declared.
 * @param options - page facts.
 * @returns the HTML document.
 */
function renderPage(options) {
	const { passwordSet, secure, title } = options
	const disabled = passwordSet ? '' : ' disabled'
	const notice = passwordSet
		? '输入密码以继续。密码只在本页使用，不会发送到服务器。'
		: '尚未在设置页设置密码，远程访问已关闭。'
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
:root { color-scheme: light dark }
* { box-sizing: border-box }
body {
	margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
	font: 15px/1.5 system-ui, -apple-system, "Segoe UI", "Noto Sans SC", sans-serif;
	background: #f5f6f8; color: #1c1f23; padding: 24px;
}
@media (prefers-color-scheme: dark) { body { background: #16181c; color: #e6e8ea } .card { background: #1e2126 !important; border-color: #2c3036 !important } }
.card {
	width: 100%; max-width: 380px; background: #fff; border: 1px solid #e3e5e8;
	border-radius: 12px; padding: 28px; box-shadow: 0 8px 28px rgb(0 0 0 / 6%);
}
h1 { margin: 0 0 6px; font-size: 17px; font-weight: 600 }
p.hint { margin: 0 0 18px; font-size: 13px; opacity: .72 }
label { display: block; font-size: 13px; margin-bottom: 6px; opacity: .85 }
input {
	width: 100%; padding: 10px 12px; font: inherit; border-radius: 8px;
	border: 1px solid #cdd1d6; background: transparent; color: inherit;
}
@media (prefers-color-scheme: dark) { input { border-color: #34383f } }
input:focus { outline: 2px solid #247bbf; outline-offset: 1px }
button {
	width: 100%; margin-top: 14px; padding: 10px 12px; font: inherit; font-weight: 600;
	border: 0; border-radius: 8px; background: #247bbf; color: #fff; cursor: pointer;
}
button:disabled { opacity: .55; cursor: default }
#error { margin-top: 12px; font-size: 13px; color: #d43; min-height: 18px }
#status { margin-top: 12px; font-size: 12px; opacity: .65; min-height: 16px }
</style>
</head>
<body>
<main class="card">
	<h1>${title}</h1>
	<p class="hint">${notice}</p>
	<form id="login">
		<label for="password">密码</label>
		<input id="password" type="password" autocomplete="current-password" autofocus${disabled}>
		<button id="submit" type="submit"${disabled}>继续</button>
	</form>
	<div id="error" role="alert"></div>
	<div id="status"></div>
</main>
<script>${BROWSER_CRYPTO_SOURCE}</script>
<script>
(function () {
	var form = document.getElementById('login')
	var field = document.getElementById('password')
	var button = document.getElementById('submit')
	var errorBox = document.getElementById('error')
	var statusBox = document.getElementById('status')
	var iterations = ${DEFAULT_ITERATIONS}
	var secure = ${secure ? 'true' : 'false'}

	function say(message) { errorBox.textContent = message }
	function status(message) { statusBox.textContent = message }

	form.addEventListener('submit', async function (event) {
		event.preventDefault()
		var password = field.value
		if (password === '') { say('请输入密码'); return }
		say('')
		button.disabled = true
		status('正在请求信封…')
		try {
			var salt = crypto.getRandomValues(new Uint8Array(16))
			var query = '?salt=' + encodeURIComponent(B64.encode(salt)) + '&iterations=' + iterations
			var response = await fetch('api/envelope' + query, {
				credentials: 'omit',
				headers: { 'accept': 'application/json' },
			})
			if (!response.ok) throw new Error('服务器拒绝了信封请求（' + response.status + '）')
			var envelope = await response.json()
			status('正在用密码解密…')
			var token = sealOpen(
				password,
				salt,
				B64.decode(envelope.iv),
				B64.decode(envelope.ciphertext),
				B64.decode(envelope.tag),
				envelope.iterations,
			)
			if (token === undefined) {
				button.disabled = false
				status('')
				say('密码不正确')
				return
			}
			status('正在跳转…')
			// The form lives on /login; the Web build only accepts the token on
			// the root path, so the path is replaced rather than kept.
			var target = new URL('/', location.href)
			target.protocol = secure ? 'https:' : 'http:'
			target.search = ''
			target.hash = ''
			target.searchParams.set('token', token)
			location.replace(target.href)
		} catch (failure) {
			button.disabled = false
			status('')
			say(failure && failure.message ? failure.message : String(failure))
		}
	})
})()
</script>
</body>
</html>`
}

/**
 * Start the gate.
 *
 * All routes except `api/envelope` are proxied to the Web build with `Host` and
 * `Origin` rewritten to the loopback authority. That rewrite is what makes the
 * deployment work at all: the Web build's fence compares both headers against
 * the authorities it declared, and a request arriving from a LAN address names
 * an authority the loopback build never declared.
 * @param options - listener facts.
 * @returns a handle with the bound port and a stop function.
 */
export function startGateway(options) {
	const { port, password, token, upstreamHost = '127.0.0.1', upstreamPort, title = 'DeepSeek Harness' } = options
	const upstreamAuthority = `${upstreamHost}:${upstreamPort}`

	/**
	 * Rewrite one authority-bearing header to the loopback authority.
	 *
	 * Only a header that already names this gateway's own origin is rewritten;
	 * a foreign one is passed through untouched so the Web build's own
	 * cross-origin fence still rejects it. Rewriting every `Origin` would
	 * launder a cross-site request into a same-origin one, so the incoming
	 * `Host` is captured before it is replaced.
	 *
	 * Accepted consequence: because `Host` always names the loopback upstream,
	 * the Web build's cookie loses its per-authority binding and becomes shared
	 * across every external address that reaches this gate. That is tolerable
	 * only because the envelope still guards entry; weakening it would turn this
	 * into a security defect. Registered as H5 in `changelog/0011-hacks.md`.
	 * @param headers - the incoming headers, as a mutable copy.
	 */
	const rewriteAuthorities = (headers) => {
		const publicAuthority = headers.host
		if (headers.origin !== undefined) {
			try {
				if (new URL(headers.origin).host === publicAuthority) headers.origin = `http://${upstreamAuthority}`
			} catch {}
		}
		if (headers.referer !== undefined) {
			try {
				const referer = new URL(headers.referer)
				if (referer.host === publicAuthority) {
					referer.host = upstreamAuthority
					headers.referer = referer.href
				}
			} catch {}
		}
		headers.host = upstreamAuthority
	}

	const server = createServer((incoming, outgoing) => {
		const path = incoming.url ?? '/'
		const pathname = path.split('?')[0]

		if (pathname === '/api/envelope') {
			if (incoming.method !== 'GET' || !sameOrigin(incoming.headers)) {
				outgoing.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
				outgoing.end('forbidden')
				return
			}
			const current = typeof token === 'function' ? token() : token
			if (current === undefined || current === null || current === '') {
				outgoing.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
				outgoing.end(JSON.stringify({ error: 'the Web build has not printed its URL yet' }))
				return
			}
			if (typeof password !== 'function' && (password ?? '') === '') {
				outgoing.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
				outgoing.end(JSON.stringify({ error: 'no password is set' }))
				return
			}
			let query
			try {
				query = new URL(path, 'http://gateway.invalid').searchParams
			} catch {
				outgoing.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
				outgoing.end('bad request')
				return
			}
			let salt
			try {
				salt = Buffer.from(query.get('salt') ?? '', 'base64')
			} catch {
				salt = Buffer.alloc(0)
			}
			if (salt.length !== SALT_BYTES) {
				outgoing.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
				outgoing.end('salt must be 16 bytes')
				return
			}
			const asked = Number(query.get('iterations') ?? DEFAULT_ITERATIONS)
			const iterations = Number.isInteger(asked)
				? Math.min(MAX_ITERATIONS, Math.max(MIN_ITERATIONS, asked))
				: DEFAULT_ITERATIONS
			const secret = typeof password === 'function' ? password() : password
			if (secret === undefined || secret === null || secret === '') {
				outgoing.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
				outgoing.end(JSON.stringify({ error: 'no password is set' }))
				return
			}
			const envelope = seal(secret, salt, current, iterations)
			outgoing.writeHead(200, {
				'content-type': 'application/json; charset=utf-8',
				'cache-control': 'no-store',
				'referrer-policy': 'no-referrer',
			})
			outgoing.end(JSON.stringify(envelope))
			return
		}

		if (pathname === '/login' || pathname === '/login/') {
			const secret = typeof password === 'function' ? password() : password
			outgoing.writeHead(200, {
				'content-type': 'text/html; charset=utf-8',
				'cache-control': 'no-store',
				'referrer-policy': 'no-referrer',
				'x-frame-options': 'DENY',
			})
			outgoing.end(renderPage({
				passwordSet: typeof secret === 'string' && secret !== '',
				secure: false,
				title,
			}))
			return
		}

		// A browser that has not been through the form yet would otherwise be
		// shown the Web build's own "Connect to this Host" page, which asks for
		// a token the visitor cannot obtain — the whole point of this gate is
		// that they never see one. Navigation is therefore redirected to the
		// form, while everything else (API calls, assets, upgrades) is proxied
		// untouched so the Web build keeps deciding what an unauthenticated
		// request deserves.
		//
		// A navigation carrying `token` is the form's own hand-off and must be
		// let through: it has no cookie yet either, so redirecting it would
		// bounce the visitor straight back to the form forever.
		if (wantsPage(incoming) && !new URL(path, 'http://gateway.invalid').searchParams.has('token')) {
			const hasSession = (incoming.headers.cookie ?? '')
				.split(';')
				.some((entry) => SESSION_COOKIE.test(entry.trim().split('=')[0] ?? ''))
			if (!hasSession) {
				outgoing.writeHead(302, {
					location: '/login',
					'cache-control': 'no-store',
					'referrer-policy': 'no-referrer',
				})
				outgoing.end()
				return
			}
		}

		// Everything else is the Web build, under the loopback authority.
		const headers = { ...incoming.headers }
		rewriteAuthorities(headers)
		const upstream = httpRequest({
			host: upstreamHost,
			port: upstreamPort,
			method: incoming.method,
			path,
			headers,
		}, (response) => {
			outgoing.writeHead(response.statusCode ?? 502, response.headers)
			response.pipe(outgoing)
		})
		upstream.on('error', (error) => {
			if (!outgoing.headersSent) outgoing.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
			outgoing.end(`gateway: ${error.message}`)
		})
		incoming.pipe(upstream)
	})

	// WebSocket upgrades carry the same authority, so they get the same rewrite.
	server.on('upgrade', (incoming, socket) => {
		const headers = { ...incoming.headers }
		rewriteAuthorities(headers)
		const upstream = httpRequest({
			host: upstreamHost,
			port: upstreamPort,
			method: incoming.method,
			path: incoming.url,
			headers,
		})
		upstream.on('upgrade', (response, upstreamSocket, upstreamHead) => {
			const lines = [`HTTP/1.1 101 ${response.statusMessage ?? 'Switching Protocols'}`]
			for (const [key, value] of Object.entries(response.headers)) {
				if (Array.isArray(value)) for (const item of value) lines.push(`${key}: ${item}`)
				else if (value !== undefined) lines.push(`${key}: ${value}`)
			}
			socket.write(`${lines.join('\r\n')}\r\n\r\n`)
			if (upstreamHead !== undefined && upstreamHead.length > 0) upstreamSocket.unshift(upstreamHead)
			upstreamSocket.pipe(socket)
			socket.pipe(upstreamSocket)
			upstreamSocket.on('error', () => socket.destroy())
			socket.on('error', () => upstreamSocket.destroy())
		})
		upstream.on('response', (response) => {
			const lines = [`HTTP/1.1 ${response.statusCode ?? 502} ${response.statusMessage ?? ''}`]
			for (const [key, value] of Object.entries(response.headers)) {
				if (Array.isArray(value)) for (const item of value) lines.push(`${key}: ${item}`)
				else if (value !== undefined) lines.push(`${key}: ${value}`)
			}
			socket.write(`${lines.join('\r\n')}\r\n\r\n`)
			socket.destroy()
		})
		upstream.on('error', () => socket.destroy())
		upstream.end()
	})

	return new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen(port, '127.0.0.1', () => {
			server.removeListener('error', reject)
			resolve({
				port: server.address().port,
				stop() {
					return new Promise((done) => {
						server.closeAllConnections?.()
						server.close(() => done())
					})
				},
			})
		})
	})
}

/**
 * Constant-time string comparison, exported for the gateway tests.
 * @param a - first buffer.
 * @param b - second buffer.
 * @returns true when equal.
 */
export function sameBytes(a, b) {
	if (a.length !== b.length) return false
	return timingSafeEqual(a, b)
}

/**
 * The cookie name the Web build would use for one authority, exported so the
 * gateway can be tested against the same naming rule.
 * @param authority - `host:port` as the browser sends it.
 * @returns the cookie name.
 */
export function cookieName(authority) {
	return `dsh-auth-${createHash('sha256').update(authority).digest('base64url')}`
}
