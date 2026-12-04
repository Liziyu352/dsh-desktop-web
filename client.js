/**
 * dsh-desktop-web —— 浏览器端。
 *
 * 一个设置页：Web 构建应当监听的端口，以及一个实验性开关，用于让该 Web 构建
 * 基于 Desktop profile 而非 `web` profile 启动。
 *
 * 这个页面是本插件自身 volatile Config 的投影——它通过 `configForms` 写入，
 * 因此持久化、校验和敏感信息处理都留在 Harness 一侧，本文件只绘制这两个控件。
 *
 * @module dsh-desktop-web/client
 */

window.__ModuleLoader__.load({
	// 模块表以包名作为每个 client bundle 的键，所以这个 id
	// 必须与 `package.json` 的 name 保持一致：加载器以
	// 解析出的包名注册该行，并拒绝注册成
	// 其他名字的 bundle（`loaded without registering "<package>"`）。
	id: '@liziyu352/dsh-desktop-web',
	factory(require) {
		const React = require('react')
		const h = React.createElement

		/** 语言命名空间，以及本页所编辑的 Loader 条目 id。 */
		const NS = 'dsh-desktop-web'
		const ENTRY_ID = 'desktop-autoweb'

		const zh = {
			section: '桌面端自动启动网页版',
			intro: '桌面端启动时，会在后台再跑一个 `dsh web`，把网页版 DeepSeek Harness 开在一个独立进程里。这里的设置会立即重建那个进程。',
			portTitle: '网页版端口',
			portDescription: '留 0 由系统挑选空闲端口。默认 0；被占用时建议换一个具体的端口。',
			portInvalid: '端口必须是 0 到 65535 之间的整数。',
			portSave: '保存',
			portBusy: '保存中…',
			sharedTitle: '让网页版共享桌面端的插件和配置',
			sharedDescription: '开启后，网页版不再使用只有基础插件的 `web` Profile，而是直接以桌面端的 Profile 启动，于是网页版里也能看到桌面端安装的全部插件和设置。',
			sharedWarning: '尽管绝大多数插件都是Web/Desktop全兼容，但谁都无法保证某个插件是Desktop-only(例如dsh-wallpaper-engine)，所以请三思而后行',
			sharedBadge: '实验性功能',
			unavailable: '这份 Profile 没有提供可编辑的配置表单，设置页无法读写。',
			failed: '保存失败',
			urlHint: '网页版的完整地址（带访问令牌）会写到 Harness 主目录下的 `desktop-autoweb.url`。',
			lanHeading: '局域网访问',
			lanIntro: '默认只有本机能打开网页版。填上对外端口和密码之后，同一网络里的平板、手机就能用浏览器访问，但要先过密码门。',
			webModeNote: '当前是 web Profile：网页版由宿主自己启动，这一项的端口不再使用。',
			publicPortTitle: '对外端口',
			publicPortDescription: '把带密码门的网页版发布到这个端口的全部网卡上。留 0 表示继续只在回环地址上运行。',
			gatePortTitle: '密码门端口',
			gatePortDescription: '本机上做反向代理的端口，留 0 由系统挑选。外部设备访问的是「对外端口」，它再转发到这里。',
			passwordTitle: '访问密码',
			passwordDescription: '外部设备打开对外端口后先输入这个密码，服务器才会把真正的访问令牌加密交给它。留空则关闭密码门，网页版保持仅本机可访问。',
			passwordPlaceholder: '（未设置）',
			passwordInvalid: '密码至少 8 位，否则可能被离线暴力破解。',
			aclTitle: '允许的来源',
			aclDescription: '逗号或空格分隔的 IPv4 地址与网段，例如 192.168.0.0/16。留空表示放行任何来源。',
			aclInvalid: '只接受 IPv4 地址或 CIDR 网段。',
			forceProxyTitle: '来源列表也约束本机',
			forceProxyDescription: '默认本机（127.0.0.0/8）总被放行，即使来源列表里没有写它。开启后来源列表对本机同样生效——注意别把自己锁在外面。',
			socatTitle: 'socat 路径',
			socatDescription: '留空表示按 PATH 找 `socat`。装在非标准位置（Nix、conda、自编译）时填完整路径；填了不可执行的路径不会静默回退，日志会说明原因。',
			socatInvalid: '需要一个存在的绝对路径，或者留空。',
			statusReady: '密码门已就绪',
			statusOff: '密码门未启动',
			statusSocat: 'socat',
			statusRelay: '内置转发',
			statusLoopback: '仅本机，未对外发布',
			gatePortShort: '密码门',
			statusWhere: '可从这里访问：',
		}

		const en = {
			section: 'Desktop Auto-Web',
			intro: 'When Desktop starts it also runs a `dsh web` in the background, serving the browser surface of DeepSeek Harness from its own process. Changes here rebuild that process immediately.',
			portTitle: 'Web build port',
			portDescription: 'Leave 0 to let the operating system pick a free port. A specific port is useful when the chosen one is taken.',
			portInvalid: 'The port must be an integer between 0 and 65535.',
			portSave: 'Save',
			portBusy: 'Saving…',
			sharedTitle: 'Share Desktop plugins and configuration with the Web build',
			sharedDescription: 'When this is on the Web build no longer boots the minimal `web` profile; it boots the Desktop profile itself, so every plugin and setting installed for Desktop is present in the browser too.',
			sharedWarning: 'Almost every plugin works on both Web and Desktop, but nobody can guarantee that a given plugin is not Desktop-only (dsh-wallpaper-engine, for example). Turn this on only after weighing that risk.',
			sharedBadge: 'Experimental',
			unavailable: 'This profile exposes no editable configuration form, so this page has nothing to read or write.',
			failed: 'Could not save',
			urlHint: 'The full address of the Web build, token included, is written to `desktop-autoweb.url` in the Harness home.',
			lanHeading: 'LAN access',
			lanIntro: 'By default only this machine can open the Web build. With a published port and a password, a tablet or phone on the same network can reach it through a browser — after it clears the password gate.',
			webModeNote: 'This is the web profile: the host starts the Web build itself, so the port below is unused.',
			publicPortTitle: 'Published port',
			publicPortDescription: 'Publish the gated Web build on every interface at this port. Leave 0 to stay loopback-only.',
			gatePortTitle: 'Gate port',
			gatePortDescription: 'The loopback reverse proxy this plugin runs; leave 0 to let the operating system choose. Devices reach the published port, which forwards here.',
			passwordTitle: 'Access password',
			passwordDescription: 'A device opening the published port types this password before the server hands over the real launch token, encrypted. Leave it empty to disable the gate; the Web build then stays loopback-only.',
			passwordPlaceholder: '(not set)',
			passwordInvalid: 'Use at least 8 characters, or an offline attacker can brute-force it.',
			aclTitle: 'Allowed sources',
			aclDescription: 'IPv4 addresses and CIDR blocks, separated by commas or spaces, for example 192.168.0.0/16. Empty serves any source.',
			aclInvalid: 'Only IPv4 addresses or CIDR blocks are accepted.',
			forceProxyTitle: 'Apply the allowlist to this machine',
			forceProxyDescription: 'By default loopback (127.0.0.0/8) is always let through, even when the allowlist does not name it. When on, the allowlist applies to this machine too — be careful not to lock yourself out.',
			socatTitle: 'socat path',
			socatDescription: 'Leave empty to look for `socat` on PATH. Set a full path when it lives somewhere unusual (Nix, conda, a local build); a path that is not executable falls back to the relay and says so in the log.',
			socatInvalid: 'Needs an absolute path that exists, or nothing at all.',
			statusReady: 'Gate ready',
			statusOff: 'Gate stopped',
			statusSocat: 'socat',
			statusRelay: 'built-in relay',
			statusLoopback: 'loopback only, not published',
			gatePortShort: 'gate',
			statusWhere: 'Reachable at:',
		}

		const DICTIONARIES = { zh, en }

		/** 本插件最近观察到的语言，仅用于防御性回退。 */
		let activeLocale = 'en'

		/**
		 * 按宿主当前显示的语言读取译文。
		 * @param locale - 当前语言 id。
		 * @param key - 字典键。
		 * @returns 译文字符串。
		 */
		function translate(locale, key) {
			const dictionary = DICTIONARIES[locale] ?? en
			return dictionary[key] ?? en[key] ?? key
		}

		/**
		 * 解析组件渲染时传入的翻译函数；若未提供，则回退到
		 * 本插件最近观察到的语言，确保缺少该 seat 时组件也不会抛错。
		 * @param t - slot 提供的翻译函数（如果有）。
		 * @returns 翻译函数。
		 */
		function translateSeat(t) {
			if (typeof t === 'function') return t
			return (key) => translate(activeLocale, key)
		}

		/**
		 * 跟进一个配置表单。
		 * @param form - 宿主提供的表单控制器（如果有）。
		 * @returns 当前快照。
		 */
		function useFormSnapshot(form) {
			const [snapshot, setSnapshot] = React.useState(() => form?.getSnapshot?.())
			React.useEffect(() => {
				if (form?.subscribe === undefined) {
					setSnapshot(undefined)
					return undefined
				}
				setSnapshot(form.getSnapshot())
				return form.subscribe(() => setSnapshot(form.getSnapshot()))
			}, [form])
			return snapshot
		}

		const styles = {
			page: { display: 'flex', flexDirection: 'column', gap: '4px', paddingBottom: '8px' },
			heading: { fontSize: '16px', lineHeight: '24px', fontWeight: 600, margin: '0 0 4px' },
			intro: { margin: '0 0 8px', color: 'var(--dsw-alias-label-secondary)', fontSize: '13px', lineHeight: '20px', maxWidth: '56ch' },
			row: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '24px', padding: '16px 0', borderBottom: '0.5px solid var(--dsw-alias-border-l2)' },
			rowLast: { borderBottom: 'none' },
			title: { fontSize: '14px', lineHeight: '20px', display: 'flex', alignItems: 'center', gap: '8px' },
			description: { marginTop: '4px', color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px', maxWidth: '52ch' },
			badge: { fontSize: '10px', lineHeight: '16px', padding: '0 6px', borderRadius: '999px', color: 'var(--dsw-alias-brand-primary, #247bbf)', border: '0.5px solid var(--dsw-alias-brand-primary, #247bbf)' },
			warning: { marginTop: '8px', padding: '8px 10px', borderRadius: '6px', fontSize: '12px', lineHeight: '18px', background: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.08))', borderLeft: '2px solid var(--dsw-alias-brand-primary, #247bbf)' },
			control: { display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 },
			input: { width: '96px', padding: '4px 8px', borderRadius: '6px', border: '0.5px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '13px' },
			save: { padding: '4px 10px', borderRadius: '6px', border: '0.5px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '12px', cursor: 'pointer' },
			switch: (checked, busy) => ({
				position: 'relative', flexShrink: 0, width: '40px', height: '22px', padding: 0, borderRadius: '11px', border: 'none',
				cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.6 : 1, transition: 'background 120ms',
				background: checked ? 'var(--dsw-alias-brand-primary, #247bbf)' : 'var(--dsw-alias-border-l2)',
			}),
			knob: (checked) => ({
				position: 'absolute', top: '3px', left: checked ? '21px' : '3px', width: '16px', height: '16px',
				borderRadius: '50%', background: '#fff', transition: 'left 120ms',
			}),
			alert: { marginTop: '8px', color: 'var(--dsw-alias-label-error, #d43)', fontSize: '12px' },
			hint: { marginTop: '12px', color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px' },
			// 状态行可能带有第二行，列出可访问的地址。
			statusLine: { marginTop: '12px', color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px', whiteSpace: 'pre-line' },
		}

		/**
		 * 读取一个操作系统能接受的端口。
		 * @param text - 用户输入的草稿文本。
		 * @returns 端口号；文本不合法时返回 undefined。
		 */
		function parsePort(text) {
			const port = Number(String(text ?? '').trim())
			return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : undefined
		}

		/**
		 * 读取由 IPv4 地址和 CIDR 网段组成的白名单。
		 *
		 * 转发器用同样的规则解析这段文本；这里再解析一遍，只是为了在保存前
		 * 就报告拼写错误，而不是等监听器启动失败后才发现。
		 * @param text - 用户输入的草稿文本。
		 * @returns 规范化后的文本；任一条目不可用返回 undefined。
		 */
		function parseAcl(text) {
			const entries = String(text ?? '').trim().split(/[\s,;]+/u).filter((entry) => entry !== '')
			const ok = entries.every((entry) => {
				const [address, bits] = entry.split('/')
				const octets = String(address ?? '').split('.')
				if (octets.length !== 4) return false
				if (!octets.every((octet) => /^\d{1,3}$/u.test(octet) && Number(octet) <= 255)) return false
				if (bits === undefined) return true
				return /^\d{1,2}$/u.test(bits) && Number(bits) <= 32
			})
			return ok ? entries.join(' ') : undefined
		}

		/**
		 * 跟进某个表单的写入队列，使某一行能显示忙碌状态。
		 * @param form - 表单控制器。
		 * @param say - 翻译函数。
		 * @returns 忙碌标志、最近的错误以及提交辅助函数。
		 */
		function useWriter(form, say) {
			const [busy, setBusy] = React.useState(false)
			const [error, setError] = React.useState(undefined)
			const commit = async (key, next) => {
				setBusy(true)
				setError(undefined)
				try {
					await form.set(key, next)
				} catch (failure) {
					setError(`${say('failed')}: ${failure?.message ?? String(failure)}`)
				} finally {
					setBusy(false)
				}
			}
			return { busy, error, commit, setError }
		}

		/**
		 * 轮询宿主端提供的状态路由。
		 *
		 * 页面需要两个无法从表单得知的事实：本进程启动于哪个 profile
		 * （在 `web` 下 Web 端口没有意义），以及密码门和监听器是否真的起来了。
		 * @returns 最近一次的状态载荷；首次响应前为 undefined。
		 */
		function useStatus() {
			const [status, setStatus] = React.useState(undefined)
			React.useEffect(() => {
				let live = true
				const load = async () => {
					try {
						const response = await fetch('/desktop-web/status', {
							credentials: 'same-origin',
							headers: { accept: 'application/json' },
						})
						if (!response.ok) return
						const body = await response.json()
						if (live) setStatus(body)
					} catch {}
				}
				void load()
				const timer = setInterval(() => void load(), 5_000)
				return () => {
					live = false
					clearInterval(timer)
				}
			}, [])
			return status
		}

		/**
		 * 渲染一个数字行，在点击保存或按回车时提交。
		 * @param props - 表单、配置键、当前值以及文案键。
		 * @returns 该行。
		 */
		function NumberRow({ form, name, value, disabled, titleKey, descriptionKey, invalidKey, t }) {
			const say = translateSeat(t)
			const [draft, setDraft] = React.useState(String(value ?? 0))
			const writer = useWriter(form, say)

			React.useEffect(() => {
				setDraft(String(value ?? 0))
			}, [value])

			const commit = async () => {
				const wanted = parsePort(draft)
				if (wanted === undefined) {
					writer.setError(say(invalidKey))
					return
				}
				if (wanted === value) {
					writer.setError(undefined)
					return
				}
				await writer.commit(name, wanted)
			}

			return h('div', { style: styles.row },
				h('div', null,
					h('div', { style: styles.title }, say(titleKey)),
					h('div', { style: styles.description }, say(descriptionKey)),
					disabled ? h('div', { style: styles.hint }, say('webModeNote')) : null,
					writer.error === undefined ? null : h('div', { role: 'alert', style: styles.alert }, writer.error),
				),
				h('div', { style: styles.control },
					h('input', {
						type: 'number', inputMode: 'numeric', min: 0, max: 65535, step: 1,
						value: draft, disabled: disabled || writer.busy, style: styles.input,
						'aria-label': say(titleKey),
						onChange: (event) => setDraft(event.target.value),
						onKeyDown: (event) => {
							if (event.key === 'Enter') void commit()
						},
					}),
					h('button', {
						type: 'button', disabled: disabled || writer.busy, style: styles.save,
						onClick: () => void commit(),
					}, writer.busy ? say('portBusy') : say('portSave')),
				),
			)
		}

		/**
		 * 渲染一个文本行，在点击保存或按回车时提交。
		 * @param props - 表单、配置键、当前值以及文案键。
		 * @returns 该行。
		 */
		function TextRow({ form, name, value, kind, placeholderKey, validate, invalidKey, titleKey, descriptionKey, t }) {
			const say = translateSeat(t)
			const [draft, setDraft] = React.useState(String(value ?? ''))
			const writer = useWriter(form, say)

			React.useEffect(() => {
				setDraft(String(value ?? ''))
			}, [value])

			const commit = async () => {
				const next = validate(draft)
				if (next === undefined) {
					writer.setError(say(invalidKey))
					return
				}
				if (next === value) {
					writer.setError(undefined)
					return
				}
				await writer.commit(name, next)
			}

			return h('div', { style: styles.row },
				h('div', null,
					h('div', { style: styles.title }, say(titleKey)),
					h('div', { style: styles.description }, say(descriptionKey)),
					writer.error === undefined ? null : h('div', { role: 'alert', style: styles.alert }, writer.error),
				),
				h('div', { style: styles.control },
					h('input', {
						type: kind, value: draft, disabled: writer.busy,
						style: { ...styles.input, width: kind === 'password' ? '160px' : '220px' },
						placeholder: placeholderKey === undefined ? undefined : say(placeholderKey),
						'aria-label': say(titleKey), autoComplete: kind === 'password' ? 'new-password' : 'off',
						onChange: (event) => setDraft(event.target.value),
						onKeyDown: (event) => {
							if (event.key === 'Enter') void commit()
						},
					}),
					h('button', { type: 'button', disabled: writer.busy, style: styles.save, onClick: () => void commit() },
						writer.busy ? say('portBusy') : say('portSave')),
				),
			)
		}

		/**
		 * 渲染一个开关行。
		 * @param props - 表单、配置键、当前值以及文案键。
		 * @returns 该行。
		 */
		function ToggleRow({ form, name, checked, titleKey, descriptionKey, badgeKey, warningKey, last, t }) {
			const say = translateSeat(t)
			const writer = useWriter(form, say)

			return h('div', { style: last ? { ...styles.row, ...styles.rowLast } : styles.row },
				h('div', null,
					h('div', { style: styles.title },
						say(titleKey),
						badgeKey === undefined ? null : h('span', { style: styles.badge }, say(badgeKey)),
					),
					h('div', { style: styles.description }, say(descriptionKey)),
					// 这条警示属于该功能本身，而非它的当前状态：
					// 无论开关是开是关，它都保持可见。
					warningKey === undefined ? null : h('div', { style: styles.warning }, say(warningKey)),
					writer.error === undefined ? null : h('div', { role: 'alert', style: styles.alert }, writer.error),
				),
				h('button', {
					type: 'button', role: 'switch', 'aria-checked': checked === true, disabled: writer.busy,
					'aria-label': say(titleKey), style: styles.switch(checked === true, writer.busy),
					onClick: () => void writer.commit(name, checked !== true),
				}, h('span', { style: styles.knob(checked === true) })),
			)
		}

		/**
		 * 把宿主报告的部署状态组织成一句话。
		 *
		 * 有三种状态需要区分：什么都没跑、密码门已起但仅监听回环、以及密码门已对外发布。
		 * 中间那种值得单独措辞——如果只写「已就绪」，一个没有对外端口的密码门
		 * 看起来会和正常工作的密码门一模一样。
		 * @param status - 最近一次 `/desktop-web/status` 载荷（如果有）。
		 * @param say - 翻译函数。
		 * @returns 状态行文本。
		 */
		function describeStatus(status, say) {
			if (status?.gatePort === null || status?.gatePort === undefined) return say('statusOff')
			const local = `${say('gatePortShort')} :${String(status.gatePort)}`
			if (status.publicPort === null || status.publicPort === undefined) {
				return `${say('statusReady')} · ${local} — ${say('statusLoopback')}`
			}
			const how = status.forwarder === 'socat' ? say('statusSocat') : say('statusRelay')
			const published = `${say('statusReady')} · ${how} :${String(status.publicPort)} → :${String(status.gatePort)}`
			const addresses = Array.isArray(status.addresses) ? status.addresses : []
			if (addresses.length === 0) return published
			const where = addresses.slice(0, 3).map((address) => `http://${address}:${String(status.publicPort)}`).join('  ')
			return `${published}${'\n'}${say('statusWhere')} ${where}`
		}

		/**
		 * 设置页本身。
		 * @param props - slot 渲染该组件时注入的值。
		 * @returns 页面。
		 */
		function Section({ form, t }) {
			const say = translateSeat(t)
			const snapshot = useFormSnapshot(form)
			const status = useStatus()
			const value = snapshot?.value ?? {}

			if (snapshot?.status === 'unavailable' || form === undefined) {
				return h('div', { style: styles.page },
					h('h2', { style: styles.heading }, say('section')),
					h('div', { role: 'alert', style: styles.alert }, say('unavailable')),
				)
			}

			// Web 端口只有在这一行拥有子进程时才有意义；在
			// `web` profile 下，宿主启动了本页所在的那个 Web 构建。
			const webMode = status?.mode === 'web'

			return h('div', { style: styles.page },
				h('h2', { style: styles.heading }, say('section')),
				h('p', { style: styles.intro }, say('intro')),
				h(NumberRow, {
					form, name: 'port', value: value.port, disabled: webMode,
					titleKey: 'portTitle', descriptionKey: 'portDescription', invalidKey: 'portInvalid', t: say,
				}),
				h(ToggleRow, {
					form, name: 'sharedProfile', checked: value.sharedProfile === true,
					titleKey: 'sharedTitle', descriptionKey: 'sharedDescription',
					badgeKey: 'sharedBadge', warningKey: 'sharedWarning', t: say,
				}),
				h('h2', { style: { ...styles.heading, marginTop: '20px' } }, say('lanHeading')),
				h('p', { style: styles.intro }, say('lanIntro')),
				h(NumberRow, {
					form, name: 'publicPort', value: value.publicPort, disabled: false,
					titleKey: 'publicPortTitle', descriptionKey: 'publicPortDescription', invalidKey: 'portInvalid', t: say,
				}),
				h(NumberRow, {
					form, name: 'gatePort', value: value.gatePort, disabled: false,
					titleKey: 'gatePortTitle', descriptionKey: 'gatePortDescription', invalidKey: 'portInvalid', t: say,
				}),
				h(TextRow, {
					form, name: 'password', value: value.password, kind: 'password',
					placeholderKey: 'passwordPlaceholder',
					validate: (text) => {
						const next = String(text ?? '')
						return next === '' || next.length >= 8 ? next : undefined
					},
					invalidKey: 'passwordInvalid',
					titleKey: 'passwordTitle', descriptionKey: 'passwordDescription', t: say,
				}),
				h(TextRow, {
					form, name: 'acl', value: value.acl, kind: 'text',
					validate: parseAcl,
					invalidKey: 'aclInvalid',
					titleKey: 'aclTitle', descriptionKey: 'aclDescription', t: say,
				}),
				h(ToggleRow, {
					form, name: 'forceProxy', checked: value.forceProxy === true,
					titleKey: 'forceProxyTitle', descriptionKey: 'forceProxyDescription', t: say,
				}),
				h(TextRow, {
					form, name: 'socatPath', value: value.socatPath, kind: 'text',
					validate: (text) => {
						const next = String(text ?? '').trim()
						// 浏览器里没有 `node:path`，所以只认两种明确的绝对路径写法：
						// POSIX 的 `/…` 与 Windows 的 `C:\…` / `C:/…`。
						if (next === '') return next
						return /^\//u.test(next) || /^[A-Za-z]:[\\/]/u.test(next) ? next : undefined
					},
					invalidKey: 'socatInvalid',
					titleKey: 'socatTitle', descriptionKey: 'socatDescription', t: say,
				}),
				h('p', { style: styles.statusLine }, describeStatus(status, say)),
				h('p', { style: styles.hint }, say('urlHint')),
			)
		}

		return {
			name: 'dsh-desktop-web-client',
			inject: ['slots', 'locale'],

			apply(ctx) {
				const forms = ctx.get('configForms')
				if (forms === undefined || typeof forms.get !== 'function') return
				const form = forms.get(ENTRY_ID)

				// 导航标签和注入的 `t` 都是 thunk：`settings.section`
				// 在每次投影时都会重新读取它们，因此在其中解析当前语言
				// 就能跟随语言切换，而无需重新注册。
				const locale = () => {
					activeLocale = ctx.locale?.getSnapshot?.().active ?? activeLocale
					return activeLocale
				}

				ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
					name: 'settings.section',
					id: NS,
					order: 120,
					label: () => translate(locale(), 'section'),
					inject: () => ({ form, t: (key) => translate(locale(), key) }),
				}, Section)), 'dsh-desktop-web: settings page')
			},
		}
	},
})
