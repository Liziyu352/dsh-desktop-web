# 0015 · 宿主被信号停掉后，转发器成了孤儿

- **引入**：0.2.0（`publicPort` 与转发器首次成文时）
- **修复**：本次 review 整改（清理临时实例时撞上）
- **影响**：每次用 `kill`/`systemctl stop`/`pnpm dsh` 的 Ctrl-C 停宿主，都会留下一个继续监听对外端口的 `socat`。下一次启动绑不上那个端口，而日志里没有任何关于"上一个进程还在"的线索。

## 现象

用 `kill $(pgrep -f "bin.ts --profile web --patch /tmp/x.yml")` 停掉测试实例，端口检查却是：

```
LISTEN 0  5  0.0.0.0:40431  0.0.0.0:*  users:(("socat",pid=4136644,fd=5))
```

宿主进程已经没了（`kill -0` 报"no such process"），密码门端口已释放，**只有 `socat` 还活着**，仍然 `TCP4-LISTEN:40431`。再启动一次同一个配置，`socat` 绑不上 40431 → 启动超时 → 回退内置 relay。功能还能用，但状态行从 `socat` 变成 `relay`，而且没有任何日志解释为什么。

## 根因

两处，缺一不可。

### 一、`exit` 钩子在信号下不执行

```js
process.once('exit', () => stopServer(state))
```

`exit` 只在进程**自己**退出时触发。被 `SIGTERM`/`SIGINT`/`SIGHUP` 终止时走的是信号路径，`exit` 监听器根本不跑。宿主的常规停止方式正是信号，所以这条钩子在最常见的那条路径上等于不存在。

### 二、钩子只装在 `startServer` 里

```js
if (globalThis[HOOKED] !== true) {
  globalThis[HOOKED] = true
  process.once('exit', () => stopServer(state))
}
```

这段在 `startServer()` 内部，而 `startServer()` 只在 `desktop` profile 下调用。`web` 模式下这一行**从来不启动子进程**——它只起密码门和转发器——所以整个 web 部署从来没有安装过任何退出钩子。偏偏 V2 的对外监听（`socat` 或内置 relay）只存在于 web 模式下，也就是唯一没有清理的那条路径上。

补一句为什么不是"内置 relay 也会有这个问题"：`relay` 是宿主自己进程里的一个 `net.Server`，进程消失时内核回收套接字，不会有孤儿。只有 `socat` 是独立子进程，需要显式收尸。

## 为什么直到清理临时实例才发现

三个条件同时成立才可见：

1. 必须**真的用 `socat`**（多网段时走 relay，而 relay 不会有孤儿）；
2. 必须**用信号停宿主**（`Ctrl-C`、`kill`、`systemctl stop`），而不是让它自己退出；
3. 必须在**同端口再启动一次**，或者去看 `pgrep socat`。

我前几轮测试都用了 `kill $(pgrep -f …)`，但没有在同端口重启过，也没检查过 `pgrep socat`——只检查了 `ss -ltn` 里"我关心的那几个端口"，而那时看到的 40431 被当成了"这个实例还在跑"。**只核对自己预期的状态，等于没核对。**

## 修法

把钩子抽成 `installExitHooks(state)`，在 `apply()` 里**起任何东西之前**调用，并且把信号也听上：

```js
function installExitHooks(state) {
  if (globalThis[HOOKED] === true) return
  globalThis[HOOKED] = true
  const shutdown = () => {
    stopGate(state)
    stopServer(state)
  }
  process.once('exit', shutdown)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    // 只在没有别的监听者时才替它决定"这个信号该终止进程"：
    // 宿主若自己装了清理流程，重发信号会让它提前退出。
    const alone = process.listenerCount(signal) === 0
    process.once(signal, () => {
      shutdown()
      if (alone) process.kill(process.pid, signal)
    })
  }
}
```

三处判断值得记：

- **`shutdown` 同时管两样东西**：`stopGate`（门 + 转发器）与 `stopServer`（desktop 下的子进程）。放在一起才不会漏掉某种组合。
- **`process.listenerCount(signal) === 0` 决定要不要重发**：如果宿主（或 `pnpm`、`systemd` 之外的父进程）自己注册了 `SIGTERM` 处理，它可能还要做别的清理，重发信号会让整个进程提前退出。只有当原本没人管这个信号（默认处置是终止）时，清理完才把它重新发给自己，让默认处置照旧生效。
- **装点从 `startServer` 挪到 `apply`**：这样 `web` 模式（没有子进程，但有门和转发器）也覆盖到，且不必在每个创建点上重复判断。

## 验证

在临时 profile（`DSH_HOME=/tmp/dshv3`）上用 `socatPath: '/usr/bin/socat'` 起实例，确认 `socat` 拿到 40431：

```
desktop-autoweb: password gate listening on 127.0.0.1:42051
desktop-autoweb: LAN listener ready on 40431 (socat) -> 127.0.0.1:42051
```

然后只对 node 进程发 `SIGTERM`（`kill -TERM <node pid>`），三秒后：

```
socat still alive?   （空）
40431                （free）
node alive?          （gone）
```

同时确认两件不该坏的事：宿主真的退出了（信号没有被吞掉），以及无关的 3080 实例不受影响。

## 教训

1. **`process.once('exit')` 不是"进程结束时会跑"，是"进程自愿退出时会跑"。** 凡是要收外部资源（子进程、锁文件、临时端口），信号也必须听；`exit` 只够覆盖正常返回。
2. **清理逻辑的位置决定它覆盖哪些模式。** 钩子写在 `startServer` 里，就等于"只在 desktop 下清理"——而这个 bug 恰好只发生在 web 下。判断标准不是"这个函数在哪个文件里合理"，而是"这条路径上会创建什么，谁会来收"。
3. **独立子进程与进程内资源不是一回事。** relay 是宿主自己的 `net.Server`，进程一死内核就回收；`socat` 是被 `spawn` 出来的别人。同一段"停止转发"的代码，对两者的保证完全不同。
4. **清理测试实例时要检查自己没预料到的残留**：`pgrep socat`、`ss -ltnp | grep <port>` 的**完整**输出，而不是只 grep 自己记得的那几个端口号。这次就是因为只看了"我的端口在不在"，把孤儿当成了活实例。
