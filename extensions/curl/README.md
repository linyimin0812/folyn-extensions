# folyn-extension-curl-tool

A Folyn extension (trusted tier) that runs `curl` in a tool window: paste a
command (or a bare URL), see stdout/stderr with sizes, exit code, and elapsed
time; keep a 50-entry history; copy or save the output.

## Develop

```sh
npm install
npm run build      # → dist/ (index.js, tool.js, tokenizer.js, highlight.js, index.html, manifest.json)
npm run typecheck
node check.mjs     # tokenizer + highlight rules + dist shape assertions
```

## Install

After `npm run build`, the `dist/` directory is a self-contained extension
package. Open **Settings → Extensions → Install from folder…** and pick
`dist/`. The tool appears in the tools flyout (🌐 icon).

## Security model

- Trusted tier with `permissions.exec.programs: ["curl"]` — the host denies
  every other program (string-exact whitelist), and Rust re-checks the
  on-disk manifest before spawning.
- No shell is involved: the command is tokenized (`src/tokenizer.ts`) with
  bash-compatible quoting rules — single/double quotes, backslash escapes,
  line continuations, and `$'…'` ANSI-C quotes with bash escape semantics
  (so Chrome's「Copy as cURL」 output pastes as-is). Anything that needs a
  shell — pipes, redirects, `&&`/`;`, variable/command expansion, multiple
  commands — is rejected with a Chinese-language explanation instead of
  silently changing meaning.
- Running a command is job+poll (`process:exec` → `{ jobId }` →
  `process:exec-poll`), so long downloads survive the 30s fetch-RPC timeout.

## Structure

- `src/index.ts` — trusted-tier host entry (stub; all UI lives in the tool
  window).
- `src/tool.ts` / `src/tool.html` — tool-window UI (plain DOM) + theme palette.
  The command input is an overlay editor: a transparent `<textarea>` over
  `<pre class="cmd-hl">` that mirrors it (syntax highlighting via
  `src/highlight.ts`, scroll synced, same font/padding/wrap metrics on both
  layers).
- `src/tokenizer.ts` — the shell-compatible tokenizer / security boundary.
- `src/highlight.ts` — curl command syntax highlighting (pure function, zero
  deps; err/comment hints mirror what the tokenizer would reject, so red text
  in the input is a pre-flight hint of the run-time rejection).
- `manifest.json` — permissions + `contributes.tools` entry.
- `build.mjs` — esbuild bundling + installable `dist/` assembly.
- `check.mjs` — self-check on the built tokenizer + highlighter (round-trip
  zero-char-loss on adversarial inputs incl. unclosed quotes and surrogate
  pairs, token classes, HTML escaping, long-input fallback) + dist shape.
