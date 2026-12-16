/**
 * 扩展间依赖声明与校验（批4 · U52）
 * ============================================================
 *
 * 零 IO、零依赖、纯逻辑：只处理 `plugin.json` 里的 `requires` 声明与
 * 「已装列表」这份内存快照，不读盘、不联网、不碰日志。
 *
 * 设计要点：
 *   · `EXT_ID_RE` 这里本地复制一份，**不从 `ext-registry` import**——那边要
 *     反向 import 本模块做 `validateManifest`，互相 import 会成环；
 *   · 声明形状只在这里校验（对象/数组、id 合法、非自身、range 是字符串）；
 *     版本范围语法由 `satisfiesVersion` 兜底（解析不了就是不满足），不在这里
 *     拒收新写法；
 *   · 所有导出函数入参异常（null / undefined / 非数组）都不抛，返回空结果。
 */
/** 与 `ext-registry.ts` 的 `EXT_ID_RE` 逐字一致（小写开头、2–32、字母数字短横线）。 */
const EXT_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
/**
 * 声明形状解析。对象 `{ "other": ">=1.0.0" }` 与数组 `["other"]` 都接受；
 * 数组等价于把每一项的值写成 `'*'`。
 */
function parseRequiresShape(raw, selfId) {
    const errors = [];
    const issues = [];
    const requires = {};
    const sid = typeof selfId === 'string' && selfId ? selfId : '';
    const badId = (shown) => {
        const msg = `依赖 id 不合法：${String(shown)}（需匹配 ${EXT_ID_RE}）`;
        errors.push(msg);
        issues.push({ id: sid, kind: 'bad_id', message: msg });
    };
    const selfDep = (key) => {
        const msg = `不能依赖自身「${key}」`;
        errors.push(msg);
        issues.push({ id: sid, kind: 'self', message: msg });
    };
    const badRange = (key, shown) => {
        const msg = `依赖「${key}」的版本范围必须是字符串（收到 ${typeof shown}）`;
        errors.push(msg);
        issues.push({ id: sid, kind: 'bad_range', message: msg });
    };
    if (Array.isArray(raw)) {
        for (const item of raw) {
            if (typeof item !== 'string' || !EXT_ID_RE.test(item)) {
                badId(item);
                continue;
            }
            if (sid && item === sid) {
                selfDep(item);
                continue;
            }
            requires[item] = '*';
        }
    }
    else if (raw && typeof raw === 'object') {
        for (const key of Object.keys(raw)) {
            if (!EXT_ID_RE.test(key)) {
                badId(key);
                continue;
            }
            if (sid && key === sid) {
                selfDep(key);
                continue;
            }
            const val = raw[key];
            if (typeof val !== 'string') {
                badRange(key, val);
                continue;
            }
            requires[key] = val.trim();
        }
    }
    else {
        const msg = 'requires 必须是对象（{ "扩展id": "版本范围" }）或字符串数组';
        errors.push(msg);
        issues.push({ id: sid, kind: 'bad_range', message: msg });
    }
    return { ok: errors.length === 0, requires, errors, issues };
}
/**
 * 归一化 `requires` 声明。`errors` 只报形状 / id / 自身依赖 / 非字符串 range；
 * 范围语法不在这里判（交给 `satisfiesVersion`）。
 *
 * 第二个参数 `selfId` 可选：传了就检查「key 等于自身 id」。
 */
export function normalizeRequires(raw, selfId) {
    const p = parseRequiresShape(raw, selfId);
    return { ok: p.ok, requires: p.requires, errors: p.errors };
}
/** 解析版本号：`v1.2.3` / `1.2.3` / `1.2`（缺位按 0）；非法返回 null。 */
function parseVersion(raw) {
    if (typeof raw !== 'string')
        return null;
    const s = raw.trim();
    if (!s)
        return null;
    const m = /^[vV]?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(s);
    if (!m)
        return null;
    return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}
/** 版本号写了段的个数（`^0` → 1、`^0.0` → 2、`^0.0.0` → 3）。 */
function precisionOf(raw) {
    const s = raw.trim().replace(/^[vV]/, '');
    return s.split('.').length;
}
function cmpVersion(a, b) {
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i])
            return a[i] < b[i] ? -1 : 1;
    }
    return 0;
}
/** 容忍 `1.x` / `1.2.x` / `1.*` 这类通配段：返回半开区间 [low, high)。 */
function parseWildcardRange(raw) {
    if (!/[xX*]/.test(raw))
        return null;
    const m = /^[vV]?(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?$/.exec(raw.trim());
    if (!m)
        return null;
    const majorRaw = m[1];
    if (!/^\d+$/.test(majorRaw))
        return null;
    const major = Number(majorRaw);
    const minorRaw = m[2];
    const isNum = (x) => typeof x === 'string' && /^\d+$/.test(x);
    if (!isNum(minorRaw)) {
        return { low: [major, 0, 0], high: [major + 1, 0, 0] };
    }
    const minor = Number(minorRaw);
    if (!isNum(m[3])) {
        return { low: [major, minor, 0], high: [major, minor + 1, 0] };
    }
    // 三段都是数字时不该走到这里（不含通配），保守返回 null
    return null;
}
/** 判单个比较段（`>=1.2.3` / `^1.2.3` / `~1.2` / `1.x` / `1.2.3`）。解析不了 → false。 */
function satisfiesToken(v, token) {
    if (token === '*' || token === 'x' || token === 'X')
        return true;
    let op = '=';
    let rest = token;
    for (const cand of ['>=', '<=', '^', '~', '>', '<', '=']) {
        if (token.startsWith(cand)) {
            op = cand;
            rest = token.slice(cand.length);
            break;
        }
    }
    rest = rest.trim();
    if (!rest)
        return false;
    const wild = parseWildcardRange(rest);
    if (wild) {
        if (op !== '=')
            return false;
        return cmpVersion(v, wild.low) >= 0 && cmpVersion(v, wild.high) < 0;
    }
    const base = parseVersion(rest);
    if (!base)
        return false;
    if (op === '^') {
        if (cmpVersion(v, base) < 0)
            return false;
        const [maj, min, pat] = base;
        const prec = precisionOf(rest);
        let upper;
        if (maj > 0)
            upper = [maj + 1, 0, 0];
        else if (min > 0)
            upper = [0, min + 1, 0];
        else if (pat > 0)
            upper = [0, 0, pat + 1];
        else if (prec >= 3)
            upper = [0, 0, 1];
        else if (prec === 2)
            upper = [0, 1, 0];
        else
            upper = [1, 0, 0];
        return cmpVersion(v, upper) < 0;
    }
    if (op === '~') {
        if (cmpVersion(v, base) < 0)
            return false;
        const prec = precisionOf(rest);
        const upper = prec === 1 ? [base[0] + 1, 0, 0] : [base[0], base[1] + 1, 0];
        return cmpVersion(v, upper) < 0;
    }
    const c = cmpVersion(v, base);
    if (op === '>=')
        return c >= 0;
    if (op === '<=')
        return c <= 0;
    if (op === '>')
        return c > 0;
    if (op === '<')
        return c < 0;
    return c === 0;
}
/** 把 `>= 1.0.0` 这种「运算符单独一段」拼回去，再按空白/逗号切段。 */
function tokenizeRange(alt) {
    const raw = String(alt).split(/[\s,]+/).filter(Boolean);
    const ops = new Set(['>=', '<=', '>', '<', '=', '^', '~']);
    const out = [];
    for (let i = 0; i < raw.length; i++) {
        if (ops.has(raw[i]) && i + 1 < raw.length) {
            out.push(raw[i] + raw[i + 1]);
            i++;
        }
        else {
            out.push(raw[i]);
        }
    }
    return out;
}
function satisfiesAnd(v, alt) {
    const tokens = tokenizeRange(alt);
    if (!tokens.length)
        return false;
    return tokens.every((t) => satisfiesToken(v, t));
}
/**
 * 版本是否满足范围。空 / `*` / `x` 任意通过；支持精确、`>= <= > < =`、
 * 空格分隔的多个比较符（AND）、`||` 分隔的多个备选（OR）、`^`、`~`、`1.x`。
 * 版本非法或范围解析不了 → false。
 */
export function satisfiesVersion(version, range) {
    if (typeof range !== 'string')
        return false;
    const rt = range.trim();
    if (rt === '' || rt === '*' || rt === 'x' || rt === 'X')
        return true;
    if (typeof version !== 'string')
        return false;
    const v = parseVersion(version);
    if (!v)
        return false;
    return rt.split('||').some((alt) => {
        const part = alt.trim();
        if (!part)
            return false;
        return satisfiesAnd(v, part);
    });
}
/**
 * 把 `installed`（数组或 Map）归一成 id → 条目。
 * 条目既可以是 `{ id, version, enabled?, requires? }`，也可以直接是一份 manifest
 * 或 `{ manifest }` 包装；`requires` / `version` 缺省时从 `manifest` 取。
 */
function entryMapOf(installed) {
    const map = new Map();
    const add = (key, val) => {
        if (!val || typeof val !== 'object')
            return;
        const man = val.manifest && typeof val.manifest === 'object' ? val.manifest : val;
        const k = typeof val.id === 'string' && val.id ? val.id : (typeof key === 'string' ? key : '');
        if (!k)
            return;
        const version = val.version !== undefined ? val.version : man.version;
        const requires = val.requires !== undefined ? val.requires : man.requires;
        map.set(k, { id: k, version, enabled: val.enabled !== false, requires });
    };
    if (installed instanceof Map) {
        for (const [k, val] of installed.entries())
            add(k, val);
    }
    else if (Array.isArray(installed)) {
        for (const val of installed)
            add(val?.id, val);
    }
    return map;
}
/** 从一份 `requires`（对象或数组）里取声明的依赖 id 列表（只收合法 id）。 */
function requiredIdsOf(raw) {
    const out = [];
    const push = (k) => {
        if (typeof k === 'string' && EXT_ID_RE.test(k) && !out.includes(k))
            out.push(k);
    };
    if (Array.isArray(raw)) {
        for (const x of raw)
            push(x);
    }
    else if (raw && typeof raw === 'object') {
        for (const k of Object.keys(raw))
            push(k);
    }
    return out;
}
/**
 * 校验一个扩展的依赖是否满足。
 *
 * - `installed` 支持数组或 Map（条目结构见 `entryMapOf`）；
 * - 未安装 → `missing`；已装但 `enabled === false` → `disabled`；
 *   版本不满足 range → `version`；
 * - 循环依赖：从当前 `id` 出发沿 `installed` 里的 `requires` 做 DFS，
 *   回到栈上任意节点即报 `cycle`（`path` 首尾同 id；含当前扩展参与的环，
 *   也含经由当前扩展可达的其它纯环）；
 * - `manifest` 没有 `requires` → 返回 `[]`（老扩展零变化）。
 */
export function checkRequires(arg = {}) {
    const issues = [];
    const a = arg && typeof arg === 'object' ? arg : {};
    const id = a.id;
    const manifest = a.manifest;
    const installed = a.installed;
    if (!manifest || typeof manifest !== 'object')
        return issues;
    const rawRequires = manifest.requires;
    if (rawRequires === undefined || rawRequires === null)
        return issues;
    const selfId = typeof id === 'string' && id ? id : (typeof manifest.id === 'string' ? manifest.id : '');
    const shape = parseRequiresShape(rawRequires, selfId);
    for (const it of shape.issues)
        issues.push({ ...it, id: selfId });
    const map = entryMapOf(installed);
    for (const dep of Object.keys(shape.requires)) {
        const range = shape.requires[dep];
        const e = map.get(dep);
        if (!e) {
            issues.push({ id: selfId, kind: 'missing', message: `依赖扩展「${dep}」未安装（要求 ${showRange(range)}）` });
            continue;
        }
        if (e.enabled === false) {
            issues.push({ id: selfId, kind: 'disabled', message: `依赖扩展「${dep}」已被禁用` });
            continue;
        }
        if (!satisfiesVersion(e.version, range)) {
            issues.push({
                id: selfId,
                kind: 'version',
                message: `依赖扩展「${dep}」版本 ${e.version === undefined || e.version === null || e.version === '' ? '未知' : String(e.version)} 不满足 ${showRange(range)}`,
            });
        }
    }
    // ———— 循环依赖 ————
    const selfDeps = Object.keys(shape.requires).filter((k) => k !== selfId);
    const adj = (n) => {
        if (n === selfId)
            return selfDeps;
        const e = map.get(n);
        if (!e)
            return [];
        return requiredIdsOf(e.requires).filter((k) => k !== n);
    };
    const reported = new Set();
    const visited = new Set([selfId]);
    const stack = [];
    /** 把环转成规范形（从字典序最小的节点起、首尾补成闭环）用于去重。 */
    const canonical = (path) => {
        const body = path.slice(0, -1);
        let best = 0;
        for (let i = 1; i < body.length; i++)
            if (body[i] < body[best])
                best = i;
        const rot = body.slice(best).concat(body.slice(0, best));
        return rot.concat(rot[0]).join('>');
    };
    const walk = (n) => {
        stack.push(n);
        for (const d of adj(n)) {
            const idx = stack.indexOf(d);
            if (idx >= 0) {
                const path = stack.slice(idx).concat(d);
                // 自环（path 只有两项 [x,x]）已按 self/bad 报过，这里不重复报 cycle
                if (path.length > 2) {
                    const key = canonical(path);
                    if (!reported.has(key)) {
                        reported.add(key);
                        issues.push({ id: selfId, kind: 'cycle', message: `循环依赖：${path.join(' → ')}`, path });
                    }
                }
                continue;
            }
            if (!visited.has(d)) {
                visited.add(d);
                walk(d);
            }
        }
        stack.pop();
    };
    walk(selfId);
    return issues;
}
function showRange(range) {
    const s = String(range ?? '').trim();
    return s === '' ? '*' : s;
}
/**
 * 卸载某个扩展前要拦下谁：返回**直接**依赖它（`requires` 里点名了它）的
 * 已装扩展 id 列表（按 id 字典序）。
 *
 * 口径：只算**直接依赖**（A 依赖 B、B 依赖 X → 卸 X 时只拦 B；B 卸掉后再卸 X
 * 时自然轮到 A）。被禁用的扩展也算——它还在盘上，重新启用就会坏。
 * 不含 `id` 自身；`installed` 非法 / 缺 `id` → `[]`。
 */
export function uninstallBlockers(arg = {}) {
    const a = arg && typeof arg === 'object' ? arg : {};
    const id = a.id;
    const installed = a.installed;
    const target = typeof id === 'string' ? id.trim() : '';
    if (!target)
        return [];
    const map = entryMapOf(installed);
    const out = [];
    for (const [k, e] of map) {
        if (k === target)
            continue;
        if (requiredIdsOf(e.requires).includes(target))
            out.push(k);
    }
    return out.sort();
}
