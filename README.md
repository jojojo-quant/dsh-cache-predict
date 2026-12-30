# dsh-cache-predict

[English](README.md) | [中文文档](README.zh.md)

> **Codex-style same-prefix Prompt Cache next-message prediction plugin for DeepSeek Harness (Web & Desktop).**
>
> *Unofficial community plugin — independently developed and maintained, not affiliated with DeepSeek.*

![dsh-cache-predict live preview — 100% Prompt Cache hit in 734ms on a 131K-token prefix](assets/preview.png)

*Live capture on DeepSeek Harness (`DeepSeek-V4.1-Flash High`): immediately after a 131K-token turn finishes, the same-prefix fork hits **`⚡ 100% · 734ms`** and streams a grounded next-prompt suggestion into the native placeholder slot.*

---

## Why `dsh-cache-predict`?

Most composer prediction plugins summarize the last few turns into a fresh prompt, which loses full conversation context and **misses your active session's KV Prompt Cache**.

`dsh-cache-predict` uses the same cache-preserving replay contract as DSH's built-in compaction summarizer (`session.deriveMessages()` + `session.requestHeader().tools` + `session.toolHistory()` + `session.id`):

| Feature | `dsh-cache-predict` | Typical Summary-Based Plugins |
|---|---|---|
| **Same-Prefix KV Cache Reuse** | Yes — byte-identical prefix + `reasoningEffort: "inherit"` | No — rebuilds fresh prompt each turn |
| **Live Cache Hit & Latency Pill** | Yes (`⚡ 99% · 0.8s` in composer dock) | Usually hidden |
| **Streaming 1–3 Candidates** | Yes — plain-text NDJSON streams Line 1 immediately | Often waits for full JSON or single candidate |
| **Zero Tool Execution** | Yes — bypasses `ReactLoopAgent`, aborts on `tool-call`, downgrades server-side tools | Varies |
| **Windows / CJK IME Guard** | Triple guard (`isComposing` + `keyCode === 229` + `[data-composer-composing]`) | Often breaks CJK composition |
| **Zero Runtime Deps / Zero Build** | Pure ESM, installs cleanly under `pnpm 11` with no build scripts | Often hits `ERR_PNPM_IGNORED_BUILDS` |

---

## Features

- **Engine A — Same-Prefix Prompt Cache Fork (default when sharing the session model)**
  - Replays `derivedMessages`, `tools`, `toolHistory`, and `sessionId` verbatim; appends only one final user instruction (never sets `options.system` or `options.stop`).
  - Inherits parent `reasoningEffort` by default (computing `maxTokens` inside `prepareCall` so thinking models keep full cache hits without starving output).
- **Engine B — Compact Fallback + DSH 0.4 Auxiliary Model Slot**
  - Integrates with `AuxiliaryModel.bindSlot` (*Cache Predict* in DSH Settings) so you can optionally point predictions at a lighter auxiliary model.
  - Automatically falls back to a cleaned recent-turn transcript when using a separate model, single-slot local servers (`ollama` / `lmstudio` / `llama.cpp`), provider-executed server tools (`web_search` / `code_execution`), or conversations near the context window limit (>92%).
- **Native Ghost Text UI & Guardrails**
  - Renders inside DSH's official `conversation.input.placeholder` chain slot.
  - `Tab` inserts into the editable draft via `captureInsertion()` + `insertText()` — **never auto-sends**.
  - Transparent auto-pause after consecutive unused suggestions (default `20`, configurable or `0` to disable) with a one-click **Resume** pill in the dock.

---

## Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Tab` | Accept active ghost suggestion into the draft (never auto-sends) |
| `Alt + ↓` / `Alt + ↑` | Cycle through up to 3 candidates |
| `Alt + R` | Regenerate fresh suggestions (excludes current candidates) |
| `Esc` | Dismiss suggestion for the current turn |

---

## Installation

Compatible with DeepSeek Harness `>=0.3.0-rc.1 <0.5.0` (Web & Desktop).

### 1. DSH Desktop (Recommended)

1. Open **Plugins** in DeepSeek Harness Desktop.
2. Click **Add Plugin** and enter `dsh-cache-predict`.
3. Click **Enable** (or restart Desktop if prompted).

### 2. DSH CLI (Web Profile)

```bash
# Install from npm
dsh plugin --profile web add dsh-cache-predict

# Or install from a local clone
dsh plugin --profile web add "file:/path/to/dsh-cache-predict"

dsh web
```

Uninstall:

```bash
dsh plugin --profile web remove dsh-cache-predict
```

---

## Security & Privacy

- **Loopback Owner-Only, Fail-Closed**: All HTTP routes (`/api/cache-predict`, `/feedback`, `/stats`) require a loopback address, owner authentication (`peer.principal.kind === "owner"` or `connection.admit`, rejecting `403` if neither exists), same-origin `Origin`, and non-`cross-site` headers.
- **Zero Side Effects**: Bypasses `ReactLoopAgent`, never calls `session.append()` or local tools, aborts immediately on any streamed `tool-call`, unconditionally downgrades sessions with server-side remote tools, and never auto-submits prompts.
- **Zero External Telemetry**: No third-party requests; logs and `/api/cache-predict/stats` never record conversation text.

---

## Development & Tests

```bash
npm run check
npm test
```

## License

[MIT](LICENSE)
