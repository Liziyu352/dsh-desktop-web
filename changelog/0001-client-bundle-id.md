# 0001 · 设置页从不出现：client bundle 注册 id 不等于包名

- **引入**：0.1.0，改名为 scoped 包 `@liziyu352/dsh-desktop-web` 那一次（`edd8028`）
- **修复**：`1ff6bb2 fix: register the client bundle under its package name`
- **影响**：设置页整个不出现。插件本体（启动 `dsh web`）正常，所以**只有想改配置的人才会发现**。

## 现象

浏览器控制台：

```
client-modules: bundle http://…/plugins/??@liziyu352/dsh-desktop-web/client.js
  loaded without registering "@liziyu352/dsh-desktop-web" via __ModuleLoader__.load
```

外观上就是设置页里少一节，没有任何报错弹窗。

## 根因

`client.js` 的首行是自报家门：

```js
window.__ModuleLoader__.load({ id: 'dsh-desktop-web', factory(require) { … } })
```

而宿主侧的 client 模块表**按包名建键**。链路（`packages/client/modules/src/index.ts`）：

1. `resolveSource(entry)` 用 `entry.options.name` 取包名（:1097-1104）
2. `reconcilePackage(packageName)` 里 `const entry = graphRow(packageName, artifactRevision(baseline), source.meta)`（:1133）
3. `graphRow(id, rev, fields)` 产出的 `WebBootEntry.id`，源码注释原文是 **"Entry name == package name"**（:532）

浏览器侧 `packages/client/modules/src/client/system.ts:162` 的 `register(registration)` 把 `registration.id` 直接当 key 存进 `this.factories`；`arrive(row)`（:203-245）加载完成后检查：

```js
if (this.factories.has(id)) return 'registered'
```

不命中就报上面那条错。

改名前包名就叫 `dsh-desktop-web`，与 `id: 'dsh-desktop-web'` 恰好一致，所以一切正常。改名成 scoped 后包名变成 `@liziyu352/dsh-desktop-web`，而 `client.js` 里的字面量没跟着改——字面量与包名脱钩了。

已装插件的佐证（全部等于包名）：`dshmarket/client/client.js` 是 `id: "dshmarket"`；`dsh-better-sidebar/lib/client.js` 是 `id: "dsh-better-sidebar"`；`@linxin666/dsh-client-ui-skill-explorer/lib/client.js` 是 `id: "@linxin666/dsh-client-ui-skill-explorer"`。scope 包也照写完整包名。

## 为什么直到出事才暴露

改包名时全仓 `grep` 的是**包名字符串**，把它换干净了；`client.js` 里那个 `id` 是**短名**，grep 不到，而且它看起来像"内部 id"而不是"包名"。当时还有若干处刻意保留的旧 token（Cordis 插件名 `desktop-autoweb`、`URL_FILE`、`Symbol.for(...)`），判断依据是"entry id = 设置命名空间，随意改会孤立用户已有配置"——这个判断对 `configForms` 那一层是对的（见下），但对模块表那一层是错的，而两处都叫 "id"。

## 修法

```js
window.__ModuleLoader__.load({ id: '@liziyu352/dsh-desktop-web', factory(require) { … } })
```

并在其上方加注释说明模块表按包名建键、否则 `loaded without registering "<package>"`。

**没有跟着改的东西，以及为什么**：

- `const ENTRY_ID = 'desktop-autoweb'`（client.js:23）——这是 `configForms.get(entryId)` 的键，参数是 **Host plugin entry id**，即 Loader 条目 id / 设置命名空间，不是包名。`packages/client/ui-settings/src/client/config-form.ts:236` 的 `ConfigFormController(this.owner, { namespace: entryId }, …)` 也印证。改它会让已有用户的配置失联。
- `const NS = 'dsh-desktop-web'`——`settings.section` 的 slot 注册 id。对照 `dsh-better-sidebar/lib/client.js:39275-39285`，那里用的是短名 `id: "better-sidebar"`，说明 slot id 与模块 id 是两套体系，短名是惯例。

## 验证

真实宿主启动后，boot HTML 里的条目：

```json
{"id":"@liziyu352/dsh-desktop-web","url":"plugins/??@liziyu352/dsh-desktop-web/client.js&rev=eec02b03d900",
 "rev":"eec02b03d900","inject":["@deepseek-ai/dsh-client-ui-settings"],"config":{"port":0,"sharedProfile":false}}
```

`id` 与我们写的一致，且 `plugins/??…client.js` 能取回 200。另有离线 SSR 验证（mock `__ModuleLoader__` / `configForms` / `slots` / `locale`）确认注册 id 与 `forms.get` 收到的 `"desktop-autoweb"` 各自正确。

## 教训

**同名的两个 "id" 含义完全不同。** 判断某个标识符能不能改，依据必须是"谁在读它"，不是"它看起来像不像内部标识"。这个缺陷的代价是把一次纯粹的改名变成了一次静默的功能丢失。
