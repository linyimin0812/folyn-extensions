// curl 工具弹窗脚本 —— 纯 DOM，IIFE 打包，运行在隔离的 folyn-extension:// 源上
// （Windows 上是 http://folyn-extension.localhost/…，见 RPC_URL 注释）。
// 宿主能力一律经 fetch-RPC；process:exec 用 job+poll 模式：fetch 传输层有
// 30s 超时（extension_rpc.rs），而一次 curl 可能远超 30s，所以宿主立即返回
// { jobId }，这里以 300ms 轮询 process:exec-poll 直到 done（同 ai-assistant
// 的 ai:chat 流式做法）。jobId 同时作为 exec_id 传给宿主 —— 运行中可经
// process:exec-cancel（Rust extension_exec_kill）取消，被取消的结果是
// exitCode null + killed true。
import { tokenizeCurl } from './tokenizer';
import { highlightCurl } from './highlight';
import {
  injectStatsArgs,
  injectSilentArgs,
  splitMeta,
  detectPrettyJson,
  colorizePrettyJson,
  type CurlMeta,
} from './outputFormat';

// 相对 RPC URL：在任何平台都按本扩展自己的文档 URL 解析 ——
// macOS/Linux 是 folyn-extension://localhost/curl/rpc，Windows/WebView2 是
// http://folyn-extension.localhost/curl/rpc（宿主把该 scheme 映射为虚拟主机；
// 写死 folyn-extension:// 会在 Windows 上因未知 scheme 直接 fetch 失败）。
const RPC_URL = 'rpc';

// manifest 只声明了 curl 一个程序 —— Rust 侧按字符串精确匹配白名单。
const PROGRAM = 'curl';
const POLL_MS = 300;
const HISTORY_KEY = 'curl:history';
/** 偏好键（ext:<id>: 命名空间）：{ prettyJson, stats, silentProgress }。 */
const PREFS_KEY = 'curl:prefs';
const HISTORY_CAP = 50;
/** <pre> 直渲染上限：百万字符量级再大就开始卡滚动，截断只影响显示 ——
 * 复制/另存取的是完整结果。JSON 探测/美化共用同一上限。 */
const MAX_DISPLAY_CHARS = 1_000_000;

// ── types ──

interface HistEntry {
  /** 稳定 id（本会话内生成，供 DOM/去重用，不参与宿主交互）。 */
  id: string;
  cmd: string;
  ts: number;
  /** curl 退出码；-1 = 启动失败（如找不到 curl）。被取消的运行没有退出码
   *  （null 不入存储），用 killed 标记。分词错误不入历史。旧条目可能缺
   *  本字段之外的任意字段 —— 一律按可选渲染，不迁移。 */
  exitCode?: number;
  durationMs?: number;
  httpCode?: number;
  pinned?: boolean;
  /** 运行中被取消（无退出码）。 */
  killed?: boolean;
}

interface Prefs {
  /** stdout 是 JSON 时默认进美化视图。 */
  prettyJson: boolean;
  /** 运行时注入 -w 统计（命令自带 -w 时不注入）。 */
  stats: boolean;
  /** 运行时注入 -sS 静音 curl 进度表（命令自带 -s 类旗标时不注入）。 */
  silentProgress: boolean;
}

interface ExecOutcome {
  /** 已剥离 -w 统计标记的 stdout。 */
  stdout: string;
  stderr: string;
  /** null = 被取消（killed）或信号死亡（无退出码）。 */
  exitCode: number | null;
  elapsedMs: number;
  killed: boolean;
}

interface ExecPollResult {
  done?: boolean;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  killed?: boolean;
  error?: string;
}

// ── state ──

let history: HistEntry[] = [];
let prefs: Prefs = { prettyJson: true, stats: true, silentProgress: true };
let running = false;
let activeJobId: string | null = null;
let canceling = false;
let lastResult: ExecOutcome | null = null;
let activeTab: 'stdout' | 'stderr' = 'stdout';
/** stdout 视图：原文 / 美化（仅当探测到 JSON）。 */
let stdoutView: 'pretty' | 'raw' = 'raw';
let prettyText: string | null = null;
let prettyHtml: string | null = null;
let histFilter = '';
let elapsedTimer: number | undefined;
let runStart = 0;

// ── dom ──

function $<T extends HTMLElement>(id: string): T {
  const e = document.getElementById(id);
  if (!e) throw new Error(`missing #${id}`);
  return e as T;
}

const $cmd = $<HTMLTextAreaElement>('cmd');
const $cmdHl = $<HTMLElement>('cmdHl');
const $cmdCode = $<HTMLElement>('cmdCode');
const $runBtn = $<HTMLButtonElement>('runBtn');
const $runHint = $<HTMLElement>('runHint');
const $exitBadge = $<HTMLElement>('exitBadge');
const $httpBadge = $<HTMLElement>('httpBadge');
const $chips = $<HTMLElement>('chips');
const $meta = $<HTMLElement>('metaText');
const $statsBtn = $<HTMLButtonElement>('statsBtn');
const $silentBtn = $<HTMLButtonElement>('silentBtn');
const $status = $<HTMLElement>('statusText');
const $histBtn = $<HTMLButtonElement>('histBtn');
const $histPanel = $<HTMLElement>('histPanel');
const $histFilter = $<HTMLInputElement>('histFilter');
const $histList = $<HTMLElement>('histList');
const $histClear = $<HTMLButtonElement>('histClear');
const $histBadge = $<HTMLElement>('histBadge');
const $tabStdout = $<HTMLButtonElement>('tabStdout');
const $tabStderr = $<HTMLButtonElement>('tabStderr');
const $viewToggle = $<HTMLElement>('viewToggle');
const $vtPretty = $<HTMLButtonElement>('vtPretty');
const $vtRaw = $<HTMLButtonElement>('vtRaw');
const $stdoutSize = $<HTMLElement>('stdoutSize');
const $stderrSize = $<HTMLElement>('stderrSize');
const $output = $<HTMLElement>('output');
const $copyBtn = $<HTMLButtonElement>('copyBtn');
const $saveBtn = $<HTMLButtonElement>('saveBtn');
const $toast = $<HTMLElement>('toast');
const $toastText = $<HTMLElement>('toastText');

// ── rpc ──

/** fetch-RPC 底层：POST { method, params }，返回解析后的响应。成功时响应体
 * 就是结果 JSON 本身；失败时是 HTTP 200 + `{ error }`（宿主把 RPC 错误当
 * 正常响应体返回）或非 2xx（传输层超时/错误）。 */
async function postRpc(method: string, params: unknown): Promise<{ status: number; ok: boolean; json: any }> {
  const res = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, params }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = { response: text }; }
  return { status: res.status, ok: res.ok, json };
}

async function rpc(method: string, params: unknown): Promise<any> {
  const { status, ok, json } = await postRpc(method, params);
  if (!ok || (json && json.error)) throw new Error(json?.error ?? `HTTP ${status}`);
  return json;
}

/** process:exec-poll 专用：200 + `{ error }` 是轮询结果的一部分（任务失败
 * 信息，如 curl 不存在），不是传输错误 —— 若走 rpc() 会抛出并落入上层的
 * 「瞬时失败重试」；而 job 在首轮 done 后即被宿主删除，重试只能拿到空的
 * done，真实错误被吞掉。这里原样返回 JSON，由调用方检查 error 字段；
 * 非 2xx / 网络错误仍抛出（那才是真正的瞬时失败）。 */
async function rpcPoll(method: string, params: unknown): Promise<any> {
  const { status, ok, json } = await postRpc(method, params);
  if (!ok) throw new Error(json?.error ?? `HTTP ${status}`);
  return json;
}

// ── helpers ──

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const encoder = new TextEncoder();
function bytesOf(text: string): number {
  return encoder.encode(text).length;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtMs(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** 展示截断用的取前 N 字符：若截断点落在代理对（非 BMP 字符）中间，
 * 退一位收刀，避免在截断处拆出一个乱码字符。只影响显示 ——
 * 复制/另存始终用完整文本。 */
function displaySlice(text: string, max: number): string {
  const head = text.slice(0, max);
  const last = head.charCodeAt(max - 1);
  return last >= 0xd800 && last <= 0xdbff ? head.slice(0, max - 1) : head;
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
}

/** 历史元信息用相对时间（zh）。 */
function relTime(ts: number): string {
  const diffSec = Math.round((ts - Date.now()) / 1000);
  const rtf = new Intl.RelativeTimeFormat('zh', { numeric: 'auto' });
  const abs = Math.abs(diffSec);
  if (abs < 60) return rtf.format(diffSec, 'second');
  if (abs < 3600) return rtf.format(Math.round(diffSec / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diffSec / 3600), 'hour');
  return rtf.format(Math.round(diffSec / 86400), 'day');
}

/** 历史条目 id：本会话唯一即可（DOM key/去重），无需跨设备稳定。 */
function newHistId(): string {
  return `h-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

let toastTimer: number | undefined;
function showToast(msg: string): void {
  $toastText.textContent = msg;
  $toast.hidden = false;
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $toast.hidden = true; }, 1800);
}

function setStatus(msg: string, kind: 'idle' | 'run' | 'ok' | 'err' = 'idle'): void {
  $status.textContent = msg;
  $status.dataset.kind = kind;
}

function startElapsed(): void {
  runStart = Date.now();
  if (elapsedTimer !== undefined) clearInterval(elapsedTimer);
  $meta.textContent = '0.0s';
  elapsedTimer = window.setInterval(() => {
    $meta.textContent = fmtMs(Date.now() - runStart);
  }, 200);
}

function stopElapsed(): void {
  if (elapsedTimer !== undefined) {
    clearInterval(elapsedTimer);
    elapsedTimer = undefined;
  }
}

function autoGrow(): void {
  $cmd.style.height = 'auto';
  const max = Math.floor(window.innerHeight * 0.35);
  const h = Math.min($cmd.scrollHeight, max);
  $cmd.style.height = `${h}px`;
  $cmd.style.overflowY = $cmd.scrollHeight > max ? 'auto' : 'hidden';
  // textarea 出竖滚动条时（::-webkit-scrollbar 样式化后是 4px 占位滚动条，
  // 吃掉内容区宽度），高亮层同步让出同样宽度 —— 否则长行在两层里的折行
  // 点会错开。10 = .cmd 的 padding-right（两层同值）。offsetWidth-
  // clientWidth = 滚动条实际占宽（无滚动条时为 0，恢复样式表里的 10px）。
  const scrollbarW = $cmd.offsetWidth - $cmd.clientWidth;
  $cmdHl.style.paddingRight = scrollbarW > 0 ? `${10 + scrollbarW}px` : '';
  syncScroll();
}

// ── 高亮层（overlay 编辑器的可见层）──

// 重绘高亮层：input / 历史回填 / bootstrap 时调。textarea 文字是透明的，
// 高亮层是输入的唯一可见层 —— 渲染失败绝不允许（等于用户看不见自己输入
// 的内容）：任何异常退化为纯转义文本。末尾换行补一个空格：textarea 对
// 末尾 \n 会多渲染一个空行而 <pre> 不会，不补的话末行高度塌陷、两层垂直
// 错位。
function renderHighlight(): void {
  const v = $cmd.value;
  const tail = v.endsWith('\n') ? ' ' : '';
  try {
    $cmdCode.innerHTML = highlightCurl(v) + tail;
  } catch {
    $cmdCode.textContent = v + tail;
  }
}

// 高亮层跟随 textarea 滚动：.cmd-hl 是 overflow:hidden —— 用户滚不了它
// （不可独立滚动），但 scrollTop/scrollLeft 仍可程序赋值，正好只做镜像。
// autoGrow 里 height 变化会重置滚动位置，所以那里也补同步一次。
function syncScroll(): void {
  $cmdHl.scrollTop = $cmd.scrollTop;
  $cmdHl.scrollLeft = $cmd.scrollLeft;
}

// ── 偏好（curl:prefs，storage:get/set；写失败不阻塞）──

function isPrefs(v: unknown): v is Partial<Prefs> {
  if (!v || typeof v !== 'object') return false;
  const p = v as Record<string, unknown>;
  return (
    typeof p.prettyJson === 'boolean' ||
    typeof p.stats === 'boolean' ||
    typeof p.silentProgress === 'boolean'
  );
}

async function loadPrefs(): Promise<void> {
  try {
    const v = await rpc('storage:get', { key: PREFS_KEY });
    if (isPrefs(v)) {
      // 旧存量 prefs 缺键（如三轮新增前的 { prettyJson, stats }）按默认
      // 值补齐 —— 只覆写读到了 boolean 的字段，缺的留给初始默认。
      if (typeof v.prettyJson === 'boolean') prefs.prettyJson = v.prettyJson;
      if (typeof v.stats === 'boolean') prefs.stats = v.stats;
      if (typeof v.silentProgress === 'boolean') prefs.silentProgress = v.silentProgress;
    }
  } catch {
    // 首次运行 / RPC 暂不可用 —— 用默认值。
  }
}

function savePrefs(): void {
  rpc('storage:set', { key: PREFS_KEY, value: prefs })
    .catch(() => { showToast('偏好保存失败'); });
}

function reflectPrefs(): void {
  $statsBtn.classList.toggle('active', prefs.stats);
  $silentBtn.classList.toggle('active', prefs.silentProgress);
}

// ── 运行 ──

async function run(): Promise<void> {
  if (running) return;
  const cmdText = $cmd.value;
  const t = tokenizeCurl(cmdText);
  if (!t.ok) {
    renderError(t.error, 0);
    return;
  }
  running = true;
  activeJobId = null;
  canceling = false;
  lastResult = null;
  prettyText = null;
  prettyHtml = null;
  stdoutView = 'raw';
  activeTab = 'stdout';
  setRunningUI();
  const startedAt = Date.now();
  // 注入（均不可见原则：只改发给 process:exec 的 argv，命令展示/历史/
  // 复制/另存一律用上面的用户原文 cmdText）：
  //  1. 统计：prefs.stats 开且用户没自带 -w 时追加 CURL_META_FORMAT；
  //  2. 静音：prefs.silentProgress 开且用户没自带 -s 类旗标时追加
  //     `-s -S`（关 curl 进度表、保留真实错误）。
  // 两者正交（各自判断、各自追加，顺序无关），互不干扰剥离 —— `-sS`
  // 只影响 curl 写不写 stderr 进度表，stdout 无标记无需剥离。
  const injected = injectStatsArgs(t.args, prefs);
  const silent = injectSilentArgs(injected.args, prefs);
  try {
    // job+poll（同 ai-assistant 的 ai:chat）：process:exec 立即返回 jobId，
    // 结果靠 process:exec-poll 取，避免被 fetch 传输层的 30s 超时掐断。
    // jobId 同时作为 exec_id 传下去，宿主据此把子进程登记进可取消注册表。
    const r = await rpc('process:exec', { program: PROGRAM, args: silent.args });
    const jobId = typeof r?.jobId === 'string' ? r.jobId : '';
    if (!jobId) throw new Error('process:exec 未返回 jobId');
    activeJobId = jobId;
    let failures = 0;
    for (;;) {
      await sleep(POLL_MS);
      let p: ExecPollResult;
      try {
        p = await rpcPoll('process:exec-poll', { jobId }) as ExecPollResult;
        failures = 0;
      } catch (err) {
        // 瞬时 fetch 失败（网络错误 / 504 rpc 超时）—— 宿主会保活 job，
        // 重试几次再放弃。
        if (++failures > 3) throw err;
        continue;
      }
      // 200 + { error }：任务失败（如 curl 不存在）—— 直接呈现，不再重试。
      if (typeof p?.error === 'string' && p.error) throw new Error(p.error);
      if (p?.done) {
        finishRun({
          stdout: typeof p.stdout === 'string' ? p.stdout : '',
          stderr: typeof p.stderr === 'string' ? p.stderr : '',
          exitCode: typeof p.exitCode === 'number' ? p.exitCode : null,
          elapsedMs: Date.now() - startedAt,
          killed: p.killed === true,
        }, cmdText, injected.injected);
        return;
      }
    }
  } catch (err) {
    // 启动失败（找不到 curl）/ RPC 错误（tier、权限拒绝等）。
    renderError(errMsg(err), Date.now() - startedAt);
    pushHistory(cmdText, { exitCode: -1 });
  } finally {
    running = false;
    activeJobId = null;
    canceling = false;
    restoreRunUI();
  }
}

/** 运行中点 Run 按钮（此时文案是「停止」）→ 取消当前请求。 */
async function cancel(): Promise<void> {
  const jobId = activeJobId;
  if (!running || canceling || !jobId) return;
  canceling = true;
  $runBtn.disabled = true;
  $runBtn.textContent = '取消中…';
  setStatus('正在取消…', 'run');
  try {
    const r = await rpc('process:exec-cancel', { jobId });
    if (r?.cancelled === false) {
      // 已结束（kill 落在轮询间隙里）—— 轮询循环马上会带回真实结果。
      setStatus('任务已结束，等待结果…', 'run');
    }
  } catch (err) {
    // 取消本身失败（权限/传输层）—— 请求继续跑，恢复「停止」可重试。
    canceling = false;
    $runBtn.disabled = false;
    $runBtn.textContent = '停止';
    setStatus(`取消失败：${errMsg(err)}（继续运行）`, 'err');
  }
}

function setRunningUI(): void {
  // 运行中变「停止」：可点击、红色（点它 → process:exec-cancel）。
  $runBtn.disabled = false;
  $runBtn.textContent = '停止';
  $runBtn.classList.add('stop');
  $exitBadge.hidden = true;
  $httpBadge.hidden = true;
  $chips.textContent = '';
  $output.classList.remove('is-error', 'empty');
  $output.textContent = '';
  setStatus('curl 运行中…', 'run');
  $runHint.textContent = '点「停止」可取消；固定本弹窗可常驻';
  startElapsed();
  renderTabs();
}

function restoreRunUI(): void {
  $runBtn.disabled = false;
  $runBtn.textContent = '运行';
  $runBtn.classList.remove('stop');
  $runHint.textContent = '⌘↩ 运行';
}

/** 处理一次完成的运行：剥统计 → 探测 JSON → 徽标/chips/状态 → 历史。 */
function finishRun(out: ExecOutcome, cmd: string, injected: boolean): void {
  // 只在确实注入了 -w 时剥标记 —— 用户自己的 -w 输出是人家要的东西，
  // 绝不碰。注入场景里响应体自带的同款标记由 lastIndexOf 保护（见
  // outputFormat.splitMeta）。
  const split = injected ? splitMeta(out.stdout) : { stdout: out.stdout, meta: null as CurlMeta | null };
  out.stdout = split.stdout;
  const meta = split.meta;
  lastResult = out;
  stopElapsed();
  // JSON 探测在剥离之后：统计行不该影响探测，剥完的纯响应体才是对象。
  prettyText = detectPrettyJson(out.stdout, MAX_DISPLAY_CHARS);
  prettyHtml = prettyText === null ? null : safeColorize(prettyText);
  stdoutView = prettyText !== null && prefs.prettyJson ? 'pretty' : 'raw';
  // 退出徽标：取消 > 退出码；null 且非取消 = 信号死亡（如 SIGSEGV）。
  $exitBadge.hidden = false;
  if (out.killed) {
    $exitBadge.textContent = '已取消';
    $exitBadge.className = 'exit-badge killed';
    setStatus('已取消', 'idle');
  } else if (out.exitCode === null) {
    $exitBadge.textContent = 'exit —';
    $exitBadge.className = 'exit-badge err';
    setStatus('curl 被信号终止（无退出码）', 'err');
  } else {
    const ok = out.exitCode === 0;
    $exitBadge.textContent = `exit ${out.exitCode}`;
    $exitBadge.className = ok ? 'exit-badge ok' : 'exit-badge err';
    setStatus(ok ? '完成' : `curl 退出码 ${out.exitCode}（非零，见输出/stderr）`, ok ? 'ok' : 'err');
  }
  renderHttpBadge(meta);
  renderChips(meta);
  $meta.textContent = `${fmtMs(out.elapsedMs)} · ${fmtBytes(bytesOf(out.stdout))}`;
  // stdout 为空而 stderr 有内容时（如 -v、失败请求）自动切到 stderr。
  activeTab = out.stdout.length === 0 && out.stderr.length > 0 ? 'stderr' : 'stdout';
  renderTabs();
  renderOutput();
  pushHistory(cmd, {
    ...(out.killed || out.exitCode === null ? {} : { exitCode: out.exitCode }),
    durationMs: out.elapsedMs,
    ...(meta !== null ? { httpCode: meta.httpCode } : {}),
    ...(out.killed ? { killed: true } : {}),
  });
}

/** 着色失败绝不能让输出不可见 —— 退化为纯文本渲染。 */
function safeColorize(pretty: string): string | null {
  try {
    const html = colorizePrettyJson(pretty);
    return html.includes('<span') ? html : null;
  } catch {
    return null;
  }
}

function renderError(msg: string, elapsedMs: number): void {
  stopElapsed();
  lastResult = null;
  prettyText = null;
  prettyHtml = null;
  stdoutView = 'raw';
  activeTab = 'stdout';
  $exitBadge.hidden = false;
  $exitBadge.textContent = '错误';
  $exitBadge.className = 'exit-badge err';
  $httpBadge.hidden = true;
  $chips.textContent = '';
  $meta.textContent = elapsedMs > 0 ? fmtMs(elapsedMs) : '';
  setStatus(msg, 'err');
  $output.classList.remove('empty');
  $output.classList.add('is-error');
  $output.textContent = msg;
  renderTabs();
}

// ── HTTP 徽标 + 耗时 chips ──

function httpClass(code: number): string {
  if (code >= 200 && code < 300) return 's2';
  if (code >= 300 && code < 400) return 's3';
  if (code >= 400 && code < 500) return 's4';
  if (code >= 500) return 's5';
  if (code === 0) return 's0';
  return 's3'; // 1xx 信息类按蓝处理
}

function renderHttpBadge(meta: CurlMeta | null): void {
  if (meta === null) {
    $httpBadge.hidden = true;
    return;
  }
  $httpBadge.hidden = false;
  $httpBadge.textContent = `HTTP ${meta.httpCode === 0 ? '000' : meta.httpCode}`;
  $httpBadge.className = `http-badge ${httpClass(meta.httpCode)}`;
  $httpBadge.title = meta.httpCode === 0 ? '未连通（无响应）' : `HTTP ${meta.httpCode}`;
}

/** 耗时 chips：DNS/TCP/TLS/TTFB/总（curl 的累计耗时点，ms）。TLS 为 0
 *  （纯 HTTP）隐藏该 chip；000（未连通）时其余 chips 照常显示。无统计
 *  （用户自带 -w 或注入关闭）时整块显示「—」。 */
function renderChips(meta: CurlMeta | null): void {
  if (meta === null) {
    $chips.innerHTML =
      '<span class="chip none" title="无统计 —— 命令自带 -w、统计已关闭，或 curl 未能完成请求（如参数错误）">—</span>';
    return;
  }
  const ms = (sec: number): string => `${Math.round(sec * 1000)}ms`;
  const chip = (k: string, v: string): string =>
    `<span class="chip"><span class="k">${k}</span>${v}</span>`;
  const parts: string[] = [
    chip('DNS', ms(meta.timeNamelookup)),
    chip('TCP', ms(meta.timeConnect)),
  ];
  if (meta.timeAppconnect > 0) parts.push(chip('TLS', ms(meta.timeAppconnect)));
  parts.push(chip('TTFB', ms(meta.timeStarttransfer)));
  parts.push(chip('总', ms(meta.timeTotal)));
  $chips.innerHTML = parts.join('');
  $chips.title = meta.remoteIp ? `remote ${meta.remoteIp} · 总 ${(meta.timeTotal * 1000).toFixed(1)}ms` : '';
}

// ── output pane ──

function renderTabs(): void {
  const so = lastResult?.stdout ?? '';
  const se = lastResult?.stderr ?? '';
  $tabStdout.classList.toggle('active', activeTab === 'stdout');
  $tabStderr.classList.toggle('active', activeTab === 'stderr');
  $stdoutSize.textContent = so ? fmtBytes(bytesOf(so)) : '';
  $stderrSize.textContent = se ? fmtBytes(bytesOf(se)) : '';
  // [美化|原文] 只在 stdout 有可美化 JSON 且当前看的是 stdout 时出现；
  // 切到 stderr 隐藏（该切换与 stderr 无关）。
  const showToggle = prettyText !== null && activeTab === 'stdout';
  $viewToggle.hidden = !showToggle;
  $vtPretty.classList.toggle('active', showToggle && stdoutView === 'pretty');
  $vtRaw.classList.toggle('active', showToggle && stdoutView === 'raw');
}

function renderOutput(): void {
  $output.classList.remove('is-error', 'empty');
  if (!lastResult) {
    $output.classList.add('empty');
    $output.textContent = '暂无输出 —— 输入 curl 命令或直接粘贴 URL，⌘↩ 运行';
    return;
  }
  if (activeTab === 'stderr') {
    const se = lastResult.stderr;
    if (!se) {
      $output.classList.add('empty');
      $output.textContent = '（stderr 为空）';
      return;
    }
    if (se.length > MAX_DISPLAY_CHARS) {
      $output.textContent = `${displaySlice(se, MAX_DISPLAY_CHARS)}\n\n…（输出超过 1 MB 显示上限，已截断；复制/另存仍为完整内容）`;
      return;
    }
    $output.textContent = se;
    return;
  }
  // stdout：美化视图（着色 HTML，长度已由 detectPrettyJson 保证 ≤1MB）。
  if (stdoutView === 'pretty' && prettyHtml !== null) {
    $output.innerHTML = prettyHtml;
    return;
  }
  const text = lastResult.stdout;
  if (!text) {
    $output.classList.add('empty');
    $output.textContent = '（stdout 为空）';
    return;
  }
  if (text.length > MAX_DISPLAY_CHARS) {
    $output.textContent = `${displaySlice(text, MAX_DISPLAY_CHARS)}\n\n…（输出超过 1 MB 显示上限，已截断；复制/另存仍为完整内容）`;
    return;
  }
  $output.textContent = text;
}

/** 复制/另存取「当前视图」的内容：美化视图 = 美化文本，否则原文
 *  （stdout 已剥统计标记 —— 展示/复制/另存一律不带标记）。 */
function activeOutputText(): string {
  if (!lastResult) return '';
  if (activeTab === 'stderr') return lastResult.stderr;
  if (stdoutView === 'pretty' && prettyText !== null) return prettyText;
  return lastResult.stdout;
}

async function copyOutput(): Promise<void> {
  const text = activeOutputText();
  if (!text) { showToast('暂无可复制的输出'); return; }
  try {
    await rpc('clipboard:write', { text });
    showToast(`已复制 ${activeTab}${stdoutView === 'pretty' && activeTab === 'stdout' ? '（美化）' : ''}`);
  } catch (err) {
    showToast(`复制失败：${errMsg(err)}`);
  }
}

async function saveOutput(): Promise<void> {
  const text = activeOutputText();
  if (!text) { showToast('暂无可另存的输出'); return; }
  try {
    // 宿主在取消保存对话框与写入成功两种情况下都返回 null（平台语义），
    // 这里统一提示「已保存」；真正的失败会作为 RPC error 抛出。
    await rpc('dialog:save', { content: text });
    showToast(`已保存 ${activeTab}`);
  } catch (err) {
    showToast(`保存失败：${errMsg(err)}`);
  }
}

// ── history（storage:get/set，ext:<id>: 命名空间）──
// 条目 { id, cmd, ts, exitCode?, durationMs?, httpCode?, pinned?, killed? }；
// 旧条目缺字段按可选渲染，不迁移。顶置（pinned）排最前且不受 50 条上限
// 驱逐 —— 上限只约束非顶置条目。

function isHistEntry(v: unknown): v is HistEntry {
  if (!v || typeof v !== 'object') return false;
  const h = v as Record<string, unknown>;
  return typeof h.cmd === 'string' && typeof h.ts === 'number';
}

/** 顶置在前（各自按时间倒序）、其余按时间倒序且截断到上限。 */
function normalizeHistory(list: HistEntry[]): HistEntry[] {
  const pinned = list.filter((h) => h.pinned).sort((a, b) => b.ts - a.ts);
  const rest = list.filter((h) => !h.pinned).sort((a, b) => b.ts - a.ts).slice(0, HISTORY_CAP);
  return [...pinned, ...rest];
}

async function loadHistory(): Promise<void> {
  try {
    const v = await rpc('storage:get', { key: HISTORY_KEY });
    if (Array.isArray(v)) history = normalizeHistory(v.filter(isHistEntry));
  } catch {
    // 首次运行 / RPC 暂不可用 —— 从空历史开始。
  }
  renderHistory();
}

function saveHistory(): Promise<void> {
  return rpc('storage:set', { key: HISTORY_KEY, value: history })
    .then(() => undefined)
    .catch(() => { showToast('历史保存失败'); });
}

interface HistInfo {
  exitCode?: number;
  durationMs?: number;
  httpCode?: number;
  killed?: boolean;
}

function pushHistory(cmd: string, info: HistInfo): void {
  const c = cmd.trim();
  if (!c) return;
  // 同命令去重（保留最新）；重跑已顶置的命令保持顶置状态。
  const prev = history.find((h) => h.cmd === c);
  const entry: HistEntry = {
    id: prev?.id ?? newHistId(),
    cmd: c,
    ts: Date.now(),
    ...(info.exitCode !== undefined ? { exitCode: info.exitCode } : {}),
    ...(info.durationMs !== undefined ? { durationMs: info.durationMs } : {}),
    ...(info.httpCode !== undefined ? { httpCode: info.httpCode } : {}),
    ...(info.killed ? { killed: true } : {}),
    ...(prev?.pinned ? { pinned: true } : {}),
  };
  history = normalizeHistory([entry, ...history.filter((h) => h.cmd !== c)]);
  void saveHistory();
  renderHistory();
}

function removeHistory(idx: number): void {
  if (idx < 0 || idx >= history.length) return;
  history = history.filter((_, i) => i !== idx);
  void saveHistory();
  renderHistory();
}

function togglePin(idx: number): void {
  const h = history[idx];
  if (!h) return;
  h.pinned = !h.pinned;
  history = normalizeHistory(history);
  void saveHistory();
  renderHistory();
}

const DEL_SVG = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>';
const PIN_SVG = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>';

function renderHistory(): void {
  const q = histFilter.trim().toLowerCase();
  const list = q ? history.filter((h) => h.cmd.toLowerCase().includes(q)) : history;
  $histBadge.textContent = history.length > 0
    ? (q ? `${list.length}/${history.length}` : String(history.length))
    : '';
  $histList.textContent = '';
  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'hist-empty';
    empty.textContent = history.length > 0 ? '没有匹配的历史命令' : '暂无历史 —— 运行过的命令会出现在这里';
    $histList.appendChild(empty);
    return;
  }
  list.forEach((h) => {
    const idx = history.indexOf(h);
    const item = document.createElement('div');
    item.className = h.pinned ? 'hist-item pinned' : 'hist-item';
    item.dataset.idx = String(idx);

    const cmd = document.createElement('div');
    cmd.className = 'hist-cmd';
    cmd.textContent = h.cmd;

    const meta = document.createElement('div');
    meta.className = 'hist-meta';
    // 旧条目可能缺任意元信息字段 —— 全部按可选渲染。
    if (h.killed) {
      const c = document.createElement('span');
      c.className = 'mini-exit killed';
      c.textContent = '已取消';
      meta.append(c);
    } else if (typeof h.exitCode === 'number') {
      const exit = document.createElement('span');
      exit.className = h.exitCode === 0 ? 'mini-exit ok' : 'mini-exit err';
      exit.textContent = h.exitCode === -1 ? '错误' : `exit ${h.exitCode}`;
      meta.append(exit);
    }
    if (typeof h.httpCode === 'number') {
      const http = document.createElement('span');
      http.className = `mini-exit ${httpClass(h.httpCode)}`;
      http.textContent = `http ${h.httpCode === 0 ? '000' : h.httpCode}`;
      meta.append(http);
    }
    if (typeof h.durationMs === 'number') {
      const dur = document.createElement('span');
      dur.className = 'mini-exit';
      dur.textContent = fmtMs(h.durationMs);
      meta.append(dur);
    }
    const time = document.createElement('span');
    time.className = 'hist-time';
    time.textContent = relTime(h.ts);
    time.title = fmtTime(h.ts);
    meta.append(time);

    const pin = document.createElement('button');
    pin.className = 'hist-pin';
    pin.title = h.pinned ? '取消顶置' : '顶置（不受 50 条上限驱逐）';
    pin.innerHTML = PIN_SVG;

    const del = document.createElement('button');
    del.className = 'hist-del';
    del.title = '删除';
    del.innerHTML = DEL_SVG;

    item.append(cmd, meta, pin, del);
    $histList.appendChild(item);
  });
}

function toggleHist(force?: boolean): void {
  const show = force ?? $histPanel.hidden;
  $histPanel.hidden = !show;
  $histBtn.classList.toggle('active', show);
  if (show) {
    renderHistory();
    $histFilter.focus();
  }
}

// ── events ──

$runBtn.addEventListener('click', () => { void (running ? cancel() : run()); });

$statsBtn.addEventListener('click', () => {
  prefs.stats = !prefs.stats;
  savePrefs();
  reflectPrefs();
  setStatus(prefs.stats
    ? '统计注入已开启（下次运行生效；命令自带 -w 时不注入）'
    : '统计注入已关闭（下次运行生效）', 'idle');
});

$silentBtn.addEventListener('click', () => {
  prefs.silentProgress = !prefs.silentProgress;
  savePrefs();
  reflectPrefs();
  setStatus(prefs.silentProgress
    ? '静音进度表已开启（下次运行生效；命令自带 -s 类旗标时不注入）'
    : '静音进度表已关闭（下次运行生效，stderr 将出现 curl 进度表）', 'idle');
});

$vtPretty.addEventListener('click', () => { setStdoutView('pretty'); });
$vtRaw.addEventListener('click', () => { setStdoutView('raw'); });

/** 视图切换同时落偏好 —— 下一次运行默认进所选视图。 */
function setStdoutView(view: 'pretty' | 'raw'): void {
  if (prettyText === null) return;
  stdoutView = view;
  prefs.prettyJson = view === 'pretty';
  savePrefs();
  renderTabs();
  renderOutput();
}

$cmd.addEventListener('input', () => {
  autoGrow();
  renderHighlight();
});
$cmd.addEventListener('scroll', syncScroll);
window.addEventListener('resize', autoGrow);

// ⌘↩ / Ctrl+↩ 运行（document 级：焦点在按钮上时也可用）；运行中再按
// 不重复触发（run() 里有 running 守卫，这里也不转成「取消」—— 误触保护）。
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    void run();
  }
  // ⌘A/ctrl+A 全选：本 app 的 Edit 菜单故意没有 Select All（会截走 webview
  // 的 keydown、破坏主窗 CodeMirror 的 Mod-a），WKWebView 原生 ⌘A 不生效；
  // 外层 shell 的 fallback 又收不到 iframe 内的 keydown（事件不跨 iframe
  // 边界冒泡），所以 iframe 里要自己挂一份（同 useGlobalShortcuts 的守卫）。
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a') {
    const el = e.target as HTMLElement | null;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      e.preventDefault();
      el.select();
    }
  }
});

$tabStdout.addEventListener('click', () => {
  activeTab = 'stdout';
  renderTabs();
  renderOutput();
});
$tabStderr.addEventListener('click', () => {
  activeTab = 'stderr';
  renderTabs();
  renderOutput();
});

$copyBtn.addEventListener('click', () => { void copyOutput(); });
$saveBtn.addEventListener('click', () => { void saveOutput(); });

$histBtn.addEventListener('click', () => toggleHist());
$histClear.addEventListener('click', () => {
  if (history.length === 0) return;
  history = [];
  void saveHistory();
  renderHistory();
});
$histFilter.addEventListener('input', () => {
  histFilter = $histFilter.value;
  renderHistory();
});

$histList.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  const item = target.closest('.hist-item') as HTMLElement | null;
  if (!item) return;
  const idx = Number(item.dataset.idx);
  if (target.closest('.hist-del')) {
    removeHistory(idx);
    return;
  }
  if (target.closest('.hist-pin')) {
    togglePin(idx);
    return;
  }
  const h = history[idx];
  if (!h) return;
  $cmd.value = h.cmd;
  // 程序赋值不触发 input 事件，高亮层要手动重绘。
  autoGrow();
  renderHighlight();
  toggleHist(false);
  $cmd.focus();
  setStatus(`已载入历史命令${typeof h.exitCode === 'number' ? `（上次 exit ${h.exitCode}）` : ''}`, 'idle');
});

// ── bootstrap ──

// ponytail: 主题取一次（env:get）—— fetch 传输层没有推送通道，会话中途切换
// 主题不会实时同步，弹窗按 OS 配色直到下次打开。工具弹窗场景够用。
void (async () => {
  await loadPrefs();
  reflectPrefs();
  await loadHistory();
  void rpc('env:get', {}).then((r) => {
    if (r?.theme === 'light' || r?.theme === 'dark') {
      document.documentElement.dataset.theme = r.theme;
    }
  }).catch(() => {});
  setStatus('就绪 —— ⌘↩ 运行', 'idle');
  autoGrow();
  renderHighlight();
  $cmd.focus();
})();
