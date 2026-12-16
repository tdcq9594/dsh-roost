/**
 * `<interruptible>` 标签与打断判定（批 1：纯逻辑，不接任何宿主行为）
 * ===================================================================
 *
 * 模型用 `<interruptible value="false"/>` 声明「这一轮是长任务，别被新消息打断」；
 * 没有标签 = 默认可打断。标签只对模型输出有意义，**绝不能发给用户**——
 * 出站统一在 `applyMemoryMarkers` 里 `stripInterruptibleTags` 摘掉
 * （主回复与 `qq_send` 直发都经过它），代码块里的示例原样保留。
 *
 * 本模块零 IO、无状态：只导出 `parseInterruptibleTag` / `stripInterruptibleTags` /
 * `decideInterrupt` 三个纯函数。代码块判定复用 `outbound-actions.js` 的
 * `codeRanges` / `inCode`（与 `applyMemoryMarkers` 的好感度标签同一口径）。
 */
import { codeRanges, inCode } from './outbound-actions.js';
/** 认可的布尔写法（大小写不敏感） */
const TRUE_WORDS = new Set(['true', '1', 'yes']);
const FALSE_WORDS = new Set(['false', '0', 'no']);
/** 值归一成布尔；认不出（`maybe` / 空 / 数字 2 等）返回 null */
function boolOf(raw) {
    const s = String(raw ?? '').trim().toLowerCase();
    if (TRUE_WORDS.has(s))
        return true;
    if (FALSE_WORDS.has(s))
        return false;
    return null;
}
/**
 * 完整标签的形状（不匹配未闭合的残片）：
 *   · 自闭合：`<interruptible ... />`
 *   · 成对：`<interruptible ...>false</interruptible>` / `<interruptible ...></interruptible>`
 *
 * 属性区限制在单行且不含尖括号，避免残片/漏闭合把后面的正文吞进来；
 * 成对写法的标签内文本只允许空白 + 可选布尔词（对齐 V2 的语法，别的一律不认）。
 */
const COMPLETE_TAG_RE = /<interruptible\b([^<>\n]*?)(?:\/>|>\s*(true|false|0|1|yes|no)?\s*<\/interruptible\s*>)/gi;
/**
 * 从属性区与标签内文本里取布尔值。
 * 属性别名优先（多个时最后一个赋值生效）；没有赋值属性时认裸词（`<interruptible false/>`）；
 * 再退回标签内文本（`<interruptible>false</interruptible>`）。都没有/认不出 → null。
 */
function valueOfTag(attrStr, innerText) {
    const attrs = String(attrStr ?? '');
    let aliasSeen = false;
    let aliasVal = null;
    for (const m of attrs.matchAll(/(?:^|\s)(value|interruptible|allow|enabled)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+))/gi)) {
        aliasSeen = true;
        aliasVal = boolOf(m[2] ?? m[3] ?? m[4] ?? '');
    }
    if (aliasSeen)
        return aliasVal;
    /** 裸布尔：先去掉引号内容，免得把 `x="false"` 这种别的属性值当真 */
    const bare = attrs.replace(/"[^"]*"|'[^']*'/g, ' ');
    for (const tok of bare.split(/\s+/)) {
        if (!tok || tok.includes('='))
            continue;
        const b = boolOf(tok);
        if (b !== null)
            return b;
    }
    const t = String(innerText ?? '').trim();
    return t ? boolOf(t) : null;
}
/**
 * 解析 `<interruptible>` 标签的最终取值。
 *
 * - 支持的写法：`<interruptible value="false"/>`（自闭合主推）、
 *   `<interruptible value="false"></interruptible>`、`<interruptible>false</interruptible>`、
 *   `<interruptible false/>`（裸布尔）；属性别名 `value/interruptible/allow/enabled`；
 *   布尔值 `true/false/0/1/yes/no`（大小写不敏感，带不带引号都认）。
 * - **最后一个有效标签生效**；非法值/无标签 → `null`（忽略，不改默认）。
 * - 代码块（围栏 / 行内反引号）里的标签跳过不解析；未闭合标签忽略。
 *
 * @param raw 模型输出原文
 * @returns true（可打断）/ false（声明不可打断）/ null（没声明，走默认）
 */
export function parseInterruptibleTag(raw) {
    const s = String(raw ?? '');
    if (!s)
        return null;
    const ranges = codeRanges(s);
    let result = null;
    for (const m of s.matchAll(COMPLETE_TAG_RE)) {
        const at = m.index ?? 0;
        if (inCode(at, ranges))
            continue;
        const b = valueOfTag(m[1], m[2]);
        if (b !== null)
            result = b;
    }
    return result;
}
/**
 * 从 `<interruptible` 的 `<` 起，向后扫出这个「残片」的结束位置。
 *
 * 只吃标签语法字符（空白、`属性=值`、裸布尔、`/`、`>`），遇到别的内容就停——
 * 未闭合的 `<interruptible value="false" 正文继续` 不能把后面的正文一起吃掉。
 * 跨行即停（标签不跨行写）。
 */
function fragmentEnd(s, start) {
    const n = s.length;
    let i = start + '<interruptible'.length;
    while (i < n) {
        const ch = s[i];
        if (ch === '>')
            return i + 1;
        if (ch === '/' && s[i + 1] === '>')
            return i + 2;
        if (/\s/.test(ch)) {
            if (ch === '\n' || ch === '\r')
                break;
            i += 1;
            continue;
        }
        const rest = s.slice(i);
        const attr = rest.match(/^[A-Za-z_][\w-]*\s*=\s*(?:"[^"<>\n]*"|'[^'<>\n]*'|[^\s"'<>]*)/);
        if (attr) {
            i += attr[0].length;
            continue;
        }
        const bool = rest.match(/^(?:true|false|0|1|yes|no)(?![A-Za-z0-9_])/i);
        if (bool) {
            i += bool[0].length;
            continue;
        }
        break;
    }
    return i;
}
/**
 * 出站剥离：删掉代码块之外所有 `<interruptible>` 标签（开标签、闭标签、自闭合、大小写混写），
 * 其余内容逐字保留（不 trim、不改换行与空白结构）。
 *
 * - 围栏 / 行内代码里的标签原样保留（模型讲解写法时的示例不能被改）。
 * - 不误伤 `<voice>` / `<say>` / `<<skip>>` / `<<affinity: …>>` / `<<image: …>>` 等现有标签。
 * - 防御性清除两种残片：属性值非法但语法完整的标签，以及未闭合的 `<interruptible …`
 *   行内残片（只吃到标签语法字符为止，不吞后面的正文）。
 * - 空 / 非字符串输入安全返回字符串。
 *
 * @param raw 出站文本
 * @returns 摘掉标签后的文本
 */
export function stripInterruptibleTags(raw) {
    const s = String(raw ?? '');
    if (!s || !/interruptible/i.test(s))
        return s;
    const ranges = codeRanges(s);
    const spans = [];
    const covered = (at) => spans.some(([a, b]) => at >= a && at < b);
    /** ① 语法完整的标签（自闭合 / 成对，含非法属性值——一样不能发给用户） */
    for (const m of s.matchAll(COMPLETE_TAG_RE)) {
        const at = m.index ?? 0;
        if (inCode(at, ranges))
            continue;
        spans.push([at, at + m[0].length]);
    }
    /** ② 落单的闭标签 */
    for (const m of s.matchAll(/<\/interruptible\s*>/gi)) {
        const at = m.index ?? 0;
        if (inCode(at, ranges) || covered(at))
            continue;
        spans.push([at, at + m[0].length]);
    }
    /** ③ 剩下没被覆盖的开标签都是残片（未闭合 / 未成对） */
    for (const m of s.matchAll(/<interruptible\b/gi)) {
        const at = m.index ?? 0;
        if (inCode(at, ranges) || covered(at))
            continue;
        const end = fragmentEnd(s, at);
        if (end > at)
            spans.push([at, end]);
    }
    if (!spans.length)
        return s;
    spans.sort((a, b) => a[0] - b[0]);
    let out = '';
    let last = 0;
    for (const [a, b] of spans) {
        if (a < last)
            continue;
        out += s.slice(last, a);
        last = b;
    }
    out += s.slice(last);
    return out;
}
/**
 * 打断判定（对齐 075 子方案 §4 的判定矩阵；批 1 只定义纯函数，批 2 才接宿主）。
 *
 * 顺序（先到先拒）：
 *   1. `enabled === false` → disabled（开关关全否；缺省视为开）
 *   2. `active` 空 / 非对象 → no_active
 *   3. `active.stage !== 'model'` → stage（preparing/review/sending/done 全不打断）
 *   4. `active.interruptible === false` → locked（**只看 final 值**：标签 `true`
 *      不能解锁宿主锁定轮）
 *   5. `active.superseded === true` → superseded
 *   6. 权限门：私聊（`private`/`c2c`/`dm`，或 `isPrivate === true`）放行；
 *      群聊仅 `bucket === 'owner'`、或 `senderId` 与 `active.senderId` 都非空且相等、
 *      或 `mode === 'must'` 放行；否则 permission
 *   7. 全通过 → allow
 *
 * 字符串比较前统一 `String(x ?? '').trim()`；`kind` 缺省按群聊处理（不放行）。
 */
export function decideInterrupt(input) {
    const { enabled, active, senderId, bucket, mode } = input || {};
    if (enabled === false)
        return { allow: false, reason: 'disabled' };
    if (!active || typeof active !== 'object')
        return { allow: false, reason: 'no_active' };
    if (active.stage !== 'model')
        return { allow: false, reason: 'stage' };
    if (active.interruptible === false)
        return { allow: false, reason: 'locked' };
    if (active.superseded === true)
        return { allow: false, reason: 'superseded' };
    const kind = String(active.kind ?? '').trim().toLowerCase();
    const isPrivate = active.isPrivate === true || kind === 'private' || kind === 'c2c' || kind === 'dm';
    if (isPrivate)
        return { allow: true, reason: 'allow' };
    const who = String(senderId ?? '').trim();
    const bucketName = String(bucket ?? '').trim();
    const activeSender = String(active.senderId ?? '').trim();
    const must = String(mode ?? '').trim() === 'must';
    if (bucketName === 'owner')
        return { allow: true, reason: 'allow' };
    if (who !== '' && activeSender !== '' && who === activeSender)
        return { allow: true, reason: 'allow' };
    if (must)
        return { allow: true, reason: 'allow' };
    return { allow: false, reason: 'permission' };
}
