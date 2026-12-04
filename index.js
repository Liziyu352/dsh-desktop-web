/**
 * dsh-desktop-web —— 在 Desktop 启动时运行一次 `dsh web`。
 *
 * Desktop 应用本身就是运行在 `desktop` profile 上的 Web runtime。
 * 这个 bundle 增加一行逻辑：当当前运行的 profile 是 `desktop` 时，启动一个
 * `dsh web`（即 `dsh --profile web`），它提供 DeepSeek Harness 的浏览器界面，
 * 并把该进程打印出的已鉴权 URL 记录到 `$DSH_HOME/desktop-autoweb.url`。
 *
 * 在其他任何 profile 下这一行都保持惰性——尤其是 `web`，也就是被启动的子进程
 * 自己所使用的那个 profile——因此不会形成 spawn 链。
 *
 * @module dsh-desktop-web
 */

import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, readlinkSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, networkInterfaces } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { findSocat, startForwarder } from './forwarder.js'
import { startGateway } from './gateway.js'

/** 稳定的 Cordis 插件名。 */
export const name = 'desktop-autoweb'

/** 当前 profile 的信息；`name` 是本进程启动所处的 profile。 */
export const inject = ['profileContext']

/**
 * 正在运行的安装包在 manifest 中的名字。
 *
 * 打包好的 Desktop runtime 把 `@deepseek-ai/dsh` 放在自己的 `node_modules` 里，
 * 而开发检出把它放在 `apps/cli`。两者是同一个包，所以能标识它们的是名字——
 * 目录形态不是。
 */
const DSH_PACKAGE_NAME = '@deepseek-ai/dsh'

/**
 * 读取包名而不抛错。
 * @param dir - 候选的包目录。
 * @returns manifest 中的名字；文件缺失或不可读时返回 undefined。
 */
function packageNameOf(dir) {
	try {
		const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
		return typeof manifest?.name === 'string' ? manifest.name : undefined
	} catch {
		return undefined
	}
}

/**
 * 从某个文件向上走，直到所处包就是 dsh 安装包。
 *
 * 这是普通的 Node 包查找，不是搜索：一个包拥有其目录下所有文件，
 * 所以向上遇到的第一个 manifest 就是该文件*所属*的那个包。跳数上限只是为了
 * 约束畸形目录树。
 * @param file - 安装包内的某个文件（CLI 入口、本模块）。
 * @returns 安装包目录，或 undefined。
 */
function walkToDsh(file) {
	let dir = dirname(resolve(file))
	for (let hops = 0; hops < 12; hops += 1) {
		if (packageNameOf(dir) === DSH_PACKAGE_NAME) return dir
		const parent = dirname(dir)
		if (parent === dir) return undefined
		dir = parent
	}
	return undefined
}

/**
 * 启动当前进程所依赖的安装包。
 *
 * 有两个事实能确定它，而且都是事实而非偏好：
 *
 * 1. `DSH_INSTALL_DIR`，前提是它指向的目录 manifest 确实是 `@deepseek-ai/dsh`。
 *    shell 包装器会导出它，所以从那个 shell 启动的任何 `dsh` 都带有它。
 *    之所以还要拿 manifest 校验，是因为它会被子进程继承，可能比它所指的检出活得更久。
 * 2. `process.argv[1]`，也就是 Node 被调用时传入的文件。无论开发检出还是打包 runtime，
 *    `dsh` 都以 `node --import tsx/esm <cli>/bin.ts` 的方式运行 CLI，所以那个文件
 *    按构造就位于安装包内。
 *
 * 哪个先给出答案，它就是完整答案；这里没有第三种猜测。
 * 打包的 `resources/app.asar` 布局*不*在参考之列，因为在插件内部无法验证它，
 * 而伸手去够它，正是让这个插件连报两天 `settings unavailable` 的错误——见 `changelog/`。
 *
 * @returns 安装包目录；两个事实都不成立时返回 undefined（例如 Electron 主进程，
 *   它的 argv 是应用本身）。
 */
function installAnchor() {
	const fromEnv = process.env.DSH_INSTALL_DIR
	if (fromEnv !== undefined && fromEnv !== '' && packageNameOf(fromEnv) === DSH_PACKAGE_NAME) return fromEnv
	if (process.argv[1] !== undefined) {
		const fromArgv = walkToDsh(process.argv[1])
		if (fromArgv !== undefined) return fromArgv
	}
	return undefined
}

/**
 * 从安装包加载 schema 构造器。
 *
 * 这里直接用 `import … from '@deepseek-ai/schemastery'` 会失败：Node 会把链接进来的
 * 插件归一化为真实路径，然后从检出目录向上走，而它的任何层级都没有 `node_modules`。
 * 通过安装包解析则可行，因为 `@deepseek-ai/dsh` 把 schemastery 声明为依赖——
 * 所以那个包能解析到哪里，schemastery 也能解析到哪里。正是这条不变式，让一次尝试
 * 就足够，也让这个函数不去遍历候选目录列表：遍历会从并非安装包的目录报告成功，
 * 而那恰恰是要防的失败模式。
 *
 * 缺少 schema 并不致命——插件不导出 `Config` 时 Cordis 会完全跳过校验——
 * 但设置页的表单是从那个 schema 推导的，所以缺失要报告出来，而不是藏起来。
 * @returns schemastery 的默认导出，或 `undefined`。
 */
function loadSchemastery() {
	const anchor = installAnchor()
	if (anchor === undefined) {
		console.error(
			'desktop-autoweb: settings unavailable, the installation package is unknown: '
			+ 'neither DSH_INSTALL_DIR nor the file in process.argv[1] leads to a @deepseek-ai/dsh manifest',
		)
		return undefined
	}
	try {
		const resolveFrom = createRequire(join(anchor, 'package.json'))
		const loaded = resolveFrom('@deepseek-ai/schemastery')
		const schema = typeof loaded === 'function' ? loaded : loaded?.default
		if (schema === undefined) throw new Error('the module exports no schema builder')
		return schema
	} catch (error) {
		console.error(`desktop-autoweb: settings unavailable, ${anchor}: ${error.message}`)
		return undefined
	}
}

const z = loadSchemastery()

/**
 * 可编辑字段。只有 `.volatile()` 字段会进入设置表单，且改动无需重启即生效。
 * 字段含义、默认值与相互关系集中在 `docs/variables.md` §1.3；此处只留最短说明。
 * 安装包无法提供 schema 构造器时为 `undefined`：插件照常启动、照常服务，只是没有设置页。
 */
export const Config = z === undefined ? undefined : z.object({
	/** Web 构建自己监听的端口；`0` = 系统选。web profile 下由宿主决定，此字段不生效。 */
	port: z.number().step(1).min(0).max(65535).default(0).volatile(),
	/** 实验性：让 Web 构建基于 Desktop profile 启动。 */
	sharedProfile: z.boolean().default(false).volatile(),
	/** 子进程起来后是否打开浏览器窗口。 */
	openBrowser: z.boolean().default(true),
	/** 对外监听端口；`0` = 不对外。 */
	publicPort: z.number().step(1).min(0).max(65535).default(0).volatile(),
	/** 密码门端口；`0` = 系统选。 */
	gatePort: z.number().step(1).min(0).max(65535).default(0).volatile(),
	/** 口令；空 = 关闭密码门。 */
	password: z.string().default('').volatile(),
	/** 来源白名单（IPv4 / CIDR）；空 = 放行所有人。 */
	acl: z.string().default('').volatile(),
	/** 打开后白名单也约束本机。 */
	forceProxy: z.boolean().default(false).volatile(),
	/** `socat` 的完整路径；空 = 走 `PATH` 找裸名 `socat`。 */
	socatPath: z.string().default('').volatile(),
})

/** 给子进程设置，防止嵌套加载再拉起第三个服务。 */
const CHILD_MARK = 'DSH_DESKTOP_AUTOWEB_CHILD'

/** 保存本行所启动的 Web 构建 URL 的文件。 */
const URL_FILE = 'desktop-autoweb.url'

/** `@deepseek-ai/dsh-web-app` 在 `printUrl` 打开时打印的那一行。 */
const URL_LINE = /^dsh web: (\S+)$/u

/**
 * 设置页从这里了解插件在做什么。
 *
 * 页面运行在浏览器里：它看不到 `profileContext`，也没有渠道询问密码门是否起来。
 * 在 UI 其余部分已经持有的 cookie 之下，一条 exact 路由就能回答这两个问题。
 */
const STATUS_PATH = '/desktop-web/status'

/**
 * 本宿主进程可能拥有的唯一子进程。这是进程生命周期状态，而非插件生命周期状态：
 * 插件重载不得重启它，也不能让旧的服务变成孤儿。
 */
const RUNTIME = Symbol.for('dsh-desktop-web.runtime')

/** 退出与信号钩子安装后置位（见 `installExitHooks`）。 */
const HOOKED = Symbol.for('dsh-desktop-web.hooked')

/**
 * 装一次退出与信号钩子，把这一行拥有的东西全部收掉。
 *
 * `exit` 只在进程自己退出时触发。被 `SIGTERM` 杀掉时不会——而宿主正是这样被
 * 停掉的——于是 `socat` 会留在系统里，继续占着对外端口，下一次启动只能靠
 * 猜它为什么绑不上。这个钩子因此在**两种 profile 下都装**：web 模式下这一行
 * 没有子进程，但它有密码门和转发器。
 *
 * 信号处理里不自己 `process.exit`：宿主的关闭流程由宿主决定。只有当这个信号
 * 原本没有任何监听者时（也就是默认处置会是"终止"），清理完才把信号重新发给
 * 自己，让默认处置照旧生效。
 * @param state - 进程生命周期的运行记录。
 */
function installExitHooks(state) {
	if (globalThis[HOOKED] === true) return
	globalThis[HOOKED] = true
	// 清理要幂等：被信号停掉时先走信号钩子，随后 node 仍会发出 `exit`，
	// 于是同一个 shutdown 会跑第二遍。停两头都是把句柄置空，重复无害，
	// 但日志与 `stop()` 的重复 promise 没有必要。
	let finished = false
	const shutdown = () => {
		if (finished) return
		finished = true
		stopGate(state)
		stopServer(state)
	}
	process.once('exit', shutdown)
	for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
		const alone = process.listenerCount(signal) === 0
		process.once(signal, () => {
			shutdown()
			if (alone) process.kill(process.pid, signal)
		})
	}
}

/**
 * 在设置页出现之前的版本把子进程放在这里。模块重载会换掉这个文件，却不会为
 * 普通的 `apply` 运行 disposer，于是旧版本的服务会作为孤儿存活；`apply` 通过这个
 * key 把它收掉。
 */
const LEGACY_OWNED = Symbol.for('dsh-desktop-web.owned')

/**
 * 共享 Desktop profile 时 Web 构建所启动的 profile。CLI 会直接拒绝
 * `--profile desktop`，所以共享是通过 `$DSH_HOME/profiles/<此名字>` 处的目录联接
 * 和一个 overlay patch 来实现的。
 */
const SHARED_PROFILE = 'desktop-shared'

/** 共享 Desktop profile 期间，写在 URL 文件旁边的 overlay。 */
const SHARED_PATCH_FILE = 'desktop-autoweb.shared.yml'

/**
 * Desktop profile 会按 Electron 载体做自我配置：它的局域网 bundle 绑定通配地址，
 * 它的 connection 块读取一个只存在于那里的服务。离开那个载体，Web runtime 两者都会
 * 拒绝，所以这个 overlay 把服务器重新绑到回环，并重新声明必需的字段。
 */
const SHARED_PATCH = `# Written by dsh-desktop-web — do not edit; it is regenerated on every start.
- id: webserver
  config:
    host: '127.0.0.1'
    port: !!js ctx.webStartup?.port ?? 3080
    compression: gzip
    compressionLevel: 1
    compressionThresholdBytes: 1024
- id: connection
  config:
    trustedHosts: ['127.0.0.1', 'localhost']
`

/**
 * 无论 loader 是否把配置值包装成 volatile 引用，都能读出它。
 * @param config - 该行的配置。
 * @param key - 字段名。
 * @returns 当前值，或 `undefined`。
 */
function field(config, key) {
	const value = config?.[key]
	if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
	return value
}

/**
 * 从启动器自己的报告中获取安装包目录。
 *
 * `ProfileContext.installAnchor` 的文档说明是「dsh 应用包内某个文件的绝对路径
 * （它的 package.json）」，由解析出这个 profile 的启动器决定。
 * 它就是权威——不是环境变量，也不是向上遍历——所以所有运行在 `apply` *内部*的代码
 * 都使用它。
 *
 * 模块级的 schema 加载做不到这一点：`Config` 是一个导出，必须在本模块被导入时构造，
 * 那时还没有任何 context。那段狭窄的窗口，是 `installAnchor` 中的回退仍然必要的唯一地方。
 * @param profile - `profileContext` 服务（如果存在）。
 * @returns 安装包目录；profile 未提供时返回 undefined。
 */
function anchorFromProfile(profile) {
	const reported = profile?.installAnchor
	if (typeof reported !== 'string' || reported === '') return undefined
	// 这个字段指向文件而非目录；它所在的目录才是包。
	const dir = reported.endsWith('package.json') ? dirname(reported) : reported
	return packageNameOf(dir) === DSH_PACKAGE_NAME ? dir : undefined
}

/**
 * 定位 `dsh` 自身运行的 CLI 入口，使子进程以命令行本来会采用的方式启动。
 *
 * 安装包在自己的 `bin` 字段里声明那个入口（`@deepseek-ai/dsh` →
 * `{ "dsh": "lib/bin.js" }`）。读取声明正是关键：`dsh` shim 执行的就是那个文件，
 * 启动别的东西等于启动另一个程序。这也是唯一能同时存活于两种布局的形式——
 * 打包 runtime 和开发检出都把入口放在相对包根的 `lib/bin.js`。
 *
 * Desktop host 包装器（`@deepseek-ai/dsh-desktop-host`）被刻意弃用。它的存在是为了
 * 给 CLI 提供内置包管理器和保留的 `desktop` profile，而 `web` 子进程两者都不需要；
 * 而且它还要读取只有打包应用才附带的 `primary-runtime` 内容。
 *
 * @param anchor - 安装包目录。
 * @returns CLI 脚本路径。
 */
function cliEntry(anchor) {
	const manifest = JSON.parse(readFileSync(join(anchor, 'package.json'), 'utf8'))
	const declared = typeof manifest?.bin === 'string' ? manifest.bin : manifest?.bin?.dsh
	if (typeof declared !== 'string') {
		throw new Error(`${anchor} declares no dsh binary in its manifest`)
	}
	return join(anchor, declared)
}

/**
 * 构造子进程环境：继承父进程，但去掉本 profile 自己的标记——子进程启动的是它自己的
 * profile，不应继承 `desktop` 的那些事实。`DSH_HOME` 是子进程仍需要的一个 `DSH_*`
 * 变量，因为它说明 profile 位于哪个 home 下。
 * @returns 供子进程使用的环境。
 */
function childEnvironment() {
	const environment = {}
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined) continue
		if (key.toUpperCase().startsWith('DSH_') && key !== 'DSH_HOME') continue
		environment[key] = value
	}
	environment.ELECTRON_RUN_AS_NODE = '1'
	environment[CHILD_MARK] = '1'
	return environment
}

/**
 * 通过目录联接让 `link` 指向 `target`，替换掉失效的旧联接。
 * 联接是重解析点，因此删除它绝不能触碰它的目标。
 * @param link - loader 将要打开的 profile 目录。
 * @param target - 它所代表的 profile 目录。
 */
function ensureJunction(link, target) {
	mkdirSync(dirname(link), { recursive: true })
	let current
	try {
		current = readlinkSync(link)
	} catch (error) {
		if (error.code !== 'ENOENT') {
			throw new Error(`${link} exists and is not a directory junction; move it away to share the Desktop profile`)
		}
	}
	if (current !== undefined) {
		if (resolve(current) === resolve(target)) return
		try {
			rmdirSync(link)
		} catch (error) {
			throw new Error(`could not replace the junction ${link}: ${error.message}`)
		}
	}
	symlinkSync(target, link, 'junction')
}

/**
 * 准备共享 Desktop profile 所需的 profile 别名和 overlay。
 * @param home - 包含 `profiles/` 的 Harness home。
 * @returns overlay patch 路径。
 */
function prepareSharedProfile(home) {
	ensureJunction(join(home, 'profiles', SHARED_PROFILE), join(home, 'profiles', 'desktop'))
	const patch = join(home, SHARED_PATCH_FILE)
	writeFileSync(patch, SHARED_PATCH, 'utf8')
	return patch
}

/**
 * 停止本宿主拥有的子进程（如果有）。
 * @param state - 进程生命周期的运行记录。
 */
function stopServer(state) {
	const child = state.child
	state.child = undefined
	if (child === undefined) return
	if (child.exitCode !== null || child.signalCode !== null) return
	try {
		child.kill()
	} catch {}
}

/**
 * 把配置的端口限制在操作系统接受的范围内。
 * @param value - 配置值。
 * @returns 可用端口；`0` 表示「让操作系统选择」。
 */
function safePort(value) {
	const port = Number(value ?? 0)
	return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 0
}

/**
 * 从带鉴权的 Web URL 中读出端口和 launch token。
 *
 * 所有打印这种 URL 的地方——子进程的 stdout 行和 `webserver/entry-url` 事件——
 * 格式都一样，所以密码门只有一个解析器。token 就是 Web 构建接受的那个 `?token=` 值；
 * 密码门从不自己编造。
 * @param url - Web 构建打印出的带鉴权 URL。
 * @returns 回环端口和 launch token。
 */
function readReadyUrl(url) {
	const parsed = new URL(url)
	const port = Number(parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : parsed.port)
	return { port, token: parsed.searchParams.get('token') ?? '' }
}

/**
 * 停止密码门及其局域网监听器（如果正在运行）。
 * @param state - 进程生命周期的运行记录。
 */
function stopGate(state) {
	const forwarder = state.forwarder
	const gateway = state.gateway
	state.forwarder = undefined
	state.gateway = undefined
	// 现在已经没有任何东西在跑了，所以后续的 `startGate` 必须重建，
	// 而不是去匹配一个已不存在的部署的各项事实。
	state.built = undefined
	if (forwarder !== undefined) {
		try {
			void forwarder.stop()
		} catch {}
	}
	if (gateway !== undefined) {
		try {
			void gateway.stop()
		} catch {}
	}
}

/**
 * 针对某个带鉴权的 Web URL 把密码门拉起来。
 *
 * 密码门是一个回环反向代理，它把 `Host`/`Origin` 换回 Web 构建声明过的回环 authority——
 * 不做这次改写，构建的信任围栏就会拒绝来自局域网地址的请求——在它前面，监听器按配置的
 * 地址白名单把端口发布到所有网卡上。没有密码的部署保持只监听回环：监听器的全部意义
 * 就是密码门，所以空密码绝不能扩大暴露面。
 * @param state - 进程生命周期的运行记录。
 * @param config - 来自 `cordis.patch.yml` 的该行配置。
 * @param url - 带鉴权的 Web URL。
 */
async function startGate(state, config, url) {
	const ready = readReadyUrl(url)

	// 实践中 `webserver/entry-url` 会发出不止一次，
	// 每次都拆掉密码门和监听器再绑新端口，
	// 会打断浏览器正在进行的操作。只有当构建密码门所依据的
	// 事实真的变了，才需要重启，所以比较发生在
	// 停止任何东西之前。
	const wanted = {
		port: safePort(field(config, 'gatePort')),
		publicPort: safePort(field(config, 'publicPort')),
		password: String(field(config, 'password') ?? ''),
		acl: String(field(config, 'acl') ?? ''),
		forceProxy: field(config, 'forceProxy') === true,
		socatPath: String(field(config, 'socatPath') ?? ''),
		token: ready.token,
		upstreamPort: ready.port,
	}
	const previous = state.built
	if (state.gateway !== undefined && previous !== undefined
		&& previous.port === wanted.port && previous.publicPort === wanted.publicPort
		&& previous.password === wanted.password && previous.acl === wanted.acl
		&& previous.forceProxy === wanted.forceProxy && previous.socatPath === wanted.socatPath
		&& previous.token === wanted.token
		&& previous.upstreamPort === wanted.upstreamPort) return

	const epoch = (state.gateEpoch ?? 0) + 1
	state.gateEpoch = epoch
	stopGate(state)
	state.token = ready.token
	state.upstreamPort = ready.port

	const password = wanted.password
	if (password === '') {
		console.log('desktop-autoweb: no password is set; the Web build stays loopback-only')
		return
	}

	let gateway
	try {
		gateway = await startGateway({
			port: wanted.port,
			password: () => String(field(config, 'password') ?? ''),
			token: () => state.token,
			upstreamPort: ready.port,
			title: 'DeepSeek Harness',
		})
	} catch (error) {
		console.error(`desktop-autoweb: could not start the password gate: ${error.message}`)
		return
	}
	if (state.gateEpoch !== epoch) {
		try {
			void gateway.stop()
		} catch {}
		return
	}
	state.gateway = gateway
	state.gatePort = wanted.port
	console.log(`desktop-autoweb: password gate listening on 127.0.0.1:${gateway.port}`)

	const publicPort = wanted.publicPort
	if (publicPort === 0) {
		state.built = wanted
		return
	}

	let forwarder
	try {
		forwarder = await startForwarder({
			listenPort: publicPort,
			targetPort: gateway.port,
			acl: wanted.acl,
			forceProxy: wanted.forceProxy,
			socatPath: wanted.socatPath,
			log: (line) => console.log(`desktop-autoweb: ${line}`),
		})
	} catch (error) {
		console.error(`desktop-autoweb: could not publish port ${publicPort}: ${error.message}`)
		return
	}
	if (state.gateEpoch !== epoch) {
		try {
			void forwarder.stop()
		} catch {}
		return
	}
	state.forwarder = forwarder
	state.publicPort = wanted.publicPort
	state.built = wanted
	console.log(`desktop-autoweb: LAN listener ready on ${forwarder.port} (${forwarder.kind}) -> 127.0.0.1:${gateway.port}`)
}

/**
 * 列出本机可被访问到的局域网 IPv4 地址。
 *
 * 设置页把这些地址显示在对外端口旁边，因为读者唯一无法从端口号推出的，就是
 * 在另一台设备上该输入哪个地址——而猜错的表现和防火墙故障完全一样。
 * Docker 网桥被跳过：它们只能从同一台主机访问。
 * @returns 地址列表，最可能的排在前面。
 */
function lanAddresses() {
	const found = []
	for (const entries of Object.values(networkInterfaces())) {
		for (const entry of entries ?? []) {
			if (entry.family !== 'IPv4' || entry.internal) continue
			if (entry.address.startsWith('172.') || entry.address.startsWith('127.')) continue
			found.push(entry.address)
		}
	}
	return found
}

/**
 * 报告插件此刻在做什么，供设置页使用。
 * @param state - 进程生命周期的运行记录。
 * @returns 一个可序列化的小快照。
 */
function statusOf(state) {
	return {
		mode: state.mode,
		tokenReady: typeof state.token === 'string' && state.token !== '',
		upstreamPort: state.upstreamPort ?? null,
		gatePort: state.gateway?.port ?? null,
		publicPort: state.forwarder?.port ?? null,
		forwarder: state.forwarder?.kind ?? null,
		// 按这一份配置去查，而不是按"这台机器上有没有 socat"：设置页里填了一条
		// 不可执行的路径时，读者需要看到"它没有被采纳"，否则会以为已经在用 socat。
		socat: findSocat(state.built?.socatPath ?? '') !== undefined,
		addresses: lanAddresses(),
	}
}

/**
 * 从一次公告中挑出携带 launch token 的入口 URL。
 *
 * Web 构建会公告自己的 origin 以及每个界面各一条入口；只有鉴权插件的那条入口
 * 带有 `?token=`，而那正是密码门需要的。普通 origin 作为最后手段保留，
 * 这样即便构建没有 token 插件，也仍能报告一个可用地址。
 * @param baseUrl - 公告的 origin。
 * @param entries - 公告的各个界面。
 * @returns 能拿到的最具体的 URL。
 */
function pickReadyUrl(baseUrl, entries) {
	if (Array.isArray(entries)) {
		for (const entry of entries) {
			if (typeof entry?.url === 'string' && entry.url.includes('token=')) return entry.url
		}
	}
	return baseUrl
}

/**
 * 为本 Desktop 进程启动一个 `dsh web`。
 *
 * 锚点来自 `state`，它在 `apply` 中由启动器自己的 `profileContext.installAnchor`
 * 一次性解析得到。这里不做任何猜测。
 * @param state - 进程生命周期的运行记录。
 * @param config - 来自 `cordis.patch.yml` 的该行配置。
 */
function startServer(state, config) {
	const port = Number(field(config, 'port') ?? 0)
	const shared = field(config, 'sharedProfile') === true
	const args = ['--expose-internals', cliEntry(state.anchor)]

	if (shared) {
		try {
			const patch = prepareSharedProfile(state.home)
			args.push('--profile', SHARED_PROFILE, '--patch', patch)
		} catch (error) {
			console.error(`desktop-autoweb: not sharing the Desktop profile: ${error.message}`)
			args.push('web')
		}
	} else {
		args.push('web')
	}

	args.push('--port', String(Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 0))
	if (field(config, 'openBrowser') === false) args.push('--no-open')

	// 上一次运行留下的 URL 指向的是一个已经消失的服务。
	try {
		rmSync(state.urlPath, { force: true })
	} catch {}

	const child = spawn(process.execPath, args, {
		cwd: state.cwd,
		windowsHide: true,
		stdio: ['ignore', 'pipe', 'pipe'],
		env: childEnvironment(),
	})
	state.child = child
	state.port = port
	state.shared = shared
	state.startedAt = Date.now()

	let announced = false
	const readLine = (text) => {
		const url = URL_LINE.exec(text)?.[1]
		if (url === undefined) {
			if (text.trim() !== '') console.log(`desktop-autoweb[dsh web]: ${text}`)
			return
		}
		announced = true
		console.log(`desktop-autoweb: web build listening at ${url}`)
		try {
			writeFileSync(state.urlPath, `${url}\n`)
		} catch (error) {
			console.error(`desktop-autoweb: could not write ${String(state.urlPath)}: ${error.message}`)
		}
		void startGate(state, config, url)
	}

	for (const stream of [child.stdout, child.stderr]) {
		let pending = ''
		stream.setEncoding('utf8')
		stream.on('data', (chunk) => {
			pending += chunk
			for (let at = pending.indexOf('\n'); at !== -1; at = pending.indexOf('\n')) {
				readLine(pending.slice(0, at).replace(/\r$/u, ''))
				pending = pending.slice(at + 1)
			}
		})
	}

	child.once('error', (error) => {
		console.error(`desktop-autoweb: could not run dsh web: ${error.message}`)
	})
	child.once('exit', (code, signal) => {
		if (state.child === child) state.child = undefined
		const how = signal === null ? `code ${String(code)}` : `signal ${signal}`
		console.warn(`desktop-autoweb: dsh web stopped with ${how}${announced ? '' : ' before printing a URL'}`)
	})
}

/**
 * 杀掉本插件旧版本遗留的子进程。
 *
 * HMR 会替换模块，但不会为普通的 `apply` 运行 disposer，于是升级后的文件
 * 继承了进程，却没有旧子进程的句柄。没有别的东西能碰到它，而它占着新服务
 * 将要绑定的端口。
 */
function reapLegacyChild() {
	const legacy = globalThis[LEGACY_OWNED]
	if (legacy === undefined) return
	delete globalThis[LEGACY_OWNED]
	try {
		if (legacy.exitCode === null && legacy.signalCode === null) legacy.kill()
	} catch {}
}

/**
 * 为本 Desktop 进程启动一次 `dsh web`，并让子进程与用户运行期间可改的设置保持同步。
 *
 * 支持两种载体。在 `desktop` profile 下，这一行拉起一个 `dsh web` 子进程，并从它的
 * stdout 行得知带鉴权的 URL；在 `web` profile 下，本进程*就是* Web 构建，所以同一行
 * 只在它已经服务的端口前加上密码门。
 * @param ctx - 携带 `profileContext` 的插件上下文。
 * @param config - 来自 `cordis.patch.yml` 的该行配置。
 */
export function apply(ctx, config = {}) {
	if (process.env[CHILD_MARK] === '1') return
	const profile = ctx.get('profileContext')
	const mode = profile?.name === 'desktop' ? 'desktop' : profile?.name === 'web' ? 'web' : undefined
	if (mode === undefined) return

	reapLegacyChild()

	const home = profile.home ?? join(homedir(), '.dsh')
	const state = globalThis[RUNTIME] ?? (globalThis[RUNTIME] = {
		home,
		cwd: profile.cwd ?? process.cwd(),
		urlPath: join(home, URL_FILE),
		child: undefined,
		port: undefined,
		shared: undefined,
		mode,
	})

	// 启动器会报告自己的包在哪里，所以这里在此时读取，
	// 而不是在 spawn 时重新推导。在 `desktop` 下这是必需的：
	// 不知道要启动哪个程序就无法启动子进程，
	// 说一次清楚，胜过用拼凑出来的路径去 spawn 然后失败。
	const anchor = anchorFromProfile(profile)
	if (anchor === undefined && mode === 'desktop') {
		console.error(
			'desktop-autoweb: not starting the Web build, the launcher reported no usable '
			+ `installAnchor (got ${JSON.stringify(profile?.installAnchor)})`,
		)
		return
	}
	state.anchor = anchor
	state.mode = mode
	// 在起任何东西之前先装钩子：密码门和转发器都在 web 模式下创建，
	// 而 desktop 模式下的子进程要到 spawn 之后才存在。装在这里意味着
	// 两种模式都覆盖，且不必在每个创建点上重复判断。
	installExitHooks(state)
	if (mode === 'desktop' && state.child === undefined) startServer(state, config)

	// Web 构建会在 loader 安定下来后一次性公告它的各个界面。
	// 带鉴权的入口是 launch token 唯一的公开来源，
	// 所以密码门据此构建。在 desktop profile 下，子进程在
	// 它自己的进程里公告；此时 stdout 行才是通道。
	if (mode === 'web') {
		ctx.on('webserver/entry-url', (baseUrl, entries) => {
			// 这个事件的每个监听者都会追加自己的带鉴权 URL，
			// 而且按注册顺序执行：在这里读 `entries`，只会看到
			// 恰好在本插件之前注册的那些，一旦 token 监听者
			// 排在后面，就会回退到没有 token 的 base URL。
			// 因此把选择推迟事件循环的一轮，
			// 等整个 emit 都写进同一个数组之后。这是
			// `emit` 同步执行带来的结果，不是可调的延迟；
			// 见 `docs/hacks.md` 中的 H4。
			setTimeout(() => {
				void startGate(state, config, pickReadyUrl(baseUrl, entries))
			}, 0)
		})
	}

	// 设置页读不到 `profileContext`——那个服务在
	// Host 上，不在浏览器里——也没有办法问密码门是否
	// 起来。这条路由就是答案，藏在 UI 其余部分
	// 使用的同一个 cookie 之后。它在两种 profile 下都注册，
	// 因为两者都提供设置页：`desktop` 下这一行拥有子进程，`web` 下由宿主拥有。
	ctx.inject(['webServer'], (webCtx) => {
		webCtx.effect(() => webCtx.webServer.register({
			kind: 'exact',
			path: STATUS_PATH,
			auth: 'required',
			handler: (request, response) => {
				const body = JSON.stringify(statusOf(state))
				response.writeHead(200, {
					'content-type': 'application/json; charset=utf-8',
					'cache-control': 'no-store',
				})
				response.end(body)
			},
		}), 'dsh-desktop-web: status route')
	})

	// volatile 的修改无需重启就能到达运行中的插件，
	// 所以子进程必须在这里重建——新端口或新 profile 只存在于 argv 中。
	// 密码门的设置不需要重启：`password` 和 `token` 按请求读取，
	// 两个监听器端口则在下面比较。
	ctx.on('loader/volatile-update', () => {
		const port = Number(field(config, 'port') ?? 0)
		const shared = field(config, 'sharedProfile') === true
		const desiredGate = safePort(field(config, 'gatePort'))
		const desiredPublic = safePort(field(config, 'publicPort'))
		const gateChanged = desiredGate !== (state.gatePort ?? 0) || desiredPublic !== (state.publicPort ?? 0)
		const passwordMissing = String(field(config, 'password') ?? '') === ''

		if (mode === 'desktop' && (port !== state.port || shared !== state.shared)) {
			stopServer(state)
			stopGate(state)
			startServer(state, config)
			return
		}
		if (!gateChanged && !(passwordMissing ? state.gateway !== undefined : state.gateway === undefined)) return
		if (passwordMissing) {
			stopGate(state)
			return
		}
		if (state.token === undefined || state.upstreamPort === undefined) return
		void startGate(state, config, `http://127.0.0.1:${String(state.upstreamPort)}/?token=${state.token}`)
	})
}


