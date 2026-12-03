# dsh-desktop-web

一个极简的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：
**在桌面端启动时运行一次 `dsh web` —— 就是你手敲的那条命令 —— 并把该命令打印出来的带鉴权 URL 记录下来。**
它还能把这份 Web 界面发布到局域网/公网上：一道密码门（AES 信封）加一份来源白名单，
密码本身从不离开这台机器。设置页可以配置端口、密码、白名单与强制代理。

宿主侧零构建、零运行时依赖：`index.js`（进程与配置）、`gateway.js`（密码门反向代理）、
`forwarder.js`（对外监听）、`browser-crypto.js`（浏览器侧纯 JS 密码学）、`client.js`（设置页）。

```
桌面端启动
        │
        ▼
  profileContext.name === 'desktop' ？
        │ 是
        ▼
  spawn ── DeepSeek Harness.exe --expose-internals …/dsh-desktop-host/lib/cli.js web --port 0
        │                                   （或：--profile desktop-shared --patch …）
        │
        ▼
  子进程输出  "dsh web: http://127.0.0.1:64961/?token=…"
        │
        ▼
  插件写入  $DSH_HOME/desktop-autoweb.url
```

---

## 为什么必须是子进程

`dsh web` 不是一个可以在当前进程里调用的函数，它本身就是**启动一个进程**：

```
dsh web
  → resources/runtime/cli/bin/dsh.cmd
  → "DeepSeek Harness.exe" --expose-internals …/dsh-desktop-host/lib/cli.js web
  → runProfile({ profile: "web", … })
```

三条硬约束决定了无法“就地变成网页版”：

| 约束 | 具体表现 |
| --- | --- |
| 一个进程只能有一个 profile | `profileContext.name` 由 `profile-boot` 在启动时 `provide()` 一次，之后不再改变。桌面宿主永远是 `desktop`。 |
| 端口与配置在启动时注入 | 宿主自己的端口、host、TLS、patch 层都在 boot 时定死（`--no-open --host 127.0.0.1 --port 0`）。 |
| 提供的内容不同 | 桌面端窗口已经在 `127.0.0.1:60415` 提供服务了，但那是 **`desktop`** profile（带 dshmarket、侧边栏、桌宠、workbuddy 等）。`dsh web` 提供的是干净的 **`web`** profile（只有 `dsh-base` + `dsh-web-app`）。两个 profile ⇒ 两个进程。 |

所以插件并没有“自己写一个 HTTP 服务”，它跑的就是 shim 跑的那条 CLI，同一个可执行文件、同一个入口。

---

## 工作流程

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

### 1. 判定是否为桌面端

```js
const profile = ctx.get('profileContext')
if (profile?.name !== 'desktop') return
```

这是 **DeepSeek Harness 自己就在用的写法**，见
`@deepseek-ai/dsh-web-app/cordis.patch.yml:303`：

```yaml
disabled: !!js "ctx.get('profileContext')?.name !== 'desktop' || !process.env.DSH_PRIMARY_RUNTIME"
```

任何其它 profile —— 包括子进程自己要启动的 `web` —— 在这里就直接返回，因此不可能形成套娃。

### 2. 防止嵌套启动

子进程会带上 `DSH_DESKTOP_AUTOWEB_CHILD=1`，插件一旦看到这个标记也直接返回。这是在步骤 1 之外的第二道保险。

### 3. 启动与 `dsh web` 完全相同的命令

```js
const args = ['--expose-internals', desktopCliPath()]
if (shared) args.push('--profile', SHARED_PROFILE, '--patch', sharedPatch)
else args.push('web')
args.push('--port', String(port))
if (openBrowser === false) args.push('--no-open')
spawn(process.execPath, args, {
  cwd: profile.cwd,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: childEnvironment(),
})
```

`desktopCliPath()` 从 `$DSH_INSTALL_DIR` 解析出
`…/@deepseek-ai/dsh-desktop-host/lib/cli.js`；没有该变量时回退到
`dirname(process.execPath)/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh`。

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

`port` 与 `sharedProfile` 声明为 `.volatile()`，设置页的改动会直接写进运行中的引用，
Loader 只发出 `loader/volatile-update`，不会重启插件：

```js
ctx.on('loader/volatile-update', () => {
  if (port === state.port && shared === state.shared) return
  stopServer(state)
  startServer(state, config)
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

---

## 设置页

`client.js` 注册一个 `settings.section` 条目（导航 id 为 `dsh-desktop-web`，`order` 为 `120`）。
它通过宿主的 `configForms` 服务读写本插件自己的 Config，寻址用的是 Loader **条目 id**
（`desktop-autoweb`）—— 也就是 DSH 说的设置命名空间，不是包名。

```
settings.section  ── 账户
                  ── 通用
                     …
                  ── 桌面端自动启动网页版      ← 本页
                       网页版端口            [ 0 ]  保存
                       ──────────────────────────────
                       让网页版共享桌面端的插件和配置    [ 关 ]
                       实验性功能
                       尽管绝大多数插件都是 Web/Desktop 全兼容，但谁都无法保证某个
                       插件是 Desktop-only(例如 dsh-wallpaper-engine)，所以请三思而后行

                       局域网访问
                       对外端口              [ 0 ]  保存
                       密码门端口            [ 0 ]  保存
                       访问密码              [ ········ ]  保存
                       允许的来源            [ 192.168.0.0/16 ]  保存
                       来源列表也约束本机     [ 关 ]
                       已发布 · relay :39001 → :39000
```

web Profile 下「网页版端口」是灰的：那一份 Web 构建由宿主自己启动，不归本行管。

两侧必须以裸包名对齐：`dsh-client-modules` 只会把包的浏览器半侧挂到说明符**就是**裸包名的那一行上，
而 patch 层插的正是这一行。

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

## 局域网 / 公网访问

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

### 密码门：口令从不传输

Web 界面的凭据是一个 `?token=…` 的 launch token，它在 URL 里，任何能连上端口的人都能抄走。
密码门把它换成「只有知道口令的人才能拆开的信封」：

```
浏览器                                    密码门
  │ 生成 16 字节随机 salt
  │  GET /api/envelope?salt=…&iterations=…
  │ ─────────────────────────────────────▶
  │                              把它和 token 一起
  │                              用 PBKDF2(口令, salt) 派生出的密钥
  │                              做 AES-256-CTR + HMAC-SHA256
  │ ◀─────────────────────────────────────  { iv, ciphertext, tag, iterations }
  │
  │ 本地用同一个口令算出同一把密钥，验证 tag，解密，拿到 token
  │ location.replace('/?token=…')  ← DSH 原生流程从这里开始
  ▼
```

口令**只**存在于这台机器的 `cordis.patch.yml` 里，请求里没有它、响应里也没有它。
错误口令解不开（tag 验不过），改过的密文也解不开。

浏览器侧的密码学是 `browser-crypto.js` 里手写的一份 —— 因为 `http://192.168.1.5:39001`
不是安全上下文，`crypto.subtle` 在那里**根本不存在**。它实现了 SHA-256、HMAC-SHA256、
PBKDF2 与 AES-256-CTR，`node test/browser-crypto.test.mjs` 用固定向量把它和 `node:crypto`
逐项对齐（共 35 项）。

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

### 对外监听：socat 或内置 relay

有 `socat` 就用它（`TCP4-LISTEN:<port>,fork,reuseaddr`，可带 `range=` 做 ACL），
没有就用 `node:net` 的内置 relay，两者行为一致、都绑 `0.0.0.0`。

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

### 实测

在 `DSH_HOME=/tmp/dshv2` 的临时 profile 上跑的（端口 40310 是 Web 构建，40311 是对外口）：

```
GET  http://192.168.1.178:40311/login                  → 200（密码表单）
GET  http://192.168.1.178:40311/api/envelope?salt=…    → 200（信封）
     解开信封                                          → token 与 dsh web 打印的一致
GET  http://192.168.1.178:40311/?token=…               → 200（44 KB 的 boot HTML）
GET  http://192.168.1.178:40311/（带 cookie）           → 200
GET  http://192.168.1.178:40311/desktop-web/status     → 200 {"mode":"web",…}
GET  http://192.168.1.178:40311/（不带 token 也不带 cookie） → 401
```

**导航与 API 得到不同的回复**，这是刻意的。浏览器敲地址栏或点链接时
（`GET` + `sec-fetch-mode: navigate`），没带会话也没带 `token` 的请求会被
**302 到 `/login`**，而不是让你看到 Web 构建自己的 “Connect to this Host” 页面——
那张页面要求你输入一个你根本拿不到的 token。API 调用与静态资源照旧直接转发，
由 Web 构建回它自己的 `401`，前端代码认识那个状态。

```
GET  /            （导航、无 cookie、无 token）  → 302 → /login
GET  /?token=…    （导航、无 cookie，表单交回来） → 303（放行，否则死循环）
GET  /            （导航、带 dsh-auth-* cookie） → 200
GET  /            （sec-fetch-mode: cors）       → 401（交给 Web 构建）
```

`/desktop-web/status` 是给设置页用的只读路由 —— 它跑在浏览器里，看不到 `profileContext`，
也没有别的渠道知道密码门到底起没起来。

---

## URL 必须带 token

DSH 的 Web 界面是带鉴权的。`@deepseek-ai/dsh-client-connection` 会用 `?token=<launch token>`
换取签名 cookie 再跳转；不带 token 时页面返回 **401**，正文是
`dsh web authentication required; reopen the URL printed by dsh web.`

实测（对接真实实例）：

```
带 token      → 303
不带 token    → 401
```

所以请使用 `$DSH_HOME/desktop-autoweb.url` 里的完整 URL，或让它自动打开浏览器。

---

## 安装

### 在 DeepSeek Harness 里（推荐）

让 agent 安装该 bundle，或用 **插件 → 添加插件** 指到本目录。底层等价于：

```
plugin_manager  action: install_bundle  target: <本目录的绝对路径>
```

已确认的返回：

```json
{ "stage": "enable", "enabled": true, "changed": true, "application": "applied" }
```

之后 profile 的 `package.json` 会带上 link 依赖，`dsh.profile.bundles` 里也会出现它。
新 bundle 通过 HMR 即可生效；重载会再次执行 `apply`，步骤 1–6 的那些防护正是为此存在。

### 手动

CLI 也能直接管理 profile —— 通过桌面端宿主包装器调用时，`desktop` profile 是被允许的：

```
dsh plugin --profile desktop add <本目录路径>
```

---

## 配置

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `openBrowser` | `true` | 用默认浏览器打开带鉴权的 URL，与手敲 `dsh web` 一致。设 `false` 则只记录 URL。 |
| `port` | `0` | Web 构建自己监听的端口；`0` 表示自动选空闲端口。web Profile 下由宿主负责，本项停用。 |
| `sharedProfile` | `false` | 实验性 —— 让 Web 端启动在桌面端 Profile 上。 |
| `gatePort` | `0` | 密码门监听的本机端口；`0` 表示自动选。 |
| `publicPort` | `0` | 对外发布的端口，绑在 `0.0.0.0`；`0` 表示不对外，保持仅本机。 |
| `password` | `''` | 密码门的口令。留空即关闭对外发布。 |
| `acl` | `''` | 允许连入的 IPv4 地址或 CIDR，用空格/逗号/分号分隔。留空表示不限制。 |
| `forceProxy` | `false` | 白名单是否也约束本机；默认本机始终放行。 |

除 `openBrowser` 外都是 volatile 字段：设置页写入即时生效，不会重启插件行。

在本 bundle 的 `cordis.patch.yml` 里改，或通过 GUI 的 **插件** 页、以及插件自己的设置页改。

```yaml
- insert:
    - id: desktop-autoweb
      name: '@liziyu352/dsh-desktop-web'
      config:
        openBrowser: false
        port: 3080
        sharedProfile: false
        gatePort: 39000        # 密码门（仅本机）
        publicPort: 39001      # 对外发布
        password: '换掉这一串'
        acl: '192.168.0.0/16 10.0.0.0/8'
        forceProxy: false
```

---

## 依赖条件

- DeepSeek Harness **桌面端**或 **web 端**（其它 profile 下插件完全不动作）。
- 桌面端下需要 `$DSH_INSTALL_DIR`，或标准安装目录结构，用于定位 `dsh-desktop-host/lib/cli.js`；
  web 端不需要它 —— 那里由宿主自己启动 Web 构建，插件只负责密码门与转发。
- 插件模块本身需要 Node ≥ 20（宿主已自带）。
- 想让内置 relay 之外还多一个选择，可以装 `socat`；没有它也能用。

---

## 关闭

禁用该 bundle 即可。额外的 Web 服务器、密码门与对外监听一起停止；桌面端窗口和它自己的 GUI
（按当前运行情况是 `http://127.0.0.1:60415`）不受影响 —— 它们本来就不是同一个进程。

只想关掉对外发布、保留本机：把 `password` 清空，或把 `publicPort` 设回 `0`。
两者都不需要重启 —— 它们都是 volatile 字段。

---

## 目录结构

```
dsh-desktop-web/
├── package.json          # bundle 清单：dsh.bundle.patch、dsh.client、exports、files
├── cordis.patch.yml      # 插入 `desktop-autoweb` 行及其配置
├── index.js              # 宿主侧：启动 Web 构建、装配密码门与转发
├── gateway.js            # 密码门：反向代理 + AES 信封
├── forwarder.js          # 对外监听：socat，或内置 relay
├── browser-crypto.js     # 浏览器侧纯 JS 的 SHA-256/PBKDF2/AES-256-CTR
├── client.js             # 浏览器侧：设置页
├── icon.svg              # ≤256 KiB，已在 files 与 exports 中声明
├── locale/
│   ├── en.json           # 插件页显示的 meta.title / meta.description
│   └── zh.json
├── test/                 # 零依赖自测：node test/*.test.mjs
├── changelog/            # 每个已修缺陷的成因与修复原理，0011 是 hack 登记表
├── README.md             # 本文件
├── README-en-us.md       # 英文说明
├── LICENSE               # MIT
└── .gitignore
```

## 审计与 hack

每个已修缺陷都在 [`changelog/`](changelog/) 里有一份记录，写的是**成因与修复原理**，不是改动清单：现象、根因、为什么直到出事才暴露、修法、验证、教训。目的是让没有逐行读过代码的人也能判断一次修复凭什么是对的。

`changelog/0011-hacks.md` 是**仍在使用的 hack 登记表**。本项目允许 hack，但任何绕路的写法必须在两处之一说明：就近注释写清"为什么这么绕"，或进这张表——表里除了"是什么"还必须写**代价**和**被否决的替代方案**。两处都没有的绕路代码，按缺陷处理。

一起列在表尾的还有"曾被认为可疑、核查后判定为正当"的写法，避免后人重复怀疑同一处。

## 许可证

MIT
