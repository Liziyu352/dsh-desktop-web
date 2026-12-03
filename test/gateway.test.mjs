/**
 * Exercise the password gate end to end against a stand-in for the Web build.
 *
 * The stand-in records the `Host` and `Origin` it receives, which is the whole
 * point of the gate: a request from a LAN address has to arrive at the Web
 * build under the loopback authority, or its fence rejects the call before the
 * token is even considered.
 *
 * Run with `node test/gateway.test.mjs` (plain Node, no dependencies).
 */

import { createServer, request as httpRequest } from 'node:http'
import { BROWSER_CRYPTO_SOURCE } from '../browser-crypto.js'
import { startGateway, cookieName } from '../gateway.js'

const api = new Function(`${BROWSER_CRYPTO_SOURCE}
return { sealOpen, B64 }`)()

const TOKEN = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v'
const PASSWORD = 'correct horse battery staple'

let failures = 0
function check(name, ok, detail = '') {
	if (ok) {
		console.log(`ok   ${name}`)
		return
	}
	failures += 1
	console.log(`FAIL ${name}${detail === '' ? '' : `\n${detail}`}`)
}

/** A stand-in for `dsh web` that echoes what it was asked and with what headers. */
function startUpstream() {
	const seen = []
	const server = createServer((incoming, outgoing) => {
		seen.push({ url: incoming.url, host: incoming.headers.host, origin: incoming.headers.origin })
		outgoing.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
		outgoing.end(`upstream ${incoming.url} host=${incoming.headers.host}`)
	})
	server.on('upgrade', (incoming, socket) => {
		seen.push({ url: incoming.url, host: incoming.headers.host, origin: incoming.headers.origin, upgrade: true })
		socket.end()
	})
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, seen, close: () => new Promise((done) => server.close(() => done()) ) }))
	})
}

/** One HTTP request with explicit Host/Origin, mirroring what a browser sends. */
function call(port, path, options = {}) {
	const { method = 'GET', host = `127.0.0.1:${port}`, origin, headers = {} } = options
	return new Promise((resolve, reject) => {
		const request = httpRequest({ host: '127.0.0.1', port, method, path, headers: { host, ...(origin === undefined ? {} : { origin }), ...headers } }, (response) => {
			const chunks = []
			response.on('data', (chunk) => chunks.push(chunk))
			response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }))
		})
		request.on('error', reject)
		request.end()
	})
}

/** 16 random bytes, base64, as the page would send them. */
function makeSalt() {
	const salt = new Uint8Array(16)
	for (let index = 0; index < salt.length; index += 1) salt[index] = (index * 37 + 11) & 0xff
	return salt
}

const upstream = await startUpstream()
const password = { value: PASSWORD }
const token = { value: TOKEN }
const gateway = await startGateway({
	port: 0,
	password: () => password.value,
	token: () => token.value,
	upstreamPort: upstream.port,
	title: 'Test Harness',
})
const port = gateway.port

try {
	// The login page: present, no-store, and carrying the crypto inline.
	const page = await call(port, '/login')
	check('login page 200', page.status === 200, `status=${page.status}`)
	check('login page is html', (page.headers['content-type'] ?? '').startsWith('text/html'))
	check('login page is no-store', page.headers['cache-control'] === 'no-store')
	check('login page forbids framing', page.headers['x-frame-options'] === 'DENY')
	check('login page inlines the crypto', page.body.includes('sealOpen') && page.body.includes('pbkdf2Sha256'))
	check('login page shows the title', page.body.includes('Test Harness'))
	check('login page offers the password field', page.body.includes('type="password"'))

	// A missing password disables the form and says so.
	const bare = await startGateway({ port: 0, password: '', token: () => TOKEN, upstreamPort: upstream.port })
	const barePage = await call(bare.port, '/login')
	const bareEnvelope = await call(bare.port, '/api/envelope?salt=AAAAAAAAAAAAAAAAAAAAAA%3D%3D')
	await bare.stop()
	check('no-password page says so', barePage.body.includes('尚未在设置页设置密码'))
	check('no-password form is disabled', barePage.body.includes(' disabled'))
	check('no-password envelope 503', bareEnvelope.status === 503, `status=${bareEnvelope.status}`)

	// The envelope round trip.
	const salt = makeSalt()
	const encoded = Buffer.from(salt).toString('base64')
	const envelope = await call(port, `/api/envelope?salt=${encodeURIComponent(encoded)}&iterations=10000`)
	check('envelope 200', envelope.status === 200, `status=${envelope.status}`)
	check('envelope is no-store', envelope.headers['cache-control'] === 'no-store')
	let fields
	try {
		fields = JSON.parse(envelope.body)
	} catch {
		fields = undefined
	}
	check('envelope is JSON', fields !== undefined, envelope.body.slice(0, 120))
	check('envelope carries the iterations', fields?.iterations === 10000, `iterations=${fields?.iterations}`)

	const opened = fields === undefined ? undefined : api.sealOpen(
		PASSWORD,
		salt,
		api.B64.decode(fields.iv),
		api.B64.decode(fields.ciphertext),
		api.B64.decode(fields.tag),
		fields.iterations,
	)
	check('envelope opens to the token', opened === TOKEN, `opened=${String(opened)}`)
	const reopened = fields === undefined ? undefined : api.sealOpen(
		'wrong password',
		salt,
		api.B64.decode(fields.iv),
		api.B64.decode(fields.ciphertext),
		api.B64.decode(fields.tag),
		fields.iterations,
	)
	check('wrong password opens nothing', reopened === undefined, `opened=${String(reopened)}`)

	// The salt must be exactly 16 bytes, and iterations must be clamped.
	const shortSalt = await call(port, '/api/envelope?salt=AAAA')
	check('short salt rejected', shortSalt.status === 400, `status=${shortSalt.status}`)
	const clamped = await call(port, `/api/envelope?salt=${encodeURIComponent(encoded)}&iterations=1`)
	const clampedFields = clamped.status === 200 ? JSON.parse(clamped.body) : undefined
	check('iterations floor enforced', clampedFields?.iterations === 10000, `iterations=${clampedFields?.iterations}`)
	const overClamped = await call(port, `/api/envelope?salt=${encodeURIComponent(encoded)}&iterations=99999999`)
	const overFields = overClamped.status === 200 ? JSON.parse(overClamped.body) : undefined
	check('iterations ceiling enforced', overFields?.iterations === 600000, `iterations=${overFields?.iterations}`)

	// Cross-site requests are refused even though they carry no Origin.
	const crossSite = await call(port, `/api/envelope?salt=${encodeURIComponent(encoded)}`, { headers: { 'sec-fetch-site': 'cross-site' } })
	check('cross-site envelope refused', crossSite.status === 403, `status=${crossSite.status}`)
	const foreignOrigin = await call(port, `/api/envelope?salt=${encodeURIComponent(encoded)}`, { origin: 'http://evil.example' })
	check('foreign Origin refused', foreignOrigin.status === 403, `status=${foreignOrigin.status}`)
	const same = await call(port, `/api/envelope?salt=${encodeURIComponent(encoded)}`, { origin: `http://127.0.0.1:${port}` })
	check('same Origin allowed', same.status === 200, `status=${same.status}`)

	// Before the Web build prints its URL there is nothing to seal.
	token.value = ''
	const pending = await call(port, `/api/envelope?salt=${encodeURIComponent(encoded)}`)
	check('pending token 503', pending.status === 503, `status=${pending.status}`)
	token.value = TOKEN

	// Proxy path: Host and Origin are rewritten to the loopback authority.
	const proxied = await call(port, '/?token=abc', { host: '10.51.123.216:39000', origin: 'http://10.51.123.216:39000' })
	const seen = upstream.seen[upstream.seen.length - 1]
	check('proxy passes the request through', proxied.status === 200, `status=${proxied.status}`)
	check('proxy rewrites Host', seen?.host === `127.0.0.1:${upstream.port}`, `host=${seen?.host}`)
	check('proxy rewrites Origin', seen?.origin === `http://127.0.0.1:${upstream.port}`, `origin=${seen?.origin}`)
	check('proxy keeps the path and query', seen?.url === '/?token=abc', `url=${seen?.url}`)
	check('proxy returns the upstream body', proxied.body.includes('upstream /?token=abc'))

	// A visitor who has not been through the form must see the form, not the
	// Web build's own "Connect to this Host" page.
	const navigating = { accept: 'text/html,application/xhtml+xml', 'sec-fetch-mode': 'navigate' }
	const cold = await call(port, '/', { headers: navigating })
	check('cold navigation redirects to the form', cold.status === 302, `status=${cold.status}`)
	check('cold navigation targets /login', cold.headers.location === '/login', `location=${cold.headers.location}`)
	check('cold navigation is not cached', cold.headers['cache-control'] === 'no-store')

	// The form's own hand-off carries the token and no cookie yet; redirecting
	// it would bounce the visitor back to the form forever.
	const handoff = await call(port, '/?token=abc', { headers: navigating })
	check('token hand-off is proxied', handoff.status === 200, `status=${handoff.status}`)

	// With a session the navigation is the Web build's business again.
	const session = { ...navigating, cookie: `dsh-auth-${'A'.repeat(43)}=x` }
	const warm = await call(port, '/', { headers: session })
	check('navigation with a session is proxied', warm.status === 200, `status=${warm.status}`)

	// A request that is not a navigation keeps reaching the Web build, which is
	// what produces the 401 the client code knows how to handle.
	const fetching = await call(port, '/', { headers: { accept: 'application/json', 'sec-fetch-mode': 'cors' } })
	check('non-navigation is not redirected', fetching.status === 200, `status=${fetching.status}`)
	const asset = await call(port, '/assets/app.js', { headers: { accept: '*/*' } })
	check('asset request is not redirected', asset.status === 200, `status=${asset.status}`)

	// The cookie name matches the rule the Web build uses.
	check('cookie name is derived from the authority', cookieName('127.0.0.1:3080') === `dsh-auth-${Buffer.from(
		// sha256 of the authority, base64url
		(await import('node:crypto')).createHash('sha256').update('127.0.0.1:3080').digest(),
	).toString('base64url')}`)
} finally {
	await gateway.stop()
	await upstream.close()
}

if (failures === 0) console.log('all gateway checks pass')
else {
	console.log(`${failures} gateway check(s) failed`)
	process.exitCode = 1
}
