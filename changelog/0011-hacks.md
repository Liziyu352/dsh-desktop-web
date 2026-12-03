# 0011 · 仍在使用的 hack 登记表

**这份文件的存在意义是：本项目允许 hack，但不允许未登记的 hack。**

任何一处既有注释、又是绕路、又无法用"这就是正确的做法"解释的代码，都必须在这里有一行。如果一段代码既没有就近注释说明它为什么绕，也没有出现在这里，那它就是一个缺陷——请开 issue 或直接修。

登记项按"代价从高到低"排列。每项包含：**是什么 / 为什么留着 / 代价 / 被否决的替代方案**。

---

## H1 · 探端口与 socat 绑定之间的竞态

**位置**：`forwarder.js` 的 `freePort()` 与 `startForwarder()`
**changelog**：[0008](0008-socat-port-zero.md)

```js
const listenPort = options.listenPort === 0 || options.listenPort === undefined
  ? await freePort()
  : options.listenPort
```

**是什么**：`socat` 不支持 `TCP4-LISTEN:0`，也不能回报自己挑的端口。所以先用 Node `listen(0)` 探一个空闲端口，关掉，再把这个数字交给 socat。**两步之间端口可能被别的进程抢走。**

**为什么留着**：`0` 是 `publicPort` 的默认值，语义是"自己挑一个"。三条替代路都更差（见下）。

**代价**：

- 极端情况下启动失败，日志出现 `could not publish port <n>: listen EADDRINUSE` 或 socat 的 `E bind(5, {AF=2 0.0.0.0:<n>}, 16): Address already in use`
- 失败**不静默**：会回退到内置 relay（同样失败才会真正中止），并在日志里说明
- 无法完全消除：只要端口号要经过"先探后交"，就有窗口

**被否决的替代方案**：

| 方案 | 否决理由 |
| --- | --- |
| 让 socat 自己挑端口 | 拿不到端口号，除非解析 `-d -d` 日志里的 `listening on …:<port>`——比竞态更脆 |
| `publicPort: 0` 时不启动对外监听 | 违背 `0` 的既有语义（relay 分支确实能自动挑） |
| 一律用内置 relay | 放弃 socat 的 `fork` 成熟实现，而 socat 在单网段场景下更省资源 |

---

## H2 · 自动把 loopback 追加进白名单

**位置**：`forwarder.js` 的 `coversLoopback` / `effective` 计算
**changelog**：[0005](0005-socat-range-and.md)

```js
const effective = ranges.length === 0 || options.forceProxy === true || coversLoopback
  ? ranges
  : [...ranges, { range: LOOPBACK_RANGE, text: '127.0.0.0/8' }]
```

**是什么**：用户写了非空白名单、但里面**没有** loopback 时，自动加一条 `127.0.0.0/8`。也就是"白名单并不严格按用户写的执行"。

**为什么留着**：不这么做就会有一个必然的坑——用户从本机配好"只允许 192.168.1.0/24"，保存的瞬间**自己也被锁在门外**，连设置页都回不去改。这不是理论风险，而是第一次实测就差点发生的事。

**代价**（诚实地说，这是安全性与可用性的交换）：

- `acl` 的语义变成"外部来源白名单 + 本机始终放行"，而不是"全部来源白名单"
- 审计者读到 `acl` 配置时不能直接推断出实际生效的集合，必须知道这条规则
- 已用 `forceProxy: true` 提供"严格模式"出口，并在设置页文案里写明默认行为（`forceProxyDescription`：'默认本机（127.0.0.0/8）总被放行，即使来源列表里没有写它。开启后来源列表对本机同样生效——注意别把自己锁在外面。'）

**为什么不算纯 hack**：它有明确的用户可见开关（`forceProxy`）与文案，行为可预期。列在这里是因为它**偏离了配置的字面含义**。

---

## H3 · 多网段时不用 socat、改用内置 relay

**位置**：`forwarder.js` 的 `startForwarder()`
**changelog**：[0005](0005-socat-range-and.md)

```js
if (effective.length > 1) {
  log('forwarder: more than one range, so the built-in relay enforces the allowlist')
  return startRelay({ listenPort, targetPort, ranges: effective, log })
}
```

**是什么**：在**相同配置**下，后端会在 socat 与 relay 之间切换——写一个网段用 socat，写两个用 relay。用户看到的是 `forwarder: relay` 或 `forwarder: socat`。

**为什么留着**：socat 的多个 `range=` 是 AND（见 0005），无法表达"任一命中即可"。要么自己实现 ACL，要么自己实现 TCP 转发；后者是 relay 已经做的事。

**代价**：

- 两种后端意味着两套行为，测试必须各跑一遍（`test/forwarder.test.mjs` 确实两套都跑）
- relay 是单进程 `node:net`，连接数远超 socat（每连接一个 `fork` 子进程）时有差异
- 用户可能不理解为什么改了一下白名单，后端名字就变了——所以日志明确打出原因

**被否决的替代方案**：

| 方案 | 否决理由 |
| --- | --- |
| 只用 socat，多网段合并成一个超网 | 只在网段恰好可合并时成立（`192.168.0.0/16` 可以，`10/8 + 192.168/16` 不行），会悄悄扩大放行范围 |
| 只用 socat，多网段时拒绝启动并报错 | 让一个合法配置变成错误，且用户没有解释可看 |
| 只用 relay | 放弃 socat；且 relay 要自己实现所有 TCP 细节（半关闭、超时、错误路径） |

---

## H4 · `webserver/entry-url` 用 `setTimeout(…, 0)` 延后一个 tick

**位置**：`index.js` 的 `apply()` 内
**changelog**：[0003](0003-entry-url-timing.md)

```js
ctx.on('webserver/entry-url', (baseUrl, entries) => {
  setTimeout(() => { void startGate(state, config, pickReadyUrl(baseUrl, entries)) }, 0)
})
```

**是什么**：监听回调里不立刻干活，而是推一个宏任务推迟到下一轮。

**为什么不算 hack**：这不是"等一会儿应该就好了"的猜测，而是 Cordis `emit` 的**同步语义**的直接后果——`emit` 同步跑完所有监听者才返回，所以任何读"其他监听者写入的内容"的回调都必须让出当前 tick。就近有注释说明这一点。

列在这里是因为它**看起来像延迟 hack**，而未来读代码的人很可能会想"为什么要 setTimeout"。**如果将来 Cordis 改成异步 emit，这里就成了真正的 hack 并会失效**（会变成不必要的延迟，但不会错）。

**代价**：一个 tick 的延迟；极小的时序不可读性。

---

## H5 · 网关只改写指向自家 origin 的 `Origin` / `Referer`

**位置**：`gateway.js` 的 `rewriteAuthorities()`
**changelog**：0.2.0 提交信息（`7422b43`）

```js
if (new URL(headers.origin).host === publicAuthority) headers.origin = `http://${upstreamAuthority}`
```

**是什么**：Web build 的信任栅栏**同时比对 `Host` 与 `Origin`**（实测：只改 `Host` → 403；两个都改 → 401，穿过栅栏进入鉴权）。所以网关必须改。但只改"指向自己"的那些：外部 origin 原样透传，让 Web build 自己的跨域围栏去拒绝。

**为什么必须这么绕**：无条件改写会把**跨站请求洗成同源**——那等于我们自己拆掉了 CSRF 防线，比不加网关更糟。有条件改写才能既穿过栅栏、又保住栅栏的语义。

**代价**：

- `Host` 一定被改写 → Web build 看到的 authority 永远是 `127.0.0.1:<upstreamPort>`。这也意味着**官方 cookie 的 authority 绑定失效**（cookie 名恒为 `dsh-auth-<sha256("127.0.0.1:<port>")>`）。实测确认：从 LAN 访问拿到的 cookie 名与 `cookieName('127.0.0.1:40310')` 完全相同。
- 这是**已知的语义偏移**：官方设计的"cookie 绑定到具体 authority"在这里退化成"绑定到上游 loopback"，因此同一台机器上不同外部地址访问会共享同一个 cookie 域。因为前面还有我们的密码门（AES 信封 + 每次新盐），这被认为是可接受的；但**如果将来把密码门换成更弱的东西，这条就会变成安全问题**。

---

## H6 · 密码门不转发 loopback 请求的鉴权

**位置**：`gateway.js` 的路由分发
**changelog**：0.2.0 提交信息

**是什么**：`/login` 与 `/api/envelope` 之外的一切请求直接代理到上游，**网关自己不校验任何身份**。身份校验只有一处：信封接口要求"有密码配置"且每次给新盐。

**为什么留着**：官方鉴权（launchToken + cookie）在上游，网关不该复制它。设计上的分工是"网关负责把 token 加密递交给浏览器，上游负责校验 token"。

**代价**：绕过密码页**不等于**拿到访问权——但没有 token 的请求会一路打到上游并拿到 401。也就是说**暴露面上多了一层转发**，上游的 401 是唯一防线。如果上游配置出问题（例如误开了某个 `auth: 'anonymous'` 路由），网关不会拦。

**缓解**：`/desktop-web/status` 路由是 `auth: 'required'`；`trustedHosts` overlay 只放行声明的 authority。

---

## H7 · 用 `resources/app.asar` 路径做什么都不做

**位置**：`index.js` 的 `installAnchor()` —— 明确**不**使用
**changelog**：[0006](0006-install-anchor.md)

**是什么**：这是一条**被移除**的 hack（V1 有过），列在这里是为了防止它被加回来。

**为什么必须列**：那个路径（`join(dirname(process.execPath),'resources','app.asar','dsh','node_modules','@deepseek-ai','dsh')`）在打包运行时是**对的**，所以将来有人做桌面端真机测试时会发现"加回来就好了"——而它会重新引入 0006 那个潜伏 9 天的缺陷（在开发检出/手工启动时静默失效）。

**正确做法**：`apply` 里用 `profileContext.installAnchor`；模块级 schema 用"manifest 校验过的环境事实"，两者都拿不到时**明确报错并说清检查了什么**。

---

## H8 · 没有 `sec-fetch-mode` 时用 `Accept` 猜"这是导航"

**位置**：`gateway.js` 的 `wantsPage()`
**changelog**：[0012](0012-landing-redirect.md)

```js
const mode = request.headers['sec-fetch-mode']
if (mode !== undefined) return mode === 'navigate'
return (request.headers.accept ?? '').includes('text/html')
```

**是什么**：`sec-fetch-mode` 是现代浏览器自动加的请求头，`navigate` 明确表示"地址栏 / 点击链接"。没这个头时（旧浏览器、部分 WebView、人肉 curl），退而用 `Accept: text/html` 猜它是不是想看页面。

**为什么留着**：只认 `sec-fetch-mode` 的话，老浏览器敲裸地址会直接拿到 401 "Connect to this Host"——正是 [0012](0012-landing-redirect.md) 要修的那个体验。用 `Accept` 兜底能让这些人也走到密码页。

**代价**：

- 这是**启发式判断**：一个 `Accept: text/html` 的 API 调用（例如某些客户端探测首页）会被 302 到 `/login`，拿到一张表单而不是 401。实际影响很小（该请求本来也会拿到 401 页面），但语义上确实是猜的。
- 反向的漏判也存在：`curl` 默认 `Accept: */*`，会被当作非导航而直接代理 → 拿到 401。这不影响真实浏览器，只影响手工排查（`curl` 需要显式加 `-H 'Accept: text/html' -H 'sec-fetch-mode: navigate'` 才能看到 302）。

**被否决的替代方案**：

| 方案 | 否决理由 |
| --- | --- |
| 只认 `sec-fetch-mode` | 老浏览器/WebView 拿到 401 页面，等于 0012 没修 |
| 用 `User-Agent` 判断 | UA 可伪造、且无法区分"导航"与"fetch 首页 HTML"，比 `Accept` 更差 |
| 所有 `Accept: text/html` 的请求都 302 | 含 `fetch('/')` 的场景（前端确实会 fetch 根路径）会被打断 |

---

## 未登记但曾被认为可疑、核查后判定为正当的写法

避免后人重复怀疑，一并记录：

| 写法 | 为什么不是 hack |
| --- | --- |
| `client.js` 的 `ENTRY_ID = 'desktop-autoweb'` 与包名不同 | `configForms.get(entryId)` 的参数是 **Host plugin entry id**（Loader 条目 id / 设置命名空间），不是包名，见 `config-form.ts:236`。与模块 id 是两套体系，见 [0001](0001-client-bundle-id.md) |
| `client.js` 的 `NS = 'dsh-desktop-web'` 是短名 | slot 注册 id 的惯例；`dsh-better-sidebar/lib/client.js` 用 `id: "better-sidebar"`，见 [0001](0001-client-bundle-id.md) |
| `browser-crypto.js` 不用 `crypto.subtle` | 局域网 http 是**非安全上下文**，`subtle` 不存在。这是环境约束，不是选择 |
| 浏览器侧硬编码 AES S-box | 固定常量硬编码优于运行时推导，见 [0010](0010-aes-sbox.md) |
| `childEnvironment()` 丢弃所有 `DSH_*`（除 `DSH_HOME`） | 防止子进程继承父 profile 的选择，使 `dsh web` 按自己的 profile 启动 |

---

## 维护规则

1. **新 hack 必须同时**：就近注释写"为什么绕" + 在本文件加一行。
2. **移除 hack 时**把对应小节标记为"已移除"并写明在哪次提交移除，不要直接删除——后人才知道这条路走过。
3. 本文件与 `changelog/*.md` 交叉引用；缺陷记录里如果提到 hack，必须链到本节对应编号。
