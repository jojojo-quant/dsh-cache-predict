# dsh-cache-predict（同前缀缓存预测）

[English](README.md) | [中文文档](README.zh.md)

> **Codex 级同前缀 Prompt Cache 复用的 DeepSeek Harness（DSH）输入框下一句预测插件（Web + Desktop 双端原生，零运行时依赖、零安装构建脚本）。**
>
> *非官方项目：由社区成员独立开发和维护，与 DeepSeek 官方无隶属关系。*

![dsh-cache-predict 实拍效果 — 131K token 同前缀 100% 缓存命中，734ms 返回](assets/preview.png)

*DeepSeek Harness 实拍（`DeepSeek-V4.1-Flash High`）：一轮 131K token 回复结束后，同前缀 Fork 立即命中 **`⚡ 100% · 734ms`**，在原生空输入框中流式给出贴合上下文的下一句预测。*

---

## 为什么做 `dsh-cache-predict`？

大多数输入框预测插件会把最近几轮压缩成一段新提示词再请求模型——既丢失长上下文细节，又**无法命中主会话的 KV Prompt Cache**。

`dsh-cache-predict` 复用与 DSH 官方内置压缩模块同源的只读前缀复放链路（`session.deriveMessages()` + `session.requestHeader().tools` + `session.toolHistory()` + `session.id`）：

| 对比维度 | `dsh-cache-predict` | 常见摘要式预测插件 |
|---|---|---|
| **主会话同前缀 KV Cache 复用** | 支持（逐字节前缀一致 + `reasoningEffort: "inherit"`） | 不支持（每轮重新拼短摘要） |
| **实时缓存命中率与耗时徽标** | 支持（底栏实时显示 `⚡ 99% · 0.8s`） | 通常不可见 |
| **流式 1–3 条候选** | 支持（NDJSON 纯文本，首条候选首个 token 即上屏） | 常需等待完整 JSON 或仅单候选 |
| **零工具执行与防注入** | 绕过 `ReactLoopAgent`，遇 `tool-call` 立即 `abort`，服务端工具强制降级 | 参差不齐 |
| **Windows / 中文输入法防护** | 三重 IME 护栏（`isComposing` + `keyCode=229` + `[data-composer-composing]`） | 易误吞中文选词键 |
| **零依赖 / 零构建脚本** | 纯 ESM，`pnpm 11` 无构建脚本拦截，秒装即用 | 易撞 `ERR_PNPM_IGNORED_BUILDS` |

---

## 核心能力

- **引擎 A — 同前缀 Prompt Cache Fork（默认，同模型）**
  - 原样复放 `derivedMessages`、`tools`、`toolHistory` 与 `sessionId`，仅在末尾追加一条用户预测指令（绝不传 `options.system` 或 `options.stop`）。
  - 默认 `reasoningEffort: "inherit"` 并在 `prepareCall` 回调内完成思考态 `maxTokens` 配额绑定，兼顾高缓存命中率与稳定输出。
- **引擎 B — 精简上下文自动降级 + DSH 0.4 辅助模型槽位**
  - 注册 DSH 0.4 `AuxiliaryModel.bindSlot`（「同前缀缓存预测」），可在设置中随时改用轻量辅助模型。
  - 遇到跨模型、单槽本地推理服务（`ollama` / `lmstudio` / `llama.cpp`）、服务端内置远端工具（`web_search` / `code_execution`）、超 92% 上下文窗口或同前缀报错时自动降级到精简最近轮次上下文。
- **原生灰字槽位与交互护栏**
  - 挂载官方 `conversation.input.placeholder` 链式槽位与 `conversation.composer.dock` 遥测徽标。
  - `Tab` 仅通过 `captureInsertion()` + `insertText()` 填入草稿，**绝不自动发送**。
  - 连续未采纳达阈值（默认 `20`，可设为 `0` 关闭）自动省流暂停，并在底栏提供透明的一键恢复按钮。

---

## 快捷键

| 快捷键 | 行为 |
|---|---|
| `Tab` | 采纳当前灰字预测到输入框草稿（绝不自动发送） |
| `Alt + ↓` / `Alt + ↑` | 在最多 3 条候选建议之间循环切换 |
| `Alt + R` | 强制换一批预测（自动排除当前已展示候选） |
| `Esc` | 本轮忽略并隐藏预测 |

---

## 安装方式

兼容 DeepSeek Harness `>=0.3.0-rc.1 <0.5.0`（Web 与 Desktop）。

### 1. DSH Desktop（推荐）

1. 在 DeepSeek Harness Desktop 侧边栏打开「**插件**」。
2. 点击「**添加插件**」，输入 `dsh-cache-predict`。
3. 安装完成后点击「**立即启用**」（如提示重启则重启客户端）。

### 2. DSH CLI（Web Profile）

```bash
# 从 npm 安装
dsh plugin --profile web add dsh-cache-predict

# 或从本地克隆目录安装
dsh plugin --profile web add "file:/path/to/dsh-cache-predict"

dsh web
```

卸载：

```bash
dsh plugin --profile web remove dsh-cache-predict
```

---

## 安全与隐私设计

- **本机 Owner 独占且 fail-closed**：`/api/cache-predict`、`/feedback`、`/stats` 严格校验 loopback 地址、Owner 鉴权（`peer` 与 `connection` 皆缺失时默认 `403` 拒绝）、同源 `Origin` 与非 `cross-site`。
- **零工具执行与防提示词注入**：绕过 `ReactLoopAgent`，绝不写会话日志或执行本地工具，流式遇 `tool-call` 立即中止；会话含服务端内置远端工具时无条件降级为无工具模式；绝不自动发送。
- **零额外外发**：无任何第三方请求或遥测；日志与 `/stats` 不记录对话正文。

---

## 开发与测试

```bash
npm run check
npm test
```

## 文档

- [四路源码调研报告](docs/research-report.md)
- [初始架构蓝图](docs/architecture.md)

## 开源协议

[MIT](LICENSE)
