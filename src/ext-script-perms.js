/**
 * 单文件脚本的权限模型（任务 032）
 * ============================================================
 *
 * ## 先说清楚这不是什么
 *
 * 脚本是 `ui.runtime: "inprocess"` 形态：宿主 `import()` 它，它在**宿主进程里**
 * 跑。这意味着 `import('node:fs')` 永远可用，`process` 永远可达 —— 权限声明
 * **挡不住**这些。
 *
 * 所以这里的定位是三件事，不是沙盒：
 *   1. **可审计约定**：脚本要什么写在声明里，人和机器都读得懂；
 *   2. **安装确认**：落位前逐项摊给用户看，用户点过才装；
 *   3. **默认可见的权限清单**：面板上一直显示它拿了什么，不用翻代码。
 *
 * 真隔离（worker / 子进程 + 显式能力注入）是 C1b，列在后续计划里。
 * **不要**用 `node:vm` 冒充沙盒：vm 不是安全边界，只会给假安全感
 * （脚本拿得到 `this.constructor.constructor('return process')()`）。
 *
 * ## 为什么「未声明就是 undefined」而不是「能用但警告」
 *
 * 警告会被日志淹没，而 `ctx.fs` 存在与否是**代码里一眼看得见**的事实：
 * 脚本作者写 `ctx.fs.read()` 时就知道自己有没有申请过 `fs:data`。
 * 给一个「能用但会记一条 warn」的对象，等于把「有没有授权」这件事
 * 降级成「有没有人去看日志」——那就等于没有。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertSafeUrl } from './ssrf.js';
/**
 * 权限取值是**封闭集合**：认不出来的一律拒装，不做「先放过、以后再说」。
 *
 * 写错一个字母（`fs:data` 写成 `fs:Data`）静默少一个权限，比直接报错难查
 * 得多；而多认一个未定义的权限，等于给未来版本埋一个「现在没人管」的口子。
 */
export const SCRIPT_PERMS = new Set([
    'fs:data',
    'http',
    'llm',
    'panel:action',
    'context:inject',
    'memory:read',
    /**
     * 只读历史消息（045）。名字与扩展侧的 scope `history:read` **刻意一致**：
     * 同一件事在两层叫同一个名字，作者不必记「脚本里叫 history、清单里叫
     * history:read」。
     *
     * 与 `memory:read` 分开的理由同 scope：日记是归纳过的，历史是账本原文。
     */
    'history:read',
]);
/** 单文件入口的字节上限。256 KB 够写几千行业务逻辑，再大说明塞了别的东西。 */
export const SCRIPT_MAX_BYTES = 256 * 1024;
/** 脚本 id：比扩展 id（`^[a-z][a-z0-9-]{1,31}$`）宽一点，但同样只允许小写与横线。 */
export const SCRIPT_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
/** 落位后的入口文件名（固定，不接受索引改写）。 */
export const SCRIPT_ENTRY = 'index.mjs';
/** 落位后的来源记录（与扩展的 `.source.json` 同名不同目录，互不影响）。 */
export const SCRIPT_SOURCE_FILE = '.source.json';
/**
 * 每条权限的**人话解释**。
 *
 * 面板的安装确认弹层与「已装」列表都读这一份：两处各写一份文案，
 * 迟早出现「弹窗说只读、列表说可写」。
 *
 * `risk` 是给确认弹层用的后果描述，`label` 是列表里的短标签。
 */
export const SCRIPT_PERM_INFO = Object.freeze({
    'fs:data': {
        label: '读写自己的数据目录',
        risk: '可以在 <数据目录>/scripts-data/<脚本 id>/ 里读写文件。目录之外的路径会被拒绝。',
    },
    http: {
        label: '出站网络',
        risk: '可以访问外部网络（仍过宿主的内网 / 元数据地址拦截）。它能把你的对话内容发出去。',
    },
    llm: {
        label: '宿主模型',
        risk: '可以调用模型（花你的额度，单次 800 tokens 上限、30 秒超时）。',
    },
    'panel:action': {
        label: '面板动作',
        risk: '可以被面板/命令调用，能发通知、读运行状态，还能以她的身份往指定会话发消息。',
    },
    'context:inject': {
        label: '每轮上下文',
        risk: '每一轮对话都会调用它，它返回的文字会拼进系统提示词 —— 等于能持续影响她的行为。',
    },
    'memory:read': {
        label: '只读记忆',
        risk: '可以检索全部会话的日记（只读、不含向量）。',
    },
    'history:read': {
        label: '只读聊天记录',
        risk: '可以翻**触发它的那个会话**的账本原文（recent / search / around）。不能跨会话，也不能翻别人的私聊。',
    },
});
/** 认不出的权限名也给人话兜底，不让面板出现空白行。 */
function infoOf(name) {
    return SCRIPT_PERM_INFO[name] || { label: String(name), risk: '未知权限（安装会被拒绝）' };
}
/**
 * 归一化权限声明。
 *
 * 三种输入都收：`undefined`（没声明）、数组、逗号 / 空白分隔的字符串
 * （手写 `index.json` 时容易写成 `"fs:data, http"`）。去重保序，
 * 未知项**全部**列出来而不是只报第一个 —— 一次改完比改五次省事。
 *
 * @returns {{ok:boolean, perms:string[], unknown:string[], errors:string[]}}
 */
export function normalizePerms(raw) {
    if (raw === undefined || raw === null)
        return { ok: true, perms: [], unknown: [], errors: [] };
    let list;
    if (typeof raw === 'string') {
        list = raw.split(/[\s,]+/).filter(Boolean);
    }
    else if (Array.isArray(raw)) {
        list = raw;
    }
    else {
        return { ok: false, perms: [], unknown: [], errors: ['permissions 必须是字符串数组'] };
    }
    const perms = [];
    const unknown = [];
    const errors = [];
    for (const [i, v] of list.entries()) {
        if (typeof v !== 'string') {
            errors.push(`permissions[${i}] 不是字符串`);
            continue;
        }
        const name = v.trim();
        if (!name)
            continue;
        if (!SCRIPT_PERMS.has(name)) {
            if (!unknown.includes(name))
                unknown.push(name);
            continue;
        }
        if (!perms.includes(name))
            perms.push(name);
    }
    if (unknown.length) {
        errors.push(`permissions 含未知项：${unknown.join('、')}（允许：${[...SCRIPT_PERMS].join('、')}）`);
    }
    return { ok: errors.length === 0, perms, unknown, errors };
}
/** 这一组权限里有没有它。传 null / undefined（存量扩展）时按「有」处理，见下。 */
export function hasPerm(perms, name) {
    /**
     * `perms == null` = 存量 inprocess 扩展（清单里没有 `permissions` 字段）。
     *
     * 那种扩展按**全量旧行为**跑：不收紧、也不额外给 api —— 收紧等于让
     * 已经在用的扩展突然失效，而它们的代码本来就写着 `import('node:fs')`，
     * 收 `ctx.fs` 根本挡不住任何东西，只是让它们报错。
     *
     * 判断依据必须是「清单里有没有 permissions 字段」，不能看 `runtime`：
     * 两者正交（存量 inprocess 扩展照样是 inprocess）。
     */
    if (perms === undefined || perms === null)
        return true;
    return Array.isArray(perms) && perms.includes(name);
}
/** 面板 / 确认弹层用：把权限数组翻成人话行。 */
export function describePerms(perms) {
    const list = Array.isArray(perms) ? perms : [];
    return list.map((name) => ({ name, ...infoOf(name) }));
}
/**
 * 安装确认文案。
 *
 * 单独抽出来是因为它要同时出现在三处：安装返回值（面板弹层）、日志、
 * 报告。三处各拼一次，迟早不一致。
 */
export function permNotice(id, perms) {
    const rows = describePerms(perms);
    const head = rows.length
        ? `脚本「${id}」要这些权限：`
        : `脚本「${id}」没有申请任何权限（拿不到文件、网络、模型与记忆）。`;
    return [head, ...rows.map((r) => `· ${r.label}（${r.name}）：${r.risk}`)].join('\n');
}
/**
 * 脚本目录与数据目录。
 *
 * 数据目录放在 `<dataDir>/scripts-data/<id>/` 而不是脚本目录里：
 * 脚本目录整体被重装覆盖，用户数据放进去会跟着没。
 */
export function scriptRootOf(dataDir, id) {
    return join(String(dataDir || ''), 'scripts', String(id ?? ''));
}
export function scriptDataRootOf(dataDir, id) {
    return join(String(dataDir || ''), 'scripts-data', String(id ?? ''));
}
/**
 * 只读 / 只写自己数据目录的 fs 门面。
 *
 * 每个路径都 `resolve` 后再 `relative` 回查：字符串层面挡 `..` 不够，
 * `a/../../x` 这种能绕过朴素判断。判据与 `ext-ui.js` 的 `readUiData()`
 * 同口径（那处还要解符号链接，这里没有 realpath 是因为目录可能还不存在）。
 */
function dataFs(dataDir, id) {
    const root = resolve(scriptDataRootOf(dataDir, id));
    const safe = (name) => {
        const abs = resolve(root, String(name ?? ''));
        const back = relative(root, abs);
        if (!back || back === '..' || back.startsWith(`..${sep}`) || isAbsolute(back)) {
            throw new Error('脚本只能读写自己的数据目录');
        }
        return abs;
    };
    return {
        /** 数据目录的绝对路径（脚本自己拼子目录用） */
        dir: root,
        read(name) { return readFileSync(safe(name), 'utf8'); },
        write(name, text) {
            const abs = safe(name);
            mkdirSync(dirname(abs), { recursive: true });
            writeFileSync(abs, String(text ?? ''), 'utf8');
            return abs;
        },
        /** 列目录；目录不存在返回空数组（第一次跑就是这种状态，不该抛） */
        list() {
            try {
                return readdirSync(root, { withFileTypes: true })
                    .filter((d) => d.isFile())
                    .map((d) => d.name);
            }
            catch {
                return [];
            }
        },
        exists(name) {
            try {
                statSync(safe(name));
                return true;
            }
            catch {
                return false;
            }
        },
        remove(name) { rmSync(safe(name), { force: true }); },
    };
}
/**
 * 出站 http 门面。
 *
 * 只包一层 `assertSafeUrl`：协议 / 端口 / 字面 IP / DNS 逐 IP 全都过一遍，
 * 与市场下载同一条口径。**不**给 `allowLoopback` / `allowPrivate`——
 * 脚本不是供应链组件，没有「本机镜像」这种正当理由。
 */
function httpApi() {
    return {
        async fetch(url, opts = {}) {
            const safe = await assertSafeUrl(String(url ?? ''));
            return fetch(safe, opts);
        },
    };
}
/**
 * 按声明拼受限 api。
 *
 * 三条规矩：
 *   · **没声明就不挂键**（`api.fs === undefined`，不是「挂一个会 warn 的对象」）；
 *   · 声明了但宿主没给（`host.llm` / `host.memory` / `host.action` 缺失）→
 *     同样是 `undefined`，**绝不**拿宿主全量对象兜底；
 *   · 宿主侧只接受显式传入的窄接口，不接受「把整个 host 塞进来再挑」——
 *     挑漏一个就是全量泄漏。
 *
 * @param {{id:string, perms?:string[]|null, dataDir?:string, host?:object}} o
 */
export function buildScriptApi({ id, perms, dataDir = '', host = {} } = {}) {
    const list = normalizePerms(perms).perms;
    const api = {};
    const h = host && typeof host === 'object' ? host : {};
    if (list.includes('fs:data'))
        api.fs = dataFs(dataDir, id);
    if (list.includes('http'))
        api.http = httpApi();
    /**
     * 下面三个是宿主注入的**窄接口**，宿主没给就是 undefined。
     * 类型判断写在赋值前，是为了让「宿主传了个字符串」这种事当场变成
     * undefined，而不是等到脚本调用时才炸在半路。
     */
    if (list.includes('llm') && typeof h.llm === 'function')
        api.llm = h.llm;
    if (list.includes('panel:action') && typeof h.action === 'function')
        api.action = h.action;
    if (list.includes('memory:read') && h.memory && typeof h.memory === 'object')
        api.memory = h.memory;
    /**
     * `history`（045）：宿主给的是**已经窄化过的**实现——它自己把 `chatId`
     * 锁在「触发这个脚本的那个会话」上，所以这里只做「声明了才挂」，
     * 不再在这一层做判定（判定需要当前会话，只有宿主知道）。
     */
    if (list.includes('history:read') && h.history && typeof h.history === 'object')
        api.history = h.history;
    return api;
}
/**
 * 脚本总开关。**默认开**（主人 2026-12-11 定）。
 *
 * 读法要宽容：`pruneTo` 只裁键不裁值，手写 `"false"` 字符串在磁盘上是合法的，
 * 而 `!cfg.scripts.enabled` 会把它判成**开**（字符串非空即真）—— 面板显示关、
 * 实际在跑，正是这一批要消灭的那种分裂。所以字符串也认。
 */
export function scriptsEnabled(cfg) {
    const v = cfg?.scripts?.enabled;
    if (typeof v === 'boolean')
        return v;
    if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        if (s === 'false')
            return false;
        if (s === 'true')
            return true;
    }
    if (typeof v === 'number')
        return v !== 0;
    /** 没配过 / 认不出的值：默认开（与 DEFAULTS 一致） */
    return true;
}
export const SCRIPT_RUNTIMES = ['worker', 'inprocess'];
/**
 * 脚本执行形态（053b · S1）。
 *
 * 判定顺序**写死**：
 *   1. `scripts.perScript[id].runtime`（用户显式选过）；
 *   2. 脚本 `.source.json` 里的 `runtime`（安装那一刻按 `scripts.runtime` 写的）；
 *   3. `'inprocess'` —— **存量脚本（PR1 之前装的）走这里**。
 *
 * 第 3 档绝不能退回 `scripts.runtime`：那个默认值是 `'worker'`，
 * 拿它当兜底 = 升级瞬间把用户所有存量脚本切到 worker，违背 S1。
 */
export function resolveScriptRuntime(perEntry, sourceRuntime) {
    const per = perEntry?.runtime;
    if (per === 'worker' || per === 'inprocess')
        return per;
    if (sourceRuntime === 'worker' || sourceRuntime === 'inprocess')
        return sourceRuntime;
    return 'inprocess';
}
/** 脚本内容指纹（落位后用它判「目录里的入口还是不是装下来那一份」）。 */
export function sha256Of(buf) {
    return createHash('sha256').update(buf).digest('hex');
}
