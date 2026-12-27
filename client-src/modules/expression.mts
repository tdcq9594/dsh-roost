import { h } from './runtime.mjs'
import { Sec } from './controls.mjs'
import { FeatureGroup } from './features.mjs'
import { TtsCard } from './voice.mjs'
import { AsrCard } from './media-pool.mjs'
import { ChatMediaCard, StickerDirsCard } from './chat-media.mjs'
import { GalleryPage } from './gallery.mjs'

function ExpressTab({ config, stickers, saveCfg, toast, reload, part = 'all',
  feat, reloadCaps, quick, busy }) {
  return h('div', null,
    /**
     * 2026-11-26：`voice`（语音条总开关）从权限页搬来。
     *
     * 只挂在 `part === 'voice'` 的语音页上：图库页（`part === 'sticker'`）
     * 有自己的「启用表情包」开关，语音条不该出现在那儿。
     * 用**无编号**分节，避免打乱下面 TtsCard / AsrCard 的 01/02 编号。
     */
    part === 'voice'
      ? h(Sec, { title: '语音条总开关' },
          h(FeatureGroup, { feat, quick, toast, reload: reloadCaps, busy, ids: ['voice'] }))
      : null,
    part === 'sticker' ? null : h(TtsCard, { config, saveCfg, toast, reload }),
    /** A3：听语音只在独立的「语音」页出现；老入口 part='all' 行为不变 */
    part === 'voice' ? h(AsrCard, { toast }) : null,
    /**
     * 引用回复 / 撤回（`SpeakStyleCard`）**不在这页**：2026-11-26 主人定了
     * 放到「群与频道 → 群聊策略 → 所有群默认」的最后一张卡。
     * 理由：那是「她怎么接话」的整页，引用和撤回都是接话的收尾动作，
     * 而表达页管的是「用什么形式出声」（语音、表情、发帖）。
     */
    /** 独立成页时它是这一页的第 01 节；留在表达页时仍是 02（排在语音后面） */
    part === 'voice' ? null : h(StickerDirsCard, {
      config, stickers, saveCfg, toast, reload,
      n: part === 'sticker' ? '01' : '02',
    }),
    /**
     * 图库是**一个**入口：图片 / 线上 / 回收站三个分区。
     *
     * 以前这里是三张卡（表情库按文件、图库按序号、官方素材池），同一批图
     * 三个页面、两套删除语义。合并之后按钮一件没少，但用户只需要记一个词。
     */
    part === 'sticker' ? h(GalleryPage, { toast, config, saveCfg }) : null,
    /**
     * 聊天图片：图库管「怎么用」，这张管「存在哪、要不要存」。
     * 排在 03（图库内部已占 01/02），DOM 顺序必须跟编号一致。
     */
    part === 'sticker' ? h(ChatMediaCard, { toast, n: '03' }) : null,
    part === 'voice'
      ? h('div', { className: 'roost-note' }, '配图在「表达 → 图库」那一页。')
      : null,
  )
}

export { ExpressTab }
