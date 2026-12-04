/**
 * dsh-desktop-web —— 位于回环 Web 构建之前的密码门。
 *
 * Web 构建用 URL 里的 launch token 做鉴权。那个 token 只有能连到服务器的机器才用得上，
 * 所以把端口暴露出去并不会改变谁能读取它：网络上的任何人都能连接，而 URL 里的明文
 * token 是谁都能复制的凭据。
 *
 * 本模块把 token 变成只有知道密码的人才能读到的东西。浏览器从不直接收到与密码绑定的
 * 秘密：它请求一个信封，在本地派生出同样的密钥，然后解开信封。密码本身从不传输，
 * 这里没有任何请求会携带它。
 *
 * 信封在服务端用 `node:crypto` 构造；浏览器用 `browser-crypto.js` 中零依赖的实现打开，
 * 因为像 `http://192.168.1.5:39000` 这样的局域网地址不是安全上下文，那里没有
 * `crypto.subtle`。
 *
 * @module dsh-desktop-web/gateway
 */

import { createHash, createHmac, randomBytes, pbkdf2Sync, createCipheriv, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BROWSER_CRYPTO_SOURCE } from './browser-crypto.js'

/** 页面与服务端约定的 PBKDF2 轮数。 */
const DEFAULT_ITERATIONS = 210_000

/** 客户端可以要求的最小轮数；低于此值，工作量因子就没有意义。 */
const MIN_ITERATIONS = 10_000

/** 客户端可以要求的最大轮数；高于此值，页面可能拖垮宿主。 */
const MAX_ITERATIONS = 600_000

/** 页面必须提供的盐的字节数。 */
const SALT_BYTES = 16

/** AES-256 密钥与 HMAC 密钥各自的字节数。 */
const KEY_BYTES = 32

/**
 * Web 构建在 token 被接受后设置的 cookie。
 *
 * 名字是 `dsh-auth-` 加上 authority 的哈希，所以后缀并不是本网关要计算的值——
 * 它只关心是否存在这样一个 cookie。没有携带它的请求从未走完表单，
 * 于是网关用说明页拒绝（页上有去表单的链接），而不是让 Web 构建回答 401。
 * 这个启发式本身及其代价登记为 H6。
 */
const SESSION_COOKIE = /^dsh-auth-[A-Za-z0-9_-]{43}$/u

/**
 * 登录页资源所在的目录。
 *
 * 用 `fileURLToPath` 而不是 `import.meta.dirname`：后者要 Node 20.11，
 * 而 `engines` 承诺的是 20 起，不能为一行更短的写法把低版本用户挡在门外。
 */
const STATIC_DIR = join(fileURLToPath(new URL('.', import.meta.url)), 'static')

/**
 * 登录页自己拥有的路径。
 *
 * 这是唯一不经过 Web 构建、也不要求会话的一组路径：表单必须在拿到 token 之前就能打开。
 * 每个条目是"磁盘上的文件名 + 内容类型"，路径本身由 `gateway.js` 决定，不由磁盘决定。
 */
const STATIC_FILES = {
	'/login': ['index.html', 'text/html; charset=utf-8'],
	'/login/': ['index.html', 'text/html; charset=utf-8'],
	'/index.css': ['index.css', 'text/css; charset=utf-8'],
	'/main.js': ['main.js', 'text/javascript; charset=utf-8'],
}

/**
 * 由 `browser-crypto.js` 生成的那一段脚本的路径。
 *
 * 它不放在 `static/` 里：那段源码要被 `test/browser-crypto.test.mjs` 在 Node 下用
 * 随机向量逐项对照 `node:crypto`，把同一份文本复制成静态文件等于制造两处真相。
 */
const CRYPTO_PATH = '/crypto.js'

/**
 * 读取一个登录页资源。
 *
 * 每次请求重新读盘，而不是启动时缓存：这些文件是给人增量修改的，
 * 缓存会让"改完为什么没生效"变成新的谜。
 * @param name - `static/` 下的文件名。
 * @returns 文件内容。
 */
function readStatic(name) {
	return readFileSync(join(STATIC_DIR, name))
}

/**
 * 转义插入 HTML 模板的文本。
 * @param text - 原始文本。
 * @returns 可安全放进 HTML 的文本。
 */
function escapeHtml(text) {
	return String(text)
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
}

/**
 * 从密码派生信封密钥。
 *
 * 输出一分为二：前 32 字节驱动 AES-256-CTR，后 32 字节用于认证信封。
 * 用一次 PBKDF2 调用同时派生两者，页面就只需做一次昂贵计算。
 * @param password - 操作者的密码。
 * @param salt - 页面选定的、每次请求不同的盐。
 * @param iterations - PBKDF2 轮数。
 * @returns 64 字节的密钥材料。
 */
function derive(password, salt, iterations) {
	return pbkdf2Sync(password, salt, iterations, KEY_BYTES * 2, 'sha256')
}

/**
 * 为某个页面封住 launch token，并把它绑定到该页面选的盐上。
 *
 * 明文是 `salt || token`，所以密码错误时，即便 tag 校验已先拒绝了信封，仍会再有
 * 一次常量时间的盐校验失败。两道独立校验意味着页面不会被骗着用垃圾 token 跳转。
 * @param password - 操作者的密码。
 * @param salt - 页面发来的 16 个字节。
 * @param token - 要隐藏的 launch token。
 * @param iterations - PBKDF2 轮数。
 * @returns 信封各字段，均为 base64。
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
 * 拒绝并非来自本网关所服务页面的请求。
 *
 * 页面来自同源，所以跨站的 `Origin` 在这里绝不合法；
 * `sec-fetch-site` 则捕获那些省略了 `Origin` 的导航。
 * @param headers - 请求头。
 * @returns 请求可以继续时返回 true。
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
 * 渲染登录页。
 *
 * 页面本体在 `static/index.html`，样式在 `static/index.css`，行为在 `static/main.js`，
 * 这里只负责把三处占位换成这次请求的值。密码学那一段从 `BROWSER_CRYPTO_SOURCE`
 * 走 `/crypto.js`，理由见 `CRYPTO_PATH`。
 * @param options - 页面所需信息。
 * @returns HTML 文档。
 */
function renderLogin(options) {
	const { passwordSet, secure, title } = options
	const notice = passwordSet
		? '输入密码以继续。密码只在本页使用，不会发送到服务器。'
		: '尚未在设置页设置密码，远程访问已关闭。'
	const config = JSON.stringify({ iterations: DEFAULT_ITERATIONS, secure: secure === true })
	return readStatic('index.html')
		.toString('utf8')
		.replaceAll('{{TITLE}}', escapeHtml(title))
		.replaceAll('{{NOTICE}}', escapeHtml(notice))
		.replaceAll('{{CONFIG}}', config)
		.replaceAll('{{DISABLED}}', passwordSet ? '' : ' disabled')
}

/**
 * 没有凭据时给出的回应。
 *
 * 它不猜测请求者想要 HTML 还是 JSON：过了这道门只有两种身份——拿着 token 交回凭据的，
 * 和已经带着会话的。其余一概拒绝，并把该走的那一步说出来。
 */
const REFUSAL_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>需要密码</title>
<link rel="stylesheet" href="/index.css">
</head>
<body>
<main class="card">
	<h1>需要密码</h1>
	<p class="hint">这个端口只提供已登录的访问。先输入密码，拿到凭据后再打开原来的地址。</p>
	<p class="hint"><a href="/login">前往密码页</a></p>
</main>
</body>
</html>
`

/**
 * 启动密码门。
 *
 * 除 `api/envelope` 外的所有路由都被代理到 Web 构建，`Host` 和 `Origin` 被改写为
 * 回环 authority。这次改写正是这套部署能工作的关键：Web 构建的围栏会把两个头与它
 * 声明过的 authority 比对，而从局域网地址过来的请求带的是一个回环构建从未声明的
 * authority。
 * @param options - 监听器所需信息。
 * @returns 带已绑定端口和停止函数的句柄。
 */
export function startGateway(options) {
	const { port, password, token, upstreamHost = '127.0.0.1', upstreamPort, title = 'DeepSeek Harness' } = options
	const upstreamAuthority = `${upstreamHost}:${upstreamPort}`

	/**
	 * 把一个带 authority 的请求头改写为回环 authority。
	 *
	 * 只改写本就指向本网关自身来源的头；外来的头原样透传，让 Web 构建自己的
	 * 跨域围栏继续拒绝它。无条件改写所有 `Origin` 会把跨站请求洗成同源请求，
	 * 所以在替换之前先保存进来的 `Host`。
	 *
	 * 一个被接受的结果：由于 `Host` 始终指向回环上游，Web 构建的 cookie 失去了
	 * 按 authority 绑定的特性，变成在所有能到达本网关的外部地址之间共享。
	 * 这只有在信封仍然守住入口时才可接受；削弱这一点就会变成安全缺陷。
	 * 在 `docs/hacks.md` 中登记为 H5。
	 * @param headers - 进来的请求头，以可变副本形式传入。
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

		if (pathname === CRYPTO_PATH) {
			const body = Buffer.from(BROWSER_CRYPTO_SOURCE, 'utf8')
			outgoing.writeHead(200, {
				'content-type': 'text/javascript; charset=utf-8',
				'content-length': String(body.length),
				'cache-control': 'no-store',
			})
			outgoing.end(body)
			return
		}

		const asset = STATIC_FILES[pathname]
		if (asset !== undefined) {
			let body
			try {
				body = readStatic(asset[0])
			} catch (error) {
				outgoing.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
				outgoing.end(`gateway: ${error.message}`)
				return
			}
			if (asset[1].startsWith('text/html')) {
				const secret = typeof password === 'function' ? password() : password
				body = Buffer.from(renderLogin({
					passwordSet: typeof secret === 'string' && secret !== '',
					secure: false,
					title,
				}), 'utf8')
			}
			outgoing.writeHead(200, {
				'content-type': asset[1],
				'content-length': String(body.length),
				'cache-control': 'no-store',
				'referrer-policy': 'no-referrer',
				'x-frame-options': 'DENY',
			})
			outgoing.end(body)
			return
		}

		// 到这里只剩两种正当身份：拿着 `token` 回来交接的浏览器，
		// 和已经在先前某次访问中取得会话 cookie 的浏览器。
		//
		// 不再猜"这是不是导航"。猜错的代价是双向的：把导航认成资源调用，
		// 访问者会看到 Web 构建自带的「Connect to this Host」页面——那个页面要一个
		// 他们拿不到的 token；把资源调用认成导航，客户端代码会拿到一段 HTML
		// 而不是它期待的 401，于是从可恢复状态变成解析错误。
		// 与其在这两者之间挑一个更常见的错，不如对两者都说实话：
		// 没有凭据就是没有凭据，给一个说明该做什么的页面。
		const handedOver = new URL(path, 'http://gateway.invalid').searchParams.has('token')
		if (!handedOver) {
			const hasSession = (incoming.headers.cookie ?? '')
				.split(';')
				.some((entry) => SESSION_COOKIE.test(entry.trim().split('=')[0] ?? ''))
			if (!hasSession) {
				outgoing.writeHead(401, {
					'content-type': 'text/html; charset=utf-8',
					'cache-control': 'no-store',
					'referrer-policy': 'no-referrer',
					'x-frame-options': 'DENY',
				})
				outgoing.end(REFUSAL_PAGE)
				return
			}
		}

		// 其余一切都属于 Web 构建，在回环 authority 之下。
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

	// WebSocket 升级携带同样的 authority，所以也做同样的改写。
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
 * 常量时间字符串比较，导出供网关测试使用。
 * @param a - 第一个缓冲区。
 * @param b - 第二个缓冲区。
 * @returns 相等时返回 true。
 */
export function sameBytes(a, b) {
	if (a.length !== b.length) return false
	return timingSafeEqual(a, b)
}

/**
 * Web 构建会为某个 authority 使用的 cookie 名，导出以便网关按同样的命名规则测试。
 * @param authority - 浏览器发来的 `host:port`。
 * @returns cookie 名。
 */
export function cookieName(authority) {
	return `dsh-auth-${createHash('sha256').update(authority).digest('base64url')}`
}
