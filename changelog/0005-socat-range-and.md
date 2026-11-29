# 0005 · 多网段白名单下所有连接被拒：socat 的多个 `range=` 是 AND

- **引入**：0.2.0 的 `forwarder.js`（第一版把 ACL 的每个网段都塞成 socat 参数）
- **修复**：`7422b43`
- **影响**：只要白名单里写了**两个以上**网段，**所有**外部连接被拒——包括白名单内的地址。

## 现象

`acl: '127.0.0.0/8 192.168.1.0/24'` 配置下，从 `192.168.1.178` 连接对外端口，客户端拿到空响应（连接被接受后立刻关闭），socat 日志：

```
socat[…] W refusing connection from AF=2 192.168.1.178:xxxxx due to range option
```

## 根因

`socat` 的 `range=` 选项**可重复，且多个之间是 AND**：地址必须同时落在所有区间内。两个不相交的网段交集为空，于是无地址可通。

决定性实测（python 回显服务在 `127.0.0.1:39340`）：

| socat 参数 | 从 127.0.0.1 连接的结果 |
| --- | --- |
| `range=127.0.0.0/8` | `b'ECHO'` ✅ |
| `range=10.0.0.0/8,range=127.0.0.0/8` | `b''`（日志 `refusing … due to range option`） |
| 无 `range` | `b'ECHO'` ✅ |

第一版代码是：

```js
for (const { text } of ranges) listen.push(`range=${text}`)   // ← 语义错了
```

即"把每个白名单网段都告诉 socat"，而 socat 理解成"必须同时满足"。

顺带纠正另一条更早的错误认知：`range=` **是**真正拦流量的，不是只写日志；以及 CIDR 只有在 `TCP4-LISTEN`（显式地址族）下才被接受，`TCP-LISTEN` 配 `-4` 或 `addr:mask` 的 IPv6 形态会报 `syntax error in range "…" of unspecified address family`。

## 为什么直到出事才暴露

单网段配置下 `range=<x>` 只有一个，AND 退化成"必须属于 x"，行为正确。所以测试时如果只写一个网段，一切都对。多网段是"更强的能力"，反而静默变成"更严的拒绝"。

## 修法

两条路各按各自语义使用：

```js
// socat treats repeated range= as AND, not OR. One range stays with socat;
// a list falls through to the relay, whose allows() is OR.
if (effective.length > 1) {
  log('forwarder: more than one range, so the built-in relay enforces the allowlist')
  return startRelay({ listenPort, targetPort, ranges: effective, log })
}
```

即：

- 有效网段 ≤ 1 → 用 socat（更省资源、`fork` 成熟）
- 有效网段 ≥ 2 → 用内置 relay（`node:net`，逐连接判 `allows()`，语义是 OR）

同时新增 `LOOPBACK_RANGE = { bits: 8, mask: 0xff000000, network: 0x7f000000 }` 与自动追加逻辑（见下节"相关设计"）。

## 相关设计：为什么要自动加 loopback

浏览器在本机是经 loopback 访问的。如果用户只写一个局域网网段（`192.168.1.0/24`）而不含 loopback，那么**加了白名单就把操作者自己锁在门外**——连设置页都回不去改回来。所以：

```js
const coversLoopback = ranges.some(({ range }) => range.bits <= LOOPBACK_RANGE.bits
  && ((LOOPBACK_RANGE.network & range.mask) >>> 0) === range.network)
const effective = ranges.length === 0 || options.forceProxy === true || coversLoopback
  ? ranges
  : [...ranges, { range: LOOPBACK_RANGE, text: '127.0.0.0/8' }]
```

- 空名单 = 放行所有人，不需要加
- 已经覆盖 loopback（如写了 `0.0.0.0/0` 或 `127.0.0.0/8`）= 不重复加（加了会让 `effective.length` 变 2，白白把 listener 推到 relay）
- `forceProxy: true` = 用户明确要求"名单也约束本机"，尊重它，不自动加

**这是一处刻意的取舍，不是纯技术决定**：默认牺牲一点严格性，换取"用户不会把自己锁在外面"。代价写在 `changelog/0011-hacks.md`。

## 验证

`test/forwarder.test.mjs` 对 socat 与 relay 两个后端各跑一遍：

- 单网段 `10.0.0.0/8` → 从 loopback 连接（自动加 loopback）→ `ECHO:hello`
- 双网段 `'127.0.0.0/8 10.0.0.0/8'` → `ECHO:hello`（OR 生效）
- 双网段 `'10.0.0.0/8,127.0.0.0/8'` → `ECHO:hello`（分隔符无关）
- `acl='10.0.0.0/8'` 无 `forceProxy` → loopback 可达
- 同上 + `forceProxy: true` → loopback 被拒
- 真机：`acl: '127.0.0.0/8 192.168.1.0/24'` 下从 `192.168.1.178` 全流程通（`/login` 200、信封 200、token 解密、cookie 续访）

## 教训

**同一个选项重复出现时，要先查是 AND 还是 OR。** 这里的默认假设（"列表里的东西都允许"）恰好相反，而单元素列表让两种语义无法区分。凡是"把一个列表映射成重复参数"的地方，都必须先确认参数的合并语义。
