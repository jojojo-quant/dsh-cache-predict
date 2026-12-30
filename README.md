# dsh-composer-predict

> Codex 级同前缀 Prompt Cache 复用的 DeepSeek Harness（DSH）输入框下一句预测插件（**Web + Desktop 双端原生，零运行时依赖、零构建步骤**）。

## 核心能力（Milestone 1 已完成）

- **引擎 A — 同前缀 KV Prompt Cache Fork（默认，同模型）**
  - 与 DSH 官方 `compaction-basic/summarizer.ts` 同源实现：只读复放 `session.deriveMessages()`、`session.requestHeader().tools`、`session.toolHistory()` 与 `session.id`，仅在末尾追加 1 条 `RequestUserInput` 指令。
  - **严格缓存不变式**：绝不传 `options.system`（保留首条 `system` 与 `assistant.source.replayState` 思考签名逐字节一致）、绝不传 `options.stop`（避开 `llm-pi-ai` `UNSUPPORTED_OPTION` 异常），默认 `reasoningEffort: "inherit"` 继承主会话思考强度，并自动切到 `thinkingMaxOutputTokens: 768` 避免思考 token 挤占输出。
- **引擎 B — 精简上下文自动降级 & DSH 0.4 辅助模型槽位**
  - 接入 DSH 0.4 `AuxiliaryModel.bindSlot`（注册为“输入框预测 / Composer Predict”，默认跟随 `primary` 模型，允许在 DSH 设置里一键指定独立辅助模型）。
  - `contextStrategy: "auto"` 下自动护栏：遇到跨模型、单槽本地模型（`ollama` / `lmstudio` / `llama.cpp` 等）、服务端内置远端工具、超 92% 上下文窗口，或同前缀调用报错时自动无感降级到精简最近轮次上下文（压缩代码块、剥离工具噪声、保头 30% + 尾 70%）。
- **流式纯文本 1–3 候选 + 零 JSON 延迟**
  - 抛弃等待完整 JSON，首条候选首个安全 token 到达即通过 NDJSON 流式渲染到输入框；`NONE` 前缀防闪烁拦截；严格过滤助手口吻、无意义客套、模板复读、与上一句重复及 >240 Unicode 字符的候选。
- **安全与成本护栏**
  - **零工具执行**：绕过 `ReactLoopAgent`，绝不写 `session.append()` 或调 `ctx.tools.execute()`；流式一旦检测到 `block-start(tool-call)` / `tool-call-delta` 立即 `abort()`。
  - **仅本机 owner 准入**：校验 loopback 地址、`peer.principal.kind === "owner"` / `connection.admit()`、同源 `Origin` 与 `sec-fetch-site !== "cross-site"`。
  - **自动退避与实时观测**：连续未采纳达阈值（默认 `20`，可设为 `0` 关闭）自动暂停并在 dock 给出透明一键恢复按钮；支持在 dock 实时展示缓存命中率与耗时（如 `⚡ 98% · 0.8s`），并暴露 `GET /api/composer-predict/stats`。
- **原生 UI 槽位与 Windows/CJK 三重 IME 防护**
  - 空草稿挂载 DSH 官方 `conversation.input.placeholder` 链式槽位，`Tab` 仅通过 `captureInsertion()` + `insertText()` 填入可编辑草稿，**绝不自动发送**。
  - 三重中文输入法防护（`event.isComposing` + `event.keyCode === 229` + `[data-composer-composing]` + `compositionstart` 立即隐藏并中止请求），以及 `/` 命令与 `@` 弹窗打开时自动让出键位。

## 快捷键

| 快捷键 | 行为 |
| --- | --- |
| `Tab` | 采纳当前灰字预测到输入框草稿（不自动发送） |
| `Alt + ↓` / `Alt + ↑` | 在最多 3 条候选建议之间循环切换 |
| `Alt + R` | 强制换一批预测（自动排除当前已展示候选） |
| `Esc` | 本轮忽略并隐藏预测 |

## 安装与本地运行

> 需先安装 DeepSeek Harness（Desktop 客户端或 CLI `@deepseek-ai/dsh@latest`，当前兼容 `>=0.3.0-rc.1 <0.5.0-0`）；CLI 管理插件依赖 `pnpm`。

### 1. 安装到 DSH Web

```bash
# 从 GitHub 仓库安装（公开后）
dsh plugin --profile web add github:jojojo-quant/dsh-composer-predict

# 或从本地克隆目录安装
dsh plugin --profile web add "file:/path/to/dsh-composer-predict"
# Windows PowerShell 示例：
# dsh plugin --profile web add "file:C:/path/to/dsh-composer-predict"

dsh web
```

卸载：

```bash
dsh plugin --profile web remove dsh-composer-predict
```

### 2. 安装到 DSH Desktop

DeepSeek Harness Desktop 的 `desktop` profile 由 Electron 客户端独占管理（独立全局 `dsh plugin --profile desktop` 会被拒绝）。请使用以下任一官方方式安装：

- **方式 A（推荐）**：在 DeepSeek Harness Desktop 的「插件管理」界面中直接输入 GitHub 地址（`github:jojojo-quant/dsh-composer-predict`）或本地克隆路径安装。
- **方式 B**：使用 Desktop 安装目录自带的官方 CLI 载体（Windows 默认位于 `<Desktop安装目录>/resources/runtime/cli/bin/dsh.cmd`）：
  ```powershell
  & "<Desktop安装目录>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add "file:C:/path/to/dsh-composer-predict"
  ```
  安装完成后重启 DeepSeek Harness Desktop 即可生效。

### 3. 本地语法检查与单元测试

```bash
npm run check
npm test
```

## 安全与隐私设计

- **本机 Owner 独占且 fail-closed**：所有 HTTP 路由严格要求 loopback 来源地址、Owner 鉴权（`peer.principal.kind === "owner"` 或 `connection.admit`，两者皆缺失时默认拒绝 `403`）、同源 `Origin` 与非 `cross-site` 请求。
- **零工具执行与防提示词注入**：预测调用绕过 `ReactLoopAgent`，绝不写入会话日志或调用任何本地工具；流式检测到 `tool-call` 立即 `abort()`；会话含服务端内置远端工具时无条件降级为无工具精简模式；`Tab` 仅填入可编辑草稿，绝不自动发送。
- **无额外数据外发**：零第三方遥测与外链请求，日志与 `/stats` 端点不记录任何对话正文。

## HTTP 端点（仅本机 Owner 鉴权）

- `POST /api/composer-predict` — NDJSON 流式或 JSON 预测（`{ sessionId, stream?, forceRefresh?, locale?, exclude? }`）
- `POST /api/composer-predict/feedback` — 采纳/忽略/恢复反馈（`{ sessionId, action: "accepted" | "dismissed" | "ignored" | "resume" }`）
- `GET /api/composer-predict/stats` — 汇总与单会话缓存命中率、耗时、策略分布统计（可选 `?sessionId=...`）

## 目录结构

```text
├── package.json            # DSH 插件清单（零运行时依赖）
├── cordis.patch.yml        # 注册 composer-predict 与 DSH 0.4 辅助模型槽位
├── plugin/
│   ├── index.mjs           # Host 入口：Schemastery 配置、AuxiliaryModel、会话生命周期订阅
│   ├── routes.mjs          # 本机 Owner 鉴权 HTTP/NDJSON 路由
│   └── client.js           # Client 入口：原生 placeholder/dock/settings 槽位与 IME/键位护栏
├── src/
│   ├── contracts.mjs       # 路由常量、默认配置与请求校验
│   ├── gate.mjs            # 门禁、单飞锁、generation 取消、退避、LRU 缓存与观测台账
│   ├── compact.mjs         # 引擎 B 精简最近轮次上下文构造
│   ├── prompt.mjs          # Codex 校准提示词模板（含 COMPLETED-WORK RULE 与 exclude）
│   ├── parser.mjs          # 流式多行解析、NONE 防闪烁与质量过滤
│   └── predictor.mjs       # 双引擎预测执行器（同前缀 Fork + 精简降级）
├── locale/                 # 中/英文插件元数据与设置词条
├── tests/                  # node --test 单元测试（覆盖门禁、解析、缓存不变式、路由、Client）
└── docs/
    ├── research-report.md  # 四路竞品与底层 API 源码调研报告
    └── architecture.md     # 架构与实施蓝图
```

## 路线图

- **Milestone 1（已完成）**：DSH Web + Desktop 双端 MVP（同前缀 KV Cache Fork + 流式 1–3 候选 + 原生灰字槽位 + 三重 IME 护栏 + 缓存/耗时实时观测 + 27 项单元测试）。
- **Milestone 1.5（计划中）**：基于 `conversation.input.overlay` + `insertText()` CAS 保护的中途输入内联续写。
