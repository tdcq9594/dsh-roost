/**
 * 插件服务健康视图（批4 · U58-min · 093）
 * ============================================================
 * 零 IO、零依赖的纯逻辑：把宿主既有的静态信号（`extensions.get` 行字段、
 * `extHealth` 预热失败表、`manifestStateOf`、`forceDeny`、`clientStore`、
 * 脚本市场行 + 监督状态）按固定优先级归并成统一的 5 态：
 *
 *   disabled（用户停用 / 撤回）> broken（清单被改 / 预热失败 / 崩溃停用）
 *     > unconfigured（缺必填 / 缺依赖 / 缺令牌）> ok；输入不足 → unknown
 *
 * 文案一律固定中文、不拼 HTML、**不复用原始异常 / 路径 / 密钥**：
 * 入参里的 `loadError.reason`（可能带本机绝对路径）只用作「有错」的判据，
 * 从不进入输出。`reason` 最多 120 字、`configMissing` 的 label 每个最多 24 字。
 *
 * 纯函数：不抛（非法输入按 unknown / null 处理）、不改入参、无全局状态。
 */

export type ServiceStateName = 'ok' | 'disabled' | 'unconfigured' | 'broken' | 'unknown';

export type ServiceState = {
  state: ServiceStateName;
  code: string;
  reason: string;
  hint: string;
};

export type HealthSummary = {
  total: number;
  ok: number;
  disabled: number;
  unconfigured: number;
  broken: number;
  unknown: number;
};

/** reason 上限（字符数，按码点计） */
const MAX_REASON = 120;
/** 单个配置项 label 上限（字符数，按码点计） */
const MAX_LABEL = 24;

function clipChars(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  if (max <= 1) return chars.slice(0, Math.max(0, max)).join('');
  return chars.slice(0, max - 1).join('') + '…';
}

function clipLabel(label: any): string {
  return clipChars(String(label ?? '').trim(), MAX_LABEL);
}

function isPlainObject(v: any): boolean {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function unknownState(): ServiceState {
  return { state: 'unknown', code: 'unknown', reason: '信息不足，无法判定', hint: '查看日志' };
}

function okState(): ServiceState {
  return { state: 'ok', code: 'ok', reason: '本地静态检查通过', hint: '无' };
}

function configMissingState(missing: any[]): ServiceState {
  const labels = missing.map(clipLabel).filter((s) => s !== '');
  const n = missing.length;
  const list = labels.length ? `：${labels.join('、')}` : '';
  return {
    state: 'unconfigured',
    code: 'config_missing',
    reason: clipChars(`缺 ${n} 项必填${list}`, MAX_REASON),
    hint: '去「设置」补齐必填项',
  };
}

/**
 * 判定一个已装扩展的静态服务状态。
 *
 * 优先级（先命中先返回）：`disabled` > `broken` > `unconfigured` > `ok`。
 * 输入至少有一项「可判定的字段」才算检查过，否则 `unknown`。
 *
 * @param input 以下字段全部可选；缺失/类型不对时要容错：
 *   `{ foreign?, hasToken?, configMissing?, loadError?, manifestOk?,
 *      disabledTools?, disabledToken?, revoked?, warm? }`
 *   · `loadError` 为 `extHealth.get(id)` 的返回（对象或 null）
 *   · `manifestOk` 为 `manifestStateOf(id).ok`（true / false；读不到传 undefined）
 *   · `disabledTools`: forceDeny 含 `mcp__<id>__*`
 *   · `disabledToken`: clientStore 里 `ext:<id>` 存在且 enabled 判关
 */
export function classifyExtension(input: any): ServiceState {
  if (!isPlainObject(input)) return unknownState();
  const i = input;

  // 1) disabled：用户主动停用 / 市场撤回 / 令牌停用 —— 不再报故障
  if (i.disabledTools === true) {
    return { state: 'disabled', code: 'disabled_tools', reason: '已被停用，工具调用被拒', hint: '需要时重新安装或恢复该扩展' };
  }
  if (i.revoked === true) {
    return { state: 'disabled', code: 'disabled_revoked', reason: '市场索引已撤回，拒绝运行', hint: '建议卸载；不要继续启用' };
  }
  if (i.disabledToken === true) {
    return { state: 'disabled', code: 'disabled_token', reason: '访问令牌已停用', hint: '重新安装或重新授权签发令牌' };
  }

  const le = i.loadError;
  const hasLoadError = isPlainObject(le);

  // 2) broken：预热/装载失败（非 requires）或安装后清单被改
  if (hasLoadError && le.phase !== 'requires') {
    return { state: 'broken', code: 'warm_failed', reason: '装载/预热失败', hint: '点「重试」；仍失败请查看日志与扩展入口文件' };
  }
  if (i.manifestOk === false) {
    return { state: 'broken', code: 'manifest_changed', reason: 'plugin.json 在安装后被改动', hint: '重新安装以恢复校验与权限确认' };
  }

  // 3) unconfigured：缺必填 / 缺依赖 / 缺令牌
  if (Array.isArray(i.configMissing) && i.configMissing.length > 0) {
    return configMissingState(i.configMissing);
  }
  if (hasLoadError && le.phase === 'requires') {
    // 不复用 loadError.reason（可能带本机路径）；依赖 id 列表不在入参里，用固定句
    return { state: 'unconfigured', code: 'requires_unmet', reason: '依赖未满足', hint: '先安装/启用依赖扩展后重试' };
  }
  if (i.hasToken === false && i.foreign !== true) {
    return { state: 'unconfigured', code: 'token_missing', reason: '尚未签发访问令牌', hint: '重新保存设置或重装以签发令牌' };
  }

  // 4) ok：以上都不成立，且至少一项可判定字段有明确值
  const definite =
    typeof i.foreign === 'boolean' ||
    typeof i.hasToken === 'boolean' ||
    Array.isArray(i.configMissing) ||
    ('loadError' in i && (le === null || isPlainObject(le))) ||
    typeof i.manifestOk === 'boolean' ||
    typeof i.disabledTools === 'boolean' ||
    typeof i.disabledToken === 'boolean' ||
    typeof i.revoked === 'boolean';
  if (definite) return okState();

  // 5) unknown：输入缺失 / 全无有效字段
  return unknownState();
}

/**
 * 判定一个已装脚本的静态服务状态。
 *
 * 只对 `installed === true` 产出状态；未装（或非对象输入）返回 `null`，
 * 调用方据此不附加 `serviceState` 字段。
 *
 * 优先级：`broken`（监督层崩溃/卡住自动停用）> `disabled`（总闸 / 撤回 /
 * 配置停用）> `ok`；installed 但输入全无有效字段 → `unknown`。
 *
 * @param input `{ installed?, disabled?, disabledReason?, revoked?, runtime?,
 *   scriptsEnabled?, crashStreak?, hangStreak?, nextWarmAt? }`
 */
export function classifyScript(input: any): ServiceState | null {
  if (!isPlainObject(input) || input.installed !== true) return null;
  const i = input;
  const streakOf = (v: any): number => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 3;
  };

  // 1) broken：监督层连续崩溃 / 卡住后自动停用（不是用户主动停用）
  if (i.disabled === true && i.disabledReason === 'crash') {
    return {
      state: 'broken', code: 'crash',
      reason: clipChars(`连续崩溃 ${streakOf(i.crashStreak)} 次已停用`, MAX_REASON),
      hint: '点「重试」；再次失败请查看日志',
    };
  }
  if (i.disabled === true && i.disabledReason === 'hang') {
    return {
      state: 'broken', code: 'hang',
      reason: clipChars(`连续卡住 ${streakOf(i.hangStreak)} 次已停用`, MAX_REASON),
      hint: '点「重试」；检查脚本是否有死循环或长阻塞',
    };
  }

  // 2) disabled：总闸关闭 / 索引撤回 / 配置停用
  if (i.scriptsEnabled === false) {
    return { state: 'disabled', code: 'scripts_off', reason: '脚本总开关已关闭', hint: '在脚本段重新打开总开关' };
  }
  if (i.revoked === true) {
    return { state: 'disabled', code: 'disabled_revoked', reason: '市场索引已撤回，拒绝运行', hint: '建议卸载；不要继续启用' };
  }
  if (i.disabled === true) {
    return { state: 'disabled', code: 'disabled_config', reason: '配置中已停用', hint: '点「重试」或检查配置' };
  }

  // 3) ok / unknown：至少要有一项字段可判定
  const definite =
    typeof i.disabled === 'boolean' ||
    typeof i.revoked === 'boolean' ||
    typeof i.scriptsEnabled === 'boolean' ||
    typeof i.runtime === 'string' ||
    (typeof i.disabledReason === 'string' && i.disabledReason !== '');
  if (!definite) return unknownState();
  return okState();
}

/**
 * 汇总多行 `serviceState` 的计数；守恒：六项之和恒等于 `total`。
 * 非法条目计入 `unknown`，空列表/非数组返回全 0。
 */
export function summarizeHealth(list: ServiceState[]): HealthSummary {
  const out: HealthSummary = { total: 0, ok: 0, disabled: 0, unconfigured: 0, broken: 0, unknown: 0 };
  const rows = Array.isArray(list) ? list : [];
  out.total = rows.length;
  for (const item of rows) {
    const s = item && typeof item === 'object' ? (item as any).state : '';
    if (s === 'ok' || s === 'disabled' || s === 'unconfigured' || s === 'broken' || s === 'unknown') {
      out[s] += 1;
    } else {
      out.unknown += 1;
    }
  }
  return out;
}
