/**
 * curl 命令分词器 —— 纯函数，无 DOM / 无 shell。
 *
 * 工具弹窗把用户输入的命令行拆成 `args[]` 交给宿主的 `process:exec` RPC；
 * Rust 侧用 std::process::Command 分离参数执行，中间没有 shell。因此这里
 * 只做「shell 兼容」的分词（空白切分 / 引号 / 转义 / 续行），并把依赖
 * shell 行为的语法明确拒绝 —— 提示用户改写，而不是悄悄改变语义后把一个
 * 字面量 `|` 之类发给 curl。
 *
 * 安全规则（check.mjs 逐条覆盖）：
 * - 引号外的 `|` `&` `&&` `;` `>` `<` `` ` `` → 拒绝（没有 shell 去执行它们；
 *   原样传给 curl 是无声的语义改变）。引号内/被转义的符号按字面传递。
 * - 引号外或双引号内的 `$` 后跟「可展开」字符（字母/数字/`_`/`{`/`(`/`!`/
 *   `?`/`@`/`*`/`#`/`$`/`-`）→ 拒绝：bash 在这两种上下文里都会展开，
 *   而这里不会展开，原样传给 curl 几乎必然不是用户想要的。单引号内的
 *   `$` 永远是字面值，放行。$'…' ANSI-C 引号按 bash 语义解释（见
 *   parseAnsiCQuote）；双引号内的 `$'` 是字面值（bash 同样不展开）。
 * - $'…' ANSI-C 引号：解释反斜杠转义（\n \t \xHH \nnn \uHHHH \cX…），
 *   `\xNN`/`\nnn` 是原始字节，与字面字符拼接后按 UTF-8 解码（Chrome
 *   「Copy as cURL」用 `\xNN` 表示非 ASCII 的 UTF-8 字节序列）。未识别的
 *   转义与反斜杠换行按字面保留（bash 同样如此）。
 * - 换行后再有内容 → 拒绝（多命令一次输入）。行尾 `\` 续行放行；
 *   命令末尾的空白（含换行）放行。
 * - 首 token 必须是 `curl` 或以 `/curl` 结尾的绝对路径。执行时统一用
 *   声明的程序名 `curl`（manifest 的 permissions.exec.programs 按字符串
 *   精确匹配；`/usr/bin/curl` 由宿主经 PATH 解析，无需也不应声明全路径）。
 * - 便捷路径：输入只有一个裸 URL（http/https 开头、无空白）时自动补
 *   `curl`，等价于 `curl <url>`。
 */

export type TokenizeResult =
  | { ok: true; args: string[] }
  | { ok: false; error: string };

/** 首 token 允许的形态：`curl`，或以 `/curl` 结尾的绝对路径。 */
function isCurlProgram(token: string): boolean {
  return token === 'curl' || (token.startsWith('/') && token.endsWith('/curl'));
}

/** `$` 后跟这些字符时，bash 会做变量/命令展开（$VAR ${} $() $! $? $@ $* $# $$ $- $0-9）。
 * 这里不展开，所以拒绝。（$'…' ANSI-C 引号另行支持，见 parseAnsiCQuote；
 * 双引号内的 $' 是字面值。） */
function isExpansionStart(ch: string): boolean {
  if (ch >= 'a' && ch <= 'z') return true;
  if (ch >= 'A' && ch <= 'Z') return true;
  if (ch >= '0' && ch <= '9') return true;
  return '_{(!?@*#$-'.includes(ch);
}

function varError(next: string): string {
  if (next === '(') {
    return '不支持命令替换（$(…)）：命令不经 shell 执行、不会展开。请直接写出实际内容';
  }
  const shown = next === '{' ? '${…}' : '$…';
  return `检测到变量展开（${shown}）：命令不经 shell 执行，$ 不会被展开。请直接写出实际值，或放进单引号原样传递`;
}

function shellOpError(op: string): string {
  return `不支持 shell 管道/重定向（发现 "${op}"）：工具直接运行 curl，不经过 shell。请拆开命令，或把该符号放进引号/用反斜杠转义后再试`;
}

// ── $'…' ANSI-C 引号（bash 语义）──

/** \a → 0x07 … 这些转义字符直接映射到单个字节（bash ANSI-C 转义表）。 */
const ANSI_C_SIMPLE: Record<string, number> = {
  a: 0x07, b: 0x08, e: 0x1b, E: 0x1b, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b,
  '\\': 0x5c, "'": 0x27, '"': 0x22, '?': 0x3f,
};

function isHexDigit(ch: string): boolean {
  return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
}

function hexDigitValue(ch: string): number {
  const v = ch.charCodeAt(0);
  if (v <= 0x39) return v - 0x30; // '0'-'9'
  if (v >= 0x61) return v - 0x57; // 'a'-'f'
  return v - 0x37; // 'A'-'F'
}

const ansiCEncoder = new TextEncoder();
/** 模块内共享的非流式 TextDecoder：decode() 每次调用自包含，无残留状态。 */
const ansiCDecoder = new TextDecoder();

/** 把字面字符的 UTF-8 字节追加到 bytes（按码点处理，非 BMP 字符不拆代理对）。 */
function appendCharCodePoint(bytes: number[], cp: number): void {
  if (cp < 0x80) {
    bytes.push(cp);
    return;
  }
  for (const b of ansiCEncoder.encode(String.fromCodePoint(cp))) bytes.push(b);
}

/**
 * 解析 $'…' 的内容（start 指向开引号之后），返回拼接结果与右引号后的下标。
 *
 * bash 语义：
 * - 识别的转义：\a \b \e \E \f \n \r \t \v \\ \' \" \? ，
 *   \nnn（1–3 位八进制）、\xHH（1–2 位十六进制）、\uHHHH / \UHHHHHHHH
 *   （Unicode 码点，bash ≥ 4.2）、\cX（控制字符）。
 * - \xNN / \nnn 是**原始字节**，与字面字符的 UTF-8 字节拼接后整体按
 *   UTF-8 解码（Chrome「Copy as cURL」用 \xNN 表示非 ASCII 的 UTF-8
 *   字节序列，如 café = \xc3\xa9）。无效字节序列容错为 U+FFFD。
 * - 未识别的转义（如 \z）与反斜杠+换行按字面保留（bash 不把它们当续行）。
 */
function parseAnsiCQuote(
  input: string,
  start: number,
): { text: string; next: number } | { error: string } {
  const n = input.length;
  const bytes: number[] = [];
  let i = start;
  while (i < n) {
    const c = input[i];
    if (c === "'") return { text: ansiCDecoder.decode(new Uint8Array(bytes)), next: i + 1 };
    if (c === '\\') {
      const e = input[i + 1];
      if (e === undefined) break; // 末尾悬挂反斜杠 → 走未闭合报错
      const simple = ANSI_C_SIMPLE[e];
      if (simple !== undefined) {
        bytes.push(simple);
        i += 2;
        continue;
      }
      if (e >= '0' && e <= '7') {
        // \nnn：1–3 位八进制原始字节。
        let v = 0;
        let j = i + 1;
        while (j < n && j <= i + 3 && input[j] >= '0' && input[j] <= '7') {
          v = v * 8 + (input.charCodeAt(j) - 0x30);
          j++;
        }
        bytes.push(v & 0xff);
        i = j;
        continue;
      }
      if (e === 'x' || e === 'u' || e === 'U') {
        // \xHH（1–2 位）/ \uHHHH（1–4 位）/ \UHHHHHHHH（1–8 位）十六进制。
        const maxDigits = e === 'x' ? 2 : e === 'u' ? 4 : 8;
        let v = 0;
        let j = i + 2;
        let digits = 0;
        while (j < n && digits < maxDigits && isHexDigit(input[j])) {
          v = v * 16 + hexDigitValue(input[j]);
          j++;
          digits++;
        }
        if (digits > 0) {
          if (e === 'x') {
            bytes.push(v); // \xNN：原始字节
          } else {
            const cp = v <= 0x10ffff ? v : 0xfffd; // 越界码点容错
            appendCharCodePoint(bytes, cp);
          }
          i = j;
          continue;
        }
        // 无十六进制位（如 \xq）：bash 按未识别转义处理 → 保留字面。
      }
      if (e === 'c') {
        // \cX → Ctrl-X（X 取大写后低 5 位；@…~ 范围内有效）。
        const x = input[i + 2];
        if (x !== undefined && x >= '@' && x <= '~') {
          bytes.push(x.toUpperCase().charCodeAt(0) & 0x1f);
          i += 3;
          continue;
        }
      }
      // 未识别的转义（如 \z）：bash 保留反斜杠与原字符。
      bytes.push(0x5c);
      appendCharCodePoint(bytes, input.codePointAt(i + 1) as number);
      i += input.codePointAt(i + 1)! > 0xffff ? 3 : 2;
      continue;
    }
    // 字面字符：按码点追加 UTF-8 字节（非 BMP 字符占两个 code unit）。
    const cp = input.codePointAt(i) as number;
    appendCharCodePoint(bytes, cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return { error: "ANSI-C 引号（$'…'）未闭合" };
}

export function tokenizeCurl(input: string): TokenizeResult {
  const trimmed = input.trim();

  // 便捷路径：整个输入就是一个裸 URL —— 自动补 curl。
  if (/^https?:\/\//.test(trimmed) && !/\s/.test(trimmed)) {
    return { ok: true, args: [trimmed] };
  }

  const tokens: string[] = [];
  let cur = '';
  let started = false; // 当前 token 是否已开始（区分 空白 与 引号空串 ''）
  const push = (): void => {
    if (started) {
      tokens.push(cur);
      cur = '';
      started = false;
    }
  };

  const n = input.length;
  let i = 0;
  while (i < n) {
    const c = input[i];

    // ── 空白 → token 边界（多行粘贴自然支持，见下方换行的多命令检查）──
    if (c === ' ' || c === '\t' || c === '\r') {
      push();
      i++;
      continue;
    }
    if (c === '\n') {
      // 引号外的裸换行在 bash 里是命令分隔符。向后看：跳过空白后若还有
      // 内容 → 这是多条命令一次输入；到头了 → 只是命令末尾的换行。
      let j = i + 1;
      while (j < n && (input[j] === ' ' || input[j] === '\t' || input[j] === '\r' || input[j] === '\n')) j++;
      if (j < n) {
        return { ok: false, error: '不支持一次输入多条命令（检测到换行分隔）：请逐条运行；多行命令请用行尾 \\ 续行' };
      }
      push();
      i++;
      continue;
    }

    // ── 反斜杠（引号外）：行尾续行，或转义任意单字符 ──
    if (c === '\\') {
      const next = input[i + 1];
      if (next === undefined) {
        return { ok: false, error: '命令以反斜杠（\\）结尾：续行需要换行，或补上被转义的字符' };
      }
      if (next === '\n') { i += 2; continue; } // 续行：吞掉换行，token 不中断
      if (next === '\r') {
        i += input[i + 2] === '\n' ? 3 : 2; // \r / \r\n 同样按续行处理
        continue;
      }
      cur += next; // \x → 字面 x（\| \" \< … 转义后按普通字符传递）
      started = true;
      i += 2;
      continue;
    }

    // ── 单引号：内部无任何转义，$ 也是字面值 ──
    if (c === '\'') {
      const close = input.indexOf('\'', i + 1);
      if (close === -1) return { ok: false, error: '单引号未闭合' };
      cur += input.slice(i + 1, close);
      started = true;
      i = close + 1;
      continue;
    }

    // ── 双引号：仅 \" \\ \$ \` 与续行特殊，其余原样；$ 与 ` 需检查展开 ──
    if (c === '"') {
      started = true;
      i++;
      let closed = false;
      while (i < n) {
        const d = input[i];
        if (d === '"') { closed = true; i++; break; }
        if (d === '\\') {
          const e = input[i + 1];
          if (e === '"') { cur += '"'; i += 2; continue; }
          if (e === '\\') { cur += '\\'; i += 2; continue; }
          if (e === '$') { cur += '$'; i += 2; continue; } // 转义过的 $ 是字面值，不再做展开检查
          if (e === '`') { cur += '`'; i += 2; continue; }
          if (e === '\n' || e === '\r') {
            i += e === '\r' && input[i + 2] === '\n' ? 3 : 2;
            continue;
          }
          if (e === undefined) break; // 末尾悬挂反斜杠 → 走未闭合报错
          cur += '\\'; // 其他 \x：bash 保留反斜杠本身
          i++;
          continue;
        }
        if (d === '$') {
          const e = input[i + 1];
          if (e !== undefined && isExpansionStart(e)) return { ok: false, error: varError(e) };
          cur += '$';
          i++;
          continue;
        }
        if (d === '`') {
          return { ok: false, error: '不支持命令替换（反引号）：命令不经 shell 执行。请直接写出实际内容' };
        }
        cur += d; // 含换行 —— 双引号里的换行是字符串的一部分（bash 语义）
        i++;
      }
      if (!closed) return { ok: false, error: '双引号未闭合' };
      continue;
    }

    // ── $'…' ANSI-C 引号（bash 语义：解释转义，见 parseAnsiCQuote）──
    // 必须先于通用 `$` 分支：$' 会被误判为「展开」。
    if (c === '$' && input[i + 1] === "'") {
      const r = parseAnsiCQuote(input, i + 2);
      if ('error' in r) return { ok: false, error: r.error };
      cur += r.text;
      started = true;
      i = r.next;
      continue;
    }

    // ── $（引号外）──
    if (c === '$') {
      const e = input[i + 1];
      if (e !== undefined && isExpansionStart(e)) return { ok: false, error: varError(e) };
      // 后跟不可展开字符（如 URL 查询串里的 $/ 、或结尾的裸 $）：字面传递。
      cur += '$';
      started = true;
      i++;
      continue;
    }

    // ── shell 操作符（引号外）→ 拒绝 ──
    if (c === '`') {
      return { ok: false, error: '不支持命令替换（反引号）：命令不经 shell 执行。请直接写出实际内容' };
    }
    if (c === '|' || c === ';' || c === '&' || c === '>' || c === '<') {
      const op = c === '&' && input[i + 1] === '&' ? '&&' : c;
      return { ok: false, error: shellOpError(op) };
    }

    // ── 普通字符（含括号等 URL 常见符号：无 shell，字面传递即安全）──
    cur += c;
    started = true;
    i++;
  }
  push();

  if (tokens.length === 0) {
    return { ok: false, error: '命令为空：请输入 curl 命令，或直接粘贴一个 URL' };
  }
  const first = tokens[0];
  if (!isCurlProgram(first)) {
    const preview = first.length > 32 ? `${first.slice(0, 32)}…` : first;
    return { ok: false, error: `第一个参数必须是 curl（当前是 “${preview}”）：permissions.exec 只声明了 curl，其他程序一律拒绝` };
  }
  return { ok: true, args: tokens.slice(1) };
}
