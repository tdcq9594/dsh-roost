/**
 * 订阅中心 S4b 批 4a（085）：框架原生插件经 `ext.call.request` 调宿主动作的**白名单纯逻辑**。
 *
 * 框架插件（如 media-parser）没有宿主 URL / 令牌，只能走既有的 `ctx.ext.call(extId, action, payload)`
 * （框架 --SSE `ext.call.request`--> 宿主）。宿主在 `host.ts` 的 `handleExtCallRequest` 开头
 * 认出宿主别名（`dsh` / `roost` / `host`）后调本模块解析，再把 `ownerExtId = 'fw:' + pluginId`
 * 合成成 `client.extId` 交给 `subscriptionApi.hooks[action]`——**不暴露任意宿主方法、不签新令牌**。
 *
 * 本模块零 IO、零依赖、无全局状态：不抛异常、不改入参，所有校验都在这里写死（单一真相源）。
 *
 * 白名单动作仅 4 个：`subscriptions.register` / `subscriptions.publish` /
 * `subscriptions.unregister` / `subscriptions.list`。其余一律 `unsupported_action`。
 * `payload.pluginId` 必须匹配 `/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/`（不能含 `:`、空格、`/`、中文、点，≤64 位）。
 */

/** 宿主别名（小写比较；trim 后进行）：框架插件约定写 `dsh`，`roost` / `host` 同义 */
export const HOST_EXT_IDS: readonly string[] = ['dsh', 'roost', 'host'];

/** 白名单动作（与 `/v1/subscriptions/*` 的 4 个 hook 键一一对应） */
export const HOST_EXT_ACTIONS: readonly string[] = [
  'subscriptions.register',
  'subscriptions.publish',
  'subscriptions.unregister',
  'subscriptions.list',
];

/** 框架插件归属前缀：与扩展令牌 `extId` 区分（订阅中心 owners 表里记 `fw:<pluginId>`） */
export const HOST_PLUGIN_PREFIX = 'fw:';

/** pluginId：字母数字开头，只含字母数字 / `_` / `-`，1–64 位 */
const PLUGIN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** 错误文案截断上限 */
const MAX_MSG = 120;

const isPlainObject = (v: any): boolean =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const cut = (s: any, n = MAX_MSG): string => String(s ?? '').slice(0, n);

export type HostExtCall =
  | {
      ok: true;
      action: string;
      pluginId: string;
      ownerExtId: string;
      body?: Record<string, any>;
      query?: Record<string, any>;
      message?: undefined;
    }
  | {
      ok: false;
      error: 'not_host' | 'unsupported_action' | 'bad_plugin_id' | 'bad_payload';
      message: string;
    };

/**
 * 是不是宿主别名（`dsh` / `roost` / `host`，大小写与首尾空白容忍）。
 * 非字符串 / 空串 → false。
 */
export function isHostExtId(extId: any): boolean {
  if (typeof extId !== 'string') return false;
  return HOST_EXT_IDS.includes(extId.trim().toLowerCase());
}

/**
 * 从 payload 里取合法的 `pluginId`；不合法（缺省 / 非字符串 / 不匹配正则）返回 `''`。
 * 纯函数，不抛异常、不改入参。
 */
export function hostPluginIdOf(payload: any): string {
  if (!isPlainObject(payload)) return '';
  const raw = payload.pluginId;
  if (typeof raw !== 'string') return '';
  const id = raw.trim();
  return PLUGIN_ID_RE.test(id) ? id : '';
}

/**
 * 解析一次宿主动作调用。
 *
 * 校验顺序：extId 是宿主别名 → action 在白名单 → payload 是 plain object →
 * pluginId 合法 → `body`（非 list 动作）或 `query`（list 动作）若给出必须是 plain object。
 * 成功时合成 `ownerExtId = 'fw:' + pluginId`，非 list 动作带 `body`、list 动作带 `query`；
 * 另一键不出现在结果里。
 */
export function parseHostExtCall(input: { extId?: any; action?: any; payload?: any }): HostExtCall {
  const rawExtId = input && typeof input === 'object' ? input.extId : undefined;
  if (!isHostExtId(rawExtId)) {
    return {
      ok: false,
      error: 'not_host',
      message: cut(`不是宿主别名：${String(rawExtId ?? '')}`),
    };
  }

  const action = String(input?.action ?? '').trim();
  if (!HOST_EXT_ACTIONS.includes(action)) {
    return {
      ok: false,
      error: 'unsupported_action',
      message: cut(`不支持的宿主动作：${action}`),
    };
  }

  const payload = input?.payload;
  if (!isPlainObject(payload)) {
    return {
      ok: false,
      error: 'bad_payload',
      message: 'payload 必须是对象',
    };
  }

  const pluginId = hostPluginIdOf(payload);
  if (!pluginId) {
    return {
      ok: false,
      error: 'bad_plugin_id',
      message: cut(`pluginId 不合法：${String(payload.pluginId ?? '')}`),
    };
  }
  const ownerExtId = HOST_PLUGIN_PREFIX + pluginId;

  if (action === 'subscriptions.list') {
    const query = payload.query;
    if (query !== undefined && !isPlainObject(query)) {
      return { ok: false, error: 'bad_payload', message: 'query 必须是对象' };
    }
    return { ok: true, action, pluginId, ownerExtId, query };
  }

  const body = payload.body;
  if (body !== undefined && !isPlainObject(body)) {
    return { ok: false, error: 'bad_payload', message: 'body 必须是对象' };
  }
  return { ok: true, action, pluginId, ownerExtId, body };
}
