# dsh-prompt-enhancer（提示词增强）

给 DeepSeek Harness 的输入框加一个「增强」按钮：点一下，把**还没发出去的草稿**改写成一条更清晰、
更具体、可直接执行的提示词；再点一下，还原原文。

交互参考腾讯 WorkBuddy 的「增强提示词」（EnhancePrompt），实现基于 DSH 0.2.1-rc.3 的真实插槽与输入契约。

---

## 它长什么样

按钮挂在 `conversation.input.right`（输入框工具栏右侧、发送按钮之前），三态：

| 状态 | 外观 | 点击效果 |
|---|---|---|
| 空闲 | ✨ 增强 | 把当前草稿发给宿主改写，结果**直接替换**输入框 |
| 增强中 | 转圈 +「增强中」 | **取消**本次请求，草稿保持原样 |
| 已增强 | ↺ 还原 | 还原成改写前的原文 |

细节（都是产品行为，不是装饰）：

- **空草稿时自动隐藏**：没输入就不出现；零宽占位符（`U+200B` 等）不算内容。
- **输入框忙时不出现**：`phase` 为 `submitting` / `adjudicating` 时隐藏，避免点出一个白跑的请求；
  但**已增强的结果仍可还原**，不会被锁死。
- **改过就失效**：增强后你自己又编辑了草稿，「还原」自动退休，不会吞掉你后来的修改。
- **边改边等也不丢**：请求飞行期间你继续打字，结果回来时发现草稿变了，就不会覆盖，改为提示「草稿已改动，本次增强结果已放弃」。
- **切会话自动复位**：备份与错误提示不跨会话残留。
- **错误会说话**：失败时在按钮上方浮出提示条（9 秒自动消失，点一下收），不再只塞进 `title`。
- **不占对话上下文**：改写是**独立模型调用**——不创建会话、不写会话记录、不读对话历史，只看「固定系统提示 + 当前草稿」。

---

## 为什么不是「加一段前缀再让模型自己改」

那样要发出去才生效，还会污染会话记录。本插件走宿主自己的 HTTP 路由：

```
[输入框草稿]
   ↓ useInput(s => s.draft)
[✨ 按钮]（conversation.input.right 插槽）
   ↓ POST /dsh-prompt-enhancer/enhance   { text, sessionId }
[宿主半]  ctx.get('llm').stream({ system, messages, maxTokens, signal })
   ↓ 拼接 text-delta 分片 + 清洗
[写回]  inputActions.setDraft(text)   ＋ 原文存进备份，可一键还原
```

### 模型怎么选

1. 插件配置里写死 `provider` / `model`（可选）；
2. 否则跟随**当前会话**的路由（`sessions.get(id).requestContext()`）——和输入框里选的模型一致；
3. 都没有时回落到 profile 的默认模型（`agentDefaultModel.currentSelection()`）。

### 输出预算（踩过的坑）

会思考的模型会先把预算花在推理上：固定 4096 token 可能**全被推理吃掉、可见输出 0 字**，
最终只能报「截断」。所以预算按模型元数据决定：

- `resolveModelInfo()` 查到 `reasoning.efforts` 里有 `off` → 直接传 `reasoningEffort: 'off'`（改写不需要思考，快）；
- 只能思考的模型 → 预算给到 8192，并按模型自己的 `defaultMaxTokens` 封顶；
- 真被截断 → 用翻倍预算**重试一次**（只对截断重试，超时 / 无路由 / 无模型不重试）。

`resolveModelInfo()` 有 1.5 秒守卫，卡住就不等它，用保守预算直接跑。

### 安全

路由只做三件事，且先过信任围栏：

- Host 必须是回环地址或 profile 的 `trustedHosts`；
- `sec-fetch-site: cross-site` 拒绝；
- `Origin` 必须同源，或等于桌面版渲染进程的 `dsh-app://app`（Electron 会把该协议下的请求转发给宿主）。

请求体上限 64 KB，草稿上限 12000 字符，超时默认 60 秒。

---

## 路由（也用于自检）

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/dsh-prompt-enhancer/enhance` | `{ text, sessionId? }` → `{ ok, text, unchanged, provider, model, promptVariant, elapsedMs, usage }` |
| POST | `/dsh-prompt-enhancer/diag` | 同一次调用，但可钉住提示词变体（`prompt: 'v2s'`）或模型（`model: {provider, model}`），专供调参对比，按钮不会调用 |
| GET | `/dsh-prompt-enhancer/status` | 版本、模型路由、**当前生效的提示词来源**、客户端挂载心跳、最近一次运行；加 `?models=1` 附带模型目录 |
| POST | `/dsh-prompt-enhancer/alive` | 浏览器半挂载心跳（按钮真正渲染后上报） |

错误码：`empty` / `too_long` / `bad_request` / `no_route` / `llm_unavailable` / `timeout` / `truncated` /
`llm_error` / `empty_result` / `forbidden`。

---

## 提示词是可以直接改的文件（v0.2）

系统提示词不是硬编码的黑盒，而是 `~/.dsh/prompt-enhancer/system.md`：

```
~/.dsh/prompt-enhancer/
├── system.md     ← 生效中的提示词（改完下一次点击就生效，不用重启）
├── v1.md         ← 旧版（第一版，留作对比）
├── v2s.md        ← 更保守的候选版（长度上限更严）
└── model.json    ← 可选：{"provider":"…","model":"…"}，把改写钉到某个模型
```

- 宿主按 mtime 缓存读取 → **改提示词不需要重启应用**，这是能把提示词调好的前提。
- 删掉 `system.md` 就回到内置默认（内容与文件一致）；`model.json` 同理，删掉恢复「跟随会话模型」。
- 调参用 `/diag`：同一次模型调用，但不写 `lastRun`、不动你的输入框。

### 为什么不再往正文里塞「请确认」「完成后说明改动点」

第一版把「补全执行要素」写成了硬要求，模型于是每次都追加一句括号追问，还给用户派发交付动作，
模糊需求也被扩写成字体/配色/对齐的清单。v2 把这三件事变成硬性禁止，并让长度与结构跟着草稿走：
一句话的模糊草稿只写 1 段（≤120 字），两三个要求才分点，长草稿只整理不扩写。

---

## 配置（profile 的 `cordis.patch.yml`，可全部省略）

```yaml
- id: prompt-enhancer
  name: 'dsh-prompt-enhancer'
  config:
    provider: ''            # 固定改写用的 provider；留空跟随会话
    model: ''               # 固定改写用的模型；留空跟随会话
    timeoutMs: 60000        # 整次调用超时
    maxTokens: 8192         # 输出预算上限（仍受模型自身上限约束）
    extraInstruction: ''    # 追加到系统提示末尾的团队约定
    promptDir: ''           # 提示词目录；留空为 <DSH_HOME>/prompt-enhancer
```

---

## 结构

| 路径 | 作用 |
|---|---|
| `lib/index.js` | 宿主半：路由、信任围栏、模型路由、提示词文件加载、预算、清洗与错误码 |
| `lib/client.js` | 浏览器半：三态按钮、备份/还原、会话复位、浮层提示 |
| `cordis.patch.yml` | 装载宿主半的一行 `insert` |
| `locale/*.json` | 插件市场/插件管理里的标题与说明（中英） |
| `icon.svg` | 插件图标（自制） |
| `test/` | 两个离线验证脚本（浏览器半状态机 + 宿主路由边界），见 `test/README.md` |

---

## 市场调研（动手前先看别人怎么做）

插件市场目录（`awesome-dsh-plugin` 的 `plugins.json`，7406 条）里「提示词增强 / 优化」是热门赛道，280+ 条命中。
真正值得参考的是这几类做法：

| 插件 | 值得借鉴的点 | 本插件是否采用 |
|---|---|---|
| `ruiyukirin/dsh-prompt-optimization-master` | WorkBuddy 同款三态按钮（✨ / 取消 / 还原）；思考型模型会吃光输出预算，必须按 `resolveModelInfo()` 动态给额度；桌面版 Origin 是 `dsh-app://app` | ✅ 全部采用，另加「真的渲染了才算成功」的挂载心跳 |
| `dsh-better-input`（23★） | AI 润色 + **diff 预览** + 防覆盖；跟随 DSH 界面语言 | ⏳ 防覆盖与 i18n 已做；diff 预览列为 v2 |
| `dsh-smart-prompt` | 标准 / 轻量两档增强强度 | ⏳ v2 |
| `dsh-prompt-enhancer` | 额外提供 `/enhance` 斜杠命令；把「模型没读懂的问题」列在输入框下方 | ⏳ v2 |
| `dsh-prompt-forge` / `dsh-prompt-optimizer` | 先预览，再「应用」或「直接发送」 | ⏳ v2（要加第二态 UI，不做半成品） |

结论：**三态按钮 + 一键还原 + 独立模型调用**已是这轮共识基线；真正的差异化在「预览 / 问题清单 / 强度档位」。
v1 先把基线做扎实（含边界行为），差异化等真实反馈再上。

---

## 验证记录（2026-10-28，DSH 0.2.1-rc.3 / desktop profile）

| 项 | 证据 |
|---|---|
| 语法与清单 | `node --check` 两半通过；`package.json` 与两份 locale JSON 可解析 |
| 安装 | `plugin_manager install_bundle` → `application: applied`；profile 里是 **junction 链接**（dev 目录改动刷新即生效） |
| 宿主加载 | 重启后 `GET /dsh-prompt-enhancer/status` → 200，`llm: true` |
| 真实调用 | `POST /enhance`「帮我看看那个报表哪里不对」→ **1.1 秒**返回改写（in 588 / out 55 tokens） |
| 桌面版 Origin | `Origin: dsh-app://app` 的 POST → **200**；伪造 Origin / `sec-fetch-site: cross-site` → **403** |
| 客户端挂载 | `Slots.listSubTree('conversation.input.right')` 可见占用者 `prompt-enhancer`；`/status` 的 `client.lastPing` 非 0、`count = 1` |
| 应用内真实点击 | `/status` 的 `lastRun` 出现 `routeSource: "session"`、`elapsedMs: 2259` 的成功记录（结果已回写输入框） |
| 浏览器半全状态机 | `node test/client-harness.mjs`（jsdom + 真 React，跑真 `lib/client.js`）→ **26/26 checks passed** |
| 宿主路由边界 | `node test/http-checks.mjs <port>` → **9/9 checks passed**（空/超长草稿、方法、路径、预检、信任围栏） |
| v0.2 宿主离线冒烟 | `node test/host-smoke.mjs` → **18/18 checks passed**（模块加载、提示词文件生效、变体钉住、路径穿越挡住、确认尾巴清掉、热加载） |

### 2026-10-29 v0.2：提示词重写（用户反馈「增强效果不好」）

用户原话：「感觉提示词增强的不好」。回看他在应用里的真实输出，三个缺陷被点名：

1. 尾巴塞 `（请确认：PPT 文件路径是哪个，优化后另存副本还是覆盖原文件？）`——每次都得手动删；
2. 自加 `完成后说明主要改动点`——用户没要求过；
3. 模糊需求被扩写成 `字体字号、层级、对齐、留白、配色一致性` 的模板清单。

改法：三条变成硬性禁止（规则 2/3/4），长度与结构改为跟着草稿自适应，并把提示词挪到文件（`system.md`）以便免重启调参。
同模型对照（同一批草稿，只换提示词）：

| 草稿 | v1 输出 | v2 输出 |
|---|---|---|
| 把那个ppt优化一下 | 268 字：重排页面结构、精简冗余文字、统一字体配色图表母版、修正错位字号元素重叠、删除重复页、交付 .pptx 并逐页列出改动点**（请确认：具体是哪一份…）** | 44 字：「优化工作区里的 PPT：让论点和结构更清楚，页面不挤、重点突出；原有的事实和数据不要改。」 |
| 这个脚本跑不起来 帮我修一下 参数别动 | 带「并说明改动点」的一段长句 | 三条动作，无元指令 |
| 帮我看看那个报表哪里不对 | 带「（请确认：具体是哪份报表文件…）」 | 「检查工作区里的报表文件，找出不对的地方…并指出对应的位置和原因。」 |

（这组对照用 subagent 跑同族模型，属方向性验证；重启后用 `/diag` 跑真实宿主对照并补数据。）

> 客户端改动刷新页面即可；宿主改动需要重启 DSH（Loader 会缓存插件模块）。
> 桌面版内置服务器对裸 URL 返回 401（`dsh web authentication required`），所以界面只能在应用窗口里看，
> 不能用外部浏览器复核——插件的挂载心跳就是为此加的。
