/**
 * 166 B1：统一异步任务纯逻辑模型（零 fs / 零定时器 / 零第三方依赖）。
 *
 * 覆盖 159 子方案 §3、§4、§5.4、§7 的纯逻辑部分：
 *   · 7 态状态机与合法迁移表、createTask/transition/cancelTask/终态判定；
 *   · start 幂等（dedupeKey / dedupeWindowSec）与全局/同用户并发计数；
 *   · 终态保留裁剪（最近 100 条 / 14 天，active 永不裁）；
 *   · accept/rework/resume/retry 前置校验与 goal 拼接、next/previous 链；
 *   · 脱敏白名单视图 viewOf / summaryOf / statusText / 自然语言取消词 cancelText；
 *   · round guard（每轮最多 1 次 start、status 同轮去重最多 3 次、超限关闭提示）；
 *   · notice 状态机（none/pending/sending/done/expired，attempts 上限、claim 先落盘语义）；
 *   · recoverOnLoad（重启 only interrupted，不自动重跑；sending→done 不重投）。
 *
 * 不接 host / 不注册工具 / 不读写盘；B2 的 runtime 与 host 直接复用本模块。
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  DEFAULT_SUBAGENT_CFG,
  fail,
  TASK_LIMIT,
} from './subagent-bridge.js';

/* ------------------------------------------------------------------ */
/* 常量 / 迁移表                                                        */
/* ------------------------------------------------------------------ */

export const TASK_STATES = Object.freeze([
  'starting', 'running', 'completed', 'failed', 'cancelled', 'timeout', 'interrupted',
] as const);

export const TASK_ACTIVE_STATES = Object.freeze(['starting', 'running'] as const);
export const TASK_TERMINAL_STATES = Object.freeze([
  'completed', 'failed', 'cancelled', 'timeout', 'interrupted',
] as const);

export const TASK_STATE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  starting: '正在派发',
  running: '执行中',
  completed: '执行结束，待验收',
  failed: '失败',
  cancelled: '已取消',
  timeout: '超时',
  interrupted: '中断',
});

export const TASK_TRANSITIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  starting: Object.freeze({
    launch: 'running', fail: 'failed', cancel: 'cancelled', timeout: 'timeout', interrupt: 'interrupted',
  }),
  running: Object.freeze({
    complete: 'completed', fail: 'failed', cancel: 'cancelled', timeout: 'timeout', interrupt: 'interrupted',
  }),
  completed: Object.freeze({}),
  failed: Object.freeze({}),
  cancelled: Object.freeze({}),
  timeout: Object.freeze({}),
  interrupted: Object.freeze({}),
});

export const NOTICE_STATES = Object.freeze(['none', 'pending', 'sending', 'done', 'expired'] as const);
export const TASK_ACTIONS = Object.freeze([
  'start', 'status', 'steer', 'cancel', 'resume', 'retry', 'accept', 'rework',
] as const);

export const TASK_TOOL_NAME = 'roost_task';
export const TASK_TOOL_DESCRIPTION =
  '后台长任务工具 roost_task。默认非强制委派时：仅耗时较长、多步/后台执行时才用；'
  + '闲聊、能直接答的问题、单次搜索/读网页、少量读写、短命令直接自己做，不要派活。'
  + '强制委派生效时主会话默认已无本机/联网/MCP 工具（若开启保留只读工具，仅保留只读探索工具）：脚本、文件读写、长命令、多步任务一律用 roost_task 派给后台子会话，不要自己试工具。'
  + '先回执再 start；接单成败都结束本轮不轮询。'
  + 'action: start 派活（goal 目标/材料/验收）；status 进度；steer 补要求；cancel 取消；'
  + 'resume/retry 按需继续/重做；accept 验收；rework 返工。';

export const TERMINAL_KEEP_MAX = 100;
export const TERMINAL_KEEP_DAYS = 14;

export const ROUND_CLOSED_MESSAGE =
  '本轮到此结束。直接回复处理结果，不再派遣、查询状态或调用其他工具。';
export const CANCEL_CLARIFY_TEXT =
  '你有多个任务正在执行。请发「取消任务 任务编号」指定一个，也可以先问我任务进度。';

/** 159 B4 半版：结果文件未落盘原因枚举 → 中文说明（只用于提示，不含路径/正文） */
export const ARTIFACT_ERROR_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'invalid-name': '文件名不合法',
  'file-exists': '同名文件已存在',
  'too-large': '结果超过 2MB 上限',
  'unsafe-dir': '目标目录不安全',
  'symlink': '目标是符号链接',
  'invalid-task-id': '任务编号格式不安全',
  'no-root': '未配置文件存储目录',
  'io-error': '写入失败',
});

/**
 * 任务结果文件提示句（供给 status/accept/review 提示复用）：
 *   · 落盘成功 → `结果文件已落盘：delegation/files/<taskId>/<filename>（可用 qq_send_file 发送或手动取用）`
 *   · 有 artifactError → `结果文件未落盘：<中文原因>`
 *   · 无 artifact 也无错误 → 空串（不改变既有文案）
 * 绝不输出绝对路径/dataDir/正文。
 */
export function artifactNoticeOf(task: any): string {
  if (!task || typeof task !== 'object') return '';
  const a = task.artifact;
  if (a && typeof a === 'object' && typeof a.path === 'string' && a.path) {
    return `结果文件已落盘：${a.path}（可用 qq_send_file 发送或手动取用）`;
  }
  const err = typeof task.artifactError === 'string' ? task.artifactError : '';
  if (err) return `结果文件未落盘：${ARTIFACT_ERROR_LABELS[err] || err}`;
  return '';
}

const DEFAULT_NOTICE: TaskNotice = Object.freeze({
  state: 'none', attempts: 0, claimedAt: 0, lastError: '',
});

/* ------------------------------------------------------------------ */
/* 类型（宽松 any 接口，运行时形状在 createTask/sanitize 处兜底）          */
/* ------------------------------------------------------------------ */

export interface TaskNotice {
  state?: string;
  attempts?: number;
  claimedAt?: number;
  lastError?: string;
}

export interface Task {
  id: string;
  kind: 'subagent';
  state: string;
  room: string;
  sid: string;
  user: string;
  rank: number;
  login: string;
  botId: string;
  platform: string;
  scope: 'host' | 'workspace';
  agentPreset: string;
  goal: string;
  filename: string;
  child: string;
  cwd: string;
  workdir: string;
  created: number;
  deadline: number;
  startedAt: number;
  endedAt: number;
  result: string;
  error: { code: string; message: string } | null;
  accepted: boolean;
  previous: string | null;
  next: string | null;
  progress: string;
  cleanup: string;
  dedupeKey: string;
  usage: any;
  notice: TaskNotice;
  /** 159 B4 半版：结果文件落盘信息（相对路径不含 dataDir/绝对路径） */
  artifact?: { filename: string; bytes: number; at: number; path: string };
  /** 159 B4 半版：未落盘原因枚举（任务仍为成功终态） */
  artifactError?: string;
  [key: string]: any;
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

/** 允许时钟是数字或函数（纯函数测试注入）；认不出回 Date.now */
function nowOf(v: any): number {
  try {
    const n = typeof v === 'function' ? Number(v()) : Number(v);
    return Number.isFinite(n) ? n : Date.now();
  } catch {
    return Date.now();
  }
}

function intOf(v: any, d: number, lo: number, hi: number): number {
  if (typeof v === 'number' && !Number.isFinite(v)) return d;
  if (typeof v !== 'number' && typeof v !== 'string') return d;
  if (typeof v === 'string' && v.trim() === '') return d;
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

function oneLine(v: any): string {
  return String(v ?? '').replace(/\s+/g, ' ').trim();
}

function stateOf(value: any): string {
  if (typeof value === 'string') return value;
  return value && typeof value === 'object' ? String(value.state ?? '') : '';
}

export function isTaskState(v: any): boolean {
  return typeof v === 'string' && (TASK_STATES as readonly string[]).includes(v);
}

export function isActive(taskOrState: any): boolean {
  return (TASK_ACTIVE_STATES as readonly string[]).includes(stateOf(taskOrState));
}

export function isTerminal(taskOrState: any): boolean {
  return (TASK_TERMINAL_STATES as readonly string[]).includes(stateOf(taskOrState));
}

/* ------------------------------------------------------------------ */
/* dedupeKey / 创建 / 迁移                                              */
/* ------------------------------------------------------------------ */

/** `sha256(room|user|sid|goal.trim()|filename)` 小写 hex */
export function dedupeKeyOf(input: any = {}): string {
  const o = input && typeof input === 'object' ? input : {};
  const raw = [
    String(o.room ?? ''),
    String(o.user ?? ''),
    String(o.sid ?? ''),
    String(o.goal ?? '').trim(),
    String(o.filename ?? ''),
  ].join('|');
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

/**
 * 新建任务记录（state=starting，notice=none）。
 * 不修改入参；不读写盘、不起定时器；`id`/`child` 缺省用 crypto 生成。
 */
export function createTask(input: any = {}): Task {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('createTask 需要对象参数');
  }
  const goal = String(input.goal ?? '').trim();
  if (!goal) throw new TypeError('createTask 需要非空 goal');
  const now = nowOf(input.now);
  const taskTimeoutMin = intOf(input.taskTimeoutMin, DEFAULT_SUBAGENT_CFG.taskTimeoutMin, 1, 180);
  const explicitDeadline = Number(input.deadline);
  const deadline = Number.isFinite(explicitDeadline) && explicitDeadline > 0
    ? explicitDeadline
    : now + taskTimeoutMin * 60_000;
  const filename = String(input.filename ?? '');
  const room = String(input.room ?? '');
  const user = String(input.user ?? '');
  const sid = String(input.sid ?? '');
  const id = String(input.id ?? '').trim() || randomUUID().replace(/-/g, '').slice(0, 12);
  const child = String(input.child ?? '').trim() || randomUUID();
  const usage = input.usage && typeof input.usage === 'object' ? input.usage : null;
  return {
    id,
    kind: 'subagent',
    state: 'starting',
    room,
    sid,
    user,
    rank: Number.isFinite(Number(input.rank)) ? Number(input.rank) : 0,
    login: String(input.login ?? ''),
    botId: String(input.botId ?? ''),
    platform: String(input.platform ?? ''),
    scope: input.scope === 'workspace' ? 'workspace' : 'host',
    agentPreset: String(input.agentPreset ?? '') || DEFAULT_SUBAGENT_CFG.agentPreset,
    goal,
    filename,
    child,
    cwd: String(input.cwd ?? ''),
    workdir: String(input.workdir ?? ''),
    created: now,
    deadline,
    startedAt: 0,
    endedAt: 0,
    result: '',
    error: null,
    accepted: false,
    previous: input.previous ? String(input.previous) : null,
    next: input.next ? String(input.next) : null,
    progress: '',
    cleanup: '',
    dedupeKey: typeof input.dedupeKey === 'string' && input.dedupeKey
      ? input.dedupeKey
      : dedupeKeyOf({ room, user, sid, goal, filename }),
    usage,
    notice: { ...DEFAULT_NOTICE },
  };
}

/**
 * 状态迁移（纯函数）：合法返回新任务对象，非法/终态/未知事件返回 null。
 * 不修改入参；extra 可带 result/error/notice/progress 等；不能篡改 id/state。
 */
export function transition(task: any, event: any, now: any = Date.now(), extra: any = {}): Task | null {
  if (!task || typeof task !== 'object') return null;
  const from = String(task.state ?? '');
  const ev = String(event ?? '');
  const table = TASK_TRANSITIONS[from];
  if (!table) return null;
  const nextState = table[ev];
  if (!nextState) return null;
  const at = nowOf(now);
  const add = extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {};
  const next: any = { ...task, ...add };
  next.id = task.id;
  next.state = nextState;
  if (ev === 'launch') {
    next.startedAt = Number.isFinite(Number(add.startedAt)) && Number(add.startedAt) > 0
      ? Number(add.startedAt)
      : at;
  }
  if ((TASK_TERMINAL_STATES as readonly string[]).includes(nextState)) {
    next.endedAt = Number.isFinite(Number(add.endedAt)) && Number(add.endedAt) > 0
      ? Number(add.endedAt)
      : at;
  }
  return next as Task;
}

/** 取消任务（active→cancelled；终态返回 null） */
export function cancelTask(task: any, now: any = Date.now(), extra: any = {}): Task | null {
  return transition(task, 'cancel', now, extra);
}

/* ------------------------------------------------------------------ */
/* 验收 / 返工 / 续跑链                                                 */
/* ------------------------------------------------------------------ */

export function canAccept(task: any): boolean {
  return Boolean(
    task && typeof task === 'object'
    && task.state === 'completed'
    && task.accepted !== true
    && !task.next,
  );
}

export function canRework(task: any): boolean {
  return canAccept(task);
}

/** resume/retry 仅对可恢复终态、未验收、无 next、cleanup 已确认退出 */
function canRestart(task: any): boolean {
  return Boolean(
    task && typeof task === 'object'
    && ['failed', 'cancelled', 'timeout', 'interrupted'].includes(String(task.state ?? ''))
    && task.accepted !== true
    && !task.next
    && !task.cleanup,
  );
}

export function canResume(task: any): boolean {
  return canRestart(task);
}

export function canRetry(task: any): boolean {
  return canRestart(task);
}

/** 返工指令拼接：旧 goal + 上次结果摘要（≤600 字）+ 返工要求 */
export function reworkGoal(previous: any, requirement: any, opts: any = {}): string {
  const req = String(requirement ?? '').trim();
  if (!req) throw new TypeError('返工要求不能为空');
  const summaryMax = intOf(opts?.summaryMaxChars, 600, 0, 16000);
  const summary = String(previous?.result ?? '').slice(0, summaryMax);
  return `${String(previous?.goal ?? '')}\n上次结果摘要（仅供参考）：${summary}\n返工要求：${req}`;
}

/** 续跑/重试指令拼接：旧 goal + 可选发起人补充 */
export function resumeGoal(previous: any, extra: any = ''): string {
  const base = String(previous?.goal ?? '');
  const add = String(extra ?? '').trim();
  return add ? `${base}\n发起人补充：${add}` : base;
}

export function retryGoal(previous: any, extra: any = ''): string {
  return resumeGoal(previous, extra);
}

/** 续跑专用提示（B2 子会话 prompt 用；纯字符串，不含外部路径拼接） */
export function resumeHint(previous: any): string {
  if (!previous || typeof previous !== 'object') return '';
  return [
    '从上次任务继续。先核实现有产物和执行状态，只做未完成部分。',
    '无法确认有副作用的操作是否执行时，停下并报告，不要重复执行。',
    JSON.stringify({
      state: String(previous.state ?? ''),
      progress: String(previous.progress ?? ''),
      previousDir: String(previous.workdir ?? ''),
    }),
  ].join('\n');
}

/** 建立 next/previous 双向链；返回新对象，不修改入参 */
export function linkTaskChain(previous: any, nextTask: any): { previous: Task; next: Task } {
  if (!previous || typeof previous !== 'object' || !String(previous.id ?? '').trim()) {
    throw new TypeError('linkTaskChain 需要前序任务 id');
  }
  if (!nextTask || typeof nextTask !== 'object' || !String(nextTask.id ?? '').trim()) {
    throw new TypeError('linkTaskChain 需要后续任务 id');
  }
  return {
    previous: { ...previous, next: String(nextTask.id) },
    next: { ...nextTask, previous: String(previous.id) },
  };
}

/* ------------------------------------------------------------------ */
/* 去重 / 并发 / 裁剪                                                   */
/* ------------------------------------------------------------------ */

function matchDedupe(tasks: any[], key: string, now: number, windowMs: number): Task | null {
  if (!key) return null;
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (!t || typeof t !== 'object') continue;
    if (String(t.dedupeKey ?? '') !== key) continue;
    if (t.next) continue;
    if (isActive(t)) return t;
    if (isTerminal(t)) {
      const end = Number(t.endedAt) > 0 ? Number(t.endedAt) : Number(t.created) || 0;
      if (windowMs > 0 && now - end <= windowMs) return t;
    }
  }
  return null;
}

/**
 * start 幂等：活跃同键任务恒命中；终态同键无 next 且结束未超 `dedupeWindowSec` 命中。
 * `candidate` 可为任务对象（取 dedupeKey / 现算）或 key 字符串。
 */
export function findDuplicateStart(tasks: any[], candidate: any, opts: any = {}): Task | null {
  const now = nowOf(opts?.now);
  const windowSec = intOf(opts?.dedupeWindowSec, DEFAULT_SUBAGENT_CFG.dedupeWindowSec, 0, 600);
  const key = typeof candidate === 'string'
    ? candidate
    : String(candidate?.dedupeKey ?? '') || (candidate && typeof candidate === 'object' ? dedupeKeyOf(candidate) : '');
  return matchDedupe(tasks, key, now, windowSec * 1000);
}

export function activeCount(tasks: any[]): number {
  return (Array.isArray(tasks) ? tasks : []).filter((t) => isActive(t)).length;
}

export function activeCountFor(tasks: any[], room: any, user: any): number {
  const r = String(room ?? '');
  const u = String(user ?? '');
  return (Array.isArray(tasks) ? tasks : [])
    .filter((t) => isActive(t) && String(t.room ?? '') === r && String(t.user ?? '') === u).length;
}

export function checkCapacity(tasks: any[], opts: any = {}): any {
  const maxActive = intOf(opts?.maxActive, DEFAULT_SUBAGENT_CFG.maxActive, 1, 12);
  const maxPerUser = intOf(opts?.maxActivePerUser, DEFAULT_SUBAGENT_CFG.maxActivePerUser, 1, 4);
  const active = activeCount(tasks);
  const mine = activeCountFor(tasks, opts?.room, opts?.user);
  if (active >= maxActive || mine >= maxPerUser) {
    return { ...fail(TASK_LIMIT, '并发任务已满，请稍后再试'), active, mine };
  }
  return { ok: true, active, mine };
}

/**
 * 终态裁剪：保留最近 `keep` 条且未超过 `days` 天的终态；active 永不裁；
 * 保持原数组顺序。返回新数组，不修改入参。
 */
export function pruneTasks(tasks: any[], opts: any = {}): Task[] {
  const list = Array.isArray(tasks) ? tasks.filter((t) => t && typeof t === 'object') : [];
  const now = nowOf(opts?.now);
  const keep = intOf(opts?.keep ?? opts?.max, TERMINAL_KEEP_MAX, 0, 100_000);
  const days = intOf(opts?.days, TERMINAL_KEEP_DAYS, 0, 3650);
  const cutoff = now - days * 24 * 3600_000;
  const terminals: Array<{ idx: number; time: number }> = [];
  list.forEach((t, idx) => {
    if (!isTerminal(t)) return;
    const time = Number(t.endedAt) > 0 ? Number(t.endedAt) : (Number(t.created) || 0);
    terminals.push({ idx, time });
  });
  terminals.sort((a, b) => (b.time - a.time) || (a.idx - b.idx));
  const keepIdx = new Set<number>();
  for (const item of terminals) {
    if (keepIdx.size >= keep) break;
    if (item.time < cutoff) break;
    keepIdx.add(item.idx);
  }
  const out: Task[] = [];
  list.forEach((t, idx) => {
    if (isTerminal(t)) {
      if (keepIdx.has(idx)) out.push(t);
    } else {
      out.push(t);
    }
  });
  return out;
}

/* ------------------------------------------------------------------ */
/* 脱敏视图 / 摘要 / 取消词                                             */
/* ------------------------------------------------------------------ */

/** 脱敏白名单视图：不含 goal / result / child / cwd / room / user / login / error.message / progress */
export function viewOf(task: any): any {
  if (!task || typeof task !== 'object') return null;
  const created = Number(task.created) > 0 ? Number(task.created) : 0;
  const endedAt = Number(task.endedAt) > 0 ? Number(task.endedAt) : 0;
  const notice = normalizeNotice(task.notice);
  const result = typeof task.result === 'string' ? task.result : '';
  const goal = typeof task.goal === 'string' ? task.goal : '';
  return {
    id: String(task.id ?? ''),
    state: String(task.state ?? ''),
    accepted: task.accepted === true,
    scope: String(task.scope ?? ''),
    created,
    endedAt,
    ms: endedAt > 0 && created > 0 ? Math.max(0, endedAt - created) : 0,
    previous: task.previous ?? null,
    next: task.next ?? null,
    notice: { state: notice.state, attempts: notice.attempts },
    errorCode: task.error && typeof task.error === 'object' ? String(task.error.code ?? '') : '',
    hasResult: result.length > 0,
    resultChars: result.length,
    goalChars: goal.length,
    cleanup: String(task.cleanup ?? ''),
    ...(task.artifact && typeof task.artifact === 'object' ? {
      artifact: {
        path: String(task.artifact.path ?? ''),
        filename: String(task.artifact.filename ?? ''),
        bytes: Math.max(0, Number(task.artifact.bytes) || 0),
      },
    } : {}),
    ...(typeof task.artifactError === 'string' && task.artifactError
      ? { artifactError: task.artifactError }
      : {}),
  };
}

/** 单条任务摘要（模型 status 用；保留截断后的目标/结果，供模型判断） */
export function summaryOf(task: any, opts: any = {}): string {
  if (!task || typeof task !== 'object') return '';
  const now = nowOf(opts?.now);
  const label = task.accepted === true ? '已验收' : (TASK_STATE_LABELS[String(task.state)] || String(task.state ?? ''));
  const goal = oneLine(task.goal).slice(0, 60);
  let body = '';
  if (isActive(task)) {
    const elapsed = Math.max(0, Math.floor((now - (Number(task.created) || now)) / 1000));
    body = `已用 ${elapsed} 秒${task.progress ? ' ' + oneLine(task.progress) : ''}`;
  } else if (task.state === 'completed') {
    body = oneLine(task.result).slice(0, 600);
  } else {
    const err = task.error && typeof task.error === 'object'
      ? String(task.error.message ?? task.error.code ?? '')
      : String(task.error ?? '');
    body = oneLine(err || task.result).slice(0, 600);
  }
  const artifactNotice = artifactNoticeOf(task);
  if (artifactNotice) body = `${body || ''}${body ? ' · ' : ''}${artifactNotice}`;
  return [
    task.id,
    label,
    goal,
    body,
    task.cleanup,
    task.next && `后续任务 ${task.next}`,
  ].filter(Boolean).join(' · ');
}

/** 任务列表文本（可选按 room/user/sid/login 过滤，最多最近 limit 条倒序） */
export function statusText(tasks: any[], opts: any = {}): string {
  const o = opts && typeof opts === 'object' ? opts : {};
  const limit = intOf(o.limit, 10, 1, 50);
  const list = (Array.isArray(tasks) ? tasks : []).filter((t) => {
    if (!t || typeof t !== 'object') return false;
    if (o.room !== undefined && String(t.room ?? '') !== String(o.room)) return false;
    if (o.user !== undefined && String(t.user ?? '') !== String(o.user)) return false;
    if (o.sid !== undefined && String(t.sid ?? '') !== String(o.sid)) return false;
    if (o.login !== undefined && String(t.login ?? '') !== String(o.login)) return false;
    return true;
  });
  const lines = list.slice(-limit).reverse().map((t) => summaryOf(t, o)).filter(Boolean);
  return lines.length ? lines.join('\n') : '没有对应的任务';
}

const CANCEL_RE =
  /^(?:(?:算了吧?[，,\s]*)?(?:不做了|不用做了|取消任务|停止任务|别做了)|算了吧?)(?:\s*[#＃]?\s*([a-f0-9]{12}))?[啊吧了。！!～~\s]*$/i;

/** 解析自然语言取消短语：返回 {matched, id}。不匹配返回 {matched:false, id:null} */
export function parseCancelText(text: any): { matched: boolean; id: string | null } {
  const s = String(text ?? '').trim();
  if (!s) return { matched: false, id: null };
  const m = CANCEL_RE.exec(s);
  if (!m) return { matched: false, id: null };
  return { matched: true, id: m[1] ? String(m[1]).toLowerCase() : null };
}

/**
 * 自然语言取消：短语匹配后找该 room+user 的 active 任务（可带 12 位 id）。
 *   · 唯一命中 → { matched:true, status:'cancelled', id, task(next), message }
 *   · 多个命中 → { matched:true, status:'clarify', ids, message: CANCEL_CLARIFY_TEXT }
 *   · 短语不匹配 → { matched:false, reason:'no_phrase' }
 *   · 短语匹配但无对应 active → { matched:false, reason:'no_active' }（放行给普通对话/模型）
 */
export function cancelText(input: any = {}): any {
  const o = input && typeof input === 'object' ? input : {};
  const parsed = parseCancelText(o.text);
  if (!parsed.matched) return { matched: false, reason: 'no_phrase' };
  const tasks = Array.isArray(o.tasks) ? o.tasks : [];
  const matches = tasks.filter((t) => {
    if (!t || typeof t !== 'object' || !isActive(t)) return false;
    if (o.room !== undefined && String(t.room ?? '') !== String(o.room)) return false;
    if (o.user !== undefined && String(t.user ?? '') !== String(o.user)) return false;
    if (parsed.id && String(t.id) !== parsed.id) return false;
    return true;
  });
  if (!matches.length) return { matched: false, reason: 'no_active' };
  if (matches.length > 1) {
    return {
      matched: true,
      status: 'clarify',
      ids: matches.map((t) => t.id),
      message: CANCEL_CLARIFY_TEXT,
    };
  }
  const target = matches[0];
  const next = cancelTask(target, nowOf(o.now));
  return {
    matched: true,
    status: 'cancelled',
    id: target.id,
    task: next,
    message: `已请求中止 ${target.id}`,
  };
}

/* ------------------------------------------------------------------ */
/* Round guard（每轮防重复派活/轮询）                                    */
/* ------------------------------------------------------------------ */

export function createRoundGuard(): any {
  return {
    closed: false,
    stopped: false,
    reason: '',
    reply: '',
    pending: false,
    blocked: 0,
    starts: 0,
    steps: 0,
    statusTotal: 0,
    statusIds: new Set<string>(),
  };
}

/** 工具调用前检查（会置 pending / 计数）；拒绝时返回 {ok:false, code, message} */
export function roundBefore(guard: any, action: any, id: any = ''): any {
  if (!guard || typeof guard !== 'object') {
    return { ok: false, code: 'ROUND_CLOSED', message: ROUND_CLOSED_MESSAGE };
  }
  const act = String(action ?? '');
  if (guard.stopped || guard.closed) {
    guard.blocked = (Number(guard.blocked) || 0) + 1;
    if (guard.blocked >= 2) guard.stopped = true;
    return { ok: false, code: 'ROUND_CLOSED', message: guard.reply || ROUND_CLOSED_MESSAGE };
  }
  if (guard.pending) {
    return { ok: false, code: 'ROUND_BUSY', message: '已有任务调用正在处理，不要并行提交或轮询。' };
  }
  const key = String(id ?? '');
  if (act === 'status') {
    const seen = guard.statusIds instanceof Set ? guard.statusIds : new Set<string>();
    guard.statusIds = seen;
    if (seen.has(key) || seen.has('') || (Number(guard.statusTotal) || 0) >= 3) {
      guard.closed = true;
      guard.reason = '重复查询';
      guard.reply = '本轮已查询，请使用已有结果。' + ROUND_CLOSED_MESSAGE;
      return { ok: false, code: 'ROUND_STATUS_LIMIT', message: guard.reply };
    }
  }
  if (act === 'start' && (Number(guard.starts) || 0) >= 1) {
    guard.closed = true;
    guard.reason = '每轮最多一次派活';
    guard.reply = ROUND_CLOSED_MESSAGE;
    return { ok: false, code: 'ROUND_CLOSED', message: guard.reply };
  }
  guard.pending = true;
  if (act === 'status') {
    const seen = guard.statusIds instanceof Set ? guard.statusIds : new Set<string>();
    seen.add(key);
    guard.statusIds = seen;
    guard.statusTotal = (Number(guard.statusTotal) || 0) + 1;
  }
  if (act === 'start') guard.starts = (Number(guard.starts) || 0) + 1;
  return { ok: true };
}

/**
 * 工具调用后收尾：status 成功不关闭本轮；任何非 status 动作（含失败）或 status 失败
 * 都置 closed；失败时把原因拼进固定收尾提示。
 */
export function roundAfter(guard: any, action: any, result: any = null): any {
  if (!guard || typeof guard !== 'object') return guard;
  guard.pending = false;
  const act = String(action ?? '');
  const failed = Boolean(result && result.ok === false);
  if (act === 'status' && !failed) return guard;
  guard.closed = true;
  if (failed) {
    guard.reason = guard.reason || '任务调用失败';
    const msg = String(result?.message ?? '').trim();
    guard.reply = `${msg} ${ROUND_CLOSED_MESSAGE}`.trim();
  } else if (!guard.reply) {
    guard.reason = guard.reason || '已处理';
    guard.reply = ROUND_CLOSED_MESSAGE;
  }
  return guard;
}

/** 模型步数计数：closed 后每条 assistant 消息步数 +1，≥2 停本轮（防死循环） */
export function roundStep(guard: any): boolean {
  if (!guard || typeof guard !== 'object') return false;
  if (guard.closed) {
    guard.steps = (Number(guard.steps) || 0) + 1;
    if (guard.steps >= 2) guard.stopped = true;
  }
  return Boolean(guard.stopped);
}

/* ------------------------------------------------------------------ */
/* notice 状态机                                                        */
/* ------------------------------------------------------------------ */

export function normalizeNotice(raw: any): Required<TaskNotice> {
  const n = raw && typeof raw === 'object' ? raw : {};
  const state = (NOTICE_STATES as readonly string[]).includes(String(n.state)) ? String(n.state) : 'none';
  const attemptsNum = Number(n.attempts);
  const claimedNum = Number(n.claimedAt);
  return {
    state,
    attempts: Number.isFinite(attemptsNum) ? Math.max(0, Math.floor(attemptsNum)) : 0,
    claimedAt: Number.isFinite(claimedNum) ? Math.max(0, Math.round(claimedNum)) : 0,
    lastError: String(n.lastError ?? '').replace(/\s+/g, ' ').trim().slice(0, 160),
  };
}

/** 任务进入终态时置通知待发；done/expired 为定局，不再重开 */
export function markNoticePending(task: any, _now: any = Date.now()): any {
  if (!task || typeof task !== 'object') return task;
  const n = normalizeNotice(task.notice);
  if (n.state === 'done' || n.state === 'expired') return task;
  return {
    ...task,
    notice: { ...n, state: 'pending', claimedAt: 0, lastError: '' },
  };
}

/**
 * 认领一次通知发送：pending→sending、attempts+1、claimedAt=now。
 * 调用方必须**先落盘**这个返回值再唤醒；失败返回 `{ok:false, code, task}`。
 * `noticeRetries` 为 0 或 attempts 已达上限 → NOTICE_EXHAUSTED（task 置 expired）。
 */
export function claimNotice(task: any, now: any = Date.now(), opts: any = {}): any {
  if (!task || typeof task !== 'object') {
    return { ok: false, code: 'NOTICE_NOT_PENDING', message: '任务对象无效', task };
  }
  const n = normalizeNotice(task.notice);
  const maxAttempts = intOf(opts?.noticeRetries, DEFAULT_SUBAGENT_CFG.noticeRetries, 0, 10);
  if (n.state === 'expired') {
    return { ok: false, code: 'NOTICE_EXHAUSTED', message: '任务通知重试次数已用尽', task };
  }
  if (n.state !== 'pending') {
    return { ok: false, code: 'NOTICE_NOT_PENDING', message: '当前没有待发送的任务通知', task };
  }
  if (n.attempts >= maxAttempts) {
    return {
      ok: false,
      code: 'NOTICE_EXHAUSTED',
      message: '任务通知重试次数已用尽',
      task: expireNotice(task, now, n.lastError || '重试次数用尽'),
    };
  }
  return {
    ok: true,
    task: {
      ...task,
      notice: { ...n, state: 'sending', attempts: n.attempts + 1, claimedAt: nowOf(now), lastError: '' },
    },
  };
}

/** 通知发送成功：sending→done（其他状态不动） */
export function noticeSucceeded(task: any, now: any = Date.now()): any {
  if (!task || typeof task !== 'object') return task;
  const n = normalizeNotice(task.notice);
  if (n.state !== 'sending') return task;
  return { ...task, notice: { ...n, state: 'done', claimedAt: nowOf(now), lastError: '' } };
}

/** 通知发送失败：sending 回到 pending 供重试；attempts 达上限转 expired */
export function noticeFailed(task: any, now: any = Date.now(), error: any = '', opts: any = {}): any {
  if (!task || typeof task !== 'object') return task;
  const n = normalizeNotice(task.notice);
  if (n.state !== 'sending') return task;
  const maxAttempts = intOf(opts?.noticeRetries, DEFAULT_SUBAGENT_CFG.noticeRetries, 0, 10);
  const msg = oneLine(typeof error === 'object' && error ? (error.message ?? error.code ?? '') : error).slice(0, 160);
  if (n.attempts >= maxAttempts) {
    return {
      ...task,
      notice: { ...n, state: 'expired', claimedAt: 0, lastError: msg || n.lastError },
    };
  }
  return {
    ...task,
    notice: { ...n, state: 'pending', claimedAt: 0, lastError: msg || n.lastError },
  };
}

/** 通知过期（授权失效/会话变化/重试耗尽）：置 expired */
export function expireNotice(task: any, _now: any = Date.now(), reason: any = ''): any {
  if (!task || typeof task !== 'object') return task;
  const n = normalizeNotice(task.notice);
  const why = oneLine(reason).slice(0, 160);
  return { ...task, notice: { ...n, state: 'expired', claimedAt: 0, lastError: why || n.lastError } };
}

/** 重启恢复通知：sending→done（可能已投递，永不重发）；其余保持 */
export function noticeAfterRestart(task: any): any {
  if (!task || typeof task !== 'object') return task;
  const n = normalizeNotice(task.notice);
  if (n.state !== 'sending') return task;
  return { ...task, notice: { ...n, state: 'done' } };
}

/* ------------------------------------------------------------------ */
/* 启动加载恢复（不重跑）                                                */
/* ------------------------------------------------------------------ */

/**
 * 读盘后恢复：
 *   · starting/running → interrupted（error.code=INTERRUPTED_RESTART，result 写明未自动重跑），
 *     endedAt=now，notice 置 pending 供后续唤醒告知；
 *   · 其他终态（failed/cancelled/timeout/completed/interrupted）一律不改、不新建/不重跑；
 *   · notice.state==='sending' → done（可能已投递，at-most-once，永不重发）；
 *   · pending 保留待调度（B1 无调度器）。
 * 返回 `{ tasks, recovered }`，不修改入参数组/对象。
 */
export function recoverOnLoad(tasks: any[], opts: any = {}): { tasks: Task[]; recovered: number } {
  const now = nowOf(opts?.now);
  let recovered = 0;
  const out: Task[] = [];
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (!t || typeof t !== 'object') continue;
    let next: any = t;
    let changed = false;
    if (isActive(t)) {
      const notice = normalizeNotice(t.notice);
      const interrupted = transition(t, 'interrupt', now, {
        result: '进程重启，未自动重跑。',
        error: { code: 'INTERRUPTED_RESTART', message: '进程重启，未自动重跑' },
        notice: { ...notice, state: 'pending', claimedAt: 0 },
      });
      if (interrupted) {
        next = interrupted;
        changed = true;
      }
    } else if (next.notice && next.notice.state === 'sending') {
      next = { ...next, notice: { ...normalizeNotice(next.notice), state: 'done' } };
      changed = true;
    }
    if (changed) recovered += 1;
    out.push(next);
  }
  return { tasks: out, recovered };
}
