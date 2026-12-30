# 输入框「下一句预测」四路源码级调研报告

> 调研完成时间：2026-12-30（北京时间）
> 范围：OpenAI Codex、Claude Code / Hermes / Oh My Pi / OpenClaw / Pi / OpenCode / Cursor 等主流竞品、Google Antigravity 生态（8 款代表实现）、DeepSeek Harness 官方源码与生态插件（43,862 仓库全量扫描 + 7 款代表源码拆解）。

---

## 一、核心结论

1. **Codex 效果最好的底层真相**：不是用轻量小模型另起会话猜，而是通过 `codex-rs` App Server 的隐藏临时分叉（从 `thread/fork (experimentalPredictionMode: true)` 演进为 `thread/sample` 一跳式 RPC），继承父会话主模型、完整历史、系统/开发者指令、工具声明、推理基线与 `prompt_cache_key`/`session-id` 请求头亲和性，以 ~99% KV Cache 命中率在满血主模型上做单轮无副作用采样；配合“先判断是否处理已有产物（换形式、改一处、多要几条、纠错重试），再考虑提新问题”的精准提示词与 `null` 弃权阀。
2. **一线竞品已形成共识与教训**：
   - Claude Code、Hermes Agent（原生）、Oh My Pi 全部走 **同前缀热缓存 Fork（路线 A）**；
   - Claude Code 的真实教训表明：前缀漂移 1 字节就会导致缓存回退与 ~10% 隐性额度税，早期 `Enter` 直发误触被迫改为严格两步（`Tab` → `Enter`），静默退避黑盒与后台通知残留旧灰字是高频痛点；
   - Hermes Agent 贡献了最佳准入门禁（跳过本地单槽推理、校验上轮缓存命中与未缓存尾部长度、拦截 `web_search` 等服务端工具、`settled_turn` 锁防过期）；
   - Oh My Pi 贡献了推理模型 `maxTokens` 饿死防护、多候选遥测以及「A 轨轮末整句 + D 轨端侧 10ms 续写（省 39.6% 击键）」双引擎思路。
3. **Antigravity 生态瓶颈**：因官方未开放主会话前缀 Fork 与主输入框插槽，社区只能走 CDP 注入（`codex-theme`、`agy-powertools`、`agy-prompt-ghost`）、macOS AX（`agy-ghost-prompt`）或侧边栏 MCP App（`agy-lazy-prompt`、`agy-nextword`），均无法复现 Codex 级主会话 KV Cache 复用，但沉淀了大量极有价值的工程细节（如 `agy-powertools` 的上下文脱敏清洗、`codex-theme` 的 Windows `keyCode === 229` IME 防护、`korisame` 的 `req_id` + 管道 `poisoned` 防串台与主题漂移剪枝）。
4. **DSH 生态重大机会**：`deepseek-ai/deepseek-harness` `0.3.x`/`0.4.x` **内核原生支持 Codex 式同前缀 Prompt Cache 复用**（官方压缩模块 `compaction-basic/src/summarizer.ts` 即采用该路线），且已开放官方 `conversation.input.placeholder` 空框灰字槽位、`conversation.input.overlay`、`inputActions.insertText()`、`TypertRemoteService` 和 `AuxiliaryModel.bindSlot`。而现有 DSH 社区尚无百星以上头部预测插件，且 7 款代表插件中 6 款不做主会话前缀缓存复用、唯一尝试的 `vtars/dsh-next-prompt` 存在缓存击穿默认值与阻塞 JSON 延迟短板。

---

## 二、OpenAI Codex 源码级机制拆解

### 2.1 网传说法逐条核实

| # | 网传说法 | 核实结论 | 一手证据与细微修正 |
|---|---|---|---|
| 1 | 不是 GPT-6 Luna 小模型偷偷做的；OpenAI 员工 jason 回了 False | 技术事实已核实（社媒原帖未检索到） | 桌面端初期直接继承父主模型（如 `gpt-6-astra`、`gpt-6.1-sol`），服务端 `/backend-api/wham/predictions/config` 甚至将 `gpt-6-luna` / `gpt-5.6-luna` 列入 `unsupported_models`（Luna 用于标题/摘要等后台任务）。PR `#62419` 后续为 `thread/sample` 新增可选 `model` 字段用于实验，默认 `null` 仍继承父模型。 |
| 2 | 每轮跑完 fork 界面不可见的临时会话 | 已核实（并已扩展） | 早期：`thread/fork (experimentalPredictionMode: true, ephemeral: true)`（PR `#51884`）。现行：`thread/sample` 内部创建带 `SampleThread` 标记的临时分叉（对 `thread/loaded/list` 隐藏），采完/超时/取消立即销毁（PR `#55339`）。PR `#56020`/`#60620` 已扩展支持 `Failed`/`Interrupted` 与 `allowInProgressTurn` 轮中快照采样。 |
| 3 | 继承模型、上下文和工具，最大限度复用 Prompt Cache | 已核实 | 官方 PR `#51884` 明确标注 `"to maximize prompt-cache reuse"`，配套四层“只追加、绝不改前缀”机制（见 2.2）。 |
| 4 | 提示词先判断处理已有内容（换形式、多要几条、改一处），再提新问题；单句 ≤240 字符 | 已核实 | 逐字出自 `openai/codex@e154f7b807` 的 `codex-rs/tui/assets/prompt_suggestion.txt`（注释 `Desktop FALLBACK_PROMPT, fallback-1`）；线上由 `/backend-api/wham/predictions/config` 热下发（实测已迭代至 `prompt_version: "5"`）。 |

### 2.2 四层「前缀不可变」KV Cache 保活机制（源码核实）

- **双键路由亲和性（PR `#44862`）**：JSON Body `prompt_cache_key` **与 HTTP/WS 握手头 `session-id`** 均继承父会话 `session_id`（实测 41,565 token 命中率从 12,928 飙升至 40,064）；分叉自身 ID 仅放 `thread-id` 与 `x-codex-turn-metadata`。
- **推理基线锁定 + 尾部覆写（PR `#51884`/`#56163`）**：保留顶层请求体 `reasoning.effort` 与父会话 `ReasoningEffortPin` 一致；支持动态切换时在末尾追加 `08:configuration_update:reasoning={"effort":...}`，不支持则沿用父级 effort。
- **禁 MCP 启动同时保留父工具前缀（PR `#55463`/`#65146`）**：回应 Issue `#54700`（单机拉起 49 个 MCP 子进程、占 13.27 GiB），注入 `McpServersDisabled` + `Feature::PredictionPreserveParentTools`，跳过重算顶层工具表、保留父历史工具声明哈希，在尾部追加 `<mcp_tools>MCP tools are unavailable for this request.</mcp_tools>`。
- **禁用自动压缩（PR `#53678`）**：注入 `AutoCompactionDisabled`，禁止预测分叉触发压缩或新窗口重置。

### 2.3 响应截流、提示词与已知缺陷

- **`SampleInterceptor` 零副作用截流**（`codex-rs/app-server/src/thread_sample.rs`）：拦截上游 `ModelResponseStream` 消费文本，拿到结果通过 `oneshot` 返回后将交给 Core 的流挂起在 `std::future::pending().await`，100% 阻断工具执行、权限审批与 Stop hooks；模型若输出任意工具调用项，`text_only = false` 直接丢弃返回 `text: None`。硬限制 30s 超时、64 KiB 输出、完成后复核父线程 `history_version()` 变更即拒。
- **提示词核心结构**：开头声明「这是应用生成的请求、输出进入空输入框、绝不自动发送」→ 优先对已有产物做操作（改形式、更易读/复制、多要几条、复盘缺陷后重试、改一处）→ 否则给出最有依据的延续 → 单句、单行、Unicode `chars().count() <= 240`、禁止控制字符与 `\u{2028}`/`\u{2029}`、返回 `{"suggestion": string | null}`（`#[serde(deny_unknown_fields)]`）。
- **Codex Desktop 自身已知坑**：Windows 中文输入法/语音输入首字重复（Issue `#67826`）、预测展示时干扰 `Ctrl+V` 粘贴（Issue `#67112`）、仅单候选不支持换一条（`#54317`）。

---

## 三、主流竞品与四大技术路线横评

### 3.1 竞品全景对照表

| 产品 / 仓库 | 是否原生 | 架构路线 | 模型与缓存策略 | 交互与护栏 | 星标 / 活跃度 |
|---|---|---|---|---|---|
| **Claude Code** (`anthropics/claude-code`) | 原生 | **A**（Fork + 实验 CoW 投机执行） | `runForkedAgent` 共享 `CacheSafeParams` + `skipCacheWrite: true` | 严格两步 `Tab`/`→` → `Enter`；20 次未用 / 后台 8 轮退避 | 161k★ · 极活跃 |
| **OpenAI Codex** (`openai/codex`) | 原生（Desktop） | **A**（`thread/sample`） | 同模型四层前缀保活 + `SampleInterceptor` | 空框灰字 `Tab` 填草稿、绝不自动发 | 141k★ · 极活跃 |
| **Hermes Agent** (`NousResearch/hermes-agent`) | 原生 + 官方插件 | **A**（原生）+ **B**（插件） | 原生 `side_question_request` + `skip_cache_write`；跳过本地服务、校验上轮缓存与尾部 ≤8000 tokens、拦截服务端工具 | 空框灰字 `Tab`/`→`；`settled_turn` 锁根治过期残留 | 278k★ · 极活跃 |
| **Oh My Pi** (`can1357/oh-my-pi`) | 原生双轨 | **A + D** | A 轨按 `canCacheTurnEndSideTurn` 门控 + `composerPredictionCapFits`；D 轨 Rust N-gram(0.3)+SmolLM2-135M(0.7) 10ms 续写 | A 轨最多 4 候选；D 轨实测省 39.6% 击键 | 42k★ · 极活跃 |
| **OpenClaw** (`openclaw/openclaw`) | 原生 + 插件 | **B** | 无工具隔离 `runUtilityCompletion`（8s、budget 160） | 单句 ≤20 词或 `NO_SUGGESTION` | 397k★ · 极活跃 |
| **Pi + `pi-prompt-suggester`** | 社区最高星扩展 | **B**（默认）+ **A**（实验） | 仓库意图种子 `seed.json` vs `transcript-steering` 前缀复用 | 空框灰字；闭环追踪下轮缓存是否退化 | Pi 131k★ / 插件 55★ |
| **OpenCode + `opencode-autosuggestions`** | 社区扩展 | **A/B + 续写** | 轮末 `session.generate`，停顿选最便宜小模型 | 打字命中前缀零请求无缝转续写 | OpenCode 238k★ / 插件 10★ |
| **Cline / Roo Code** | 原生（仅提问） | **C** | `ask_followup_question` 工具参数附带 2–4 候选 | 回复下方点击芯片（Roo 支持切 mode） | 72k★ / 24k★ |
| **Cursor / Windsurf / Zed** | 均未默认提供 | 无空框预测 | 聚焦代码 Tab 预测与运行中队列消息 | 避免无自有低价缓存下每轮静默烧费用 | Zed 98k★ |

### 3.2 四大路线关键权衡

| 维度 | A. 同前缀 Fork 复用缓存 | B. 独立轻模型截断旁路 | C. 主模型收尾工具/后缀 | D. 端侧 N-gram / 小模型 |
|---|---|---|---|---|
| **准确度** | 最高（全量代码/工具/偏好） | 中高（复杂语境易失焦） | 局部极高、覆盖窄 | 词级高、跨轮意图弱 |
| **延迟** | 0.5–1.5s（热缓存） | 0.3–0.8s（小模型） | 0 ms 额外延迟 | 1–30 ms 同步击键 |
| **成本** | 热缓存极低；冷缓存灾难 | 线性可预测、极低 | 近乎 0 增量 | API 成本 0 |
| **主会话污染** | 规范实现为 0，否则高危 | 天然为 0 | 写入历史轻微污染 | 天然为 0 |
| **适用定位** | **主引擎（带严格缓存门禁）** | **兜底降级与冷会话通道** | 仅适合明确澄清提问 | **V2 击键续写叠加层** |

---

## 四、Google Antigravity 生态 8 款实现源码横评

| 项目 | 路径 | 上下文与缓存策略 | 值得复用的亮点 | 必须避开的坑 |
|---|---|---|---|---|
| `nkjDSLcvanv/antigravity-codex-theme` (1.1k★) | CDP + 常驻 `agy stream-json` | 仅 DOM 最后 1 轮；单进程 12 轮重启（非主会话缓存） | 4 窗格 Fiber 隔离；**Win `keyCode=229` IME 双层防护**；`--settings` 禁工具 + `taskkill /T /F` + SQLite `?immutable=1` 清理 | 新会话 `cascadeId` 未落定切走漏触发；双高压 `NONE` 致轻模型频判空 |
| `yycy134679/agy-prompt-suggestions` (6★) | Sidecar + CDP + `agy` | DOM 最近 2 轮；彻底懒启动 | 160ms 呼吸 Loading；点击空框补触发（350ms 路由防抖） | 缓存 key 漏拼模型名；懒启动首轮慢 |
| `yyh111ai/agy-prompt-ghost` | Sidecar + CDP + `agy acp` | 最多 20 个 ACP 影子会话按 delta 发送（~75% **影子自身**缓存） | 流式灰字上屏 + `isPossibleEmptyPrefix` 防 `"NO..."` 闪烁；实锤 Lexical `paste` 异步防双写 | 凭据处理耦合本地环境；默认跟主模型反而更慢更贵 |
| `WhiteBr1ck/agy-powertools` (7.5k★) | Sidecar + CDP + 外部 API | 优先 `transcript.jsonl`（SSH 降 DOM），近 2 轮 2400 字 | **上下文清洗与全量密钥脱敏标杆**；代码块压 `[code block]`；带 `previousSuggestion` 去重「换一条」 | 需外部 Key；不输出 `NONE` 易过度预测 |
| `korisame/agy-ghost-prompt` (3★) | macOS Rust + AppKit AX + Hooks | 流式读 transcript + 主题漂移剪枝 + 无锁 `git` 脉冲 | **`req_id` 回显 + 管道 `poisoned` 防串台**；3 候选弹窗；`<5ms` Direct Action Chip | 仅 macOS；未适配中文分词与 IME |
| `ShawTim/agy-lazy-prompt` (3★) | 官方 Hooks + `ConversationService` RPC + MCP App | 读 transcript 近 8 条 + git 状态；每轮建删临时会话 | 纯官方零 CDP；**4 层 Ephemeral Guard 防误删** | 不能画进主输入框；建删轮询延迟大 |
| `zsgwsjj/agy-nextword` (1★) | 官方 Rules + Hooks + 内联 MCP App | 主模型收尾直调工具 + `PostInvocation` 截断 | 唯一绕过缺口实现主会话缓存复用 | 污染主会话轨迹；漏调补轮耗额度 |
| `iice257/antigravity-composer-suggestions` | 社区 RFC + 原型 | 提案异步 `flash_lite` + `StopHookResult` 扩展 | 完整键盘/无障碍/前景裁剪交互状态机 | 需官方改客户端与 LS |

---

## 五、DeepSeek Harness（DSH）底层能力与现有插件源码核实

### 5.1 DSH 官方源码能力矩阵（`deepseek-ai/deepseek-harness` `0.4.1-alpha.1`）

DSH 官方内置压缩模块 `packages/compaction/compaction-basic/src/summarizer.ts` 已亲自验证并注释说明同前缀 KV Cache 复用路径：

- **前缀获取（全官方只读 API）**：
  - `ctx.sessions.get(sessionId)`（`packages/core/session/src/session.ts`）
  - `session.requestHeader()` → 返回精确 `config`（`provider`/`model`/`reasoningEffort`/`maxTokens`/`temperature`）与 `tools?: ToolSchema[]`
  - `session.deriveMessages()` → 返回深冻结 `Message[]`（含开头 `system` 与完整 `assistant.source.replayState` 思考签名）
  - `session.toolHistory()` → 传给 `GenerateOptions.toolHistory`，由 `LlmRuntime` 内 `projectToolUpdates()` 还原动态工具增删
- **无副作用旁路流式调用**：
  - `ctx.llm.prepareCall(config, signal, configure)` → `call.stream(options)`，传 `options.sessionId = session.id`（`llm-deepseek` 映射为 `x-deepseek-harness-session-id`，`llm-pi-ai` 透传 `sessionId` 缓存亲和键）
  - **不调用 `session.append()`、不触发 `ctx.tools.execute()`**；流中收到 `block-start(tool-call)` 立刻 `abort()`
  - 实时读取 `{ type: 'usage', usage: { cacheReadTokens, inputTokens, cacheWriteTokens } }` 量化缓存命中率
- **生命周期与配置**：
  - `ctx.on('session/event', (session, event) => ...)` 监听 `turn/end`（`reason.kind === 'completed'`）、`turn/start`、`user/message`；过滤 `session.header?.origin === 'subagent' || 'side'`
  - `AuxiliaryModel.bindSlot`（`packages/llm/auxiliary-model/src/index.ts`）提供 DSH 0.4 原生辅助模型设置槽
  - `ctx.sessionQuery?.observeSession` 支持历史冷会话按需触发
- **官方 UI 插槽与输入控制**（`packages/client/ui-conversation/src/client/`）：
  - 空草稿灰字：**`conversation.input.placeholder`**（`kind: 'chain', scope: 'session', inline: true`，DSH `0.3.0-rc.1+` 原生支持；建议变更通过重注册新条目再 dispose 旧条目递增槽位版本无闪烁刷新）
  - 中途续写浮层：**`conversation.input.overlay`** + **`inputActions.captureInsertion()` / `insertText(suffix, span)`**（`draftRev` CAS 防竞态，保留 `@file`/`/cmd` 芯片）
  - 轻量状态点：**`conversation.composer.dock`**
  - 跨端传输：**`TypertRemoteService`（`@Remote` RPC）**，天然支持 Web + Desktop + Remote
- **DSH 底层 4 大避坑点**：
  1. 绝不在 `derivedMessages` 已含 `system` 时再传 `options.system`（会前置拼接破坏前缀）；
  2. 绝不传 `options.stop`（`llm-pi-ai` 显式抛 `UNSUPPORTED_OPTION`）；
  3. 修改 `reasoningEffort` 可能击穿 Anthropic/thinking 前缀缓存或报 `UNSUPPORTED_REASONING_EFFORT`，须先查 `modelInfo.reasoning?.efforts`，且有思考时 `maxTokens >= 512` 防饿死；
  4. 捕获阶段监听 `keydown`，守卫 `!e.isComposing && e.keyCode !== 229 && !inputEl.hasAttribute('data-composer-composing')` 及无 `[role="listbox"]` 弹窗。

### 5.2 现有 7 款 DSH 插件源码实查对比

| 插件 | 星标 / 月载 | 真复用主会话缓存？ | 原生 `placeholder` 槽？ | 流式 | 多候选 | 续写 | 通信层 | 短板 |
|---|---|---|---|---|---|---|---|---|
| `omdsh-dev/dsh-advisor` | 47★ / ~5.1k | ❌ | ❌ | ❌ | ❌ | ❌ | Cordis | 主业审查顾问，预测仅附带 |
| `dsh-plugin-collection/dsh-suggest-ghost` | 11★ / ~4.15k | ❌ | ❌（DOM Overlay） | ✅ | ❌ | ✅ | Settings `_push` | 无主会话缓存、通信包袱重 |
| `Stijnus/dsh-composer-predictions` | 8★ / ~3.76k | ❌ | ❌（`overlay` 坐标） | ✅ | ✅(3) | ✅ | `webServer` SSE | 无主会话缓存（截断 10 条） |
| `taxueseek/dsh-suggestion-chips` | 7★ / ~3.28k | ❌（路线 C） | ❌（DOM+胶囊） | N/A | ✅(1-5) | ❌ | 工具结果 | 改主工具集、污染会话日志 |
| `ferrisching/dsh-prompt-predict` | 6★ / ~3.12k | ❌ | ❌（`dock` 浮层） | ❌ | ◐ | ❌ | `webServer` HTTP | 无主会话缓存、非流式 |
| `xiaoshenming/dsh-next-hint` | 0★ / N/A | ❌ | ✅ | ✅ | ✅(3) | ❌ | `webServer` HTTP | 放弃缓存复用与中途续写 |
| `vtars/dsh-next-prompt` | 0★ / N/A | **✅（唯一）** | ✅ | ❌ | ❌ | ❌ | `webServer` SSE | 默认 `effort: lowest` 易击穿缓存；阻塞 JSON；单候选 |
