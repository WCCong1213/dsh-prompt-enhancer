# 验证脚本

四个脚本，都不写会话数据。`client-harness` / `host-smoke` 不需要 DSH 在跑，另两个需要宿主在跑。

## 1. 浏览器半状态机：`client-harness.mjs`

用 jsdom + 真 React 18 跑**真实的 `lib/client.js`**，配一个假插槽上下文、假 InputState、假 fetch，
把按钮的每个状态都走一遍（隐藏 / 空闲 / 增强中 / 已增强 / 还原 / 取消 / 用户中途改动 / 失败提示 / 无改动）。

```bash
npm i jsdom@25 react@18.3.1 react-dom@18.3.1
node test/client-harness.mjs ../lib/client.js
```

预期最后一行：`26/26 checks passed`。

## 2. 宿主半离线冒烟：`host-smoke.mjs`

**重启前先跑这个**：把真实 `lib/index.js` 挂到一个临时 HTTP 服务上（假 ctx、假 llm），验证
模块能加载、`/status` 指向 `system.md`、`/diag` 能钉住变体文件、`model.json`/路径穿越被挡住、
「（请确认：…）」尾巴会被清掉、改提示词文件后立刻生效。

```bash
node test/host-smoke.mjs
```

预期最后一行：`18/18 host smoke checks passed`。

## 3. 宿主路由边界：`http-checks.mjs`

对着真实宿主跑一遍路由守卫与错误路径（伪造 Origin、跨站、空草稿、超长草稿、方法/路径错误、
桌面版 `dsh-app://app` Origin、OPTIONS 预检），最后打印 `/status` 汇总。

```bash
node test/http-checks.mjs http://127.0.0.1:<当前宿主端口>
```

## 4. 提示词调参：`prompt-lab.mjs`

同一批草稿跑多个提示词变体（`v1` 旧版 / `system` 生效版 / `v2s` 候选版），走 `/diag`，
不动真实输入框、不写 `lastRun`。改完 `~/.dsh/prompt-enhancer/*.md` 直接重跑即可，不用重启。

```bash
node test/prompt-lab.mjs http://127.0.0.1:<端口> v1,system,v2s
```

端口在 DSH 桌面版每次启动都变，从「关于」或运行时上下文里取。
