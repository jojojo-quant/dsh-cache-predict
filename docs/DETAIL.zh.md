# 同前缀缓存预测（`dsh-cache-predict`）

面向 DeepSeek Harness（Web & Desktop）的 Codex 级同前缀 Prompt Cache 复用下一句预测插件。

![实拍预览](../assets/preview.png)

## 核心特点

- **同前缀 KV Prompt Cache 复用**：原样复放当前会话前缀（不破坏思考签名与工具前缀），在完整理解长上下文的同时保持高缓存命中率，并在输入框底栏实时展示命中率与耗时（`⚡ XX% · 0.Xs`）。
- **流式 1–3 条候选**：挂载 DSH 原生空框灰字槽位（`conversation.input.placeholder`），首条候选首个 token 到达即上屏。
- **零副作用与中文输入法安全**：绝不写入会话日志、绝不执行工具（遇 `tool-call` 立即中止）、服务端远端工具/本地单槽模型/超 92% 上下文自动降级至精简模式，并内置三重 Windows/CJK IME 护栏。
- **接入 DSH 0.4 辅助模型槽位**：默认跟随主会话模型以最大化缓存命中，也可在「设置 → 辅助模型 → 同前缀缓存预测」中随时指定轻量模型。

## 快捷键

- `Tab`：填入可编辑草稿（绝不自动发送）
- `Alt + ↓` / `Alt + ↑`：在最多 3 条候选间切换
- `Alt + R`：排除当前候选、强制换一批
- `Esc`：本轮隐藏预测

*非官方社区插件。源码与反馈：[github.com/jojojo-quant/dsh-cache-predict](https://github.com/jojojo-quant/dsh-cache-predict)。*
