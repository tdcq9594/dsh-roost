/* ---------------- 会话 ---------------- */

/* ---------------- 能力 ---------------- */

/**
 * 「能力」页：谁、在哪个群、能调什么。
 *
 * 第一版是**只读**的，只回答一个问题：「它手里现在有什么，分别给了谁」。
 *
 * 为什么先做只读版：这三十多个工具是宿主插件自动继承来的，
 * `gh_*` / `ops_*` / `mcp__*` 在装插件那天就挂上了，主人根本没配过。
 * 先把这件事摆出来，本身就是一次安全改进——而且不改任何行为，零风险。
 *
 * 开关、分群、配额留到后面几版；这一版只有「看」和「启用」。
 */
/** 四个档位：id / 名字 / 一句话说明。CapsTab 和弹窗都要用，提到外面 */
/**
 * 五个可配档位，**对齐框架的 0/1/2/3 等级**。
 *
 * 之前只有主人/管理员/群成员三张卡，把群管和助手一起折进了群成员——
 * 主人在框架里给某人配了 3 级，到这儿跟路人一个待遇。
 */
const CAP_BUCKETS = [
  ['owner', '主人', '你自己'],
  ['admin', '管理员', '框架里配的，跨群有效'],
  ['manager', '群管', '这个群的管理员'],
  ['helper', '助手', '这个群里帮忙的人'],
  ['member', '群成员', '其他所有人'],
]

/**
 * 兜底档：**写死不可配**。
 *
 * 它表示「拿不到权限信息」（插件没给、字段坏了、版本对不上）。
 * 做成可配置就等于留了一个能手动放开的开关，而这一档恰恰是
 * 出问题时的最后一道闸——保持只给聊天，别给它任何操作入口。
 */
const CAP_FALLBACK = ['unknown', '身份不明', '认不出来的，固定只给聊天']

/**
 * 通配匹配，和 `capabilities.js` 的 `matchPattern` **同语义**（`*` 跨任意字符）。
 *
 * 前端只需要判断「这条 `deny` 有没有盖住这个工具」，不需要完整策略计算。
 * 两套实现是不得已（前端拿不到那个函数），所以测试里用同一组样例
 * 两边各跑一遍——语义漂了会被抓住。
 */
function matchPat(name, pattern) {
  if (pattern === '*') return true
  if (!pattern.includes('*')) return pattern === name
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp('^' + pattern.split('*').map(esc).join('[\\s\\S]*') + '$').test(name)
}

/**
 * 勾选 / 取消一个工具之后，这一档的 `defaults` 该变成什么样。
 *
 * **纯函数，单独导出给测试**——这段逻辑出过两次事，而且两次都
 * 「渲染正常、不报错」，只有真点一下才看得出来，所以必须能断言。
 *
 * 四种情况要分清，混掉任何一种都会「界面变了、权限没变」：
 *
 *   · 该档有具体 `allow`  → 加 / 减那一项
 *   · 该档是 `*`          → 取消时先展开成具体清单再减（`*` 是无限集，
 *                           没有「除了某个」的写法）；勾上时不用动
 *   · 该档**没有** `allow` → 它在继承更低档。加一项写 `[name]`（增量，
 *                           继承照旧）；**取消一项只能写 `deny`**——
 *                           写 `allow: []` 的语义是「这一档整档清零」
 *   · 该档有 `deny`       → 勾上时要先把盖住它的那条去掉，否则勾了也没用
 *
 * @param {object} o
 * @param {object} o.cur      这一档当前的配置（可能没有 allow / deny）
 * @param {string} o.name     工具名
 * @param {boolean} o.on      true = 勾上
 * @param {string[]} o.expanded 该档 `*` 展开后的实际清单（取消 `*` 里的某一项要用）
 * @returns {object} 新的那一档配置（不含其它档）
 */
function planToolToggle({ cur, name, on, expanded }) {
  const src = cur && typeof cur === 'object' ? cur : {}
  /** `null` = 没有 `allow` 字段（继承更低档），和空数组不是一回事 */
  let allow = Array.isArray(src.allow) ? [...src.allow] : null
  let deny = Array.isArray(src.deny) ? [...src.deny] : []

  if (on) {
    /** `deny` 会盖住 `allow`：想勾上，先去掉盖着它的那条 */
    deny = deny.filter((p) => !matchPat(name, p))
    if (allow === null) allow = [name]
    else if (!allow.includes('*') && !allow.includes(name)) allow.push(name)
  } else if (allow === null) {
    if (!deny.some((p) => matchPat(name, p))) deny.push(name)
  } else if (allow.includes('*')) {
    allow = (Array.isArray(expanded) ? expanded : []).filter((n) => n !== name)
  } else {
    allow = allow.filter((n) => n !== name)
  }

  const next = { ...src }
  if (allow === null) delete next.allow
  else next.allow = allow
  if (deny.length) next.deny = deny
  else delete next.deny
  return next
}

export { CAP_BUCKETS, CAP_FALLBACK, matchPat, planToolToggle }
