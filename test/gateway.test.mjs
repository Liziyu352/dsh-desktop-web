/**
 * 用 Web 构建的替身端到端演练密码门。
 *
 * 替身会记录它收到的 `Host` 和 `Origin`，这正是密码门的意义所在：来自局域网地址的
 * 请求必须以回环 authority 到达 Web 构建，否则围栏会在 token 还没被考虑之前就拒绝调用。
 *
 * 运行方式：`node test/gateway.test.mjs`（纯 Node，无依赖）。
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

/** `dsh web` 的替身，回显它被请求了什么、带了什么头。 */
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

/** 一次带显式 Host/Origin 的 HTTP 请求，模拟浏览器发送的内容。 */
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

/** 16 个随机字节的 base64，就像页面会发送的那样。 */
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
	// 登录页：存在、no-store，并且内联了密码学实现。
	const page = await call(port, '/login')
	check('login page 200', page.status === 200, `status=${page.status}`)
	check('login page is html', (page.headers['content-type'] ?? '').startsWith('text/html'))
	check('login page is no-store', page.headers['cache-control'] === 'no-store')
	check('login page forbids framing', page.headers['x-frame-options'] === 'DENY')
	check('login page loads the crypto separately', page.body.includes('/crypto.js'))
	check('login page shows the title', page.body.includes('Test Harness'))
	check('login page offers the password field', page.body.includes('type="password"'))
	check('login page carries the gate config', page.body.includes('__GATE_CONFIG__'))

	const crypto = await call(port, '/crypto.js')
	check('crypto asset 200', crypto.status === 200, `status=${crypto.status}`)
	check('crypto asset is javascript', (crypto.headers['content-type'] ?? '').startsWith('text/javascript'))
	check('crypto asset defines the primitives', crypto.body.includes('sealOpen') && crypto.body.includes('pbkdf2Sha256'))

	const css = await call(port, '/index.css')
	check('stylesheet 200', css.status === 200, `status=${css.status}`)
	check('stylesheet is css', (css.headers['content-type'] ?? '').startsWith('text/css'))

	const behaviour = await call(port, '/main.js')
	check('form script 200', behaviour.status === 200, `status=${behaviour.status}`)
	check('form script does not duplicate the crypto', !behaviour.body.includes('pbkdf2Sha256'))

	for (const missing of ['/index.html', '/static/main.js', '/gateway.js']) {
		const probe = await call(port, missing, { headers: { cookie: `dsh-auth-${'A'.repeat(43)}=x` } })
		check(`${missing} is not served from disk`, probe.body.includes('upstream'), `status=${probe.status}`)
	}

	// 缺少密码时，表单被禁用并有相应提示。
	const bare = await startGateway({ port: 0, password: '', token: () => TOKEN, upstreamPort: upstream.port })
	const barePage = await call(bare.port, '/login')
	const bareEnvelope = await call(bare.port, '/api/envelope?salt=AAAAAAAAAAAAAAAAAAAAAA%3D%3D')
	await bare.stop()
	check('no-password page says so', barePage.body.includes('尚未在设置页设置密码'))
	check('no-password form is disabled', barePage.body.includes(' disabled'))
	check('no-password envelope 503', bareEnvelope.status === 503, `status=${bareEnvelope.status}`)

	// 信封的往返。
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

	// 盐必须恰好 16 字节，轮数必须被限制。
	const shortSalt = await call(port, '/api/envelope?salt=AAAA')
	check('short salt rejected', shortSalt.status === 400, `status=${shortSalt.status}`)
	const clamped = await call(port, `/api/envelope?salt=${encodeURIComponent(encoded)}&iterations=1`)
	const clampedFields = clamped.status === 200 ? JSON.parse(clamped.body) : undefined
	check('iterations floor enforced', clampedFields?.iterations === 10000, `iterations=${clampedFields?.iterations}`)
	const overClamped = await call(port, `/api/envelope?salt=${encodeURIComponent(encoded)}&iterations=99999999`)
	const overFields = overClamped.status === 200 ? JSON.parse(overClamped.body) : undefined
	check('iterations ceiling enforced', overFields?.iterations === 600000, `iterations=${overFields?.iterations}`)

	// 跨站请求即使没有 Origin 也要被拒绝。
	const crossSite = await call(port, `/api/envelope?salt=${encodeURIComponent(encoded)}`, { headers: { 'sec-fetch-site': 'cross-site' } })
	check('cross-site envelope refused', crossSite.status === 403, `status=${crossSite.status}`)
	const foreignOrigin = await call(port, `/api/envelope?salt=${encodeURIComponent(encoded)}`, { origin: 'http://evil.example' })
	check('foreign Origin refused', foreignOrigin.status === 403, `status=${foreignOrigin.status}`)
	const same = await call(port, `/api/envelope?salt=${encodeURIComponent(encoded)}`, { origin: `http://127.0.0.1:${port}` })
	check('same Origin allowed', same.status === 200, `status=${same.status}`)

	// Web 构建打印 URL 之前，没有东西可封。
	token.value = ''
	const pending = await call(port, `/api/envelope?salt=${encodeURIComponent(encoded)}`)
	check('pending token 503', pending.status === 503, `status=${pending.status}`)
	token.value = TOKEN

	// 代理路径：Host 和 Origin 被改写为回环 authority。
	const proxied = await call(port, '/?token=abc', { host: '10.51.123.216:39000', origin: 'http://10.51.123.216:39000' })
	const seen = upstream.seen[upstream.seen.length - 1]
	check('proxy passes the request through', proxied.status === 200, `status=${proxied.status}`)
	check('proxy rewrites Host', seen?.host === `127.0.0.1:${upstream.port}`, `host=${seen?.host}`)
	check('proxy rewrites Origin', seen?.origin === `http://127.0.0.1:${upstream.port}`, `origin=${seen?.origin}`)
	check('proxy keeps the path and query', seen?.url === '/?token=abc', `url=${seen?.url}`)
	check('proxy returns the upstream body', proxied.body.includes('upstream /?token=abc'))

	// 没有凭据的访问者拿到的是一个说明该做什么的页面，
	// 而不是 Web 构建自带的「Connect to this Host」——那个页面要一个他们拿不到的 token。
	const navigating = { accept: 'text/html,application/xhtml+xml', 'sec-fetch-mode': 'navigate' }
	const cold = await call(port, '/', { headers: navigating })
	check('cold visit is refused', cold.status === 401, `status=${cold.status}`)
	check('cold visit explains the password page', cold.body.includes('前往密码页'), `body=${cold.body.slice(0, 80)}`)
	check('cold visit is not cached', cold.headers['cache-control'] === 'no-store')
	check('cold visit never reaches the Web build', !cold.body.includes('upstream'))

	// 同一套拒绝不区分请求者想要什么：拿不到凭据就是拿不到。
	for (const request of [
		{ name: 'JSON fetch', headers: { accept: 'application/json', 'sec-fetch-mode': 'cors' } },
		{ name: 'asset request', headers: { accept: '*/*' } },
		{ name: 'POST', method: 'POST', headers: { accept: 'text/html' } },
	]) {
		const refused = await call(port, '/', request)
		check(`${request.name} is refused too`, refused.status === 401, `status=${refused.status}`)
		check(`${request.name} never reaches the Web build`, !refused.body.includes('upstream'))
	}

	// 表单自己的交接带着 token、却还没有 cookie，必须放行。
	const handoff = await call(port, '/?token=abc', { headers: navigating })
	check('token hand-off is proxied', handoff.status === 200, `status=${handoff.status}`)

	// 有了会话，一切都归 Web 构建处理。
	const session = { cookie: `dsh-auth-${'A'.repeat(43)}=x` }
	const warm = await call(port, '/', { headers: session })
	check('visit with a session is proxied', warm.status === 200, `status=${warm.status}`)
	const warmAsset = await call(port, '/assets/app.js', { headers: { ...session, accept: '*/*' } })
	check('asset with a session is proxied', warmAsset.status === 200, `status=${warmAsset.status}`)
	const otherCookie = await call(port, '/', { headers: { cookie: 'theme=dark' } })
	check('an unrelated cookie is not a session', otherCookie.status === 401, `status=${otherCookie.status}`)

	// cookie 名与 Web 构建使用的规则一致。
	check('cookie name is derived from the authority', cookieName('127.0.0.1:3080') === `dsh-auth-${Buffer.from(
		// authority 的 sha256，base64url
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
