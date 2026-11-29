# 0002 · 设置页每一行保存都无效：参数名 `key` 被 React 拦截

- **引入**：0.2.0 重构设置页时（把 `PortRow`/`SharedRow` 换成通用 `NumberRow`/`TextRow`/`ToggleRow`）
- **修复**：`7422b43 feat: publish the Web build to the LAN behind a password gate`
- **影响**：设置页七个配置项**全部保存失败**，且界面不报错。

## 现象

点"保存"什么也不发生。`form.set()` 从未被正确调用，界面上没有异常，控制台有一行容易滑过去的警告：

```
Warning: NumberRow: `key` is not a prop. Trying to access it will result in `undefined` being returned.
```

## 根因

通用组件把"要写哪个配置键"当参数传：

```js
function NumberRow({ form, key, value, disabled, titleKey, descriptionKey, invalidKey, t }) { … }
```

而 `key` 是 **React 的保留 prop**。React 在创建元素时会把它摘出来用于列表协调，**永不传给组件**。于是组件内部 `key` 恒为 `undefined`：

```js
writer.commit(key, next)   // → form.set(undefined, …)
```

`form.set(undefined, …)` 不会抛错，也不会命中任何 schema 字段，所以安静地什么也没做。

调用点当时写的是：

```js
h(NumberRow, { form, key: 'port', value: … })
```

看起来完全正常——它确实把 `key: 'port'` 传给了 `h()`，只是 React 把它吃掉了。

## 为什么直到出事才暴露

1. 重构前 `PortRow`/`SharedRow` 是**专用组件**，键名硬编码在组件体内（`form.set('port', …)`），没有这个参数，所以旧代码没有这个问题。
2. 泛化时"要写哪个键"自然变成参数，而 `key` 是最顺手的命名——它同时也是 `titleKey`/`invalidKey` 这套命名的自然延续。
3. React 只发**警告**不抛错，SSR 测试里如果不看 stderr 就完全不会发现。这个缺陷是被离线 SSR 渲染的警告输出抓到的，不是被功能测试抓到的。

## 修法

三处组件签名 `key` → `name`，内部 `writer.commit(name, …)`，调用点 `key: 'port'` → `name: 'port'`，共 7 处（`port`、`sharedProfile`、`publicPort`、`gatePort`、`password`、`acl`、`forceProxy`）。

选择 `name` 而不是 `field`/`id`：它与 `titleKey`/`invalidKey`/`placeholderKey` 这套"……Key"后缀形成对照——带 `Key` 后缀的是文案键，不带的 `name` 是配置键，读起来不会再混。

## 验证

离线 SSR（`/tmp/ssr7.mjs`，mock `__ModuleLoader__` / `configForms` / `slots` / `locale` / `fetch`）渲染 zh 8027 字符、en 9358 字符 HTML：

- 三个 number input 的值分别为网页版端口 `0`、对外端口 `39001`、密码门端口 `39000`
- `type="password"` 存在、`aria-checked="true"` 一个
- **stderr 不再出现 `is not a prop` 警告**

`test/copy.test.mjs` 另断言两字典各 36 键、无空串、源码里所有 `say('x')` 与 `Key: 'x'` 引用都存在。

## 教训

**React 把 `key`（还有 `ref`）当保留字摘走，不报错。** 一个组件参数叫 `key` 时，"传进去了"和"组件收到了"是两件不同的事。这个缺陷能进主干，是因为它的表现是"什么都没发生"——比崩溃更难被注意。
