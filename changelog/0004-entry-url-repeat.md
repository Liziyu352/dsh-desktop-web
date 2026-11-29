# 0004 · 密码门端口反复跳变：事件重发 + 幂等守卫写在清扫之后

- **引入**：0.2.0
- **修复**：`7422b43`
- **影响**：浏览器连接被打断；端口不断变化，日志里留下六个不同的 gate 端口。

## 现象

一次启动，`desktop-autoweb: password gate listening on 127.0.0.1:<port>` 出现多次，端口每次都不同：

```
38317 → 39153 → 40279 → 43631 → 37441 → 33295
```

已经连上密码页的浏览器被切断；如果用户正输密码，会直接失败。

## 根因

两个原因叠加，缺一个都不会出现这个现象。

### 原因一：`webserver/entry-url` 在运行中会再次发射

实测一次启动发出 **2 次**，不是设计文档里暗示的"once"。所以 `startGate` 会被调用多次。

### 原因二：幂等守卫写在清扫之后，永不生效

`startGate` 一开始是：

```js
async function startGate(state, config, url) {
  const epoch = ++state.gateEpoch
  stopGate(state)              // ← 先清空
  const wanted = { … }         // ← 再算想要的状态
  const previous = state.built
  if (previous !== undefined && …与 wanted 全等…) return   // ← 永远不成立
```

`stopGate` 会把 `state.built` 置空（它确实该置空：没有东西在跑了）。于是 `previous` 恒为 `undefined`，守卫恒不命中，每次都重绑端口。DEBUG 日志里 `previous=null` 是这个 bug 的指纹。

## 为什么直到出事才暴露

单次启动时"重建一次"看不出问题——端口换了个新的，照样能用。只有在事件重发、且旧连接还活着的时候，才表现为连接被打断。而"事件会发两次"这件事本身也不在文档里，是实测发现的。

## 修法

把比较移到清扫之前，并且**用完整的状态快照**做比较：

```js
const wanted = { port, publicPort, password, acl, forceProxy, token, upstreamPort }
const previous = state.built
if (state.gateway !== undefined && previous !== undefined
  && previous.port === wanted.port
  && previous.publicPort === wanted.publicPort
  && previous.password === wanted.password
  && previous.acl === wanted.acl
  && previous.forceProxy === wanted.forceProxy
  && previous.token === wanted.token
  && previous.upstreamPort === wanted.upstreamPort) return

const epoch = (state.gateEpoch ?? 0) + 1
state.gateEpoch = epoch
stopGate(state)
```

`state.built = wanted` 在两处写：`publicPort === 0` 提前返回前（此时只有密码门在跑，也是一个"已完成部署"），以及 forwarder 建好之后。`stopGate` 里 `state.built = undefined` 并注释理由：

> 没有东西在跑了，后续 startGate 必须重建而不是匹配一个已不存在的部署。

同时所有内部取值改用 `wanted.*`，避免在校验和实际使用之间重新读一次 `field(config, …)`（那会引入一个新的时间窗口：校验用 A、建的时候用 B）。

竞态保护保留：每个 `await` 之后校验 `state.gateEpoch !== epoch`，是别的调用抢了就先停掉自己刚起的句柄。

## 验证

- 修前：一次启动 6 条 `password gate listening`
- 修后：一次启动 **1 条** `password gate listening`，多次请求后仍为 1 条

## 教训

**幂等守卫必须放在副作用之前。** 顺序反了，守卫读到的就是自己刚清空的状态，恒不命中——而且这种 bug 看起来像"守卫没写对"，实际是"守卫写在了错的位置"。另外：任何外部事件都不该假设"只发一次"，即便文档这么说；把去重写进自己的状态机里，比相信事件的次数可靠。
