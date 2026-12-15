/**
 * 阶段 5：面板后端聚合（扩展清单 / usage / 客户端 / 诊断 / 状态）
 * ============================================================
 *
 * 这一层只做「把已经存在的东西摆到面板上」，不新增权限、不改策略：
 *   · 清单与 usage 来自 1.1 的 `ext-registry`；
 *   · 客户端令牌来自 3.2 的 `createClientStore`（只存 hash）；
 *   · 档位与 deny 规则来自 `capabilities` / `quota` / `ext-memory`；
 *   · 鉴权失败与令牌重建来自 3.2 的审计事件。
 *
 * 设计约束：
 *   · 零外部依赖，`dir` 可注入，测试一律用临时目录；
 *   · 面板响应**永不返回**令牌明文或 hash；明文只在 `createClient()` 的
 *     返回值里出现一次（一次性显示，之后再也读不出来）；
 *   · `usage` 写回是原子写；市场装扩展（有 `.source.json`）编辑后必须让
 *     `sha256` 失效并标注，用户手写目录没有校验和、不适用；
 *   · 「扩展鉴权失败」只认后端审计事件 `ext.auth_failed`，**不认**
 *     官方 `waiting-credentials`（v3.6 已证零命中）。
 */
import fs from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { dataDir } from './config.js';
/**
 * 令牌的启停同走统一口径：`clients.json` 是可手改的文件，写成字符串
 * `"false"` 时 `!== false` 判成「仍然有效」，等于关掉了一个还能用的令牌。
 */
import { isOff } from './toggle.js';
import { writeJsonAtomic as writeJsonAtomicShared } from './atomic.js';
import { BUCKETS, resolvePolicy } from './capabilities.js';
import { V1_SCOPES } from './api-v1.js';
import { USAGE_CHAR_LIMIT } from './ext-usage.js';
import { SOURCE_FILE, MANIFEST_FILE, EXT_SENSITIVE_SCOPES } from './ext-registry.js';
import { deriveTier, riskLines } from './ext-tier.js';
import { createExtConfig, validateValues } from './ext-config.js';
import { DEFAULT_EXT_ACL } from './ext-memory.js';
import { QUOTA_WIRED } from './quota.js';
export const EXT_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
/** 统一拒绝诊断页的五层来源。顺序固定，前端按这个顺序渲染。 */
export const REJECTION_LAYERS = Object.freeze({
    fence: '接入栅栏 / 令牌鉴权',
    capabilities: '权限页的收紧规则',
    quota: '次数限制',
    acl: '扩展记忆命名空间 ACL',
    guard: '执行期工具 guard',
});
export const LOCALLY_MODIFIED_LABEL = '已本地修改，不再参与更新校验';
/**
 * §7「最小授权」+ §12：这几个 scope 要单独授权，不能顺手全勾上。
 *
 * 2026-11-14 统一口径：以前这里手写 4 个、`ext-registry` 里 6 个，
 * `message:write` / `session:write` 在「市场安装确认」算敏感、在「面板发
 * 客户端」却不算。两处直接共用同一份常量，以后加 scope 不会再漏。
 */
export const SENSITIVE_SCOPES = EXT_SENSITIVE_SCOPES;
/**
 * 客户端令牌列表的每页条数。
 *
 * 一个扩展装一个 `ext:<id>` 令牌，装二十个扩展就有二十条，面板每次刷新
 * 都把整张表拉一遍。默认 20 条：常见的「装了十几个扩展」正好一页看完，
 * 不用点；上百个的也不会一个响应塞满。
 */
export const CLIENT_PAGE_DEFAULT = 20;
/** 上限挡住 `?limit=100000` 把分页当摆设用 */
export const CLIENT_PAGE_MAX = 200;
function sha256(s) {
    return createHash('sha256').update(String(s)).digest('hex');
}
function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    catch {
        return null;
    }
}
/**
 * 原子写包装：实现统一在 `atomic.js`（随机 tmp 名 + 失败清 tmp + 不可序列化
 * 的值直接抛错，不再写出字符串 `"undefined"`）。
 *
 * 这里保留薄薄一层是因为调用方还要传 `dir`——`writeJsonAtomic` 自己会建
 * `dirname(file)`，`dir` 只是历史参数，留着不影响行为。
 */
function writeJsonAtomic(file, value, dir) {
    fs.mkdirSync(dir, { recursive: true });
    return writeJsonAtomicShared(file, value, { newline: true });
}
/**
 * 最近 N 次拒绝的事件日志。
 *
 * 为什么不复用 `audit.log`：那是「面板点击」的追责日志，字段是白名单，
 * 且 `/quick` 每个写操作都记一行；拒绝事件要高得多、还要带工具名与档位，
 * 混进去会把追责日志冲淡。单独一份 jsonl，超上限自动截断。
 */
export function createRejectionLog({ dir = dataDir(), now = () => Date.now(), max = 200, log = () => { } } = {}) {
    const file = join(dir, 'ext-rejections.jsonl');
    function rows() {
        try {
            return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
                .map((line) => { try {
                return JSON.parse(line);
            }
            catch {
                return null;
            } })
                .filter((r) => r && Object.hasOwn(REJECTION_LAYERS, r.layer));
        }
        catch {
            return [];
        }
    }
    function record(entry = {}) {
        const layer = String(entry?.layer ?? '');
        if (!Object.hasOwn(REJECTION_LAYERS, layer))
            return { ok: false, reason: 'unknown_layer' };
        /**
         * 能力页 deny 是「每轮都算一遍」的规则，不是一次性事件；不去重会把
         * 200 条上限瞬间刷满、把 fence / guard 的真事件挤掉。同一条规则 60 秒内只记一次。
         */
        const prior = rows();
        const last = prior[prior.length - 1];
        const dup = last && last.layer === layer
            && last.tool === String(entry.tool ?? '').slice(0, 120)
            && last.rule === String(entry.rule ?? '').slice(0, 160)
            && Number(now()) - Number(last.at || 0) < 60_000;
        if (dup)
            return { ok: true, row: last, deduped: true };
        const row = {
            at: Number(entry.at ?? now()) || Date.now(),
            layer,
            tool: String(entry.tool ?? '').slice(0, 120),
            bucket: String(entry.bucket ?? '').slice(0, 24),
            rule: String(entry.rule ?? '').slice(0, 160),
        };
        try {
            const next = [...prior, row].slice(-Math.max(1, max));
            const tmp = join(dir, `.ext-rejections.${process.pid}.${randomBytes(3).toString('hex')}.tmp`);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(tmp, `${next.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
            fs.renameSync(tmp, file);
        }
        catch (e) {
            log.warn?.(`拒绝诊断写入失败（旁路，不影响拦截）：${e?.message ?? e}`);
            return { ok: false, reason: 'write_failed', row };
        }
        return { ok: true, row };
    }
    function summary() {
        const all = rows();
        const byLayer = {};
        for (const id of Object.keys(REJECTION_LAYERS)) {
            const one = all.filter((r) => r.layer === id);
            byLayer[id] = { count: one.length, last: one.length ? one[one.length - 1] : null };
        }
        return { total: all.length, byLayer };
    }
    return { file, record, rows, recent: (n = 20) => rows().slice(-Math.max(1, n)).reverse(), summary };
}
/**
 * @param {object} o
 * @param {string} o.dir            数据目录
 * @param {object} o.registry       createExtRegistry() 的实例
 * @param {object} o.clientStore    createClientStore() 的实例
 * @param {object} [o.capStore]     createCapabilityStore() 的实例（诊断用）
 * @param {object} [o.secrets]      createExtSecrets() 的实例（判断令牌是否存在）
 * @param {object} [o.rejections]   createRejectionLog() 的实例
 * @param {object} [o.cfg]          当前 config.json 快照
 * @param {object} [o.quota]        createQuota() 的实例（次数规则摘要）
 * @param {object} [o.extAcl]       覆盖默认 ACL（测试夹具用）
 */
export function createExtPanel({ dir = dataDir(), extRoot = dir, registry, clientStore, capStore = null, secrets = null, rejections = null, cfg = {}, quota = null, extAcl = DEFAULT_EXT_ACL, fallbackProbe = null, now = () => Date.now(), log = () => { }, config = null, } = {}) {
    if (!registry || !clientStore)
        throw new Error('createExtPanel 需要 registry 与 clientStore');
    /** 配置读写落在 ext-config；没注入就自己建（同一个 dir，测试可传临时实例）。 */
    const extCfg = config ?? createExtConfig({ dir, extRoot, log });
    const manifestPath = (id) => join(registry.pathOf(id), MANIFEST_FILE);
    const sourcePath = (id) => join(registry.pathOf(id), SOURCE_FILE);
    /** cfg 可传快照，也可传 getter（host.js 的 `let cfg` 会在 /config 保存时重读）。 */
    const cfgOf = () => (typeof cfg === 'function' ? cfg() : cfg) ?? {};
    const enabled = () => cfgOf()?.extensions?.enabled === true;
    /**
     * 042 严格模式开关（`config.extensions.strictRequired`，**默认关**）。
     *
     * 关 = 015 的行为：必填缺失只在面板上提示，不参与任何接入判定；
     * 开 = 必填缺失时禁止启用（判定在 `enableGate`，落点见那里的注释）。
     */
    const strictRequired = () => cfgOf()?.extensions?.strictRequired === true;
    /**
     * 一个扩展的必填完整度。
     *
     * 三个口径都复用现成实现，不另写一套判断：
     *   · 值走 `extCfg.read()`（面板与保存读写的是同一份 config.json，
     *     不是 `cfg.ext`——那是 purpose 专用的）；
     *   · 必填走 `validateValues()`，它已经处理了 secret 的取值方式；
     *   · `secretPresent` 必须传 `secretKeys`，否则「密钥已配好但读不到
     *     明文」会被误判成缺（`validateValues` 对 secret 只看这一项）。
     *
     * `spec` 可由调用方传进来（列表已经算过一次声明，别为同一行读两遍清单）。
     */
    function configStatusOf(id, spec = null) {
        const fields = spec ?? registry.configSpecOf(id);
        if (!fields.length)
            return { ok: true, missing: [] };
        const present = new Set(extCfg.secretKeys(id));
        const checked = validateValues(fields, extCfg.read(id), { secretPresent: present });
        /**
         * 只挑必填，不挑格式：`errors` 是「label：原因」的字符串，
         * 「必须是数字」这种是**值不合法**，不是「没填」——混进来会让
         * 红点变成「配置写错了」，指错方向。
         */
        const missing = (checked.errors || [])
            .filter((s) => String(s).endsWith('：必填'))
            .map((s) => String(s).slice(0, -'：必填'.length));
        return { ok: missing.length === 0, missing };
    }
    /**
     * 启用闸门（042）：只回答「现在能不能启用」，**不写盘、不改配置**。
     *
     * 为什么是这里、为什么是「启用」：本项目的扩展是 MCP 子进程，**装完即接入**，
     * 没有独立的启停动作（handoff/015 §一已核实）。「启用」= 安装收尾那次令牌
     * 签发 —— `registry.install()` 里 `secrets.issue()/sync()` 往 `api-clients.json`
     * 写 `ext:<id>`（`enabled:true`），`extEnabledOf()` 从此为 true。
     * 所以宿主在 `extensions.market.install` 调市场**之前**先问这里：拒绝时目录
     * 还没落位、记录也没写，所以「被拒」就是「没启用」，不是「启用了再报警」。
     *
     * 三条红线（042 §③.3），改这里之前先读：
     *   · **不许拦「保存配置」**：`saveConfig` 一个字节都没动，否则用户永远补不上
     *     必填 → 死锁；
     *   · **不许在启动时扫描存量并停用**：只有显式调用才判定，启动路径不碰，
     *     升级不该把已经在跑的东西停掉；
     *   · **不许改「什么叫必填」**：`missing` 与面板红点是同一份 `configStatusOf`，
     *     校验规则仍归 `ext-config.ts`。
     *
     * 首次安装放行：那时清单还没落位，`configSpecOf` 为空 → `missing` 必为空。
     * 拦的是「已落位扩展的启用 / 重装 / 更新」——那才是「它现在缺着必填却要跑」。
     */
    function enableGate(id) {
        const key = String(id ?? '').trim();
        if (!EXT_ID_RE.test(key))
            return { ok: false, reason: 'bad_id', message: '扩展 id 不合法' };
        if (!strictRequired())
            return { ok: true, id: key, missing: [] };
        const { missing } = configStatusOf(key);
        if (!missing.length)
            return { ok: true, id: key, missing: [] };
        return {
            ok: false,
            reason: 'strict_required',
            id: key,
            /** 与面板红点同一份 missing：拒绝时点名，不要只说「配置不完整」 */
            missing: [...missing],
            message: `缺 ${missing.length} 项必填，严格模式下不能启用：${missing.join('、')}`,
        };
    }
    /** 面板清单：包含总开关状态、usage 预览、字节数、来源与本地修改标注。 */
    function usageRows() {
        const out = registry.list().map((e) => {
            const src = e.source && typeof e.source === 'object' ? e.source : null;
            const usage = String(registry.liveUsage(e.id) ?? '');
            const bytes = Buffer.byteLength(usage, 'utf8');
            /**
             * §3.1：`sha256` 在**清单 plugin.json** 里，`.source.json` 只是来源标记。
             * 上一版读 `src.sha256` 是错的，真实市场装扩展（来源文件只有 repo/tag）
             * 会漏判。清单被改写后校验和必须置空，并在这里如实反映。
             */
            const locallyModified = Boolean(src?.locallyModified || e.manifest?.locallyModified);
            /**
             * 声明表只算一次：`hasConfig` 与下面的 `configStatus` 都要它，
             * 各算一遍等于每次开面板把 `plugin.json` 多读一遍。
             * `configSpecOf` 内部就是 `normalizeConfigSpec`（形状归一在那一层），
             * 所以这里拿到的已经是「字段数组」，不用再判 `config` 是对象还是数组。
             */
            const spec = registry.configSpecOf(e.id);
            return {
                id: e.id,
                /** 目录给「打开文件夹」用；只展示，不让前端拿它拼任意路径请求 */
                dir: e.dir,
                name: String(e.manifest?.name ?? e.id),
                usage,
                bytes,
                chars: Array.from(usage).length,
                cap: USAGE_CHAR_LIMIT,
                truncated: Array.from(usage).length > USAGE_CHAR_LIMIT,
                foreign: Boolean(e.foreign),
                locallyModified,
                /**
                 * 市场装的扩展清单里**没有** sha256（哈希记在 `.source.json`），
                 * 只读清单会让「校验和有效」永远不显示。两个来源取或，再用
                 * `locallyModified` 兜住「编辑过就不算有效」。
                 */
                sha256Valid: Boolean(e.manifest?.sha256 || e.source?.sha256) && !locallyModified,
                label: locallyModified ? LOCALLY_MODIFIED_LABEL : '',
                hasToken: secrets ? Boolean(secrets.read(e.id)?.token) : null,
                /**
                 * 有没有可调设置。前端据此决定要不要画「设置」按钮 ——
                 * 每个扩展都挂一个点进去说「没有设置项」的按钮纯属添乱。
                 */
                hasConfig: spec.length > 0,
                /**
                 * 必填完整度：只算「声明了 required 且当前为空」的项。
                 *
                 * **默认只用于展示，不参与任何接入判定**。老用户机器上存在「必填为空但
                 * 一直在跑」的扩展，按它硬拦会让这些扩展直接起不来（见 handoff/015
                 * 的 §一）。这里只回答「面板上要不要提醒」；要不要**拦**由
                 * `config.extensions.strictRequired`（042）决定，判定在 `enableGate`，
                 * 而两者用的是**同一份** `configStatusOf`——红点点名的就是拒绝时点名的。
                 */
                configStatus: configStatusOf(e.id, spec),
                /**
                 * 这个扩展的令牌**实际**拿到哪些 scope。
                 *
                 * 必须显示：清单可以声明，但装的时候主人可能没确认（或清单后来改了），
                 * 面板不展示的话，出问题只能靠 401/403 一条条试。
                 * `null` = 还没发令牌（不是「没有权限」）。
                 */
                scopes: (() => {
                    const rec = clientStore?.get?.(`ext:${e.id}`);
                    return Array.isArray(rec?.scopes) ? [...rec.scopes] : null;
                })(),
                /**
                 * 已装页也要看得见等级与风险（主人 2026-11-14 要求）。
                 *
                 * 这里按**实际授予**的 scope 算，不是清单声明的 —— 装的时候主人
                 * 可能没确认高权限，或清单后来改了。用户关心的是「它现在能干什么」。
                 */
                tier: (() => {
                    const rec = clientStore?.get?.(`ext:${e.id}`);
                    const granted = Array.isArray(rec?.scopes) ? rec.scopes : [];
                    const t = deriveTier({
                        scopes: granted,
                        overrides: Array.isArray(e.manifest?.overrides) ? e.manifest.overrides : [],
                        form: e.manifest?.form,
                        /**
                         * `ui` 也要传：面板页 / 进程内运行算敏感 L2。不传的话「已安装」页
                         * 会把它显示成 L0/L1，和安装确认时算的 L2 对不上。
                         */
                        ui: e.manifest?.ui,
                        /**
                         * 审核状态从落盘的 `.source.json` 取（安装时写入、来自索引），
                         * 不认清单里作者自填的 verified。缺了它「市场 L2、已装页 L3」又会对不上。
                         */
                    }, { verified: src?.verified });
                    return { id: t.id, label: t.label, color: t.color, summary: t.summary, risks: riskLines(t) };
                })(),
            };
        });
        /**
         * `problems`：目录里有、但清单坏了装不上的扩展。
         * 没有它的话，一个写坏的 plugin.json 会让面板显示「扩展目录里还没有东西」，
         * 用户以为扩展被删了（0.11.0 的 32 字段上限就这么坑过一次）。
         */
        return {
            ok: true,
            enabled: enabled(),
            /**
             * 042：面板要画「必填缺失时禁止启用（严格模式）」那个开关，值只能来自
             * 宿主当前配置（前端自己存一份会和 config.json 漂移）。
             */
            strictRequired: strictRequired(),
            rows: out,
            totalBytes: out.reduce((n, r) => n + r.bytes, 0),
            problems: typeof registry.problems === 'function' ? registry.problems() : [],
        };
    }
    /**
     * 面板保存 usage：写回清单 + 失效市场装扩展的校验和。
     *
     * 顺序很重要：先写 `plugin.json`，再写 `.source.json`。反过来的话，
     * 中途失败会留下「标注已改但正文没改」的状态。两者都是原子写，
     * 但仍按「正文优先」排，最坏情况是校验和没来得及失效（下次编辑会补上）。
     */
    function saveUsage(id, raw) {
        if (!EXT_ID_RE.test(String(id)))
            return { ok: false, reason: 'bad_id', message: '扩展 id 不合法' };
        /** §8.3：用户手写目录只读，绝不覆盖。install/remove 守住的边界，面板编辑口也得守。 */
        if (registry.isForeign(id)) {
            return { ok: false, reason: 'foreign_readonly', message: '用户手写的扩展只读，面板不改它的清单' };
        }
        const m = readJson(manifestPath(id));
        if (!m || typeof m !== 'object' || Array.isArray(m)) {
            return { ok: false, reason: 'no_manifest', message: `读不到 ${id} 的 ${MANIFEST_FILE}` };
        }
        const full = String(raw ?? '');
        const chars = Array.from(full);
        const usage = chars.slice(0, USAGE_CHAR_LIMIT).join('');
        const cut = chars.length > USAGE_CHAR_LIMIT;
        if (cut)
            log.warn?.(`扩展 ${id} 的 usage 超过 ${USAGE_CHAR_LIMIT} 字，已截断保存`);
        /** 有 `.source.json` = 市场装（§8.3）；它里面没有 sha256，校验和在清单里。 */
        const isMarket = fs.existsSync(sourcePath(id));
        const at = now();
        const nextManifest = { ...m, usage };
        if (isMarket) {
            // 清单正文改了，原校验和就等于盖章盖在旧内容上：置空 + 标注。
            nextManifest.sha256 = null;
            nextManifest.locallyModified = true;
            nextManifest.modifiedAt = at;
        }
        try {
            writeJsonAtomic(manifestPath(id), nextManifest, registry.pathOf(id));
        }
        catch (e) {
            return { ok: false, reason: 'write_manifest_failed', message: `写回清单失败：${e?.message ?? e}` };
        }
        // 「失效」指清单的 sha256 已置空，这一步在上面同步完成；来源文件写失败
        // 只影响标注持久化，不能反过来声称校验和还有效。
        let invalidated = isMarket;
        if (isMarket) {
            try {
                const src = readJson(sourcePath(id));
                writeJsonAtomic(sourcePath(id), {
                    ...(src && typeof src === 'object' && !Array.isArray(src) ? src : {}),
                    locallyModified: true, modifiedAt: at,
                }, registry.pathOf(id));
                invalidated = true;
            }
            catch (e) {
                log.warn?.(`扩展 ${id} 的本地修改标注写入失败：${e?.message ?? e}`);
            }
        }
        try {
            registry.refreshUsage(id);
        }
        catch (e) {
            log.warn?.(`扩展 ${id} 的 usage 缓存刷新失败：${e?.message ?? e}`);
        }
        return {
            ok: true, id, usage, bytes: Buffer.byteLength(usage, 'utf8'),
            truncated: cut, invalidated,
            label: invalidated ? LOCALLY_MODIFIED_LABEL : '',
            message: invalidated ? '已保存；这是市场装的扩展，校验和已失效并标注' : '已保存，下一条消息生效',
        };
    }
    /**
     * 扩展的可调设置（面板渲染用）。
     *
     * 只回**声明** + **非敏感值** + **敏感项是否已设置**；密钥明文永不出后端，
     * 与令牌的处理口径一致（面板只读一次，之后只显示「已设置」）。
     */
    function configOf(id) {
        const key = String(id ?? '');
        if (!EXT_ID_RE.test(key))
            return { ok: false, reason: 'bad_id', message: '扩展 id 不合法' };
        /**
         * 扩展不存在时不要假装「没有设置项」：那是两件事（没装 vs 装了但没声明）。
         * `registry.read` 可缺省（测试夹具常只给 configSpecOf），缺了就不做这层判断。
         */
        if (typeof registry.read === 'function' && !registry.read(key)) {
            return { ok: false, reason: 'not_found', message: `扩展 ${key} 不存在或清单读不到` };
        }
        const spec = registry.configSpecOf(key);
        const secretsSet = new Set(extCfg.secretKeys(key));
        return {
            ok: true,
            id: key,
            spec,
            values: extCfg.read(key),
            /** `{fieldKey: true}` —— 前端只用来显示「已设置 / 未设置」。 */
            secretSet: Object.fromEntries(spec.filter((f) => f.secret).map((f) => [f.key, secretsSet.has(f.key)])),
            /**
             * 设置可写（2026-11-27 起对手写扩展也放开）。
             *
             * 判据不再看 `foreign`：手写扩展的配置存在宿主这边，改它不动用户目录。
             * 仍然只读的是 `plugin.json`（usage 编辑），那才是用户文件。
             */
            canEdit: true,
            message: spec.length ? '' : '这个扩展没有声明设置项',
        };
    }
    /**
     * **只给宿主内部用**的配置快照：包含明文密钥。
     *
     * `configOf` 是给面板的，密钥只回「已设置 / 未设置」；进程内扩展模块
     * 跑在宿主进程里，本来就读得到 `ext-config` 的两个文件，不给明文反而
     * 会让它「用 cookie.txt 那套」跟面板里粘贴的 Cookie 对不上。
     *
     * **绝不能**接到任何 HTTP 路由上。
     */
    function runtimeOf(id) {
        const key = String(id ?? '');
        if (!EXT_ID_RE.test(key))
            return { config: {}, secrets: {} };
        try {
            return { config: extCfg.read(key), secrets: extCfg.readSecret(key) };
        }
        catch {
            return { config: {}, secrets: {} };
        }
    }
    /**
     * 保存配置。
     *
     * @param {string} id
     * @param {object} values 非敏感字段（表单原样提交，数字可能是字符串）
     * @param {object} [secretPatch] 敏感字段：键出现即改，`''` 表示清除，不出现表示不动
     */
    function saveConfig(id, values, secretPatch = {}) {
        const key = String(id ?? '');
        if (!EXT_ID_RE.test(key))
            return { ok: false, reason: 'bad_id', message: '扩展 id 不合法' };
        /**
         * 用户手写扩展**可以**改设置（2026-11-27 起）。
         *
         * 原来的理由是「install / remove / saveUsage 都守只读，配置口也得守」——
         * 但那三个改的是**用户目录里的文件**（清单、目录），这里写的是宿主配置
         * （`cfg.ext[<id>]`），不碰用户一个字节。把两者绑在一起，结果是用户自己
         * 写的扩展在面板里连自己的设置都改不了，只能回去手改文件——而「写完能调」
         * 正是自己写扩展的一部分。
         *
         * 仍然守的边界：`saveUsage` 会写回 `plugin.json`，对手写扩展继续只读。
         */
        const spec = registry.configSpecOf(key);
        if (!spec.length)
            return { ok: false, reason: 'no_config', message: '这个扩展没有声明设置项' };
        /**
         * 只接受声明过的敏感键：前端传多一个键就等于凭配置接口写任意文件，
         * 而密钥文件是 0600 的私有区。
         */
        const secretKeys = new Set(spec.filter((f) => f.secret).map((f) => f.key));
        const patch = {};
        if (secretPatch && typeof secretPatch === 'object') {
            for (const [k, v] of Object.entries(secretPatch)) {
                if (secretKeys.has(k))
                    patch[k] = v;
            }
        }
        /**
         * 必填判据要把**本次提交的密钥**算进去：只看磁盘上的旧值，第一次填密钥
         * 会被自己的「必填」挡下来（「保存不了，因为还没保存」）。
         */
        const present = new Set(extCfg.secretKeys(key));
        for (const [k, v] of Object.entries(patch)) {
            if (v === '' || v === null)
                present.delete(k);
            else
                present.add(k);
        }
        const checked = validateValues(spec, values, { secretPresent: present });
        if (!checked.ok) {
            return { ok: false, reason: 'invalid', message: checked.errors.join('；'), errors: checked.errors };
        }
        const r = extCfg.save(key, spec, checked.values, patch);
        if (!r.ok)
            return r;
        return {
            ok: true,
            id: key,
            values: r.values,
            /**
             * MCP server 是宿主 spawn 的独立进程，读到的是启动那一刻的 env；
             * 改配置必须重建连接。**这条路不总是通**：受管块是静态挂载的实例，
             * `mcpManager` 只治理它自己挂的那些（迁移到 register() 之后才会自动生效）。
             * 所以这里如实标 `needsRestart`，由调用方尝试重连、失败就让用户重启 DSH。
             */
            needsRestart: true,
            message: '已保存。需要重启这个扩展的连接才能生效',
        };
    }
    /**
     * 客户端列表：只回非敏感字段，hash / 明文一律不出后端。
     *
     * **分页**：一个扩展一个 `ext:<id>` 令牌，装得多时这张表会很长，一次全给
     * 前端等于每次刷新都拉整张表。按 `offset/limit` 切，`total` 是过滤后的
     * 总数，前端据此画「加载更多」。
     *
     * **按 `createdAt` 倒序**：`clientStore.list()` 是文件里的追加顺序（新的在
     * 最后）。分页之后这个顺序会变成「刚发的令牌在最后一页」——发完令牌回列表
     * 找不到，以为没发出去。倒序之后新建的就在第一条。
     */
    function clients({ limit = CLIENT_PAGE_DEFAULT, offset = 0, q = '' } = {}) {
        const all = clientStore.list().map((c) => ({
            id: String(c.id ?? ''),
            name: String(c.name ?? ''),
            extId: c.extId ? String(c.extId) : '',
            scopes: Array.isArray(c.scopes) ? [...c.scopes] : [],
            enabled: !isOff(c.enabled),
            createdAt: Number(c.createdAt) || 0,
            kind: c.extId ? 'ext' : 'panel',
        }));
        /** 关键词只匹配名字 / id / 扩展 id：这三个是用户在列表里能看见的字段 */
        const kw = String(q ?? '').trim().toLowerCase();
        const hit = kw
            ? all.filter((c) => `${c.name} ${c.id} ${c.extId}`.toLowerCase().includes(kw))
            : all;
        /** 同毫秒创建的两条（测试里常见）按 id 兜底，保证顺序稳定 */
        hit.sort((a, b) => (b.createdAt - a.createdAt) || String(a.id).localeCompare(String(b.id)));
        /**
         * `limit` / `offset` 一律容错，不抛错也不返回空页：
         * 非数字、0、负数都当「没给」用默认值——`limit=0` 要回 0 条对谁都没用，
         * 而回一整页至少能看出「参数传错了」。上限夹到 `CLIENT_PAGE_MAX`。
         */
        const n = Math.trunc(Number(limit));
        const lim = Number.isFinite(n) && n > 0 ? Math.min(CLIENT_PAGE_MAX, n) : CLIENT_PAGE_DEFAULT;
        /** `offset: Infinity` 也要按 0：`Math.trunc(Infinity)` 还是 Infinity，会原样回给前端 */
        const m = Math.trunc(Number(offset));
        const off = Number.isFinite(m) && m > 0 ? m : 0;
        return {
            ok: true,
            availableScopes: [...V1_SCOPES],
            rows: hit.slice(off, off + lim),
            total: hit.length,
            offset: off,
            limit: lim,
            hasMore: off + lim < hit.length,
        };
    }
    /**
     * 面板发放客户端令牌（阶段 3 缺口 2 的落点）。
     *
     * 明文只在**这一次返回值**里出现，`api-clients.json` 只写 hash。
     * 不允许面板创建带 `extId` 的记录：扩展令牌只能由 `install()` 发，
     * 否则面板能自造一个「属于别的扩展」的写入身份，撞 §5.4 的 F9 红线。
     */
    function createClient({ name = '', scopes = [], confirm = false, principal = 'unknown' } = {}) {
        const want = Array.isArray(scopes) ? scopes.map(String) : [];
        const bad = want.filter((s) => !V1_SCOPES.includes(s));
        if (bad.length)
            return { ok: false, reason: 'bad_scope', message: `未知 scope：${bad.join('、')}` };
        /**
         * §7「最小授权」/ §12「prompt:write / say:write 单独授权、默认关」。
         * 高权限 scope 要「主人 + 二次确认」两道，默认值什么都不给。
         * ⚠️ confirm 是 **UX / 纵深层，不是安全边界**：fence 降级时
         * （§11 坑 5 / fence.js:166-170）本机进程本就能调全部 /quick op、读
         * secrets 明文，自己把 confirm 勾成 true 也拦不住。要真挡需要会话凭证，
         * 那是既有边界、不属本阶段范围，别把这条写成硬承诺。
         */
        const sensitive = want.filter((s) => SENSITIVE_SCOPES.includes(s));
        if (sensitive.length) {
            if (confirm !== true) {
                return { ok: false, reason: 'needs_confirm', message: `高权限 scope 需要二次确认：${sensitive.join('、')}` };
            }
            /**
             * 只挡**明确**的低权档。`fence.js` 已经保证 /quick 的调用方是 owner；
             * 无 PEER 时 `peerSummary()` 返回 'unknown'（§11 坑 5：无 principal 按
             * owner 放行），拿 'unknown' 硬判非 owner 会把正常面板一起挡掉。
             */
            if (['member', 'helper', 'manager', 'admin', 'guest'].includes(String(principal))) {
                return { ok: false, reason: 'not_owner', message: `只有主人能授予高权限 scope：${sensitive.join('、')}` };
            }
        }
        const id = `panel-${randomBytes(6).toString('hex')}`;
        const token = randomBytes(24).toString('base64url');
        try {
            clientStore.add({
                id, name: String(name).slice(0, 60) || id, hash: sha256(token),
                scopes: want, enabled: true, createdAt: now(),
            });
        }
        catch (e) {
            return { ok: false, reason: 'write_failed', message: `客户端写入失败：${e?.message ?? e}` };
        }
        return {
            ok: true, id, token, scopes: want,
            message: '令牌只显示这一次，请立刻复制保存；服务端只存 hash',
        };
    }
    function revokeClient(id) {
        const one = clientStore.get(String(id ?? ''));
        if (!one)
            return { ok: false, reason: 'not_found', message: '客户端不存在' };
        if (one.extId)
            return { ok: false, reason: 'ext_managed', message: '扩展令牌由安装/卸载管理，请卸载该扩展' };
        return { ok: clientStore.revoke(one.id), id: one.id };
    }
    /**
     * 面板状态。判定条件写死为后端审计事件：
     *   · `ext.auth_failed`        → 「扩展鉴权失败」
     *   · `ext.token_regenerated`  → 「令牌已重新生成」
     * **不看** `waiting-credentials`（官方零命中，v3.6 已作废）。
     */
    /**
     * 面板两个凭据状态的判定。
     *
     * **是「当前态」不是「曾经发生过」**：审计是只追加的日志，一个三个月前的
     * 一次 401 若一直亮着红灯，面板就永远在喊「扩展鉴权失败」，而扩展其实早
     * 就正常了 —— 这种永久的假警报比不显示更坏。
     *
     * 判据：最后一条 `ext.auth_failed` 之后，有没有**成功的 `/v1` 调用**
     * （`v1.*` 且 `note === 'ok'`）。有 → 已经恢复 → 不亮。
     * `authFailedEver` / `regeneratedEver` 保留「曾经发生过」的事实，供排查用。
     *
     * 另外 `audit.log` 没有轮转，长期运行可能很大；只读**末尾 256 KB**
     * （一次滚动窗口内的事件足够判定当前态），避免每次开面板都全量读。
     */
    const TAIL_BYTES = 256 * 1024;
    function readAuditTail() {
        const file = join(dir, 'audit.log');
        let fd = null;
        try {
            const st = fs.statSync(file);
            const start = Math.max(0, st.size - TAIL_BYTES);
            const len = st.size - start;
            if (len <= 0)
                return '';
            const buf = Buffer.alloc(len);
            fd = fs.openSync(file, 'r');
            fs.readSync(fd, buf, 0, len, start);
            const text = buf.toString('utf8');
            // 从中间截断时第一行多半是半截 JSON，丢掉（JSON.parse 失败本来也会 continue）。
            return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
        }
        catch {
            return ''; // 没有审计文件 = 没有事件，不是错误
        }
        finally {
            if (fd !== null) {
                try {
                    fs.closeSync(fd);
                }
                catch { /* 已关 */ }
            }
        }
    }
    function status() {
        const authFailed = [];
        const regenerated = [];
        let lastOkAt = 0;
        for (const line of readAuditTail().split(/\r?\n/)) {
            if (!line)
                continue;
            let r = null;
            try {
                r = JSON.parse(line);
            }
            catch {
                continue;
            }
            const at = Number(r?.at) || 0;
            if (r?.op === 'ext.auth_failed')
                authFailed.push({ at, note: String(r.note ?? '') });
            else if (r?.op === 'ext.token_regenerated')
                regenerated.push({ at, note: String(r.note ?? '') });
            else if (String(r?.op ?? '').startsWith('v1.') && r?.note === 'ok') {
                lastOkAt = Math.max(lastOkAt, at);
            }
        }
        const lastFail = authFailed.length ? authFailed[authFailed.length - 1] : null;
        const lastRegen = regenerated.length ? regenerated[regenerated.length - 1] : null;
        /**
         * 「哪个扩展在 401」。
         *
         * 审计 note 现在是 `端点 | no-token / disabled ext:<id> / unknown-token`
         * （`api-v1.js` 记的）。令牌完全对不上时宿主**没法**反推是谁——那正是
         * 「令牌不对」的意思；但「被停用」这种能认出来，就一定要认出来：
         * 用户在面板上点了「停用」，DSH 里的进程还在跑，于是永久 401，
         * 而面板只会说「检查令牌是否被吊销」，指错方向。
         *
         * 解析时**取最后一段**而不是 `[1]`：端点里理论上不含 `|`，但按位置取会在
         * 哪天格式变成 `端点 | 附加 | who` 时静默拿错，而 who 是各分支共同的尾段。
         */
        const noteParts = String(lastFail?.note ?? '').split('|');
        const failWho = (noteParts.length > 1 ? noteParts[noteParts.length - 1] : '').trim();
        const disabledClients = (clientStore.list?.() ?? [])
            .filter((c) => isOff(c.enabled) && c.extId)
            .map((c) => String(c.extId));
        /**
         * 「已经恢复」的判据要**分人**。
         *
         * 原来只看「最后一条失败之后有没有任何一次成功的 `/v1` 调用」——可成功记录
         * 不带客户端 id，于是**一个健康的扩展就能把另一个坏掉的扩展的红灯熄掉**。
         * 用户看到的就是「重新点进来又可以了，但鉴权一直不行」：灯灭了，扩展照样 401。
         *
         * 能点名的那种（`disabled ext:<id>`）就按人判：那个扩展**还在停用名单里**
         * 就一直亮着，等它被重新启用、真的调通一次再灭。
         */
        const failedId = failWho.startsWith('disabled ext:') ? failWho.slice('disabled ext:'.length) : '';
        const stillOff = Boolean(failedId) && disabledClients.includes(failedId);
        /**
         * **对象已经不存在了**才算「这条失败记录过时」——目录和客户端记录都没了。
         *
         * 卸载之后不该继续指着一条历史审计亮红灯：按时间的旧判据会一直亮
         * （卸载后不会再有成功调用，`lastFail.at > lastOkAt` 恒成立），表现是
         * 「红灯怎么点都消不掉」，用户只能以为面板坏了。
         *
         * **重新启用不算「不存在」**：进程还是旧令牌、还在 401，这时灯必须继续亮，
         * 那正是「重启 DSH 才会生效」要提醒的事。所以这里只多开一个「对象没了」的
         * 出口，不动 `stillOff` 与时间判据的关系。
         */
        const dirThere = Boolean(failedId) && Boolean(registry.pathOf?.(failedId))
            && fs.existsSync(registry.pathOf(failedId));
        const gone = Boolean(failedId) && !stillOff && !dirThere;
        return {
            ok: true,
            /** 当前是否处于失败态（失败之后还没成功过）。 */
            authFailed: Boolean(lastFail && !gone && (stillOff || lastFail.at > lastOkAt)),
            regenerated: Boolean(lastRegen && lastRegen.at > lastOkAt),
            /** 历史事实：曾经失败过 / 曾经因备份还原重建过令牌。 */
            authFailedEver: authFailed.length > 0,
            regeneratedEver: regenerated.length > 0,
            authFailedLast: lastFail,
            regeneratedLast: lastRegen,
            /** 最后那次失败是谁：`no-token` / `disabled ext:<id>` / `unknown-token` */
            authFailedWho: failWho,
            /** 被停用的扩展：令牌宿主不再认，进程却可能还在跑 */
            disabledClients,
            lastOkAt,
            hintAuthFailed: '扩展鉴权失败',
            hintRegenerated: '令牌已重新生成',
        };
    }
    /**
     * 「实际生效档位」：把 fallback 退化摆到台面上。
     *
     * §13 记过一条既有边界 —— speaker 缺失路径会静默退回默认档。
     * 这里不猜「会退到哪一档」：用同一份 `resolvePolicy()` 把六档都算一遍，
     * 再显式标出 `speakerKnown === false` 时的兜底档与原因，让退化可见。
     */
    function effectiveBuckets({ chatId = '' } = {}) {
        /**
         * 退化状态**不接受前端自报**：由宿主注入 fallbackProbe 读真实 speaker 表。
         * 上一版靠 `arg.speakerKnown` 传参，前端不传就恒 true，门 G5 的
         * 「bucket fallback 退化可见」在真实面板路径上永远不会出现。
         */
        let probe = { speakerKnown: true, effective: '', activeSessions: null };
        try {
            if (typeof fallbackProbe === 'function')
                probe = { ...probe, ...(fallbackProbe() ?? {}) };
        }
        catch (e) {
            log.warn?.(`档位探针失败，按「不退化」展示：${e?.message ?? e}`);
        }
        const store = capStore?.get?.() ?? null;
        const seen = store?.seen?.tools ?? {};
        const pool = Object.keys(seen);
        const rules = {
            deny: [],
            forceDeny: Array.isArray(store?.forceDeny) ? [...store.forceDeny] : [],
        };
        if (store?.defaults && typeof store.defaults === 'object') {
            for (const [b, one] of Object.entries(store.defaults)) {
                if (Array.isArray(one?.deny) && one.deny.length)
                    rules.deny.push({ bucket: b, patterns: [...one.deny] });
            }
        }
        const buckets = BUCKETS.map((b) => {
            const declared = b;
            let allowCount = null;
            let allow = [];
            if (store && pool.length) {
                try {
                    const r = resolvePolicy({ pool, bucket: b, chatId, store, forceDeny: rules.forceDeny });
                    if (r?.ok && Array.isArray(r.allow)) {
                        allow = [...r.allow];
                        allowCount = allow.length;
                    }
                }
                catch { /* 策略算不出来就留 null，不假装知道 */ }
            }
            // allow 给能力页算 dry-run「群友明天会少这 N 个能力」用，不出后端就够。
            return { bucket: b, declared, allowCount, allow };
        });
        const degraded = probe.speakerKnown === false;
        const fallbackBucket = String(probe.effective || 'unknown');
        let fallbackAllow = null;
        if (store && pool.length) {
            try {
                const r = resolvePolicy({ pool, bucket: fallbackBucket, chatId, store, forceDeny: rules.forceDeny });
                if (r?.ok && Array.isArray(r.allow))
                    fallbackAllow = r.allow.length;
            }
            catch { /* 算不出就留 null */ }
        }
        return {
            ok: true,
            buckets,
            /** 常驻返回：前端无论退化与否都把兜底档与原因摆出来，不做条件隐藏。 */
            fallback: {
                effective: fallbackBucket,
                degraded,
                activeSessions: probe.activeSessions,
                allowCount: fallbackAllow,
                reason: degraded
                    ? '当前没有活跃说话人，档位按兜底值判定（次数限制同样退回默认）；这是 §13 记过的既有边界'
                    : '发言人身份正常时按各档自身判定；身份缺失才退到下面的兜底档',
            },
            rules,
            poolSize: pool.length,
        };
    }
    /** 五层来源可分辨：每层给真实规则摘要 + 该层捕获到的事件数。 */
    function diagnose({ limit = 20 } = {}) {
        const snap = rejections?.summary?.() ?? { total: 0, byLayer: {} };
        const store = capStore?.get?.() ?? null;
        const layer = (id, rules, wired = true) => ({
            id,
            label: REJECTION_LAYERS[id],
            rules,
            wired,
            events: snap.byLayer?.[id]?.count ?? 0,
            last: snap.byLayer?.[id]?.last ?? null,
        });
        return {
            ok: true,
            total: snap.total,
            recent: rejections?.recent?.(limit) ?? [],
            layers: [
                layer('fence', [
                    `面板 /quick 走 fence() 与 principal 判定；无 principal 按 owner`,
                    `/v1 独立 Bearer 令牌体系，401/403/429 均记这一层`,
                ]),
                layer('capabilities', [
                    `forceDeny：${JSON.stringify(store?.forceDeny ?? [])}`,
                    `各档 deny：${JSON.stringify(store?.defaults ?? {})}`,
                    `说明：本层给出的是规则，实际拦截由执行期 guard 兜底并记录`,
                ]),
                layer('quota', [
                    `已接线额度项：${JSON.stringify(QUOTA_WIRED)}`,
                    `当前覆盖表：${JSON.stringify(quota?.table?.() ?? {})}`,
                ]),
                layer('acl', [
                    `四档读写白名单：${JSON.stringify(extAcl?.byBucket ?? {})}`,
                    `private 双条件：kind==='c2c' 且档位为 owner/admin`,
                ]),
                layer('guard', [
                    `mountToolGuard() 的 ctx.tools.guard 执行期兜底（只对 Roost 会话生效，无窗口时 fail-closed）`,
                    `命中规则时返回中文 reason，工具调用被拒`,
                ]),
            ],
        };
    }
    return {
        enabled, usageRows, saveUsage, clients, createClient, revokeClient,
        status, effectiveBuckets, diagnose, configOf, saveConfig,
        /** 042 严格模式：`enableGate` 是「启用/安装」链路上唯一的判定点（宿主路由调用） */
        strictRequired, enableGate,
        /** 明文密钥，仅供宿主进程内的扩展模块使用，不能挂到路由上 */
        runtimeOf,
    };
}
