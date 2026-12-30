# `dsh-cache-predict` 架构与实施蓝图

> **说明**：本文档为 Milestone 1 开工前的初始架构设计蓝图（规划稿曾暂定名 `dsh-composer-predict`，并评估过 TypeScript + `esbuild` + `TypertRemoteService`）。当前已落地的 Milestone 1 实现正式定名为 `dsh-cache-predict`，采用**零构建、零运行时依赖**的原生 ESM（`plugin/*.mjs`、`src/*.mjs`、`plugin/client.js`）以及本机 Owner 鉴权 HTTP/NDJSON 流式通道以原生支持逐 token 渲染，最新模块结构与使用说明以 [README.zh.md](../README.zh.md) 为准。
>
> 目标运行环境：DeepSeek Harness (`dsh`) `>= 0.4.0-rc.1`（兼容 Web + Desktop，向下兼容 `0.3.0-rc.1+` 的 `conversation.input.placeholder` 槽位）；Node.js `>= 22.19.0`。

---

## 1. 设计目标与不可妥协的架构不变量

1. **前缀不可变性为一等公民（Cache-First）**：
   - 在同路由 Fork 模式下，发送给 `ctx.llm.stream()` 的消息前缀、`tools[]`、`toolHistory`、`sessionId` 及未显式降档时的 `reasoningEffort` 必须与主会话上一次请求逐字节一致；绝不传入额外的 `options.system` 或 `options.stop`。
2. **零副作用与零会话污染**：
   - 严禁调用 `session.append()` 或触发任何工具/Hook 执行；流中一旦收到 `block-start(tool-call)` / `tool-call-delta` 立即 `AbortController.abort()`；拦截携带服务端自动执行工具（如 `web_search`）的同前缀路由并降级到隔离旁路模式。
3. **体感极速（流式纯文本优先）**：
   - 放弃阻塞式 JSON 解析，改用「每行一条候选、最优排第 1 行、弃权输出 `NONE`」的纯文本流式协议；第 1 行首字到达（经 `NONE` 前缀防闪校验）立即上屏，第 2–3 行后台补齐。
4. **绝不自动发送 + 严格中文 IME 安全**：
   - `Tab` / `→` 永远只填草稿、不自动提交；完整保护 Windows/macOS 中文输入法组合态与 `/`、`@` 补全菜单。
5. **透明、可观测、可降级**：
   - 实时采集每次预测的 `usage.cacheReadTokens`、`inputTokens`、`latencyMs` 与降级原因；退避机制透明可一键恢复，绝不做静默黑盒。

---

## 2. 系统分层架构

```mermaid
flowchart LR
  subgraph Host["DSH Host 插件 (src/host/)"]
    L["Turn Lifecycle Listener<br/>(ctx.on 'session/event')"]
    G["Admission & Cache Gate<br/>(Hermes + OMP 门禁)"]
    P1["Engine A: Full-Prefix Fork<br/>(deriveMessages + requestHeader + toolHistory)"]
    P2["Engine B: Compact Fallback<br/>(近2轮清洗 + AuxiliaryModel)"]
    S["Streaming Line Parser & Filter<br/>(首行直出 / tool-call早停 / 回声过滤)"]
    R["RPC / Stream Service<br/>(TypertRemoteService)"]
    L --> G
    G -->|热缓存合格| P1
    G -->|超窗/本地模型/自定义辅模型/服务端工具| P2
    P1 --> S
    P2 --> S
    S --> R
  end

  subgraph Client["DSH Client 插件 (src/client/)"]
    SM["Per-Session State Machine<br/>(settledTurn 锚点锁 + 缓存 + 退避)"]
    PH["Empty Composer Slot<br/>(conversation.input.placeholder)"]
    OV["Inline Continuation Slot (V1.5)<br/>(conversation.input.overlay + insertText CAS)"]
    DK["Status & Telemetry Pill<br/>(conversation.composer.dock)"]
    KB["Capture Keydown + IME Guard<br/>(isComposing + keyCode=229 + data-composer-composing)"]
    R <--> SM
    SM --> PH
    SM --> OV
    SM --> DK
    KB --> SM
  end
```

---

## 3. 核心模块设计细节

### 3.1 准入门禁与路由决策（`src/host/gate.ts`）

触发时机：监听 `session/event` 的 `turn/end`（仅 `reason.kind === 'completed'` 且非 `subagent` / `side` 会话、存在真实人类输入、非计划/审批挂起态）；支持用户显式手动刷新或冷会话按需触发。

按优先级执行准入判定：
1. **并发与过期锁**：每个 `sessionId` 维护单调递增 `generation`（任一 `turn/start`、`user/message`、`session/disposed` 立即自增并 `abort` 在途请求），推送结果前二次校验 `generation` 与 `sourceTurnId` 一致。
2. **路线 A（Full-Prefix Fork）合格检查**：
   - 用户配置模式为 `auto` 或 `prefix-fork`（未指定独立 `AuxiliaryModel` 覆盖）；
   - 当前路由不是本地单槽推理端点（如 `localhost` / `127.0.0.1` Ollama / llama.cpp，防止排队踢缓存）；
   - 不含服务端自动执行工具（防预测调用偷偷联网）；
   - 预估总上下文低于 `contextWindow * 0.92`（留出预测指令与输出余量）；
   - 若上一轮存在缓存统计且 `cacheReadTokens + cacheWriteTokens === 0`（明确不支持缓存的网关），在 `auto` 模式下自动降级到路线 B，避免盲目全价重放长历史。
3. **`reasoningEffort` 策略**：
   - `inherit`（默认，最大化缓存命中；有思考时 `maxTokens = 768`，无思考时 `maxTokens = 200`）；
   - `lowest`（低 TTFT 模式，先经 `prepareCall` 的 `modelInfo.reasoning?.efforts` 校验，不支持则自动回退 `inherit`；若观测到连续 2 轮 `cacheReadTokens === 0` 则在状态面板提示切换回 `inherit`）。
4. **路线 B（Compact Fallback）清洗规范**：
   - 取最近 2 轮可见对话（总预算 2,400 字：旧轮 ≤35%，最新轮 ≥65%，Assistant 头 30% + 尾 70%）；
   - 围栏代码块压缩为 `[code block]`，剥离冗余终端日志与工具输出，保留最近工具名与非零错误首行；
   - 走 DSH 0.4 `AuxiliaryModel.bindSlot` 所选轻量模型（如 `deepseek-flash`）。

### 3.2 Codex 校准提示词 + 流式纯文本多行协议（`src/host/prompt.ts`）

追加在 `derivedMessages` 末尾的 `RequestUserInput`（不设置 `options.system`）：

- **元框架**：明确声明这是应用发起的下一句预测请求，不是用户新输入；结果将显示在空输入框，绝不会自动发送，**禁止调用任何工具**。
- **意图优先级（对齐 Codex `fallback-1`/`v5` + `COMPLETED-WORK RULE`）**：
  1. 优先判断用户是否要对已有产物做具体操作（换形式、改一处、多要几条、复盘缺陷后重试）；
  2. 否则给出延续当前目标与约束的最有依据动作，绝不重复建议助手刚完成的步骤；
  3. 仅当对话已完整收尾、纯寒暄或完全没有有依据的下一步时，单独输出 `NONE`（不因措辞微弱不确定而滥用 `NONE`）。
- **流式输出格式**：
  - 最多输出 3 行纯文本，第 1 行放把握最高的一句，第 2–3 行放不同角度备选；
  - 每行严格 1 句用户第一人称口吻，匹配用户语言，无编号、无引号、无解释、单行 ≤240 字符。
- **客户端侧流式解析与清洗（`src/host/parser.ts`）**：
  - 边收 `text-delta` 边按 `\n` 切行；第 1 行经过 `isPossibleSentinelPrefix`（防 `"N"`/`"NO"`/`"NON"` 闪烁）确认非 `NONE` 后立即推送流式预览；
  - 收满 3 行或超过 800 字符立刻 `abort()` 省 output token（不依赖 `options.stop`）；
  - 过滤清单：空串、超 240 Unicode 字符、控制字符/`\u{2028}`/`\u{2029}`、助手第一人称反问（`需要我帮你`/`Let me`/`I'll`）、纯寒暄套话、重复上条用户输入、以及模板指令回声（借鉴 OMP `#23249`）。

### 3.3 Client 侧原生双态 UI 与交互护栏（`src/client/`）

- **空草稿态（MVP 必做）**：注册 `conversation.input.placeholder` chain 槽；建议更新通过「先注册新句柄再 dispose 旧句柄」无闪烁刷新槽位版本；支持 `Tab` 采纳整句、`Alt+↑/↓` 切换 1–3 条候选、`Esc` 隐藏（标记本轮 dismissed）；用户输入若匹配当前候选前缀，继续无缝高亮剩余后缀。
- **输入中途停顿续写（V1.5）**：在 `conversation.input.overlay` 渲染续写灰字，采纳时严格使用 `inputActions.captureInsertion()` + `inputActions.insertText(suffix, span)`（CAS 防竞态，保留已有 `@file`/`/cmd` 芯片）。
- **三重键盘与 IME 守卫**：捕获阶段 `keydown` 校验：焦点在 `[data-composer-input]` + `!e.isComposing && e.keyCode !== 229 && !inputEl.hasAttribute('data-composer-composing')` + 无修饰键 + 无 `[role="listbox"]` / `[role="menu"]` 打开。
- **透明自适应退避**：连续 20 次展示未采纳后降频或暂停，并在 `conversation.composer.dock` 或设置页明确提示「已自动省流暂停，点击恢复」，支持按需快捷键手动重抽。

---

## 4. 目录结构规划

```text
dsh-composer-predict/
├── package.json              # dsh.bundle + dsh.client + engines.dsh
├── cordis.patch.yml          # Host 装配 + AuxiliaryModel.bindSlot
├── icon.svg
├── locale/
│   ├── en.json
│   └── zh.json
├── src/
│   ├── shared/
│   │   └── protocol.ts       # RPC 类型、候选结构、遥测字段
│   ├── host/
│   │   ├── index.ts          # Cordis Host 插件入口
│   │   ├── gate.ts           # 准入/缓存门禁与退避状态机
│   │   ├── prefix-fork.ts    # Engine A: deriveMessages + requestHeader + toolHistory
│   │   ├── compact-fallback.ts # Engine B: 清洗截断 + AuxiliaryModel
│   │   ├── prompt.ts         # Codex 校准提示词构建
│   │   ├── parser.ts         # 流式多行解析、NONE 防闪与清洗过滤
│   │   └── remote.ts         # TypertRemoteService 跨端通信
│   └── client/
│       ├── index.tsx         # Client 入口（placeholder + dock + overlay）
│       ├── state.ts          # 每会话锚点锁、候选栈与前缀匹配
│       └── keyboard.ts       # 捕获阶段键位与三重 IME 守卫
├── tests/
│   ├── gate.test.ts          # 缓存门禁/本地模型/超窗/服务端工具单测
│   ├── prefix-fork.test.ts   # 前缀不可变性快照回归测试（锁死字节级一致）
│   ├── parser.test.ts        # 流式多行/NONE 防闪/多语言长度/回声过滤单测
│   └── keyboard.test.ts      # IME 229/菜单冲突/Tab 采纳状态机单测
└── docs/
    ├── research-report.md
    └── architecture.md
```

---

## 5. 分阶段实施路线图

- **Milestone 1（MVP — 对标并超越 Codex 核心体验）**：
  - 脚手架（`package.json`、`cordis.patch.yml`、`esbuild` 打包 `dist/host.js` + `dist/client.js`）；
  - Host 侧 Engine A（Full-Prefix Fork）+ Engine B（Compact Fallback + `AuxiliaryModel.bindSlot`）+ `TypertRemoteService`；
  - Client 侧 `conversation.input.placeholder` + `Tab` / `Alt+↑/↓` / `Esc` + 三重 IME 守卫 + `dock` 呼吸点与缓存命中率调试显示；
  - 全套 `node:test` 单测（含前缀不可变性快照回归测试）+ `dsh --profile web` 真机验证 `usage.cacheReadTokens > 0`。
- **Milestone 2（交互进阶）**：
  - 打字停顿中途续写（`conversation.input.overlay` + `insertText` CAS）；
  - 历史冷会话按需补采（`sessionQuery.observeSession`）与手动「换一条（带 `previousSuggestion` 去重）」。
- **Milestone 3（可选端侧 D 轨）**：
  - 零 API 成本本地会话历史前缀补全（借鉴 `dsh-suggest-ghost` 与 Oh My Pi D 轨）。
