/**
 * 订阅中心 S4b（080）：订阅会话**别名**的纯逻辑（不碰磁盘、不取任何宿主状态）。
 *
 * 扩展拿不到 QQ 的 openid / 群号，注册来源或投递时只写 `{ type, id }` 仍认不出
 * 「主人的私聊」和「最近说过话的群」。宿主在 `host.ts` 里把别名解析接进
 * `createSubscriptionApiHooks({ resolveOriginAlias })`，别名值只写在这一份里
 * （单一真相源）：`ext-subscriptions-hooks.ts` 只负责「调依赖 → 非 null 覆盖 → null 按要求处理」，
 * 不知道也不写死任何别名词。
 *
 * 别名：
 *   · 私聊：`{ type:'private', id:'owner' / 'me' / '@owner' / 'private' }`
 *     → 主人的私聊（宿主 `ownerId()`；没配主人 → 解析不到）
 *   · 群：`{ type:'group', id:'recent' / 'recent-group' / 'group:recent' }`
 *     → 最近说过话且有 `group_push` 授权的群（宿主 `resolveRecentGroup()`；没有 → 解析不到）
 *   · 群显式前缀：`{ type:'group', id:'group:<chatId>' }` → `{ type:'group', id:'<chatId>' }`
 *     （`group:` 后面为空 → 解析不到）
 *
 * 其余（真 openid / 真群号 / 其它 type / 非法入参）**不是别名**：`aliasOfOrigin` 返回 null，
 * 由调用方原样直通——「查不到别名」绝不能把普通会话丢掉。
 */

/** 命中的别名：`owner` = 主人私聊；`recentGroup` = 最近授权群；`groupId` = `group:<id>` 去前缀 */
export type OriginAliasHit =
  | { alias: 'owner' }
  | { alias: 'recentGroup' }
  | { alias: 'groupId'; id: string };

/** 私聊主人别名（小写比较；trim 后进行） */
export const PRIVATE_OWNER_ALIASES = ['owner', 'me', '@owner', 'private'];
/** 最近授权群别名（小写比较；trim 后进行） */
export const RECENT_GROUP_ALIASES = ['recent', 'recent-group', 'group:recent'];
/** 群显式前缀：`group:<chatId>` 去前缀后按真群号用 */
export const GROUP_ID_PREFIX = 'group:';

/**
 * 判断 `{ type, id }` 是不是别名；不是（含非对象 / type、id 非字符串 / 未知词）返回 null。
 * 纯函数，不取任何状态。大小写不敏感（`Owner` / `RECENT` 同样认），前后空白先 trim。
 */
export function aliasOfOrigin(raw: any): OriginAliasHit | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.type !== 'string' || typeof raw.id !== 'string') return null;
  const type = raw.type.trim();
  const id = raw.id.trim();
  if (!id || id.length > 320) return null;
  const lower = id.toLowerCase();
  if (type === 'private') {
    return PRIVATE_OWNER_ALIASES.includes(lower) ? { alias: 'owner' } : null;
  }
  if (type === 'group') {
    if (RECENT_GROUP_ALIASES.includes(lower)) return { alias: 'recentGroup' };
    if (lower.startsWith(GROUP_ID_PREFIX)) {
      /** 保留 `<chatId>` 原样（只 trim），大小写不折叠 */
      return { alias: 'groupId', id: id.slice(GROUP_ID_PREFIX.length).trim() };
    }
    return null;
  }
  return null;
}

export type OriginAliasContext = {
  /** 主人 id（宿主 `ownerId()`）；空 = 没配主人 → `owner` 别名解析不到 */
  ownerId?: string;
  /** 最近授权群（宿主 `resolveRecentGroup()`）；空 = 没有 → `recent` 别名解析不到 */
  recentGroup?: string;
};

/**
 * 把别名解析成真实会话 `{ type, id }`（纯函数，上下文由调用方现取后作为值传入）：
 *   · 命中别名且上下文有值 → `{ type: 'private', id: ownerId }` / `{ type: 'group', id: recentGroup }`
 *   · `group:<chatId>` 前缀 → `{ type: 'group', id: chatId }`（剩余为空 → null）
 *   · 命中别名但上下文为空（没配主人 / 没有带授权的群）→ null（「别名解析不到」→ 丢弃 / 拒绝）
 *   · 不是别名 / 非法输入 → null（调用方按「非别名原样直通」处理，**不丢弃**）
 * 返回的只是 `{ type, id }`：`platform` / `botId` / `selfId` 不在这里补，交回 hooks 按既有
 * identity 口径补齐（调用方若返回了平台字段，hooks 以解析结果优先）。
 */
export function resolveOriginAliasSpec(
  raw: any,
  ctx: OriginAliasContext = {},
): { type: 'private' | 'group'; id: string } | null {
  const hit = aliasOfOrigin(raw);
  if (!hit) return null;
  if (hit.alias === 'groupId') return hit.id ? { type: 'group', id: hit.id } : null;
  if (hit.alias === 'owner') {
    const id = String(ctx?.ownerId ?? '').trim();
    return id ? { type: 'private', id } : null;
  }
  const gid = String(ctx?.recentGroup ?? '').trim();
  return gid ? { type: 'group', id: gid } : null;
}
