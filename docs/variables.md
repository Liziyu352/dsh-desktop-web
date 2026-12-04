# 变量与配置字段一览

这份表的存在理由是**让读者在不逐行读代码的情况下掌握全局**：想知道 `publicPort` 和 `gatePort` 有什么区别、`RUNTIME` 这个 symbol 是干什么的、`STATIC_FILES` 里到底有哪几个路径，看这里就够了。

用法：在 IDE 里选中一个名字，用「在文件中查找 / 全局搜索」（VS Code `Ctrl+Shift+F`、JetBrains `Ctrl+Shift+F`、Vim `:grep`）跳到它的定义与所有使用点。本文件的每一项都给出了**所在文件**，方便直接定位。

代码里的**函数说明**与**就近的"为什么"注释**仍然保留在原处——那是 blame 时要看的东西。这里不复制它们，只做索引。

---

## 一、`index.js` —— 插件入口（Host 侧）

### 1.1 Cordis 契约

| 名字 | 行 | 说明 |
| --- | --- | --- |
| `name` | 24 | `'desktop-autoweb'`。Cordis 插件名，**不是**包名。与包名不同的原因见 [changelog/0001](../changelog/0001-client-bundle-id.md) |
| `inject` | 27 | `['profileContext']`。必须拿到 profile 才能判断该做什么 |
| `apply` | 703 | 唯一入口。三种 profile 只有两种动作（`desktop` / `web`），其余立即返回 |

### 1.2 安装锚点（决定"从哪儿读 schema、从哪儿起子进程"）

| 名字 | 行 | 说明 |
| --- | --- | --- |
| `DSH_PACKAGE_NAME` | 36 | `'@deepseek-ai/dsh'`。用来判断某个目录是不是安装包 |
| `packageNameOf(dir)` | 43 | 读 `<dir>/package.json` 的 `name`，失败返回 `undefined` |
| `walkToDsh(file)` | 61 | 从文件所在目录向上最多 12 跳，找 name 匹配的目录 |
| `installAnchor()` | 91 | 模块级 schema 加载用的锚点：`DSH_INSTALL_DIR` → `walkToDsh(process.argv[1])` → `undefined`。**刻意不听 `process.execPath`**，原因见 [0006](../changelog/0006-install-anchor.md) |
| `loadSchemastery()` | 115 | 从锚点解析 `@deepseek-ai/schemastery`，失败返回 `undefined` |
| `z` | 136 | `loadSchemastery()` 的结果，模块加载期求值一次 |
| `anchorFromProfile(profile)` | 280 | 从 `profileContext.installAnchor` 得出锚点目录并校验 manifest。这是 `apply` 之后的**唯一权威来源** |
| `cliEntry(anchor)` | 303 | 从锚点 manifest 的 `bin` 字段得出 `dsh` 入口。**不再拼 `dsh-desktop-host`**，原因见 [0007](../changelog/0007-cli-entry-path.md) |

### 1.3 配置 schema（`Config`，行 143）

| 字段 | 类型 / 默认 | volatile | 说明 |
| --- | --- | --- | --- |
| `port` | number `0` | 是 | Web 构建的端口。`0` = 由系统选。**desktop 模式下由本插件启动的子进程使用**；web 模式下由宿主决定，此字段不生效 |
| `sharedProfile` | boolean `false` | 是 | 让 Web 构建基于 Desktop profile 启动（目录联接 + overlay，见 `SHARED_PROFILE`） |
| `openBrowser` | boolean `true` | 否 | 子进程起来后是否打开浏览器窗口 |
| `publicPort` | number `0` | 是 | **对外**监听端口，即转发器的监听口。`0` = 不对外开放，仅回环 |
| `gatePort` | number `0` | 是 | **密码门**的端口。`0` = 由系统选。外部访问者实际连到这里，再由它转发到 `port` |
| `password` | string `''` | 是 | 解开 launch token 的密码。空 = 关闭密码门 |
| `acl` | string `''` | 是 | 允许的来源，IPv4 或 CIDR，空格/逗号/分号分隔。空 = 放行所有人 |
| `forceProxy` | boolean `false` | 是 | 打开后 `acl` 也约束本机（默认本机总被放行，见 [H2](hacks.md)） |
| `socatPath` | string `''` | 是 | `socat` 的完整路径。空 = 按 `PATH` 找裸名；给了值就只认它（不可执行会说明并回退 relay），见 [0014](../changelog/0014-socat-discovery.md) |

`publicPort` 与 `gatePort` 的关系：**外部 → `publicPort`（转发器）→ `gatePort`（密码门）→ `port`（Web 构建，仅回环）**。

### 1.4 符号与常量

| 名字 | 行 | 值 | 说明 |
| --- | --- | --- | --- |
| `CHILD_MARK` | 165 | `'DSH_DESKTOP_AUTOWEB_CHILD'` | 环境变量名。设为 `1` 的子进程会跳过 `apply`，防止无限嵌套 |
| `URL_FILE` | 168 | `'desktop-autoweb.url'` | 子进程打出的带 token URL 落到 `$DSH_HOME` 下的哪个文件名 |
| `URL_LINE` | 171 | `/^dsh web: (\S+)$/u` | 从子进程 stdout 里认出 URL 的正则 |
| `STATUS_PATH` | 179 | `'/desktop-web/status'` | 设置页读取运行状态的只读路由（`auth: 'required'`） |
| `RUNTIME` | 185 | `Symbol.for('dsh-desktop-web.runtime')` | 进程级状态（home / cwd / urlPath / child / token / gateway / forwarder…）。放 `globalThis` 上是因为它属于**进程**而非插件实例：插件重载不能重启子进程 |
| `installExitHooks(state)` | 200 | — | 装一次 `exit` 与 `SIGINT`/`SIGTERM`/`SIGHUP` 钩子，调用 `stopGate` + `stopServer`。`exit` 在进程被信号杀掉时不执行，所以信号也必须听；两种 profile 都装（web 下没有子进程但有门与转发器）。见 [0015](../changelog/0015-orphaned-listener.md) |
| `HOOKED` | 218 | `Symbol.for('dsh-desktop-web.hooked')` | 钩子是否已安装的置位 |
| `LEGACY_OWNED` | 225 | `Symbol.for('dsh-desktop-web.owned')` | 旧版本留下子进程的存放点，`apply` 用它来收尸 |
| `SHARED_PROFILE` | 232 | `'desktop-shared'` | 共享 Desktop profile 时用的 profile 名 |
| `SHARED_PATCH_FILE` | 235 | `'desktop-autoweb.shared.yml'` | 共享时写在 `$DSH_HOME` 下的 overlay 文件名 |
| `SHARED_PATCH` | 242 | YAML 文本 | overlay 内容：把 webserver 绑回 `127.0.0.1`、开 gzip、`trustedHosts` 只留回环 |

### 1.5 内部函数

| 名字 | 行 | 说明 |
| --- | --- | --- |
| `field(config, key)` | 261 | 读一个配置字段，兼容 volatile 引用（`.get()`）与普通值 |
| `childEnvironment()` | 318 | 子进程环境：丢弃除 `DSH_HOME` 外所有 `DSH_*`，设 `ELECTRON_RUN_AS_NODE=1` 与 `CHILD_MARK` |
| `ensureJunction(link, target)` | 336 | 建目录联接；已存在但不指向目标时明确报错，不擅自删 |
| `prepareSharedProfile(home)` | 362 | 建联接 + 写 overlay，返回 patch 路径 |
| `stopServer(state)` | 373 | 杀掉子进程 |
| `safePort(value)` | 388 | 整数且 0–65535，否则 `0` |
| `readReadyUrl(url)` | 402 | 从带 token 的 URL 里取出 `{port, token}` |
| `stopGate(state)` | 412 | 停转发器与密码门，并清 `state.built` |
| `startGate(state, config, url)` | 443 | **核心**：起密码门、可选起转发器；含幂等守卫（与 `state.built` 比对）与竞态守卫（`state.gateEpoch`） |
| `lanAddresses()` | 544 | 本机非回环 IPv4（跳过 `172.*` docker 网桥与 `127.*`），给设置页显示"可从这里访问" |
| `statusOf(state)` | 561 | 组装 `/desktop-web/status` 的 JSON |
| `pickReadyUrl(baseUrl, entries)` | 586 | 从 `webserver/entry-url` 的 entries 里挑带 token 的那条 |
| `startServer(state, config)` | 603 | 起子进程（`--expose-internals <cliEntry> …`），逐行解析 stdout 找 URL |
| `reapLegacyChild()` | 685 | 收掉旧版本遗留的子进程 |

---

## 二、`gateway.js` —— 密码门 + 反向代理

### 2.1 常量

| 名字 | 行 | 值 | 说明 |
| --- | --- | --- | --- |
| `DEFAULT_ITERATIONS` | 27 | `210_000` | PBKDF2 默认轮数（OWASP 2023 对 PBKDF2-SHA256 的建议量级） |
| `MIN_ITERATIONS` | 30 | `10_000` | 客户端可要求的下限；再低就失去意义 |
| `MAX_ITERATIONS` | 33 | `600_000` | 客户端可要求的上限；再高会拖垮宿主 |
| `SALT_BYTES` | 36 | `16` | 页面必须提供的盐长度 |
| `KEY_BYTES` | 39 | `32` | AES-256 密钥与 HMAC 密钥各自的字节数（PBKDF2 输出 `KEY_BYTES * 2`） |
| `SESSION_COOKIE` | 49 | `/^dsh-auth-[A-Za-z0-9_-]{43}$/u` | 上游 Web 构建下发的会话 cookie 形状。**只看名字与存在性，不校验值**，见 [H6](hacks.md) |
| `STATIC_DIR` | 57 | `<模块目录>/static` | 登录页资源目录。用 `fileURLToPath` 而非 `import.meta.dirname`（后者要 Node 20.11，而 `engines` 承诺 20 起） |
| `STATIC_FILES` | 65 | 见下 | 登录页自己拥有的路径 → `[文件名, content-type]` |
| `CRYPTO_PATH` | 78 | `'/crypto.js'` | `BROWSER_CRYPTO_SOURCE` 的响应路径。**不放进 `static/`**：那份源码要能被 Node 测试逐项对照 `node:crypto`，复制成静态文件等于两处真相 |
| `REFUSAL_PAGE` | 197 | HTML | 无凭据时返回的说明页 |

`STATIC_FILES` 的四个条目：`/login` 与 `/login/` → `index.html`（走模板渲染）；`/index.css` → `index.css`；`/main.js` → `main.js`。其余路径一律代理到上游。

### 2.2 函数

| 名字 | 行 | 说明 |
| --- | --- | --- |
| `readStatic(name)` | 88 | 每次请求重新读盘（这些文件是给人增量改的，缓存会让"改完没生效"变成新谜） |
| `escapeHtml(text)` | 97 | 转义插入模板的文本 |
| `derive(password, salt, iterations)` | 115 | PBKDF2-HMAC-SHA256 → 64 字节：前 32 驱动 AES-256-CTR，后 32 用于 HMAC |
| `seal(password, salt, token, iterations)` | 130 | 造信封：明文 = `salt ‖ token`，返回 `{iv, ciphertext, tag, iterations}`（base64） |
| `sameOrigin(headers)` | 155 | 信封接口只接受同源请求（`sec-fetch-site: cross-site` 直接拒） |
| `renderLogin(options)` | 177 | 把 `static/index.html` 的四个占位换成本次请求的值 |
| `startGateway(options)` | 225 | 启动监听，返回 `{port, stop()}`。`password` / `token` 都可传函数（每次请求重新求值，支持热更新） |
| `sameBytes(a, b)` | 467 | 定长比较（由 `startGateway` 内部的 `seal` 用到） |
| `cookieName(authority)` | 477 | `dsh-auth-` + `sha256(authority)` 的 base64url，与上游规则一致，测试用来核对 |

### 2.3 请求分流（`startGateway` 内部，按顺序）

| 条件 | 动作 | 行 |
| --- | --- | --- |
| `pathname === '/api/envelope'` | 校验方法 + 同源 + token 就绪 + 密码已设 + 盐 16 字节 + 轮数夹紧，返回信封 | 265 |
| `pathname === '/crypto.js'` | 返回 `BROWSER_CRYPTO_SOURCE` | 321 |
| `pathname` 在 `STATIC_FILES` 里 | 返回对应静态文件（HTML 走 `renderLogin`） | 332 |
| 带 `?token=` | 直接代理（表单自己的交接，此时还没有 cookie） | 370 |
| 没有 `?token=` 但有会话 cookie | 代理给上游 | 同上 |
| 其它一切 | **401 + `REFUSAL_PAGE`**，不猜请求者想要什么 | 同上 |
| （`upgrade`） | 同样改写 authority 后转发 WebSocket | 408 |

「不猜」这条是本轮 review 的直接产物：原先有一个 `wantsPage()` 用 `Accept` / `sec-fetch-mode` 推断"这是不是导航"，猜错的两个方向都有代价。现在统一回 401 并说明该做什么。

---

## 三、`forwarder.js` —— 对外监听（socat / 内置 relay）

| 名字 | 行 | 值 / 说明 |
| --- | --- | --- |
| `LOOPBACK_RANGE` | 24 | `{bits: 8, mask: 0xff000000, network: 0x7f000000}`，即 `127.0.0.0/8`。自动追加用，见 [H2](hacks.md) |
| `SOCAT_START_TIMEOUT` | 27 | `2_000`。等 socat 打 `listening on` 的毫秒数 |
| `runnable(binary)` | 38 | `execFileSync(binary, ['-V'])` 是否成功。**传裸名字就交给操作系统按 `PATH` 解析** |
| `findSocat(preferred)` | 61 | 给了 `preferred` 就只试它（不可执行 → `undefined`，调用方会说明原因）；没给就试裸名 `'socat'` |
| `parseRange(text)` | 75 | `'192.168.0.0/16'` → `{bits, mask, network}`；只接受 IPv4 与 `addr/bits` |
| `parseRanges(text)` | 96 | 按 `/[\s,;]+/u` 切，返回 `{ranges, rejected}` |
| `allows(address, ranges)` | 114 | **OR** 语义：任一网段命中即放行；空表放行所有人；`::ffff:` 前缀会剥掉 |
| `startSocat(options)` | 132 | 用 `TCP4-LISTEN:<port>,fork,reuseaddr[,range=…]` + `TCP:127.0.0.1:<target>` |
| `startRelay(options)` | 207 | 内置 `node:net` 转发，同等 ACL。见 [robust R1](robust.md#r1--socat-起不来就回退内置-relay) |
| `freePort()` | 252 | 探一个空闲端口（socat 不支持端口 0，见 [0008](../changelog/0008-socat-port-zero.md)） |
| `startForwarder(options)` | 278 | 统一入口，返回 `{port, kind: 'socat'\|'relay', stop()}` |

`startForwarder` 的选项：`listenPort`（0 = 自动探）、`targetPort`、`acl`、`forceProxy`、`socatPath`（空 = 走 `PATH`）、`log`。

后端选择逻辑：`effective.length > 1` 走 relay（socat 的多个 `range=` 是 AND，见 [0005](../changelog/0005-socat-range-and.md)）→ 否则试 socat → 失败回退 relay，并在日志里说明是哪一种失败。

---

## 四、`browser-crypto.js` —— 浏览器侧原语（源码文本）

整份文件是一个导出的字符串 `BROWSER_CRYPTO_SOURCE`（`String.raw` 模板），在页面里执行后定义以下全局：

| 名字 | 说明 |
| --- | --- |
| `B64.encode(bytes)` / `B64.decode(text)` / `B64.hex(bytes)` | base64 与十六进制互转 |
| `SHA256_K` | SHA-256 的 64 个轮常量 |
| `sha256(bytes)` | → `Uint8Array(32)` |
| `hmacPads(key)` / `hmacWithPads(pads, message)` / `hmacSha256(key, message)` | HMAC-SHA256，预展开 pad 便于 PBKDF2 复用 |
| `pbkdf2Sha256(password, salt, iterations, dkLen)` | PBKDF2-HMAC-SHA256 |
| `AES_SBOX` | 标准 AES S-box（256 项硬编码，见 [0010](../changelog/0010-aes-sbox.md)） |
| `xtime(v)` | GF(2⁸) 上乘 2 |
| `aesExpandKey(key)` | AES-256 密钥扩展，15 组轮密钥 |
| `aesEncryptBlock(roundKeys, block)` | 单块加密（测试对照 FIPS-197 C.3 用） |
| `aesCtr(key, iv, data)` | CTR 模式（加解密同一函数） |
| `deriveKey(password, salt, iterations)` | PBKDF2 → 64 字节，前 32 是 AES key、后 32 是 HMAC key |
| `sealOpen(password, salt, iv, ciphertext, tag, iterations)` | 解信封。先验 HMAC 再解密，明文前 16 字节须等于盐，否则 `undefined` |
| `concatBytes(a, b, c)` / `constantTimeEqual(a, b)` | 工具 |

**注意**：这段源码里**不能出现反引号**（含注释里的），否则会提前结束 `String.raw` 模板。见 [0009](../changelog/0009-template-literal-backtick.md)。

---

## 五、`client.js` —— 设置页（浏览器侧 bundle）

| 名字 | 行 | 说明 |
| --- | --- | --- |
| 模块 id | 18 | `'@liziyu352/dsh-desktop-web'`。**必须等于包名**，见 [0001](../changelog/0001-client-bundle-id.md) |
| `NS` | 24 | `'dsh-desktop-web'`。settings slot 的注册 id（短名惯例） |
| `ENTRY_ID` | 25 | `'desktop-autoweb'`。传给 `configForms.get()` 的 **Host 条目 id**，不是包名 |
| `zh` / `en` | 27 / 70 | 各 40 个文案 key，必须对称（`test/copy.test.mjs` 会查） |
| `DICTIONARIES` | 113 | `{ zh, en }` |
| `activeLocale` | — | 最近一次 `locale.getSnapshot()` 的值，纯防御性回退 |
| `translate(locale, key)` | 124 | 查字典，回退 `en`，再回退 key 本身 |
| `translateSeat(t)` | 135 | 把组件拿到的 `t` 包成 `(key) => translate(activeLocale, key)` |
| `useFormSnapshot(form)` | 145 | 订阅 `configForms` 的表单快照 |
| `styles` | 158 | 内联样式表，含 `statusLine`（`whiteSpace: 'pre-line'` 让状态行能换行） |
| `parsePort(text)` | 191 | 整数 0–65535，否则 `undefined` |
| `parseAcl(text)` | 204 | 逐项校验 IPv4 + 可选 `/bits`，返回规范化后的空格连接串 |
| `useWriter(form, say)` | 223 | 返回 `{busy, error, commit(key, next), setError}` |
| `useStatus()` | 247 | 每 5 秒 `fetch('/desktop-web/status')`，卸载时清定时器 |
| `NumberRow` | 277 | 数字输入行。**参数名是 `name` 不是 `key`**（`key` 会被 React 拦截，见 [0002](../changelog/0002-react-key-prop.md)） |
| `TextRow` | 329 | 文本 / 密码输入行（`kind: 'password'` 时 `type=password`、宽 160px、`autocomplete=new-password`） |
| `ToggleRow` | 379 | 开关行，可带 badge 与 warning |
| `describeStatus(status, say)` | 413 | 把 `/desktop-web/status` 的 JSON 变成给人看的状态行（四态：未启动 / 仅本机 / relay / socat，另加"可从这里访问"） |
| `Section({ form, t })` | 432 | 整页装配：`port`（web 模式下灰显）→ `sharedProfile` → 局域网段 → `publicPort` → `gatePort` → `password` → `acl` → `forceProxy` → `socatPath` → 状态行 → URL 提示 |

---

## 六、`static/` —— 密码页资源

| 文件 | 作用 | 谁读它 |
| --- | --- | --- |
| `static/index.html` | 页面骨架，四个占位：`{{TITLE}}`、`{{NOTICE}}`、`{{CONFIG}}`、`{{DISABLED}}` | `gateway.js` 的 `renderLogin()` |
| `static/index.css` | 全部样式（含深色模式） | 浏览器直接请求 `/index.css` |
| `static/main.js` | 表单行为：生成盐 → 取信封 → 本地解密 → 带 token 跳转 | 浏览器直接请求 `/main.js` |
| （`/crypto.js`） | 不是磁盘文件，由 `BROWSER_CRYPTO_SOURCE` 在响应时给出 | 浏览器直接请求 |

改样式只动 `index.css`，改交互只动 `main.js`，改文案改 `index.html` 与 `client.js` 的字典——三者互不相干，这是把它们拆开的全部理由。
