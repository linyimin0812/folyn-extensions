// Self-check for the curl command tokenizer (mirrors src/tokenizer.ts rules)
// plus dist/ shape assertions. Run: node check.mjs (after `npm run build`).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { tokenizeCurl } from './dist/tokenizer.js';
import { highlightCurl } from './dist/highlight.js';
import {
  META_MARKER,
  CURL_META_FORMAT,
  injectStatsArgs,
  injectSilentArgs,
  splitMeta,
  stripMeta,
  parseMeta,
  hasUserWriteOut,
  hasUserSilent,
  detectPrettyJson,
  colorizePrettyJson,
} from './dist/outputFormat.js';

function ok(input) {
  const r = tokenizeCurl(input);
  assert.ok(r.ok, `expected ok for ${JSON.stringify(input)}, got: ${r.ok ? '' : r.error}`);
  return r.args;
}

function fails(input, ...needles) {
  const r = tokenizeCurl(input);
  assert.ok(!r.ok, `expected rejection for ${JSON.stringify(input)}`);
  const msg = r.error;
  for (const needle of needles) {
    assert.ok(msg.includes(needle), `error for ${JSON.stringify(input)} should mention ${needle}: ${msg}`);
  }
  return msg;
}

// ── basics ──
assert.deepEqual(ok('curl -s https://api.example.com'), ['-s', 'https://api.example.com']);
assert.deepEqual(ok('  curl   -s   https://x  '), ['-s', 'https://x'], 'extra whitespace collapses');
assert.deepEqual(ok('curl'), [], 'bare curl runs with no args');

// ── convenience: bare URL auto-prepend ──
assert.deepEqual(ok('https://api.example.com/get?a=1'), ['https://api.example.com/get?a=1']);
assert.deepEqual(ok('http://x.io'), ['http://x.io']);

// ── quotes ──
assert.deepEqual(
  ok("curl -H 'Content-Type: application/json' https://x"),
  ['-H', 'Content-Type: application/json', 'https://x'],
  'single quotes keep spaces in one arg',
);
assert.deepEqual(
  ok('curl -d "{\\"a\\": 1}" https://x'),
  ['-d', '{"a": 1}', 'https://x'],
  'double quotes with escaped quote',
);
assert.deepEqual(ok("curl -H a' 'b https://x"), ['-H', 'a b', 'https://x'], 'quotes splice mid-token');
assert.deepEqual(ok("curl -d '' https://x"), ['-d', '', 'https://x'], 'empty quoted arg is an empty string');

// ── escapes & continuation ──
assert.deepEqual(ok('curl -H a\\ b https://x'), ['-H', 'a b', 'https://x'], 'backslash-space escapes');
assert.deepEqual(ok('curl https://x\\|y'), ['https://x|y'], 'escaped pipe becomes literal');
assert.deepEqual(
  ok('curl \\\n  -s \\\n  https://x'),
  ['-s', 'https://x'],
  'backslash-newline continuation',
);
assert.deepEqual(ok('curl -d "a\\nb" https://x'), ['-d', 'a\\nb', 'https://x'], 'backslash kept inside double quotes (bash semantics)');

// ── absolute-path curl ──
assert.deepEqual(ok('/usr/bin/curl -s https://x'), ['-s', 'https://x']);

// ── $ handling ──
fails('curl $URL', '变量');
fails('curl ${URL} https://x', '变量');
fails('curl -H "X-Token: $TOKEN" https://x', '变量'); // $ 展开在双引号内同样被拒绝
fails('curl $(echo hi)', '命令替换');
assert.deepEqual(ok("curl -H 'Cookie: $session' https://x"), ['-H', 'Cookie: $session', 'https://x'], '$ inside single quotes is literal');
assert.deepEqual(ok('curl "https://x/?q=$"'), ['https://x/?q=$'], 'trailing bare $ passes literally');

// ── $'…' ANSI-C quotes (bash semantics: escapes interpreted; \xNN are raw bytes → UTF-8) ──
// NOTE the double backslashes below: the JS string must hand the TOKENIZER a
// literal backslash (e.g. \\n → the two chars \ n), which parseAnsiCQuote then
// interprets — one backslash would be consumed by JS itself.
assert.deepEqual(ok("curl -d $'a\\nb' https://x"), ['-d', 'a\nb', 'https://x'], 'newline escape');
assert.deepEqual(ok("curl -H $'X-T: \\t42' https://x"), ['-H', 'X-T: \t42', 'https://x'], 'tab escape');
assert.deepEqual(ok("curl -d $'it\\'s' https://x"), ['-d', "it's", 'https://x'], 'escaped single quote');
assert.deepEqual(ok("curl -d $'a\\\\b' https://x"), ['-d', 'a\\b', 'https://x'], 'escaped backslash');
assert.deepEqual(ok("curl -d $'a\nb' https://x"), ['-d', 'a\nb', 'https://x'], 'literal newline passes through');
assert.deepEqual(ok("curl $'caf\\xc3\\xa9'"), ['café'], 'hex escapes are UTF-8 bytes');
assert.deepEqual(ok("curl $'caf\\u00e9'"), ['café'], 'unicode escape (bash 4.2+)');
assert.deepEqual(ok("curl $'\\101\\102'"), ['AB'], 'octal escapes');
assert.deepEqual(ok("curl $'\\e[0m'"), ['\u001b[0m'], 'ESC escape');
assert.deepEqual(ok("curl -d $'a\\cIb' https://x"), ['-d', 'a\tb', 'https://x'], 'control escape \\cI = tab');
assert.deepEqual(ok("curl -d $'a\\zb' https://x"), ['-d', 'a\\zb', 'https://x'], 'unrecognized escape keeps the backslash (bash)');
assert.deepEqual(ok("curl -d $'\\xq' https://x"), ['-d', '\\xq', 'https://x'], '\\x without hex digits stays literal');
assert.deepEqual(ok("curl -d \"$'x'\" https://x"), ['-d', "$'x'", 'https://x'], "$' inside double quotes is literal (bash)");
assert.deepEqual(ok("curl $'a'b https://x"), ['ab', 'https://x'], "ANSI-C quote splices with adjacent chars");
fails("curl $'unclosed", '未闭合');

// ── shell operators rejected ──
fails('curl https://x | jq', '管道', '|');
fails('curl https://x > out.json', '管道', '>');
fails('curl https://x < body.txt', '管道', '<');
fails('curl https://x && echo done', '管道', '&&');
fails('curl https://x &', '管道', '&');
fails('curl https://x; echo done', '管道', ';');
fails('curl `whoami`', '命令替换');

// ── multiple commands ──
fails('curl https://x\ncurl https://y', '多条命令');
fails('curl -s\nhttps://x', '多条命令', '续行');

// ── malformed / wrong program ──
fails('curl "unclosed', '未闭合');
fails("curl 'unclosed", '未闭合');
fails('wget https://x', 'curl');
fails('echo hi', 'curl');
fails('curl \\', '反斜杠');
fails('', '空');
fails('   ', '空');

// ── highlight: round-trip —— 剥掉 span、反转义后必须与输入逐字符相同 ──
// overlay 编辑器的硬约束：高亮层是输入的唯一可见层，丢字符 = 显示错位。
function stripSpans(html) {
  return html
    .replace(/<\/?span[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&'); // &amp; 必须最后反转义（顺序与 escapeHtml 相反）
}

// NOTE 双反斜杠：JS 字符串要交给高亮器「字面反斜杠」（\\n → 两个字符 \ n）。
const roundTrip = [
  '',
  'curl',
  '  curl   -s   https://x  ',
  "curl -X POST -H 'Content-Type: application/json' -d '{\"a\":1}' https://x.io",
  'curl -d "{\\"a\\": \\"b\\"}" https://x', // 双引号 JSON（\\" = 字面 \"）
  "curl -d $'a\\nb' \\\n  https://x", // ANSI-C 转义 + 续行
  "curl -d $'caf\\xc3\\xa9' -H $'X-T: \\t42' https://x",
  "curl -d '{\"user\": {\"name\": \"a\", \"tags\":[\"x\"]}, \"ok\": false, \"n\": null, \"f\": 1.5e-3}'",
  'curl -d "{\"a\": true, \"arr\": [1, 2.5, null]}" https://x',
  '# 全行注释 <>& 不需要转义\ncurl -s https://x # 行内注释',
  'curl foo#bar # 真注释',
  'curl $URL | jq > out.json',
  'curl ${URL} && echo ok; curl $(echo hi) < in',
  'curl "https://x/?q=$ & \\" z" $\'y\'',
  "curl -d '中文 🚀 <script> & \\' 单引号里不转义' https://x",
  "curl 'unclosed\n\"also unclosed $",
  'curl \\', // 末尾悬挂反斜杠
  'curl -',
  'curl -- --literal --',
  "curl 'a\"b' \"c'd\" \\\r\n  https://x?y=1&z=2#a$b \t tab",
  'curl -H a\\ b https://x',
  "curl `$x` `whoami` 2>&1 <(cat)",
  // ── 危险输入补充：未闭合 $' / 末尾悬挂转义 / JSON 起头未闭合 ──
  "curl -d $'unclosed",
  "curl -d $'a\\", // $' 串里末尾悬挂反斜杠
  "curl -d $'{\"a\":1", // JSON 起头 + 未闭合（高亮到结尾）
  'curl -d "{\\\\a\\\\":1', // 双引号 JSON 起头 + 未闭合 + 转义引号
  "curl -d '$'", // 空的 $'' 串
  // ── 代理对回归：JSON 起头串内含非 BMP 字符（raws 与 code-unit 下标
  //    错位时会把 "undefined" 拼进高亮层、丢字符 —— 见 foldInner 注释）──
  "curl -d '{\"a🚀\": null}'",
  "curl -d '{\"a🚀\": null, \"e\": \"𝕏x\"}'",
  "curl -d $'🚀{\"k\": null}'",
  'curl -d "{\\"a🚀\\": null}"',
  "curl -d '{\"k\": \"v\"}𝕏'", // 非 BMP 在串尾（span 越界高发区）
  "curl $'{\"k\": \"v🚀\"}'",
  '🚀 https://x.io', // 裸文本代理对
  'curl 🚀 https://x.io # 中文注释🚀',
  "curl -H $'X🚀' \\n🚀 https://x",
  "curl -d '{\"a𝕟\": \"v\"}'",
];
for (const input of roundTrip) {
  assert.equal(stripSpans(highlightCurl(input)), input, `round-trip lost chars for ${JSON.stringify(input)}`);
}

// ── highlight: token 分类（sample 覆盖全部类）──
const sample = highlightCurl(
  "curl -X POST -H 'Content-Type: application/json' -d '{\"a\":1}' https://x.io",
);
for (const cls of [
  'tok-kw',
  'tok-method',
  'tok-flag',
  'tok-str',
  'tok-json-key',
  'tok-json-num',
  'tok-url',
]) {
  assert.ok(sample.includes(`class="${cls}"`), `sample should contain a ${cls} span`);
}
assert.ok(
  highlightCurl('/usr/bin/curl -s https://x').includes('tok-kw'),
  'absolute-path curl is kw',
);
assert.ok(
  highlightCurl('https://api.example.com').includes('tok-url'),
  'bare-URL convenience input is url',
);
assert.ok(
  highlightCurl("curl -d '{\"a\": true, \"n\": null, \"f\": -1.5e3}'").includes('tok-json-num'),
  'true/null/numbers in JSON content are tok-json-num',
);
assert.ok(
  highlightCurl("curl -d '{\"user\": {\"name\": \"a\"}}'").includes('tok-json-key'),
  'JSON keys are detected through nested objects',
);
assert.ok(
  !highlightCurl("curl -d '{\"k\": \"a b\"}'").includes('tok-json-key">"a b"'),
  'JSON string values (not followed by :) stay plain green, not keys',
);
assert.ok(
  highlightCurl('curl -XPOST https://x').includes('tok-flag'),
  '-XPOST combined form is just a flag (no special case)',
);
assert.ok(
  highlightCurl("curl -X 'POST' https://x").includes('tok-str'),
  'quoted method value is a string, not method (bare-token rule)',
);

// ── highlight: err / comment / cont 指示（与 tokenizer 拒绝面一致）──
const errHtml = highlightCurl('curl $URL | jq');
assert.ok(errHtml.includes('<span class="tok-err">$URL</span>'), 'bare $URL is err');
assert.ok(errHtml.includes('<span class="tok-err">|</span>'), 'bare pipe is err');
assert.ok(highlightCurl('curl ${URL} https://x').includes('tok-err'), 'bare ${} is err');
assert.ok(highlightCurl('curl $(echo hi)').includes('tok-err'), 'command substitution is err');
// 反引号（引号外）tokenizer 必拒（命令替换），高亮同样标 err：
assert.ok(
  highlightCurl('curl `whoami`').includes('<span class="tok-err">`</span>'),
  'unquoted backtick is err (tokenizer rejects command substitution)',
);
assert.ok(
  !highlightCurl("curl -H '`' https://x").includes('tok-err'),
  'backtick inside single quotes is literal, never err',
);
// 引号内 $ 是字面（绿串内不标错）：
assert.ok(
  !highlightCurl("curl -H 'Cookie: $session' https://x").includes('tok-err'),
  '$ inside single quotes is literal, never err',
);
assert.ok(
  highlightCurl("curl -d 'a$b' https://x").includes('tok-str') &&
    !highlightCurl("curl -d 'a$b' https://x").includes('tok-err'),
  '$ inside quotes stays green',
);
const cmtHtml = highlightCurl('# 备注\ncurl -s https://x');
assert.ok(cmtHtml.includes('<span class="tok-comment"># 备注</span>'), 'full-line comment');
assert.ok(
  highlightCurl('curl -s https://x # 注释 & | $x').includes('tok-comment') &&
    highlightCurl('curl -s https://x # 注释 & | $x').includes('# 注释 &amp; | $x'),
  'comment swallows the rest of the line, escaped only',
);
assert.ok(
  !highlightCurl('curl foo#bar https://x').includes('tok-comment'),
  '# mid-token is a plain char, not a comment',
);
assert.ok(
  highlightCurl('curl \\\n  -s https://x').includes('tok-cont'),
  'trailing backslash-newline continuation gets the weak color',
);

// ── highlight: HTML 转义 ──
const escHtml = highlightCurl("curl -d '<script> & \"a\"' 'https://x.io?a=1&b=2'");
assert.ok(escHtml.includes('&lt;script&gt;'), '< and > are escaped');
assert.ok(escHtml.includes('&amp;'), '& is escaped');
assert.ok(!/<script/.test(escHtml), 'raw <script must never appear in output');
assert.equal(stripSpans(escHtml), "curl -d '<script> & \"a\"' 'https://x.io?a=1&b=2'");

// ── highlight: 超长输入降级 ──
const huge = 'curl -s https://x.io/?' + 'a'.repeat(200_000); // > 200_000 → 跳过扫描
const degraded = highlightCurl(huge);
assert.ok(!degraded.includes('<span'), 'over-limit input skips scanning (no spans)');
assert.equal(stripSpans(degraded), huge, 'degraded output is still lossless');

// ── highlight: 代理对回归（JSON 起头串内的非 BMP 字符）──
// foldInner 的 raws 必须按 UTF-16 code unit 下标（非 BMP 拆两条），否则
// scanJsonSpans 的 span（按 unit 算）会错位：轻则着色错字，重则越界读到
// undefined、把字符串 "undefined" 拼进高亮层丢字符。
const surrInput = "curl -d '{\"a🚀\": null, \"e\": 1.5}'";
const surrHtml = highlightCurl(surrInput);
assert.ok(!surrHtml.includes('undefined'), 'never leaks "undefined" from misaligned span indices');
assert.ok(surrHtml.includes('tok-json-key') && surrHtml.includes('tok-json-num'), 'JSON tokens after a non-BMP char are still colored');
assert.equal(
  surrHtml.includes('<span class="tok-json-key">\"a🚀\"</span>'),
  true,
  'JSON key span aligns exactly with its characters even after a surrogate pair',
);
assert.equal(
  surrHtml.includes('<span class="tok-json-num">null</span>') && surrHtml.includes('<span class="tok-json-num">1.5</span>'),
  true,
  'JSON num spans after a surrogate pair are exact (no shift)',
);
assert.equal(stripSpans(surrHtml), surrInput);
// 裸文本代理对（不在 JSON 串里）也不丢、不拆：
assert.equal(stripSpans(highlightCurl('🚀 curl https://x.io 🚀')), '🚀 curl https://x.io 🚀');
// 未闭合 $' 仍渲染成字符串 span（不崩、不丢）：
assert.ok(
  highlightCurl("curl -d $'unclosed").includes('tok-str') &&
    !highlightCurl("curl -d $'unclosed").includes('undefined'),
  "unclosed $'… string renders green to EOF",
);

// ── outputFormat: -w 统计注入 ──
// 注入形态：argv 末尾直加 ['-w', CURL_META_FORMAT]（字面 \n 序列留给
// curl 的 -w 格式引擎解释；空格含在格式里，无需 shell）。注：组合短旗
// （curl -sw fmt 这种 w 藏在旗串里的写法）检测不了 —— 罕见用法，接受。
const inj = injectStatsArgs(['-s', 'https://x'], { stats: true });
assert.equal(inj.injected, true);
assert.deepEqual(inj.args, ['-s', 'https://x', '-w', CURL_META_FORMAT]);
assert.ok(
  CURL_META_FORMAT.startsWith('\\n\\n@@CURL_TOOL_META@@'),
  'format carries literal backslash-n sequences for curl to interpret',
);
assert.ok(
  CURL_META_FORMAT.includes('%{http_code}') &&
    CURL_META_FORMAT.includes('%{time_namelookup}') &&
    CURL_META_FORMAT.includes('%{time_connect}') &&
    CURL_META_FORMAT.includes('%{time_appconnect}') &&
    CURL_META_FORMAT.includes('%{time_starttransfer}') &&
    CURL_META_FORMAT.includes('%{time_total}') &&
    CURL_META_FORMAT.includes('"%{remote_ip}"'),
  'format covers every meta field',
);

// 关闭时原样返回（拷贝，不改输入 argv）：
const off = injectStatsArgs(['-s', 'https://x'], { stats: false });
assert.equal(off.injected, false);
assert.deepEqual(off.args, ['-s', 'https://x']);
const srcArgs = ['-s'];
injectStatsArgs(srcArgs, { stats: true });
assert.deepEqual(srcArgs, ['-s'], 'input argv is never mutated');

// ── 已自带 -w 不注入（curl 的 -w 只认最后一次，追加会覆盖用户的格式）──
for (const args of [
  ['-w', '%{http_code}'],
  ['-w', ''],
  ['--write-out', '%{time_total}'],
  ['--write-out=%{http_code}'],
  ['-w%{http_code}'], // 短选项粘值
  ['-s', '--write-out', '%{http_code}', 'https://x'],
]) {
  assert.ok(hasUserWriteOut(args), `hasUserWriteOut should detect ${JSON.stringify(args)}`);
  const r = injectStatsArgs(args, { stats: true });
  assert.equal(r.injected, false, `no injection when user passed -w: ${JSON.stringify(args)}`);
  assert.deepEqual(r.args, args);
}
for (const args of [[], ['-s'], ['-v', 'https://x'], ['--verbose'], ['--write'], ['-sw']]) {
  assert.ok(!hasUserWriteOut(args), `hasUserWriteOut should be false for ${JSON.stringify(args)}`);
}

// ── outputFormat: -sS 静音注入（第三轮增强）──
// 管道捕获下 curl 的进度表（`% Total % Received …`）每秒写一张、全堆
// stderr，工具无流式输出、进度行零信息价值 —— 默认给 argv 末尾直加
// ['-s','-S']（-s 关进度表、-S 保留真实错误）。注入不可见原则同 -w：
// 只改发给 process:exec 的 argv，展示/历史/复制/另存一律用户原文。
const injSilent = injectSilentArgs(['-v', 'https://x'], { silentProgress: true });
assert.equal(injSilent.injected, true);
assert.deepEqual(injSilent.args, ['-v', 'https://x', '-s', '-S']);

// 开关关闭：原样返回（拷贝，不改输入 argv —— 纯函数硬约束）：
const silentOff = injectSilentArgs(['-v', 'https://x'], { silentProgress: false });
assert.equal(silentOff.injected, false);
assert.deepEqual(silentOff.args, ['-v', 'https://x']);
const silentSrc = ['-v'];
injectSilentArgs(silentSrc, { silentProgress: true });
assert.deepEqual(silentSrc, ['-v'], 'input argv is never mutated');

// ── 用户已静音则跳过（尊重用户对 stderr 的显式选择，绝不重复注入）──
for (const args of [
  ['-s', 'https://x'],
  ['-s'],
  ['-sSL', 'https://x'], // 短旗标簇里藏 s（curl 短旗可粘簇）
  ['-sS', 'https://x'],
  ['-vs', 'https://x'],
  ['-sw', '%{http_code}', 'https://x'], // -s 藏在簇里：已静音（但 hasUserWriteOut 看不见 w，统计照注入 —— 各自独立）
  ['--silent', 'https://x'],
  ['--silent=1', 'https://x'], // = 前缀形式
  ['--no-progress-meter', 'https://x'], // -s 的现代长名
  ['--no-progress-meter=1', 'https://x'],
]) {
  assert.ok(hasUserSilent(args), `hasUserSilent should detect ${JSON.stringify(args)}`);
  const r = injectSilentArgs(args, { silentProgress: true });
  assert.equal(r.injected, false, `no injection when user is already silent: ${JSON.stringify(args)}`);
  assert.deepEqual(r.args, args);
}
// 未静音的常见形态照常注入：
for (const args of [
  [],
  ['-v', 'https://x'],
  ['-S', 'https://x'], // 大写 -S 只是「显示错误」，没关进度表
  ['--show-error', 'https://x'],
  ['-w', '%{http_code}'],
  ['https://x'],
  ['-'], // 单杠 = stdin，长度 1 不算旗标簇
  ['-X', 'POST', 'https://x'],
]) {
  assert.ok(!hasUserSilent(args), `hasUserSilent should be false for ${JSON.stringify(args)}`);
  const r = injectSilentArgs(args, { silentProgress: true });
  assert.equal(r.injected, true, `injects for ${JSON.stringify(args)}`);
  assert.deepEqual(r.args, [...args, '-s', '-S']);
}

// ── 已知局限（保守方向，可接受）：值 token 可能长得像静音旗标 ──
// 如 -d 的值恰好是 -s → 误判为已静音 → 跳过注入 → 进度噪音回来，
// 但绝不会注入出错误命令。方向保守，接受。
assert.ok(hasUserSilent(['-d', '-s', 'https://x']), 'value token that looks like -s is a known conservative false positive');
assert.equal(injectSilentArgs(['-d', '-s', 'https://x'], { silentProgress: true }).injected, false);

// ── 与统计注入叠加：两者正交、顺序无关 ──
// tool.ts 的实际顺序：先 stats 后 silent → 最终 argv 形如
// [...原, '-w', FMT, '-s', '-S']（curl 对两组旗标都认，顺序无关）。
const stacked = injectSilentArgs(injectStatsArgs(['https://x'], { stats: true }).args, { silentProgress: true });
assert.equal(stacked.injected, true);
assert.deepEqual(stacked.args, ['https://x', '-w', CURL_META_FORMAT, '-s', '-S']);
// 逆序叠加同样成立（正交性验证）：注入产物互不误判对方的旗标。
const stackedRev = injectStatsArgs(injectSilentArgs(['https://x'], { silentProgress: true }).args, { stats: true });
assert.deepEqual(stackedRev.args, ['https://x', '-s', '-S', '-w', CURL_META_FORMAT]);
// 任一开关关闭时另一注入不受影响（互不干扰）：
assert.deepEqual(
  injectSilentArgs(injectStatsArgs(['https://x'], { stats: false }).args, { silentProgress: true }).args,
  ['https://x', '-s', '-S'],
);
assert.deepEqual(
  injectStatsArgs(injectSilentArgs(['https://x'], { silentProgress: false }).args, { stats: true }).args,
  ['https://x', '-w', CURL_META_FORMAT],
);
// 双开时的互不误判（续）：统计注入的 '-w'/FMT 不合 hasUserSilent 的
// 旗标簇规则，静音注入不会把对方的产物当成用户自带的静音。
assert.ok(!hasUserSilent(['-w', CURL_META_FORMAT]));
assert.ok(!hasUserWriteOut(['-s', '-S']));

// ── outputFormat: 注入/剥离往返恒等 ──
// 模拟 curl 的真实写法（格式串已实测）：响应体之后紧跟标记行 + meta JSON。
function fakeCurlOutput(body, meta) {
  const json = `{"http_code":${meta.http_code},"time_namelookup":${meta.time_namelookup},"time_connect":${meta.time_connect},"time_appconnect":${meta.time_appconnect},"time_starttransfer":${meta.time_starttransfer},"time_total":${meta.time_total},"remote_ip":"${meta.remote_ip}"}`;
  return body + META_MARKER + json;
}
const meta200 = {
  http_code: 200, time_namelookup: 0.002395, time_connect: 0.257211,
  time_appconnect: 0.521583, time_starttransfer: 0.774834, time_total: 0.775492,
  remote_ip: '3.221.253.123',
};
const out200 = fakeCurlOutput('{"args":{},"headers":{}}', meta200);
const split200 = splitMeta(out200);
assert.equal(split200.stdout, '{"args":{},"headers":{}}', 'stripped stdout is the original body');
assert.deepEqual(
  split200.meta,
  {
    httpCode: 200, timeNamelookup: 0.002395, timeConnect: 0.257211,
    timeAppconnect: 0.521583, timeStarttransfer: 0.774834, timeTotal: 0.775492,
    remoteIp: '3.221.253.123',
  },
  'meta parses back into the normalized shape',
);
assert.equal(stripMeta(out200), split200.stdout, 'stripMeta/parseMeta agree with splitMeta');
assert.deepEqual(parseMeta(out200), split200.meta);
// 无标记 / 空输入：原样返回。
assert.equal(stripMeta('plain body'), 'plain body');
assert.equal(parseMeta('plain body'), null);
assert.equal(splitMeta('').stdout, '');
// 空响应体（-o /dev/null 或 HEAD）：只剩标记行 → 剥完是空串，meta 照常。
assert.equal(stripMeta(fakeCurlOutput('', meta200)), '');
assert.ok(parseMeta(fakeCurlOutput('', meta200)));

// ── outputFormat: 000 场景（未连通）──
// curl 写 http_code:000 —— 前导零不是合法 JSON，逐字段扫描兜底。
assert.throws(() => JSON.parse('{"http_code":000}'), 'leading-zero JSON is genuinely invalid');
const out000 =
  '{"body":false}' +
  META_MARKER +
  '{"http_code":000,"time_namelookup":0.000000,"time_connect":0.000000,"time_appconnect":0.000000,"time_starttransfer":0.000000,"time_total":3.005233,"remote_ip":""}';
const split000 = splitMeta(out000);
assert.equal(split000.stdout, '{"body":false}');
assert.equal(split000.meta.httpCode, 0, '000 parses as 0 (no response)');
assert.equal(split000.meta.timeTotal, 3.005233);
assert.equal(split000.meta.remoteIp, '');
assert.equal(split000.meta.timeAppconnect, 0, 'plain-HTTP/failed TLS is 0');

// ── outputFormat: 标记在响应体中部不误剥 ──
// A：响应体自带标记但后面跟的不是 meta → 不是我们的，不动。
const midBody = 'A' + META_MARKER + 'B';
assert.equal(stripMeta(midBody), midBody, 'marker followed by non-meta stays');
assert.equal(parseMeta(midBody), null);
// B：注入场景，响应体中部自带标记 + 我们真正的尾部标记 → lastIndexOf
//    取最后一次（我们的），中部的完整保留。
const withBoth = 'A' + META_MARKER + 'B' + fakeCurlOutput('', meta200);
const splitBoth = splitMeta(withBoth);
assert.equal(splitBoth.stdout, 'A' + META_MARKER + 'B', 'mid-body marker survives when ours is at the end');
assert.ok(splitBoth.meta);
// C：尾部有标记但 meta 缺字段 → 不剥（形状校验失败）。
const partial = 'body' + META_MARKER + '{"http_code":200}';
assert.equal(stripMeta(partial), partial, 'incomplete meta shape is not ours');
// D：尾部有标记但完全不是 JSON → 不剥。
const junk = 'body' + META_MARKER + 'trailing junk';
assert.equal(stripMeta(junk), junk);

// ── outputFormat: 美化 JSON 探测 ──
// 对象/数组 → 2 空格缩进；非 JSON / 标量 / 超长 / 美化后超长 → null。
const body200 = '{"args":{},"headers":{"Accept":"*/*"},"n":1.5,"b":false,"z":null,"arr":[1,2]}';
const pretty = detectPrettyJson(body200, 1_000_000);
assert.equal(pretty, JSON.stringify(JSON.parse(body200), null, 2), 'pretty is a 2-space re-serialization');
assert.ok(pretty.includes('"headers": {'), '2-space indent applied');
assert.equal(detectPrettyJson('not json', 1000), null);
assert.equal(
  detectPrettyJson('  {"a":1}  ', 1000),
  JSON.stringify({ a: 1 }, null, 2),
  'leading/trailing whitespace is trimmed before probing',
);
assert.equal(detectPrettyJson('42', 1000), null, 'scalar bodies are not prettified');
assert.equal(detectPrettyJson('"str"', 1000), null);
assert.equal(detectPrettyJson('null', 1000), null);
assert.equal(detectPrettyJson('true', 1000), null);
assert.equal(detectPrettyJson('{}', 1000), '{}');
assert.equal(detectPrettyJson('[]', 1000), '[]');
assert.equal(detectPrettyJson('{"a":1}', 5), null, 'over-limit body is not probed');
// 下面这条 stdout 本身在限内（7 字符 ≤ 10），但美化结果（12 字符）超限 ——
// 确保被覆盖的是「美化结果超限」分支而不是前面的「原文超限」分支。
assert.equal(
  detectPrettyJson('{"a":1}', 10),
  null,
  'pretty result over the limit (stdout itself under it) degrades to the raw view',
);
assert.equal(
  detectPrettyJson('{"a":"' + 'x'.repeat(100) + '"}', 50),
  null,
  'pretty result over the limit degrades to the raw view',
);

// ── outputFormat: 着色零丢失往返（复用 highlight 的 stripSpans/反转义规则）──
const colorRoundTrip = [
  pretty,
  detectPrettyJson('{"nested":{"deep":[true,false,null,0,-1.5e3,"s"]}}', 1000),
  detectPrettyJson('{"esc":"<script> & \\"quotes\\" 和 🚀"}', 1000),
  detectPrettyJson('[1, 2.5, -3, "str", true, false, null]', 1000),
  detectPrettyJson('{"a":"\\u00e9"}', 1000),
  '{}',
  '[]',
  '{"a":1}',
  '[{"k":"v"},2]',
  'null-ish', // 非法输入 —— 退化为纯转义文本，不丢字符
  '{ broken json ]',
  '"unterminated',
  '{"a": "尾部代理对 🚀"}',
];
for (const src of colorRoundTrip) {
  if (src === null) continue;
  const html = colorizePrettyJson(src);
  assert.equal(
    stripSpans(html),
    src,
    `colorizePrettyJson round-trip lost chars for ${JSON.stringify(src)}`,
  );
  assert.ok(!html.includes('undefined'), 'never leaks undefined');
}

// 分类：键 tok-json-key、字符串值 tok-str、数字/布尔/null tok-json-num。
const kv = colorizePrettyJson(detectPrettyJson('{"k":"v"}', 100));
assert.ok(kv.includes('<span class="tok-json-key">"k"</span>'), 'key span');
assert.ok(kv.includes('<span class="tok-str">"v"</span>'), 'string value span');
const nb = colorizePrettyJson(detectPrettyJson('{"a":true,"b":false,"c":null,"d":1.5,"e":-3}', 100));
for (const lit of ['true', 'false', 'null', '1.5', '-3']) {
  assert.ok(
    nb.includes(`<span class="tok-json-num">${lit}</span>`),
    `${lit} is tok-json-num`,
  );
}
// 转义：着色产物里绝不能出现裸 <script>。
const escHtml2 = colorizePrettyJson(detectPrettyJson('{"h":"<script> & </script>"}', 1000));
assert.ok(escHtml2.includes('&lt;script&gt;'), '< and > are escaped');
assert.ok(escHtml2.includes('&amp;'), '& is escaped');
assert.ok(!/<script/.test(escHtml2), 'no raw <script in colored output');

// ── dist shape ──
// Paths are module-relative (import.meta.url) so `node check.mjs` works from
// any CWD, matching the ./dist/tokenizer.js import above.
const here = (p) => new URL(p, import.meta.url);
const manifest = JSON.parse(await readFile(here('manifest.json'), 'utf8'));
// 宿主两侧（JS ID_RE / Rust is_kebab_case）都要求至少一个连字符 ——
// 安装时 validate_manifest 先跑，不合法的 id 会让扩展根本装不上。
assert.match(manifest.id, /^[a-z0-9]+(-[a-z0-9]+)+$/, 'manifest id must be kebab-case (host ID_RE)');
assert.equal(manifest.id, 'curl-tool');
assert.equal(manifest.tier, 'trusted', 'exec is trusted-tier only');
assert.deepEqual(manifest.permissions.exec.programs, ['curl'], 'exec whitelist is exactly curl');
assert.equal(manifest.permissions.window, false, 'curl never opens windows itself (least privilege)');
const tool = manifest.contributes.tools[0];
assert.equal(tool.id, 'curl');
assert.equal(tool.entry, 'index.html');
assert.equal(tool.window, true);

const distManifest = JSON.parse(await readFile(here('dist/manifest.json'), 'utf8'));
assert.equal(distManifest.main, 'index.js', 'dist manifest main is rewritten for direct install');

for (const f of ['dist/index.js', 'dist/tool.js', 'dist/tokenizer.js', 'dist/highlight.js', 'dist/outputFormat.js', 'dist/index.html']) {
  await readFile(here(f)); // throws if missing
}

// 高亮层结构必须在打包产物里（overlay 编辑器对齐的硬约束）。minifier
// 会重命名标识符，所以用能存活下来的字符串字面量断言：元素 id 与
// token 类名。
const toolJs = await readFile(here('dist/tool.js'), 'utf8');
assert.ok(toolJs.includes('cmdHl') && toolJs.includes('cmdCode'), 'tool.js wires the highlight layer');
assert.ok(toolJs.includes('tok-kw') && toolJs.includes('tok-json-key'), 'tool.js bundles the highlighter');
// 二轮增强：统计/美化/取消的接线同样靠字符串字面量断言（元素 id、RPC
// 方法名、存储键、标记常量都在 minifier 存活面里）。
assert.ok(
  toolJs.includes('httpBadge') && toolJs.includes('chips') && toolJs.includes('viewToggle') && toolJs.includes('vtPretty') && toolJs.includes('statsBtn') && toolJs.includes('histFilter'),
  'tool.js wires the stats/pretty/filter UI',
);
assert.ok(toolJs.includes('process:exec-cancel'), 'tool.js wires the cancel RPC');
assert.ok(toolJs.includes('curl:prefs') && toolJs.includes('curl:history'), 'tool.js persists prefs and history');
assert.ok(toolJs.includes('@@CURL_TOOL_META@@'), 'tool.js bundles outputFormat (marker constant)');
// 三轮增强：静音开关的接线同样靠字符串字面量断言 —— 元素 id 在
// getElementById 的参数里存活；注入的旗标对（esbuild minify 把引号统一
// 成双引号）在打包进 IIFE 的 injectSilentArgs 体内存活。
assert.ok(toolJs.includes('silentBtn'), 'tool.js wires the silent-progress toggle');
assert.ok(toolJs.includes('"-s","-S"'), 'tool.js bundles injectSilentArgs (the -sS flag pair)');

console.log(`✓ curl tokenizer + highlight + outputFormat checks passed (${tokenizeCurl('curl https://x').args.length} arg for the smoke case)`);
