# 参与开发 / 二次开发

这份文件面向三类读者：改这个插件的人、读它源码做审计的人、以及想做类似事情（把 DSH 的 Web 构建发布出去）的插件作者。

只想**用**它的话，看 [README](README.md) 就够了。

---

## 设计取舍：为什么必须是子进程

`dsh web` 不是一个可以在当前进程里调用的函数，它本身就是**启动一个进程**：

```
dsh web
  → resources/runtime/cli/bin/dsh.cmd
  → "DeepSeek Harness.exe" --expose-internals …/dsh-desktop-host/lib/cli.js web
  → runProfile({ profile: "web", … })
```

三条硬约束决定了无法"就地变成网页版"：

| 约束 | 具体表现 |
| --- | --- |
| 一个进程只能有一个 profile | `profileContext.name` 由 `profile-boot` 在启动时 `provide()` 一次，之后不再改变。桌面宿主永远是 `desktop`。 |
| 端口与配置在启动时注入 | 宿主自己的端口、host、TLS、patch 层都在 boot 时定死（`--no-open --host 127.0.0.1 --port 0`）。 |
| 提供的内容不同 | 桌面端窗口已经在 `127.0.0.1:60415` 提供服务了，但那是 **`desktop`** profile（带 dshmarket、侧边栏、桌宠、workbuddy 等）。`dsh web` 提供的是干净的 **`web`** profile（只有 `dsh-base` + `dsh-web-app`）。两个 profile ⇒ 两个进程。 |

所以插件并没有"自己写一个 HTTP 服务"，它跑的就是 shim 跑的那条 CLI，同一个可执行文件、同一个入口。

---

## 工作流程（宿主侧逐步说明）

`index.js` 导出一个 Cordis 插件（`name`、`inject`、`apply`）。它的 patch 层往 profile 里插入一行：

```yaml
# cordis.patch.yml
- insert:
    - id: desktop-autoweb
      name: '@liziyu352/dsh-desktop-web'
      config:
        openBrowser: true
        port: 0
        sharedProfile: false
```

### 1. 判定该不该动作

```js
const mode = profile?.name === 'desktop' ? 'desktop' : profile?.name === 'web' ? 'web' : undefined
if (mode === undefined) return
```

`desktop` 下由本插件启动子进程；`web` 下宿主已经启动了 Web 构建，本插件只管密码门与转发；
其它任何 profile（包括 `default`）**立即返回、零副作用**。

桌面端的判定写法与 DSH 自己一致，见
`@deepseek-ai/dsh-web-app/cordis.patch.yml:303`：

```yaml
disabled: !!js "ctx.get('profileContext')?.name !== 'desktop' || !process.env.DSH_PRIMARY_RUNTIME"
```

### 2. 防止嵌套启动

子进程会带上 `DSH_DESKTOP_AUTOWEB_CHILD=1`，插件一旦看到这个标记也直接返回。这是步骤 1 之外的第二道保险。

### 3. 启动与 `dsh web` 完全相同的命令

```js
const args = ['--expose-internals', cliEntry(state.anchor)]
if (shared) args.push('--profile', SHARED_PROFILE, '--patch', sharedPatch)
else args.push('web')
args.push('--port', String(port))
if (openBrowser === false) args.push('--no-open')
spawn(process.execPath, args, {
  cwd: state.cwd,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: childEnvironment(),
})
```

`cliEntry(anchor)` 从安装包 manifest 的 `bin` 字段得出 `dsh` 入口——也就是 shim 执行的那个文件。
它**不**再拼 `dsh-desktop-host/lib/cli.js`：那个路径只在 Electron 打包布局下存在，
开发检出里目录名是 `apps/desktop-host`。这段历史见 [changelog/0007](changelog/0007-cli-entry-path.md)。

锚点 `state.anchor` 来自 `profileContext.installAnchor`，在 `apply` 里解析一次后传给 `startServer`。
模块级 schema 加载（`import` 期，那时还没有 `ctx`）用 `DSH_INSTALL_DIR` 或 `process.argv[1]`
向上找带 `@deepseek-ai/dsh` manifest 的目录；两者都不成立时**明确报错并说清检查了什么**，
不去猜 `resources/app.asar`。见 [changelog/0006](changelog/0006-install-anchor.md)。

### 4. 给子进程一个干净的环境

子进程必须启动 **`web`** profile，不能继承父进程的 `desktop` 身份。因此所有 `DSH_*` 变量都被剔除，
只保留 `DSH_HOME` —— 它只说明 profile 树在哪里，不说明当前是谁：

```js
for (const [key, value] of Object.entries(process.env)) {
  if (value === undefined) continue
  if (key.toUpperCase().startsWith('DSH_') && key !== 'DSH_HOME') continue
  environment[key] = value
}
environment.ELECTRON_RUN_AS_NODE = '1'
environment[CHILD_MARK] = '1'
```

这与 `@deepseek-ai/dsh-subprocess` 里的 `scrubbedParentEnv()` 是同一套策略。

### 5. 解析 URL 并落盘

`@deepseek-ai/dsh-web-app` 在 `printUrl` 打开时（默认 `true`）会打印一行：

```
dsh web: http://127.0.0.1:64961/?token=hGFrn1-…
```

插件对 `stdout` 和 `stderr` 都做行缓冲，用 `/^dsh web: (\S+)$/u` 匹配，打印到日志，
并写入：

```
$DSH_HOME/desktop-autoweb.url
```

**这一步是必需的**：Windows 上 Electron GUI 宿主的 stdout 用户根本看不到，也不会写进任何日志文件，
只 `console.log` 的话，服务器起来了但没人能访问。

命中之后立刻把 URL 交给 `startGate()`：解析出端口与 token，起密码门，可选起对外监听。

### 6. 每个进程一个服务器，而不是每次插件加载一个

```js
const RUNTIME = Symbol.for('dsh-desktop-web.runtime')
const state = globalThis[RUNTIME] ?? (globalThis[RUNTIME] = { child: undefined, … })
```

状态放在 `globalThis` 而不是模块级变量，因为 Cordis 每次 HMR 重载都会销毁并重新求值模块。
Web 服务器的生命周期是**进程**，所以重载既不能杀掉它，也不能再起一个。

> 早期版本把 spawn 放在 `ctx.effect(...)` 里，结果每次重载 disposer 都杀服务器、下次加载再起一个新的，
> 出现了多个重复的 `dsh web` 子进程。这就是改成 `globalThis` 的原因。

### 7. 清理过期的 URL

启动时先删掉上一次留下的 `desktop-autoweb.url`，避免文件里的 URL 指向一个已经不存在的服务器。

### 8. 改设置不重启插件

配置字段大多声明为 `.volatile()`，设置页的改动会直接写进运行中的引用，
Loader 只发出 `loader/volatile-update`，不会重启插件：

```js
ctx.on('loader/volatile-update', () => {
  if (sameAsBuilt(state, config)) return
  stopServer(state); stopGate(state); startServer(state, config)
})
```

`openBrowser` 是普通字段，改它就是要重启这一行。由于一个进程只能服务一个 profile，
切换 `sharedProfile` **必须**换掉子进程 —— 没有原地迁移这回事。

### 9. 回收旧版本留下的子进程

HMR 会替换模块，但对普通的 `apply` 不会调用 disposer；于是应用运行期间升级的文件，
继承了进程却拿不到旧子进程的句柄 —— 那个孤儿还占着端口。因此 `apply` 会先去查上一个版本
用过的键，把找到的进程杀掉：

```js
const LEGACY_OWNED = Symbol.for('dsh-desktop-web.owned')
function reapLegacyChild() {
  const legacy = globalThis[LEGACY_OWNED]
  if (legacy === undefined) return
  delete globalThis[LEGACY_OWNED]
  try { if (legacy.exitCode === null && legacy.signalCode === null) legacy.kill() } catch {}
}
```

### 10. 状态出口

设置页跑在浏览器里，看不到 `profileContext`，也没有渠道问"密码门起来了吗"。
所以 `apply` 在 `webServer` 上注册一条 exact 只读路由 `/desktop-web/status`（`auth: 'required'`），
两种 profile 都注册——因为它们都有设置页，只是"谁拥有子进程"不同。

---

## 设置页的实现约束

`client.js` 注册一个 `settings.section` 条目（导航 id 为 `dsh-desktop-web`，`order` 为 `120`）。
它通过宿主的 `configForms` 服务读写本插件自己的 Config，寻址用的是 Loader **条目 id**
（`desktop-autoweb`）—— 也就是 DSH 说的设置命名空间，**不是**包名。

```
settings.section  ── 账户
                  ── 通用
                     …
                  ── 桌面端自动启动网页版      ← 本页
```

三条容易踩的规则：

1. **模块 id 必须等于包名**。`__ModuleLoader__.load({ id })` 的 id 与 `package.json.name` 必须一致，
   否则 bundle 加载后注册不上，设置页静默不出现。见 [changelog/0001](changelog/0001-client-bundle-id.md)。
2. **组件参数不要叫 `key`**。`key` 是 React 的保留 prop，会被拦截、永不传给组件，
   于是每一行的保存都写到 `undefined` 上。见 [changelog/0002](changelog/0002-react-key-prop.md)。
3. **`configForms.get()` 收的是 Host 条目 id**，而 `slot.register()` 的 `id` 是短名（`dsh-desktop-web`）。
   这两者与模块 id 是**三套**不同的东西。

侧边栏必须以裸包名对齐：`dsh-client-modules` 只会把包的浏览器半侧挂到说明符**就是**裸包名的那一行上，
而 patch 层插的正是这一行。

设置表单由 Host 的 schemastery `describe()` 决定，**不支持** password/secret 字段类型——
所以密码框是在自有 slot 里用 `h('input', { type: 'password' })` 自绘的，`NumberRow` / `TextRow` /
`ToggleRow` 三个组件都是这个思路。

---

## 实验性功能：让 Web 端共享桌面端 Profile

打开 `sharedProfile` 后，Web 服务器会为它自己启动**桌面端 Profile**，
于是浏览器里的页面带着桌面端所有的插件与设置。不复制、不迁移。

> [!WARNING]
> 尽管绝大多数插件都是 Web/Desktop 全兼容，但谁都无法保证某个插件是
> Desktop-only(例如 dsh-wallpaper-engine)，所以请三思而后行

### 原理

`--profile desktop` 会被直接拒绝：

```
error: profile "desktop" is managed exclusively by the Electron application
```

于是插件注册了**第二个 profile 名**，指向同一个目录 —— 一个目录联接（junction）：

```
$DSH_HOME/profiles/desktop-shared  ──junction──▶  $DSH_HOME/profiles/desktop
```

再用它启动。只有联接的名字不同；bundle 列表、`node_modules`、每一个插件行都是桌面端的那一份。

桌面端有两行假定自己被 Electron 宿主托着，所以子进程会收到一份每次启动都重写的修正 overlay
（`$DSH_HOME/desktop-autoweb.shared.yml`）：

```yaml
- id: webserver
  config:
    host: '127.0.0.1'          # dsh-web-lan-access 会写 0.0.0.0，服务器直接拒绝
    port: !!js ctx.webStartup?.port ?? 3080   # 覆盖 config 会替换整行，必须补全
    compression: gzip
    compressionLevel: 1
    compressionThresholdBytes: 1024
- id: connection
  config:
    trustedHosts: ['127.0.0.1', 'localhost']  # 桌面端的值读 ctx.webRuntime，这里没有
```

没有它，子进程会以
`webserver: host "0.0.0.0" is an unspecified (wildcard) address…` 和
`cannot get property "webRuntime" without inject` 失败。

如果联接准备失败，插件会打印 `desktop-autoweb: not sharing the Desktop profile: …`
并静默退回普通 `web` profile —— 两种情况下桌面端本身都照常工作。

---

## 局域网发布的三段架构与原理

DSH 的 Web 服务器只肯绑**一个具体的本机地址**，`0.0.0.0` 会被直接拒绝：

```
webserver: host "0.0.0.0" is an unspecified (wildcard) address, which is not supported:
binding every interface would expose remote code execution to the network;
bind one concrete IPv4 or IPv6 address of a local interface instead
```

所以对外发布不能只靠改个配置。本插件搭了三段，从外到内：

```
浏览器 ──▶ publicPort（0.0.0.0，本插件）
              │  白名单在这里
              ▼
           password gate（127.0.0.1，本插件）
              │  密码门在这里
              ▼
           Web 构建（127.0.0.1:port，DSH 自己）
```

`publicPort` 留 0 就只有密码门，没有对外监听 —— 密码门自己也没有意义，
所以**密码为空时连密码门都不启动**，Web 构建保持仅本机。

### 反向代理：为什么必须有它

DSH 的请求围栏同时比对 `Host` 与 `Origin`，只认 loopback 与它自己声明的 bind 地址。
从局域网进来的请求两者都是外部地址，实测返回 **403 forbidden**：

```
经代理，只改写 Host               → /api 403
经代理，同时改写 Host 与 Origin   → /api 401（穿过了围栏，落到鉴权）
```

`socat` 只是 TCP 转发，改不了 HTTP 头，所以这一段必须是 HTTP 反向代理。
`gateway.js` 只改写**指向它自己**的 `Origin`/`Referer`：外来 origin 原样透传，
交给 Web 构建自己的跨域围栏去拒绝 —— 无条件改写会把跨站请求洗成同源。

### 请求分流

密码门只拥有四个路径，其余一律代理：

| 条件 | 动作 |
| --- | --- |
| `/api/envelope` | 校验方法、同源、token 就绪、密码已设、盐长、轮数夹紧，返回信封 |
| `/crypto.js` | 返回 `BROWSER_CRYPTO_SOURCE`（不落盘，见下） |
| `/login`、`/index.css`、`/main.js` | `static/` 下的登录页资源 |
| 带 `?token=` | 直接代理（表单自己的交接，此时还没有 cookie） |
| 有会话 cookie | 直接代理 |
| 其它一切 | **401 + 说明页**，不猜请求者想要什么 |

最后一行的来历值得记一笔：早先版本用 `Accept` / `sec-fetch-mode` 推断"这是不是导航"，
再决定 302 到表单还是转发拿 401。猜错的两个方向都有代价——把导航认成资源调用，
访问者会看到 Web 构建自带的「Connect to this Host」页；把资源调用认成导航，
前端会拿到一段 HTML 而不是它认识的 401，从可恢复状态变成解析错误。
现在统一回 401 并说明该做什么，不再猜。

### 对外监听：socat 或内置 relay

有 `socat` 就用它（`TCP4-LISTEN:<port>,fork,reuseaddr`，可带 `range=` 做 ACL），
没有就用 `node:net` 的内置 relay，两者行为一致、都绑 `0.0.0.0`。
两套后端跑同一套测试，所以回退路径不是冷代码——理由见 [docs/robust.md](docs/robust.md)。

`socat` 的路径可以由 `socatPath` 指定；不指定时**只试裸名 `socat`**，交给操作系统按 `PATH` 解析。
不维护写死的候选目录表：那种表必然漏掉 NixOS、`~/.local/bin`、Homebrew ARM 前缀，
而它漏掉时的表现和"没装 socat"一模一样。

`socat` 的多个 `range=` 是 **AND** 不是 OR —— 写成 `range=10.0.0.0/8,range=127.0.0.0/8`
之后没有地址能同时落在两个网段里，所有连接都会被拒。所以：**只列一个网段时用 socat，
列了多个就用 relay**（它的匹配器是 OR）。

### 白名单与 `forceProxy`

`acl` 支持 IPv4 与 `addr/bits`，空格、逗号、分号都能当分隔符。
写了一份名单时，**`127.0.0.0/8` 会被自动加上**，否则你会在命名了局域网网段的瞬间
把自己锁在自己的密码门外面。`forceProxy` 关掉这个例外，让名单对本机同样生效。

> [!WARNING]
> 只写 `acl` 而不写 `forceProxy`，本机永远能进；反过来，打开 `forceProxy` 却没有
> 一条覆盖本机的网段，浏览器会连自己都打不开。这是唯一能把自己锁死的组合。

### 关于 `/crypto.js` 不落盘

登录页的密码学实现来自 `browser-crypto.js` 导出的源码字符串，而不是 `static/` 里的文件。
理由：那段源码要能被 `test/browser-crypto.test.mjs` 在 Node 下用随机向量逐项对照 `node:crypto`。
复制成静态文件等于两处真相——改了实现忘了复制，页面就会用旧算法，而服务端已经换了新的。

---

## 仓库结构与文档体系

```
dsh-desktop-web/
├── package.json          # bundle 清单：dsh.bundle.patch、dsh.client、exports、files
├── cordis.patch.yml      # 插入 `desktop-autoweb` 行及其配置
├── index.js              # 宿主侧：启动 Web 构建、装配密码门与转发、状态路由
├── gateway.js            # 密码门：反向代理 + AES 信封 + 登录页路由
├── forwarder.js          # 对外监听：socat，或内置 relay
├── browser-crypto.js     # 浏览器侧纯 JS 的 SHA-256/HMAC/PBKDF2/AES-256-CTR（源码文本）
├── client.js             # 浏览器侧：设置页
├── static/               # 登录页资源：index.html / index.css / main.js
├── icon.svg              # ≤256 KiB，已在 files 与 exports 中声明
├── locale/{en,zh}.json   # 插件页显示的 meta.title / meta.description
├── test/                 # 零依赖自测：node test/*.test.mjs
├── changelog/            # 每个已修缺陷的成因与修复原理
├── docs/                 # variables.md / hacks.md / robust.md
├── README.md             # 给使用者
├── README-en-us.md       # 英文说明
├── CONTRIBUTION.md       # 本文件：给改造者与审计者
└── LICENSE               # MIT
```

### 四个文档，四种时态

| 位置 | 记什么 | 时态 |
| --- | --- | --- |
| [`changelog/`](changelog/) | 每个已修缺陷的**成因与修复原理**（现象、根因、为什么直到出事才暴露、修法、验证、教训）。不是改动清单。 | **过去时** |
| [`docs/hacks.md`](docs/hacks.md) | **仍在使用的**绕路写法，每条必须写代价与被否决的替代方案。 | 现在时的**债务** |
| [`docs/robust.md`](docs/robust.md) | 检查过、确认站得住的做法，每条写**它挡住了什么**。 | 现在时的**资产** |
| [`docs/variables.md`](docs/variables.md) | 变量与配置字段速查表，按文件分组，带行号与出处。 | **索引** |

四者的分工靠一条判据划分：**删掉它会不会让某些场景坏掉？** 会 → `hacks.md`；
不会但会让人重新踩坑 → `robust.md`；是历史 → `changelog/`；只是查找不便 → `variables.md`。

### 关于 hack 的约定

本项目**允许** hack——手写代码也会 hack——但**不允许未登记的 hack**。

一处绕路必须在两处之一说明：**就近注释**写清"为什么这么绕"，或进 [`docs/hacks.md`](docs/hacks.md)。
后者要求写全四件事：是什么、为什么留着、代价、被否决的替代方案。两处都没有的绕路代码，按缺陷处理。

同样地，一处**看起来可疑、核查后判定正当**的写法也登记在同一文件的表尾，避免后人重复怀疑。
两者都不许直接删掉：移除一项 hack 时把它标记为"已移除"并写明哪次提交移除的，后人才知道那条路走过。

### 测试

零依赖，纯 Node：

```
node test/browser-crypto.test.mjs   # 35 项密码学向量，逐项对照 node:crypto
node test/gateway.test.mjs          # 密码门：路由、信封、代理改写、请求分流
node test/forwarder.test.mjs        # 转发：socat 与 relay 各跑一遍同一套断言
node test/anchor.test.mjs           # 安装锚点：找到、不轻信陈旧变量、找不到时说得清楚
node test/copy.test.mjs             # 两份字典对称、无空串、locale 元数据完整
node test/settings.test.mjs         # 设置页状态行的七种文案
node test/lifecycle.test.mjs        # 退出清理：正常退出、被信号终止、宿主自己处理信号
```

改完跑一遍全部；提交前再跑一遍 `node --check` 覆盖五个源文件。

`lifecycle.test.mjs` 是唯一需要起子进程的测试：它检查的是"进程怎么结束"，在同一个进程里问不出来。三个场景分别断言清理跑没跑、跑了几遍、以及信号最后归谁。

---

## 已知限制

- **HTTPS 未实现**（V2.5 计划）。当前对外是明文 HTTP，密码门保证的是"口令不出本机"，
  不是"链路上的一切都加密"。载体是校园网时这一点尤其要记住。
- **浏览器侧密码学是手写的**，因为 `http://` 局域网地址不是安全上下文，`crypto.subtle` 不存在。
  代价与退场条件写在 [`docs/hacks.md` H8](docs/hacks.md)。HTTPS 落地后这一整份可以删掉。
- **cookie 的 authority 绑定在网关之后失去区分度**：上游看到的 `Host` 恒为 loopback，
  所以同一台机器上不同外部地址访问会共享同一个 cookie 域。它成立**只因为**前面还有密码门，
  见 [`docs/hacks.md` H5](docs/hacks.md)。
- **桌面端分支没有真机验证过**：开发机上只有 `web` profile，`desktop` 路径的实现与测试都基于
  源码阅读与 mock。真机首次运行应当重点看 `desktop-autoweb:` 开头的日志。
