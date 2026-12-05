import esbuild from 'esbuild';
import { copyFile, readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));

await mkdir(path.join(root, 'dist'), { recursive: true });

// Trusted-tier host entry: a stub (all curl UI lives in the tool window on the
// isolated folyn-extension:// origin), so a plain ESM bundle — no React shims
// needed (nothing host-realm is rendered).
await esbuild.build({
  entryPoints: [path.join(root, 'src/index.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  outfile: path.join(root, 'dist/index.js'),
  target: 'es2022',
  minify: true,
  logLevel: 'warning',
});

// Tool window (popup): plain DOM, runs in the isolated folyn-extension://
// window — no host React. entry ref is index.html.
await esbuild.build({
  entryPoints: [path.join(root, 'src/tool.ts')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  outfile: path.join(root, 'dist/tool.js'),
  target: 'es2022',
  minify: true,
  logLevel: 'warning',
});

// Tokenizer additionally as a standalone readable ESM (unminified, no
// bundling): check.mjs imports it from ./dist/tokenizer.js to assert the
// tokenization rules against the exact shipped code.
await esbuild.build({
  entryPoints: [path.join(root, 'src/tokenizer.ts')],
  bundle: false,
  format: 'esm',
  platform: 'browser',
  outfile: path.join(root, 'dist/tokenizer.js'),
  target: 'es2022',
  minify: false,
  logLevel: 'warning',
});

// Same convention for the highlighter: tool.js bundles it in (minified IIFE),
// and this standalone copy lets check.mjs assert the highlighting rules
// (zero char loss / token classes / long-input fallback) against the exact
// shipped code.
await esbuild.build({
  entryPoints: [path.join(root, 'src/highlight.ts')],
  bundle: false,
  format: 'esm',
  platform: 'browser',
  outfile: path.join(root, 'dist/highlight.js'),
  target: 'es2022',
  minify: false,
  logLevel: 'warning',
});

// Same convention for the response post-processing module (-w stats
// injection/stripping, pretty-JSON detection + coloring): tool.js bundles it
// in (minified IIFE), and this standalone copy lets check.mjs assert the
// marker round-trip / shape validation / zero-loss coloring against the exact
// shipped code.
await esbuild.build({
  entryPoints: [path.join(root, 'src/outputFormat.ts')],
  bundle: false,
  format: 'esm',
  platform: 'browser',
  outfile: path.join(root, 'dist/outputFormat.js'),
  target: 'es2022',
  minify: false,
  logLevel: 'warning',
});

await copyFile(path.join(root, 'src/tool.html'), path.join(root, 'dist/index.html'));

// Self-contained installable manifest. The root manifest's `main: "dist/index.js"`
// is rewritten to `"index.js"` inside dist/ so the dist/ folder is directly
// installable (pick it in Settings → Extensions → Install from folder…).
const manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
if (typeof manifest.main === 'string') {
  manifest.main = manifest.main.replace(/^dist\//, '');
}
await writeFile(
  path.join(root, 'dist/manifest.json'),
  JSON.stringify(manifest, null, 2) + '\n',
);

console.log('built dist/ — install the dist/ folder in Folyn → Settings → Extensions → Install from folder…');
