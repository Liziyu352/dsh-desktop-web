# dsh-desktop-web

一个极简的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：
**在桌面端启动时运行一次 `dsh web` —— 就是你手敲的那条命令 —— 并把该命令打印出来的带鉴权 URL 记录下来。**
它还能把这份 Web 界面发布到局域网/公网上：一道密码门（AES 信封）加一份来源白名单，
密码本身从不离开这台机器。设置页可以配置端口、密码、白名单与强制代理。

宿主侧零构建、零运行时依赖。装好之后不用敲任何命令：桌面端一起来，网页版就在那儿了，
地址写在 `$DSH_HOME/desktop-autoweb.url` 里。

> 想改造这个插件、审计它的实现，或者照着做一个类似的？
> 看 [CONTRIBUTION.md](CONTRIBUTION.md)：设计取舍、工作流程、仓库结构与文档体系都在那里。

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
新 bundle 通过 HMR 即可生效，不需要重启。

### 手动

CLI 也能直接管理 profile —— 通过桌面端宿主包装器调用时，`desktop` profile 是被允许的：

```
dsh plugin --profile desktop add <本目录路径>
```

---

## 设置页

在 **设置 → 桌面端自动启动网页版** 里：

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
                       socat 路径            [ （留空 = PATH） ]  保存
                       已发布 · relay :39001 → :39000
                       可从这里访问： http://192.168.1.178:39001
```

最后两行是实时状态：密码门与对外监听现在到底起没起来、别的设备该敲哪个地址。

web Profile 下「网页版端口」是灰的：那一份 Web 构建由宿主自己启动，不归本行管。

---

## 配置

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `openBrowser` | `true` | 用默认浏览器打开带鉴权的 URL，与手敲 `dsh web` 一致。设 `false` 则只记录 URL。 |
| `port` | `0` | Web 构建自己监听的端口；`0` 表示自动选空闲端口。web Profile 下由宿主负责，本项停用。 |
| `sharedProfile` | `false` | 实验性 —— 让 Web 端启动在桌面端 Profile 上。见下文。 |
| `gatePort` | `0` | 密码门监听的本机端口；`0` 表示自动选。 |
| `publicPort` | `0` | 对外发布的端口，绑在 `0.0.0.0`；`0` 表示不对外，保持仅本机。 |
| `password` | `''` | 密码门的口令。留空即关闭对外发布。 |
| `acl` | `''` | 允许连入的 IPv4 地址或 CIDR，用空格/逗号/分号分隔。留空表示不限制。 |
| `forceProxy` | `false` | 白名单是否也约束本机；默认本机始终放行。 |
| `socatPath` | `''` | `socat` 的完整路径。留空则按 `PATH` 找裸名；装在 Nix / conda / 自编译等非标准位置时填这里。 |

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
        socatPath: ''          # 留空 = PATH 里的 socat
```

---

## 局域网 / 公网访问

DSH 的 Web 服务器只肯绑**一个具体的本机地址**，`0.0.0.0` 会被它直接拒绝。
所以对外发布由本插件代劳，一共三段：

```
浏览器 ──▶ publicPort（0.0.0.0，本插件）
              │  白名单在这一层
              ▼
           密码门（127.0.0.1，本插件）
              │  口令在这一层
              ▼
           Web 构建（127.0.0.1:port，DSH 自己）
```

`publicPort` 留 `0` 就只有密码门、没有对外监听；**密码为空时连密码门都不启动**，
Web 构建保持仅本机。两者互为前提，单独存在没有意义。

### 怎么用

另一台设备的浏览器打开：

```
http://<这台机器的局域网 IP>:<对外端口>/
```

先看到的是密码页。输对了才跳到 DSH 自己的界面，之后保持登录态直到 cookie 过期。
地址填错、端口写错、或者被白名单挡在外面时，表现都是"连不上"，所以设置页底部会直接
列出本机当前可用的地址。

### 密码门为什么不传输口令

Web 界面原本的凭据是一个 `?token=…` 的 launch token，它在 URL 里，任何能连上端口的人
都能抄走。密码门把它换成"只有知道口令的人才能拆开的信封"：浏览器拿随机盐去问，
服务端用 `PBKDF2(口令, 盐)` 派生的密钥把 token 加密后交回，浏览器在本地解密。
口令只存在于这台机器的 `cordis.patch.yml` 里，请求里没有它，响应里也没有它。
错误口令解不开，改过的密文也解不开。

浏览器侧那套密码学是手写的，因为 `http://192.168.1.5:39001` 不是安全上下文，
`crypto.subtle` 在那里根本不存在。这是 [docs/hacks.md H8](docs/hacks.md) 里登记的
一处已知代价，HTTPS 落地后整份会被删除。

### 白名单

`acl` 支持 IPv4 与 `addr/bits`，空格、逗号、分号都能当分隔符。

> [!WARNING]
> 写了一份名单时，`127.0.0.0/8` **会被自动加上**，否则你会在命名了局域网网段的瞬间
> 把自己锁在自己的密码门外面。`forceProxy` 关掉这个例外，让名单对本机同样生效。
>
> 只写 `acl` 而不写 `forceProxy`，本机永远能进；反过来，打开 `forceProxy` 却没有
> 一条覆盖本机的网段，浏览器会连自己都打不开。这是唯一能把自己锁死的组合。

### 对外监听用的是什么

有 `socat` 就用它，没有就用 Node 内置的 relay，两者行为一致、能力对等。
设置页的状态行会写明当前用的是哪一个（`relay` 或 `socat`）。
`socat` 不在标准位置也可以，把完整路径填进 `socatPath` 即可。

---

## 实验性功能：让 Web 端共享桌面端 Profile

打开 `sharedProfile` 后，Web 服务器不再用干净的 `web` profile，而是启动**桌面端 Profile**，
于是浏览器里的页面带着桌面端所有的插件与设置。不复制、不迁移。

> [!WARNING]
> 尽管绝大多数插件都是 Web/Desktop 全兼容，但谁都无法保证某个插件是
> Desktop-only(例如 dsh-wallpaper-engine)，所以请三思而后行

用的是同一个目录（一个联接别名），所以插件、`node_modules`、每一行配置都是桌面端那一份。
切换这个开关需要重启子进程；准备失败时会打印
`desktop-autoweb: not sharing the Desktop profile: …` 并退回普通 `web` profile，
两种情况下桌面端本身都照常工作。实现细节见 [CONTRIBUTION.md](CONTRIBUTION.md)。

---

## URL 必须带 token

DSH 的 Web 界面是带鉴权的。`@deepseek-ai/dsh-client-connection` 会用 `?token=<launch token>`
换取签名 cookie 再跳转；不带 token 时页面返回 **401**，正文是
`dsh web authentication required; reopen the URL printed by dsh web.`

```
带 token      → 303
不带 token    → 401
```

所以请使用 `$DSH_HOME/desktop-autoweb.url` 里的完整 URL，或让它自动打开浏览器。
对外发布时这一段由密码门代劳 —— 访问者拿到的 URL 已经带好 token。

---

## 依赖条件

- DeepSeek Harness **桌面端**或 **web 端**（其它 profile 下插件完全不动作）。
- 桌面端下需要能定位 DSH 安装包（`profileContext.installAnchor`，
  或 `$DSH_INSTALL_DIR`，或从启动命令推断）；web 端不需要 —— 那里由宿主自己启动
  Web 构建，插件只负责密码门与转发。
- 插件模块本身需要 Node ≥ 20（宿主已自带）。
- `socat` 可选，没有也能用。

---

## 关闭

禁用该 bundle 即可。额外的 Web 服务器、密码门与对外监听一起停止；桌面端窗口和它自己的 GUI
不受影响 —— 它们本来就不是同一个进程。

只想关掉对外发布、保留本机：把 `password` 清空，或把 `publicPort` 设回 `0`。
两者都不需要重启 —— 它们都是 volatile 字段。

---

## 出问题时先看这三处

| 症状 | 先看什么 |
| --- | --- |
| 对外端口连不上 | 设置页状态行：是不是显示「仅本机，未对外发布」？那说明 `password` 是空的。 |
| 连上了但一直转圈 | 状态行里的「可从这里访问」，用它给的地址；填错 IP 时的表现和防火墙故障一模一样。 |
| 自己也进不去了 | `forceProxy` 被打开了，而 `acl` 里没有覆盖本机的网段。清空 `acl` 或关掉 `forceProxy`。 |
| 页面提示要 token | 用的是 `http://127.0.0.1:<Web 构建端口>` 而不是对外端口 —— 密码门才能给出带 token 的跳转。 |
| 日志说在用「内置转发」 | 没找到 `socat`。它不在 `PATH` 里时用 `socatPath` 填绝对路径；内置 relay 也能用，只是每连接多一次用户态拷贝。 |

宿主日志里 `desktop-autoweb:` 开头的行说明了它每一步做了什么，出问题时它们比界面上任何
提示都准确。

---

## 目录结构

```
dsh-desktop-web/
├── package.json          # bundle 清单：dsh.bundle.patch、dsh.client、exports、files
├── cordis.patch.yml      # 插入 `desktop-autoweb` 行及其配置
├── index.js              # 宿主侧：启动 Web 构建、装配密码门与转发
├── gateway.js            # 密码门：反向代理 + AES 信封 + 登录页路由
├── forwarder.js          # 对外监听：socat，或内置 relay
├── browser-crypto.js     # 浏览器侧纯 JS 的 SHA-256/PBKDF2/AES-256-CTR
├── client.js             # 浏览器侧：设置页
├── static/               # 登录页资源：index.html / index.css / main.js
├── icon.svg              # ≤256 KiB，已在 files 与 exports 中声明
├── locale/
│   ├── en.json           # 插件页显示的 meta.title / meta.description
│   └── zh.json
├── test/                 # 零依赖自测：node test/*.test.mjs
├── changelog/            # 每个已修缺陷的成因与修复原理
├── docs/                 # variables.md（速查）/ hacks.md（债务）/ robust.md（资产）
├── README.md             # 本文件
├── README-en-us.md       # 英文说明
├── CONTRIBUTION.md       # 给改造者与审计者
└── LICENSE               # MIT
```

---

## 参与开发

改代码之前请读 [CONTRIBUTION.md](CONTRIBUTION.md)，它写清了设计取舍、启动流程、
设置页的三条硬约束、以及四种文档各自记什么。

**查找变量与配置字段**：[docs/variables.md](docs/variables.md) 按文件列出了每个符号的行号。
在 IDE 里选中一个名字，用「在文件中查找 / 全局搜索」（`Ctrl+Shift+F` / `Cmd+Shift+F`）
就能跳到定义和所有使用点 —— 不需要在 README 里找。

本项目允许 hack，但**不允许未登记的 hack**：任何绕路写法必须在就近注释里说清原因，
或进 [docs/hacks.md](docs/hacks.md)，并写明代价与被否决的替代方案。
反过来，检查过、确认站得住的做法记在 [docs/robust.md](docs/robust.md)，
写清它挡住了什么 —— 免得后人把好东西当坏东西改掉。

---

## 许可证

MIT
