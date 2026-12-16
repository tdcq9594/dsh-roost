/**
 * 供应链信任：市场索引签名验签（任务 077 · U57 / 审计 E-8）。
 * ==========================================================
 *
 * 为什么需要它：`index.json` 里的 `sha256` 和索引同仓同源，能改索引的人顺手
 * 就能把哈希一起改了。哈希只证明「内容和这份清单一致」，不证明「这份清单是
 * 作者发的」——后者要一把**独立于业务仓的私钥**签发、客户端用内置公钥验签。
 *
 * 与框架 `bot/src/trust.js` 的算法逐条一致（**只读参考，不跨仓 import**：
 * 两仓独立发布、版本不必同步）：
 *   · 规范化：对象键排序、无多余空白、数组保序（`canonicalizeJson`）；
 *   · 签名信封：一行 JSON `{"alg":"ed25519","keyId":"…","sig":"<base64>"}`
 *     （见框架 `scripts/sign.mjs`），也接受裸 base64；
 *   · 验签：Ed25519，`crypto.verify(null, Buffer.from(canonical, 'utf8'), pub, sig)`。
 *
 * 三条口径（与 `ext-market.ts` 的 `tryOne` 对齐）：
 *   1. `verify === false`（用户关了开关）→ `{ ok:true, verified:false, reason:'disabled' }`；
 *   2. 签名**取不到**（网络错误 / 非 2xx / 空内容）→ **降级放行**
 *      `{ ok:true, verified:false, reason:'missing' }`。当前官方索引还没有 `.sig`
 *      文件，默认路径必须走这里，否则市场直接不可用；
 *   3. 签名**拿到了但不合法 / 对不上** → 硬拒绝
 *      `{ ok:false, code:'VERIFY_FAILED', reason }`，绝不能被降级吞掉。
 *
 * 公钥：`EMBEDDED_PUBKEY` 与框架 `trust.js` 同值（32 字节 Ed25519 公钥 base64）。
 * 轮换方式：框架发版更换内置公钥后，同步改这里的常量（或由宿主通过
 * `extensions.marketPubkey` 覆盖）；不要在运行期从网络取公钥，那等于把签名
 * 校验交给同一条通道。
 */
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
/** 与框架 `bot/src/trust.js` 的 `EMBEDDED_PUBKEY` 同值（32 字节公钥直出 base64）。 */
export const EMBEDDED_PUBKEY = 'bqmZDZi/gnW7FppqKCOa5Zvc1XUvT/vw7fiiHR2hcIo=';
/**
 * 规范化：键排序 + 无空白 + 数组保序。
 *
 * 与框架 `trust.js` 的 `canonicalize` 同一套规则（不要换成 `JSON.stringify`：
 * 它按插入顺序输出键，镜像站重新序列化一次验签就会失效）。
 *
 * @param {unknown} v
 * @returns {string}
 */
export function canonicalizeJson(v) {
    if (v === undefined)
        throw new Error('canonicalizeJson 不接受 undefined');
    if (v === null || typeof v !== 'object')
        return JSON.stringify(v);
    if (Array.isArray(v))
        return `[${v.map((x) => canonicalizeJson(x)).join(',')}]`;
    const obj = v;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(',')}}`;
}
/**
 * 把 PEM / 裸 base64 / JWK 统一成 KeyObject（与框架 `trust.js` 的
 * `publicKeyFrom` 同做法：裸 32 字节按 OKP/Ed25519 JWK 导入）。
 *
 * @param {string} text
 */
export function publicKeyFrom(text) {
    const t = String(text ?? '').trim();
    if (!t)
        return null;
    try {
        if (t.includes('BEGIN PUBLIC KEY'))
            return createPublicKey(t);
        const raw = Buffer.from(t, 'base64');
        if (raw.length !== 32)
            return null;
        return createPublicKey({
            key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') },
            format: 'jwk',
        });
    }
    catch {
        return null;
    }
}
/**
 * 解析签名信封。接受字符串（`.sig` 文件原文，可能带换行 / 裸 base64）
 * 或已解析对象 `{ alg, keyId, sig }`。
 *
 * 解析失败 / `alg !== 'ed25519'` / `sig` 为空 → `null`（调用方归
 * `bad_signature`，属于「签名存在但不合法」，必须拒绝）。
 *
 * @param {string|object} raw
 */
export function parseSignature(raw) {
    if (raw && typeof raw === 'object') {
        const o = raw;
        if (String(o.alg ?? '') !== 'ed25519')
            return null;
        const sig = typeof o.sig === 'string' ? o.sig.replace(/\s+/g, '') : '';
        if (!sig)
            return null;
        return { alg: 'ed25519', keyId: String(o.keyId ?? ''), sig };
    }
    if (typeof raw !== 'string')
        return null;
    const t = raw.trim();
    if (!t)
        return null;
    if (t.startsWith('{')) {
        try {
            const o = JSON.parse(t);
            if (!o || typeof o !== 'object')
                return null;
            return parseSignature(o);
        }
        catch {
            return null;
        }
    }
    /** 裸 base64（框架 `parseSig` 兼容清形）：只接受 base64 字符，杂字符算签名非法 */
    const bare = t.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(bare))
        return null;
    return { alg: 'ed25519', keyId: '', sig: bare };
}
/**
 * 验一份索引文本。任何异常都收成 `{ ok:false, reason }`，不抛给上层。
 *
 * @param {{text?:string, sig?:string|object, pubkey?:string}} o
 * @returns {{ok:boolean, keyId?:string, reason?:string}}
 */
export function verifyIndexText({ text, sig, pubkey = '' } = {}) {
    let parsed;
    try {
        parsed = JSON.parse(String(text ?? ''));
    }
    catch {
        return { ok: false, reason: 'bad_index' };
    }
    let canonical;
    try {
        canonical = canonicalizeJson(parsed);
    }
    catch {
        return { ok: false, reason: 'bad_index' };
    }
    const env = parseSignature(sig);
    if (!env)
        return { ok: false, reason: 'bad_signature' };
    /** 空公钥退回内置常量；格式对不上按验签失败处理（不抛） */
    const key = publicKeyFrom(String(pubkey ?? '').trim() || EMBEDDED_PUBKEY);
    if (!key)
        return { ok: false, reason: 'verify_failed' };
    let ok = false;
    try {
        ok = cryptoVerify(null, Buffer.from(canonical, 'utf8'), key, Buffer.from(env.sig, 'base64'));
    }
    catch {
        ok = false;
    }
    if (!ok)
        return { ok: false, reason: 'verify_failed' };
    return { ok: true, keyId: env.keyId };
}
/**
 * 拉 `${url}.sig` 并验签的统一入口（`ext-market.ts` 默认接它）。
 *
 * @param {object} o
 * @param {string} o.url         已通过 `assertSafeIndexUrl` 的索引地址
 * @param {string} o.text        索引正文
 * @param {(url:string, guard?:object)=>Promise<string>} [o.fetchText]
 * @param {string} [o.pubkey]    留空用 `EMBEDDED_PUBKEY`
 * @param {boolean} [o.verify]   `false` = 用户关了验签，直接放行
 * @returns {Promise<{ok:boolean, verified?:boolean, reason?:string, code?:string, why?:string, keyId?:string}>}
 */
export async function verifyIndexWithSig({ url, text, fetchText, pubkey = '', verify = true } = {}) {
    if (verify === false)
        return { ok: true, verified: false, reason: 'disabled' };
    if (typeof fetchText !== 'function')
        return { ok: true, verified: false, reason: 'missing' };
    const sigUrl = `${String(url ?? '')}.sig`;
    /**
     * 取不到签名（404 / 非 2xx / 网络错误）一律降级放行：官方索引当前没有
     * `.sig` 文件。这里只能吞「请求层」错误；拿到文本之后的解析 / 验签失败
     * 走下面的硬拒绝，不能被这里的 catch 吞掉。
     */
    let sigText;
    try {
        sigText = await fetchText(sigUrl);
    }
    catch {
        return { ok: true, verified: false, reason: 'missing' };
    }
    if (typeof sigText !== 'string' || !sigText.trim())
        return { ok: true, verified: false, reason: 'missing' };
    /**
     * 静态服务器 / SPA 回落把未知路径都返回索引正文：拉 `.sig` 拿到的就是索引
     * 本身，并没有「签名」这个东西。按取不到签名降级（否则这种镜像会直接
     * 打不开市场）；真正「签名存在但非法」是拿到的文本不是索引正文、却验不过。
     */
    if (sigText.trim() === String(text ?? '').trim())
        return { ok: true, verified: false, reason: 'missing' };
    const v = verifyIndexText({ text, sig: sigText, pubkey });
    if (v.ok)
        return { ok: true, verified: true, keyId: v.keyId ?? '' };
    return {
        ok: false,
        verified: false,
        code: 'VERIFY_FAILED',
        reason: v.reason || 'verify_failed',
        why: `索引签名存在但验签未通过（${v.reason || 'verify_failed'}）`,
    };
}
/**
 * 安装状态机纯判定（先禁用 → 校验清单 → 通过才启用）。
 *
 *   · 校验通过 → 启用（新装 / 更新都启用）；
 *   · 校验**明确失败** → 保持禁用（更新场景也一样；需重新安装）；
 *   · 校验过程**异常**：更新场景恢复安装前状态（原本启用的不能误留禁用），
 *     新装保持禁用。
 *
 * @param {{verified?:boolean, existed?:boolean, errored?:boolean, priorEnabled?:boolean}} o
 * @returns {{enabled:boolean, action:'enable'|'restore'|'disable'}}
 */
export function settleInstallClient({ verified, existed = false, errored = false, priorEnabled = true } = {}) {
    if (verified === true)
        return { enabled: true, action: 'enable' };
    if (errored && existed) {
        const back = priorEnabled !== false;
        return { enabled: back, action: back ? 'restore' : 'disable' };
    }
    return { enabled: false, action: 'disable' };
}
/**
 * `.trash` 保留上限：保留最新 `keep` 份，返回**应删除**的目录名（旧的在前）。
 *
 * 排序按名字尾部的时间戳（`<id>-<ms>`）；解析不到时间戳的条目按 0 算
 * （最旧，优先清）。纯函数，供 `ext-registry.ts` 与测试共用。
 *
 * @param {Array<string|{name:string, at?:number}>} entries
 * @param {number} [keep]
 * @returns {string[]}
 */
export function pruneTrash(entries, keep = 20) {
    const list = (Array.isArray(entries) ? entries : []).map((e) => {
        if (typeof e === 'string')
            return { name: e, at: -1 };
        return { name: String(e?.name ?? ''), at: Number(e?.at) };
    }).filter((e) => e.name);
    const withAt = list.map((e) => {
        if (Number.isFinite(e.at) && e.at > 0)
            return { name: e.name, at: e.at };
        const m = /-(\d+)$/.exec(e.name);
        return { name: e.name, at: m ? Number(m[1]) : 0 };
    });
    /** 新 → 旧；同时间戳按名字倒序，保证跨平台确定 */
    withAt.sort((a, b) => (b.at - a.at) || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    const limit = Number.isFinite(Number(keep)) ? Math.max(0, Math.floor(Number(keep))) : 20;
    return withAt.slice(limit).map((e) => e.name).reverse();
}
