// curl 工具弹窗的响应体后处理 —— 全部纯函数，check.mjs 直接导入
// dist/outputFormat.js 断言（build.mjs 第 5 个 esbuild 入口）。
//
// 三条管线：
//  1. `-w` 统计注入/剥离 —— injectStatsArgs 把 CURL_META_FORMAT 追加到
//     argv（仅当用户没自带 -w/--write-out），splitMeta 把 curl 写进
//     stdout 尾部的标记行剥回来。标记取「最后一次出现」且尾部必须能解析
//     回完整的 meta 形状 —— 服务端把标记回显在响应体中部时不会被误剥。
//  2. 美化 JSON 探测 + 着色 —— detectPrettyJson 把剥完统计的 stdout 解析
//     成对象/数组并以 2 空格缩进重序列化（≤1MB 才探测），colorizePrettyJson
//     把该文本转成 tok-json-key/tok-str/tok-json-num span（与 highlight.ts
//     同一套类名，输出经 escapeHtml）。两者都是零丢失：check.mjs 把
//     span 标记往还原回源文本。
//  3. `-sS` 静音注入 —— injectSilentArgs 在用户没自带静音旗标时给 argv
//     末尾追加 `-s -S`：管道捕获下 curl 的进度表（`% Total % Received …`）
//     每秒写一张、全堆在 stderr，`-s` 关表、`-S` 保留真实错误。与统计
//     注入正交（各自判断、各自追加，顺序无关）；`-sS` 不写 stdout，
//     无需任何剥离。

/** curl 写到 stdout 尾部的统计标记行（见 CURL_META_FORMAT）。 */
export const META_MARKER = '\n\n@@CURL_TOOL_META@@';

/** 统计注入时追加到 argv 的 `-w` 格式串。curl 会解释 `-w` 格式里的 `\n`，
 *  所以 argv 里携带的是字面反斜杠-n 序列。`%{http_code}` 无响应时写作
 *  `000` —— 前导零不是合法 JSON，parseMetaText 走逐字段扫描兜底。
 *  time_* 是 curl 的累计秒（namelookup ≤ connect ≤ appconnect ≤
 *  starttransfer ≤ total）。 */
export const CURL_META_FORMAT =
  '\\n\\n@@CURL_TOOL_META@@{"http_code":%{http_code},"time_namelookup":%{time_namelookup},"time_connect":%{time_connect},"time_appconnect":%{time_appconnect},"time_starttransfer":%{time_starttransfer},"time_total":%{time_total},"remote_ip":"%{remote_ip}"}';

/** 解析后的 `-w` 统计（时间均为 curl 的累计秒）。 */
export interface CurlMeta {
  /** 0 = 无响应（curl 写 `000`）。 */
  readonly httpCode: number;
  readonly timeNamelookup: number;
  readonly timeConnect: number;
  /** TLS 握手完成 —— 纯 HTTP 时为 0。 */
  readonly timeAppconnect: number;
  /** 首字节（TTFB）。 */
  readonly timeStarttransfer: number;
  readonly timeTotal: number;
  readonly remoteIp: string;
}

/** 统计注入开关（tool.ts 的 curl:prefs 之一）。 */
export interface StatsPrefs {
  stats: boolean;
}

/**
 * 把标记后的 meta 文本解析回 CurlMeta。字段全齐才有效（用于确认「这个
 * 标记确实是我们注入的那条」）—— 缺任一字段返回 null。
 * 不用 JSON.parse 一步到位：http_code 无响应时 curl 写 `000`，前导零在
 * JSON 规范里非法；逐字段正则扫描对合法/非法数字字面量都能工作，
 * remote_ip 是引号包裹的纯 IP 文本，不存在转义。
 */
export function parseMetaText(text: string): CurlMeta | null {
  const num = (name: string): number | null => {
    const m = text.match(`"${name}"\\s*:\\s*(-?[0-9]+(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)`);
    return m ? Number(m[1]) : null;
  };
  const str = (name: string): string | null => {
    const m = text.match(`"${name}"\\s*:\\s*"([^"\\\\]*)"`);
    return m ? m[1] : null;
  };
  const httpCode = num('http_code');
  const timeNamelookup = num('time_namelookup');
  const timeConnect = num('time_connect');
  const timeAppconnect = num('time_appconnect');
  const timeStarttransfer = num('time_starttransfer');
  const timeTotal = num('time_total');
  const remoteIp = str('remote_ip');
  if (
    httpCode === null || timeNamelookup === null || timeConnect === null ||
    timeAppconnect === null || timeStarttransfer === null || timeTotal === null ||
    remoteIp === null
  ) {
    return null;
  }
  if (!Number.isFinite(httpCode) || !Number.isFinite(timeNamelookup) ||
    !Number.isFinite(timeConnect) || !Number.isFinite(timeAppconnect) ||
    !Number.isFinite(timeStarttransfer) || !Number.isFinite(timeTotal)) {
    return null;
  }
  return { httpCode, timeNamelookup, timeConnect, timeAppconnect, timeStarttransfer, timeTotal, remoteIp };
}

export interface MetaSplit {
  /** 剥掉统计标记后的 stdout（未剥则原样返回）。 */
  stdout: string;
  /** 解析出的统计；无有效标记时为 null。 */
  meta: CurlMeta | null;
}

/**
 * 从捕获的 stdout 上剥掉注入的 `-w` 统计尾。取标记的最后一次出现
 * （我们注入的必在末尾，响应体自带的同款标记在中部时最后一次仍是
 * 我们的），且只有当尾部能 parseMetaText 回完整 meta 形状才真正剥
 * —— 只出现一个「标记但后面不是 meta」的场景按响应体原样保留。
 */
export function splitMeta(stdout: string): MetaSplit {
  const idx = stdout.lastIndexOf(META_MARKER);
  if (idx < 0) return { stdout, meta: null };
  const meta = parseMetaText(stdout.slice(idx + META_MARKER.length));
  if (meta === null) return { stdout, meta: null };
  return { stdout: stdout.slice(0, idx), meta };
}

/** splitMeta 的便捷封装：只取剥完的 stdout。 */
export function stripMeta(stdout: string): string {
  return splitMeta(stdout).stdout;
}

/** splitMeta 的便捷封装：只取统计（无则 null）。 */
export function parseMeta(stdout: string): CurlMeta | null {
  return splitMeta(stdout).meta;
}

/**
 * argv 是否已带用户自己的 write-out 格式 —— 此时绝不追加我们的
 * （curl 的 `-w` 只认最后一次，追加会覆盖用户格式）。覆盖
 * `-w FMT`、`-wFMT`（短选项粘值）、`--write-out FMT`、`--write-out=FMT`。
 */
export function hasUserWriteOut(args: readonly string[]): boolean {
  return args.some((a) =>
    a === '-w' ||
    (a.startsWith('-w') && a.length > 2) ||
    a.startsWith('--write-out'),
  );
}

/** 注入结果：argv（总是拷贝）与是否真的注入了统计格式。 */
export interface InjectStatsResult {
  readonly args: string[];
  readonly injected: boolean;
}

/** 统计开启且用户没自带 -w 时，把 CURL_META_FORMAT 追加到 argv 末尾。 */
export function injectStatsArgs(args: readonly string[], prefs: StatsPrefs): InjectStatsResult {
  if (!prefs.stats || hasUserWriteOut(args)) return { args: [...args], injected: false };
  return { args: [...args, '-w', CURL_META_FORMAT], injected: true };
}

// ── -sS 静音注入（第三轮增强）──

/** 静音进度表开关（tool.ts 的 curl:prefs 之一）。 */
export interface SilentPrefs {
  silentProgress: boolean;
}

/**
 * argv 是否已被用户自己静音 —— 此时跳过注入（重复 -sS 本身无害，但
 * 没必要，且尊重用户对 stderr 的显式选择）。token 级检测，覆盖：
 *  - `-s` / `--silent`（含 `=` 前缀形式）
 *  - `--no-progress-meter`（`-s` 的现代长名，含 `=` 前缀形式）
 *  - 短旗标簇含 `s`：token 以 `-` 开头、不以 `--` 开头、长度 > 1 且含
 *    `s`（`-sSL` / `-sS` / `-vs` / `-sw …` —— curl 短旗标可粘簇）
 *
 * 已知局限（与 hasUserWriteOut 同量级，可接受）：值 token 可能误判 ——
 * 如 `-d` 的值恰好长得像 `-s`、或某个以 `-` 开头的裸值含 `s`。误判
 * 方向是「视为已静音 → 跳过注入 → 进度表噪音回来」，绝不会注入出
 * 错误命令，保守安全。需要核对 curl 原始 stderr 时可关掉静音开关。
 */
export function hasUserSilent(args: readonly string[]): boolean {
  return args.some((a) =>
    a === '-s' ||
    a === '--silent' || a.startsWith('--silent=') ||
    a === '--no-progress-meter' || a.startsWith('--no-progress-meter=') ||
    (a.length > 1 && a.startsWith('-') && !a.startsWith('--') && a.includes('s')),
  );
}

/** 静音注入结果：argv（总是拷贝）与是否真的注入了 `-sS`。 */
export interface InjectSilentResult {
  readonly args: string[];
  readonly injected: boolean;
}

/**
 * 静音开启且用户没自带静音旗标时，把 `-s -S` 追加到 argv 末尾：`-s` 关
 * 进度表（TTY 下靠 \r 原地刷新的那张 `% Total % Received …` 表，管道
 * 捕获时每秒一张全堆在 stderr），`-S` 保留真实错误 —— stderr 只剩
 * curl 的真实诊断。与统计注入（injectStatsArgs）正交：两者独立判断、
 * 各自追加，顺序无关（curl 对两者都认）；`-sS` 不写 stdout，无需任何
 * 剥离逻辑。纯函数，不改原数组。
 */
export function injectSilentArgs(args: readonly string[], prefs: SilentPrefs): InjectSilentResult {
  if (!prefs.silentProgress || hasUserSilent(args)) return { args: [...args], injected: false };
  return { args: [...args, '-s', '-S'], injected: true };
}

// ── 美化 JSON ──

/**
 * 把（已剥统计的）stdout 当 JSON 探测：对象/数组才美化（标量美化后与
 * 原文一致，无意义），成功则以 2 空格缩进重序列化。返回 null 的情形：
 * 非 JSON、超长（> maxChars，等同显示截断场景不探测）、或美化结果本身
 * 超 maxChars（退化为原文视图）。
 */
export function detectPrettyJson(stdout: string, maxChars: number): string | null {
  if (stdout.length > maxChars) return null;
  const trimmed = stdout.trim();
  const first = trimmed[0];
  if (first !== '{' && first !== '[') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  let pretty: string;
  try {
    pretty = JSON.stringify(parsed, null, 2);
  } catch {
    return null;
  }
  if (pretty.length > maxChars) return null;
  return pretty;
}

// ── 着色（与 highlight.ts 同一套 tok-json-* / tok-str 类名与转义规则）──

function escapeHtml(text: string): string {
  return text.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
}

const KEY_CLASS = 'tok-json-key';
const NUM_CLASS = 'tok-json-num';
const STR_CLASS = 'tok-str';

function isDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

/** 数字字面量的续字符（数字 . e E + -）。 */
function isNumCont(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || c === 46 /* . */ || c === 43 /* + */ || c === 45 /* - */ || c === 69 /* E */ || c === 101 /* e */;
}

/** 词字（A-Za-z0-9_$）：判断 true/false/null 后面是不是词边界。 */
function isWordChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36;
}

function isWordEndOk(pretty: string, end: number): boolean {
  return end >= pretty.length || !isWordChar(pretty[end]);
}

/**
 * 把美化后的 JSON 文本着色成 span 标记（类名同 highlight.ts：键
 * tok-json-key、字符串值 tok-str、数字/布尔/null tok-json-num，标点
 * 不着色）。零丢失：每个分支消费多少就原样（转义后）输出多少，
 * check.mjs 把标记还原回源文本来验证。面向 detectPrettyJson 的产物
 * （合法 JSON），但任意文本也只会退化为纯转义文本，不丢字符。
 */
export function colorizePrettyJson(pretty: string): string {
  let out = '';
  let plain = '';
  const flush = (): void => {
    if (plain !== '') {
      out += escapeHtml(plain);
      plain = '';
    }
  };
  const span = (cls: string, text: string): void => {
    flush();
    out += `<span class="${cls}">${escapeHtml(text)}</span>`;
  };
  let i = 0;
  const n = pretty.length;
  while (i < n) {
    const c = pretty[i];
    if (c === '"') {
      // 字符串（含 \" 转义）。扫完后前瞻：跨过空白若是冒号 → 键。
      let j = i + 1;
      while (j < n) {
        if (pretty[j] === '\\') { j += 2; continue; }
        if (pretty[j] === '"') { j += 1; break; }
        j += 1;
      }
      const end = Math.min(j, n);
      let k = end;
      while (k < n && (pretty[k] === ' ' || pretty[k] === '\t' || pretty[k] === '\r' || pretty[k] === '\n')) k += 1;
      span(k < n && pretty[k] === ':' ? KEY_CLASS : STR_CLASS, pretty.slice(i, end));
      i = end;
      continue;
    }
    if (isDigit(c) || (c === '-' && i + 1 < n && isDigit(pretty[i + 1]))) {
      let j = i + 1;
      while (j < n && isNumCont(pretty[j])) j += 1;
      span(NUM_CLASS, pretty.slice(i, j));
      i = j;
      continue;
    }
    if (c === 't' && pretty.startsWith('true', i) && isWordEndOk(pretty, i + 4)) {
      span(NUM_CLASS, pretty.slice(i, i + 4));
      i += 4;
      continue;
    }
    if (c === 'f' && pretty.startsWith('false', i) && isWordEndOk(pretty, i + 5)) {
      span(NUM_CLASS, pretty.slice(i, i + 5));
      i += 5;
      continue;
    }
    if (c === 'n' && pretty.startsWith('null', i) && isWordEndOk(pretty, i + 4)) {
      span(NUM_CLASS, pretty.slice(i, i + 4));
      i += 4;
      continue;
    }
    plain += c;
    i += 1;
  }
  flush();
  return out;
}
