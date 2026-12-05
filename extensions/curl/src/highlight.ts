/**
 * curl 命令输入框的语法高亮 —— 纯函数，无 DOM、零依赖。
 *
 * 配合 tool.html 的 overlay 编辑器结构使用：textarea 文字透明、caret 可见，
 * 底下叠一层 <pre class="cmd-hl"><code> 渲染本函数的输出（span 包裹的
 * 着色 HTML）。因此本模块有三条硬约束：
 *
 * 1. **零丢字符**：输出剥掉 span 标签、反转义后必须与输入逐字符相同
 *    （check.mjs 有往返断言）。注释、字符串、续行、会被拒绝的 shell
 *    语法一律原样保留在输出里，只是包上 span。
 * 2. **永不抛错、永不超时失控**：高亮层是用户输入的唯一可见层
 *    （textarea 文字是透明的），渲染失败等于用户看不见自己打的内容。
 *    超长输入（>200k 字符）直接跳过扫描、纯转义返回；调用方
 *    （tool.ts 的 renderHighlight）另有一层 try/catch 兜底。
 * 3. **全部文本经 escapeHtml（& < >）**：输出里只允许出现本模块生成的
 *    span 标签与转义后的文本，绝无裸 < > &。
 *
 * 分类与 tokenizer.ts 的接受/拒绝语义对齐（只做先行提示、不做校验）：
 * - tok-kw      首个裸词是 curl 或 …/curl（宿主 exec.programs 只放行它）
 * - tok-method  前一个裸词恰为 -X/--request 时的当前裸词（HTTP 方法）
 * - tok-flag    裸词以 - 开头且非纯 -（-s、--data 等；-XPOST 连写也归此类）
 * - tok-url     裸词形如 scheme:// 开头
 * - tok-str     '…'、"…"（\" \\ 转义）、$'…'（ANSI-C，\' \\ 转义），整串含引号
 * - tok-json-key / tok-json-num  字符串内容（去引号后）以 { 或 [ 开头时，
 *   内容里 "…"\s*: 的 key、数字与 true/false/null —— 纯装饰，不做语法校验
 * - tok-comment # 在行首/空白后/续行后开始，吞到行尾；foo#bar 里的 # 是普通字符
 * - tok-err     引号外的 $VAR/${…}/$(…)、裸 | & ; < > 与反引号（tokenizer 会拒绝）
 * - tok-cont    行尾 \ + 换行续行（弱化色）
 * - 无 span     其余，继承 --t1
 *
 * 颜色全部在 tool.html 的 .tok-* 规则里（只用现有主题变量，不新增变量）。
 */

/** 超长输入保护：超过即跳过扫描、纯转义返回（O(n) 扫描对每次按键都跑，
 * 200k 量级以上时转义 + innerHTML 本身就贵，先止损；纯转义仍保证零丢字符）。 */
const MAX_SCAN_CHARS = 200_000;

/** 裸词的 URL 形态：字母开头 + 合法 scheme 字符 + `://`。 */
const URL_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/** 首 token 的 curl 形态（与 tokenizer.isCurlProgram 同语义：curl 或以
 * /curl 结尾的绝对路径）。 */
function isCurlProgram(tok: string): boolean {
  return tok === 'curl' || (tok.startsWith('/') && tok.endsWith('/curl'));
}

/** `$` 后跟这些字符时 bash 会做变量/命令展开（与 tokenizer.isExpansionStart
 * 同集）—— tokenizer 会拒绝，这里整段标 err 提示。$'…' ANSI-C 引号在
 * 主扫描器里先于本判断单独处理。 */
function isExpansionStart(ch: string): boolean {
  if (ch >= 'a' && ch <= 'z') return true;
  if (ch >= 'A' && ch <= 'Z') return true;
  if (ch >= '0' && ch <= '9') return true;
  return '_{(!?@*#$-'.includes(ch);
}

/** 变量名字符（$NAME 的 NAME 部分）。 */
function isNameChar(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_';
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

/** 输出文本统一转义。& 必须最先换，否则会把自身产物二次转义。 */
function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ── JSON 内嵌着色（纯装饰，不做语法校验）──
// 触发条件：引号串内容（去引号后）以 { 或 [ 开头 —— `curl -d '{"a":1}'`
// 是最常见形态。着色：`"…"\s*:` 的 key（acc）、数字与 true/false/null
// （purple）；其余保持外层 tok-str 的绿色。为了透过 shell 转义看到 JSON
// 结构（-d "{\"a\":1}"），先把内容折成「逻辑字符」再扫描，span 映射回
// 原文切片 —— 输出永远零丢字符。

/** 把引号串内容折成逻辑字符序列：logical 是去掉一层 shell 转义的文本，
 * raws[k] 是第 k 个逻辑 code unit 的原文切片（转义对占两字符）。
 * 单引号内容无转义（恒等）；双引号 / $' 把 \" \\（及 \'）折成单字符，
 * 其余 \x 按字面保留两个逻辑字符（bash 语义）。
 *
 * 下标约定（对齐是硬约束）：raws 的下标必须与 logical 串的 **UTF-16
 * code unit 下标**一一对应 —— scanJsonSpans 是按 code unit 扫 logical 的，
 * 而 codePointAt 折叠会让一个非 BMP 字符（🚀 等）在 logical 里占 2 个
 * unit。若 raws 只给非 BMP 字符一条记录，两套下标就会错位：JSON span
 * 会标到错误的字符上，末尾的 span 甚至会越界读到 undefined、把字符串
 * "undefined" 拼进高亮层（丢字符）。因此非 BMP 字符的 raws 拆成两条
 * （代理对各一半）—— joinRaws 拼回去仍是完整字符，往返零丢失。 */
function foldInner(content: string, quote: string): { logical: string; raws: string[] } {
  // 键 = 反斜杠后的字符，值 = 折叠后的逻辑字符（恒为 ASCII 单 unit）。
  const folds: Record<string, string> =
    quote === '"' ? { '"': '"', '\\': '\\' }
    : quote === "$'" ? { "'": "'", '\\': '\\', '"': '"' }
    : {};
  const logical: string[] = [];
  const raws: string[] = [];
  const n = content.length;
  let i = 0;
  while (i < n) {
    const c = content[i];
    const folded = c === '\\' && i + 1 < n ? folds[content[i + 1]] : undefined;
    if (folded !== undefined) {
      logical.push(folded);
      raws.push(content.slice(i, i + 2));
      i += 2;
      continue;
    }
    const cp = content.codePointAt(i) as number;
    const ch = String.fromCodePoint(cp);
    logical.push(ch);
    if (cp > 0xffff) {
      // 2 code unit：raws 拆两条，保住「raws 下标 == logical 的 unit 下标」。
      raws.push(ch.slice(0, 1), ch.slice(1, 2));
      i += 2;
    } else {
      raws.push(ch);
      i += 1;
    }
  }
  return { logical: logical.join(''), raws };
}

function joinRaws(raws: string[], from: number, to: number): string {
  let s = '';
  for (let k = from; k < to; k++) s += raws[k];
  return s;
}

/** 在逻辑文本上找 JSON 着色 span（[start, end, class]，end 不含）。
 * 只认正则级形态：`"…"`（内部 \\ 转义）后跟 \s*: → key；数字、
 * true/false/null（带词边界）→ num。字符串值不另着色（保持外层绿色）。 */
function scanJsonSpans(s: string): Array<[number, number, string]> {
  const spans: Array<[number, number, string]> = [];
  const n = s.length;
  const isWord = (ch: string | undefined): boolean =>
    ch !== undefined && (isNameChar(ch) || ch === '$');
  let i = 0;
  while (i < n) {
    const c = s[i];
    if (c === '"') {
      // JSON 字符串（含内部 \\ 转义）
      let j = i + 1;
      while (j < n) {
        if (s[j] === '"') break;
        if (s[j] === '\\') j += 2;
        else j++;
      }
      const end = j < n ? j + 1 : n; // 含闭引号（未闭合则到结尾）
      let k = end;
      while (k < n && (s[k] === ' ' || s[k] === '\t' || s[k] === '\r' || s[k] === '\n')) k++;
      if (s[k] === ':') spans.push([i, end, 'tok-json-key']);
      i = end;
      continue;
    }
    if ((isDigit(c) || (c === '-' && i + 1 < n && isDigit(s[i + 1]))) && !isWord(s[i - 1])) {
      // JSON 数字：-?d+(.d+)?([eE][+-]?d+)?（词首边界防止吞 abc123 之类）
      let j = c === '-' ? i + 2 : i + 1;
      while (j < n && isDigit(s[j])) j++;
      if (j < n && s[j] === '.') {
        j++;
        while (j < n && isDigit(s[j])) j++;
      }
      if (j < n && (s[j] === 'e' || s[j] === 'E')) {
        let k = j + 1;
        if (k < n && (s[k] === '+' || s[k] === '-')) k++;
        if (k < n && isDigit(s[k])) {
          while (k < n && isDigit(s[k])) k++;
          j = k;
        }
      }
      spans.push([i, j, 'tok-json-num']);
      i = j;
      continue;
    }
    if ((c === 't' || c === 'f' || c === 'n') && !isWord(s[i - 1])) {
      const lit = c === 't' ? 'true' : c === 'f' ? 'false' : 'null';
      if (s.startsWith(lit, i) && !isWord(s[i + lit.length])) {
        spans.push([i, i + lit.length, 'tok-json-num']);
        i += lit.length;
        continue;
      }
    }
    i++;
  }
  return spans;
}

/** 渲染一个引号串段（含引号本身）为 tok-str HTML。openQ/closeQ 形如
 * `'`/`'`、`"`/`"`、`$'`/`'`；串未闭合时 closeQ 传 ''（高亮到结尾）。 */
function renderStringSeg(raw: string, openQ: string, closeQ: string): string {
  const inner = closeQ === ''
    ? raw.slice(openQ.length)
    : raw.slice(openQ.length, raw.length - closeQ.length);
  let body: string;
  if (inner.length > 0 && (inner[0] === '{' || inner[0] === '[')) {
    const { logical, raws } = foldInner(inner, openQ);
    const spans = scanJsonSpans(logical);
    body = '';
    let plainFrom = 0;
    for (const [ls, le, cls] of spans) {
      if (ls > plainFrom) body += escapeHtml(joinRaws(raws, plainFrom, ls));
      body += `<span class="${cls}">${escapeHtml(joinRaws(raws, ls, le))}</span>`;
      plainFrom = le;
    }
    body += escapeHtml(joinRaws(raws, plainFrom, raws.length));
  } else {
    body = escapeHtml(inner);
  }
  const tail = closeQ === '' ? '' : escapeHtml(closeQ);
  return `<span class="tok-str">${escapeHtml(openQ)}${body}${tail}</span>`;
}

// ── 主扫描器 ──

/** 渲染段。plain=true 是未定类的纯文本（已转义，token 结束时按 token 的
 * 分类决定是否包 span）；plain=false 已自带完整 HTML（字符串/err 等，
 * 不再参与 token 分类）。 */
interface Seg {
  html: string;
  plain: boolean;
}

/**
 * 逐字符状态机：把 curl 命令着色成 HTML 片段。
 * 输出与输入字符零丢失 —— 每个分支都只消费自己已写入 out 的字符；
 * token 级分类（kw/method/flag/url）在 token 结束（空白/续行/操作符/
 * 结尾）时才决定，纯文本段那时统一包 span。
 */
export function highlightCurl(src: string): string {
  if (src.length > MAX_SCAN_CHARS) return escapeHtml(src);
  const n = src.length;
  let out = '';
  let i = 0;

  // 当前 token 的累积状态
  let tokRaw = '';        // token 原文（含引号段，供分类判断）
  let tokBare = true;     // token 是否完全无引号段（「裸 token」）
  let tokSegs: Seg[] = [];
  let plainRun = '';      // 未定类纯文本段（flush 时才转义）

  let emitted = 0;        // 已发射 token 数（首个 token 的 kw 检测用）
  let prevBare: string | null = null; // 前一个裸 token 原文（-X/--request 检测）

  const flushPlain = (): void => {
    if (plainRun !== '') {
      tokSegs.push({ html: escapeHtml(plainRun), plain: true });
      plainRun = '';
    }
  };

  /** 结束当前 token：分类（仅裸 token）后逐段输出。 */
  const flushToken = (): void => {
    flushPlain();
    if (tokRaw === '' && tokSegs.length === 0) return;
    let cls: string | null = null;
    if (tokBare) {
      if (emitted === 0 && isCurlProgram(tokRaw)) {
        cls = 'tok-kw';
      } else if (prevBare === '-X' || prevBare === '--request') {
        cls = 'tok-method';
      } else if (tokRaw.length > 1 && tokRaw[0] === '-' && !/^-+$/.test(tokRaw)) {
        cls = 'tok-flag';
      } else if (URL_RE.test(tokRaw)) {
        cls = 'tok-url';
      }
    }
    for (const seg of tokSegs) {
      out += seg.plain
        ? (cls !== null ? `<span class="${cls}">${seg.html}</span>` : seg.html)
        : seg.html;
    }
    emitted++;
    prevBare = tokBare ? tokRaw : null;
    tokRaw = '';
    tokBare = true;
    tokSegs = [];
  };

  while (i < n) {
    const c = src[i];

    // ── 空白：token 边界（高亮不做命令校验，多行输入也照常着色）──
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      flushToken();
      let j = i;
      while (j < n && (src[j] === ' ' || src[j] === '\t' || src[j] === '\r' || src[j] === '\n')) j++;
      out += escapeHtml(src.slice(i, j));
      i = j;
      continue;
    }

    // ── 反斜杠（引号外）：行尾续行 / 转义对 / 末尾悬挂 ──
    if (c === '\\') {
      const next = src[i + 1];
      if (next === '\n' || next === '\r') {
        // 续行（\+换行，含 \r 与 \r\n）：弱化色，同时是 token 边界（bash
        // 会把续行整体删除，不拼接相邻 token）。注意不动 prevBare ——
        // `curl -X \`续行后的 POST 仍要认出是 HTTP 方法。
        flushToken();
        const len = next === '\r' && src[i + 2] === '\n' ? 3 : 2;
        out += `<span class="tok-cont">${escapeHtml(src.slice(i, i + len))}</span>`;
        i += len;
        continue;
      }
      if (next === undefined) {
        // 末尾悬挂反斜杠：普通字符。
        plainRun += c;
        tokRaw += c;
        i++;
        continue;
      }
      // \x 转义对：两个字面字符同属当前 token（\$ 让 $ 失去展开语义、
      // \# 不当注释、\| 字面传递 —— 与 tokenizer 一致）。
      const pair = src.slice(i, i + 2);
      plainRun += pair;
      tokRaw += pair;
      i += 2;
      continue;
    }

    // ── # 注释：仅在 token 边界（行首/空白后/续行后）开始；foo#bar 里的
    //    # 是普通字符。吞到行尾（不含换行本身）。──
    if (c === '#' && tokRaw === '') {
      flushToken(); // 边界保证 token 已空，这里只是防御性统一
      let j = i;
      while (j < n && src[j] !== '\n') j++;
      out += `<span class="tok-comment">${escapeHtml(src.slice(i, j))}</span>`;
      i = j;
      continue;
    }

    // ── 单引号：内部无任何转义（$ 也是字面，不标错）──
    if (c === "'") {
      flushPlain();
      const close = src.indexOf("'", i + 1);
      const end = close === -1 ? n : close + 1;
      const seg = src.slice(i, end);
      tokSegs.push({ html: renderStringSeg(seg, "'", close === -1 ? '' : "'"), plain: false });
      tokRaw += seg;
      tokBare = false;
      i = end;
      continue;
    }

    // ── 双引号：\" \\ 转义；\$ \` 之类按字面（bash 保留反斜杠）；串内 $
    //    一律不标错（tokenizer 才负责拒绝双引号内的展开）。未闭合着色到结尾。──
    if (c === '"') {
      flushPlain();
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if (src[j] === '"') { j++; closed = true; break; }
        if (src[j] === '\\' && (src[j + 1] === '"' || src[j + 1] === '\\')) { j += 2; continue; }
        j++;
      }
      const seg = src.slice(i, j);
      tokSegs.push({ html: renderStringSeg(seg, '"', closed ? '"' : ''), plain: false });
      tokRaw += seg;
      tokBare = false;
      i = j;
      continue;
    }

    // ── $（引号外）── 必须先判 $'（会被误判为「展开」）。
    if (c === '$') {
      const next = src[i + 1];
      if (next === "'") {
        // $'…' ANSI-C 串：\' \\ 转义；整串（含前导 $）绿色。未闭合到结尾。
        flushPlain();
        let j = i + 2;
        let closed = false;
        while (j < n) {
          if (src[j] === "'") { j++; closed = true; break; }
          if (src[j] === '\\' && (src[j + 1] === "'" || src[j + 1] === '\\')) { j += 2; continue; }
          j++;
        }
        const seg = src.slice(i, j);
        tokSegs.push({ html: renderStringSeg(seg, "$'", closed ? "'" : ''), plain: false });
        tokRaw += seg;
        tokBare = false;
        i = j;
        continue;
      }
      if (next !== undefined && isExpansionStart(next)) {
        // $NAME / ${…} / $(…) / $!：整段 err —— 「运行时会被拒绝」的先行
        // 提示（tokenizer 会拒，这里按变量名/括号配对的边界收段）。
        flushPlain();
        let j = i + 1;
        if (next === '{') {
          while (j < n && src[j] !== '}') j++;
          if (j < n) j++;
        } else if (next === '(') {
          let depth = 1;
          j = i + 2;
          while (j < n && depth > 0) {
            if (src[j] === '(') depth++;
            else if (src[j] === ')') {
              depth--;
              if (depth === 0) { j++; break; }
            }
            j++;
          }
        } else if (isNameChar(next)) {
          while (j < n && isNameChar(src[j])) j++;
        } else {
          j = i + 2; // $! $? $@ …：$ 加单个特殊字符
        }
        const seg = src.slice(i, j);
        tokSegs.push({ html: `<span class="tok-err">${escapeHtml(seg)}</span>`, plain: false });
        tokRaw += seg;
        i = j;
        continue;
      }
      // 后跟不可展开字符（URL 查询串里的 $/、结尾裸 $）：字面传递。
      plainRun += c;
      tokRaw += c;
      i++;
      continue;
    }

    // ── 裸 shell 操作符与反引号（tokenizer 会拒）：err 单字符，同时是
    //    token 边界（操作符不是词，prevBare 到此为止 —— `… | jq` 的 jq
    //    不会被当 URL 之类误分类）。&& / || 两个相邻 err span，视觉无差。
    //    反引号命令替换 tokenizer 同样拒绝（引号外必拒），一并标 err。──
    if (c === '|' || c === '&' || c === ';' || c === '<' || c === '>' || c === '`') {
      flushToken();
      out += `<span class="tok-err">${escapeHtml(c)}</span>`;
      prevBare = null;
      i++;
      continue;
    }

    // ── 普通字符（含括号等 —— 无 shell，字面传递即安全；反引号在上面单列）──
    plainRun += c;
    tokRaw += c;
    i++;
  }

  flushToken();
  return out;
}
