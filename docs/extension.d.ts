/**
 * dsh-roost 扩展类型定义
 *
 * 本文件由 `scripts/build-ext-docs.mjs` **从源码生成**，不要手改。
 * 源码常量：`V1_SCOPES` / `REJECTION_LAYERS` / `EXT_ID_RE` / `ALLOWED_ENV_KEYS`。
 */

/** 扩展 id：小写字母开头，2–32 位，只含 `a-z0-9-`。必须等于目录名。 */
export type ExtensionId = string;

/** `/v1` 客户端 scope。 */
export type V1Scope =
  | 'message:write'
  | 'say:write'
  | 'state:read'
  | 'context:read'
  | 'state:write'
  | 'memory:read'
  | 'memory:write'
  | 'proactive:write'
  | 'session:write'
  | 'prompt:write'
  | 'history:read'
  | 'subscriptions:read'
  | 'subscriptions:write'
  | 'config:write'
  | 'rule:write'
  | 'groups:read'
  | 'model:write'
  | 'host:maintenance'
  | 'memory:purge'
  | 'ext:manage'
  | 'group:write'
  | 'core:write'
  | 'agent:write';

/** 需要单独确认的敏感 scope。 */
export type SensitiveScope =
  | 'message:write'
  | 'say:write'
  | 'proactive:write'
  | 'session:write'
  | 'prompt:write'
  | 'agent:write'
  | 'config:write'
  | 'group:write'
  | 'core:write'
  | 'rule:write'
  | 'state:write'
  | 'groups:read'
  | 'model:write'
  | 'host:maintenance'
  | 'memory:purge'
  | 'ext:manage'
  | 'history:read'
  | 'subscriptions:write';

/** 拒绝诊断的五层来源。 */
export type RejectionLayer =
  | 'fence'
  | 'capabilities'
  | 'quota'
  | 'acl'
  | 'guard';

/** 受管块里允许出现的环境变量名（值由 launcher 注入，清单不许自带 env）。 */
export type ManagedEnvKey =
  | 'ROOST_API_URL'
  | 'ROOST_EXT_ID'
  | 'ROOST_LAUNCHER_DIR'
  | 'ROOST_DEPS_DIR';

export interface ExtensionMemoryConfig {
  /** 写入目标命名空间，形如 `ext:<id>`。 */
  writeTarget?: string;
  /** 可见性：`all` 表示其他档位也能读。 */
  visibility?: 'all' | 'owner' | 'private';
  /** 宿主清空会话 / 全局记忆时的行为。 */
  onClear?: 'keep' | 'clear';
  /** 单命名空间最多保留多少行。 */
  maxRows?: number;
}

/**
 * 一个可调设置字段的声明。面板据此渲染控件，宿主负责存储与下发。
 *
 * 类型对齐 `src/ext-config.js` 的 `CONFIG_TYPES`：`string` / `number` /
 * `boolean` / `select` / `array` / `object`。没有 `path` / `file`。
 */
export type ConfigField =
  | {
    type: 'string';
    label?: string;
    hint?: string;
    default?: string;
    required?: boolean;
    /** 值不进 `config.json`，单独存 `secrets/<id>.config.json`；只能放在顶层。 */
    secret?: boolean;
    maxLength?: number;
    placeholder?: string;
  }
  | {
    type: 'number';
    label?: string;
    hint?: string;
    default?: number;
    required?: boolean;
    min?: number;
    max?: number;
    /** `true` 时拒收小数。 */
    integer?: boolean;
  }
  | { type: 'boolean'; label?: string; hint?: string; default?: boolean; required?: boolean }
  | {
    type: 'select';
    label?: string;
    hint?: string;
    default?: string;
    required?: boolean;
    options: (string | { value: string; label?: string })[];
  }
  | {
    type: 'array';
    label?: string;
    hint?: string;
    default?: unknown[];
    required?: boolean;
    items?: { type: 'string' | 'number' | 'boolean' };
    maxItems?: number;
  }
  | {
    type: 'object';
    label?: string;
    hint?: string;
    required?: boolean;
    /** 子字段；嵌套最多 2 层，且不能标 `secret`。 */
    properties: Record<string, ConfigField>;
  };

/**
 * 扩展自带页面 / 运行方式的声明（清单里的 `ui` 段，安装时按 `normalizeUiSpec` 校验）。
 *
 * 两种运行方式：
 *   · `mcp`（默认）—— 扩展是独立子进程，面板动作进队列，扩展自己来取；
 *   · `inprocess` —— 扩展提供 `.mjs`，宿主 `import()` 后直接调函数。
 *
 * 页面只有两种来源：自己写的 `.html`（`page`，iframe 加载），或声明式
 * `view`（宿主读扩展目录里的 JSON，按 `fields` 白名单渲染）。
 * **扩展拿不到样式与脚本控制权**：面板里能改人格、能读全部记忆，不能让扩展往里塞代码。
 */
export interface ExtensionUiSpec {
  /** 必填：导航里的页名（≤ 12 字）与分组。分组不写默认 `mods`；也可写中文（人设 / 表达 / 群聊 / 能力 / 扩展 / 系统）。 */
  nav: { label: string; group?: string };
  /** 扩展目录内的 `.html` / `.htm` 相对路径（不许绝对路径或 `..`）。 */
  page?: string;
  /** 默认 `mcp`。 */
  runtime?: 'mcp' | 'inprocess';
  /** `runtime: 'inprocess'` 时必填：入口 `.js` / `.mjs`（扩展目录内相对路径）。 */
  entry?: string;
  /**
   * `inprocess` 的权限声明。**有没有这个字段本身就是契约**：不写 = 存量扩展，
   * 宿主按全量旧行为跑；写了就只按声明的放行。未知权限名直接拒装。
   */
  permissions?: string[];
  /** 声明式页面：与 `page` 二选一（都没有则安装被拒）。 */
  view?: {
    /** 排版形态。扩展能控制的只有「这一页长什么样」，不是执行能力。 */
    kind: 'table' | 'cards' | 'list' | 'log';
    /** 缺省用 `nav.label`。 */
    title?: string;
    /** 数据多久算「旧」（秒）；面板据此把更新时间标灰。0 = 不提示。 */
    staleSec?: number;
    /** 数据文件：扩展目录内的相对路径（不许绝对路径或 `..`）。 */
    source: { file: string };
    /** 最多 20 个；**没声明的字段一个都不会给前端**。 */
    fields?: Array<string | {
      /** 字母开头，只含字母数字 `_ . -`，最多 40 位；`__proto__` / `constructor` / `prototype` 是保留字。 */
      key: string;
      label?: string;
      type?: 'text' | 'number' | 'url' | 'time' | 'tag' | 'image' | 'progress';
    }>;
  };
  /**
   * 设置表单：`true` = 显示 `config` 里的全部设置项；数组 = 只显示这几项；
   * `{ keys, title }` = 带小标题。只是**声明**，读写仍走宿主已有的配置接口。
   */
  form?: boolean | string[] | { keys?: string[]; title?: string };
  /** 页面按钮，最多 16 个。点了进队列，宿主不替扩展执行。 */
  actions?: Array<string | { id: string; label: string; confirm?: boolean }>;
  /** 聊天内命令，最多 6 条；只能转调已声明的 `actions`。 */
  commands?: Array<{
    name: string;
    action: string;
    desc: string;
    aliases?: string[];
    admin?: boolean;
    ownerOnly?: boolean;
  }>;
}

export interface ExtensionManifest {
  /** 固定 `1`。 */
  api?: 1;
  /** 固定 `dsh-extension`（框架插件不带这个值）。 */
  kind?: 'dsh-extension';
  /** 必须等于目录名，正则 `^[a-z][a-z0-9-]{1,31}$`。 */
  id: ExtensionId;
  /** 必须等于 `id`：工具名 / section 名 / 组名全由 id 推导。 */
  serverName: ExtensionId;
  name: string;
  description: string;
  /** 可选，覆盖自动生成的能力说明（上限 200 字）。 */
  usage?: string;
  transport: 'stdio' | 'streamable-http';
  /** stdio 必填。 */
  command?: string;
  args?: string[];
  /** streamable-http 必填，且只认回环地址。 */
  url?: string;
  /** 只管 QQ 会话的工具可见性；独立会话工具全见。 */
  mounts?: string[];
  memory?: ExtensionMemoryConfig;
  /**
   * 可调设置声明：字段名 → 声明。最多 64 个字段。
   * 面板会画表单，值存宿主侧，启动时通过 `ROOST_EXT_CONFIG` /
   * `ROOST_EXT_SECRET_<KEY>` 下发。
   */
  config?: Record<string, ConfigField>;
  /**
   * 扩展要用的权限（`/v1` 的 scope）。**不写 = 只有 `memory:write` + `state:read`**。
   * 敏感项（`say:write` / `proactive:write` / `message:write` 等）安装时需主人二次确认；
   * 未知项直接拒装。合法值见 `V1Scope`。
   */
  scopes?: V1Scope[];
  /**
   * 扩展形态。必须是字符串（写数字直接拒装）。决定它落在哪一档、能不能被继承；
   * 认不出的值**不拒装**，由 `ext-tier` 按 L3 最保守处理并在安装确认里说明。
   */
  form?: string;
  /**
   * 覆写声明：要接管的内置能力名（字符串数组）。元素会去重、去空、trim
   * （与 `ext-tier` 的 `listOf` 同一口径）；认不出的能力同样按最保守处理。
   */
  overrides?: string[];
  /** 自带页面 / 运行方式。安装时按 `normalizeUiSpec` 校验，坏声明直接拒装。 */
  ui?: ExtensionUiSpec;
  /** 市场元数据：本地完整性校验用。 */
  sha256?: string | null;
  size?: number;
  publishedAt?: string;
  /** `true` 表示被本地改过，不再参与更新校验。 */
  locallyModified?: boolean;
}

export interface V1ErrorBody {
  ok: false;
  error: string;
  message?: string;
}

export interface WhoAmI {
  ok: true;
  id: string;
  name: string;
  scopes: V1Scope[];
  /** 扩展令牌才有；面板发放的客户端为 `null`。 */
  extId: string | null;
}
