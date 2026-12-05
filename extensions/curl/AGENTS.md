# Agent Context — folyn-extension-curl-tool

A Folyn extension that runs `curl` from a tool window. Read this before editing
`manifest.json`, `src/tokenizer.ts`, or `src/tool.ts`.

## What this is

- **Tool window** (`contributes.tools` → `index.html`): the whole UI — a command
  textarea, run button, stdout/stderr tabs with byte sizes, exit-code badge,
  elapsed time, history popover, copy / save-as actions. Plain DOM, no React.
- **Trusted tier** — required, because running a local program is
  `permissions.exec` (trusted-only on the host: `rpcBridge.ts` gates
  `manifest.tier !== 'trusted'`, and Rust `extension_exec` re-checks the
  on-disk manifest via `check_exec_program`).
- **Exec whitelist is exactly `["curl"]`** (`manifest.json →
  permissions.exec.programs`). The host matches the program string exactly;
  anything else is denied host-side before any process starts.

## Layout

| File | Role |
|------|------|
| `manifest.json` | contributions + permissions; `main: dist/index.js` (host entry) |
| `src/index.ts` | trusted-tier host entry — a stub `ExtensionModule` (all UI is in the tool window) |
| `src/tool.html` | tool-window markup + theme palette (copy of host `[data-theme]` vars) |
| `src/tool.ts` | tool-window script: fetch-RPC, run + poll, output pane, history |
| `src/tokenizer.ts` | shell-compatible curl command tokenizer — the security boundary |
| `src/highlight.ts` | pure-function syntax highlighting for the command input (overlay editor's visible layer) |
| `build.mjs` | esbuild: `index.js` (ESM), `tool.js` (IIFE), `tokenizer.js` + `highlight.js` (readable ESM), copy html, rewrite dist manifest |
| `check.mjs` | `node:assert` self-check on the BUILT tokenizer + highlighter + dist shape |

## Commands

```bash
npm install        # installs folyn-extension-sdk via file:../../../folyn/packages/extension-sdk (relative to this package dir)
npm run build      # → dist/ (index.js, tool.js, tokenizer.js, highlight.js, index.html, manifest.json)
npm run typecheck  # tsc --noEmit
node check.mjs     # tokenizer + highlight rules + dist assertions
```

Install into Folyn: Settings → Extensions → Install from folder… → pick `dist/`.

## The RPC surface (tool window ↔ host)

Tool windows run on the isolated `folyn-extension://` origin; the ONLY host
bridge is `fetch('rpc', { method, params })` (relative URL — resolves per
platform; do not hardcode the scheme). Responses: success is the result JSON
directly, failure is `{ "error": "<message>" }` (still HTTP 200).

- `process:exec` `{ program: 'curl', args }` → `{ jobId }` immediately
  (job+poll pattern, same as ai-assistant's `ai:chat`). The fetch transport
  has a **30s timeout**; a curl run can outlive it, so the exec runs as a
  host-side job and is never awaited inline.
- `process:exec-poll` `{ jobId }` → `{ done, stdout?, stderr?, exitCode?,
  error? }` until `done`. Poll at ~300ms. A 200 + `{ error }` body is the
  job's failure payload (e.g. `curl` missing) — surface it immediately, don't
  retry. Transient fetch failures (network error / 504 rpc timeout): retry ≤3
  (the host keeps the job alive). Unknown jobId → `{ done: true }`.
- `storage:get/set` `{ key }` / `{ key, value }` — `ext:curl-tool:` namespace.
  History lives at key `curl:history` (`{ cmd, ts, exitCode }[]`, cap 50,
  dedup by cmd, newest first).
- `clipboard:write` `{ text }`; `dialog:save` `{ content }` (returns null both
  on cancel and on success — only real failures throw).
- `env:get` → `{ theme }` — applied once at load; no live theme push.

## Command input: overlay editor (src/tool.html + src/tool.ts + src/highlight.ts)

The command textarea is an overlay editor: a transparent `<textarea>` (`.cmd`)
stacked on a colored `<pre class="cmd-hl"><code>` that mirrors it. The
highlight layer is the ONLY visible layer — `renderHighlight()` must never
throw away input (try/catch falls back to escaped plain text), and the two
layers must render byte-for-byte the same layout:

- both layers: same `font` shorthand, `white-space: pre-wrap`,
  `overflow-wrap: break-word`, `tab-size: 4`, and identical padding;
- `.cmd-hl code { font: inherit; }` — the UA stylesheet gives `code` its own
  monospace font, which would otherwise beat inheritance and break alignment;
- a trailing `\n` in the input gets one trailing space appended before
  rendering — a textarea renders an extra empty line for a trailing newline,
  `<pre>` does not;
- `syncScroll()` mirrors scrollTop/scrollLeft onto the pre (overflow:hidden);
- when the textarea shows a vertical scrollbar, `autoGrow()` compensates the
  pre's padding-right so the wrap points stay identical;
- programmatic value writes (history load, bootstrap) do NOT fire `input` —
  call `renderHighlight()` manually there.

Token classes: `tok-kw` (curl), `tok-method`, `tok-flag`, `tok-str`,
`tok-url`, `tok-json-key`/`tok-json-num` (inside quoted `-d` JSON, decorative),
`tok-comment`, `tok-cont` (line continuation), `tok-err` — **err marks the
unquoted shell syntax the tokenizer rejects** (bare `$VAR` / `${…}` / `$(…)`
/ backtick and unquoted `| & ; < >`), so red in the input is a pre-flight hint
of the run-time error. Not color-hinted (still rejected at run time):
`$`/backticks **inside double quotes**, unclosed quotes, and multi-command
pastes — quoted content always renders as a green string. Inputs > 200k chars
skip scanning (pure escaped text) — the cost of a paste bomb must never reach
the input path. `check.mjs` round-trips every input (HTML → strip spans →
unescape → must equal the input exactly), including the adversarial set:
unclosed `'`/`"`/`$'`, dangling trailing `\`, surrogate pairs both inside and
outside JSON-start strings (foldInner keeps `raws` indexed per UTF-16 code
unit — misaligned indices leak a literal `undefined` and drop chars).

The three hard invariants of `src/highlight.ts` (all asserted in `check.mjs`):

1. zero char loss — every scanner branch writes its consumed characters;
2. never throws on user input — `renderHighlight()` has a try/catch fallback
   to escaped plain text, and inputs > 200k chars degrade to pure escaping;
3. all text goes through `escapeHtml` (`& < >`) — only module-generated
   `<span>` tags appear in the output.

## Tokenizer rules (src/tokenizer.ts — do not weaken casually)

No shell runs between the user's command and `std::process::Command`, so the
tokenizer is the only thing standing between a pasted `curl … | sh` and a
silent semantics change. It accepts shell-compatible syntax (single/double
quotes, backslash escapes, `\`-newline continuation) and REJECTS:

- unquoted `|` `&` `&&` `;` `>` `<` `` ` `` (no shell to interpret them);
- `$` followed by an expansion-start char (letters/digits/`_{(!?@*#$-`) —
  unquoted OR inside double quotes (bash expands in both; we never do).
  Single-quoted `$` is literal and allowed;
- `$'…'` ANSI-C quotes are **interpreted** with bash semantics — \n \t \xHH
  \nnn \uHHHH \cX etc. (\xNN are raw bytes, decoded as UTF-8 together with
  the literal chars; unrecognized escapes keep the backslash). Inside double
  quotes `$'` is literal (bash does not expand there either).
- newline followed by more input — multiple commands in one paste;
- first token anything other than `curl` or `…/curl` (an absolute-path curl is
  normalized to the declared program name `curl`).

Bare-URL input (starts with `http(s)://`, no whitespace) auto-prepends `curl`.
Every rule above has a matching assertion in `check.mjs` — update both
together.

## Gotchas

- Keep `src/tool.html`'s `[data-theme]` blocks token-for-token in sync with the
  host palette (`apps/desktop/src/index.css`) — the tool origin cannot see host
  CSS vars.
- `dist/` and `node_modules/` are git-ignored; `dist/manifest.json` has
  `main: "index.js"` (the `dist/` prefix rewritten) so dist is directly
  installable.
- The SDK dependency must point at the LOCAL folyn checkout
  (`file:../../../folyn/packages/extension-sdk`, resolved relative to this
  package dir with folyn-extensions and folyn checked out side by side), whose
  `dist/` must be built (`tsc`) for typecheck to resolve.
