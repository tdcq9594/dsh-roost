/**
 * 插件配置。存在 DSH 的数据目录里，不碰 Roost 的配置。
 *
 * 为什么不复用 Roost 的 config/bot.json：那份里是 AppID / Secret 这类凭证，
 * 属于「机器人运行环境」；这里是「DSH 这边怎么被找到、用什么人格」，
 * 生命周期不一样，混在一起升级和迁移都麻烦。
 */
import { readFileSync, chmodSync, mkdirSync, existsSync, renameSync } from 'node:fs';
import { writeFileAtomic } from './atomic.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
/**
 * 频道发帖的默认值放在 `channel-post.js` 里（那份才是唯一来源），
 * 这里只展开一次。该模块不 import 本文件，不会形成循环依赖。
 */
import { POST_DEFAULTS } from './channel-post.js';
import { isOff, isOn, isExplicitOn } from './toggle.js';
/**
 * 档位表的唯一来源在 `affinity.js`（`levelsOf` / `validateLevels`）。
 *
 * 这里只 import 那两个纯函数：`affinity.js` 不 import 本文件，不会成环；
 * 配置归一化与运行时读档因此共用**同一份**校验，不会「面板能存、运行时认不出」。
 */
import { levelsOf, validateLevels } from './affinity.js';
/** U56：聊天指令覆盖（别名 / 禁用触发名 / 冷却 / 0–5 权限）的归一化规则唯一出口 */
import { normalizeOverrides } from './command-overrides.js';
/**
 * F1 批 1：子智能体委派配置的归一化规则唯一出口在 `subagent-bridge.js`
 * （纯逻辑，不依赖本文件，不会成环）。这里 import 并转出，配置/测试共用同一份。
 */
import { normalizeChatSubagent } from './subagent-bridge.js';
export { normalizeChatSubagent };
/** F2 B0：后台任务 kind 白名单的唯一来源（bg-tasks.ts 不依赖 config，不成环） */
import { BG_DEFAULT_KINDS, BG_KINDS } from './bg-tasks.js';
/** U61：`security.approval` 段的默认值与夹取规则唯一来源（纯逻辑，不依赖本文件） */
import { approvalSettingsOf } from './approval-relay.js';
/** U63：出站去重阈值常量与夹值口径唯一来源（similar-text.ts 零依赖，不成环） */
import { SIMILAR_SOFT_DEFAULT, SIMILAR_MIN_THRESHOLD, SIMILAR_MAX_THRESHOLD, clampSimilarThreshold, } from './similar-text.js';
/** 数据根：默认 ~/.dsh/dsh-roost，可用 DSH_ROOST_DATA 覆盖（根目录本身，不受 botId 影响） */
function dataRoot() {
    return process.env.DSH_ROOST_DATA || join(homedir(), '.dsh', 'dsh-roost');
}
/**
 * 058：botId 合法字符集。首字符必须字母数字，后面可带 `.` `_` `-`，最长 64。
 * 不合规**直接抛错**（拒启动），不转义、不静默改路径——两个 id 撞同一目录 = 串数据。
 */
const BOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export function safeSeg(v) {
    const s = String(v ?? '').trim();
    if (!s)
        return '';
    if (!BOT_ID_RE.test(s)) {
        throw new Error(`botId 不合法：「${s}」——只能 [A-Za-z0-9._-]、首字符字母数字、最长 64`);
    }
    return s;
}
let activeBotId = '';
/** 058：进程级「当前这只鸟」。未设 = 空 = 老行为（一切在根目录） */
export function setActiveBotId(id) {
    activeBotId = safeSeg(id);
}
/** 058：只读当前生效的 botId（面板/诊断用；未设返回空串） */
export function currentBotId() {
    return activeBotId;
}
/**
 * 058：数据目录。传了 botId 或设过 DSH_ROOST_BOT → `<root>/bots/<id>`；
 * 都没设 → `<root>`（逐字等于改前行为，206 处既有调用零改动）。
 */
export function dataDir(botId) {
    const root = dataRoot();
    const id = botId === undefined ? activeBotId : safeSeg(botId);
    const d = id ? join(root, 'bots', id) : root;
    if (!existsSync(d))
        mkdirSync(d, { recursive: true });
    return d;
}
/** 058：共享资产目录（onnx / tts / deps / tmp / extensions 安装目录）——永远在根目录，不受 botId 影响 */
export function sharedDir() {
    const root = dataRoot();
    if (!existsSync(root))
        mkdirSync(root, { recursive: true });
    return root;
}
const FILE = () => join(dataDir(), 'config.json');
/**
 * 首次接入向导的版本号。
 *
 * 参考 aurabot 的 `setupDone`，但用**递增版本**而不是布尔：这个版本移除了
 * ai-chat、只留直连，老用户升级后必须重新接一遍，不能像 aurabot 那样
 * 「老配置直接算完成」。以后再出破坏性迁移，把这个数 +1 即可让所有人重走。
 *
 * 配置里存的是「已经走到第几版」（`setup.wizardVersion`），低于它就弹向导。
 * 新装 = 0，老配置没有这个字段 = 0，两种人都得走，正好符合要求。
 */
export const WIZARD_VERSION = 1;
export const DEFAULTS = {
    /**
     * 总开关。关掉后**全停**：消息一条不接（不进模型、不写记忆、不占额度）、
     * 出站一条不发、六个定时行为与两个启动补跑一起停。
     *
     * 缺省 `true`：老配置没有这个键，升级后行为必须逐字节一致。
     * 面板本身照常可用——它走宿主 HTTP，不经 QQ 通道。
     */
    enabled: true,
    /**
     * 试运行。照常收消息、照常跑模型、照常写记忆与日记，只是**不真的发到 QQ**。
     *
     * 拦截点在最底层的 `channel.send`（四条出站路径的唯一汇合处），
     * 另加短记的 `publish()`——它直接 `callQq('putThread')`，不走通道。
     *
     * 缺省 `false`：不做任何人的默认动作。
     */
    dryRun: false,
    /**
     * 主动发言出站策略（P3 对照补齐）：管「扩展刷完东西能不能直接私聊主人」。
     * pass=照旧直发（默认）/ gate=发前问引擎 / broker=由引擎决定时机。
     * 开着门闸但没有可用引擎时一律不放行——绝不静默退回直发。
     */
    outboundPolicy: { tier: 'pass', activePolicy: 'auto' },
    /**
     * F2 后台任务（B0 仅契约层，默认关零接线）。
     *
     * `enabled:false` 时所有入口保持旧同步路径、runner 不启动、无新定时器；
     * 键必须全列在这里，否则 `saveConfig` 的 `pruneTo(DEFAULTS)` 会静默裁掉。
     * 手改字符串/越界值由 `backgroundSettings()` 在 load/save 两处归一化。
     */
    background: {
        enabled: false,
        maxConcurrent: 1,
        queueMax: 8,
        timeoutSec: 600,
        cancelGraceSec: 15,
        keepTerminalDays: 7,
        keepTerminalMax: 200,
        notifyOnDone: true,
        /**
         * 定时任务（`origin:'timer'`）终态回执策略（195）：`'failures'`（默认，仅失败通知）/
         * `'all'`（等价旧统一行为）/ `'none'`（全静默）；只影响 timer，手动/面板等 origin 不受影响。
         * 非法或缺失由 `backgroundSettings()` 归一为 `'failures'`。
         */
        notifyTimer: 'failures',
        notifyMaxChars: 180,
        notifyMaxPerHour: 6,
        kinds: [...BG_DEFAULT_KINDS],
        /**
         * 206（F2 B3b）DSH 后台作业镜像桥接：默认 `false`（不订阅 `ctx.jobs`、不镜像、
         * 不发回执；已有镜像历史仍只读可见）。开启还需 `cordis.patch.yml` 的 roost 私聊/群聊
         * preset 挂 `tool-jobs`（`completionDelivery: quiet`）并**重启 DSH**；`quiet` 仍会向
         * 会话 inbox 注入一次完成通知。关闭只停桥接，不会从模型工具面移除 `job_*` 三工具。
         * 必须在 DEFAULTS 里显式列出，否则 `saveConfig` 的 `pruneTo` 会把用户写的键裁掉。
         */
        dshJobs: false,
    },
    /**
     * 扩展级配置（`ext.<id>.*`）：目的引擎 `ext.purpose.*`、自驱 `ext.autotelic.*` 都落这里。
     *
     * **必须是空对象**：`pruneTo` 对空 shape 的语义是「保留整个值」，
     * 所以用户写的任何 `ext.xxx` 都能存住。如果这里写成 `{ purpose: {...} }`，
     * `pruneTo` 只保留 `purpose` 一个键——其他扩展的配置会在每次保存时被静默丢掉。
     * 这也正是之前 `ext.purpose.enabled` 存不住、目的引擎永远开不起来的原因。
     */
    ext: {},
    /**
     * 聊天内命令（框架 1.2.0 起）：宿主把自己的基础指令注册到 roost 侧，
     * 群里发 `/model` 由框架拦下再转给宿主执行。
     *
     * **默认开**（主人 2026-11-28 定）：装了就该能用，不然「功能写了但没人知道
     * 要开」；多个机器人在同一个群里抢 `/model` 的情况，用 `disabled` 单条关。
     *
     * `disabled` 是**命令名**（英文规范名，不是中文别名）——别名是入口，关的
     * 应该是那条命令本身。
     */
    commands: {
        enabled: true,
        disabled: [],
        /**
         * U56：逐条命令覆盖（键 `host:<命令名>` / `ext:<扩展 id>:<命令名>`）。
         *
         * **必须是空对象**（`pruneTo` 对空 shape 的语义是保留整值，同 `ext: {}`）；
         * 写成有键的形状会把用户保存的其它覆盖键在每次保存时静默裁掉。
         * 旧配置没有这个键 → 归一为 `{}`，默认行为与加入前逐字节一致。
         */
        overrides: {},
    },
    server: {
        /** 固定服务的端口（/v1 控制面、TTS、健康检查）。端口被占会自动顺延 */
        port: 17321,
        /** 共享密钥。请求要带 X-Roost-Token 头；留空表示不校验（只绑本机时可行） */
        token: '',
    },
    /**
     * 可选语音合成。默认关闭：不请求上游、不加载本地模型。
     * provider 的输出通过固定回环服务交给调用方，音频格式由响应 Content-Type 指明。
     */
    tts: {
        enabled: false,
        /**
         * openai = OpenAI 兼容 /audio/speech；gpt-sovits = 原生 API；sherpa = 本地 ONNX（离线）；
         * edge = 微软在线朗读；mimo = 小米 MiMo（音频从 chat/completions 里以 base64 回）；
         * auto / windows / cosyvoice / volcano / fish-free / breeze / minimax 见 src/tts-providers.js
         */
        provider: 'openai',
        /** OpenAI-compatible API 根地址，需包含版本前缀（例如 /v1） */
        baseUrl: '',
        apiKey: '',
        model: '',
        voice: '',
        timeoutSec: 30,
        maxChars: 300,
        /**
         * 语速倍率，内置五家 **共用这一个**。1 是原速。
         * 新来源里火山 / MiniMax 用自己的 speedRatio / speed，其余没有语速字段。
         *
         * 范围 0.5–2：各家上限不同（OpenAI 到 4、微软 rate 到 +200%），
         * 取交集最保守，面板上一个输入框切换 provider 时不用重填。
         * 各 provider 内部再各自夹紧一次。
         *
         * 以前只有 `sherpa.speed`，云端和 GPT-SoVITS 都没得调——同一个「语速」
         * 分成两套配置最容易出现「改了没反应，因为改的不是当前 provider 那份」。
         */
        speed: 1,
        gptSovits: {
            /** GPT-SoVITS 安装目录（含 api_v2.py 和 runtime 的那层）。填了就能在面板一键启动 */
            installDir: '',
            /**
             * 随 DSH 启动自动拉起 GPT-SoVITS 进程（默认关）。
             *
             * 只在 provider 选了 gpt-sovits、且 installDir 已填时才生效；
             * 进程归 gptLauncher 管，插件卸载/HMR 时由它的 dispose 带走，不留孤儿。
             */
            autoStart: false,
            /** 要用的角色名（面板扫描出来的下拉）。留空 = 用 tts_infer.yaml 里已经加载的那个 */
            model: '',
            /**
             * 手动指定权重路径，**优先于上面按角色名自动配对的结果**。
             *
             * 自动配对靠 `guessCharacter()` 从文件名猜角色名，权重一多（用户实测
             * 有 15 个）很容易把不同 epoch、不同角色的 GPT/SoVITS 配错一对，
             * 表现就是「输出正常但音色完全不对」。填了这两个就以它为准。
             * 路径是 **GPT-SoVITS 服务进程**能读到的（绝对路径最稳），留空 = 用扫描结果。
             */
            gptWeights: '',
            sovitsWeights: '',
            /** GPT-SoVITS API 根地址，例如 http://127.0.0.1:9880 */
            baseUrl: '',
            /** 反向代理可选 Bearer 密钥；原生本地 API 通常留空 */
            apiKey: '',
            /** GPT-SoVITS 服务进程能读取到的参考音频路径 */
            referWavPath: '',
            promptText: '',
            promptLanguage: '中文',
            textLanguage: '中文',
            /** api.py 常见协议字段命名：v1=refer_wav_path，v2=ref_audio_path */
            apiVersion: 'v1',
            /** 原生 API 默认根路由；兼容 fork 可指定其固定相对路由 */
            endpointPath: '/',
            /**
             * v2 推理参数（对齐扩展市场的「语音回复」）。
             *
             * 只作用于 v2，v1 的 api.py 没有这些字段，硬塞会被请求校验拒掉。
             * 默认值和 GPT-SoVITS WebUI / voice-reply 一致：用户不用重新调一遍。
             */
            textSplitMethod: 'cut5',
            fragmentInterval: 0.3,
            topK: 15,
            topP: 1,
            temperature: 1,
            batchSize: 1,
            /**
             * 复用上次语义结果：同一段文本改语速/换音色时跳过 GPT 采样。
             * 需要一键启动的服务（带语义缓存适配器），原版 api_v2.py 没有这个路由。
             */
            freeze: false,
            /** 一键启动时是否启用语义缓存适配器（默认关，兼容原版服务） */
            semanticCache: false,
            /**
             * 一键启动后写入的扫描结果（角色名 → 权重相对路径）。
             * 不是用户要填的字段：合成路径靠它在运行时按角色切权重，
             * 面板重启后会被 onReady 重新覆盖。
             */
            models: [],
            /**
             * 音色方案库（对齐扩展「语音回复」）。只存音色字段与全局语速的快照，
             * **不存密钥**；最多 50 套，由 src/gpt-profiles.js 校验与裁剪。
             */
            profiles: [],
            /** 当前正在使用的方案 id；删掉方案时清空，但当前音色配置不动 */
            activeProfileId: '',
        },
        /**
         * 微软在线朗读（Edge TTS）。
         *
         * 不用填地址、不用填 Key，选一个音色就能用；依赖在面板一键装到
         * `dataDir/tts-edge/node_modules`。**文本会发到微软的服务器**，
         * 介意隐私就换本地 sherpa。
         */
        edge: {
            voice: 'zh-CN-XiaoxiaoNeural',
        },
        /**
         * 小米 MiMo（`mimo-v2.5-tts` 系列）。
         *
         * 它**没有** `/audio/speech`：音频是走 `POST /chat/completions` 合成的，
         * 以 base64 回在 `choices[0].message.audio.data` 里。所以必须单独一个
         * provider——填进 openai 分支的话，`status()` 会判「已配置」，
         * 直到真正合成才 404（issue #4 实测）。
         *
         * `messages` 里 **`assistant` 那条才是要念的文本**，`user` 那条是语气/
         * 音色描述（`voicedesign` 模型下必填）。没有 `speed` 参数，固定原速。
         */
        mimo: {
            /** 根地址，含版本前缀；代码里会自动接 `/chat/completions` */
            baseUrl: 'https://api.xiaomimimo.com/v1',
            apiKey: '',
            model: 'mimo-v2.5-tts',
            /** 预置音色见 `src/tts.js` 的 `MIMO_VOICES`；`voiceclone` 模型也可填样本 */
            voice: 'mimo_default',
            /** 语气提示，会作为 `user` 消息发出去 */
            prompt: '请用自然、亲切的语气朗读下面这句话。',
        },
        /**
         * 下面几段是「声音来源」里除内置五家之外的来源（对标 aurabot）。
         * 有本地（cosyvoice）也有云端；云端密钥只由主人配置填，模型只给文本。
         */
        /** 本地 CosyVoice 官方 FastAPI：裸 PCM 或 WAV，采样率用于给裸 PCM 包头 */
        cosyvoice: {
            url: 'http://127.0.0.1:50000',
            mode: 'sft',
            spkId: '中文女',
            instruct: '',
            sampleRate: 22050,
        },
        /**
         * 豆包语音（火山引擎）：音色决定 1.0/2.0 模型，resourceId 留空按音色自动配。
         * U80 自定义复刻音色：customVoiceType 非空时优先走复刻（speaker 用它），
         * 资源按 customResourceId 白名单选 seed-icl-*；留空逐字走预置路径。
         */
        volcano: {
            apiKey: '',
            resourceId: '',
            voiceType: 'zh_female_vv_uranus_bigtts',
            speedRatio: 1,
            customVoiceType: '',
            customResourceId: 'seed-icl-2.0',
        },
        /** Fish Audio S2.1 Pro Free：音色 ID 是 32 位十六进制 */
        fishApiKey: '',
        fishReferenceId: '',
        /** Breeze：cloud 填 key + 音色 id；local 填自建服务地址 */
        breeze: {
            mode: 'cloud',
            url: 'https://api.breeze.blue',
            key: '',
            voiceId: '',
            model: 'breeze-tts-2',
            languageCode: 'zh',
            instructions: '',
            outputFormat: 'mp3_24000_128',
            sampleRate: 24000,
            guidanceScale: 0,
        },
        /** MiniMax：海外账号把 baseUrl 改成 https://api.minimax.io */
        minimax: {
            apiKey: '',
            baseUrl: 'https://api.minimax.cn',
            voiceId: 'Chinese (Mandarin)_Soft_Girl',
            model: 'speech-2.8-turbo',
            emotion: 'auto',
            speed: 1,
            pitch: 0,
        },
        /**
         * 本地 ONNX 推理（sherpa-onnx-node）。
         *
         * 引擎和模型都不进插件目录，放在数据目录里：
         *   · `dataDir/tts-runtime/node_modules` —— 原生模块（23MB），删目录即卸载
         *   · `dataDir/tts-models/<模型>`         —— 模型文件（aishell3 约 30MB）
         *
         * 这样 DSH 更新插件时不会把用户装的东西覆盖掉，也方便一键安装/卸载。
         */
        sherpa: {
            /** 目前只有 aishell3（30MB / 8kHz / 174 个音色），加模型要在 tts.js 的 SHERPA_MODELS 里登记 */
            model: 'aishell3',
            /** 留空 = 数据目录/tts-models/vits-icefall-zh-aishell3；填了就按填的找 */
            modelDir: '',
            /** 说话人编号（aishell3 是 0-173），换一个就是换一个音色 */
            sid: 88,
            /**
             * 语速已经统一到 `tts.speed`（内置五家共用一份）。
             * 这里**不再有** `speed` 字段：留着一个改了不生效的同名字段，
             * 比没有更让人困惑——「我明明改了语速」却听不出区别。
             */
            /** CPU 线程数。2 已经够快，加多了在小机器上反而抢 CPU */
            numThreads: 2,
        },
    },
    /**
     * 5.11 安全防护：危险命令二次确认 + 出站 URL 的 SSRF 校验。
     * 两项都默认开；`allowPrivate` 是给自建内网服务留的显式开关，
     * 不是「看起来像本机就放行」。
     */
    security: {
        dangerousConfirm: true,
        /**
         * 009（002 ⑥-1）：管理员档文件写操作逐次主人确认，**默认关**。
         *
         * 默认关时行为与旧版逐字节一致；管理员档（`admin`）默认没有文件工具，
         * 只有主人显式授予 `write` / `edit` / `apply_patch` 等之后才会触发。
         * 开启后每次管理员请求写文件都要主人在私聊里回「确认」，一次性放行。
         * `tools` 可选追加工具名（默认空；归一化 trim/小写/去重/合法字符）。
         */
        adminFileConfirm: {
            enabled: false,
            tools: [],
        },
        ssrf: {
            allowPrivate: false,
            allowHosts: [],
        },
        /**
         * U61（P1）敏感操作授权中继。
         *
         * - `enabled`：中继总开关；关掉后扩展群管退回旧 `confirm:true` 行为；
         * - `ttlMs`：票据有效期（30s–1h，默认 5 分钟）；
         * - `maxPendingPerChat` / `maxPendingGlobal`：同会话 / 全局待批准上限；
         * - `viaPanel`：面板 `GET /approvals` 与 `POST /approvals/resolve` 开关；
         * - `legacyConfirmFlags`：true=保留同请求 `confirm:true` 过渡兼容，
         *   false=必须走票据（扩展群管与面板群管高危路由不再认旧标志）。
         * 旧盘缺这段时按默认合并（零迁移）；归一化在 `normalizeSecurityApproval`。
         */
        approval: {
            enabled: true,
            ttlMs: 300_000,
            maxPendingPerChat: 1,
            maxPendingGlobal: 8,
            viaPanel: true,
            legacyConfirmFlags: true,
        },
    },
    chat: {
        /**
         * 5.13 单聊「正在输入」：回合开始前先告诉对方在打字（官方 msg_type=6）。
         * 一轮可能跑几十秒，没有这个提示时对方看到的是完全没反应。
         * 每会话 60 秒最多一次；只对私聊。默认开，嫌多可以关。
         */
        typing: true,
        /**
         * U63 出站近似去重（默认关）：同一目标短时间内发两条几乎一样的话，只留第一条。
         *
         * 挡的是「同一段被发两遍」，不是「这句话说过」：每目标保留最近 K 条、
         * 时间窗内比较；豁免句/被拦句不覆盖基准；短句、媒体/卡片/标记/引用/URL/代码、
         * 否定或数字改口一律放行（见 similar-text.js / outbound-dup.js）。
         * 旧键 `chat.dupSimilarity` 由 normalizeDedupeBeforeMerge 迁移：非 0 且未显式
         * 配置 `outboundDedup.enabled` → `{enabled:true, threshold:clamp(旧值)}`，
         * 归一键后旧键从配置里清除、不再落盘。
         */
        outboundDedup: {
            enabled: false,
            threshold: SIMILAR_SOFT_DEFAULT,
            windowSec: 600,
            minLen: 8,
            maxCompare: 3,
            maxChars: 2000,
            segmentDedupe: false,
        },
        /** 一轮最多等多久（秒）：留余量给回话，别让用户干等 */
        turnTimeoutSec: 150,
        /**
         * 长程任务活动窗口（默认关，老行为不变）。
         *
         * 开启后不再按绝对 150s 截断，而是「idleSec 内没有成功 qq_send 才截断」；
         * remindSec 到点先用 steer 提醒汇报真实进度。hardCapSec 不可重置，防无限续期。
         * 面板约束 remindSec < idleSec <= hardCapSec；手改配置由 longTaskSettings() 兜底。
         */
        longTask: {
            enabled: false,
            idleSec: 300,
            remindSec: 240,
            hardCapSec: 1800,
        },
        /**
         * U34 新消息打断（批 2 落地软打断；批 3 接真中止）。
         *
         * - `enabled`：总开关，默认开。关掉退回旧行为：新消息只按插话（steer）
         *   或攒批排队，等上一轮说完再回（面板「新消息打断正在说的这轮」即它）。
         * - `hard`：默认开。批 3 起为 true 时尝试 `agent.cancel` 真中止；false
         *   只用软打断（旧轮跑完但结果丢弃）。本批行为恒为软打断。
         *
         * 手改配置写成字符串 `"false"` 时由 `normalizeChatInterrupt()` 归一成布尔。
         */
        interrupt: {
            enabled: true,
            hard: true,
        },
        /**
         * 166 B1 / 174 B3b / 027：统一异步任务与子智能体委派（16 个配置键 + 内部迁移标记
         * `_schema`，共 17 键；B3b 起 enabled 默认开，027 起 forceDelegate 默认关）。
         *
         * `enabled` 总开关（`features.chatSubagent` 同源，B3b 起默认 true）；
         * `forceDelegate` 强制主会话只用任务工具（027 起默认 false：默认不强制委派，
         * 主会话直接拥有本机/联网工具，长任务才按需派 `roost_task`）。
         * 一次性迁移：`normalizeChatSubagent()` 给输出打内部标记 `_schema: 2`；旧配置
         * （无标记或 `_schema < 2`）的 `forceDelegate` 一律迁为 false（含旧默认写死的
         * true），带标记后才保留用户显式 true。**显式 false 保持**。
         * `agentPreset`/`workspacePreset` 只接受安全 id；
         * `taskTimeoutMin` 1..180、`maxActive` 1..12、`maxActivePerUser` 1..4、
         * `reviewTimeoutSec` 10..600（旧 `timeoutSec` 别名迁移，新键优先）、
         * `dedupeWindowSec` 0..600、`noticeRetries` 0..10、`sentContextWindowSec` 0..600。
         * 旧 `maxPerTurn` 读入忽略、不再输出。手改配置由 `normalizeChatSubagent()`
         * 在 load/save 两处归一。
         */
        subagent: {
            enabled: true,
            forceDelegate: false,
            agentPreset: 'roost-subagent',
            workspacePreset: 'roost-subagent-workspace',
            taskTimeoutMin: 30,
            maxActive: 6,
            maxActivePerUser: 2,
            resultMaxChars: 4000,
            maxTaskChars: 8000,
            reviewTimeoutSec: 120,
            allowInGroup: false,
            allowAdmin: false,
            dedupeWindowSec: 60,
            noticeRetries: 3,
            keepReadOnly: false,
            sentContextWindowSec: 180,
            /** 内部迁移标记（不是用户配置项；由 normalizeChatSubagent 输出并随保存落盘） */
            _schema: 2,
        },
        /**
         * 167 工具定义折叠 B1（默认关）：开启后只常驻 always 8 个（7 核心 + `roost_task`）
         * + `load_tools`，其余宿主工具按组暂存、由 `load_tools({groups})` 按需注册；`maxGroups` 一次
         * 最多加载组数，`ttlTurns` / `ttlMinutes` 是展开状态保留的轮数 / 分钟数。
         * 默认 `false` 时注册集合与旧行为逐字节一致；手改配置由
         * `normalizeChatToolLoader()` 在 load/save 两处归一（B1 不提供面板 UI）。
         */
        toolLoader: {
            enabled: false,
            maxGroups: 3,
            ttlTurns: 3,
            ttlMinutes: 5,
        },
        /**
         * U64 群管 8 工具聚合（方案 B，默认关）。
         *
         * - `aggregate:false`（默认）：旧 8 名（`qq_group_info` 等）逐字段/逐行为不变，
         *   零行为变化；
         * - `aggregate:true`：只注册 `qq_group`（只读 4 动作）+ `qq_group_admin`（主人写 4 动作），
         *   旧 8 名不再注册（除非 `legacyAlias:true` 额外挂旧名薄壳，默认关）；
         * - 手改配置由 `normalizeChatGroupTools()` 在 load/save 两处归一（布尔 fail-closed）。
         */
        groupTools: {
            aggregate: false,
            legacyAlias: false,
        },
        /**
         * 整轮一段正文都没吐、但思考里其实写了定稿时，从思考里把那段捞出来发。
         *
         * 默认关：捞取只认「定稿 / 最终回复 / 最后 N 行」这类标记，没有标记就
         * 什么都不发——宁可这一轮沉默，也不能把内心独白当话发出去。开之前
         * 先确认模型确实会写这类标记（真机上常见于推理型模型）。
         */
        rescueFromThinking: false,
        /**
         * 给不给她「翻聊天记录」的工具（`chat_look`）。
         *
         * 和 `memory.tools` 同一信任级别：都是只读，关掉不影响她说话。
         * 默认开；面板「能力」页能关（见 `features.js` 的 `chatTools`）。
         */
        tools: true,
        /**
         * 同一会话的排队软上限。
         *
         * 超出不再拒绝、也不回「上一条还在想」，只记日志继续排队（照 AstrBot 的
         * 会话锁「忙 = 等待」）；`0` = 连这条日志也不记，无限排队。
         * 真正的淘汰靠 `queueMinBudgetSec`：出队时剩余预算不够才丢，同样静默。
         */
        queueMax: 2,
        /**
         * 轮到它时剩余时间不足这么多秒就不跑了。
         *
         * 一轮超过 180 秒体验就很差了，跑一次模型 + 工具链常见十几秒；剩不到 30 秒还开跑，
         * 大概率赶不上回话窗口，白烧一次调用。
         */
        queueMinBudgetSec: 30,
        /**
         * 允许**在群里**查别的群的消息。
         *
         * 默认关。关着时跨群查询只在主人私聊里可用——因为群里的回复是
         * 所有人都看得见的，一旦允许「在 A 群问 B 群聊了啥」，B 群的对话就漏给 A 群了。
         *
         * 打开后**仍然只对主人开放**：这是个「我知道风险、我担着」的开关，
         * 不是「给群友开权限」。目标也仍然只能是群，别人的私聊永远不查。
         */
        crossChatInGroup: false,
        /**
         * 群友能不能用 `chat_look`（会话查询工具）。
         *
         * 默认关 —— 20:42 主人拍板「做成能力页选项、主人自选」：不硬编码
         * owner-only，也不默认放开。打开后只是把 `chat_look` 加进 member/admin
         * 等档位的工具白名单；`tools.js` 的 execute 仍按 bucket / kind / 目标群
         * 硬拒跨会话，群友永远只能翻当前会话，别人的私聊任何情况下都不查。
         *
         * ⚠️ 必须显式写 false：`features.js:273` 的 `readFeatures()` 对 toggle
         * 缺省返回 true（没配 = 开）。省略这一行等于默认给群友放权。
         */
        chatLookForMembers: false,
        /**
         * 模型调 `chat_look` 不传 `limit` 时默认取几条。
         *
         * **只是默认值，不是上限**：模型显式多要（比如翻更早的一段）仍按它说的来，
         * 硬上限由 `tools.js` 的 50 兜底。想真正限流用下面的 `lookMaxCalls`。
         * 默认 5：一条时间线条目带上昵称和时间也就一百多字，一次取 20 条会把
         * 模型上下文挤满，而且它往往只看前几条就要下结论。
         */
        lookLimit: 5,
        /**
         * 一轮里最多翻几次聊天记录。`0` = 不限，能一直翻到账本边界（默认保留 7 天）。
         *
         * 为什么要这个旋钮：`lookLimit` 只决定「一次几条」，模型可以连着调很多次
         * 把整个群的历史拉进来——上下文和调用成本都不可控。设成 2–3 就够回答
         * 绝大多数「刚才在聊什么」，真需要深挖的场合再放宽。
         */
        lookMaxCalls: 0,
        /**
         * 上游模型报 502/429/超时时的**插件层补重试**。
         *
         * 为什么 DSH 自己重试 5 次了还要我们再试：
         * DSH 的重试是同一个请求连发 5 次，退避最长 7.8 秒，全在同一条连接上。
         * 上游要是整个网关挂了 30 秒，它 5 次全挂（实测就是 502 连挂两轮）。
         * 我们等几秒**重新投一轮**，等于给它一个「上游恢复了」的窗口。
         *
         * 只对上游错误重试。blocked（要人工处理）/ empty / busy 重投只会刷屏。
         */
        upstreamRetry: {
            enabled: true,
            /** 补几次。1 = 失败后再补 1 轮，总共 2 轮 */
            attempts: 1,
            /** 补重试前等多久（毫秒） */
            delayMs: 3000,
            /**
             * **整轮的总预算（秒）**。
             *
             * 每一次尝试各自有 `turnTimeoutSec`（150 秒）的超时，
             * 补一次重试就变成 150+3+150=303 秒——远超一轮可接受的总时长，
             * 超了它就报「宿主没回话」，群里那边也已经错过时机了。
             *
             * 所以留一个整体预算，重投前先看还剩多少，够才投。
             * 默认 170 秒，留 10 秒余量给收尾回话。
             */
            budgetSec: 170,
        },
        /**
         * 标记契约（028）。
         *
         * `legacyContract: true` → 900 段回到「一整条常量」，不再按会话能力裁剪。
         *
         * 为什么要留这个开关：裁剪看的是运行态（会话类型 / 本轮工具 / 主人档），
         * 判错的后果是**少教一条**——模型不知道某标记存在，那条能力就等于没了。
         * 留一条退路，出问题改一行就回到 1.4.13 的逐字节旧行为，不必回滚版本。
         *
         * 缺省 `false`（= 启用裁剪）：裁剪只摘「这一轮写了也会被静默丢弃」的行，
         * 全能力会话（私聊 + 工具齐 + 主人）的输出与旧契约等价。
         *
         * **挂在这里而不是新开一段**：设置页的「后端有的配置段，设置页也要列出来」
         * 按 `DEFAULTS` 顶层键逐个对（`test/routes.test.js` 的配置段对齐用例）。
         * 新开顶层段就必须同时改 `client-src/client.ts` 的 `JSON_SECTIONS`，
         * 而 028 的红线不许碰那个文件。挂在「会话」段下既不新增顶层键、
         * 语义上也对——它是每轮提示词的事。
         */
        marker: {
            legacyContract: false,
        },
    },
    /**
     * QQ 会话挂到哪个 DSH 工作区。
     *
     * 默认给机器人单开一个工作区（`<数据目录>/workspace`），
     * 不跟你的日常会话挤在同一个默认工作区里——否则机器人一开，
     * 满屏都是「QQ · xxx」的会话，还容易点到。
     * 想改回默认工作区，把 dir 设成 `__default__`。
     */
    workspace: {
        /** 工作区目录。留空 = <数据目录>/workspace；`__default__` = 用 DSH 默认工作区 */
        dir: '',
        /** 工作区名字。留空 = 跟随目录名（DSH 默认）；填了就按这个名字建/改 */
        name: '',
    },
    /**
     * 每一档权限能用什么：`all` = 全部工具，`chat` = 只能聊天。
     *
     * **默认只有主人能用工具。** 群聊里说话的是谁不受你控制，
     * 所以默认收紧——想让普通群友也能用（比如让他帮你看个文件），
     * 自己把 member 改成 all。
     *
     * `unknown` 是兜底：拿不到权限信息时按最严处理。不建议放开。
     */
    permissions: {
        owner: 'all',
        admin: 'chat',
        member: 'chat',
        unknown: 'chat',
    },
    /** 一键流程用：装到哪、装哪个版本 */
    setup: {
        /** 留空 = <数据目录>/roost */
        roostDir: '',
        /**
         * 首次接入向导已完成到第几版。低于 `WIZARD_VERSION` 时面板强制弹向导，
         * 走完（直连自测通过）才写回当前版本。
         */
        wizardVersion: 0,
        /** 本版「暂时跳过」过了没有：跳过不写 wizardVersion，概览页仍会催 */
        wizardSkippedVersion: 0,
        /**
         * 一键装下载的框架版本 —— **现在只是兜底**。
         *
         * 安装时会先问「最新是哪个」（npm latest → Gitee tags），问到就用最新的，
         * 问不到（断网之类）才退回这里。
         *
         * 为什么改成动态：这个字段是人手填的，每次框架发版都要记得改，
         * 漏一次新机器就装回旧版——之前停在 v0.8.1/v0.8.3 而框架已经 0.8.6，
         * 就是这个原因。人手维护的版本号必然会漂。
         */
        version: 'v0.8.6',
        /**
         * 用哪种方式接入机器人（第 7 期起可切）。
         * `qr` = 官方扫码；`manual` = 自己填 AppID / AppSecret。
         */
        registration: 'qr',
        /**
         * 探活时是否校验「端口上这份 Roost 是不是配置目录那份」。
         *
         * **默认关**。这个校验防的只有一种事：同一台机器上跑着**两份以上**并不
         * 同目录的 Roost，候选端口上的那份不是你要的那份，认错了会把配置、密钥、
         * 机器人列表串到别人身上。
         *
         * 普通用户只装一份，永远碰不到这个场景，却要承担它的误判代价——
         * 2026-11 手机端那次就是：面板在浏览器里开着，接入页第 2 步永远卡在
         * 「进行中」，因为两边算出的代码根哈希不相等（软链 / PRoot 路径视图）。
         * 校验关掉后只看「端口上有合法 Roost」，那种卡死不会再发生。
         *
         * 什么时候该开：本机确定有多份 Roost（开发那份 + 自用那份），
         * 或者排查「配置莫名串了」时。
         */
        verifyIdentity: false,
        /**
         * 框架自动更新：Roost 启动时框架自己会 checkUpdate（启动 3 秒后、6h 节流），
         * 这里控制「检查到新版要不要自动装」。**默认关**——装到有 bug 的版本
         * 比晚几天升级麻烦得多，且框架更新后不自动重启，得手动重启才生效。
         *
         * 手动点「立即更新」不受这个开关限制（面板按钮始终是用户主动的）。
         */
        frameworkAutoUpdate: false,
        /**
         * 面板对外地址（手机 / 反向代理场景）：只填站点根，例如
         * `https://panel.example.com/`；**不要**带 `?key=...` 或 `#tab`。
         * 访问密钥在使用时现拼，绝不写进配置（配置会被 /v1/config 读到）。
         *
         * 留空 = 面板链接仍用 `http://127.0.0.1:<port>`，桌面零退化。
         * 这个键只改**人点的跳转链接**：`api()` 仍走回环，不改任何接口行为。
         * 反代本身要不要放行 Host/Origin 由 DSH 宿主的 trustedHosts 决定，
         * 且反代层必须自己加认证——这里不替代那两件事。
         */
        webuiPublicUrl: '',
    },
    /**
     * 记忆：日记（三级）/ 知识图谱 / 检索 / 凌晨巩固。
     *
     * 全部默认开着且**不花白天的钱**：日记写入是本地 SQLite，巩固在凌晨做，
     * 向量默认关（要额外一个 /embeddings 端点，不配就纯关键词）。
     */
    memory: {
        /**
         * 相关链接（默认关）：巩固结束后多调一次模型，判断哪些事实是
         * 「同一实体的不同事」并互相链上（想起一件能带出另一件）。
         * 为什么交给模型：字符相似度在这件事上是反的（本仓实测「狗叫 Max」vs
         * 「带 Max 露营」0.21，而「喜欢咖啡」vs「喜欢喝茶」0.57）。
         * 关着时不多发任何请求，prompt 与输出形状都与之前一致。
         */
        links: { enabled: false },
        /**
         * 语义改口（默认关）：巩固结束后多调一次模型，指出「旧说法 → 新说法」
         * （「住在杭州」→「搬到上海」这种字面相似度只有 0.10 的改口），
         * 落账走 `memory.supersede`（它自带"听说的不能顶本人说的"护栏）。
         * 关着时不多发任何请求。
         */
        semantic: { enabled: false },
        /**
         * 记忆库容量（面板「分层与遗忘」可调）。
         * `total` 默认 40，与升级前写死的值一致；`perTier` 是每层额外配额，
         * 0 / 不填 = 不限。先按层裁、再按总数裁，临时层不会把长期层挤光。
         */
        capacity: {
            total: 40,
            perTier: {},
        },
        enabled: true,
        /**
         * 导入/迁移前自动对 5 类 PII 打码（U42，默认开）。
         * 旧版记忆导入与粘贴人格导入生效；显式 `false` 才关闭。
         * 只影响此后发生的导入，旧数据不回溯。
         */
        importMask: true,
        /**
         * 这些会话**不记也不读**（纯净模式）。
         *
         * 为什么需要：全局 `enabled` 一关全关，可真实场景往往是"就这个群别带记忆"——
         * 群里有人要求别记，或者不想让她把别处的梗带进来。按会话关，别处照常。
         *
         * 三条语义（照 dsh-pure-mode 的做法）：
         *   · **写入也停**：只挡注入的话，关着时说的话第二天还会从日记里冒出来；
         *   · **不动已有记忆**：关掉 ≠ 清空，关回来还在（要清用「清空本会话记忆」）；
         *   · **整轮一致**：注入、检索、写日记、记忆工具全按同一个判断走。
         * 分散着判必然漏一处 —— 漏在「写日记」上是"关着还照记"，漏在「注入」上是
         * "关了还照说"，两种在面板上都看不出来。
         */
        offChats: [],
        /** E6 按人关记忆：这里的 openid（QQ 号也行，由调用方归一）说的话一律不记 */
        noUsers: [],
        /**
         * 待跟进（默认关）：记忆里「他下周三考试」这类到点该问的事，
         * 到期在提示词里加一行【该问的事】。
         *
         * **只提示、不主动发消息**——由模型自己挑时机自然地问；问过由出站成功
         * 之后记账，最多 3 次、间隔 1/3/7 天。默认关：新能力不该默认改变说话方式。
         *
         * `allowChats`：白名单，只在这些会话注入【该问的事】（借鉴项目只惦记
         * 主人/speakup 私聊）。留空 = 不限制，与升级前逐字一致；想收紧就把
         * 允许的 chatId 填进去——填**面板会话列表里的 chatId（QQ 官方 openid）**，
         * 不是裸 QQ 号（官方事件不给 QQ 号，聊天里那个 uin 不匹配）。
         * 换机器人留下的旧 openid（别名）也算。注入提示词带护栏（只问一件、
         * 别催、可沉默），没有明确 question 的跟进一律跳过。
         */
        followUp: { enabled: false, allowChats: [] },
        /**
         * 群印象自动生成（030，**默认开**，主人 2026-12-11 定）。
         *
         * 搭的是凌晨按群整理那一次**已有的**模型调用（同一次输出里多一个 `chat`
         * 键），不新增请求、不进消息热链路——所以默认开也不会多花钱。
         * 只有「确认是群」的会话才写（私聊/频道不建行）；面板手动编辑的入口
         * （`chatprofile.save`）与自动生成共用 `chat-profiles.json`。
         *
         * `chatImpressionChars` 是每栏字数上限，默认 120（与借鉴项目一致）；
         * 落盘时 `group-chat-profile.save()` 还会按 80/120/80 再截一次。
         * 关掉时 prompt 与未上线前逐字节一致（模型连这个键都看不到）。
         */
        chatImpression: true,
        chatImpressionChars: 120,
        /**
         * 群印象注入（U46 批 B，**默认关**）。
         *
         * 只管「当前群的印象」是否进稳定段：开启后 `memoryStatic` 在人物档案段后
         * 加一小段当前群印象（正文受 `chatImpressionChars` 约束，走 `fitBudget`）。
         * 与生成开关 `chatImpression` 解耦：关闭注入不影响继续积累档案。
         * 默认关：新能力不该默认改变说话方式；关着时 prompt 与升级前逐字节一致。
         */
        chatImpressionInject: false,
        /**
         * 做梦（默认关）：巩固跑完之后，趁夜里没人说话把今天过一遍，
         * 留下几句「以后还用得上」的话。
         *
         * 产出落在两处：`dreams/<day>.md`（人可读）+ 自述层一条 `kind:'dream'`
         * （一天一条、上限 20 条）。**不进 facts**——facts 只有 40 个名额，
         * 梦每天写几条会把它塞满，还会挤掉真正的身份事实。
         *
         * 「明天想做的事」会写进 `dream-seeds.json`，自驱引擎开着时才当立项种子。
         * 不主动发消息，也不进消息热链路。
         */
        dream: { enabled: false },
        /**
         * B2 心智模型快照的模型改写（阶段 4）：默认关。
         *
         * 即使打开，也还要调用方显式 useModel 才会调后台模型——两道闸。
         * 关着时 refresh 走纯机械投影（零模型调用、不进 journal），
         * 快照只落 mind-model.json，不回灌 self/facts。
         */
        mindModel: { modelRefresh: false },
        /** 到期天数：普通几天后压成半句，重要两三周后压成一句。critical 永不到期 */
        keepDays: { normal: 3, important: 21 },
        /**
         * 每多少轮**全量**重注一次记忆。
         *
         * 为什么不全量每轮注：`systemPrompt.context` 每个请求都要重发一遍，
         * 全量记忆几百字，15 轮就是白烧十几倍 token。平时只给"最近说的 + 检索引擎命中的几条"，
         * 每 15 轮把全量铺一次，防止细节被上下文压缩吃掉。
         */
        deepEvery: 15,
        /** 注入的条数 */
        topK: 6,
        hits: 3,
        /**
         * 把易变内容（刚才说到 / 命中 / 条数）移出 system prompt，改拼进用户消息。
         *
         * 为什么要移：system prompt 每个请求都重发，内容一变整段 prompt cache
         * 就失效。`false` 退回旧行为（全部塞 system prompt，前缀每轮都变）。
         */
        freezeSystem: true,
        /**
         * 给模型注册记忆工具（`memory_search` / `memory_note`），让她能主动翻日记。
         * 关掉只是不注册，自动注入那条路照常。
         */
        tools: true,
        /** 凌晨几点巩固（本地时间）。错过就下次检查时补跑 */
        consolidateHour: 4,
        /** 巩固用的会话标识（内部用，不连 QQ） */
        consolidateChat: 'consolidate',
        /**
         * 向量检索（可选）。填成 `{ model:'bge-m3', baseUrl:'http://x/v1', apiKey:'k' }`
         * 才开；留空就是纯关键词，不报错。
         */
        embedding: null,
        /**
         * 本地 embedding 总开关（默认关）。装好 e5-small 模型后打开它，
         * 检索的向量那一路就走本地 ONNX，不需要任何外部 API / 凭证。
         * 模型没装好时即使打开也安静回落纯关键词，不报错。
         */
        embeddingLocal: false,
        /**
         * 可选过期策略（调研报告 D11）。
         *
         * 2026-11-08 主人拍板「两类都做，让用户自由开关」→ 拆成**两路各自一个
         * mode**，共用阈值与最短保护期：
         *   · `factsMode`   自动提炼的事实（w=1、非手记）；默认 `expire`
         *   · `journalMode` 低等级日记行；默认 `off`（碰检索候选集，风险高一档）
         * 三态仍只用一个字段：`off` / `expire`（作废不删行）/ `purge`（真删，先备份）。
         * 不拆成 `enabled` 布尔 + 枚举，否则又出现「两份真相」。
         *
         * `thresholdPct` 用整数百分数（5 = R < 0.05）而不是小数，
         * 因为能力页的 number 控件只收整数（`normalizeSetting` 明确拒非整数）。
         *
         * 注意：默认开的只是**策略档位**，不会自动改盘上数据。要点面板上的
         * 「应用」才落 `until`/`invalid_at`，没点之前记忆文件逐字节不变。
         *
         * `appliedAt` 是「用户手动点过一次『应用』」的凭据（0 = 没点过）。
         * 没点过时凌晨的自动 sweep 一律跳过，默认用户的数据零改动；点过之后
         * 才按当前策略每天自动重复。「一键恢复」会把它清回 0，否则第二天又把
         * 刚恢复的条目重新作废。
         */
        retention: {
            factsMode: 'expire',
            journalMode: 'off',
            thresholdPct: 5,
            minProtectDays: 30,
            appliedAt: 0,
        },
        /**
         * 记忆整理混合式重做（169 · B2，158 §9.1）：对话中 `memory_review` 工具 +
         * 15 分钟 catchUp 补漏共用日预算；开启时凌晨 `consolidate` 自动瘦身去双写。
         * **键必须全列在这里**：`saveConfig` 用 `pruneTo(DEFAULTS)` 裁键，漏一个就存不住；
         * 归一化在 `normalizeMemoryReview`（读盘/存盘同一口径，缺省 `enabled:true`）。
         */
        review: {
            enabled: true,
            tool: true,
            catchUp: true,
            dailyBatches: 12,
            maxLines: 80,
            maxChars: 6000,
            privateWindowHours: 2,
            groupWindowHours: 24,
            catchUpMinLines: 50,
            catchUpCooldownHours: 6,
            catchUpWindowHours: 24,
            toolCooldownMinutes: 10,
            shortTerm: {
                enabled: true,
                inject: true,
                hours: 2,
                chars: 150,
            },
        },
    },
    /** 心情影响发送概率（调研报告 B2）。状态本身在 mood.json，这里只放开关。
     *  3.5：halfLifeHours=回中性半衰期（≥0.5）、baseline=衰减落点（夹在 0.45–0.9，
     *  必须高于低阈值 0.4，否则「衰减到不了低档」这条设计被反过来打破） */
    mood: {
        effects: false,
        halfLifeHours: 4,
        baseline: 0.5,
        /**
         * 自定义情绪项（V2 借鉴 4c）。默认空数组 = 行为与升级前逐字节一致。
         *
         * 每一项 `{ key, label, default }`，值域 0..1。三条核心维度各有真实事件源
         * （点赞点踩 / 有人说话 / 长时间没人理），多出来的维度没有，只能靠
         * 模型写 `<<mood: 烦躁=0.8>>` 或用户在面板上拖——所以这一版只落盘，
         * 不进提示词。**必须列在这里**：`saveConfig` 用 `pruneTo(DEFAULTS)` 裁键，
         * 漏了它就是「面板存得上、重载就没了」。
         */
        emotions: [],
    },
    /**
     * 错峰（D10 / 3.2）。mode 两种：
     *   · 'self'：原自定判据——谷时窗口 + 安静期（默认，升级前后一致）；
     *   · 'official'：DeepSeek 官方峰时——北京时间工作日（不含法定节假日）
     *     9–12 / 14–18 为高峰，其余空闲；与计价档位同一份判据。
     * deferHeavy 开了才把锁库/过期压缩这类重活限到谷时跑（默认关，行为不变）。
     * holidays 覆盖内置节假日表，结构同 offpeak.js 的 CN_HOLIDAY_TABLE
     *（键是年份），只写要覆盖的年份。
     */
    offpeak: {
        mode: 'self',
        startHour: 0,
        endHour: 6,
        quietMinutes: 20,
        deferHeavy: false,
        holidays: null,
    },
    /**
     * 用量金额（3.1）。pricing 覆盖内置价目：键是「模型名含这个子串」（小写），
     * 值是 `{ label?, peak: {uncached, cacheRead, cacheWrite, output}, idle: {...} }`，
     * 元 / 百万 tokens。内置只放核过官方页的 DeepSeek 两档（见 src/pricing.js）；
     * 其它厂商标「未定价」不猜折扣。价格会过期，面板注明「以官网为准」。
     */
    usage: {
        pricing: {},
    },
    /**
     * 召回参数（3.3 / B3）。默认值 = 原写死值，升级后行为一模一样；
     * 调坏了把值删掉（或空）就回到默认——预算类键 `|| 默认` 兜底。
     *
     * **刻意不做「最低相关度」**：检索是 RRF 名次融合（k=60），
     * 相邻名次分差只有 ~1.6%，没有跨路可比的分数，
     * 那个旋钮调了也没反应（见路线图 §0.8 第 4 条）。
     */
    recall: {
        /**
         * 重排候选（Reranker）。默认关：重排会改变注入顺序 = 改变她先想起什么，
         * 升级不该悄悄换一批。开了之后：配了向量走向量相似度，没配走确定性规则。
         */
        rerank: {
            enabled: false,
            /** 相关性占多少，剩下给 RRF 原名次 */
            weight: 0.6,
            useVector: true,
            /**
             * 本地 cross-encoder 重排（默认关）。装好 hs-rerank-1 模型后打开，
             * 比向量余弦准；没装/算不出来自动回落向量或规则。
             */
            useLocal: false,
        },
        /** 关键词 / 向量各取多少条进融合（原写死 40） */
        perPath: 40,
        /** 参与联想的实体上限（原写死 40） */
        entityLimit: 40,
        /** 每个实体联想几条日记（原写死 5） */
        linkLimit: 5,
        /**
         * 邻接联想（二跳）每个实体再取几条（`features.graphAdjacent` 打开才用）。
         *
         * 比 `linkLimit` 小是有意的：这一层是猜测，宁可少联想几条，也不要拿
         * 一堆弱关联去挤真正的直接证据。
         */
        adjacentLimit: 3,
        /** 平时（非深度重注）记忆注入预算，字（原写死 600） */
        residentMax: 600,
        /** 每 N 轮那次全量重注的预算，字（原写死 1200） */
        deepMax: 1200,
        /** 易变段（拼在用户消息里、每轮都发）预算，字（原写死 480） */
        dynMax: 480,
        /**
         * 「刚才说到」最多给几条。`0` = 这一块整个不注入。
         *
         * 两条路共用这一个键：有缺口时限制从账本补几条，没缺口时限制从日记取几条。
         * 默认 8 对齐 aurabot 的 `recent(chatId, 32)` 只取最后 8 条。
         */
        recentLimit: 8,
        /**
         * 「刚才说到」单独的字数预算。**没有并进 `dynMax`**：
         * `dynMax` 是「刚才说到 + 旧事命中 + 经历 + 日记索引」四块共享的 480 字，
         * 近段最多要花 1800 字，混在一起会被 `fitBudget` 直接砍回 480。
         * 按 8 条平摊约 225 字/条，短句省下的预算顺延给后面的长句。
         */
        recentMax: 1800,
        /**
         * 缺口超过 `recentLimit` 条时，更早那部分要不要按相关度筛。
         *
         * 默认关：紧邻的消息必然是上下文，筛它就是错的。只有缺口攒了很多
         * （比如一整夜没人叫她）才需要挑出跟当前这句有关的。
         * 打分用 `rerank.js` 的 `keywordScore`，零外部依赖。
         */
        recentRerank: false,
    },
    /**
     * 备份（4.3 定时 + 4.4 云备份）。
     * schedule：每天到点自动导一份 zip 到本地 backups/（按最近一份完整备份
     * 的落盘时间判断今天跑没跑过，重启不丢状态）；keep 留最近几份，超了删最旧。
     * remote：先 AES-256-GCM 加密再推——passphrase 没配就拒推，不推明文；
     * Gitee 推前硬校验 private===true（公开仓等于全量泄露）。
     * maxBytes 是推送体积上限（不是本地导出上限），默认 200MB。
     */
    backup: {
        schedule: { enabled: false, hour: 4, keep: 7 },
        /**
         * U12 批 2：快照式完整备份（`backups/snapshots/`）的保留策略。
         * `keep` 保留最近几份；`maxBytes` 是快照总字节上限（0 = 不限）。
         * 两个键都必须在 DEFAULTS 里，否则 `saveConfig` 的 `pruneTo` 会把它们裁掉。
         */
        snapshots: { keep: 10, maxBytes: 0 },
        remote: {
            kind: '',
            gitee: { owner: '', repo: '', token: '', branch: 'master' },
            webdav: { url: '', user: '', pass: '' },
            passphrase: '',
            maxBytes: 209_715_200,
        },
    },
    /** 人物小档案（D7）：数据落在 profiles.json，清除入口独立，不挂会话级清空 */
    profiles: {
        enabled: false,
    },
    /**
     * U43 批 A：人格稳定度（只读观测层）。
     *
     * 默认开：只读报告、零模型调用、零提示词变化；`enabled:false` 时不挂路由、
     * 不读不写 `persona-stability.json`（零行为）。`guard.mode` 三档
     * off / warn / clamp（批 A 只记录事件，不改任何既有写入结果；clamp 留给批 B）。
     * 这些键**必须全部列在这里**：`saveConfig` 用 `pruneTo(DEFAULTS)` 裁键。
     */
    stability: {
        enabled: true,
        guard: {
            mode: 'warn',
            maxNewProfileSentencesPerDay: 1,
            minAutoAnchorSimilarity: 0.35,
            minAutoAnchorSimilarityPersona: 0.6,
            warnChangedLinesPerDay: 8,
            /** U43 批 C：事实记忆信念单日正向净增上限（0=关掉限幅，仅在 facts:true 时生效） */
            facts: false,
            maxConfidenceUpPerDay: 0.5,
        },
        anchorAuto: true,
        maxEvents: 500,
    },
    /**
     * 好感度（B1a / 043）：数据落在**独立的** `affinity.json`，覆盖 200 人。
     *
     * 为什么不并进 `profiles`：那边 `PROFILE_MAX = 50` 是硬上限，而且
     * `profiles.text()` 按天缓存保 prompt cache——数值天天变的东西混进去，
     * 每天早上白丢一次缓存。
     *
     * 默认开：模型不写标记就一个分都不会变，注入的那一行也只是一句
     * 「好感 60（友善）」，不改任何既有行为。关掉之后**标签仍然会被剥离**，
     * 只是不记分（见 `apply-markers.ts`）。
     *
     * `upMin/upMax/downMin/downMax` 是给模型看的**建议幅度**（写进判定段），
     * 不是硬限制；硬上限是 `maxStep`（解析层另有写死的 15，与它保持一致）。
     *
     * 044 补齐的四组：
     *   · `mode` / `customPrompt` —— 判定口径（galgame 偏包容 / realistic 有边界 / custom 用户自己写）；
     *   · `decay` —— 太久没互动慢慢掉分，默认关（打开才有行为变化）；
     *   · `budget` —— 全库总分上限，默认关（防「夸一句涨一分」刷满 200 人）；
     *   · `levels` —— 九档可改；空数组 = 用内置九档。
     */
    affinity: {
        enabled: true,
        /** 注入「好感 62（友善）」这一行（只有当前说话人，不注入全表） */
        inject: true,
        /** 普通人第一次被记分时的起始分 */
        initial: 60,
        /** 主人第一次被记分时的起始分（对自己人别一副公事公办） */
        ownerInitial: 85,
        /** 分数区间。越界一律在 `affinity.save()` 里截断，别在别处再夹一次 */
        min: -100,
        max: 100,
        /** 建议幅度：一次夸奖涨多少 / 一次不愉快降多少（给模型看的，不是硬限制） */
        upMin: 1,
        upMax: 3,
        downMin: 1,
        downMax: 5,
        /** 单条标签最多推多少分。解析层另有写死的 ±15 硬上限，改这里不会突破它 */
        maxStep: 15,
        /** 判定口径：galgame（偏包容）/ realistic（有边界）/ custom（自己写一段） */
        mode: 'galgame',
        /** `mode: 'custom'` 时用这段话替换判定段（单段、≤800 字；空则回退 galgame） */
        customPrompt: '',
        /**
         * 衰减：太久没互动慢慢掉分，**默认关**。
         * `mode: 'linear'` 是「所有过线的人每天掉 step，到 floor 停」；
         * `mode: 'tiers'` 用 `rules` 给不同分数段各自的宽限与步长（越亲近越宽容）。
         */
        decay: {
            enabled: false,
            mode: 'linear',
            /** 多少天没互动开始衰减 */
            idleDays: 30,
            /** 每过一天掉多少分 */
            step: 1,
            /** 掉到这里停住，永不穿底 */
            floor: 30,
            /** tiers 模式：`[{ min, max, idleDays, step, floor }]`，按 min 从高到低匹配 */
            rules: [],
        },
        /**
         * 全库总预算（默认关）。开启后「所有人分数之和 ≥ maxTotal」时**正向一律拒**，
         * 负向照常。`maxTotal` 有下限（≥ 人数 × 10），免得填小了把所有人锁死在起始分。
         */
        budget: {
            enabled: false,
            maxTotal: 200 * 60,
        },
        /** 档位表：空 = 内置九档；非法（重叠/缺端点/<3 档）整份回退内置 */
        levels: [],
    },
    /** 经历层（D8）：数据落在 events.json，随 memory.clear 清 */
    events: {
        enabled: false,
    },
    /**
     * 出站防复读（leak-guard 低配版，默认关）。
     * 开着时她回复里整段复述了注入的记忆块/档案，出站前删掉那几句。
     */
    leakGuard: {
        enabled: false,
    },
    /**
     * 对外联动（实验，默认关）：别的 DSH 插件 `ctx.get('aurabot')` 拿她。
     * 只给主动发送 + 只读状态；**接口可能变**，面板标「实验」。
     */
    bridge: {
        enabled: false,
    },
    /** 用户扩展总闸（F）：一期 HTTP/独立进程，默认关；目录 extensions/ 不受升级覆盖 */
    extensions: {
        enabled: false,
        /**
         * 开发者模式总闸（B2 · 104 子方案 §4.2）：源码直装 / 显式热重载 / ToolDebug
         * 共同前提，**默认关**。生产环境不显示任何重载按钮、`extensions.dev.reload`
         * 直接拒 `dev_disabled`；`scripts.enabled` / `perScript.disabled` 停用门
         * 在开发模式下照样最先生效。
         */
        devMode: false,
        /** ToolDebug 被动观测（B4 消费；须 `devMode=true` 才生效，默认关） */
        toolDebug: false,
        /** ToolDebug 只读白名单试跑（B4 消费；须 `devMode` 且 `toolDebug`，默认关） */
        toolDebugAllowRun: false,
        /**
         * 市场数据源：`github` / `gitee` / `custom`。
         *
         * 默认 `github`（官方源）。国内访问 `raw.githubusercontent.com` 与
         * `codeload.github.com` 经常被重置，面板会报「连接被重置」——那台机器
         * 换成 `gitee` 就能用（同一份仓库的镜像，索引字节数实测完全一致）。
         * `custom` 给自建镜像 / 内网源用，地址填在 `indexUrl`。
         */
        marketSource: 'github',
        /**
         * `custom` 时用的索引地址；预设源忽略这一项。
         *
         * 要 https（或本机回环 http）。**内网 http 镜像**（`http://192.168.x.x/…`）
         * 需要先在「安全 → 网络访问」里打开 `security.ssrf.allowPrivate`——
         * 放行之后运行期仍由 SSRF 防护逐 IP 校验，不是把防护整个关掉。
         */
        indexUrl: '',
        /**
         * 覆盖 / 删除「用户手写」扩展目录前的整目录备份，保留几天（默认 7）。
         *
         * 备份落在 `data/backups/ext-<id>-<YYYYMMDD>-<HHMMSS>/`，是误点覆盖之后
         * 唯一的退路，所以**不能无限堆**：手写目录里常有 `node_modules`，一次备份
         * 就是几十上百 MB，攒几个月能把盘吃干净。每次新备份顺手清掉过期的，
         * 而且**只清这个命名格式的目录**——用户自己往 `backups/` 里放的东西不碰。
         *
         * 0 或负数 = 永久保留（要长期留证的人用这个）。
         */
        backupKeepDays: 7,
        /**
         * 严格模式（042）：必填配置缺失时**禁止启用**该扩展。
         *
         * **默认关** = 只提示：面板照旧显示红点与「缺 N 项」，接入判定一个字节都不动
         * （handoff/015 的结论：老用户机器上存在「必填为空但一直在跑」的扩展，
         * 默认拦会让它们升级后直接起不来）。
         *
         * 打开之后：必填缺失的扩展**不允许启用**，拒绝时点名缺哪几项；已经启用
         * 的存量扩展**不会被自动停用**（升级不把在跑的东西停掉），只继续亮红点。
         * 判据只挂在「启用 / 安装」那一条链上，**不拦「保存配置」**——否则必填
         * 永远补不上，等于死锁。
         */
        strictRequired: false,
        /**
         * 历史消息只读出口（045）：`POST /v1/history` 与脚本 `api.history`。
         *
         * 默认值按「能用、但边界最紧」定：
         *   · `enabled: true` —— 不给 `history:read` 的扩展根本调不到，
         *     开着不会放大任何已有权限；
         *   · `crossChat: false` —— 只能查当前会话（`chat_look` 同口径）；
         *   · `maxLimit: 500` —— 单次上限，要更多就自己分页；
         *   · `retentionDays: 0` —— 不额外限制，按账本实际保留；
         *   · `allowScript: true` —— 脚本仍要单独声明 `history:read` 才有 `api.history`。
         *
         * **这些键必须全列在这里**：`saveConfig` 用 `pruneTo(DEFAULTS)` 裁键，
         * 漏一个就是「面板上改了、存盘就没了」。
         */
        history: {
            enabled: true,
            /**
             * 是否必须单独授 `history:read`。
             *
             * `false` = 只给了 `memory:read` 的扩展也能读（给「想全开」的部署）。
             * 默认 `true`：读原文与读记忆不是一回事，安装确认要能分开点头。
             */
            scopeRequired: true,
            /** 跨会话（列会话清单 / 查别的群）。默认关，打开后私聊仍然一律拒 */
            crossChat: false,
            /** 单次返回上限。要 1000 只给 500，并在返回里带 `clampedTo` */
            maxLimit: 500,
            /** 保留期（天）。0 = 不限制；`from` 早于它就回 `retention_expired` */
            retentionDays: 0,
            /** 默认返回哪几段（`text` / `sender` / `time` / `attachments`） */
            defaultInclude: ['text', 'sender', 'time'],
            /** 关掉则脚本侧不挂 `api.history`（扩展侧的 `/v1/history` 不受影响） */
            allowScript: true,
            /**
             * `search` 要不要把附件描述（`payload` 里的文件名 / 卡片标题）也算进
             * 命中范围。默认关：附件名不是「说过的话」，混进来会让关键词命中的
             * 是一张图的文件名。
             */
            searchAttachments: false,
        },
        /**
         * U68（任务 190）扩展资源作用域：停用 / 卸载 / 重载 / teardown 时统一回收
         * 扩展显式登记的资源（`api.timer` / `scope.fetch` / 订阅等）。
         *
         * **这些键必须全列在这里**：`saveConfig` 用 `pruneTo(DEFAULTS)` 裁键，
         * 漏一个就是「面板上改了、存盘就没了」。默认 `enabled:true`（只对显式
         * 调用新 API 的脚本生效，旧扩展零变化）；`enabled:false` 一键退回 1.4.13 行为。
         * `keepTempOnUninstall` 进默认值供 P2 使用（P1 不建 `ext-tmp`）。
         */
        resourceScope: {
            enabled: true,
            killGraceMs: 2000,
            disposeTimeoutMs: 1500,
            httpDefaultTimeoutMs: 30000,
            keepTempOnUninstall: false,
        },
    },
    /**
     * 单文件脚本（任务 032）：一个 `index.mjs`，宿主 `import()` 进来直接调。
     *
     * **默认开**（主人 2026-12-11 定）。开关只影响脚本这一形态，不动存量
     * `inprocess` 扩展 —— 那些扩展没有 `permissions` 声明，行为与改动前一致。
     *
     * 关掉之后：市场里的脚本段不展示、已装脚本不加载（连 import 都不做）。
     * 进程内执行拦不住 `import('node:fs')`，这个开关是**用户意愿**的表达，
     * 不是安全边界（真隔离见 C1b）。
     */
    scripts: {
        enabled: true,
        /**
         * 新装脚本的执行形态。**只在安装那一刻**写进脚本的 `.source.json`，
         * 不参与运行时兜底——否则存量脚本会被一个默认值整体带走（见 053b 附录 A）。
         */
        runtime: 'worker',
        /**
         * `{ [id]: { runtime?: 'worker'|'inprocess' } }`。
         * 必须是空对象：`pruneTo` 对「DEFAULTS 里是 `{}`」的键原样放行，
         * 写成别的形状会把面板写入的条目裁光（见附录 B-1）。
         */
        perScript: {},
        limits: {
            /** worker 老生代上限（MB）；新生代取 memMb/6（96 → 16） */
            memMb: 96,
            /** 单次 `__context` 上限（ms）：超时只放弃本轮，不杀 worker */
            contextMs: 2000,
            /** 单次动作上限（ms）：超时 terminate（PR1 的 30 s 常量改为读这里） */
            actionMs: 30000,
            /** PR3 消费：心跳静默判定（本批只落键） */
            heartbeatMs: 6000,
            /** PR3 消费：每脚本排队上限（本批只落键） */
            maxQueue: 4,
        },
    },
    /**
     * 对话收尾：**她也会把话说完，然后退场**。
     *
     * 只做私聊——群里没有「聊完」这回事，一直有人说话。
     * 收尾**不发消息、不动记忆**，只记「收在哪 / 下次怎么接」，给两处用：
     * 下一轮提示词（接得上）、主动搭话的刹车（刚说完晚安别又冒出来）。
     */
    closing: {
        enabled: true,
        /** 收尾记录多久后失效。太旧的「上次聊到」接上去反而怪 */
        ttlDays: 7,
        /** 收尾后多久内不「随性搭话」（分钟）。只拦随性，不拦约定 */
        coolMinutes: 90,
        /** 最多留几个会话的收尾记录，防止文件无限长 */
        maxChats: 200,
    },
    /**
     * QQ 动作工具（`qq_send` / `qq_close`）：把「发言」交给模型自己调。
     *
     * 关掉就退回老行为——模型输出一整段，宿主原样 postReply。
     * 开着的话模型可以决定分几段说、说完要不要退场，也可以一句都不说。
     */
    qqTools: {
        enabled: true,
        /**
         * 不设段数硬上限（超额由框架改发主动消息）；提示词只做中性描述：一次一段、按需多次。
         * 老配置里可能还有 `maxParts: 3` / `50`，代码已不再读取，保存配置时会被 pruneTo 清掉。
         */
        /**
         * 能不能自己撤回刚发的消息（`qq_retract`）。
         *
         * 默认开。这不是「多给一个权力」，而是**说错话的补救手段**：官机只给
         * 2 分钟，关掉之后她只能眼睁睁看着一条错话留在群里，再补一句更正。
         * 关掉的唯一理由是不想让她自己删消息（比如对外客服场景）。
         *
         * 关掉 = 工具整个不注册（不是注册了再拒绝），提示词也自动闭嘴。
         */
        retract: true,
        /**
         * 引用回复：回复时挂上「回复某某」的引用块。
         *
         * ## 为什么是概率而不是「全开 / 全关」
         *
         * 全开在活跃群里很吵：每句都带一个引用块，视觉上比正文还重；全关又丢掉
         * 「这句在接谁的话」——多人同时说话时，不引用根本看不出在回谁。概率
         * 是唯一能同时兼顾的旋钮。
         *
         * ## 概率的口径是「每轮一次」
         *
         * 不是「每条消息一次」。一轮里她可能用 `qq_send` 分三段说，三段都挂引用
         * 就是三条带引用块刷屏，概率也失去意义。所以命中后只给**本轮第一条**挂。
         *
         * ## 引用目标用 `scene.msgIdx`，不是 `replyTo`
         *
         * `replyTo` 是「用户这条消息引用了谁」，拿它当引用目标会引用到用户引用的
         * 那条上去。`msg.scene.msgIdx`（`REFIDX_xxx`）才是「本条消息自己的索引」，
         * 官方 `message_reference.message_id` 要的就是它。
         *
         * 真机已验证 `msg_type=2`（markdown）与 `message_reference` 可以共存，
         * 所以挂引用**不改**这条消息的发送格式（2026-11-26）。
         */
        quote: {
            enabled: true,
            /** 0–100。0 = 永不引用，100 = 每轮都引用 */
            percent: 40,
        },
    },
    /**
     * 她自己改资料：昵称 / 简介 / 头像 / 菜单（面板「人设 → 资料」页）。
     *
     * ## 为什么没有「限额」
     *
     * 网上流传的「官方机器人资料每月只能改 5 次」出自 2023 年版 `tencent-connect/bot-docs`
     * 的 README，同一份文件还写着「个人开发者不能开群」——早已不成立。现行
     * `bot.qq.com/wiki` 没有这一节，实改也没碰到限制。所以**真实上限未知**，
     * 这里不编数字：`cooldownMin: 0` = 完全不检查时间，要限自己填。
     *
     * ## 两个键各管什么
     *
     *   · `enabled`     —— 工具**注册不注册**。关掉之后它不在 schema 里，
     *                      模型不可能去调（不是「注册了再拒绝」，那样模型会以为能用）。
     *   · `cooldownMin` —— 两次写之间的最小间隔，对谁调的都一样。0 = 不限。
     *
     * ## 为什么开关放在 config 而不是能力页
     *
     * 能力页管的是「哪一档人能调」，这里管的是「她能不能自己动」。两件事。
     * 而且这几项要跟人设放一起看（她叫什么、能不能换名字），所以归「人设」组。
     *
     * `awareness` 只读上下文，不触发任何动作：让她知道现在什么心情、多久没人说话。
     * `proactive` 是允许她在主动搭话那一轮顺手改，默认关——那是「未经请求的自动化」，
     * 不是限额问题。
     */
    selfExpression: {
        menu: { enabled: true, cooldownMin: 0 },
        /**
         * `confirm` = 改之前先私聊主人问一句，主人回「确认」才执行。
         * `unattended` = 没人看着的轮次（主动搭话 / 夜间巩固）允不允许改。
         * **两个键都必须写在这里**：`pruneTo` 只保留 `DEFAULTS` 里有的键，漏了的话
         * 面板上打开、存盘时会被静默裁掉（配置回读还是旧值）。
         *
         * `unattended` 的初始值按「敏感度」给：简介允许、昵称头像不允许；
         * 面板上三项都能单独改，用户自己定。
         */
        /** 简介（OneBot 的 longNick） */
        sign: { enabled: true, cooldownMin: 0, confirm: false, unattended: true },
        /** 昵称；改了要连人格卡的 `selfName` 一起改，否则会出现资料卡和自称对不上 */
        name: { enabled: true, cooldownMin: 0, confirm: false, unattended: false },
        /**
         * 头像。`anyPath` = 本机图片路径能不能超出数据目录。
         *
         * 默认 `true`：老用户就是拿桌面/相册里的一张图当头像的，升级不该收掉。
         * 关掉之后 `qq_avatar` 的 `path` 分支只认数据目录内的文件——这一条挡的
         * 不是主人手滑，是「提示词注入成功一次就把本机任意图传成公开头像」。
         * 同样是**键必须写在这里**，否则 `pruneTo` 会把面板打开的值裁掉。
         */
        avatar: { enabled: true, cooldownMin: 0, confirm: false, unattended: false, anyPath: true },
        awareness: { mood: true, silence: true },
        proactive: { enabled: false, fields: ['menu'] },
    },
    /**
     * 发文件（`qq_send_file`）。
     *
     * **默认不限制路径**：这台机器只有主人能调工具（`permissions.owner = 'all'`，
     * 其余档位是 `chat`，工具在轮开始前就被收走），所以"能发哪些文件"本来就
     * 等价于"主人想让发哪些文件"。再套一层白名单只会挡住他自己的正当操作。
     *
     * `restrictPaths` 留给需要收紧的场景（比如把机器人借给别人用）：
     * 打开后只允许 `<数据目录>/workspace`、`<数据目录>/images` 和 `extraRoots`。
     */
    sendFile: {
        /** true = 只允许白名单目录；false（默认）= 全盘可发 */
        restrictPaths: false,
        /**
         * 额外允许的根目录（绝对路径）。
         *
         * 只在 `restrictPaths` 为 true 时有意义——默认配置下填了也不看。
         * 典型用途：模型把文件生成在某个固定的项目目录里。
         */
        extraRoots: [],
    },
    /**
     * 次数配额：**防刷屏、防烧钱，不是安全边界**。
     *
     * 这里只存**覆盖值**，默认表在 `src/quota.js` 的 `QUOTA_DEFAULTS`。
     * 不在这里抄一份完整默认表，是因为抄了必然会漂：改了代码里的默认值，
     * 老部署的文件里还躺着旧数字（`compact.enabled` 那次就是这么出问题的）。
     *
     * 例：`{ voice: { max: 5 }, file: { max: 0 } }`（后者等于禁掉发文件）
     */
    quota: {},
    /**
     * 图库（AI 用的那张序号表）：只管**线上副本**的存法。
     *
     * 图库不是「本地 + 临时车道」两层，而是「本地那份 + 官方素材池里的线上那份」。
     */
    gallery: {
        /**
         * 发图时往官方素材池传一份之后，**留不留**。
         *
         * `true`（默认）= 留着。同一张图第二次发直接复用 `qqbot-media://` 引用，
         * 不重传、不占新配额。官方那边的默认语义本来也是「可复用、默认保留」。
         *
         * `false` = 用完即删（老的临时车道做法）。只在**配额特别紧**时才有意义：
         * 每次发都重传一遍（多等几秒），换回一格配额。
         */
        keepUploads: true,
    },
    /**
     * 觉醒（第 5 期）：**只唤醒，做不做她自己定**。
     *
     * 以前 `speakUp` 是"到点就发一句"，现在是"到点问她一句，她可以说不"。
     * 总开关仍是 `speakUp.enabled`；这里管的是"怎么判断值不值得说"。
     */
    awake: {
        enabled: true,
        /** 清醒时段（小时）。半夜叫醒人是最糟的一种主动 */
        awakeFrom: 8,
        awakeTo: 23,
        /** 多久没聊才算「想你」 */
        missAfterHours: 6,
        /** 机会分低于这个值，连模型都不问 */
        minScore: 0.35,
        /** 「随性」每天最多几次。最尴尬的一类，必须限量 */
        casualPerDay: 1,
        /**
         * 群聊主动白名单：`[{ chatId, name, enabled }]`。
         * **默认空 = 群主动全关**。群里主动极易被踢，必须手动一个个开。
         */
        groups: [],
        /** 每个群每天最多几次 */
        maxPerGroupPerDay: 3,
        /** 群里冷场多少分钟才考虑插话 */
        groupQuietMinutes: 45,
    },
    /**
     * 上下文压缩。
     *
     * ── 2026-12-03 起：日常压缩交给 DSH，本模块退为手动 + 兜底 ──
     * 原来这里是「占用到 85/75 就开新会话」。改成 `cordis.patch.yml` 里
     * `compaction-basic` 配 `thresholdRatio: 0.2`（**同会话摘要续聊**：
     * 最旧那段换成摘要、会话继续，缓存只从替换点起失效），本模块的自动换会话
     * **默认关**（`autoSwap: false`），只留面板「现在就压一次」手动入口。
     *
     * 为什么不是把开关直接改成「默认 false」：`UPGRADED` 那张升级表每次
     * `loadConfig()` 都跑，用户手动打开后会**在下次重启被改回去**。
     * 所以另立 `autoSwap` 一个键：老配置没有它、合并后取默认 false（等于关），
     * 用户开了就一直是开，不会被谁覆盖。
     *
     * 原来的 `enabled` 已并入 `autoSwap`（同一处改的）：两个布尔 AND 在一起时，
     * 能力页把「上下文压缩」打开、设置页另一个开关却还关着，开了也不动。
     * 老配置里残留的 `enabled` 不再读取——它关着的部署 `autoSwap` 也缺省为 false，
     * 行为不变，且能力页的开关直接写 `autoSwap`，一按就生效。
     *
     * 为什么不干脆删掉换会话：**误归档恢复还在用它**——主人把 DSH 里的对话
     * 归档后，`host.js` 会把绑定清掉、下一条开新会话，并调用同一套
     * `makeOpening()` 从日记重建开场（见 host.js「会话被归档了要自动恢复」）。
     * 手动「重新开始」也需要它。
     */
    compact: {
        /**
         * 占用到阈值时**自动**开新会话。
         *
         * 默认关：日常压缩由 DSH 的 `compaction-basic` 摘要续聊接管（更便宜，
         * 换会话会让 prompt 缓存整段失效）。打开后恢复 85/75 那套老行为。
         * 这是本模块唯一的开关，能力页与设置页都写这一个键。
         */
        autoSwap: false,
        /**
         * 群聊到多少占用就换会话（仅 `autoSwap: true` 时生效）。
         *
         * 60% 是早期折中值，后来证明偏低：每换一次会话 prompt 缓存整段失效，
         * 对照 `qq-dsh-bridge` 实测（阈值 15% → 95%，单步 45–55 秒 → 3–4 秒），
         * 压得越勤越慢。抬到 85%，留 15% 余量容纳一次长回复的突增。
         */
        atPercentGroup: 85,
        /** 私聊单轮更小，75% 已经够早；别学编码 agent 撑到 90% */
        atPercentC2C: 75,
        /** 新会话开场带几条最近原话（用户多留、她自己少留） */
        keepRecentUser: 8,
        keepRecentBot: 3,
        /** 读不到用量时的兜底：聊到这么多轮就压 */
        maxTurns: 40,
    },
    /** 通道：只保留框架外接协议直连。以后接别的平台时再往这里加 */
    channel: {
        current: 'roost',
    },
    /**
     * roost 外接协议（`roost-host/1`）—— 直连框架，不经过任何中间层。
     *
     * 默认关着，由「首次接入向导」或接入页的「一键直连」打开并写好 url / token。
     * 通道恒为 `roost`，没有第二个开关要拨。
     *
     * 只在向导完成（真跑过一次直连自测）之后才算接好；没配对就开着，
     * 会出现「面板显示已开启、事件一条都进不来」的半通状态，最难查。
     *
     * `url` 形如 `http://127.0.0.1:6801`，端口在 roost 面板「外接」页里看
     * （`6800 + sha1(botId)%100`，每只鸟不一样）。
     */
    roostHost: {
        enabled: false,
        /** 可请求受控群回合的 { extId, chatId } 配对，空表禁用。仅主人配置。 */
        turnRequests: [],
        /** 只回访已立项且在目标群出现过的种子。pauseUntil 是毫秒时间戳，0 表示未暂停。 */
        revisit: { enabled: false, groups: [], pauseUntil: 0 },
        url: '',
        /** 外接页里配的那个 token；两边必须一致，否则 401 */
        token: '',
        /**
         * 事件通道用哪条。**RPC 永远走 HTTP（`POST /rpc`）**，这里只选事件流。
         *
         * 协议两条事件通道能力完全一样（同一套方法表、同一条事件流、同一个 seq
         * 补拉语义），所以选哪条都不影响功能：
         *   · `auto` —— 装了可选依赖 `ws` 就用 WS，没装就用 SSE（默认）
         *   · `sse`  —— 只用 HTTP + SSE，零依赖
         *   · `ws`   —— 只用 WS；对面没开 `/ws` 就报错，不回退
         *
         * 为什么默认 `auto` 而不是固定 SSE：装了 ws 的机器能拿到更低的延迟和
         * 双向能力；没装的照旧零依赖。`auto` 下 WS 一旦连不上（对面版本老、
         * 没装 ws、被反代挡），本进程内会记住并改用 SSE，不会每次重连都撞一遍。
         */
        transport: 'auto',
        /**
         * 启动 DSH（插件加载）时要不要顺手把 Roost 拉起来。
         *
         * 默认关：Roost 是个独立进程，有些人是手动管它的（或者跑在另一台机器上），
         * 不该由插件擅自拉起。打开后只在「配置了直连 + 当前没在跑」时才启动。
         */
        autoStart: false,
        /**
         * 这一轮要不要下载图片给模型看（注意：关掉之后模型只能看到「发来一张图」）。
         *
         * 三态：
         *   `true`   总是发（老行为，默认）
         *   `false`  不发，只给一行文字提示
         *   `'auto'` 问 DSH 这个模型能不能看图：**明确说看不了**才不发；
         *            DSH 没声明（`inputModalities` 缺省）就照发——把「未知」当
         *            「不支持」会把图白白丢掉，比降级更糟。
         */
        vision: true,
        /**
         * 007（issue #228）：单独指定一个「看图模型」。空 = 未设置，行为与旧版完全一致。
         *
         * 聊天模型常常是纯文本 / 便宜模型，而用户想用另一个更擅长看图的模型来
         * 「看聊天图片」。配了它之后：收到的图先由这个模型转述成带标注的文字，
         * 再把文字交给当前聊天模型（聊天模型只收文本，不再收图块）；失败会回退
         * 原路径并附一句说明。两项都填才算设置，只填一项 / 空串都按未设置处理。
         */
        visionModel: {
            provider: '',
            model: '',
        },
        /**
         * 一次最多看几张图。旧 ai-chat 面板的 `maxImages`，直连后一度写死成 4，
         * 这里恢复成可配（0 = 不看图；上限 8，防止一张图几百 token 撑爆上下文）。
         */
        maxImages: 4,
        /**
         * 单张图的大小上限（MB）。默认 5：主流模型单图上限在 5–20MB，手机直出
         * 与截图基本都在这条线内；超出的先用功能包里的 ffmpeg 压到这个值以下。
         *
         * 面板可改（1–50MB）。改小是给「模型侧只肯收 2MB」的情况留的口子，
         * 改大是自己确认模型吃得下时少压一轮、少掉一次清晰度。
         */
        imageMaxMB: 5,
        /**
         * 超过上限（`imageMaxMB`，默认 5MB）的图，要不要先压一轮再喂。
         *
         * 默认开：QQ 截图 / 手机直出经常 2–5MB，直接跳过等于「白发一张」。
         * 压缩靠「功能包 → 媒体」里的 ffmpeg（宿主可选依赖），没装就退化成
         * 「如实告诉模型这张图太大」，不影响正常回话。关掉 = 不压，行为同旧版。
         */
        compressImages: true,
        /**
         * U14：入站图片读缓存（`<dataDir>/media-cache`，按 fileId / 规范化 URL 复用原始字节）。
         *
         * 默认开（opt-out）：重复图（引用 / 抓表情 / 上下文回看）免重复下载；
         * 设 `enabled: false` 时完全退回现行行为（不读不写不建目录不清理），热生效。
         * `maxMB` / `ttlHours` 先进 DEFAULTS 供后端与高级用户调（面板首版只露开关），
         * 不入 DEFAULTS 会被 `pruneTo` 静默裁掉。
         */
        mediaCache: {
            enabled: true,
            maxMB: 200,
            ttlHours: 24,
        },
        /**
         * U67a：聊天图片引用索引（`<dataDir>/image-refs/`，记录入站图的 appid/fileid 与内容 sha16，
         * 供 rkey 过期后按引用重建；U67b 前零网络仅本地记录）。
         *
         * 默认开（opt-out，零网络、仅本机）：关掉后完全不建目录、不读不写不清理。
         * `ttlDays` 保留天数（1–365，默认 30；覆盖 images/ 7 天清理窗口）；
         * `maxEntries` 最大条数（100–10000，默认 2000，超限按 `at` 淘汰最旧）。
         * 键必须全列在 DEFAULTS，否则 `pruneTo` 会静默裁掉；load/save 由 `normalizeImageRefs()` 归一。
         */
        imageRefs: {
            enabled: true,
            ttlDays: 30,
            maxEntries: 2000,
        },
        /**
         * 回复走 Markdown 消息类型。旧 ai-chat 面板的 `markdown` 开关。
         * 关掉后加粗列表不渲染、`<qqbot-at-user>` 真 @ 也会退化成纯文字。
         */
        markdown: true,
        /**
         * 合并窗口里的「群聊忙时也插话」开关（2026-11-26 主人定，默认开）。
         *
         * 窗口本身已迁到 `roostHost.decide.merge`（V2 形态：`waitSec/maxSec/adaptive`）；
         * 这里只保留与判定无关的忙时 steer 回退开关，旧的 `waitSec / maxSec /
         * groupWaitSec / groupMaxSec / checkCompleteness / incompleteWaitSec`
         * 一律不再作为读取路径（迁移见 `normalizeDecide`）。
         */
        merge: {
            steerInGroup: true,
        },
        /**
         * 接话策略（028 起整体换成 aurabot V2 形态）。
         *
         * 形状（`loadConfig` 归一后一定是这个结构，029 面板与本契约共用）：
         *   · `policy`：V2 群策略 13 键（`proactiveEnabled / engagedEnabled /
         *     interjectChance / cooldownSec / maxPerHour / quietHours / engagedMax /
         *     burstMax / burstWindowSec / mustMaxPerHour / ignoreAtOthers /
         *     guestQuietFrom / guestQuietTo`）；
         *   · `triggers`：5 个独立触发开关（`private / mention / quote / name / poke`）；
         *   · `responseMode`：`chat / modules / off`；
         *   · `ignoreWords`：我方扩展（V2 无）——QQ 插件指令前缀安全边界；
         *   · `wakeWords`：全局回退位，人格卡字段优先；
         *   · `overrides`：按会话覆写，只接受 `proactiveEnabled / engagedEnabled /
         *     interjectChance / responseMode` 四键；
         *   · `merge`：自适应等待（`waitSec / maxSec / adaptive`）。
         *
         * `_schema: 2` 是迁移标记：旧配置（无标记或 < 2）由 `normalizeDecide()`
         * 一次性迁过来并记 `_migrated`（被清掉的旧键名），之后不再走旧键读取路径。
         */
        decide: {
            _schema: 2,
            policy: {
                proactiveEnabled: true,
                engagedEnabled: null,
                interjectChance: 0.22,
                cooldownSec: 60,
                maxPerHour: 10,
                quietHours: [1, 8],
                engagedMax: 4,
                burstMax: 8,
                burstWindowSec: 120,
                mustMaxPerHour: 100,
                ignoreAtOthers: false,
                guestQuietFrom: null,
                guestQuietTo: null,
            },
            triggers: { private: true, mention: true, quote: true, name: true, poke: false },
            responseMode: 'chat',
            ignoreWords: ['/'],
            wakeWords: [],
            overrides: {},
            merge: { waitSec: 1.5, maxSec: 10, adaptive: true },
            /** 仅旧配置迁移过才有（`{ at, cleared }`）；列在 DEFAULTS 里是为了 pruneTo 不裁掉它 */
            _migrated: undefined,
        },
    },
    /**
     * 群聊补充配置。
     *
     * 群聊接话策略（响应模式、插话概率、静默时段、冷却、按群覆写等）统一在
     * `roostHost.decide` 里（`policy` / `triggers` / `responseMode` / `overrides` /
     * `merge`），这里只保留不在 decide 里的项：
     *
     *   · `briefMaxItems` —— 主人私聊问「某群刚聊了什么」时回几条（上限 50）。
     */
    group: {
        /** 主人私聊问群聊摘要时，最多回几条时间线；上限 50（和 chat_look 一致） */
        briefMaxItems: 20,
    },
    /**
     * 频道（`guild` 文字子频道 / `dm` 频道私信）。
     *
     * 总开关**默认关**。关着时 dsh-roost 在入口丢弃频道事件，
     * **不动框架的 intents 订阅**——框架照常收、照常推给别的订阅者，
     * 这边只是不处理（协议层没有动态退订，这是唯一可行做法）。
     *
     * 注意：新键必须写在这里。`saveConfig()` 用 `pruneTo(DEFAULTS)` 裁剪，
     * DEFAULTS 之外的键会被静默丢掉——面板读不到、存了也不落盘。
     */
    guild: {
        /** 总开关：默认关。开之前先确认框架侧已订阅频道事件（见「频道总览」） */
        enabled: false,
        /**
         * 会话粒度：
         * · `guild`（默认）—— 一个频道一个会话，同频道的子频道/论坛/公告共用；
         * · `channel` —— 一个子频道一个会话，各版块互不串。
         * 频道私信固定**一人一个**，不受这里影响。
         */
        sessionMode: 'guild',
        /** 面板勾选的订阅位预设：basic = 只开官方默认有权限的三位 */
        intentsPreset: 'basic',
        /** 按频道覆写：{ [sessionKey]: { … } }，键用 `guild:<guildId>` */
        overrides: {},
    },
    /**
     * 频道发帖：让她在频道的一个论坛版块里，每天写几篇留着的小记。
     *
     * **默认值必须在这里列全**：`pruneTo()` 按 DEFAULTS 的键裁剪，没列的键会被
     * 静默丢掉（`persona.bySender` 那次就栽在这上面）。所以直接展开模块里的
     * `POST_DEFAULTS`，保证"默认值"只有一份定义。
     */
    channelPost: { ...POST_DEFAULTS },
    /**
     * 主人的**其他渠道 id**。
     *
     * 同一个人在不同渠道是不同 id：群/私聊是 `member_openid`，频道是 `author.id`
     * （频道成员 id，另一套标识空间）。框架的 `owners` 只认一种，于是主人在频道里
     * 被算成普通成员——2026-11-17 实机：她在频道私信里反问「资料卡上就写着天道酬勤」。
     *
     * 这里存的 id 命中 `payload.sender.id` 就按主人算（见 host 的入站提升）。
     * 只影响 dsh-roost 自己的判档，不动框架 owners。
     */
    ownerAliases: [],
    /**
     * 手填的机器人 AppID。
     *
     * 正常情况下从框架 `system.hello` 读；但外接协议断开、或框架配置里没有
     * appId 时读不到。而「加机器人」那条链接只要 appid 就能拼，没有理由
     * 因为读不到就让人干看着。填一次就存这儿，优先于协议查询。
     */
    shareAppid: '',
    /**
     * 主动搭话：主人一阵子没找你，你主动在私聊里说句话。
     * **只在私聊，不在群里**；默认关着。
     */
    speakUp: {
        enabled: false,
        /** 主人私聊的 openid，空 = 不工作 */
        chatId: '',
        awakeFrom: 8,
        awakeTo: 23,
        minIntervalMinutes: 180,
        maxIntervalMinutes: 480,
        maxPerDay: 3,
        /**
         * 追问上限：面板一直在读 `spCfg.followUps ?? 1`，但 DEFAULTS 过去没有这个键，
         * `pruneTo` 按 DEFAULTS 裁剪 → 存盘永远被丢，面板显示的是假值。补进形状才真可配。
         */
        followUps: 1,
        prompt: '',
        /**
         * 小闹钟（A1）：她在私聊自己定提醒，到点把她叫醒（不直发）。
         * 2026-11-28 起默认开（主人定）：支持一次性 + 周期（每天/工作日/间隔）。
         * 键名冻结在 speakUp.* —— 借鉴项目多处直读这个命名空间，改键会连坐。
         */
        reminderEnabled: true,
        reminderLimit: 5,
        reminderRetry: true,
        /** 追问 nudge（A2）：她问了一句、主人 15–40 分钟没回，偶尔轻追一句；与我方 followUps 刹车语义不同 */
        nudge: true,
        /**
         * 朋友白名单（P3 补齐）：除主人之外，她也可以主动搭话的私聊对象（openid）。
         * 每人独立素材/目标/排程；**朋友不是她的主人**——不吃主人的人格先验，
         * 也不共享主人的每日额度。空 = 只对主人开口。
         */
        allow: [],
    },
    /**
     * 4.6 互动召回 `is_wakeup`：单聊。官方口径是「用户主动对话后 30 天内，
     * 当天 / 1–3 天 / 3–7 天 / 7–30 天四个窗口各 1 条」——窗口不等长，
     * 且是相对最后一次互动算的，超 30 天没有额度（见 src/wakeup.js）。
     * 和主动搭话是**两本账**（那边按天，这边按窗口）。
     * 默认关：没让机器人主动找人之前，不该凭空多一条消息。
     */
    /**
     * 扩展主动消息通道（0.4）。扩展只投递素材，措辞、门闸、额度、审批全在宿主。
     * `enabled` 默认开：装扩展时主人已确认过 `proactive:write` 这个敏感 scope，
     * 再让他在宿主面板开第二道总开关，只会造成「明明装了却什么都不发」。
     * 真正决定发不发的是**扩展侧每一项功能的开关**（见 B 站扩展 0.4）。
     */
    extProactive: {
        enabled: true,
        /** 通道自己的每日额度；和 speakUp 的今日开口账是两本，别混 */
        maxPerDay: 50,
        /** 群分享要不要先问主人「发不发」；开了就攒待批，回「发 1」才发 */
        approval: false,
        /** 允许素材发群（仍要 group_push 授权） */
        allowGroup: true,
    },
    wakeup: {
        enabled: false,
        /** 多久没互动才算「久不说话」。默认 72h，实际只命中后两个窗口；调小可覆盖前两个 */
        idleHours: 72,
        /** 官方硬上限，写在这里是为了让面板能显示，代码里不接受放宽 */
        windowDays: 30,
        awakeFrom: 9,
        awakeTo: 22,
    },
    /**
     * 自驱引擎（实验，**默认全关**）。
     *
     * 这是唯一「没人叫她、她自己决定要做事」的模块。和「授权分级」铁律的冲突点
     * 很具体：无人值守时的工具调用，出事没有人在场喊停。所以四个开关全是关的：
     * `enabled` 关 → 一行代码都不跑；`allowAct` 关 → 只让她想、不让她动手；
     * `heartbeatMin` 为 0 → 不自动心跳，只能从面板手动点；
     * `seeds` 空 → 没东西可琢磨。
     *
     * 详见 `src/autotelic.js` 与 `src/autotelic-ledger.js`（哈希链账本）。
     */
    autotelic: {
        enabled: false,
        allowAct: false,
        /**
         * 到期跟进作为独立主动候选（阶段 5）。默认开——有该问的事就能主动开口；
         * 注意这与 `memory.followUp.enabled`（往常规 prompt 注入提示，默认关）是
         * 两件事，互不联动。想关主动候选只关这一个即可（面板一键关回）。
         */
        followUpCandidate: true,
        /** 一天最多推进几次（立项不算次数） */
        maxPerDay: 2,
        /** 连续失败几次自动卡住 */
        failLimit: 2,
        /** 卡住多久（小时） */
        stuckHours: 12,
        /** 心跳间隔（分钟）。0 = 不自动跑 */
        heartbeatMin: 0,
        quietStartHour: 0,
        quietEndHour: 0,
        maxOutputChars: 1200,
        /** 她想琢磨的方向。空数组 = 不立项 */
        seeds: [],
        /**
         * 阶段 1：对齐 aurabot v5 的约束 / 反馈 / 预算字段。
         * 默认全是「不放松」：约束空、要确认、无出处不立项、动手只按现有全局守卫。
         */
        /** 主人强制约束：一行一条，触发则候选直接否决（约束前置，不由模型自己判） */
        constraintRules: '',
        /** 主观题：碰主人侧要不要先确认。默认要（与无人在场不擅动一致） */
        autoConfirmOwner: false,
        /** 确认等待分钟数，超时自动取消 */
        confirmWindowMinutes: 720,
        /** 主动投递后多久没人回 = 负反馈（小时） */
        responseWindowHours: 48,
        /** 冷度到多少 park 一段时间 */
        chillParkThreshold: 3,
        /** 冷度半衰期（天） */
        chillHalfLifeDays: 14,
        /** 单行动单步数上限 */
        maxSteps: 8,
        /** 同时进行的任务上限（任务账本 active 队列，1–40） */
        maxTasksActive: 8,
        /** 节奏预算（与 autotelic.AUTOTELIC_DEFAULTS 两处同步，一致性测试钉死） */
        maxCandidates: 3,
        budgetActionsPerHour: 12,
        dailyReviewHour: 23,
        minBatchForReview: 3,
        /** 生活节奏（P1 排程层）：醒着窗口 + 随机间隔 + 心念点火冷却 */
        awakeFrom: 8,
        awakeTo: 23,
        minIntervalMinutes: 90,
        maxIntervalMinutes: 240,
        igniteCooldownMinutes: 45,
        dreamFrom: '03:00',
        dreamTo: '05:00',
        /**
         * 她的手（批次3）：允许她跑自己写的 Python / 写自己的用户模块。
         * **默认全关**——开了等于允许模型在这台机器上执行自己写的代码；
         * 沙箱只做 env 白名单 + 超时强杀 + 只写自己数据目录，不隔离运行时能力。
         */
        allowPython: false,
        pythonBin: '',
        scriptTimeoutMs: 120000,
        allowUserModules: false,
        /** 四组 token 预算：只约束输入规模，不是「花多少钱」的承诺 */
        /** chat 组 token 预算（对话轮前缀段复用） */
        chatMaxInputTokens: 4096,
        chatMaxOutputTokens: 1024,
        intentMaxInputTokens: 8192,
        intentMaxOutputTokens: 1024,
        gateMaxInputTokens: 4096,
        gateMaxOutputTokens: 512,
        reviewMaxInputTokens: 4096,
        reviewMaxOutputTokens: 512,
    },
    /**
     * 表情包库：往目录里丢图就行，文件名当标签（`开心_猫.png` → 开心、猫）。
     * 插件把清单写进提示词，模型在正文里写 `<<image: 完整路径>>` 发图
     * （图文同条，按位置排版）；写 `<<image-alone: 路径>>` 则是「单独发一条图」。
     */
    stickers: {
        enabled: true,
        /**
         * 表情包目录。留空 = `<数据目录>/stickers`（只有这个默认目录会被自动创建）。
         *
         * 也可以写数组，把几个目录合并成一个库：
         *     "dir": ["D:\\表情包", "E:\\旧图备份"]
         * 同名分类相加计数，「未分类」也相加。
         *
         * 用户填的路径**不会**被自动创建——填错盘符时不该在他盘上凭空造目录。
         * 面板「表达 → 图库」第 01 节可以直接增删，会按数量自动写回字符串或数组。
         */
        dir: '',
        /**
         * 缓存图同步：把 `<数据目录>/images/` 里「像表情包」的图搬成未分类。
         *
         * 不做内容识别——群成员档位没有 `read_image`，模型看不见他们发的图。
         * 判断标准只有尺寸：边长、长宽比、体积。实测能切掉截图和壁纸。
         * 面板「表情包 → 同步缓存图」里可改，改完即时生效。
         */
        sync: {
            /** 长边上限，超过基本是截图/壁纸 */
            maxEdge: 1024,
            /** 长宽比上限，截图和长条图都远大于它 */
            maxRatio: 1.8,
            minBytes: 5120,
            maxBytes: 1048576,
        },
        /**
         * 「让 AI 整理」看图用哪个模型。空 = 跟随当前聊天模型。
         *
         * 为什么值得单独一个键：整理这活儿**必须能看图**，而聊天模型常常是
         * 纯文本的（便宜、快）。两者不匹配时整轮整理会在第一张就全跳过，
         * 用户唯一的出路是去改全局聊天模型——改完聊天质量也变了，代价太大。
         *
         * 对齐 aurabot 的 `stickers.captionModel`：面板上能挑一个 DSH 里已经
         * 接好的视觉模型，只给这一个任务用。
         */
        captionModel: {
            provider: '',
            model: '',
        },
        /**
         * 偷表情：聊天里别人发的图，自动判断「像不像表情包」，像就收进图库。
         *
         * 原料是 `roost-payload.js` 的 `collectImages()`——它本来就把每条消息里的图
         * 下到 `<数据目录>/images/` 给模型看，7 天后自动清。以前这些图只有两条出路：
         * 被模型看一次，或者等用户在面板上手动点「同步缓存图」。
         *
         * 三道闸，缺一不可：
         *   · `enabled`  —— 总开关
         *   · `scope`    —— 只在私聊偷 / 只在群里偷 / 都偷
         *   · `maxPerHour` —— 每小时上限。它同时是**视觉调用上限**（开了 autoOrganize 时），
         *     所以默认 20 而不是无限：一天最多 480 次模型调用，够用且不会一夜之间烧光额度。
         *
         * 筛选标准直接复用 `sync` 那套尺寸规则（边长 / 长宽比 / 体积）：不做内容识别，
         * 原因见 `sticker-sync.js` 头注释——群成员档位没有 `read_image`，看不见他们的图。
         */
        steal: {
            /** 默认开：装完就在偷，不想偷到面板上关 */
            enabled: true,
            /**
             * `all` = 私聊和群都收。
             * 群里的图是群友发的，存在你机器上——想干净就改成 `private`。
             */
            scope: 'all',
            /** 每小时最多收几张（滑动窗口，跨小时不累计） */
            maxPerHour: 20,
            /**
             * 收进来就排队让 AI 起名。**默认关**：
             * 每偷一张就是一次视觉调用，而偷图是「顺手」行为，不该顺手花钱。
             * 关着的时候图会堆在「未分类」，回面板点一次「让 AI 整理」就行。
             */
            autoOrganize: false,
            /** 尺寸筛选，和 `sync` 同口径；留空用 `sync` 的值 */
            minBytes: 5120,
            maxEdge: 1024,
            maxRatio: 1.8,
            maxBytes: 1048576,
        },
        /**
         * 贴表情：她主动往会话里发一张图库里的图。
         *
         * 这是整个插件里**唯一会主动往外发东西**的表情行为，所以默认关、默认只私聊。
         * 群里主动贴图在别人看来就是刷屏，而且占官方主动消息额度（20 条/分）。
         *
         * 概率不是独立掷骰子：`chance × (0.5 + valence)`，心情差时几乎不贴。
         * 走 `channel.sendFile()` → 协议 `media.send`，和发文件同一条通道，
         * 额度、账本、被动窗口都一样，不另开一条路。
         */
        post: {
            /** 默认关：打开是明确的「我要她主动发图」 */
            enabled: false,
            /**
             * 注意：**目前只有私聊**，没有 `onlyPrivate` 这个开关。
             *
             * 唯一知道怎么发的会话是 `speakUp.chatId`（主人私聊的 openid）；群贴需要
             * 另一套「往哪个群发」的配置与授权，现在没有。以前这里放过一个
             * `onlyPrivate: true`，但没有任何代码读它——摆着只会让人以为改成 false
             * 就能群贴，已经删掉。真有群贴需求时再连着配置、授权、额度一起做。
             */
            /** 每次判定的基础概率（0~1） */
            chance: 0.25,
            /** 每天最多贴几次 */
            maxPerDay: 3,
            /** 两次之间至少隔多少分钟，避免连着贴 */
            minGapMinutes: 90,
            /** 心情系数：`chance × (0.5 + valence)`；关掉就是纯基础概率 */
            moodWeight: true,
            /** 只从「已经有名字或描述」的图里挑——贴一张自己都不知道是什么的图更傻 */
            onlyDescribed: true,
            /**
             * 免打扰时段（本地小时）。半夜三点收到一张表情是灾难，
             * 和 `speakUp` 同一套语义（`from > to` 视为跨夜）。
             */
            awakeFrom: 9,
            awakeTo: 23,
        },
    },
    /**
     * 按聊天选模型（E6）。
     *
     * `byChat[chatId] = { provider, model, reasoningEffort? }`；没配就沿用 DSH
     * 的全局默认模型。chatId 是 QQ 的 openid，私聊和群都适用（各自唯一，
     * 不用再按 kind 分一层）。空对象当开放字典，`pruneTo` 会整份保留。
     */
    model: {
        byChat: {},
        /**
         * 按会话类型默认（E6 补全）：`c2c` / `group` 各一份。
         * 优先级：`byChat[chatId]` > `byKind[kind]` > `default` > DSH 全局默认。
         * 给「所有私聊统一用 A 模型、所有群统一用 B 模型」用。
         */
        byKind: { c2c: {}, group: {} },
        /**
         * 5.4：没单独配时按会话类型给推荐强度（私聊 high / 群聊 low）。
         * 显式设了 `byChat` / `byKind` / `effort` 的都优先；关掉就完全回落原行为。
         */
        effortByKind: true,
        /**
         * 所有聊天的默认模型（面板「聊天用的模型」那张卡）。
         *
         * 单独一层而不是直接写 byKind 的两个键：写 byKind 会让人以为
         * 「私聊/群聊分别配过」，而这里表达的是「我用这一个，别的都别管」。
         * 空对象 = 跟随 DSH 的全局默认。
         */
        default: {},
        /**
         * 全局思考强度（`low` / `high` / `max`，空 = 不传、让模型用自己的默认档）。
         *
         * 只在某一级**没有**显式写 `reasoningEffort` 时兜底。真正下传之前还会经
         * `pickReasoningEffort` 问一次宿主认不认这一档——很多模型没有推理元数据，
         * 硬塞会在 provider I/O 之前整轮失败。
         */
        effort: '',
    },
    persona: {
        /** 当前用哪个人格（对应 personas/<id>.md） */
        current: 'default',
        /** 按会话指定：{ "群openid": "personaId" }，留空就用 current */
        byChat: {},
        /**
         * 按**人**指定：{ "发送者openid": "personaId" }。
         *
         * 优先级高于 byChat：同一个人在群里和私聊里都用他专属那一套。
         * 为什么单独一层而不是往 byChat 里塞 "u:" 前缀：两类键会混在一起，
         * 删人格时的 clearRefs 之类的遍历要不停地区分前缀，迟早出错。
         * **必须写在这里**，否则 pruneTo() 会把整层静默裁掉。
         */
        bySender: {},
        scope: {
            /**
             * 4.5 人格隔离总开关，默认关（升级前后行为逐字一致）。
             * 归属策略**不放在这里**：它由使用者在「人格」页显式选
             * （A 共享 / B 归某个人格 / C 逐会话指定），单独存在
             * persona-ownership.json。没选策略就不许开，见 persona-scope.js。
             */
            enabled: false,
        },
        /**
         * **她的名字，全局唯一。**
         *
         * 0.11 起名字是「账号身份」而不是「人格属性」：换人格只换说话方式，
         * 名字不变（和 QQ-agent 的 botName 同款）。人格文件里的 `name` 已废弃，
         * 只当面板标签用（`label`）。
         *
         * 默认给「大肥鱼」——新装用户直接用这个；老用户由迁移读一次原人格名。
         */
        name: '大肥鱼',
        /**
         * 聊天内切人格指令（抄 AstrBot 的 /persona）：默认关、只对主人生效、
         * **不落盘**（进程重启失效），只影响当前会话。
         * 支持 `前缀`（列表）、`前缀 off`（回全局）、`前缀 <名字>`（切换，名字可带空格）。
         */
        command: { enabled: false, prefix: '/persona' },
        /**
         * 009（002 ⑤-2）：换人格时新开 DSH 会话，**默认关**。
         *
         * 默认关时保持旧行为（旧会话映射/上下文沿用）；开启后四条切换入口
         * （`/personas/use`、`/personas/unuse`、扩展 `onSwitched`、聊天 `/persona`）
         * 在人格确实变化时调用 `resetSessionFor(chatId)` 清映射与模型套用状态，
         * 下一轮按新人格重新开会话。记忆 / 日记 / 人格文件不受影响。
         */
        switchNewSession: false,
        text: '',
        rulesPrivate: '这是和主人的私聊，可以放开聊。',
        rulesSocial: '这是群聊，说话要短，别刷屏。',
        /**
         * 近处指令（SillyTavern `post_history_instructions` 的近似）。
         *
         * DSH 没有「插到对话历史之后」的入口，我们只能把 order 排到最后，
         * 至少在 system 块里离历史最近。留空就用内置那一句。
         */
        near: '',
        /**
         * 人格仓库（「从仓库更新」按钮用的）。
         *
         * 默认源写死在 `persona-repo.js`（GitHub raw → Gitee raw 自动换）。
         * 这里留一个空数组当覆盖口：国内用户想换成自己的镜像或 fork 时填进来，
         * 填了就不再用默认那两个。域名必须在白名单里（只认
         * `raw.githubusercontent.com` / `gitee.com`），否则面板就成了内网探测器。
         */
        repo: {
            /**
             * 例：["https://raw.githubusercontent.com/我/我的fork/main"]
             *
             * **填人格目录的地址**（index.json 就在它下面），不是仓库 URL 本身。
             * 官方仓库的根目录就是人格目录，所以结尾到 `main` 为止；如果你 fork 后
             * 把人格放在子目录里，这里要带上那个子目录名。
             */
            sources: [],
        },
        /**
         * 每轮注入的人格正文字符上限。
         *
         * 角色卡类人格（QQ-Agent 那批）动辄上万字符，全量注入会把上下文吃光、
         * 历史被挤掉。超了按小节优先级裁剪（见 `personas.js` 的 `trimPersonaBody`），
         * 不超则原样注入——内置那 8 份都在 300 字符内，走不到裁剪分支。
         * 设 0 表示不裁剪（回到以前的全量注入）。
         */
        maxChars: 8000,
        /**
         * U40 批 A：人格「现场教学」。
         *
         * enabled=false 时工具拒绝、提示词不注入；confirmDestructive 控制 replace/clear
         * 是否需要同人 120 秒内再回一句「确认」（默认开）。
         * **必须写在这里**：saveConfig 用 pruneTo(DEFAULTS) 裁键，漏了会被静默丢掉。
         */
        teach: { enabled: true, confirmDestructive: true },
    },
    /**
     * 本体自更新（设置页最上面那一块）。
     *
     * 默认走 npm 官方源；国内想换镜像填这里。空 = 用 DSH 自己配的 registry。
     * 只更新 dsh-roost 这一个包，不接受任意包名。
     *
     * **同一份值也给「装别人的东西」用**：宿主级共享依赖（ffmpeg / qrcode）的
     * `npm install`、语音引擎的 tgz 直链下载，都读这里。面板里改一处，
     * 三条下载路径一起生效。
     */
    update: {
        registry: '',
        /**
         * 5.8 测试版通道：`latest` = 稳定版，`beta` = 测试版（npm dist-tag）。
         * 切通道只改比较目标，不改安装方式；`beta` 没发布时自动回落 `latest`。
         */
        channel: 'latest',
    },
};
function merge(base, patch) {
    if (!patch || typeof patch !== 'object')
        return base;
    const out = Array.isArray(base) ? [...base] : { ...base };
    for (const [k, v] of Object.entries(patch)) {
        out[k] = v && typeof v === 'object' && !Array.isArray(v) ? merge(base?.[k] ?? {}, v) : v;
    }
    return out;
}
/**
 * 改过默认值的字段：值还等于**旧默认**就升级。
 *
 * 为什么需要这一步：`saveConfig` 写的是整份合并后的配置，所以任何在面板上
 * 点过一下的部署，磁盘上都躺着当时那份默认值——那是我们写进去的，不是用户选的。
 * 只改 `DEFAULTS` 对它们完全无效（实测：改完 compact.js 的 85/75，老部署照旧 60/40）。
 *
 * 只在"值还等于旧默认"时才动：用户真调过的一律不碰。代价是"用户恰好也选了 60"
 * 会被顺带升级——压缩阈值改回来只需在面板上点两下，比"改了默认值却没人拿到"轻。
 */
const UPGRADED = [{ path: ['compact', 'atPercentGroup'], from: 60, to: 85 },
    { path: ['compact', 'atPercentC2C'], from: 40, to: 75 }];
function upgradeOldDefaults(cfg) {
    for (const u of UPGRADED) {
        const [a, b] = u.path;
        if (cfg?.[a]?.[b] === u.from)
            cfg[a][b] = u.to;
    }
    return cfg;
}
/**
 * 磁盘上的**原始**配置，不合并默认值。
 *
 * 迁移必须用它判断「用户到底设过没有」：`loadConfig()` 会把 `DEFAULTS`
 * 合并进来，于是老用户配置里明明没有 `persona.name`，读出来却是「大肥鱼」——
 * 拿合并结果判断就会误以为用户选过，永远读不到他原来的「小栖」。
 */
export function readRawConfig() {
    try {
        const j = JSON.parse(readFileSync(FILE(), 'utf8'));
        if (!j || typeof j !== 'object' || Array.isArray(j))
            return null;
        return j;
    }
    catch {
        /**
         * 没有文件、或者 JSON 坏了，都返回 null。
         *
         * 两者对迁移的意义一样：**配置不可信，别拿默认值去覆盖它**。
         * 区分开的话，坏配置会被当成「新装」，然后 `patchConfig` 一把写成默认值，
         * 用户那份「坏但还能手工救」的配置就没了。
         */
        return null;
    }
}
/**
 * 放行前复核专用：现读 `<dataDir>/config.json`，坏文件/空文件/读失败时**抛错**，
 * 绝不回落默认配置、也不重命名/覆盖盘上坏文件（T62-9 fail-closed）。
 *
 * `loadConfig()` 在坏文件时会先备份改名再按默认值启动——那是启动阶段的容错；
 * 但如果安全复核路径用它，坏配置会被当成 `dangerousConfirm:true` 默认值放行，
 * 而且还把用户原件改名挪走了。这里先做一次只读预检，通过后才交给 `loadConfig()`
 * 做与运行时完全一致的归一化（不写盘）。ENOENT（新装尚未写盘）仍按默认值读。
 */
export function loadConfigForRecheck() {
    let text;
    try {
        text = readFileSync(FILE(), 'utf8');
    }
    catch (e) {
        if (e?.code === 'ENOENT')
            return loadConfig();
        throw Object.assign(new Error('配置读不出来'), { code: 'E_CONFIG_UNREADABLE' });
    }
    if (!text.trim()) {
        throw Object.assign(new Error('配置为空'), { code: 'E_CONFIG_UNREADABLE' });
    }
    let raw;
    try {
        raw = JSON.parse(text);
    }
    catch {
        throw Object.assign(new Error('配置 JSON 无法解析'), { code: 'E_CONFIG_UNREADABLE' });
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw Object.assign(new Error('配置结构不正确'), { code: 'E_CONFIG_UNREADABLE' });
    }
    return loadConfig();
}
/**
 * 配置文件的版本号（mtime）。整份保存前用它做冲突检测：
 * 面板打开后别处又改过配置，直接覆盖会把别人的修改抹掉。
 */
export function configRevision() {
    try {
        // 用内容哈希而不是 mtime：同一毫秒内的两次写，mtime 分不出来
        return createHash('sha256').update(readFileSync(FILE())).digest('hex').slice(0, 16);
    }
    catch {
        return '';
    }
}
/**
 * 把老的 `tts.sherpa.speed` 迁到 `tts.speed`（语速统一之前只有前者）。
 *
 * 不迁的话，以前调过语速的用户升级后语速悄悄回到原速——面板上完全看不出来，
 * 只会觉得「声音变快了/变慢了」。就地改 `saved`（用户文件的那份），
 * 之后任何一次保存都会把新字段固化下来。
 *
 * 只在 `tts.speed` 还没写过时迁，用户自己设过就以他为准。
 */
/**
 * 移除 ai-chat 后，老配置里 `channel.current === 'qq'` 已经没有对应实现。
 *
 * 不迁移的后果很隐蔽：`active()` 返回 null，主动搭话、发测试消息、模型工具
 * 发消息全都在 `channel.send` 处抛错，而面板看不出「为什么突然一个字都不回」。
 * 归一成 `roost` 之后，至少通道是可用的；但老用户还没有 url / token，
 * 所以向导仍会强制弹出来带他重新接一遍——迁移只保证「不崩」，不假装「已配好」。
 */
export function migrateChannel(saved) {
    if (saved?.channel && String(saved.channel.current || '') === 'qq') {
        saved.channel.current = 'roost';
    }
    return saved;
}
export function migrateTtsSpeed(saved) {
    const tts = saved?.tts;
    if (!tts || typeof tts !== 'object')
        return false;
    if (tts.speed !== undefined)
        return false;
    const legacy = Number(tts.sherpa?.speed);
    if (!Number.isFinite(legacy) || legacy <= 0)
        return false;
    tts.speed = legacy;
    return true;
}
/**
 * 阶段 2 的 D11 只有单个 `memory.retention.mode`（当时开关是 staged，面板改不了，
 * 只有手改过 config.json 的人会有），阶段 4c 拆成两路。
 *
 * 老值只带到 **facts 路**：journal 一路一律保持默认关。不能因为一次升级就把
 * 日记检索也打开——那是「改配置却悄悄改了她记得什么」。
 * 和 tts 迁移一样就地改 `saved`，之后任何一次保存会把新字段固化下来。
 */
export function migrateRetentionMode(saved) {
    const r = saved?.memory?.retention;
    if (!r || typeof r !== 'object' || r.mode === undefined)
        return false;
    const legacy = String(r.mode);
    if (r.factsMode === undefined) {
        r.factsMode = ['off', 'expire', 'purge'].includes(legacy) ? legacy : 'off';
    }
    if (r.journalMode === undefined)
        r.journalMode = 'off';
    delete r.mode;
    return true;
}
/**
 * 同步等一小会儿（只有出错才走这里，正常路径零开销）。
 *
 * 用 `Atomics.wait` 而不是 `execSync('sleep')`：不建子进程、不会被沙箱拦。
 */
function sleepSync(ms) {
    try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
    catch { /* 环境不支持就当场不睡，最多多试两次 */ }
}
/**
 * 聊天命令配置的归一化。
 *
 * `disabled` 是用户手写的开放数组，必须在进出磁盘时夹紧：限长、去重、
 * 只留合法命令名（小写字母开头）。`enabled` 只认布尔——写成字符串 "false"
 * 会让 `!== false` 判成开，面板关掉了实际还在跑。
 */
function normalizeChatCommandsCfg(cmds) {
    if (!cmds || typeof cmds !== 'object' || Array.isArray(cmds))
        return;
    cmds.enabled = !isOff(cmds.enabled);
    const out = [];
    for (const x of Array.isArray(cmds.disabled) ? cmds.disabled : []) {
        const name = String(x ?? '').trim().toLowerCase();
        if (!/^[a-z][a-z0-9_-]{0,15}$/.test(name) || out.includes(name))
            continue;
        out.push(name);
        if (out.length >= 64)
            break;
    }
    cmds.disabled = out;
    /**
     * U56：`overrides` 是开放字典，读盘/存盘双向归一（非法键、原型键、
     * 越界冷却 / 权限 / 非法别名在这一步被丢掉）。旧配置没有该键 → `{}`；
     * legacy `commands.disabled` 原样保留，二者语义不混。
     */
    cmds.overrides = normalizeOverrides(cmds.overrides);
}
/** 自定义情绪项最多几条：3 条核心 + 7 条自定义 = 十维 */
export const MAX_EXTRA_EMOTIONS = 7;
/**
 * 自定义情绪项的键名黑名单。
 *
 * 这些键会被当成 `mood.json` 里的字段名写下去：`valence` 那几个会直接盖掉
 * 核心三维，`__proto__` / `constructor` 是原型污染的三个老面孔。
 */
const EMOTION_RESERVED = new Set([
    'valence', 'energy', 'sociability', 'reason', 'reasonAt', 'updatedAt', 'emotions',
    '__proto__', 'constructor', 'prototype',
]);
/**
 * 键名白名单——**必须和面板 `MoodTab.addEmotion` 的校验逐字一致**。
 *
 * 后端原先只挡保留字，前端却限了字符集：手改 `config.json` 塞进 `a.b`、
 * `x y` 这类键能落盘。`parseMoodMark` 虽然做了正则转义不会崩，但「a.b=0.5」
 * 这种标记读起来语义是坏的；而且同一个键在界面上加不进去、在文件里却能存在，
 * 排查时极容易误判。两处口径统一，脏键在读盘出口就被丢掉。
 */
const EMOTION_KEY_RE = /^[A-Za-z\u4e00-\u9fa5][\w\u4e00-\u9fa5-]{0,23}$/;
/**
 * 归一化 `config.mood.emotions`。
 *
 * 为什么要在读盘和写盘两处都跑：`pruneTo` 只裁键不裁值，而这是个用户可编辑的
 * 开放数组——面板存一次、手改一次都可能留下重复键、空 label、超界 default。
 * 不归一化的话，`mood.json` 里会长出一堆没人认识的字段，而且 `emotionItems()`
 * 每次都要重新过滤。
 *
 * 值域统一 0..1（不做双向量纲）：「烦躁」高是好是坏只有使用者知道，
 * 让代码替它选一个量纲，面板左右两边的含义就变成猜的了。
 *
 * @param {object} mood `cfg.mood`，原地改
 */
export function normalizeMoodEmotions(mood) {
    if (!mood || typeof mood !== 'object' || Array.isArray(mood))
        return;
    const out = [];
    const seen = new Set();
    for (const it of Array.isArray(mood.emotions) ? mood.emotions : []) {
        const key = String(it?.key ?? '').trim().slice(0, 24);
        if (!key || seen.has(key) || EMOTION_RESERVED.has(key)
            || key.startsWith('__') || !EMOTION_KEY_RE.test(key))
            continue;
        const label = String(it?.label ?? '').trim().slice(0, 12) || key;
        const raw = Number(it?.default);
        seen.add(key);
        out.push({
            key,
            label,
            /** 缺省落点 0.5：和核心三维的中性值一致，面板上「不高不低」就是它 */
            default: Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5,
        });
        if (out.length >= MAX_EXTRA_EMOTIONS)
            break;
    }
    mood.emotions = out;
}
/** 判定口径的白名单。未知值一律回 galgame：手改配置不该把功能弄哑 */
const AFFINITY_MODES = new Set(['galgame', 'realistic', 'custom']);
/**
 * 自定义判定段的清洗：**单段 + 去控制字符 + 上限 800 字**。
 *
 * 为什么要洗：这段原文会被拼进标记契约的一行里，换行会把一行撑成两行、
 * 控制字符会让面板显示成方框，长度不封顶则一段粘贴稿能把 system 顶掉半屏。
 * **不做内容过滤**——那是用户自己的空间，我们只管形状。
 */
function scrubPrompt(v) {
    return String(v ?? '')
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/[\u200b-\u200f\u2028\u2029\ufeff]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 800);
}
/**
 * 归一化 `config.affinity`（B1a / 043；044 补 mode / decay / budget / levels）。
 *
 * `pruneTo` 只裁键不裁值：手改 `"enabled": "false"` 时字符串不等于 `false`，
 * 功能会被当成开着——「面板关、实际开」正是这一批要消灭的那种分裂。
 * 数值同理：`initial: "abc"` 会让首次分变成 NaN，一路夹到 0。
 *
 * @param {object} a `cfg.affinity`，原地改
 */
export function normalizeAffinity(a) {
    if (!a || typeof a !== 'object' || Array.isArray(a))
        return;
    a.enabled = a.enabled === undefined ? true : isOn(a.enabled);
    a.inject = a.inject === undefined ? true : isOn(a.inject);
    const num = (v, d, min, max) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
    };
    a.initial = Math.round(num(a.initial, 60, -100, 100));
    a.ownerInitial = Math.round(num(a.ownerInitial, 85, -100, 100));
    a.min = Math.round(num(a.min, -100, -100, 100));
    a.max = Math.round(num(a.max, 100, -100, 100));
    /** 区间写反了（`min > max`）就当没配过，别让钳制变成「永远等于 min」 */
    if (a.min >= a.max) {
        a.min = -100;
        a.max = 100;
    }
    a.upMin = num(a.upMin, 1, 1, 15);
    a.upMax = num(a.upMax, 3, 1, 15);
    a.downMin = num(a.downMin, 1, 1, 15);
    a.downMax = num(a.downMax, 5, 1, 15);
    a.maxStep = num(a.maxStep, 15, 1, 15);
    /** 判定口径：三档白名单，未知值回 galgame（不能把群聊弄哑） */
    a.mode = AFFINITY_MODES.has(String(a.mode ?? '').trim()) ? String(a.mode).trim() : 'galgame';
    /**
     * 自定义口径：**单段 + 去控制字符 + ≤800 字**，不做内容过滤
     * （这是用户自己的空间，我们只保证它不会把契约撑破、也不会打乱行结构）。
     */
    a.customPrompt = scrubPrompt(a.customPrompt);
    if (!a.decay || typeof a.decay !== 'object' || Array.isArray(a.decay)) {
        a.decay = { enabled: false, mode: 'linear', idleDays: 30, step: 1, floor: 30, rules: [] };
    }
    else {
        a.decay.enabled = a.decay.enabled === undefined ? false : isOn(a.decay.enabled);
        a.decay.mode = a.decay.mode === 'tiers' ? 'tiers' : 'linear';
        a.decay.idleDays = Math.round(num(a.decay.idleDays, 30, 1, 3650));
        a.decay.step = num(a.decay.step, 1, 1, 20);
        a.decay.floor = Math.round(num(a.decay.floor, 30, -100, 100));
        /**
         * `rules` 只做**结构**修剪（最多 20 条、字段转数值），不判断语义——
         * 「空/全非法 → 回退 linear」由运行时 `decayTick` 判定并打日志，
         * 那里才拿得到 logger，也才不会在配置读盘时静默改用户的表。
         */
        const rules = Array.isArray(a.decay.rules) ? a.decay.rules : [];
        a.decay.rules = rules.slice(0, 20).map((r) => {
            if (!r || typeof r !== 'object' || Array.isArray(r))
                return null;
            return {
                min: Math.round(num(r.min, -100, -100, 100)),
                max: Math.round(num(r.max, 100, -100, 100)),
                idleDays: Math.round(num(r.idleDays, 30, 1, 3650)),
                step: num(r.step, 1, 1, 20),
                floor: Math.round(num(r.floor, 30, -100, 100)),
            };
        }).filter(Boolean);
    }
    if (!a.budget || typeof a.budget !== 'object' || Array.isArray(a.budget)) {
        a.budget = { enabled: false, maxTotal: 200 * 60 };
    }
    else {
        a.budget.enabled = a.budget.enabled === undefined ? false : isOn(a.budget.enabled);
        /** 下限「人数 × 10」由 `affinity.budgetMaxTotal()` 在运行时按实际人数算，这里只夹个粗范围 */
        a.budget.maxTotal = Math.round(num(a.budget.maxTotal, 200 * 60, 10, 1_000_000));
    }
    /**
     * 档位：空 = 内置九档；非法**整份**回退内置，并把「哪一档重叠」打进日志
     * 让用户知道自己的表被换掉了（静默截断比回退更坏——他以为只丢了一档）。
     */
    if (a.levels === undefined || a.levels === null || (Array.isArray(a.levels) && a.levels.length === 0)) {
        /** 空数组与「未设」同义（DEFAULTS 就是 `[]`）：静默用内置九档，不告警 */
        a.levels = levelsOf();
    }
    else {
        const v = validateLevels(a.levels);
        if (v.ok)
            a.levels = v.levels;
        else {
            console.warn(`[roost] 好感度档位非法（${v.issue}），已整份回退内置九档`);
            a.levels = levelsOf();
        }
    }
}
/**
 * 群印象自动生成（030）的读盘/写盘归一化。
 *
 * 为什么需要：`pruneTo` 只裁键不裁值。手改 `chatImpression: "false"` 时，
 * consolidate 那边判的是 `=== true`（字符串 → 判成关，碰巧对），面板判的是
 * `isOff()`（也对）；但手改 `"true"` / `1` / `"yes"` 就各说各话了。
 * 这里统一成真布尔，让「默认开」这一件事只有一处定义。
 *
 * `undefined`（老配置没写过这个键）→ **开**：这是默认开的项，
 * 不能照搬 `isOn()`（它把 undefined 判成关，那是给默认关的项用的）。
 */
export function normalizeChatImpression(memory) {
    if (!memory || typeof memory !== 'object' || Array.isArray(memory))
        return;
    memory.chatImpression = memory.chatImpression === undefined ? true : isOn(memory.chatImpression);
    /** U46 批 B：注入开关默认关，字符串/数字按同一 isOn 口径归一 */
    memory.chatImpressionInject = memory.chatImpressionInject === undefined ? false : isOn(memory.chatImpressionInject);
    const n = Math.round(Number(memory.chatImpressionChars));
    /** 20 字以下写不出"气氛"，1000 字以上塞进面板会撑破；超界一律回落 120 */
    memory.chatImpressionChars = Number.isFinite(n) ? Math.min(1000, Math.max(20, n)) : 120;
}
/**
 * 记忆整理（memory.review，169 · B2）的读盘/存盘归一化（158 §9.1）。
 *
 * `pruneTo` 只裁键不裁值：手改 `"enabled": "false"` / 越界数字要在这里夹紧成合法值。
 * `enabled`/`tool`/`catchUp` 与 `shortTerm.enabled/inject` 默认都是 **true**——
 * 不能照搬 `isOn(undefined)=false`（那是默认关项的口径）。
 */
export function normalizeMemoryReview(memory) {
    if (!memory || typeof memory !== 'object' || Array.isArray(memory))
        return;
    const raw = memory.review && typeof memory.review === 'object' && !Array.isArray(memory.review)
        ? memory.review : {};
    const boolDftOn = (v) => (v === undefined ? true : isOn(v));
    const intIn = (v, dft, min, max) => {
        if (v === undefined || v === null || v === '' || typeof v === 'boolean')
            return dft;
        const n = Number(v);
        if (!Number.isFinite(n))
            return dft;
        return Math.min(max, Math.max(min, Math.round(n)));
    };
    const numIn = (v, dft, min, max) => {
        if (v === undefined || v === null || v === '' || typeof v === 'boolean')
            return dft;
        const n = Number(v);
        if (!Number.isFinite(n))
            return dft;
        return Math.min(max, Math.max(min, n));
    };
    const out = {
        enabled: boolDftOn(raw.enabled),
        tool: boolDftOn(raw.tool),
        catchUp: boolDftOn(raw.catchUp),
        dailyBatches: intIn(raw.dailyBatches, 12, 0, 100),
        maxLines: intIn(raw.maxLines, 80, 10, 160),
        maxChars: intIn(raw.maxChars, 6000, 1000, 20000),
        privateWindowHours: numIn(raw.privateWindowHours, 2, 1, 48),
        groupWindowHours: numIn(raw.groupWindowHours, 24, 1, 168),
        catchUpMinLines: intIn(raw.catchUpMinLines, 50, 5, 160),
        catchUpCooldownHours: numIn(raw.catchUpCooldownHours, 6, 1, 48),
        catchUpWindowHours: numIn(raw.catchUpWindowHours, 24, 1, 168),
        toolCooldownMinutes: numIn(raw.toolCooldownMinutes, 10, 0, 1440),
    };
    /** shortTerm 若写成布尔（含手改字符串 "false"）：按对象默认展开，布尔值只覆盖 enabled */
    const stRaw = raw.shortTerm;
    const stBoolish = typeof stRaw === 'boolean'
        || (typeof stRaw === 'string' && ['true', 'false'].includes(stRaw.trim().toLowerCase()));
    if (stBoolish) {
        out.shortTerm = { enabled: stRaw === true || isOn(stRaw), inject: true, hours: 2, chars: 150 };
    }
    else {
        const st = stRaw && typeof stRaw === 'object' && !Array.isArray(stRaw) ? stRaw : {};
        const hRaw = numIn(st.hours, 2, 0.1, 48);
        out.shortTerm = {
            enabled: boolDftOn(st.enabled),
            inject: boolDftOn(st.inject),
            hours: Math.round(hRaw * 10) / 10,
            chars: intIn(st.chars, 150, 40, 400),
        };
    }
    memory.review = out;
}
/**
 * 导入脱敏开关的读盘/写盘归一化（U42）。
 *
 * 默认开；`undefined`（老配置没写过）按开处理，只有显式 `false`
 * （含字符串 `'false'`）才关。`pruneTo` 只裁键不裁值，手改字符串值
 * 在这里统一成布尔，读盘与存盘同一口径。
 */
export function normalizeMemoryImportMask(memory) {
    if (!memory || typeof memory !== 'object' || Array.isArray(memory))
        return;
    memory.importMask = memory.importMask === undefined ? true : isOn(memory.importMask);
}
/** 群响应模式只有这三档；未知值一律回 chat，避免手改配置把群聊弄哑。 */
/** 028：按会话覆写只认这 4 个键（028 与 029 共用契约）。 */
export const DECIDE_OVERRIDE_KEYS = Object.freeze([
    'proactiveEnabled', 'engagedEnabled', 'interjectChance', 'responseMode',
]);
const DECIDE_RESPONSE_MODES = new Set(['chat', 'modules', 'off']);
const DECIDE_CLOCK_RE = /^(\d{1,2}):(\d{2})$/;
/** 旧 group 段里被 V2 否定 / 被迁移掉的键名（读一次做迁移，之后不再读） */
const LEGACY_GROUP_KEYS = [
    'interruptChance', 'interests', 'minRelevance', 'minRecentMessages', 'activeWindowSec',
    'overrides', 'responseDefault', 'responseModes', 'memberFilter',
];
function decidePlain(v) {
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
function decideBool(v, fallback) {
    if (typeof v === 'boolean')
        return v;
    if (typeof v === 'string') {
        const t = v.trim().toLowerCase();
        if (t === 'true')
            return true;
        if (t === 'false')
            return false;
    }
    return fallback;
}
function decideNum(v, fallback, min, max) {
    if (typeof v !== 'number' && typeof v !== 'string')
        return fallback;
    if (typeof v === 'string' && !v.trim())
        return fallback;
    const n = Number(v);
    if (!Number.isFinite(n))
        return fallback;
    return Math.min(max, Math.max(min, n));
}
/** `HH:MM` 归一成两位小时；非法 / 空串返回 null（V2 `normalize.ts` 同口径）。 */
function decideClock(v) {
    const m = DECIDE_CLOCK_RE.exec(String(v ?? '').trim());
    if (!m)
        return null;
    const h = Number(m[1]);
    const mi = Number(m[2]);
    if (!(h >= 0 && h <= 23 && mi >= 0 && mi <= 59))
        return null;
    return String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0');
}
function decideStringList(v, fallback) {
    if (!Array.isArray(v))
        return [...fallback];
    const out = [];
    const seen = new Set();
    for (const raw of v) {
        const item = String(raw ?? '').trim().slice(0, 64);
        if (!item || seen.has(item))
            continue;
        seen.add(item);
        out.push(item);
        if (out.length >= 100)
            break;
    }
    return out;
}
function decideQuietHours(v, fallback) {
    if (!Array.isArray(v) || v.length !== 2)
        return [...fallback];
    const a = Number(v[0]);
    const b = Number(v[1]);
    if (![a, b].every((n) => Number.isInteger(n) && n >= 0 && n <= 23))
        return [...fallback];
    return [a, b];
}
/** 已是 `_schema: 2` 的覆写条目：只保留 4 个白名单键，非法值丢弃。 */
function narrowDecideOverride(o) {
    const out = {};
    if (typeof o.proactiveEnabled === 'boolean')
        out.proactiveEnabled = o.proactiveEnabled;
    if (typeof o.engagedEnabled === 'boolean')
        out.engagedEnabled = o.engagedEnabled;
    if (o.interjectChance !== undefined && o.interjectChance !== null && o.interjectChance !== '') {
        const n = Number(o.interjectChance);
        if (Number.isFinite(n))
            out.interjectChance = Math.min(1, Math.max(0, n));
    }
    if (DECIDE_RESPONSE_MODES.has(o.responseMode))
        out.responseMode = o.responseMode;
    return out;
}
/**
 * 旧覆写条目换算（027 及以前）：`interruptChance` 0–100 → `interjectChance` 0–1；
 * `proactiveEnabled` / `engagedEnabled` / `responseMode` 同名保留（`observe` → `off`）；
 * 其余 20+ 键丢弃。
 */
function convertLegacyDecideOverride(o) {
    const out = {};
    if (typeof o.proactiveEnabled === 'boolean')
        out.proactiveEnabled = o.proactiveEnabled;
    if (typeof o.engagedEnabled === 'boolean')
        out.engagedEnabled = o.engagedEnabled;
    if (o.responseMode !== undefined) {
        const m = String(o.responseMode ?? '').trim().toLowerCase();
        if (m === 'observe' || m === 'off')
            out.responseMode = 'off';
        else if (DECIDE_RESPONSE_MODES.has(m))
            out.responseMode = m;
    }
    const raw = Number(o.interruptChance);
    if (o.interruptChance !== undefined && Number.isFinite(raw) && raw >= 0 && raw <= 100) {
        out.interjectChance = raw / 100;
    }
    return out;
}
/** 按会话覆写表归一：开放字典但最多 500 条，键长 ≤128，条目收窄到白名单。 */
export function normalizeDecideOverrides(map, legacy = false) {
    const src = decidePlain(map);
    const out = {};
    let count = 0;
    for (const [rawId, rawEntry] of Object.entries(src)) {
        const id = String(rawId ?? '').trim();
        if (!id || id.length > 128 || id === '__proto__' || id === 'constructor' || id === 'prototype')
            continue;
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry))
            continue;
        const entry = legacy ? convertLegacyDecideOverride(rawEntry) : narrowDecideOverride(rawEntry);
        if (!Object.keys(entry).length)
            continue;
        out[id] = entry;
        count += 1;
        if (count >= 500)
            break;
    }
    return out;
}
/**
 * 028：接话配置归一 + 旧配置迁移（仿 `normalizeChatSubagent` 的 `_schema` 写法）。
 *
 * 必须在「默认值 merge 之前」看原始输入，否则分不清用户显式值与默认填充。
 * - `_schema` 缺失或 `< 2`：按 §2.1 迁移旧 `decide` / `group` / `roostHost.merge`；
 * - 已是 `_schema: 2`：只做结构归一（补缺省、剔除非法值、覆写收窄到 4 键）。
 */
export function normalizeDecide(rawDecide, rawGroup, rawGuild, rawMerge) {
    const raw = decidePlain(rawDecide);
    const group = decidePlain(rawGroup);
    const guild = decidePlain(rawGuild);
    const oldMerge = decidePlain(rawMerge);
    const isNew = Number(raw._schema) >= 2;
    if (isNew) {
        const p = decidePlain(raw.policy);
        const policy = {
            proactiveEnabled: decideBool(p.proactiveEnabled, true),
            engagedEnabled: typeof p.engagedEnabled === 'boolean' ? p.engagedEnabled : null,
            interjectChance: decideNum(p.interjectChance, 0.22, 0, 1),
            cooldownSec: decideNum(p.cooldownSec, 60, 0, 86400),
            maxPerHour: decideNum(p.maxPerHour, 10, 0, 100000),
            quietHours: decideQuietHours(p.quietHours, [1, 8]),
            engagedMax: decideNum(p.engagedMax, 4, 0, 100),
            burstMax: decideNum(p.burstMax, 8, 0, 1000),
            burstWindowSec: decideNum(p.burstWindowSec, 120, 1, 3600),
            mustMaxPerHour: decideNum(p.mustMaxPerHour, 100, 0, 100000),
            ignoreAtOthers: decideBool(p.ignoreAtOthers, false),
            guestQuietFrom: null,
            guestQuietTo: null,
        };
        const gf = decideClock(p.guestQuietFrom);
        const gt = decideClock(p.guestQuietTo);
        if (gf && gt && gf !== gt) {
            policy.guestQuietFrom = gf;
            policy.guestQuietTo = gt;
        }
        const tr = decidePlain(raw.triggers);
        const triggers = {
            private: decideBool(tr.private, true),
            mention: decideBool(tr.mention, true),
            quote: decideBool(tr.quote, true),
            name: decideBool(tr.name, true),
            poke: decideBool(tr.poke, false),
        };
        const m = decidePlain(raw.merge);
        const out = {
            _schema: 2,
            policy,
            triggers,
            responseMode: DECIDE_RESPONSE_MODES.has(raw.responseMode) ? raw.responseMode : 'chat',
            ignoreWords: decideStringList(raw.ignoreWords, ['/']),
            wakeWords: decideStringList(raw.wakeWords, []),
            overrides: normalizeDecideOverrides(raw.overrides, false),
            merge: {
                waitSec: decideNum(m.waitSec, 1.5, 0.05, 600),
                maxSec: decideNum(m.maxSec, 10, 0.1, 3600),
                adaptive: decideBool(m.adaptive, true),
            },
        };
        const mig = decidePlain(raw._migrated);
        if (mig.at) {
            out._migrated = {
                at: String(mig.at),
                cleared: decideStringList(mig.cleared, []),
            };
        }
        return out;
    }
    /* ---------------- 旧配置迁移（`_schema` 缺失或 < 2） ---------------- */
    const hadOldData = Object.keys(raw).length > 0
        || LEGACY_GROUP_KEYS.some((k) => k in group)
        || Object.keys(oldMerge).length > 0
        || (decidePlain(guild.overrides) && Object.keys(decidePlain(guild.overrides)).length > 0);
    const cleared = [];
    const ignoredNotes = [];
    if (Array.isArray(group.interests) && group.interests.some((w) => String(w ?? '').trim())) {
        cleared.push('interests');
        ignoredNotes.push(`interests=${group.interests.length} 个词`);
    }
    for (const key of ['minRelevance', 'minRecentMessages', 'activeWindowSec']) {
        const n = Number(group[key]);
        if (key in group && Number.isFinite(n) && n > 0) {
            cleared.push(key);
            ignoredNotes.push(`${key}=${n}`);
        }
    }
    if (cleared.length) {
        console.warn(`[roost] 接话配置迁移：以下旧键不再生效，已忽略并清空：${ignoredNotes.join('、')}`);
    }
    const legacyChance = Number(group.interruptChance);
    const interjectChance = group.interruptChance !== undefined
        && Number.isFinite(legacyChance) && legacyChance >= 0 && legacyChance < 100
        ? legacyChance / 100
        : 0.22;
    const qs = Number(raw.quietStartHour);
    const qe = Number(raw.quietEndHour);
    const quietHours = Number.isInteger(qs) && Number.isInteger(qe)
        && qs >= 0 && qs <= 23 && qe >= 0 && qe <= 23 && qs !== qe
        ? [qs, qe]
        : [1, 8];
    const gf = decideClock(raw.guestQuietFrom);
    const gt = decideClock(raw.guestQuietTo);
    const mode = String(raw.mode ?? 'ai').trim().toLowerCase();
    const rd = String(group.responseDefault ?? 'chat').trim().toLowerCase();
    const policy = {
        proactiveEnabled: mode === 'mention' ? false : true,
        engagedEnabled: typeof raw.engagedEnabled === 'boolean' ? raw.engagedEnabled : null,
        interjectChance,
        cooldownSec: decideNum(raw.cooldownSec, 60, 0, 86400),
        maxPerHour: decideNum(raw.maxPerHour, 10, 0, 100000),
        quietHours,
        engagedMax: decideNum(raw.engagedMaxTurns, 4, 0, 100),
        burstMax: decideNum(raw.burstMax, 8, 0, 1000),
        burstWindowSec: decideNum(raw.burstWindowSec, 120, 1, 3600),
        mustMaxPerHour: decideNum(raw.mustMaxPerHour, 100, 0, 100000),
        ignoreAtOthers: decideBool(raw.ignoreAtOthers, false),
        guestQuietFrom: gf && gt && gf !== gt ? gf : null,
        guestQuietTo: gf && gt && gf !== gt ? gt : null,
    };
    const overrides = normalizeDecideOverrides(group.overrides, true);
    for (const [rawId, rawMode] of Object.entries(decidePlain(group.responseModes))) {
        const id = String(rawId ?? '').trim();
        if (!id || id.length > 128 || id === '__proto__' || id === 'constructor' || id === 'prototype')
            continue;
        const m = String(rawMode ?? '').trim().toLowerCase();
        const mapped = m === 'observe' || m === 'off' ? 'off' : (m === 'chat' ? 'chat' : '');
        if (!mapped)
            continue;
        overrides[id] = { ...(overrides[id] || {}), responseMode: mapped };
    }
    /** 手写/局部配置里若已带新形状 `decide.overrides`，一并收窄保留（旧配置没有这个键） */
    for (const [rawId, rawEntry] of Object.entries(normalizeDecideOverrides(raw.overrides, false))) {
        overrides[rawId] = { ...(overrides[rawId] || {}), ...rawEntry };
    }
    const out = {
        _schema: 2,
        policy,
        triggers: { private: true, mention: true, quote: true, name: true, poke: false },
        responseMode: raw.silent === true || rd === 'observe' || rd === 'off' ? 'off' : 'chat',
        ignoreWords: decideStringList(raw.ignoreWords, ['/']),
        wakeWords: decideStringList(raw.wakeWords, []),
        overrides,
        merge: {
            waitSec: decideNum(oldMerge.waitSec, 1.5, 0.05, 600),
            maxSec: decideNum(oldMerge.maxSec, 10, 0.1, 3600),
            adaptive: true,
        },
    };
    if (hadOldData)
        out._migrated = { at: new Date().toISOString(), cleared };
    return out;
}
/**
 * 028：合并 DEFAULTS 之前先归一 / 迁移接话配置（与 `normalizeSubagentBeforeMerge` 同理）。
 *
 * 同时把旧 `group` 段与旧 `roostHost.merge` 窗口键从内存对象里摘掉，确保
 * 「旧键一律不再作为读取路径」；`guild.overrides` 也按同一套白名单收窄。
 */
function normalizeDecideBeforeMerge(box) {
    if (!box || typeof box !== 'object' || Array.isArray(box))
        return box;
    const rh = decidePlain(box.roostHost);
    const group = decidePlain(box.group);
    const guild = decidePlain(box.guild);
    const hasLegacyGroup = LEGACY_GROUP_KEYS.some((k) => k in group);
    const hasGuildOverrides = decidePlain(guild.overrides) && Object.keys(decidePlain(guild.overrides)).length > 0;
    const hasLegacyMerge = decidePlain(rh.merge) && Object.keys(decidePlain(rh.merge)).some((k) => k !== 'steerInGroup');
    if (!('decide' in rh) && !hasLegacyGroup && !hasGuildOverrides && !hasLegacyMerge)
        return box;
    const legacySchema = !(Number(decidePlain(rh.decide)._schema) >= 2);
    const nextDecide = normalizeDecide(rh.decide, group, guild, rh.merge);
    const nextGuild = { ...guild };
    if (decidePlain(guild.overrides)) {
        nextGuild.overrides = normalizeDecideOverrides(guild.overrides, legacySchema);
    }
    const nextMerge = decidePlain(rh.merge);
    const keepMerge = {};
    if (nextMerge.steerInGroup !== undefined)
        keepMerge.steerInGroup = nextMerge.steerInGroup;
    const nextGroup = {};
    if (group.briefMaxItems !== undefined)
        nextGroup.briefMaxItems = group.briefMaxItems;
    return {
        ...box,
        group: nextGroup,
        guild: nextGuild,
        roostHost: {
            ...rh,
            ...(rh.merge !== undefined ? { merge: keepMerge } : {}),
            decide: nextDecide,
        },
    };
}
/** load/save 出口的接话配置归一（与 beforeMerge 同一口径，幂等）。 */
function normalizeDecideSection(cfg) {
    if (!cfg || typeof cfg !== 'object')
        return;
    if (cfg.guild && decidePlain(cfg.guild.overrides)) {
        cfg.guild.overrides = normalizeDecideOverrides(cfg.guild.overrides, false);
    }
    if (cfg.roostHost) {
        cfg.roostHost.decide = normalizeDecide(cfg.roostHost.decide, cfg.group, cfg.guild, cfg.roostHost.merge);
    }
    if (cfg.group && typeof cfg.group === 'object') {
        const keep = {};
        if (cfg.group.briefMaxItems !== undefined)
            keep.briefMaxItems = cfg.group.briefMaxItems;
        cfg.group = keep;
    }
}
/**
 * 归一化长程任务参数：非法值一律回落，不让手改配置绕过 remind < idle <= hardCap。
 * 只裁值不裁键；键的裁剪由 saveConfig 的 pruneTo(DEFAULTS) 负责。
 */
export function longTaskSettings(value) {
    const raw = value && typeof value === 'object' ? value : {};
    const positive = (v, fallback) => {
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
    const idleSec = clamp(positive(raw.idleSec, 300), 60, 3600);
    const remindSec = clamp(positive(raw.remindSec, 240), 30, idleSec - 30);
    const hardCapSec = clamp(positive(raw.hardCapSec, 1800), idleSec, 14400);
    /**
     * 手改配置常把布尔写成字符串。面板存的是真布尔，这里额外认 `'true'`，
     * 与 `toggle.js` 的 `isExplicitOn` 同一口径（含大小写与空白）；
     * 其余一律按关处理（fail-closed）。
     */
    const enabled = isExplicitOn(raw.enabled);
    return { enabled, idleSec, remindSec, hardCapSec };
}
/**
 * 归一化后台任务配置（F2 B0）：仿 `longTaskSettings`，clamp 范围、非法回落默认、
 * 布尔认 `'true'/'false'`（大小写/空白容忍）、`kinds` 只留 `BG_KINDS` 白名单去重。
 * 只裁值不裁键；键的裁剪由 saveConfig 的 pruneTo(DEFAULTS) 负责。
 */
export function backgroundSettings(value) {
    const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const bool = (v, fallback) => {
        if (typeof v === 'boolean')
            return v;
        if (typeof v === 'string') {
            const s = v.trim().toLowerCase();
            if (s === 'true')
                return true;
            if (s === 'false')
                return false;
        }
        return fallback;
    };
    const int = (v, lo, hi, fallback) => {
        if (typeof v !== 'number' && typeof v !== 'string')
            return fallback;
        if (typeof v === 'string' && !v.trim())
            return fallback;
        const n = Number(v);
        if (!Number.isFinite(n))
            return fallback;
        return Math.min(hi, Math.max(lo, Math.round(n)));
    };
    const notifyTimer = (() => {
        if (typeof raw.notifyTimer !== 'string')
            return 'failures';
        const s = raw.notifyTimer.trim().toLowerCase();
        if (s === 'failures' || s === 'all' || s === 'none')
            return s;
        return 'failures';
    })();
    let kinds = BG_DEFAULT_KINDS.slice();
    if (Array.isArray(raw.kinds)) {
        const seen = new Set();
        const picked = [];
        for (const k of raw.kinds) {
            if (typeof k !== 'string')
                continue;
            const s = k.trim();
            if (!BG_KINDS.includes(s) || seen.has(s))
                continue;
            seen.add(s);
            picked.push(s);
            if (picked.length >= BG_KINDS.length)
                break;
        }
        if (picked.length)
            kinds = picked;
    }
    return {
        enabled: bool(raw.enabled, false),
        maxConcurrent: int(raw.maxConcurrent, 1, 4, 1),
        queueMax: int(raw.queueMax, 1, 32, 8),
        timeoutSec: int(raw.timeoutSec, 30, 7200, 600),
        cancelGraceSec: int(raw.cancelGraceSec, 5, 120, 15),
        keepTerminalDays: int(raw.keepTerminalDays, 1, 90, 7),
        keepTerminalMax: int(raw.keepTerminalMax, 10, 1000, 200),
        notifyOnDone: bool(raw.notifyOnDone, true),
        notifyTimer,
        notifyMaxChars: int(raw.notifyMaxChars, 40, 600, 180),
        notifyMaxPerHour: int(raw.notifyMaxPerHour, 1, 60, 6),
        kinds,
        /** 206：DSH jobs 桥接开关（默认关；布尔/`'true'`/`'false'` 归一，非法回落 false） */
        dshJobs: bool(raw.dshJobs, false),
    };
}
/**
 * 把秒数说成人话：>=120 用分钟，否则用秒。
 * 提醒文案与提示词共用，避免把「5 分钟」写死而 `idleSec` 已改成别的值。
 */
export function formatSpan(sec) {
    const n = Math.max(0, Math.round(Number(sec) || 0));
    if (n >= 120)
        return `${Math.round(n / 60)} 分钟`;
    return `${n} 秒`;
}
/**
 * 脚本总开关的**读盘兜底**（任务 032）。
 *
 * `pruneTo` 只裁键不裁值：手写 `"scripts": { "enabled": "false" }` 在磁盘上是
 * 合法配置，而 `!cfg.scripts.enabled` 会把非空字符串判成**开** —— 面板显示关、
 * 脚本照跑，正是这一批要消灭的那种分裂。字符串 / 数字统一折成布尔，
 * 认不出的值回落到默认（开）。
 *
 * 就地改并返回同一个对象：调用方拿到的仍是 `cfg.scripts` 那个引用。
 */
/**
 * U34 批 2：`chat.interrupt` 的**读盘 / 存盘兜底**。
 *
 * `pruneTo` 只裁键不裁值，手写 `"interrupt": { "enabled": "false" }` 会原样
 * 留在内存里，而宿主用 `isOff()` 判它 —— 字符串 `'false'` 与布尔 `false`
 * 必须得到同一个结论。两项都**默认开**：显式布尔 / `'true'` / `'false'`
 * 认得出就照办；认不出的值（`1` / `'yes'` / null…）回落到默认 true。
 *
 * 就地改并返回同一个对象（若传入的不是对象则新建一份返回）。
 */
export function normalizeChatInterrupt(interrupt) {
    const box = interrupt && typeof interrupt === 'object' && !Array.isArray(interrupt) ? interrupt : {};
    const bool = (v, d) => {
        if (typeof v === 'boolean')
            return v;
        if (typeof v !== 'string')
            return d;
        const s = v.trim().toLowerCase();
        if (s === 'false')
            return false;
        if (s === 'true')
            return true;
        return d;
    };
    box.enabled = bool(box.enabled, true);
    box.hard = bool(box.hard, true);
    return box;
}
/**
 * 167 工具定义折叠 B1：`chat.toolLoader` 的读盘 / 存盘兜底。
 *
 * `pruneTo` 只裁键不裁值：手写 `"enabled": "true"` / `maxGroups: 99` 会原样留在
 * 内存里。这里统一口径：`enabled` 只认布尔 true 或 `'true'`（大小写/空白宽松），
 * 认不出的值**一律回落 false**（这是放宽可见工具面的开关，fail-closed）；
 * `maxGroups` 夹 1..8、`ttlTurns` 1..20、`ttlMinutes` 1..120，非数字/越界回落
 * 默认值（越界数字夹到边界，非有限数字回默认）。就地改并返回同一个对象。
 */
export function normalizeChatToolLoader(loader) {
    const box = loader && typeof loader === 'object' && !Array.isArray(loader) ? loader : {};
    const bool = (v, d) => {
        if (typeof v === 'boolean')
            return v;
        if (typeof v !== 'string')
            return d;
        const s = v.trim().toLowerCase();
        if (s === 'true')
            return true;
        if (s === 'false')
            return false;
        return d;
    };
    const int = (v, d, min, max) => {
        if (typeof v === 'boolean' || v === null || v === '' || typeof v === 'object')
            return d;
        const n = Number(v);
        if (!Number.isFinite(n))
            return d;
        return Math.min(max, Math.max(min, Math.round(n)));
    };
    box.enabled = bool(box.enabled, false);
    box.maxGroups = int(box.maxGroups, 3, 1, 8);
    box.ttlTurns = int(box.ttlTurns, 3, 1, 20);
    box.ttlMinutes = int(box.ttlMinutes, 5, 1, 120);
    return box;
}
/**
 * U64：`chat.groupTools` 的读盘 / 存盘兜底（默认关）。
 *
 * `pruneTo` 只裁键不裁值：手写 `"aggregate": "true"` / `1` / `'yes'` 会原样
 * 留在内存里，面板显示与实际注册对不上。这里统一归一：
 *   · `aggregate` / `legacyAlias` 只认布尔或 `'true'`/`'false'` 字符串（去空白、
 *     折大小写），其余一律回落 `false`（放宽可见工具面的开关，fail-closed）；
 *   · 缺省 / 非对象输入返回 `{aggregate:false, legacyAlias:false}`；
 *   · 幂等：连续调用结果不变。就地改并返回同一个对象。
 */
export function normalizeChatGroupTools(gt) {
    const box = gt && typeof gt === 'object' && !Array.isArray(gt) ? gt : {};
    const bool = (v, d) => {
        if (typeof v === 'boolean')
            return v;
        if (typeof v !== 'string')
            return d;
        const s = v.trim().toLowerCase();
        if (s === 'true')
            return true;
        if (s === 'false')
            return false;
        return d;
    };
    box.aggregate = bool(box.aggregate, false);
    box.legacyAlias = bool(box.legacyAlias, false);
    return box;
}
/**
 * U63：`chat.outboundDedup` 的读盘 / 存盘兜底。
 *
 * `pruneTo` 只裁键不裁值：手写 `"enabled": "true"` / `threshold: 9` / `windowSec: -1`
 * 会原样留在内存里，面板显示与实际行为对不上。这里统一归一：
 *   · `enabled` / `segmentDedupe`：只认布尔或 `'true'`/`'false'` 字符串，其余回落 false；
 *   · `threshold`：夹 0.2..0.9，非法/NaN 回落 0.45；
 *   · `windowSec`：0..3600（0 等价关），非法回落 600；
 *   · `minLen`：1..20，非法回落 8；
 *   · `maxCompare`：1..5，非法回落 3；
 *   · `maxChars`：200..4000，非法回落 2000。
 * 只返回合法字段（未知字段丢弃）。就地改并返回同一个对象。
 */
export function normalizeChatOutboundDedup(dd) {
    const box = dd && typeof dd === 'object' && !Array.isArray(dd) ? dd : {};
    const bool = (v, d) => {
        if (typeof v === 'boolean')
            return v;
        if (typeof v !== 'string')
            return d;
        const s = v.trim().toLowerCase();
        if (s === 'true')
            return true;
        if (s === 'false')
            return false;
        return d;
    };
    const int = (v, d, min, max) => {
        if (typeof v === 'boolean' || v === null || v === '' || typeof v === 'object')
            return d;
        const n = Number(v);
        if (!Number.isFinite(n))
            return d;
        return Math.min(max, Math.max(min, Math.round(n)));
    };
    box.enabled = bool(box.enabled, false);
    box.threshold = clampSimilarThreshold(box.threshold);
    box.windowSec = int(box.windowSec, 600, 0, 3600);
    box.minLen = int(box.minLen, 8, 1, 20);
    box.maxCompare = int(box.maxCompare, 3, 1, 5);
    box.maxChars = int(box.maxChars, 2000, 200, 4000);
    box.segmentDedupe = bool(box.segmentDedupe, false);
    return box;
}
/**
 * U63：合并 DEFAULTS 之前做旧键 `chat.dupSimilarity` 迁移并清理。
 *
 * 必须在 merge 前：`merge(DEFAULTS, saved)` 会把新键 `outboundDedup.enabled` 的
 * 默认值 false 补进去，之后就分不清「新键是用户显式写的」还是「DEFAULTS 补的」。
 *
 * 口径：
 *   · 旧键非 0 且 `outboundDedup.enabled` **未显式配置** → `enabled:true` +
 *     `threshold: clamp(旧值)`（其它新字段保留）；
 *   · 旧键 0 / 非法值 → 等价关（仍按新键默认/显式值）；
 *   · 新键 `enabled` 显式存在 → 新键优先，旧键忽略；
 *   · 无论哪种情况，旧键都从内存对象里删掉（DEFAULTS 也不再登记它，存盘时
 *     `pruneTo` 自动清掉旧键）。
 */
function normalizeDedupeBeforeMerge(box) {
    if (!box || typeof box !== 'object' || Array.isArray(box))
        return box;
    const chat = box.chat;
    if (!chat || typeof chat !== 'object' || Array.isArray(chat))
        return box;
    const hasLegacy = Object.prototype.hasOwnProperty.call(chat, 'dupSimilarity');
    const ddRaw = chat.outboundDedup;
    const dd = ddRaw && typeof ddRaw === 'object' && !Array.isArray(ddRaw) ? { ...ddRaw } : {};
    const explicitEnabled = ddRaw && typeof ddRaw === 'object' && !Array.isArray(ddRaw)
        && Object.prototype.hasOwnProperty.call(ddRaw, 'enabled');
    const legacyNum = Number(chat.dupSimilarity);
    const legacyOn = hasLegacy && Number.isFinite(legacyNum) && legacyNum > 0;
    const nextChat = { ...chat };
    delete nextChat.dupSimilarity;
    if (!explicitEnabled && legacyOn) {
        nextChat.outboundDedup = {
            ...dd,
            enabled: true,
            threshold: Math.min(SIMILAR_MAX_THRESHOLD, Math.max(SIMILAR_MIN_THRESHOLD, legacyNum)),
        };
    }
    else if (ddRaw !== undefined) {
        nextChat.outboundDedup = dd;
    }
    else {
        delete nextChat.outboundDedup;
    }
    return { ...box, chat: nextChat };
}
/**
 * U40 批 A：`persona.teach` 读盘/存盘归一化（与上方开关布尔归一同一口径：
 * 缺省/认不出的值按默认开，只有显式 `false` / `'false'` 才算关）。
 */
export function normalizePersonaTeach(persona) {
    const box = persona && typeof persona === 'object' && !Array.isArray(persona) ? persona : {};
    const teach = box.teach && typeof box.teach === 'object' && !Array.isArray(box.teach) ? box.teach : {};
    const bool = (v, d) => {
        if (typeof v === 'boolean')
            return v;
        if (typeof v !== 'string')
            return d;
        const s = v.trim().toLowerCase();
        if (s === 'false')
            return false;
        if (s === 'true')
            return true;
        return d;
    };
    teach.enabled = bool(teach.enabled, true);
    teach.confirmDestructive = bool(teach.confirmDestructive, true);
    box.teach = teach;
    return box;
}
/**
 * 009（002 ⑤-2）：`persona.switchNewSession` 的读盘 / 写盘归一化。
 * 默认关；只有布尔 `true` 或字符串 `'true'`（trim、忽略大小写）才算开，
 * 其余（`'false'` / 数字 / 缺键 / 非法）一律回落 `false`（默认关，旧行为不变）。
 */
export function normalizePersonaSwitchSession(persona) {
    const box = persona && typeof persona === 'object' && !Array.isArray(persona) ? persona : {};
    const bool = (v) => {
        if (typeof v === 'boolean')
            return v;
        if (typeof v !== 'string')
            return false;
        return v.trim().toLowerCase() === 'true';
    };
    box.switchNewSession = bool(box.switchNewSession);
    return box;
}
/**
 * U43 批 A：`stability` 的读盘/存盘归一化（`pruneTo` 只裁键不裁值）。
 *
 * `enabled` / `anchorAuto` 只有显式 `false` / `'false'` 才算关（默认开）；
 * `guard.mode` 只接受 `off` / `warn` / `clamp`，非法回落 `warn`；
 * 数值项越界/非数字回落默认。就地改并返回同一个 cfg 对象。
 */
export function normalizeStability(cfg) {
    const root = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
    const box = root.stability && typeof root.stability === 'object' && !Array.isArray(root.stability)
        ? root.stability
        : {};
    const bool = (v, d) => {
        if (typeof v === 'boolean')
            return v;
        if (typeof v !== 'string')
            return d;
        const s = v.trim().toLowerCase();
        if (s === 'false')
            return false;
        if (s === 'true')
            return true;
        return d;
    };
    const num = (v, d, min, max, int = false) => {
        const n = Number(v);
        if (!Number.isFinite(n))
            return d;
        const x = int ? Math.round(n) : n;
        return Math.min(max, Math.max(min, x));
    };
    box.enabled = bool(box.enabled, true);
    box.anchorAuto = bool(box.anchorAuto, true);
    const guard = box.guard && typeof box.guard === 'object' && !Array.isArray(box.guard)
        ? box.guard
        : {};
    const mode = String(guard.mode ?? '').trim().toLowerCase();
    guard.mode = ['off', 'warn', 'clamp'].includes(mode) ? mode : 'warn';
    guard.maxNewProfileSentencesPerDay = num(guard.maxNewProfileSentencesPerDay, 1, 0, 50, true);
    guard.minAutoAnchorSimilarity = num(guard.minAutoAnchorSimilarity, 0.35, 0, 1);
    guard.minAutoAnchorSimilarityPersona = num(guard.minAutoAnchorSimilarityPersona, 0.6, 0, 1);
    guard.warnChangedLinesPerDay = num(guard.warnChangedLinesPerDay, 8, 0, 1000, true);
    /**
     * U43 批 C：事实信念日净增守卫。`facts` 只认布尔/字符串 true/false，
     * 非法回落 false（默认关）；上限严格按 0..1 夹紧，空串/null/布尔/非数字回落 0.5。
     * 不复用上面的 `num`：`Number('')`/`Number(null)` 都是 0，会把「没填」误判成 0。
     */
    guard.facts = bool(guard.facts, false);
    const upRaw = guard.maxConfidenceUpPerDay;
    const upNum = typeof upRaw === 'boolean' || upRaw === null || upRaw === undefined
        || (typeof upRaw === 'string' && upRaw.trim() === '')
        ? NaN
        : Number(upRaw);
    guard.maxConfidenceUpPerDay = Number.isFinite(upNum)
        ? Math.min(1, Math.max(0, upNum))
        : 0.5;
    box.guard = guard;
    box.maxEvents = num(box.maxEvents, 500, 1, 5000, true);
    root.stability = box;
    return root;
}
export function normalizeScriptsCfg(scripts) {
    const box = scripts && typeof scripts === 'object' && !Array.isArray(scripts) ? scripts : { enabled: true };
    const v = box.enabled;
    if (typeof v === 'boolean')
        return box;
    if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        box.enabled = s === 'true' ? true : (s === 'false' ? false : true);
    }
    else if (typeof v === 'number') {
        box.enabled = v !== 0;
    }
    else {
        /** 缺字段 / null / 对象：默认开（主人 2026-12-11 定） */
        box.enabled = true;
    }
    return box;
}
/**
 * U12 批 2：快照保留策略的读盘/写盘归一化（`pruneTo` 只裁键不裁值）。
 * `keep` 必须是 ≥1 的整数（默认 10）；`maxBytes` 必须是 ≥0 的整数（0 = 不限）。
 */
export function normalizeBackupSnapshots(backup) {
    const box = backup && typeof backup === 'object' && !Array.isArray(backup) ? backup : {};
    const raw = box.snapshots && typeof box.snapshots === 'object' && !Array.isArray(box.snapshots)
        ? box.snapshots
        : {};
    const keepN = Number(raw.keep);
    const maxN = Number(raw.maxBytes);
    raw.keep = Number.isFinite(keepN) ? Math.min(1000, Math.max(1, Math.round(keepN))) : 10;
    raw.maxBytes = Number.isFinite(maxN) ? Math.max(0, Math.round(maxN)) : 0;
    box.snapshots = raw;
    return box;
}
/**
 * U14 入站图片缓存的读盘/写盘归一化（`pruneTo` 只裁键不裁值）。
 *
 * - `enabled`：默认开；布尔原样，字符串 `false`/`0`/`off` 归一为关，
 *   `true`/`1`/`on` 归一为开，其它认不出的值回默认开（与 `!== false` 同口径）；
 * - `maxMB` 夹逼 1–4096（默认 200）；`ttlHours` 夹逼 1–720（默认 24）；非法回默认。
 * 就地修改并返回同一个对象（非对象则新建一份返回）。
 */
export function normalizeMediaCache(mc) {
    const box = mc && typeof mc === 'object' && !Array.isArray(mc) ? mc : {};
    const bool = (v, d) => {
        if (typeof v === 'boolean')
            return v;
        if (typeof v !== 'string')
            return d;
        const s = v.trim().toLowerCase();
        if (s === 'false' || s === '0' || s === 'off')
            return false;
        if (s === 'true' || s === '1' || s === 'on')
            return true;
        return d;
    };
    const num = (v, d, lo, hi) => {
        if (v === null || v === undefined || typeof v === 'boolean')
            return d;
        if (typeof v === 'string' && !v.trim())
            return d;
        const n = Number(v);
        return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d;
    };
    box.enabled = bool(box.enabled, true);
    box.maxMB = num(box.maxMB, 200, 1, 4096);
    box.ttlHours = num(box.ttlHours, 24, 1, 720);
    return box;
}
/**
 * U67a：`roostHost.imageRefs` 读盘/写盘归一化（`pruneTo` 只裁键不裁值）。
 *
 * - `enabled`：默认开（零网络仅本机）；布尔原样，字符串 `false`/`0`/`off` 归一为关，
 *   `true`/`1`/`on` 归一为开，其它认不出的值回默认开（与 mediaCache 同口径，fail-safe 不误关）；
 * - `ttlDays` 夹逼 1–365（默认 30）；`maxEntries` 夹逼 100–10000（默认 2000）；非法/缺省回默认。
 * 就地修改并返回同一个对象（非对象则新建一份返回）。
 */
export function normalizeImageRefs(ir) {
    const box = ir && typeof ir === 'object' && !Array.isArray(ir) ? ir : {};
    const bool = (v, d) => {
        if (typeof v === 'boolean')
            return v;
        if (typeof v !== 'string')
            return d;
        const s = v.trim().toLowerCase();
        if (s === 'false' || s === '0' || s === 'off')
            return false;
        if (s === 'true' || s === '1' || s === 'on')
            return true;
        return d;
    };
    const num = (v, d, lo, hi) => {
        if (v === null || v === undefined || typeof v === 'boolean')
            return d;
        if (typeof v === 'string' && !v.trim())
            return d;
        const n = Number(v);
        return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d;
    };
    box.enabled = bool(box.enabled, true);
    box.ttlDays = num(box.ttlDays, 30, 1, 365);
    box.maxEntries = num(box.maxEntries, 2000, 100, 10000);
    return box;
}
/**
 * 007：`roostHost.visionModel` 读盘/写盘/公开配置归一化（`pruneTo` 只裁键不裁值）。
 *
 * - `provider` / `model` 只认字符串：去首尾空白、截断到 200 字（防异常输入）；
 * - 缺键 / 空串 / 只填了其中一项 → 视为未设置，归一成 `{ provider: '', model: '' }`；
 * - 返回新对象，不改入参（调用方直接赋值回 `cfg.roostHost.visionModel`）。
 */
export const VISION_MODEL_MAX_LEN = 200;
export function normalizeVisionModel(vm) {
    const box = vm && typeof vm === 'object' && !Array.isArray(vm) ? vm : {};
    const clip = (v) => (typeof v === 'string' ? v.trim().slice(0, VISION_MODEL_MAX_LEN) : '');
    const provider = clip(box.provider);
    const model = clip(box.model);
    return provider && model ? { provider, model } : { provider: '', model: '' };
}
/** U80：火山声音复刻资源白名单（1.0/2.0/1.0 并发版；复刻 ID 不含版本命名规律，不自动猜） */
export const VOLCANO_CUSTOM_RESOURCE_IDS = ['seed-icl-2.0', 'seed-icl-1.0', 'seed-icl-1.0-concurr'];
/**
 * U80：`tts.volcano` 自定义复刻两键的读盘 / 写盘归一化（`pruneTo` 只裁键不裁值）。
 *
 * - `customVoiceType`：字符串去空白、截断 120 字（空 = 用预置音色）；
 * - `customResourceId`：只认白名单，非法 / 空回默认 `seed-icl-2.0`。
 * 就地修改 `tts.volcano` 并返回同一个 `tts` 对象；`tts` 不是对象时原样返回。
 */
export function normalizeVolcanoVoice(tts) {
    if (!tts || typeof tts !== 'object' || Array.isArray(tts))
        return tts;
    const v = tts.volcano && typeof tts.volcano === 'object' && !Array.isArray(tts.volcano)
        ? tts.volcano : {};
    v.customVoiceType = String(v.customVoiceType ?? '').trim().slice(0, 120);
    const rid = String(v.customResourceId ?? '').trim();
    v.customResourceId = VOLCANO_CUSTOM_RESOURCE_IDS.includes(rid) ? rid : 'seed-icl-2.0';
    tts.volcano = v;
    return tts;
}
/**
 * U61：`security.approval` 段的读盘 / 写盘归一化（`pruneTo` 只裁键不裁值）。
 *
 * 布尔值折成真布尔（认 `'true'`/`'false'`，其余回默认），数值夹取到合法范围
 * （ttlMs 30s–1h、上限 1–16 / 1–64），非法回默认。就地修改 `security` 并返回它。
 */
export function normalizeSecurityApproval(security) {
    if (!security || typeof security !== 'object' || Array.isArray(security))
        return security;
    security.approval = approvalSettingsOf({ security });
    return security;
}
/**
 * 009（002 ⑥-1）：`security.adminFileConfirm` 的读盘 / 写盘归一化（`pruneTo` 只裁键不裁值）。
 *
 * - `enabled`：默认关；只有布尔 `true` 或字符串 `'true'`（trim、忽略大小写）才算开，
 *   其余（`'false'` / `1` / 缺键 / 非法）一律回落 `false`（fail-closed，不误开）；
 * - `tools`：可选追加工具名数组，只收 trim 后的合法名字符（`[a-z][a-z0-9_.-]{0,63}`，折小写）、
 *   去重、截断 32 个；非数组 / 非法项静默丢弃。就地改 `security` 并返回它。
 */
export function normalizeAdminFileConfirm(security) {
    if (!security || typeof security !== 'object' || Array.isArray(security))
        return security;
    const raw = security.adminFileConfirm;
    const box = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const bool = (v) => {
        if (typeof v === 'boolean')
            return v;
        if (typeof v !== 'string')
            return false;
        return v.trim().toLowerCase() === 'true';
    };
    box.enabled = bool(box.enabled);
    const out = [];
    for (const x of Array.isArray(box.tools) ? box.tools : []) {
        if (typeof x !== 'string')
            continue;
        const n = x.trim().toLowerCase();
        if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(n) || out.includes(n))
            continue;
        out.push(n);
        if (out.length >= 32)
            break;
    }
    box.tools = out;
    security.adminFileConfirm = box;
    return security;
}
/**
 * U68（任务 190）：`extensions.resourceScope` 段的读盘 / 写盘归一化。
 *
 * `pruneTo` 只裁键不裁值：手写 `"enabled": "false"` 字符串、越界毫秒数都会
 * 原样留在内存里。这里统一收成合法值，非法 / 缺失回落默认（默认开启）。
 * 就地修改并返回归一化后的段对象（非对象则新建一份返回）。
 */
export function normalizeResourceScope(raw) {
    const box = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const bool = (v, d) => {
        if (typeof v === 'boolean')
            return v;
        if (typeof v !== 'string')
            return d;
        const s = v.trim().toLowerCase();
        if (s === 'true' || s === '1' || s === 'on')
            return true;
        if (s === 'false' || s === '0' || s === 'off')
            return false;
        return d;
    };
    const num = (v, d, lo, hi) => {
        if (v === null || v === undefined || typeof v === 'boolean')
            return d;
        if (typeof v === 'string' && !v.trim())
            return d;
        const n = Number(v);
        return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d;
    };
    box.enabled = bool(box.enabled, true);
    box.killGraceMs = num(box.killGraceMs, 2000, 0, 60000);
    box.disposeTimeoutMs = num(box.disposeTimeoutMs, 1500, 10, 60000);
    box.httpDefaultTimeoutMs = num(box.httpDefaultTimeoutMs, 30000, 10, 600000);
    box.keepTempOnUninstall = bool(box.keepTempOnUninstall, false);
    return box;
}
/**
 * 扩展配置里三个开发开关的**读盘 / 写盘兜底**（B2 · 104 子方案 §4.2）。
 *
 * `pruneTo` 只裁键不裁值：手写 `"devMode": "false"` 时字符串不等于 `false`，
 * 门禁按 `!== true` 判还能挡住，但 `"true"` 字符串会被当成关（面板开了却没生效）。
 * 这里统一折成布尔：`'true'` / `'false'`（去空白、忽略大小写）收敛，认不出的
 * 值一律回落默认 `false`（fail-closed：开发模式不能靠手滑的值打开）。
 */
export function normalizeExtensionsCfg(extensions) {
    const box = extensions && typeof extensions === 'object' && !Array.isArray(extensions) ? extensions : {};
    const bool = (v) => {
        if (typeof v === 'boolean')
            return v;
        if (typeof v !== 'string')
            return false;
        const s = v.trim().toLowerCase();
        if (s === 'true')
            return true;
        if (s === 'false')
            return false;
        return false;
    };
    box.devMode = bool(box.devMode);
    box.toolDebug = bool(box.toolDebug);
    box.toolDebugAllowRun = bool(box.toolDebugAllowRun);
    /** U68：扩展资源作用域段（默认开启；字符串布尔 / 越界数值归一，缺段补默认） */
    box.resourceScope = normalizeResourceScope(box.resourceScope);
    return box;
}
/**
 * 166 B1：合并 DEFAULTS 之前先对 `chat.subagent` 做旧键迁移与归一化。
 *
 * 为什么必须放在 merge 前：`merge(DEFAULTS, saved)` 会把新键 `reviewTimeoutSec`
 * 的默认值 120 补进对象，之后 `normalizeChatSubagent()` 再也分不清「新键是用户
 * 写的」还是「DEFAULTS 补的」；旧盘上的 `timeoutSec` 就无法迁移（新键优先）。
 * 仅当 `chat.subagent` 存在时替换为归一化后的新对象；不触碰其它配置段。
 */
function normalizeSubagentBeforeMerge(box) {
    if (!box || typeof box !== 'object' || Array.isArray(box))
        return box;
    if (!box.chat || typeof box.chat !== 'object' || Array.isArray(box.chat))
        return box;
    if (box.chat.subagent === undefined)
        return box;
    return {
        ...box,
        chat: { ...box.chat, subagent: normalizeChatSubagent(box.chat.subagent) },
    };
}
export function loadConfig() {
    /**
     * 读配置要重试。
     *
     * Windows 上杀毒 / 备份 / 同步盘会在文件被短暂占用时抛 `EBUSY` / `EPERM`，
     * 断电或进程被杀会留下 0 字节或写了一半的文件——这几种几十毫秒内就自愈。
     * 而「一次失败就回落默认值」的后果是**灾难性的**：这里返回全默认，上层
     * `patchConfig` 一写盘就固化了，用户只是重启了一次，配置却永久变默认。
     *
     * 三次都读不出来时**先把坏文件挪走再回落**：留着那份「坏但还能手工救」的
     * 内容，比直接覆盖掉强。新装（ENOENT）是正常情况，不重试、也不备份。
     */
    let saved = {};
    for (let i = 0; i < 3; i++) {
        try {
            const text = readFileSync(FILE(), 'utf8');
            if (!text.trim())
                throw Object.assign(new Error('配置文件是空的'), { code: 'EMPTYFILE' });
            saved = JSON.parse(text);
            break;
        }
        catch (e) {
            if (e?.code === 'ENOENT')
                break;
            if (i === 2) {
                try {
                    const bak = `${FILE()}.bad-${Date.now()}`;
                    renameSync(FILE(), bak);
                    console.warn(`[roost] 配置读不出来（${e?.code || e?.message}），已备份到 ${bak}，本次按默认值启动`);
                }
                catch { /* 备份也失败就认了，至少别把启动卡死 */ }
                saved = {};
            }
            else {
                sleepSync(30);
            }
        }
    }
    migrateTtsSpeed(saved);
    migrateRetentionMode(saved);
    migrateChannel(saved);
    saved = normalizeSubagentBeforeMerge(saved);
    /** 028：接话配置旧键迁移 + 新形状归一（必须在 merge(DEFAULTS, saved) 之前） */
    saved = normalizeDecideBeforeMerge(saved);
    /** U63：旧键 chat.dupSimilarity 迁移（非 0 且未显式配新 enabled → 开+阈值），并清旧键 */
    saved = normalizeDedupeBeforeMerge(saved);
    const cfg = upgradeOldDefaults(merge(structuredClone(DEFAULTS), saved));
    normalizeDecideSection(cfg);
    normalizeChatCommandsCfg(cfg.commands);
    /** 自定义情绪项：读盘兜底（面板存过、手改过都要过一遍） */
    normalizeMoodEmotions(cfg.mood);
    /** 好感度（043）：`enabled: "false"` 这种手写值也要真的算关（读盘/写盘同一口径） */
    normalizeAffinity(cfg.affinity);
    /**
     * 小闹钟/追问四键的**读盘兜底**（对齐 aurabot core/config.js:738-740）。
     * pruneTo 只裁键不裁值：没有这层，config.json 里写 reminderLimit=100 就真允许
     * 100 条闹钟，写字符串 'false' 会让 `=== true` 判成关——面板看着对、行为不对。
     * 放在 loadConfig 出口，patchConfig / 手写文件 / API 三条路都覆盖。
     */
    if (cfg.speakUp) {
        const su = cfg.speakUp;
        const bool = (v, d) => {
            if (typeof v === 'boolean')
                return v;
            /**
             * 字符串要**先去空白、再折大小写**：面板用 `isOff()` 判 `' FALSE '` 为关，
             * 这里若只认全小写的 `'false'`，同一个值会得到「面板关、实际开」——
             * 正是这一批要消灭的那种分裂。认不出的值仍回退到各自的默认值。
             */
            if (typeof v !== 'string')
                return d;
            const s = v.trim().toLowerCase();
            if (s === 'false')
                return false;
            if (s === 'true')
                return true;
            return d;
        };
        const num = (v, d, min, max) => {
            const n = Number(v);
            return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : d;
        };
        su.reminderEnabled = bool(su.reminderEnabled, true);
        su.reminderRetry = bool(su.reminderRetry, true);
        su.nudge = bool(su.nudge, true);
        su.reminderLimit = num(su.reminderLimit, 5, 1, 10);
        /**
         * `enabled` 必须是这一批里**第一个**被归一化的，别漏（2026-12-02 补）。
         *
         * 它过去不在这张单子里，于是小闹钟 / nudge 都被归一化了、总开关没有：
         * 手写成 `"false"` 时，调度器 `speakup.js` 用 `!cfg.enabled` 判成**开**，
         * 面板用 `isOff()` 判成**关**，两边永远不会对上。
         *
         * 兜底值取 `false`，与 `DEFAULTS.speakUp.enabled` 一致（默认关）。
         * **不能写 `true`**：`bool()` 的第二个参数是「认不出的值」的兜底，
         * 传 `true` 会把 `1` / `'yes'` 这类也 fail-open 成开，正好反了。
         */
        su.enabled = bool(su.enabled, false);
    }
    /**
     * 长程任务：读盘也归一化。`pruneTo` 只裁键不裁值，手改 `idleSec: 99999`
     * 会原样留在内存里；不归一化的话面板显示 99999、运行时按 3600，对不上。
     */
    cfg.chat.longTask = longTaskSettings(cfg.chat?.longTask);
    /** U34 批 2：新消息打断开关的读盘兜底（默认开；`"false"` 字符串也要判成关） */
    cfg.chat.interrupt = normalizeChatInterrupt(cfg.chat?.interrupt);
    /** F1 批 1：子智能体委派配置读盘兜底（默认关；缺键归一出默认、不触发写盘） */
    cfg.chat.subagent = normalizeChatSubagent(cfg.chat?.subagent);
    /** 167 B1：工具定义折叠配置读盘兜底（默认关；字符串/越界值归一） */
    cfg.chat.toolLoader = normalizeChatToolLoader(cfg.chat?.toolLoader);
    /** U64：群管工具聚合配置读盘兜底（默认关；布尔 fail-closed、缺省/非法回默认） */
    cfg.chat.groupTools = normalizeChatGroupTools(cfg.chat?.groupTools);
    /** U63：出站去重配置读盘兜底（默认关；阈值夹 0.2..0.9、窗口/长度/条数夹取） */
    cfg.chat.outboundDedup = normalizeChatOutboundDedup(cfg.chat?.outboundDedup);
    /** U80：火山自定义复刻音色两键归一（截断 / 白名单；缺键回默认） */
    normalizeVolcanoVoice(cfg.tts);
    /** U61：敏感操作授权中继配置读盘兜底（缺键归一出默认、布尔/数值夹取） */
    normalizeSecurityApproval(cfg.security);
    /** 009：管理员文件逐次确认开关/追加工具名归一化（默认关，fail-closed） */
    normalizeAdminFileConfirm(cfg.security);
    /** 030：群印象开关/上限的读盘兜底（默认开；字符串/越界值统一成合法值） */
    normalizeChatImpression(cfg.memory);
    /** 169 B2：记忆整理（memory.review）读盘兜底（缺键归一出默认、夹紧越界值） */
    normalizeMemoryReview(cfg.memory);
    /** U42：导入脱敏开关的读盘/写盘兜底（默认开；仅显式 false 关） */
    normalizeMemoryImportMask(cfg.memory);
    /** 032：脚本总开关的读盘兜底（默认开；`"false"` 字符串也要判成关） */
    normalizeScriptsCfg(cfg.scripts);
    /** B2：扩展开发开关（devMode / toolDebug / toolDebugAllowRun）读盘兜底，默认全关 */
    normalizeExtensionsCfg(cfg.extensions);
    /** 014：旧 `review` 键仅在内存中忽略（不报错、不暴露给运行时），loadConfig 不回写删盘上键 */
    delete cfg.review;
    /** U40 批 A：人格现场教学开关的读盘兜底（`"false"` 字符串也要判成关） */
    normalizePersonaTeach(cfg.persona);
    /** 009：换人格新开会话开关归一化（默认关） */
    normalizePersonaSwitchSession(cfg.persona);
    /** U43 批 A：人格稳定度配置读盘兜底（缺省归一出默认，不触发写盘） */
    normalizeStability(cfg);
    /** U12 批 2：快照保留策略（keep/maxBytes）读盘兜底 */
    normalizeBackupSnapshots(cfg.backup);
    /** U14：入站图片缓存配置读盘/存盘归一化（字符串布尔、夹逼范围） */
    if (cfg.roostHost)
        cfg.roostHost.mediaCache = normalizeMediaCache(cfg.roostHost.mediaCache);
    /** U67a：图片引用索引配置读盘兜底（字符串布尔、夹逼范围、非法回默认） */
    if (cfg.roostHost)
        cfg.roostHost.imageRefs = normalizeImageRefs(cfg.roostHost.imageRefs);
    /** 007：看图模型（trim / 截断；缺键、半配置归成未设置，老行为不变） */
    if (cfg.roostHost)
        cfg.roostHost.visionModel = normalizeVisionModel(cfg.roostHost.visionModel);
    /** F2 B0：后台任务配置读盘兜底（缺键归一出默认、不写盘；手改脏值归一） */
    cfg.background = backgroundSettings(cfg.background);
    return cfg;
}
/**
 * 按 DEFAULTS 的形状裁剪：DEFAULTS 里没有的键一律丢掉。
 *
 * 为什么需要：`merge` 只对**对象值**递归合并，key 本身照样写进去——所以
 * `merge(DEFAULTS, { tokenSet: true })` 反而会把 `tokenSet` 加上。展示字段
 * 和用户手写的错键都得靠这一步挡掉。
 *
 * 两条特殊规则：
 *   · **空对象当开放字典**（`persona.byChat` 的键是群 openid，形状不可知）→ 整份保留
 *   · **数组整体保留**（元素类型不可知，只校验它确实是数组）
 */
function pruneTo(shape, value) {
    if (Array.isArray(shape))
        return Array.isArray(value) ? value : structuredClone(shape);
    if (shape && typeof shape === 'object') {
        if (!value || typeof value !== 'object' || Array.isArray(value))
            return structuredClone(shape);
        const keys = Object.keys(shape);
        if (keys.length === 0)
            return value;
        const out = {};
        for (const k of keys)
            out[k] = pruneTo(shape[k], value[k]);
        return out;
    }
    return value === undefined ? shape : value;
}
const SECRET_MASK = '******';
const SECRET_PATHS = [
    ['server', 'token'],
    ['roostHost', 'token'],
    ['memory', 'embedding', 'apiKey'],
    ['tts', 'apiKey'],
    ['tts', 'gptSovits', 'apiKey'],
    ['tts', 'mimo', 'apiKey'],
    /** 新声音来源的凭证：不列进来的话 GET /v1/config 会把明文 Key 回给任意扩展 */
    ['tts', 'volcano', 'apiKey'],
    ['tts', 'breeze', 'key'],
    ['tts', 'minimax', 'apiKey'],
    ['tts', 'fishApiKey'],
    /**
     * 备份的远端凭据（2026-11 补）。
     *
     * 漏掉的后果不是「面板上看得见」，是**默认权限的扩展也能看见**：
     * `GET /v1/config` 只要 `state:read`（默认 scope、安装时无需确认），
     * 返回体走 `publicConfig()` —— 不加进这份名单，Gitee PAT、WebDAV 密码、
     * 备份口令三份明文原样回给任何装上的扩展。
     */
    ['backup', 'remote', 'gitee', 'token'],
    ['backup', 'remote', 'webdav', 'pass'],
    ['backup', 'remote', 'passphrase'],
];
function valueAt(root, path) {
    return path.reduce((value, key) => value && typeof value === 'object' ? value[key] : undefined, root);
}
/**
 * 密钥的「身份键」：承载这把密钥的**目标**。
 *
 * 为什么需要它：`restoreMaskedSecrets` 只认「值是 `******`」，不认「目标换没换」。
 * 于是「面板上把 TTS 接口地址改成另一家、Key 那栏不动就保存」这条最常见的
 * 换服务商路径，会把**上一家的真 Key** 填进去发给新端点 —— 用户看到鉴权失败，
 * 反复重填反复失败，而旧凭据已经泄露给了第三方。
 *
 * 表只列「同一密钥路径下可能指向不同服务商」的字段：
 * 换 `provider` 时密钥路径本来就不同（`tts.apiKey` vs `tts.minimax.apiKey`），
 * 天然不会串，不需要额外拦。
 */
const SECRET_IDENTITY = [
    /** `on`：普通标识，逐字比较；`urls`：服务地址，只比主机（见 normTarget） */
    { secret: ['tts', 'apiKey'], on: [['tts', 'provider']], urls: [['tts', 'baseUrl']] },
    { secret: ['tts', 'gptSovits', 'apiKey'], on: [], urls: [['tts', 'gptSovits', 'baseUrl']] },
    { secret: ['tts', 'mimo', 'apiKey'], on: [], urls: [['tts', 'mimo', 'baseUrl']] },
    { secret: ['tts', 'minimax', 'apiKey'], on: [], urls: [['tts', 'minimax', 'baseUrl']] },
    { secret: ['tts', 'breeze', 'key'], on: [['tts', 'breeze', 'mode']], urls: [['tts', 'breeze', 'url']] },
    /** 豆包 / Fish 是固定端点，没有可换的目标，列出来只为让「哪些密钥有身份键」一目了然 */
    { secret: ['tts', 'volcano', 'apiKey'], on: [], urls: [] },
    { secret: ['tts', 'fishApiKey'], on: [], urls: [] },
    { secret: ['memory', 'embedding', 'apiKey'], on: [['memory', 'embedding', 'model']], urls: [['memory', 'embedding', 'baseUrl']] },
    { secret: ['backup', 'remote', 'gitee', 'token'], on: [['backup', 'remote', 'gitee', 'owner'], ['backup', 'remote', 'gitee', 'repo']], urls: [] },
    /**
     * WebDAV **整个地址**都算身份：同一个服务商的 `/dav/张三` 与 `/dav/李四`
     * 是两个账号，口令不能通用。所以放 `on` 而不是 `urls`。
     */
    { secret: ['backup', 'remote', 'webdav', 'pass'], on: [['backup', 'remote', 'webdav', 'url'], ['backup', 'remote', 'webdav', 'user']], urls: [] },
    /** 加密口令与目标无关：换仓库照样能用同一句口令解旧备份 */
    { secret: ['backup', 'remote', 'passphrase'], on: [], urls: [] },
];
/**
 * 比较「目标」前先归一化。
 *
 * - 普通标识：折大小写、去尾斜杠后逐字比。
 * - 服务地址（`urls`）：**只比主机 + 端口**。
 *
 * 为什么地址不比全路径：同一台服务上换路径（`/v1` → `/v1/audio/speech`、
 * 网关换渠道、加个 `/compatible-mode`）时 Key 通常仍然有效，而清掉它的后果是
 * 用户的语音/记忆**当场断掉**，还得回去翻当初那串 Key。真正需要重填的是
 * 「换了一台服务」，那一定换主机。
 *
 * 也不比协议：`http://` 改 `https://` 是同一个服务升了加密，Key 照旧可用。
 *
 * 反过来的风险（同主机不同渠道、口令其实不同）是可恢复的：请求会带回
 * 明确的鉴权失败，面板的「服务状态」会把原因和时间显示出来（见 UX-10）。
 */
function normTarget(v, kind = 'label') {
    if (typeof v !== 'string')
        return v;
    const s = v.trim().replace(/\/+$/, '');
    if (kind !== 'url')
        return s.toLowerCase();
    try {
        return new URL(s).host.toLowerCase();
    }
    catch {
        /** 不是合法 URL（内网名、`${host}` 占位）→ 退回逐字比，宁可多清一次 */
        return s.toLowerCase();
    }
}
/**
 * 哪些密钥「因为目标变了」不能再用。
 *
 * @param {object} next 提交的配置（可能只是 patch，缺的键视为不改）
 * @param {object} stored 磁盘上的旧配置
 * @returns {string[]} 密钥路径（点分），供保存接口回给面板提示重填
 */
export function invalidatedSecrets(next, stored) {
    const src = next && typeof next === 'object' ? next : {};
    const old = stored && typeof stored === 'object' ? stored : {};
    const out = [];
    for (const row of SECRET_IDENTITY) {
        if (valueAt(src, row.secret) !== SECRET_MASK)
            continue;
        const guards = [
            ...(row.on || []).map((p) => [p, 'label']),
            ...(row.urls || []).map((p) => [p, 'url']),
        ];
        for (const [guard, kind] of guards) {
            const a = valueAt(src, guard);
            /**
             * patch 里没有这一项 = 用户没动它，**不能**当成「目标被清空」。
             * （面板的 TTS 表单每次都提交整份 `tts`，所以正常路径不会走到这里。）
             */
            if (a === undefined)
                continue;
            const b = valueAt(old, guard);
            if (b === undefined)
                continue; // 老配置没写过 → 没得比
            if (normTarget(a, kind) !== normTarget(b, kind)) {
                out.push(row.secret.join('.'));
                break;
            }
        }
    }
    return out;
}
/**
 * E7：把配置里已知的密钥交给日志脱敏器（`redact.js` 的 `setSecretProvider`）。
 * 和上面的 `SECRET_PATHS` **共用一份名单**，别在别处再抄一遍路径；
 * 掩码值（`******`）和空串不算密钥。
 */
export function collectSecrets(cfg) {
    const out = [];
    for (const p of SECRET_PATHS) {
        const v = valueAt(cfg || {}, p);
        if (typeof v === 'string' && v && v !== SECRET_MASK)
            out.push(v);
    }
    return out;
}
function putAt(root, path, value) {
    let node = root;
    for (const key of path.slice(0, -1)) {
        if (!node[key] || typeof node[key] !== 'object' || Array.isArray(node[key]))
            node[key] = {};
        node = node[key];
    }
    node[path.at(-1)] = value;
}
/**
 * Masked values in a config-editor submission mean "keep existing", not a new secret.
 *
 * 导出是为了给**非保存**的提交路径复用：`/tts/preview` 收到的是面板草稿
 * （密钥已按 `publicConfig()` 打成 `******`），不还原就会把掩码当真实 Key
 * 发给上游，面板上显示「鉴权失败」—— 用户只会以为 Key 被弄丢了。
 */
export function restoreMaskedSecrets(next, stored) {
    const out = structuredClone(next && typeof next === 'object' ? next : {});
    /**
     * 目标换了的密钥不还原，直接清空 —— 让用户重填，而不是把上一家的 Key
     * 发到新端点上（那既失败又泄密）。面板会拿 `invalidatedSecrets()` 的
     * 结果提示「请重新填写」。
     */
    const dead = new Set(invalidatedSecrets(out, stored));
    for (const path of SECRET_PATHS) {
        if (valueAt(out, path) !== SECRET_MASK)
            continue;
        if (dead.has(path.join('.'))) {
            putAt(out, path, '');
            continue;
        }
        const previous = valueAt(stored, path);
        putAt(out, path, typeof previous === 'string' ? previous : '');
    }
    return out;
}
/**
 * 密钥路径上只允许字符串。
 *
 * 上面那个回填只认**恰好等于 `******` 的字符串**——如果配置编辑器提交的是
 * `{"apiKey": ["******"]}`（数组、对象），它既不会被回填、也不会被拦，
 * 会原样写进磁盘，之后每次读配置都拿到一个非字符串的"密钥"，
 * 发请求时拼出 `Bearer ******,******` 这种鬼东西（2026-11-03 审查发现）。
 * 这里统一拍平：数组 / 对象一律当"没设置"。
 *
 * **数字和布尔要保留**（`String(v)`）：备份口令常被写成 `123456`（纯数字），
 * 以前 `backup-remote.js` 自己 `String()` 一下就能用；一律清空的话，
 * 用户保存一次配置就变成「passphrase 没配」，推备份直接失败。
 */
function coerceSecrets(cfg) {
    for (const path of SECRET_PATHS) {
        const v = valueAt(cfg, path);
        if (v === undefined || typeof v === 'string')
            continue;
        const scalar = typeof v === 'number' || typeof v === 'boolean';
        putAt(cfg, path, scalar ? String(v) : '');
    }
    return cfg;
}
function maskSecrets(value) {
    const out = structuredClone(value);
    for (const path of SECRET_PATHS) {
        const secret = valueAt(out, path);
        if (typeof secret === 'string' && secret)
            putAt(out, path, SECRET_MASK);
    }
    return out;
}
export function saveConfig(next) {
    /**
     * 基线用 **DEFAULTS**，不用 `loadConfig()`。
     *
     * 面板的「配置全文」允许直接编辑 JSON，用户删掉一个字段就是想让它没了。
     * 但以前基线是磁盘上的旧配置，而 `merge` 只遍历用户提交的 key —— 删掉的字段
     * 会从旧配置里原样补回来，**删除操作静默失效**（实测：删 `memory.injectCount`
     * 和整个 `workspace` 段，保存后都还在）。
     *
     * 换成 DEFAULTS 做基线后：删掉 = 回落到默认值，既尊重删除动作，又保证结构完整
     * （不会出现 `cfg.xxx` 是 undefined）。
     *
     * 再用 `pruneTo` 裁一遍，把 DEFAULTS 之外的键（展示字段 `tokenSet`、手写错键）
     * 挡在磁盘外面。
     *
     * 前提是 DEFAULTS 覆盖所有合法字段。已核对真实配置：除了 `tokenSet`，
     * 没有任何 DEFAULTS 之外的路径。
     */
    const safeNext = normalizeDecideBeforeMerge(normalizeDedupeBeforeMerge(normalizeSubagentBeforeMerge(restoreMaskedSecrets(next, readRawConfig() || {}))));
    const merged = merge(structuredClone(DEFAULTS), safeNext);
    const cfg = coerceSecrets(pruneTo(DEFAULTS, merged));
    /** 存盘也归一化：非法值不落盘，面板下次读到的就是运行时的真实值 */
    cfg.chat.longTask = longTaskSettings(cfg.chat?.longTask);
    /** U34 批 2：存盘也归一化，别把 `"false"` 字符串写进磁盘（与 loadConfig 同一口径） */
    cfg.chat.interrupt = normalizeChatInterrupt(cfg.chat?.interrupt);
    /** F1 批 1：存盘也归一化子智能体委派配置（手改字符串/越界值不落盘） */
    cfg.chat.subagent = normalizeChatSubagent(cfg.chat?.subagent);
    /** 167 B1：存盘也归一化工具折叠配置（与 loadConfig 出口同一口径） */
    cfg.chat.toolLoader = normalizeChatToolLoader(cfg.chat?.toolLoader);
    /** U64：存盘也归一化群管工具聚合配置（与 loadConfig 出口同一口径） */
    cfg.chat.groupTools = normalizeChatGroupTools(cfg.chat?.groupTools);
    /** U63：存盘也归一化出站去重配置（与 loadConfig 出口同一口径；旧键已从 DEFAULTS 移除，pruneTo 清掉） */
    cfg.chat.outboundDedup = normalizeChatOutboundDedup(cfg.chat?.outboundDedup);
    /** U80：存盘也归一化火山自定义复刻音色（与 loadConfig 出口同一口径） */
    normalizeVolcanoVoice(cfg.tts);
    /** U61：存盘也归一化敏感操作授权中继配置（与 loadConfig 出口同一口径） */
    normalizeSecurityApproval(cfg.security);
    /** 009：管理员文件逐次确认开关/追加工具名归一化（默认关，fail-closed） */
    normalizeAdminFileConfirm(cfg.security);
    /** 030：存盘也归一化，非法值不落盘（与 loadConfig 出口同一口径） */
    normalizeChatImpression(cfg.memory);
    /** 169 B2：存盘也归一化 memory.review（与 loadConfig 出口同一口径） */
    normalizeMemoryReview(cfg.memory);
    /** U42：存盘也归一化导入脱敏开关（与 loadConfig 出口同一口径） */
    normalizeMemoryImportMask(cfg.memory);
    /** 032：存盘也归一化，别把 `"false"` 字符串写进磁盘（与 loadConfig 同一口径） */
    normalizeScriptsCfg(cfg.scripts);
    /** B2：存盘也归一化扩展开发开关（与 loadConfig 同一口径） */
    normalizeExtensionsCfg(cfg.extensions);
    normalizeDecideSection(cfg);
    normalizeChatCommandsCfg(cfg.commands);
    /** 自定义情绪项：读盘兜底（面板存过、手改过都要过一遍） */
    normalizeMoodEmotions(cfg.mood);
    /** 好感度（043）：`enabled: "false"` 这种手写值也要真的算关（读盘/写盘同一口径） */
    normalizeAffinity(cfg.affinity);
    /** U40 批 A：存盘也归一化 persona.teach（与 loadConfig 出口同一口径） */
    normalizePersonaTeach(cfg.persona);
    /** 009：换人格新开会话开关归一化（默认关） */
    normalizePersonaSwitchSession(cfg.persona);
    /** U43 批 A：存盘也归一化 stability（与 loadConfig 出口同一口径） */
    normalizeStability(cfg);
    /** U12 批 2：存盘也归一化快照保留策略（与 loadConfig 出口同一口径） */
    normalizeBackupSnapshots(cfg.backup);
    /** U14：入站图片缓存配置读盘/存盘归一化（字符串布尔、夹逼范围） */
    if (cfg.roostHost)
        cfg.roostHost.mediaCache = normalizeMediaCache(cfg.roostHost.mediaCache);
    /** U67a：图片引用索引配置存盘归一化（与 loadConfig 同一口径） */
    if (cfg.roostHost)
        cfg.roostHost.imageRefs = normalizeImageRefs(cfg.roostHost.imageRefs);
    /** 007：看图模型存盘归一化（与 loadConfig 同一口径） */
    if (cfg.roostHost)
        cfg.roostHost.visionModel = normalizeVisionModel(cfg.roostHost.visionModel);
    /** F2 B0：后台任务配置存盘归一化（与 loadConfig 同一口径） */
    cfg.background = backgroundSettings(cfg.background);
    writeFileAtomic(FILE(), JSON.stringify(cfg, null, 2), { mode: 0o600 });
    /**
     * 权限收紧：这份文件里有 `roostHost.token`、`server.token`、几个 apiKey。
     *
     * 不收紧的话 Unix 上默认 0644 —— **同机其他用户能直接读到 token**。
     * Windows 上 chmod 基本是 no-op（靠目录 ACL），所以失败一律吞：
     * 「保存成功」比「权限没设上去」重要，不能因为后者把前者搞挂。
     */
    try {
        chmodSync(FILE(), 0o600);
    }
    catch {
        /* Windows / 只读挂载 / 权限不足：忽略，配置已经写下去了 */
    }
    return cfg;
}
/**
 * 改一个键，其它不动。
 *
 * 为什么必须有它
 * --------------
 * `saveConfig(next)` 的基线是 **DEFAULTS**，而 `merge` 只遍历 `next` 里的键
 * （见上面两处注释）。也就是说：**提交一个局部 patch，其它段全部回落到默认值**。
 *
 * 实测（临时数据目录）：先存 `{server:{token:'REAL', port:4321}}`，
 * 再存 `{memory:{offChats:['g1']}}` → 磁盘上 `token` 变成空串、`port` 变成 17321。
 * 也就是说「静音一个会话」会把 QQ 的 token 和端口一起重置。
 *
 * 所以约定：
 *   · **整份替换**（面板「配置全文」）用 `saveConfig` —— 删字段才会真的删掉；
 *   · **改一个键**（快捷操作、`/personas/use`、关键词配置）用 `patchConfig`。
 *
 * 实现上以**当前磁盘配置**为基线合并，再交给 `saveConfig` 走一遍 DEFAULTS 裁剪，
 * 这样既有「其它段不动」，又保住「结构完整、DEFAULTS 之外的键进不来」。
 */
export function patchConfig(patch) {
    return saveConfig(merge(loadConfig(), patch));
}
/** 给面板看：密钥打码 */
export function publicConfig(cfg) {
    /**
     * 先按 DEFAULTS 裁一遍，再统一遮住所有密钥路径。
     *
     * 不额外加 tokenSet / apiKeySet 字段：空串表示未设置，****** 表示已经设置。
     * `saveConfig` 会把这些掩码回填成磁盘中的原值；显式提交空串仍能清除密钥。
     */
    const out = pruneTo(DEFAULTS, cfg);
    /** U64：群管工具聚合配置也走一遍归一（pruneTo 只裁键不裁值） */
    if (out?.chat)
        out.chat.groupTools = normalizeChatGroupTools(out.chat.groupTools);
    /** 007：看图模型公开配置同样归一（trim / 截断 / 半配置归成未设置） */
    if (out?.roostHost)
        out.roostHost.visionModel = normalizeVisionModel(out.roostHost.visionModel);
    return maskSecrets(out);
}
