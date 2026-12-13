/**
 * 数据页的只读库视图（031 → 041 扩到两库）
 * =====================================
 *
 * 面板一直没有「库里到底有什么」的入口：记忆页给的是**加工结果**（事实 / 摘要 /
 * TopK），用户看不到自己说过的那一句原文是怎么落盘的，出了问题也无从核对。
 * 031 先把 `journal.sqlite` 的 `journal` 表翻了出来；041 补上 `graph.sqlite`
 * 的四张表（`entity` / `episode` / `edge` / `suppress`）——「她记住了哪些人、
 * 什么关系、什么时候开始记的」同样只有原始行能自证。
 *
 * ## 四条硬边界
 *
 * 1. **只读连接**。`readOnly: true`（同 `backup.ts` 的一致性快照、`ledger-read.ts`
 *    的账本读法）。面板是给人看的，不是编辑器——写入口一个都不给。
 * 2. **只认结构化参数，不认 SQL**。主人 2026-12-11 明确不要「任意 SQL 输入框」：
 *    那等于把整库交给浏览器，还得自己写一遍权限模型。这里所有值都走
 *    `db.prepare(sql).all(...params)` 绑定，SQL 文本里**永远不拼用户输入**。
 * 3. **白名单是「库 + 表」两级**，不是一张平的表名列表。`journal.sqlite` 只有
 *    `journal`；`graph.sqlite` 只有那四张。`journal_fts`（虚表，存切好的二元组）、
 *    `sqlite_master`（库结构）传进来一律拒。
 * 4. **库与表必须对得上**。`db=graph&table=journal` 是**明确拒绝**，不是「查不到
 *    所以给你空列表」：回落默认值会让面板看起来能用、实际查的是另一个库。
 *
 * ## 为什么 `vec` 列不返回
 *
 * `vec` 是向量 BLOB（每行几千字节）。JSON 化会膨胀十倍，前端也用不上；
 * 更要紧的是 `JSON.stringify(Buffer)` 会退化成 `{"type":"Buffer","data":[…]}`，
 * 一条日记就能把响应撑到几十 KB。做法是 `TABLE_META.columns` 里根本不列它，
 * **不是**在 SQL 里手工写 `-vec` 或 `SELECT *` 再删——列清单是唯一出口，
 * 谁往里加表都得先把列写出来。
 *
 * ## 为什么每请求新开连接
 *
 * 宿主那边 `journal` 是长连接 + WAL。这边再挂一个长连接，读事务会一直开着，
 * 写侧的 checkpoint 被拖住（Windows 上表现为 `-wal` 文件只涨不落）。所以
 * 一次请求一条连接，`finally` 里关掉；连接对象**不缓存**。两库各自开各自关，
 * 一条请求最多同时开一个库。
 */
/** 白名单里的库：**只认这两个**，键是对外的 `db` 参数值 */
export const DB_FILES = {
    journal: 'journal.sqlite',
    graph: 'graph.sqlite',
};
/** 库顺序（面板分组、报错文案都按它来） */
export const DB_KEYS = ['journal', 'graph'];
/**
 * 每个库允许浏览的表。**加表先问：它该不该出现在面板上？**
 *
 * 键必须和 `DB_FILES` 一致；值里的表名同时是 `TABLE_META` 的键。
 */
export const ALLOWED_TABLES = {
    journal: ['journal'],
    graph: ['entity', 'episode', 'edge', 'suppress'],
};
/**
 * 对外的列清单（顺序即表格列顺序）。
 *
 * 与 `journal.ts` 的建表语句保持同一套名字，但**不含 `vec`**（见文件头）。
 */
export const JOURNAL_COLUMNS = [
    'id', 'at', 'day', 'chat_id', 'sender', 'role', 'text', 'level', 'kind',
    'digest', 'keep_until', 'accessed', 'last_access', 'vec_model',
    'event_ids', 'evidence', 'invalid_at', 'superseded_by', 'status',
];
/**
 * 每张表的三件套：能显示什么列、按哪一列筛时间、`q` 搜哪几列。
 *
 * **这三个是本次的核心**，不要散成 `if (table === 'edge')` 之类的分支：
 * 加表的人只要往这里补一条，路由 / 导出 / 面板列头就自动跟着走。
 *
 * · `columns`：列白名单，顺序即面板列序，**不含任何 BLOB**；
 * · `timeColumn`：时间筛（`dayFrom` / `dayTo`）比较的列；
 * · `searchColumns`：`q` 模糊匹配的列（多列取 OR）；
 * · `dayColumn`（可选）：有 `day` 字符串列的表按日字符串比（031 的老语义），
 *   没有它的表把 `dayFrom`/`dayTo` 换算成本地日边界的毫秒再比 `timeColumn`。
 *
 * 表名在五个表之间唯一，所以这里按表名做键；`ALLOWED_TABLES` 负责把表钉在库上。
 */
export const TABLE_META = {
    journal: {
        columns: JOURNAL_COLUMNS,
        timeColumn: 'at',
        searchColumns: ['text'],
        dayColumn: 'day',
    },
    entity: {
        /** 刻意不含 `hits`（召回热度，内部计数，面板看不出意义；见 `graph.ts` 的 ALTER） */
        columns: ['id', 'key', 'name', 'aliases_json', 'first_seen', 'last_seen', 'last_hit', 'kind', 'chat_id'],
        timeColumn: 'first_seen',
        searchColumns: ['name', 'key'],
    },
    episode: {
        columns: ['id', 'at', 'chat_id', 'text', 'journal_id'],
        timeColumn: 'at',
        searchColumns: ['text'],
    },
    edge: {
        columns: ['id', 'src_id', 'rel', 'dst_id', 'valid_from', 'valid_to', 'episode_id', 'chat_id'],
        timeColumn: 'valid_from',
        searchColumns: ['rel'],
    },
    suppress: {
        columns: ['id', 'src_key', 'rel', 'dst_key', 'chat_id', 'at', 'why'],
        timeColumn: 'at',
        searchColumns: ['rel', 'why'],
    },
};
/**
 * 列表页要截断的列（正文 / 出处 / 理由可能几千字）。
 *
 * 导出与单行展开给全文；列表只给前 `LIST_TEXT_MAX` 字。放一处，
 * 别让每条 select 各写一遍 `substr(...)`。
 */
const TRUNCATE_COLUMNS = ['text', 'evidence', 'why'];
/** 列表里正文/出处的截断长度；点开一行再看全文 */
export const LIST_TEXT_MAX = 200;
/** 默认每页行数 */
const DEFAULT_LIMIT = 50;
/** 单页上限：再大就不是「翻一页」，是一次全表扫 */
const MAX_LIMIT = 200;
/** 导出上限：CSV 是给人打开看的，5,000 行已经远超「翻一遍」的量 */
export const EXPORT_MAX = 5000;
/** 拒绝对外的参数（不是库出错）。路由据此回 400 而不是 500 */
function refuse(message) {
    const e = new Error(message);
    e.code = 'DB_REFUSED';
    return e;
}
/** 库名 → 库文件；未知库返回空串（由 `normalizeQuery` 先拒，这里只做兜底） */
export function dbFileOf(dbKey) {
    return DB_FILES[String(dbKey ?? '')] || '';
}
/** 表名 → 元数据。只在白名单校验通过后调用 */
export function metaOf(table) {
    return TABLE_META[String(table ?? '')] || null;
}
/** 这张表的对外列清单（拿不到就是空数组，不抛） */
export function columnsOf(table) {
    const meta = metaOf(table);
    return meta && Array.isArray(meta.columns) ? meta.columns.slice() : [];
}
/** `node:sqlite` 在 Node 22.0~22.4 不存在（`backup.ts` 同一处注释），必须探测 */
function sqliteModule() {
    try {
        return typeof process.getBuiltinModule === 'function'
            ? process.getBuiltinModule('node:sqlite')
            : null;
    }
    catch {
        return null;
    }
}
/** 当前 Node 有没有 `node:sqlite`（没有就要给「不支持」的人话，而不是崩） */
export function sqliteAvailable() {
    return Boolean(sqliteModule()?.DatabaseSync);
}
/**
 * 只读打开一个库。
 *
 * **失败返回 null，不抛**：调用方要区分「库不存在 / 被占用 / Node 不支持」，
 * 抛异常会让每条路由各写一遍 try/catch，还容易漏成 500。
 *
 * @param {string} file 库文件绝对路径
 * @returns {any|null} DatabaseSync 实例；打不开就是 null
 */
export function openReadOnly(file) {
    try {
        const { DatabaseSync } = sqliteModule() || {};
        if (!DatabaseSync)
            return null;
        const p = String(file || '');
        if (!p)
            return null;
        return new DatabaseSync(p, { readOnly: true });
    }
    catch {
        return null;
    }
}
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
function textOf(v) {
    return String(v ?? '').trim();
}
/** 日期只认 `YYYY-MM-DD`（`day` 列就是这个形状），别的当没填 */
function dayOf(v) {
    const s = textOf(v);
    return DAY_RE.test(s) ? s : '';
}
/** 本地日 0 点的毫秒。图谱的 `at` / `valid_from` 是 epoch，按日筛要先换算 */
function dayStartMs(day) {
    if (!DAY_RE.test(day))
        return null;
    const [y, m, d] = day.split('-').map(Number);
    const t = new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
    return Number.isFinite(t) ? t : null;
}
/** 本地日最后一毫秒（次日 0 点 - 1） */
function dayEndMs(day) {
    const s = dayStartMs(day);
    if (s === null)
        return null;
    const t = new Date(s);
    t.setDate(t.getDate() + 1);
    return t.getTime() - 1;
}
/**
 * 归一化筛选条件：**这里是唯一的入口**，`queryRows` / `countRows` / `exportRows`
 * / `readRow` 都先过它。库名、表名、库表配对、分页上限的校验只写一份，
 * 免得某条路径漏掉。
 *
 * 两条不许回落的规矩（041）：
 *   · 未知 `db` → 拒（回落成 `journal` 会让 `db=nope` 看起来「能用」）；
 *   · `table` 不属于该 `db` → 拒，并在文案里指出它属于哪个库。
 *
 * 幂等：把已归一化的对象再传进来结果不变（路由要把生效的 `limit` 回给前端）。
 */
export function normalizeQuery(filters = {}) {
    const f = filters || {};
    const db = textOf(f.db) || 'journal';
    if (!dbFileOf(db)) {
        throw refuse(`库不在白名单：${db}（只允许 ${DB_KEYS.join(' / ')}）`);
    }
    const allowed = (ALLOWED_TABLES[db] || []).slice();
    /** 表缺省 = 该库第一张表（老调用只传 `table` 或什么都不传，行为不变） */
    const table = textOf(f.table) || allowed[0] || '';
    if (!allowed.includes(table)) {
        /** 说清「它在另一个库」比一句「不在白名单」有用得多 */
        const owner = DB_KEYS.find((k) => k !== db && (ALLOWED_TABLES[k] || []).includes(table));
        throw refuse(`表不在白名单：${db}.${table}（${db} 只允许 ${allowed.join(' / ')}）`
            + (owner ? `；${table} 属于 ${owner} 库，要用 db=${owner}` : ''));
    }
    const meta = metaOf(table);
    if (!meta)
        throw refuse(`表没有列元数据：${table}（TABLE_META 漏了？）`);
    let limit = Number(f.limit);
    if (!Number.isFinite(limit) || limit <= 0)
        limit = DEFAULT_LIMIT;
    limit = Math.min(Math.max(Math.trunc(limit), 1), MAX_LIMIT);
    let offset = Number(f.offset);
    if (!Number.isFinite(offset) || offset < 0)
        offset = 0;
    return {
        db,
        table,
        dayFrom: dayOf(f.dayFrom),
        dayTo: dayOf(f.dayTo),
        chatId: textOf(f.chatId),
        kind: textOf(f.kind),
        q: textOf(f.q),
        limit,
        offset: Math.trunc(offset),
    };
}
/**
 * `LIKE` 的通配符转义。
 *
 * 不转义的话，用户搜 `100%` 会变成「前缀 100 的任意串」——不是注入（参数化挡住了），
 * 但语义错得让人以为「库里有别的东西」。
 */
function escapeLike(s) {
    return String(s).replace(/[\\%_]/g, (m) => '\\' + m);
}
/**
 * WHERE 片段 + 绑定参数。**SQL 里只有 `?`，没有用户输入**
 *
 * 时间筛两条路：有 `dayColumn` 的表按日字符串比（031 的老语义，日记就是这个）；
 * 没有的（图谱四张）把日边界换算成毫秒比 `timeColumn`。
 *
 * `kind` / `chatId` 只在表里真有这一列时才生效——**没有就明确拒**，
 * 不静默丢掉条件（静默丢掉会让人以为「筛过了、库里就是这些」）。
 */
function whereOf(f) {
    const meta = metaOf(f.table);
    const cols = meta.columns;
    const parts = [];
    const params = [];
    if (f.dayFrom || f.dayTo) {
        if (meta.dayColumn) {
            if (f.dayFrom) {
                parts.push(`${meta.dayColumn} >= ?`);
                params.push(f.dayFrom);
            }
            if (f.dayTo) {
                parts.push(`${meta.dayColumn} <= ?`);
                params.push(f.dayTo);
            }
        }
        else {
            const from = f.dayFrom ? dayStartMs(f.dayFrom) : null;
            const to = f.dayTo ? dayEndMs(f.dayTo) : null;
            if (from !== null) {
                parts.push(`${meta.timeColumn} >= ?`);
                params.push(from);
            }
            if (to !== null) {
                parts.push(`${meta.timeColumn} <= ?`);
                params.push(to);
            }
        }
    }
    if (f.chatId) {
        if (!cols.includes('chat_id'))
            throw refuse(`表 ${f.table} 没有 chat_id 列，不能按会话筛`);
        parts.push('chat_id = ?');
        params.push(f.chatId);
    }
    if (f.kind) {
        if (!cols.includes('kind'))
            throw refuse(`表 ${f.table} 没有 kind 列，不能按类型筛`);
        parts.push('kind = ?');
        params.push(f.kind);
    }
    if (f.q) {
        const like = '%' + escapeLike(f.q) + '%';
        const ors = [];
        for (const c of (meta.searchColumns || [])) {
            if (!cols.includes(c))
                continue;
            ors.push(`${c} LIKE ? ESCAPE '\\'`);
            params.push(like);
        }
        if (ors.length)
            parts.push(`(${ors.join(' OR ')})`);
    }
    return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
}
/** 列清单：列表页把正文截到 200 字，导出与展开要全文 */
function selectList(columns, truncate) {
    return columns
        .map((c) => (truncate && TRUNCATE_COLUMNS.includes(c)
        ? `substr(${c},1,${LIST_TEXT_MAX}) AS ${c}`
        : c))
        .join(', ');
}
/**
 * 摊平成普通对象。
 *
 * node:sqlite 的行是 null 原型对象，直接 `JSON.stringify` 没问题，但 `toCsv`
 * 与前端都要按键取值；顺手把 BigInt 收成 Number（`at` 是毫秒时间戳，不会越界）。
 *
 * **只遍历列白名单**：这就是 `vec` 出不去的地方，不依赖 SQL 里删没删干净。
 */
function plainRow(r, columns) {
    const out = {};
    for (const c of columns) {
        const v = r?.[c];
        out[c] = typeof v === 'bigint' ? Number(v) : (v === undefined ? null : v);
    }
    return out;
}
/** 排序：时间列倒序，再按 id 倒序（同毫秒的行顺序才稳定） */
function orderOf(f) {
    const meta = metaOf(f.table);
    return ` ORDER BY ${meta.timeColumn} DESC, id DESC`;
}
/**
 * 表清单（白名单过滤后）。
 *
 * 顺带数一下行数：分页的总数就是它，前端不用再单独请求一次。
 *
 * @param {any} db 只读连接（**必须是 `dbKey` 那个库的连接**）
 * @param {string} [dbKey] 这是哪个库；缺省 `journal` 只为兼容 031 的单库调用
 * @returns {Array<{db:string, table:string, name:string, rows:number}>}
 *   `name` 与 `table` 同值，留着是因为 031 的面板与测试都按 `name` 取值
 */
export function listTables(db, dbKey = 'journal') {
    const allowed = (ALLOWED_TABLES[dbKey] || []).slice();
    const out = [];
    for (const name of allowed) {
        let rows = 0;
        try {
            /** 表名来自白名单常量，不是用户输入 */
            rows = Number(db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get()?.n) || 0;
        }
        catch {
            rows = 0;
        }
        out.push({ db: dbKey, table: name, name, rows });
    }
    return out;
}
/**
 * 取一页。
 *
 * @param {any} db 只读连接
 * @param {object} filters 结构化筛选（见 `normalizeQuery`）
 * @returns {Array<object>} 行数组，正文已截断
 */
export function queryRows(db, filters = {}) {
    const f = normalizeQuery(filters);
    const cols = columnsOf(f.table);
    const w = whereOf(f);
    const sql = `SELECT ${selectList(cols, true)} FROM ${f.table}${w.sql}${orderOf(f)} LIMIT ? OFFSET ?`;
    return db.prepare(sql).all(...w.params, f.limit, f.offset).map((r) => plainRow(r, cols));
}
/** 同一套筛选下的总行数（分页用） */
export function countRows(db, filters = {}) {
    const f = normalizeQuery(filters);
    const w = whereOf(f);
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${f.table}${w.sql}`).get(...w.params);
    return Number(row?.n) || 0;
}
/**
 * 单行全文（展开用）。
 *
 * 列表里正文只有 200 字，点开一行要能看全——**单独取**，不是把整页都取全文：
 * 50 行 × 4,000 字会白白多传几百 KB。
 *
 * @param {any} db 只读连接
 * @param {any} id 主键（日记是 TEXT，图谱是 INTEGER）
 * @param {object} [filters] 至少给 `db` / `table`；不给就是日记库的 `journal`
 */
export function readRow(db, id, filters = {}) {
    const key = textOf(id);
    if (!key)
        return null;
    const f = normalizeQuery(filters);
    const cols = columnsOf(f.table);
    /** 图谱的主键是 INTEGER：把纯数字串转成数字再绑，省得依赖列亲和性 */
    const bind = /^\d+$/.test(key) ? Number(key) : key;
    const row = db.prepare(`SELECT ${selectList(cols, false)} FROM ${f.table} WHERE id = ?`).get(bind);
    return row ? plainRow(row, cols) : null;
}
/**
 * 导出行（全文，最多 `max` 行）。
 *
 * 导出的是**当前筛选结果**，所以和列表用同一套 WHERE；顺序也一样，
 * 用户按「第一页看到的第一条」对得上。
 */
export function exportRows(db, filters = {}, { max = EXPORT_MAX } = {}) {
    const f = normalizeQuery(filters);
    const cols = columnsOf(f.table);
    const cap = Math.min(Math.max(Math.trunc(Number(max) || EXPORT_MAX), 1), EXPORT_MAX);
    const w = whereOf(f);
    const sql = `SELECT ${selectList(cols, false)} FROM ${f.table}${w.sql}${orderOf(f)} LIMIT ?`;
    return db.prepare(sql).all(...w.params, cap).map((r) => plainRow(r, cols));
}
/**
 * CSV（RFC 4180）。
 *
 * 三条规矩：
 *   · 含逗号 / 引号 / 换行的字段整体加双引号，内部引号翻倍；
 *   · 行尾 CRLF（Excel 与 RFC 4180 都是这个）；
 *   · **公式注入防护**：以 `= + - @` 开头的单元格前置单引号。日记正文是用户
 *     自己（或群里别人）说的话，粘进 Excel 就是一条可执行公式——这不是理论风险。
 *
 * @param {Array<object>} rows 行
 * @param {Array<string>} columns 列顺序（也是表头）
 */
export function toCsv(rows, columns) {
    const cols = (Array.isArray(columns) && columns.length
        ? columns
        : (rows?.length ? Object.keys(rows[0]) : [])).map((c) => String(c));
    const cell = (v) => {
        let s = v === null || v === undefined ? '' : String(v);
        if (/^[=+\-@]/.test(s))
            s = "'" + s;
        if (/[",\r\n]/.test(s))
            s = '"' + s.replace(/"/g, '""') + '"';
        return s;
    };
    const lines = [cols.join(',')];
    for (const r of rows || [])
        lines.push(cols.map((c) => cell(r?.[c])).join(','));
    return lines.join('\r\n') + '\r\n';
}
