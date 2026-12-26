# dsh-context-domains v2 — 接口契约

所有子任务按本文件实现,**不得擅自更改路由、字段名或文件归属**。
如需变更,先改本文件,并在交付说明里写明理由。

---

## 文件归属(写作用域,互不重叠)

| 文件 | 归属 | 说明 |
|---|---|---|
| `lib/model.js` | **已完成** | 纯模型:预设/域/规则/覆盖/冲突校验/桶化 |
| `lib/store.js` | **已完成** | config.json 持久化 + 从 cordis 配置迁移 |
| `lib/ai.js` | 任务 C | AI 两类能力 |
| `lib/index.js` | 任务 B | 宿主入口:Cordis 接线 + HTTP + deny 重算 |
| `client/client.js` | 任务 A | 客户端全部(胶囊行 + 设置页) |
| `_scan/test-*.mjs` | 任务 D | 验证脚本 |
| `package.json` / profile patch | **主控** | 由 lead 改,子任务不要动 |

后向兼容底线:**现行 `lib/index7.js` 不得修改**,它是可回滚的基线。

---

## 配置文档结构(config.json)

由 `lib/model.js` 的 `normalizeConfig()` 定义,权威定义见该文件。摘要:

```jsonc
{
  "version": 2,
  "activePresetId": "default",
  "presets": [
    {
      "id": "default",
      "name": { "en": "Default", "zh": "默认" },
      "createdAt": "ISO", "updatedAt": "ISO",
      "origin": "manual",            // 或 "ai"
      "domains": [
        {
          "id": "office",
          "name": { "zh": "办公", "en": "Office" },
          "description": { "zh": "…", "en": "…" },
          "icon": "optional",
          "rules": { "prefixes": ["mcp__wps-office__"], "names": [] },
          "include": [],              // 手工加入(压过规则)
          "exclude": [],              // 手工排除(压过规则,优先级最高)
          "sections": ["mcp:wps-office"],  // 隐藏时一并遮蔽的提示词段落(可空)
          "defaultOn": false,
          "order": 0
        }
      ]
    }
  ]
}
```

**匹配语义**(`model.js#claims`):`exclude` > `include` > `rules`。

---

## Subagent scoping (host only, no HTTP route)

A subagent is its own scope: `sessionOf` maps it to itself, and its visibility
map comes from `childRule` (the set its parent declared) or, without a rule,
from `positionFor(childId)` — the preset defaults. It never copies the parent's
map.

The parent declares a rule through the `subagent_domains` tool registered by this
plugin:

| Argument | Meaning |
|---|---|
| (none) | Return the domain ids and the pending rule |
| `visible: string[]` | Domains the child may use; the rest are hidden |
| `scope: 'once' \| 'all'` | `once` (default) = the next child only; `all` = every child until cleared |
| `clear: true` | Drop the pending rule |

Rules live in `pendingRule` keyed by the declaring agent id and are consumed by
`adopt()` when that agent's `agent/created` fires. `reconcile(fresh)` rebuilds
every agent from `rebase()`, so a preset switch re-derives children too without
losing what the parent asked for.

`assertToolDefinition` (host `dsh-tools`) requires `name`, `description`, a
JSON-schema `parameters`, `output.schema` and `output.render`. The definition is
written out literally rather than through `defineTool`, because the
`@deepseek-ai/dsh-tools` a profile resolves for this package is an older build
than the running Host.

---

## HTTP API

前缀路由:`{ kind: 'prefix', path: '/context-domains/api' }`
统一响应:`{ ok: true, value }` / `{ ok: false, error: { code, message } }`

| 方法 路径 | 请求 | 响应 `value` |
|---|---|---|
| `GET /state?session=<id>` | — | 见下 |
| `POST /session` | `{ session, domain, enabled }` | 同 `GET /state` |
| `GET /presets` | — | `{ activePresetId, presets: [PresetSummary] }` |
| `POST /presets` | `{ op, ... }` | `{ activePresetId, presets }` |
| `GET /catalog?preset=<id>` | — | `{ tools, buckets, unassigned, domains }` |
| `POST /domains` | `{ op, presetId, domain?, domainId?, ids? }` | `{ preset }` |
| `POST /validate` | `{ preset }` | `{ errors, warnings }` |
| `POST /ai/preset` | `{ instruction, currentPreset? }` | `{ preset, note }` |
| `POST /ai/classify` | `{ tools: string[] }` | `{ suggestions }` |
| `GET /export` | — | 完整配置文档 |
| `POST /import` | `{ document }` | `{ activePresetId, presets }` |

### `GET /state` 的 `value`

```jsonc
{
  "session": "session-…",
  "activePresetId": "default",
  "path": "C:\\Users\\…\\config.json",
  "agents": 1,
  "domains": [
    {
      "id": "office",
      "name": { "zh": "办公", "en": "Office" },
      "description": { "zh": "…", "en": "…" },
      "icon": null,
      "defaultOn": false,
      "on": false,        // 本对话是否可见
      "count": 250,       // 当前认领的工具数
      "hidden": true      // restrict 是否真的挂上了
    }
  ]
}
```

### `POST /presets` 的 `op`

| op | 其它字段 | 语义 |
|---|---|---|
| `create` | `{ name, domains? }` | 新建空/带域的预设,不激活 |
| `duplicate` | `{ id, name? }` | 复制一份 |
| `rename` | `{ id, name }` | 改名 |
| `delete` | `{ id }` | 删除;若删的是激活预设,自动切到第一个 |
| `activate` | `{ id }` | 切换,立即重算所有 agent 的 deny |
| `update` | `{ preset }` | 整份替换同 id 预设,用于一次写入多个域的改动 |
| `reorderDomains` | `{ id, ids }` | 域排序 |

### `POST /domains` 的 `op`

| op | 其它字段 |
|---|---|
| `create` | `{ presetId, domain }` — `domain` 同配置结构,`id` 可空缺自动生成 |
| `update` | `{ presetId, domainId, domain }` — 全量替换该域 |
| `delete` | `{ presetId, domainId }` |

任何写操作**必须先用 `validatePreset()` 校验**,`errors` 非空则返回 400,`code: "conflict"`。

### `GET /catalog` 的 `value`

```jsonc
{
  "tools": [{ "name": "dsh_browser_open", "description": "…" }],
  "buckets": [{ "key": "dsh_browser_*", "names": ["…"] }],
  "unassigned": ["x_search", "…"],
  "domains": [{ "id": "office", "count": 250 }]
}
```

### `POST /ai/preset`

`instruction` 是自然语言,如「把工具按业务场景分成 6 到 9 个域,办公类合并」。
返回的 `preset` **只是候选**,不落盘;客户端预览后由用户确认,再走 `POST /presets { op: 'create', domains }` 或 `activate`。
`note` 是模型给的一句话说明(可为空串)。

### `POST /ai/classify`

`tools` 是若干个工具名。返回:

```jsonc
{ "suggestions": [{ "tool": "x_search", "domain": "biolit", "reason": "…" }] }
```

`domain` 必须是**当前激活预设里已存在的域 id**,否则该条作废。

---

## AI 调用契约(任务 C)

```js
const model = ctx.agentDefaultModel.currentSelection()   // { provider, model, ... }
for await (const chunk of ctx.llm.stream({
  provider: model.provider,
  model: model.model,
  system: '…',
  messages: [{ role: 'user', content: [{ type: 'text', text: '…' }] }],
  maxTokens: 4000,
  temperature: 0,
  signal,
})) {
  // chunk.type: 'text-delta' | 'finish' | 'usage' | …
  // 累积 chunk.type === 'text-delta' 的 chunk.text
}
```

约束:

- 必须容忍模型返回 ```json 代码围栏,提取第一个 `{` 到最后一个 `}` 再 `JSON.parse`
- 解析失败要抛出可读错误,不要静默返回空
- 必须接受 `AbortSignal`,用户关掉面板就中止
- provider/model 缺失时给出明确错误(如「没有可用的模型」)

---

## 客户端契约(任务 A)

单文件 `client/client.js`,通过 `window.__ModuleLoader__.load({ id, factory })` 注册。
`factory(require)` 只能拿到平台模块:`react`、`react-dom`、`@deepseek-ai/dsh-client-locale` 等。

职责:

1. **胶囊行** — 挂在 `conversation.composer.dock`(已验证存在,order 100)。
   数据来自 `GET /state`;点击 → `POST /session`。悬停显示域描述(portal 到 `document.body`,
   因为 dock 的 `.composerSeat` 有 `will-change: transform`,会把 `fixed` 的包含块劫持)。
2. **设置页** — 挂在设置 shell 的 section slot(**任务 A 自行从 app.asar 确认 slot 名与注册选项**,
   参考 `_scan/ui-settings-client.js` 与 `@deepseek-ai/dsh-client-ui-settings-shell`)。

设置页必须支持:域列表(拖拽排序)、新建/编辑/删除域、规则编辑(前缀/精确名)、
单工具覆盖(include/exclude)、每域默认开关、未归类工具列表、工具搜索过滤、
预设切换/新建/复制/删除、导入导出、AI 两个入口(生成全预设 / 选中工具归类)。

样式:只用 `--dsw-*` 语义 token,不写死颜色;文案走 `ctx.locale`(中英)。

---

## 验收

任务 D 负责:

- `model.js` / `store.js` 的纯函数测试(已有 `_scan/test-model.mjs` 可扩充)
- 用一个假 ctx 驱动 `lib/index.js`,断言 deny 列表与 `/state` 输出
- 路由表与契约逐条对照(存在性 + 字段名)

任何任务交付时,必须写明:**改了哪些文件、跑了什么命令、结果是什么**。
