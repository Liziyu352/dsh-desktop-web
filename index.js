/**
 * dsh-desktop-web — run `dsh web` once, at Desktop startup.
 *
 * The Desktop application is itself a Web runtime over the `desktop` profile.
 * This bundle adds one row: when the running profile is `desktop`, it launches
 * a single `dsh web` (that is, `dsh --profile web`), which serves the browser
 * surface of DeepSeek Harness, and records the authenticated URL that process
 * prints at `$DSH_HOME/desktop-autoweb.url`.
 *
 * The row stays inert under every other profile — notably `web`, the profile
 * the launched child itself boots — so no spawn chain can form.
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

/** Stable Cordis plugin name. */
export const name = 'desktop-autoweb'

/** Current-profile facts; `name` is the profile this process booted. */
export const inject = ['profileContext']

/**
 * The package manifest name of the running installation.
 *
 * A packaged Desktop runtime keeps `@deepseek-ai/dsh` inside its own
 * `node_modules`, and a development checkout keeps it at `apps/cli`. Both are
 * the same package, so the name is what identifies them — the directory shape
 * is not.
 */
const DSH_PACKAGE_NAME = '@deepseek-ai/dsh'

/**
 * Read a package name without throwing.
 * @param dir - a candidate package directory.
 * @returns the manifest name, or undefined when the file is missing or unreadable.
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
 * Walk up from a file until the enclosing package is the dsh installation.
 *
 * This is ordinary Node package lookup, not a search: a package owns every file
 * beneath its directory, so the first manifest on the way up is *the* package
 * that file belongs to. The hop limit only bounds a malformed tree.
 * @param file - a file inside the installation (the CLI entry, this module).
 * @returns the installation package directory, or undefined.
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
 * The installation package the running process was started from.
 *
 * Two facts identify it, and both are facts rather than preferences:
 *
 * 1. `DSH_INSTALL_DIR`, when it names a directory whose manifest really is
 *    `@deepseek-ai/dsh`. The shell wrapper exports it, so it is present for any
 *    `dsh` launched from that shell. It is checked against the manifest because
 *    it is inherited by child processes and can outlive the checkout it named.
 * 2. `process.argv[1]`, the file Node was invoked with. `dsh` runs the CLI as
 *    `node --import tsx/esm <cli>/bin.ts`, in a development checkout or a
 *    packaged runtime, so that file is inside the installation by construction.
 *
 * Whichever answers first is the whole answer; there is no third guess here.
 * The packaged `resources/app.asar` layout is *not* consulted because it cannot
 * be verified from inside the plugin, and reaching for it is exactly the mistake
 * that made this plugin report `settings unavailable` for two days — see
 * `changelog/`.
 *
 * `@returns` the installation package directory, or undefined when neither fact
 * holds (for example an Electron main process, whose argv is the app itself).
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
 * Load the schema builder from the installation.
 *
 * A bare `import … from '@deepseek-ai/schemastery'` fails here: Node normalizes
 * a linked plugin to its real path and then walks up from the checkout, which
 * has no `node_modules` at any level. Resolving through the installation does
 * work, because `@deepseek-ai/dsh` declares schemastery as a dependency — so
 * wherever that package resolves, schemastery resolves too. That invariant is
 * why one attempt is enough and why this function does not sweep a list of
 * candidate directories: a sweep would report success from a directory that is
 * not the installation, which is the failure mode being guarded against.
 *
 * A missing schema is not fatal — Cordis skips validation entirely when a plugin
 * exports no `Config` — but the settings page derives its form from that schema,
 * so the absence is reported instead of hidden.
 * @returns the schemastery default export, or `undefined`.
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
 * Editable fields. Only `.volatile()` fields reach the settings form, and a
 * volatile edit is committed into the running plugin without a restart — so
 * `apply` reads them through `.get()` and re-reads them on every change.
 *
 * `undefined` when the installation could not supply a schema builder: the
 * plugin still starts and still serves, it just has no settings page.
 */
export const Config = z === undefined ? undefined : z.object({
	/** Preferred port for the Web build; `0` lets the operating system choose. */
	port: z.number().step(1).min(0).max(65535).default(0).volatile(),
	/** Boot the Web build over the Desktop profile instead of the `web` one. */
	sharedProfile: z.boolean().default(false).volatile(),
	/** Hand the authenticated URL to a browser window once the server is up. */
	openBrowser: z.boolean().default(true),
	/** Port the LAN listener publishes; `0` keeps the deployment loopback-only. */
	publicPort: z.number().step(1).min(0).max(65535).default(0).volatile(),
	/** Port the password gate answers on; `0` lets the operating system choose. */
	gatePort: z.number().step(1).min(0).max(65535).default(0).volatile(),
	/** Password that unwraps the Web build's launch token; empty disables the gate. */
	password: z.string().default('').volatile(),
	/** IPv4 addresses or CIDR blocks the listener serves; empty serves everyone. */
	acl: z.string().default('').volatile(),
	/** Also let loopback browsers through the gate instead of the direct port. */
	forceProxy: z.boolean().default(false).volatile(),
})

/** Set for the child process so a nested load can never spawn a third server. */
const CHILD_MARK = 'DSH_DESKTOP_AUTOWEB_CHILD'

/** The file holding the URL of the Web build this row started. */
const URL_FILE = 'desktop-autoweb.url'

/** The line `@deepseek-ai/dsh-web-app` prints when its `printUrl` is on. */
const URL_LINE = /^dsh web: (\S+)$/u

/**
 * Where the settings page reads what the plugin is doing.
 *
 * The page runs in the browser: it cannot see `profileContext`, and it has no
 * channel to ask whether the gate is up. One exact route under the cookie the
 * rest of the UI already holds answers both questions.
 */
const STATUS_PATH = '/desktop-web/status'

/**
 * The one child this host process may own. It is process-lifetime state, not
 * plugin-lifetime state: a plugin reload must not restart it, and a reload must
 * not leave the previous server orphaned either.
 */
const RUNTIME = Symbol.for('dsh-desktop-web.runtime')

/** Set once the process-exit hook that stops the child has been installed. */
const HOOKED = Symbol.for('dsh-desktop-web.hooked')

/**
 * Where releases before the settings page kept their child. A module reload
 * swaps in this file without disposing the old one, so the previous version's
 * server would survive as an orphan; `apply` reaps it through this key.
 */
const LEGACY_OWNED = Symbol.for('dsh-desktop-web.owned')

/**
 * Profile the Web build boots when it shares the Desktop profile. The CLI
 * refuses `--profile desktop` outright, so sharing goes through a directory
 * junction at `$DSH_HOME/profiles/<this name>` and an overlay patch.
 */
const SHARED_PROFILE = 'desktop-shared'

/** Overlay written next to the URL file while the shared profile is in use. */
const SHARED_PATCH_FILE = 'desktop-autoweb.shared.yml'

/**
 * The Desktop profile configures itself for the Electron carrier: its LAN
 * bundle binds a wildcard address, and its connection block reads a service
 * that only exists there. Outside that carrier the Web runtime rejects both, so
 * the overlay rebinds the server to loopback and restates the required fields.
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
 * Read one configured value whether or not the loader wrapped it as a volatile
 * reference.
 * @param config - the row configuration.
 * @param key - field name.
 * @returns the current value, or `undefined`.
 */
function field(config, key) {
	const value = config?.[key]
	if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
	return value
}

/**
 * The installation package directory, from the launcher's own report.
 *
 * `ProfileContext.installAnchor` is documented as "absolute path of a file
 * inside the dsh app package (its package.json)", decided by the launcher that
 * resolved this profile. It is the authority — not an environment variable, not
 * a walk — so everything that runs *inside* `apply` uses it.
 *
 * The module-level schema load cannot: `Config` is an export, so it must be
 * built while this module is imported, before any context exists. That narrow
 * window is the only place the fallbacks in `installAnchor` are still needed.
 * @param profile - the `profileContext` service, when present.
 * @returns the package directory, or undefined when the profile omits it.
 */
function anchorFromProfile(profile) {
	const reported = profile?.installAnchor
	if (typeof reported !== 'string' || reported === '') return undefined
	// The field names a file, not a directory; its directory is the package.
	const dir = reported.endsWith('package.json') ? dirname(reported) : reported
	return packageNameOf(dir) === DSH_PACKAGE_NAME ? dir : undefined
}

/**
 * Locate the CLI entry that `dsh` itself runs, so the child starts exactly the
 * way the command line would start it.
 *
 * The installation package declares that entry in its own `bin` field
 * (`@deepseek-ai/dsh` → `{ "dsh": "lib/bin.js" }`). Reading the declaration is
 * the whole point: the `dsh` shim executes that file, so starting anything else
 * would be starting a different program. It is also the only form that survives
 * the two layouts — a packaged runtime and a development checkout both keep the
 * entry at `lib/bin.js` relative to the package root.
 *
 * The Desktop host wrapper (`@deepseek-ai/dsh-desktop-host`) is deliberately not
 * used. It exists to give the CLI a bundled package manager and the reserved
 * `desktop` profile, neither of which a `web` child needs, and it also reads a
 * `primary-runtime` payload that only the packaged application ships.
 *
 * @param anchor - the installation package directory.
 * @returns the CLI script path.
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
 * Build the child environment: the parent's, without this profile's own
 * markers — the child boots its own profile and must not inherit the facts of
 * the `desktop` one. `DSH_HOME` is the one `DSH_*` variable the child still
 * needs, because it says which home the profiles live under.
 * @returns an environment for the child process.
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
 * Point `link` at `target` through a directory junction, replacing a stale one.
 * A junction is a reparse point, so removing it must never touch its target.
 * @param link - the profile directory the loader will open.
 * @param target - the profile directory it stands for.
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
 * Prepare the profile alias and overlay the shared Desktop profile needs.
 * @param home - the Harness home holding `profiles/`.
 * @returns the overlay patch path.
 */
function prepareSharedProfile(home) {
	ensureJunction(join(home, 'profiles', SHARED_PROFILE), join(home, 'profiles', 'desktop'))
	const patch = join(home, SHARED_PATCH_FILE)
	writeFileSync(patch, SHARED_PATCH, 'utf8')
	return patch
}

/**
 * Stop the child this host owns, if there is one.
 * @param state - the process-lifetime runtime record.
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
 * Clamp a configured port into the range the operating system accepts.
 * @param value - the configured value.
 * @returns a usable port, or `0` for "let the operating system choose".
 */
function safePort(value) {
	const port = Number(value ?? 0)
	return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 0
}

/**
 * Read the port and launch token out of an authenticated Web URL.
 *
 * Every surface that prints such a URL — the child's stdout line and the
 * `webserver/entry-url` event — prints the same shape, so the gate has exactly
 * one parser. The token is the one `?token=` value the Web build accepts; the
 * gate never invents one.
 * @param url - the authenticated URL the Web build printed.
 * @returns the loopback port and the launch token.
 */
function readReadyUrl(url) {
	const parsed = new URL(url)
	const port = Number(parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : parsed.port)
	return { port, token: parsed.searchParams.get('token') ?? '' }
}

/**
 * Stop the password gate and its LAN listener, if they are running.
 * @param state - the process-lifetime runtime record.
 */
function stopGate(state) {
	const forwarder = state.forwarder
	const gateway = state.gateway
	state.forwarder = undefined
	state.gateway = undefined
	// Nothing is running any more, so a later `startGate` must rebuild instead
	// of matching the facts of a deployment that no longer exists.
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
 * Bring the gate up for one authenticated Web URL.
 *
 * The gate is a loopback reverse proxy that swaps `Host`/`Origin` back to the
 * loopback authority the Web build declared — without that rewrite the build's
 * trust fence rejects a request arriving from a LAN address — and in front of
 * it the listener publishes the port on every interface with the configured
 * address allowlist. A deployment without a password stays loopback-only: the
 * whole point of the listener is the password gate, so an empty password must
 * never widen the surface.
 * @param state - the process-lifetime runtime record.
 * @param config - row configuration from `cordis.patch.yml`.
 * @param url - the authenticated Web URL.
 */
async function startGate(state, config, url) {
	const ready = readReadyUrl(url)

	// `webserver/entry-url` is emitted more than once in practice, and every
	// emit would otherwise tear the gate and the listener down and bind new
	// ports, dropping whatever a browser was in the middle of doing. A restart
	// is only owed when the facts the gate was built from actually changed, so
	// the comparison happens before anything is stopped.
	const wanted = {
		port: safePort(field(config, 'gatePort')),
		publicPort: safePort(field(config, 'publicPort')),
		password: String(field(config, 'password') ?? ''),
		acl: String(field(config, 'acl') ?? ''),
		forceProxy: field(config, 'forceProxy') === true,
		token: ready.token,
		upstreamPort: ready.port,
	}
	const previous = state.built
	if (state.gateway !== undefined && previous !== undefined
		&& previous.port === wanted.port && previous.publicPort === wanted.publicPort
		&& previous.password === wanted.password && previous.acl === wanted.acl
		&& previous.forceProxy === wanted.forceProxy && previous.token === wanted.token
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
 * List the LAN IPv4 addresses this machine can be reached on.
 *
 * The settings page renders these next to the published port, because the one
 * thing a reader cannot derive from the port number is which address to type on
 * the other device — and a wrong guess looks exactly like a firewall problem.
 * Docker bridges are skipped: they are reachable only from the same host.
 * @returns the addresses, most likely first.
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
 * Report what the plugin is doing right now, for the settings page.
 * @param state - the process-lifetime runtime record.
 * @returns a small serialisable snapshot.
 */
function statusOf(state) {
	return {
		mode: state.mode,
		tokenReady: typeof state.token === 'string' && state.token !== '',
		upstreamPort: state.upstreamPort ?? null,
		gatePort: state.gateway?.port ?? null,
		publicPort: state.forwarder?.port ?? null,
		forwarder: state.forwarder?.kind ?? null,
		socat: findSocat() !== undefined,
		addresses: lanAddresses(),
	}
}

/**
 * Pick the entry URL that carries the launch token out of an announcement.
 *
 * The Web build announces its origin plus one entry per surface; only the
 * authentication plugin's entry carries `?token=`, and that is the one the gate
 * needs. The plain origin is kept as a last resort so a build without the
 * token plugin still reports a usable address.
 * @param baseUrl - the announced origin.
 * @param entries - the announced surfaces.
 * @returns the most specific URL available.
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
 * Start one `dsh web` for this Desktop process.
 *
 * The anchor comes from `state`, resolved once in `apply` from the launcher's
 * own `profileContext.installAnchor`. Nothing here guesses.
 * @param state - the process-lifetime runtime record.
 * @param config - row configuration from `cordis.patch.yml`.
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

	// A URL left behind by a previous run points at a server that is gone.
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

	if (globalThis[HOOKED] !== true) {
		globalThis[HOOKED] = true
		process.once('exit', () => stopServer(state))
	}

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
 * Kill a child a previous release of this plugin left behind.
 *
 * HMR replaces the module but never runs a disposer for a plain `apply`, so an
 * upgraded file inherits the process without the old child's handle. Nothing
 * else can reach it, and it holds a port the new server will try to bind.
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
 * Start `dsh web` once for this Desktop process, and keep the child in step
 * with the settings a user can change while it runs.
 *
 * Two carriers are supported. Under the `desktop` profile this row spawns one
 * `dsh web` child and learns the authenticated URL from its stdout line; under
 * the `web` profile this process *is* the Web build, so the same row only adds
 * the password gate in front of the port it already serves.
 * @param ctx - plugin context carrying `profileContext`.
 * @param config - row configuration from `cordis.patch.yml`.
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

	// The launcher reports where its own package lives, so this is read here
	// rather than re-derived at spawn time. Under `desktop` it is required: the
	// child cannot be started without knowing which program to start, and saying
	// so once is better than a spawn that fails with a path built from guesses.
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
	if (mode === 'desktop' && state.child === undefined) startServer(state, config)

	// The Web build announces its surfaces once, after the loader settles. The
	// authenticated entry is the only public source of the launch token, so the
	// gate is built from it. Under the desktop profile the child announces this
	// in its own process; the stdout line is the channel instead.
	if (mode === 'web') {
		ctx.on('webserver/entry-url', (baseUrl, entries) => {
			// Every listener of this event appends its own authenticated URL, and
			// they run in registration order: reading `entries` here would see only
			// the ones that happen to be registered before this plugin, and fall
			// back to a token-less base URL whenever the token listener comes
			// later. The choice is therefore deferred by one turn of the event
			// loop, once the whole emit has written into the same array. This is
			// a consequence of `emit` being synchronous rather than a delay to
			// tune; see H4 in `changelog/0011-hacks.md`.
			setTimeout(() => {
				void startGate(state, config, pickReadyUrl(baseUrl, entries))
			}, 0)
		})
	}

	// The settings page cannot read `profileContext` — that service lives on the
	// Host, not in the browser — and it has no way to ask whether the gate is
	// up. This route is that answer, behind the same cookie the rest of the UI
	// uses. It is registered under both profiles because both serve a settings
	// page: under `desktop` this row owns a child, under `web` the host does.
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

	// A volatile edit reaches a running plugin without a restart, so the child
	// has to be rebuilt here — a new port or a new profile only exists in argv.
	// Gate settings do not need a restart: `password` and `token` are read per
	// request, and the two listener ports are compared below.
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


