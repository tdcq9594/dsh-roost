/**
 * 面板 API 基址：跟随页面实际部署前缀。
 *
 * 网关把 DSH 挂在子路径（如 `/app/Harness/dsh/`）时，根绝对路径
 * `/roost/api` 会逃出前缀打到网关根（404 HTML）。DSH 注入 `<base href="./">`，
 * `document.baseURI` 就是页面真实地址，按它解析出同前缀的 API 基址。
 * 根路径、`about:blank`/`about:srcdoc`、无 `document`（Node 测试夹具）等
 * 情况一律回退 `/roost/api`，不抛错。
 */
const resolveApiBase = () => {
  try {
    const b = typeof document !== 'undefined' && typeof document.baseURI === 'string' ? document.baseURI : ''
    if (!b || !/^https?:/i.test(b)) return '/roost/api'
    const p = new URL('roost/api/', b).pathname.replace(/\/+$/, '')
    return p || '/roost/api'
  } catch {
    return '/roost/api'
  }
}
const API = resolveApiBase()
/**
 * 密钥路径 → 人话。
 *
 * 后端 `droppedSecrets` 回的是点分路径（`tts.apiKey`），直接摆给用户看
 * 等于让 TA 去认代码字段。这张表的键必须和后端 `SECRET_IDENTITY`
 * 的 `secret` 路径一致（`test/client-render.test.js` 钉住）；认不出的原样显示。
 */
const SECRET_LABELS = {
  'tts.apiKey': '语音密钥',
  'tts.gptSovits.apiKey': 'GPT-SoVITS 密钥',
  'tts.mimo.apiKey': 'MiMo 密钥',
  'tts.minimax.apiKey': 'MiniMax 密钥',
  'tts.breeze.key': 'Breeze 密钥',
  /** 这两项当前没有可换的目标（固定端点），配着是给以后加守卫时不留窟窿 */
  'tts.volcano.apiKey': '豆包语音密钥',
  'tts.fishApiKey': 'Fish 密钥',
  'memory.embedding.apiKey': '向量模型密钥',
  'backup.remote.gitee.token': 'Gitee 令牌',
  'backup.remote.webdav.pass': 'WebDAV 口令',
  'backup.remote.passphrase': '备份加密口令',
}
/** 把路径列表翻成人话；空/非数组回空串，调用方按 `if (s)` 判 */
const secretNames = (list) =>
  (Array.isArray(list) ? list : []).map((p) => SECRET_LABELS[p] || p).join('、')
/**
 * 超过这个大小才走「缩略图」那条路。
 *
 * 小图直接给浏览器，省一次 fetch + 重编码；大图（壁纸、长截图）一屏铺
 * 二十张会把面板拖死——先降采样成 320px 宽的 JPEG 再显示，顺手存到
 * 服务端，下次打开就是几十 KB。
 *
 * 阈值必须和后端视觉模型的上限对齐：`ts-src/gallery-organize.ts` 的
 * `MAX_B64 = 400_000`（base64 字符数）。base64 长度 = 4 * ceil(n / 3)，
 * 原图 300,000 字节正好是 400,000 字符，再大 1 字节就超限。以前写
 * `700 * 1024`，原图 300,001 ~ 716,800 字节的图既超上限、又不够生成
 * 缩略图，整理永远报「图太大」——这就是死区。
 *
 * 注意**不能写成 300 * 1024（307,200）**：那还留着 300,001 ~ 307,199
 * 约 7KB 的死区；这里就是精确的 300_000（= Math.floor(400_000 / 4) * 3）。
 */
const THUMB_MIN = 300_000
/** 首次创建工作区的默认名字；只影响「还叫目录名」的那些，用户改过的不动 */
const DEFAULT_WORKSPACE_TITLE = 'Roost·QQ'
/**
 * 交流反馈群。后端 `src/support.js` 的 `GROUP_ID` 是同一份事实——
 * 以前这个号在「更新」页和「关于」页各写一遍，改群时必漏一处。测试钉住两边一致。
 */
const FEEDBACK_GROUP = '1130901545'
/**
 * 提 issue / 看 FAQ 的地址：后端 `LINKS` 兜一份，这里再兜一份。
 *
 * 为什么要重复：弹窗打开时 `/support/info` 可能还没回来，甚至**永远回不来**
 * （面板半死不活正是用户来点这个按钮的时刻）。那时外链必须仍然在——
 * 「等接口」等于在最需要求助的时候把求助入口也一起关掉。
 *
 * **issue 只有 GitHub**：Gitee 是只读镜像，维护者不那边看 issue，
 * 给第二个入口只会让人以为提过了。FAQ 两站都给——国内打不开 GitHub 时
 * 至少还能看文档。
 */
const SUPPORT_LINKS = {
  github: {
    issues: 'https://github.com/roost-qq/dsh-roost/issues/new',
    faq: 'https://github.com/roost-qq/dsh-roost/blob/main/README.md#%E5%B8%B8%E8%A7%81%E9%97%AE%E9%A2%98',
  },
  gitee: {
    faq: 'https://gitee.com/tdcq9594/dsh-roost/blob/main/README.md#%E5%B8%B8%E8%A7%81%E9%97%AE%E9%A2%98',
  },
}

/**
 * QR SVG 是宿主给的，不是用户输入，但面板用 `dangerouslySetInnerHTML`
 * 插进去——上游一旦把 SVG 拼错或被替换，就是面板内的 XSS。
 * 只留 svg 本身：剥脚本、外部嵌入、内联事件和 javascript: 链接。
 */
const safeSvg = (s) => {
  const t = String(s || '').trim()
  /**
   * 从第一个 `<svg` 开始截，不要求整串以它开头：
   * qrcode 的 `toString` 现在不带 XML 声明，但换版本/换实现可能带
   * `<?xml …?>` 或注释——写死 `^<svg` 会让二维码直接变空白，而且不报错。
   */
  const i = t.toLowerCase().indexOf('<svg')
  if (i < 0) return ''
  /**
   * **反复剥到稳定为止**。
   *
   * 单遍黑名单挡不住自嵌套：`<scr<script>ipt>` 剥掉内层后，剩下的两半
   * 正好拼回一个完整的 `<script>`（2026-11 审查实测能绕过）。
   * 每轮至少少一个标签，几轮就收敛；上限 8 轮只是防病态输入。
   */
  const strip = (s) => s
    .replace(/<\s*(script|foreignObject|iframe|object|embed|animate|set)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*(script|foreignObject|iframe|object|embed|animate|set)\b[^>]*\/?>/gi, '')
    /**
     * 前导用 `[\s/]` 而不是 `\s`：`<svg/onload=alert(1)>` 里属性前的 `/`
     * 会被 HTML tokenizer 当成属性分隔符，和空格等价（2026-11 复核实测）。
     */
    .replace(/[\s/]on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    /**
     * 二维码不需要任何链接，直接把 href/xlink:href 全剥掉。
     * 只挡 `javascript:` 字面量不够：`java\tscript:`、无引号、
     * 大小写混写都能绕过，而这里本来就没有合法的链接用途。
     */
    .replace(/[\s/](href|xlink:href)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  let out = t.slice(i)
  for (let n = 0; n < 32; n += 1) {
    const next = strip(out)
    if (next === out) break
    out = next
  }
  /**
   * **fail-closed**：剥到上限还剩危险标签/事件，就一个字都不给。
   *
   * 二维码画不出来只是难看；放一个 `<script>` 进面板是另一回事。
   * 深度嵌套（十几层 `<scr<script>…`）会一次只收敛一层，靠这个兜底。
   */
  if (/<\s*(script|foreignObject|iframe|object|embed|animate|set)\b/i.test(out)) return ''
  if (/[\s/]on[a-z]+\s*=/i.test(out)) return ''
  return out
}

/* ---------------- 请求 ---------------- */

/**
 * 所有请求走这一个，别再用裸 `r.json()`。
 *
 * 裸 json() 遇到空 body 只会抛 `Unexpected end of JSON input`，
 * 完全看不出是哪个接口、什么状态码。这里把状态码和路径都带上，
 * 回的不是 JSON 也把前 80 字打出来。
 */
const req = async (p, init?) => {
  try {
    const r = await fetch(API + p, { cache: 'no-store', ...init });
    const text = await r.text();
    if (!text) {
      return {
        ok: false,
        message: `插件没回内容（HTTP ${r.status}，${p}）—— 多半是插件没加载完或路由没注册，重载 DSH 再试`,
      };
    }
    try {
      /**
       * 用 `httpStatus`，**不能**叫 `status`：
       * `/setup/qr/poll` 的业务字段就叫 `status`（pending/done），覆盖掉会直接坏扫码。
       */
      return { ...JSON.parse(text), httpStatus: r.status };
    } catch {
      return { ok: false, httpStatus: r.status, message: `插件回的不是 JSON（HTTP ${r.status}，${p}）：${text.slice(0, 80)}` };
    }
  } catch (e) {
    return { ok: false, message: '连不上插件：' + e.message };
  }
};

const get = (p) => req(p);
/**
 * `viaExt` 是「谁在调面板 API」的标记：`@panel` = 面板自己的按钮（全权），
 * 扩展页面转发时是那个扩展的 id（按它的 scope 判权，见 `src/ext-quick-guard.js`）。
 *
 * **在 `post()` 统一加**，不靠每个调用点记得写：漏传会被服务端 400。
 * 放在 spread 之前，`EXT_POST(..., { viaExt: id })` 能覆盖它。
 */
const post = (p, body) =>
  req(p, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(p === '/quick' ? { viaExt: '@panel', ...(body || {}) } : (body || {})),
  });

const clone = (o) => JSON.parse(JSON.stringify(o))
const setPath = (obj, path, value) => {
  const next = clone(obj)
  let cur = next
  const ks = path.split('.')
  for (let i = 0; i < ks.length - 1; i++) cur = cur[ks[i]] = cur[ks[i]] || {}
  cur[ks[ks.length - 1]] = value
  return next
}
const getPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj)

export { API, DEFAULT_WORKSPACE_TITLE, FEEDBACK_GROUP, SUPPORT_LINKS, THUMB_MIN, get, getPath, post, req, safeSvg, secretNames, setPath }
