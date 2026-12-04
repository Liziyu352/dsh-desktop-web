# 0014 · socat 路径写死成四个目录，且回退时丢掉了自动放行的回环

- **引入**：0.2.0（`forwarder.js` 首次成文时）
- **修复**：本次 review 整改
- **影响**：前一半让"装在别处的 socat"完全失效；后一半在 socat 启动失败时把操作者锁在门外。

## 现象

两处，根因不同但都在同一个文件里。

### 一、`findSocat()` 只认四个写死的位置

```js
const SOCAT_CANDIDATES = ['/usr/bin/socat', '/usr/local/bin/socat', '/bin/socat', '/opt/homebrew/bin/socat']
```

四个目录之外安装的 `socat`——NixOS 的 `/nix/store/…`、`~/.local/bin`、Homebrew 在 Apple Silicon 上的 `/opt/homebrew`（这个碰巧在表里）、FreeBSD 的 `/usr/local/bin`（也在表里）、以及任何用户自己 `cargo`/`conda`/手工装的位置——一律视为"没装"。

更糟的是**失败的表现和"没装"一模一样**：都是回退到内置 relay。用户看到的是"我明明装了 socat，为什么状态行显示 relay"，而没有任何信息说明它找过哪里。

### 二、回退分支传错了变量

```js
const effective = ranges.length === 0 || forceProxy || coversLoopback
  ? ranges
  : [...ranges, { range: LOOPBACK_RANGE, text: '127.0.0.0/8' }]
…
return startRelay({ listenPort, targetPort, ranges, log })   // ← 用的是 ranges
```

`effective` 是"白名单 + 自动追加的 `127.0.0.0/8`"，`ranges` 是用户字面写的那份。**当 `socat` 启动失败而回退到 relay 时，relay 拿到的是没有回环的那份** —— 于是操作者在自己的机器上打开设置页旁边给的地址，连接被自己的白名单拒掉。

## 根因

前半段是一个常见的错位：把"我知道的常见安装位置"翻译成"唯一的安装位置"。写表的时候脑子里是 Ubuntu + macOS，实际部署环境不是。

后半段是变量命名太接近导致的复制粘贴级失误：`ranges` 与 `effective` 只差一个词，两者在同一函数里相邻定义，回退分支在三十行之外。类型相同、形状相同，编译器与 linter 都不会说话。

## 为什么直到出事才暴露

前半段：开发机上 `socat` 就在 `/usr/bin`。测试里那条 `note socat found at socat` 是修复后的输出；修复前是 `note socat found at /usr/bin/socat`，两者都让测试通过。

后半段：**测试从没让 socat 启动失败过**。测试里"走 relay"是通过强制传入一个不可执行的路径来构造的——而在修复前，那个入口参数叫 `binary`，测试传 `{ binary: null }`，走的正是 `binary !== undefined` 的假分支，然后直接进 `startRelay({ …, ranges })`。测试只断言"kind 是 relay"和"能往返成功"，用的是 `acl: '127.0.0.0/8'`——而 `127.0.0.0/8` 本来就在用户的字面名单里，`coversLoopback` 为真，`effective` 与 `ranges` 内容相同。**这条 bug 在测试的输入下不可见。**

判据：**当两个变量的值在某种输入下相等时，测试必须故意让它们不相等**，否则测不到"用错了一个"。这里的反例输入是 `acl: '10.0.0.0/8'`——但它只出现在"socat 成功"的用例里，从没和"relay 回退"组合过。

## 修法

前半段：删表，交给 `PATH`。

```js
function runnable(binary) {
  try { execFileSync(binary, ['-V'], { stdio: 'ignore', timeout: 1_000 }); return true }
  catch { return false }
}

export function findSocat(preferred) {
  const asked = typeof preferred === 'string' ? preferred.trim() : ''
  if (asked !== '') return runnable(asked) ? asked : undefined
  return runnable('socat') ? 'socat' : undefined
}
```

把裸名字交给 `execFileSync` 就是让操作系统按 `PATH` 解析。一个写死的位置表必然漏项，而它漏掉时的表现和"没装"无法区分；`PATH` 是这台机器上"哪些命令可用"的唯一权威答案。

同时把显式指定做成**硬承诺**：`socatPath` 给了值就只试它，不可执行时**不静默回退**，而是打日志说清楚：

```
forwarder: the configured socat "/opt/foo/socat" is not executable; using the built-in relay
```

三种失败因此各有各的话：配置的路径不可执行 / socat 装了但起不来 / 没装。修复前它们共用一句话。

后半段：回退分支改传 `effective`，并把三个分支的日志拆开。

## 验证

`test/forwarder.test.mjs` 的改动比代码更值得记：

- 强制走 relay 的方式从 `{ binary: null }`（一个已不存在的入口参数）改成 `{ socatPath: NO_SOCAT }`，其中 `NO_SOCAT = '/nonexistent/socat-for-tests'`。这样测的是**真实的那条路径**：配置了一个不可执行的路径 → `findSocat` 返回 `undefined` → 回退。修复前那条 `{ binary: null }` 其实什么也没测到，因为 `binary` 已经不被读取了。
- 每个后端现在都跑完整六项：选中正确、报告真实端口、往返成功、stop 后端口释放、`acl: '10.0.0.0/8'` 下回环仍可达、`forceProxy: true` 下回环被拒。最后两项正是让 `effective` 与 `ranges` 不相等的那组输入。

```
ok   socat backend selected          ok   relay backend selected
ok   socat reports a real port       ok   relay reports a real port
ok   两个后端都完成往返
ok   两个后端 stop 后都释放端口
ok   socat keeps loopback reachable for a LAN-only allowlist
ok   relay keeps loopback reachable for a LAN-only allowlist   ← 修复前这条会失败
ok   socat refuses loopback when forceProxy is on
ok   relay refuses loopback when forceProxy is on
```

## 教训

1. **不要用"我见过的位置"代替"系统告诉我它是谁"。** `PATH`、`which`、manifest 的 `bin` 字段——这些都是权威答案；候选表只是没问对问题时的补丁。
2. **"没找到"和"不能用"必须分开报告。** 三种失败共用一条日志时，用户没有办法区分自己配错了和程序找错了。
3. **相邻的 `x` 与 `effectiveX` 是最危险的复制粘贴源。** 它们类型相同、作用域相邻、名字只差一点，静态检查全过。要么改名到不相似（`literalRanges` / `enforcedRanges`），要么让它们在测试里必然取到不同值。
4. **测试的一条铁律**：如果一个分支的变异不会让任何用例失败，那个分支就是没被测到。这里"传 `ranges` 还是 `effective`"的变异，在修复前的全部用例下都不改变结果。
