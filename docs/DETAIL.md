# Cache Predict (`dsh-cache-predict`)

Codex-style same-prefix Prompt Cache next-message predictions for DeepSeek Harness (Web & Desktop).

![Live preview](../assets/preview.png)

## Highlights

- **Same-Prefix Prompt Cache Reuse**: Replays your active session prefix verbatim so the model sees full context while keeping KV cache hits high (live `⚡ XX% · 0.Xs` indicator in the composer dock).
- **Streaming 1–3 Candidates**: Streams Line 1 immediately into the native empty-composer placeholder slot (`conversation.input.placeholder`), with up to 3 alternatives.
- **Safe & Non-Intrusive**: Zero tool execution, zero session log writes, automatic downgrade for server-side tools / local single-slot models / >92% context window, and triple Windows/CJK IME protection.
- **DSH 0.4 Auxiliary Model Slot**: Follow the active conversation model by default, or pick a lighter auxiliary model in Settings (*Cache Predict*).

## Shortcuts

- `Tab`: Accept active suggestion into the editable draft (never auto-sends)
- `Alt + ↓` / `Alt + ↑`: Cycle through candidates
- `Alt + R`: Regenerate fresh suggestions
- `Esc`: Dismiss for the current turn

*Unofficial community plugin. Source & issues: [github.com/jojojo-quant/dsh-cache-predict](https://github.com/jojojo-quant/dsh-cache-predict).*
