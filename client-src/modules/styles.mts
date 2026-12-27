import { useEffect } from './runtime.mjs'

/* ---------------- 样式 ---------------- */

/* 令牌名全部取自 DSH 真实令牌表（--dsw-alias-*，共 120 个）。
   兜底用 color-mix(currentColor…)：令牌没了只是变淡，不会隐形。 */
const CSS = `
.roost-root{
  display:flex;flex-direction:column;
  /* 页头固定、正文滚：height:100% 撑满宿主给的槽位，
     max-height:100vh 是兜底——万一外层没给确定高度，至少不会溢出到看不见 */
  height:100%;max-height:100vh;min-height:0;overflow:hidden;
  /**
   * 自己画底色，不靠父亲的透明。
   *
   * 滚动容器在 Chromium 里是独立合成层，栅格化是**分块、异步**的：
   * 某一块还没画完时露出的是**文档默认白底**。从录屏抽帧能看到典型表现——
   * 切页瞬间左半边整块变白、右半边正常，而且是一闪一闪的。
   * 只要这层自己有背景色，没画完的块也是深色，不会出现白板。
   */
  background:var(--dsw-alias-bg-base, #16181c);
  color:var(--dsw-alias-label-primary, inherit);
  font-size:13px;line-height:1.62;
  /* 面板常驻窄侧栏，媒体查询量的是视口、永远不触发；量自己这一页才对 */
  container-type:inline-size;
  --line:var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent));
  --line-soft:var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  --surface:var(--dsw-alias-bg-l1, color-mix(in srgb, currentColor 6%, transparent));
  --field:var(--dsw-alias-fill-l1, color-mix(in srgb, currentColor 9%, transparent));
  --hover:var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 9%, transparent));
  --ok:var(--dsw-alias-state-success-primary, #12855a);
  --warn:var(--dsw-alias-state-warn-primary, #b45309);
  --bad:var(--dsw-alias-state-error-primary, #b42318);
  --accent:var(--roost-accent, var(--dsw-alias-brand-primary, #2563eb));
  /* 全局视觉升级（2026-11-24）：从 --accent 单点派生一整套色阶，
     不新增宿主变量、不写死深浅色——换强调色或切主题时全套自动跟。
     只有「数据展示页」用这些令牌，配置页仍是分节标题 + 上边线。 */
  --tone-deep:color-mix(in srgb,var(--accent) 62%,var(--dsw-alias-bg-base, #16181c));
  --tone-sea:var(--accent);
  --tone-foam:color-mix(in srgb,var(--accent) 10%,transparent);
  --tone-foam-2:color-mix(in srgb,var(--accent) 20%,transparent);
  --radius-card:14px;
  --shadow-card:0 1px 2px color-mix(in srgb,currentColor 5%,transparent),
    0 6px 18px color-mix(in srgb,currentColor 7%,transparent);
  /** 卡片底默认口径：宿主主题底色 + 强调色淡混，再让底色半透（50%）。
      个性化页选了颜色/透明度后，根节点会注入 --roost-card-fill 覆盖它。 */
  --card-fill:color-mix(in srgb,var(--accent) 4%,color-mix(in srgb,var(--dsw-alias-bg-l1, color-mix(in srgb,currentColor 5%,transparent)) 50%,transparent));
}
/**
 * 用户自选的强调色（个性化页）。
 *
 * 只覆盖 --accent 这一个锚点：面板里 39 处用它，其中 9 处是 color-mix
 * 派生（14% / 30% / 9% / 8%），换一个值那些药丸底与边框自动跟着变。
 * **其余颜色一概不碰**——--dsw-alias-* 是宿主的两套主题令牌，改它们会在
 * 宿主切深浅时花掉（2026-11-11 的下拉弹层事故就是这个形状）。
 *
 * 深浅各给一个值（inline 注入两个变量），否则浅色主题下会出现荧光色下划线。
 * 没有注入这两个变量时（选了「跟随宿主」）整条回落到宿主令牌。
 */
@media (prefers-color-scheme: light){
  .roost-root{--accent:var(--roost-accent-light, var(--roost-accent, var(--dsw-alias-brand-primary, #2563eb)))}
}
/**
 * 关动效（个性化页的开关）。
 *
 * 用一条通配规则兜住全部：分节入场、切页淡入、以及所有按钮/选项卡过渡。
 * 逐条列会漏——早期按类名列举就漏过 .roost-fade。
 */
.roost-root.no-anim *,
.roost-root.no-anim *::before,
.roost-root.no-anim *::after{animation:none!important;transition:none!important}
/* ── 个性化页（2026-11-19）────────────────────────────
   三样东西没有现成样式可复用：组切换胶囊、行内上下移按钮、色块。
   其余（分节、行、开关、输入框）全部走既有的 Sec / GRow / Switch / roost-g-area。 */
.roost-pf-grp{display:flex;flex-wrap:wrap;gap:6px;margin:2px 0 12px}
.roost-pf-grp button{padding:5px 10px;border-radius:8px;border:1px solid var(--line);background:transparent;
  color:var(--dsw-alias-label-secondary,inherit);cursor:pointer;font:inherit;font-size:12px;
  transition:background .16s,color .16s,border-color .16s}
.roost-pf-grp button:hover{color:var(--dsw-alias-label-primary,inherit);background:var(--hover)}
.roost-pf-grp button[data-on="1"]{color:var(--dsw-alias-label-primary,inherit);border-color:var(--accent);
  background:color-mix(in srgb,var(--accent) 12%,transparent)}
.roost-pf-order{display:inline-flex;gap:4px}
.roost-pf-order button{width:26px;height:26px;padding:0;display:inline-flex;align-items:center;justify-content:center;
  border-radius:6px;border:1px solid var(--line);background:transparent;color:inherit;cursor:pointer;
  font:inherit;font-size:12px;line-height:1}
.roost-pf-order button:hover:not(:disabled){background:var(--hover)}
.roost-pf-order button:disabled{opacity:.28;cursor:not-allowed}
/* U65 B3 固定按钮：与排序按钮并排但宽一点（文字 2–4 字）；按下态用强调色边框 */
.roost-pf-pin{display:inline-flex}
.roost-pf-pin button{height:26px;padding:0 8px;border-radius:6px;border:1px solid var(--line);
  background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:11px;line-height:1;
  white-space:nowrap}
.roost-pf-pin button:hover:not(:disabled){background:var(--hover)}
.roost-pf-pin button[aria-pressed="true"]{border-color:var(--accent);
  color:var(--dsw-alias-label-primary,inherit)}
.roost-pf-pin button:disabled{opacity:.28;cursor:not-allowed}
.roost-swatches{display:flex;gap:10px;flex-wrap:wrap;padding:2px 0 6px}
.roost-swatch{width:32px;height:32px;padding:0;border-radius:9px;border:2px solid transparent;
  background:transparent;cursor:pointer}
.roost-swatch span{display:block;width:100%;height:100%;border-radius:7px}
.roost-swatch.host span{background:linear-gradient(135deg,#39404d 50%,#24272e 50%)}
.roost-swatch[data-on="1"]{border-color:var(--dsw-alias-label-primary,#e6e7eb)}
.roost-swatch:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
/* 卡片背景设置：颜色块与透明度滑杆 */
.roost-pf-color{width:44px;height:30px;padding:2px;border:1px solid var(--line);border-radius:8px;
  background:var(--field);cursor:pointer}
.roost-pf-alpha{width:150px;accent-color:var(--accent);cursor:pointer}
/* 外观实时预览（U65-2）：未应用提示条 + 顶部样例卡；颜色全走令牌/变量，不写死 hex */
.roost-appearance-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin:0 0 10px;padding:10px 12px;
  border:1px solid var(--line);border-radius:10px;background:var(--field)}
.roost-appearance-bar.is-dirty{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 10%,var(--field))}
.roost-appearance-state{font-weight:650;color:var(--dsw-alias-label-primary,inherit)}
.roost-appearance-bar.is-dirty .roost-appearance-state{color:var(--accent)}
.roost-appearance-tip{flex:1 1 220px;min-width:0;font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}
.roost-appearance-actions{display:flex;gap:8px;flex-wrap:wrap}
.roost-appearance-actions button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.roost-appearance-preview{--ap-accent:var(--roost-accent,var(--accent));margin:0 0 14px;padding:12px 14px;
  border:1px solid var(--line);border-radius:12px;background:var(--roost-card-fill,var(--card-fill));
  color:var(--dsw-alias-label-primary,inherit);box-shadow:var(--shadow-card)}
@media (prefers-color-scheme: light){
  .roost-appearance-preview{--ap-accent:var(--roost-accent-light,var(--roost-accent,var(--accent)))}
}
.roost-ap-head{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:8px;
  font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}
.roost-ap-title{font-weight:650;color:var(--dsw-alias-label-primary,inherit)}
.roost-ap-card{display:flex;flex-direction:column;gap:9px;padding:11px 12px;border:1px solid var(--line-soft);
  border-radius:10px;background:color-mix(in srgb,var(--ap-accent) 6%,transparent)}
.roost-ap-row{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.roost-ap-label{font-weight:650;font-size:12.5px}
.roost-ap-pill{padding:2px 9px;border-radius:999px;font-size:11.5px;color:var(--ap-accent);
  border:1px solid color-mix(in srgb,var(--ap-accent) 40%,transparent);
  background:color-mix(in srgb,var(--ap-accent) 12%,transparent)}
.roost-ap-text{margin:0;font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}
.roost-ap-actions{display:flex;gap:8px;flex-wrap:wrap}
.roost-ap-btn{display:inline-flex;align-items:center;justify-content:center;padding:6px 12px;border-radius:8px;
  border:1px solid var(--line);font-size:12.5px;white-space:nowrap;background:transparent;
  transition:background .16s ease,transform .16s ease}
.roost-ap-primary{border-color:transparent;background:var(--ap-accent);font-weight:600;
  color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-bg-base,inherit))}
.roost-ap-switch{position:relative;display:inline-flex;width:34px;height:18px;border-radius:999px;
  background:color-mix(in srgb,var(--ap-accent) 28%,var(--field));border:1px solid var(--line)}
.roost-ap-switch::after{content:"";position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;
  background:var(--ap-accent);transition:transform .16s ease}
.roost-ap-switch[data-on="1"]::after{transform:translateX(16px)}
@container (max-width: 420px){
  .roost-appearance-bar{align-items:flex-start}
  .roost-appearance-tip{flex-basis:100%}
  .roost-appearance-actions{width:100%}
  .roost-appearance-actions button{flex:1 1 auto}
  .roost-ap-row{align-items:flex-start}
}
@media (prefers-reduced-motion:reduce){
  .roost-ap-btn,.roost-ap-switch::after{transition:none}
}
/* 首次接入向导：全屏遮罩，窄侧栏里也要能滚、不能把按钮挤出屏幕 */
/* 垂直也居中：卡片贴顶会在大屏上留下半屏空白，看着像没加载完 */
.roost-wizard{display:flex;align-items:center;justify-content:center;width:100%;height:100%;overflow:auto;padding:20px;box-sizing:border-box}
.roost-wizard-card{width:100%;max-width:720px;padding:24px 28px;border:1px solid var(--line);border-radius:14px;background:var(--roost-card-fill,var(--card-fill));box-shadow:0 12px 40px color-mix(in srgb, currentColor 8%, transparent);box-sizing:border-box}
.roost-wizard-card .roost-pill.on{border-color:var(--accent);color:var(--accent)}
.roost-wiz-body{min-height:260px;margin-top:16px}
/* 链路对比：旧版划掉、新版高亮，一眼看出少了哪一层 */
.roost-wiz-chain{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:12px 14px;border:1px solid var(--line-soft);border-radius:10px;margin:10px 0;background:var(--field)}
.roost-wiz-chain.old{opacity:.55}
.roost-wiz-chain.now{border-color:var(--accent)}
.roost-wiz-node{padding:4px 10px;border:1px solid var(--line);border-radius:7px;font-size:12px;white-space:nowrap}
.roost-wiz-node.gone{text-decoration:line-through;color:var(--bad)}
.roost-wiz-node.hot{border-color:var(--accent);color:var(--accent);font-weight:600}
.roost-wiz-arrow{color:var(--muted, currentColor);opacity:.5;font-size:12px}
.roost-wiz-todo{display:flex;flex-direction:column;gap:8px;margin-top:12px}
.roost-wiz-todo-row{display:flex;align-items:center;gap:10px;font-size:12.5px}
.roost-wiz-todo-num{flex:0 0 auto;width:20px;height:20px;display:flex;align-items:center;justify-content:center;border-radius:50%;background:var(--field);border:1px solid var(--line);font-size:11px}
@container (max-width: 420px){.roost-wizard{padding:8px;align-items:flex-start}.roost-wizard-card{padding:16px}.roost-wiz-body{min-height:0}}
/* 页头：标题 + 通道 + 页签，永远在、不参与滚动 */
.roost-head{flex:0 0 auto;width:100%;box-sizing:border-box;padding:0}
/**
 * 内容宽度上限与居中（2026-11-12）。
 *
 * 原来直接把 max-width:860px 加在 .roost-head / .roost-scroll-body 上，
 * 没有 margin:auto——面板一拉宽，多出来的宽度全堆在**右边**，看着就是
 * 「边上空了一大块」。aurabot 的做法是 .ab-wrap{max-width:1040px;margin:0 auto}，
 * 这里照同样的思路，但**滚动条要贴面板右边**，所以分两层：
 *   · 外层（head / scroll-body）铺满，滚动条贴边
 *   · 内层（*-inner）限宽居中，正文不跟着拉成一行一千多像素
 */
.roost-head-inner{width:100%;max-width:1040px;margin:0 auto;box-sizing:border-box;padding:16px 24px 0}
/* 唯一的滚动区。滚动条要看得见、拖得动，但别太抢眼 */
.roost-scroll-body{flex:1 1 auto;min-height:0;
  /* min-width:0 是必需的：它是 flex 子项，自动最小尺寸会让"最宽的那一行内容"
     把整个面板撑宽（侧边栏里表现为横向溢出、右边按钮被裁掉）。
     行内的宽度收缩自己解决，容器不许被内容撑大。 */
  min-width:0;width:100%;box-sizing:border-box;
  padding:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;
  /* 滚动元素本身也带一层底色：它的层先画，再画子内容 */
  background:var(--dsw-alias-bg-base, #16181c)}
/* 内层限宽居中：滚动条留在外层贴边，正文不会被拉得过宽 */
.roost-body-inner{width:100%;max-width:1040px;margin:0 auto;box-sizing:border-box;
  padding:24px 24px 48px}
.roost-scroll-body::-webkit-scrollbar{width:10px}
.roost-scroll-body::-webkit-scrollbar-track{background:transparent}
.roost-scroll-body::-webkit-scrollbar-thumb{
  background:color-mix(in srgb, currentColor 24%, transparent);
  border-radius:6px;border:3px solid transparent;background-clip:content-box}
.roost-scroll-body::-webkit-scrollbar-thumb:hover{
  background:color-mix(in srgb, currentColor 42%, transparent);background-clip:content-box}
.roost-dim{color:var(--dsw-alias-label-tertiary, inherit);opacity:.9}
.roost-muted{color:var(--dsw-alias-label-secondary, inherit);opacity:.92}
.roost-mono{font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;font-size:11.5px;word-break:break-all;color:var(--dsw-alias-label-secondary, inherit)}
.roost-btn{
  padding:6px 12px;border-radius:8px;border:1px solid var(--line);background:transparent;
  color:inherit;cursor:pointer;font:inherit;font-size:12.5px;white-space:nowrap;
  transition:background .16s ease,border-color .16s ease,transform .16s ease;
}
.roost-btn:hover:not(:disabled){background:var(--hover)}
.roost-btn:active:not(:disabled){transform:scale(.97)}
.roost-btn:disabled{opacity:.4;cursor:not-allowed}
/* 能按的按钮用主文字色；只有真禁用才靠 opacity 变淡，两者要一眼分得开 */
.roost-btn:not(:disabled){color:var(--dsw-alias-label-primary,inherit)}
.roost-btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.roost-primary{
  padding:8px 18px;border-radius:8px;border:1px solid transparent;
  background:var(--dsw-alias-button-primary-fill, var(--accent));
  color:var(--dsw-alias-label-primary-foreground, #fff);
  cursor:pointer;font:inherit;font-size:12.5px;font-weight:600;
  transition:filter .16s ease,transform .16s ease;
}
.roost-primary:hover:not(:disabled){filter:brightness(1.08);transform:translateY(-1px)}
.roost-primary:active:not(:disabled){transform:scale(.97)}
.roost-primary:disabled{opacity:.55;cursor:not-allowed}
/* 组合类 roost-btn + roost-primary（数据页库切换、筛选等 8 处）：
   .roost-btn:not(:disabled) 的特异性 (0,2,0) 压过 .roost-primary 的 (0,1,0)，
   把白字改回深色主文字色 → 近黑底上黑底黑字纯黑块；hover 的 (0,3,0) 也会把
   主色底刷成 --hover 浅灰。这里用更高特异性把底色与前景字色补回来。 */
.roost-btn.roost-primary{
  background:var(--dsw-alias-button-primary-fill, var(--accent));
  border-color:transparent;
  color:var(--dsw-alias-label-primary-foreground, #fff);
  font-weight:600;
  transition:filter .16s ease,transform .16s ease;
}
.roost-btn.roost-primary:hover:not(:disabled){
  background:var(--dsw-alias-button-primary-fill, var(--accent));
  color:var(--dsw-alias-label-primary-foreground, #fff);
  filter:brightness(1.08);
}
.roost-btn.roost-primary:active:not(:disabled){transform:scale(.97)}
.roost-btn.roost-primary:disabled{
  background:var(--dsw-alias-button-primary-fill, var(--accent));
  color:var(--dsw-alias-label-primary-foreground, #fff);
  opacity:.55;cursor:not-allowed;
}
/* 强调按钮：class 里带 roost-btn-primary 的按钮在面板里用了十几处，
   但这条样式规则一直是缺的——那些「主要操作」全都跟次要按钮长得一模一样。
   只补配色，尺寸留给 roost-btn（roost-primary 的 padding 更大，混排会参差）。 */
.roost-btn.roost-btn-primary{
  background:var(--dsw-alias-button-primary-fill,var(--accent));
  border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff);font-weight:600;
}
.roost-btn.roost-btn-primary:hover:not(:disabled){
  background:var(--dsw-alias-button-primary-fill,var(--accent));filter:brightness(1.08);
}
.roost-input{
  width:100%;box-sizing:border-box;padding:8px 12px;border-radius:8px;
  border:1px solid var(--line);background:var(--field);color:inherit;font:inherit;font-size:13px;
  transition:border-color .16s ease;
}
.roost-input::placeholder{opacity:.5}
.roost-input:focus{outline:2px solid var(--accent);outline-offset:-1px;border-color:transparent}
/* ── 语音 provider 卡片网格（对标 aurabot 的选声音交互）──────────
   点整张卡=选中声音；右上角图钉=置顶（独立存 localStorage，不进配置草稿）。
   只做「卡片 + 置顶 + 收起」，不分「发语音/听语音/扩展服务」小页——
   选中后的字段仍在本卡下方原地展开，跟原来的单页结构保持一致。 */
.voice-choices{display:grid;grid-template-columns:repeat(auto-fill,minmax(168px,1fr));gap:8px;width:100%}
.voice-choice{
  position:relative;min-height:74px;padding:10px 12px;border-radius:12px;cursor:pointer;
  border:1px solid var(--line);background:var(--field);text-align:left;
  display:flex;flex-direction:column;gap:3px;font:inherit;color:inherit;
  transition:border-color .16s ease,background .16s ease,box-shadow .16s ease;
}
.voice-choice:hover:not(:disabled){border-color:var(--accent)}
.voice-choice:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.voice-choice.on{
  border-color:var(--accent);
  background:color-mix(in srgb,var(--accent) 8%,var(--field));
  box-shadow:0 0 0 2px color-mix(in srgb,var(--accent) 22%,transparent);
}
.voice-choice .vc-name{font-size:12.5px;font-weight:650;padding-right:18px}
.voice-choice .vc-desc{font-size:11px;line-height:1.45;color:var(--dsw-alias-label-secondary,inherit);opacity:.92}
.voice-choice-pin{
  position:absolute;right:5px;top:5px;width:18px;height:18px;padding:2px;
  border:0;border-radius:5px;background:transparent;cursor:pointer;
  display:flex;align-items:center;justify-content:center;
  color:inherit;opacity:.45;line-height:0;
}
.voice-choice-pin:hover{opacity:.85}
.voice-choice-pin.on{opacity:1;color:var(--accent)}
.voice-choice-more{
  display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;
  min-height:74px;padding:10px;border-radius:12px;border:1px dashed var(--line);
  background:transparent;color:var(--dsw-alias-label-secondary,inherit);cursor:pointer;font:inherit;font-size:11.5px;
}
.voice-choice-more:hover{border-color:var(--accent)}
/* ── 两层导航（2026-11-12）─────────────────────────────────
   一级是分组（图标 + 名字，淡底药丸），二级是组内页面（下划线）。
   **两层必须用两种选中态**：都用底块会看成同一层，反而比原来那排更乱。
   两级都只换行、不设 overflow——页签条一旦 overflow:auto，另一轴也会算成 auto，
   窄侧栏里会凭空长出拖不动的竖滚动条（2026-11-06 踩过）。 */
.roost-nav{margin:14px 0 0;border-top:1px solid var(--line-soft)}
.roost-resource{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:10px 0}
.roost-resource>span{min-width:0;overflow-wrap:anywhere}
.roost-resource[role=alert]{border-block-start:1px solid var(--line)}
.roost-nav-row{display:flex;flex-wrap:wrap;align-items:center;gap:4px}
.roost-nav-top{display:flex;align-items:center;gap:2px;padding:6px 0 0;flex-wrap:wrap;min-width:0;flex:1 1 auto}
.roost-scroll-body[role=tabpanel]:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
@container (max-width:420px){
  .roost-nav-row .roost-nav-search{margin-left:0}
  .roost-resource .roost-btn{max-width:100%}
}
.roost-grp{
  flex:none;display:inline-flex;align-items:center;gap:6px;height:30px;
  padding:0 11px;border:1px solid transparent;border-radius:9px;background:transparent;
  color:var(--dsw-alias-label-secondary,inherit);cursor:pointer;font:inherit;font-size:12.5px;
  transition:background .16s ease,color .16s ease,transform .16s ease;
}
.roost-grp svg{width:15px;height:15px;flex:none;fill:none;stroke:currentColor;
  stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.roost-grp:hover{color:var(--dsw-alias-label-primary,inherit);background:var(--hover)}
.roost-grp:active{transform:scale(.97)}
.roost-grp:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
/* 一级导航右侧的查找入口：不复用 .roost-grp，免得被「一级分组」的测试与高亮算进去 */
.roost-nav-search{margin-left:auto;flex:none;display:inline-flex;align-items:center;gap:6px;height:30px;
  padding:0 10px;border:1px solid var(--line-soft);border-radius:9px;background:transparent;
  color:var(--dsw-alias-label-secondary,inherit);cursor:pointer;font:inherit;font-size:12.5px}
.roost-nav-search:hover{color:var(--dsw-alias-label-primary,inherit);background:var(--hover)}
.roost-nav-search:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.roost-nav-search svg{width:14px;height:14px;flex:none;fill:none;stroke:currentColor;
  stroke-width:1.8;stroke-linecap:round}
.roost-nav-search kbd{font:inherit;font-size:10.5px;opacity:.65}
.roost-grp[data-on="1"]{color:var(--dsw-alias-label-primary,inherit);font-weight:600;
  background:color-mix(in srgb,var(--accent) 14%,transparent);
  border-color:color-mix(in srgb,var(--accent) 30%,transparent)}
.roost-nav-sub{display:flex;gap:2px;padding:0 2px;margin-top:3px;flex-wrap:wrap}
/* 二级：下划线。不把 border-bottom 压在容器上，改用伪元素贴在 tab 自己底部，
   这样容器可以没有边框，横向滚动时线不会跟着断。 */
.roost-tab{
  flex:none;position:relative;padding:8px 11px 9px;border:0;border-radius:0;
  background:transparent;color:var(--dsw-alias-label-secondary,inherit);
  cursor:pointer;font:inherit;font-size:12.5px;white-space:nowrap;
  transition:color .16s ease;
}
.roost-tab:hover{color:var(--dsw-alias-label-primary,inherit)}
.roost-tab:focus-visible{outline:2px solid var(--accent);outline-offset:-2px;border-radius:6px}
.roost-tab::after{content:"";position:absolute;left:11px;right:11px;bottom:0;height:2px;
  border-radius:2px;background:transparent;transition:background .16s ease}
.roost-tab[data-on="1"]{color:var(--dsw-alias-label-primary,inherit);font-weight:600}
.roost-tab[data-on="1"]::after{background:var(--accent)}
/* U65 B3 固定到组顶：只用 CSS 小圆点指示，不向按钮写字符/SVG 文字，
   保证二级行文本严格等于页名（固定页 data-pin="1" 才出点）。 */
.roost-tab[data-pin="1"]::before{content:"";position:absolute;left:3px;top:50%;
  width:4px;height:4px;margin-top:-2px;border-radius:50%;background:var(--accent)}
/* 隐藏页的当前位置标记：样式接近二级选中态，但不可点 */
.roost-nav-current{padding:8px 11px;border-radius:6px;font-size:12.5px;font-weight:600;
  color:var(--dsw-alias-label-primary,inherit);
  background:color-mix(in srgb,var(--accent) 14%,transparent)}
/* 导航右键菜单（U65-1 + U65 B3）：fixed 挂在 RoostPage 根节点层（不进 .roost-scroll-body），
   坐标由 menuPos 按视口夹取；项高 ≥32px，禁用态只给 aria-disabled 保留说明。
   U65-1 五项（刷新此页 / 上移 / 下移 / 隐藏或恢复显示 / 去个性化管理）+ U65 B1 复制链接/新标签页打开 + U65 B2 重命名 + U65 B3 固定与一级分组菜单；
   页签名走独立键 roost.ui.labels.v1、固定走 roost.ui.pins.v1，均不改 roost.ui.v1。改名弹窗遮罩 z-index:100 高于菜单。
   一级分组 3 项：去个性化管理本组 / 重置本组顺序 / 隐藏本组页签（保护页保留、将消失前确认）。 */
.roost-ctx-menu{position:fixed;z-index:90;min-width:176px;max-width:min(240px,calc(100vw - 16px));
  padding:5px;border-radius:10px;border:1px solid var(--line);
  background:var(--dsw-alias-bg-layer-2,var(--surface));color:var(--dsw-alias-label-primary,inherit);
  box-shadow:var(--shadow-card);font-size:12.5px;line-height:1.4;
  animation:roost-ctx-in .12s ease-out}
@keyframes roost-ctx-in{from{opacity:0;transform:translateY(-2px)}to{opacity:1;transform:none}}
.roost-ctx-item{display:flex;align-items:center;gap:8px;width:100%;min-height:34px;padding:6px 10px;
  border:0;border-radius:7px;background:transparent;color:inherit;font:inherit;text-align:left;
  cursor:pointer;white-space:nowrap}
.roost-ctx-item:hover{background:var(--hover)}
.roost-ctx-item:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
.roost-ctx-item[aria-disabled="true"]{opacity:.45;cursor:not-allowed}
.roost-ctx-item[aria-disabled="true"]:hover{background:transparent}
/* 分节头：编号徽标 + 标题 + 操作槽 + 折叠开关，下边框代替原先标题右侧的细线。
   整页按 8pt 网格走，标题/正文/说明只留三级字阶。 */
/* 2026-11-24 主人改口径：所有页的「分节卡片」都用同一张底，不再只给数据页。
   范围刻意收窄：只加在 .roost-sec 这一层真正的卡片容器上；
   按钮、输入框、导航、内联标签，以及嵌在卡片里的 .roost-g-card / .roost-stat /
   .roost-metric 都不硬套——它们已有自己的底色或本就该透明。
   个别不适合做卡片的分节可以加 .roost-plain 显式退出。
   卡片只作用在 background 层，不用 opacity——里面文字和数据保持不透明。 */
.roost-sec:not(.roost-plain){margin:24px 0 0;padding:14px 16px 16px;
  border:1px solid var(--line-soft);border-radius:var(--radius-card);
  background:var(--roost-card-fill,var(--card-fill));box-shadow:var(--shadow-card);
  animation:roost-sec-in .28s cubic-bezier(.2,.8,.2,1) backwards}
/* 透明度拉满 = 全透明：连描边和投影一起撤掉。只把 background 放透明的话，
   卡片仍留一圈边和一层阴影，看着就像没生效（主人 2026-11-24 反馈）。 */
.roost-root.card-transparent .roost-sec:not(.roost-plain),
.roost-root.card-transparent .roost-wizard-card,
.roost-root.card-transparent .pv-name-sec{
  background:transparent;border-color:transparent;box-shadow:none}
.roost-sec:first-child{margin-top:2px}
.roost-sec:nth-child(2){animation-delay:.04s}
.roost-sec:nth-child(3){animation-delay:.08s}
.roost-sec:nth-child(4){animation-delay:.12s}
.roost-sec:nth-child(n+5){animation-delay:.16s}
@keyframes roost-sec-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.roost-sec-h{display:flex;align-items:center;gap:10px;margin-bottom:12px;min-height:26px;
  padding-bottom:0}
/* 排障页把 日志 / 上下文 / 会话 三块拼一页：后两块原本各自从 01 起编号，
   一屏出现三个「01」像渲染坏了。用分区标题代替编号。 */
.roost-diag-part{margin-top:16px;border-top:1px solid var(--line-soft);padding-top:10px}
.roost-diag-h{font-size:12px;font-weight:650;opacity:.85;margin-bottom:6px}
.roost-diag-part .roost-sec-n{display:none}
.roost-sec-n{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;
  min-width:20px;height:18px;padding:0 5px;border-radius:6px;
  border:1px solid var(--line-soft);background:var(--surface);
  font-size:10px;font-weight:600;font-variant-numeric:tabular-nums;
  color:var(--dsw-alias-label-tertiary,inherit);opacity:.9}
.roost-sec-t{font-size:14px;font-weight:600;letter-spacing:.01em;flex-shrink:0}
.roost-sec-acts{margin-left:auto;display:inline-flex;align-items:center;gap:8px}
.roost-sec-fold{flex:0 0 auto;width:22px;height:22px;padding:0;border-radius:6px;
  border:1px solid transparent;background:transparent;color:inherit;
  font:inherit;font-size:14px;line-height:1;cursor:pointer;opacity:.72;
  transition:opacity .16s ease,background .16s ease}
.roost-sec-fold:hover,.roost-sec-fold:focus-visible{opacity:1;background:var(--hover)}
.roost-sec.is-folded .roost-sec-h{margin-bottom:0;padding-bottom:6px}
.roost-sec.is-folded > *:not(.roost-sec-h){display:none}
.roost-note{font-size:11.5px;line-height:1.62;color:var(--dsw-alias-label-tertiary, inherit);margin-top:4px}
/* 「上次恢复失败」那条（019）：只是给 .roost-note 换个警示色 + 一道左边线，
   颜色沿用既有 --warn，不新增主题变量。 */
.roost-warn-panel{color:var(--warn);border-left:2px solid var(--warn);padding-left:8px}
/* 必填配置缺失的标记（015）：一个圆点 + 一句「缺几项」，点一下展开设置。
   颜色沿用既有 --warn，不新增主题变量。 */
.roost-warn-dot{display:inline-flex;align-items:center;gap:4px;margin-left:6px;
  padding:0 5px;font-size:10.5px;line-height:16px;border-radius:4px;
  color:var(--warn);border:1px solid currentColor;cursor:pointer;user-select:none}
.roost-warn-dot::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor}
.roost-warn-dot:hover{opacity:.82}
.roost-empty{font-size:12px;line-height:1.65;color:var(--dsw-alias-label-tertiary, inherit);padding:4px 0}

/* ---------------- 账号迁移 ---------------- */
/* 用 grid 不用 table：table 在 flex 容器里宽度不可控（会被内容撑宽），
   而行内又有输入框，列宽会被输入框的固有宽度顶歪。 */
.acc-head,.acc-row{
  display:grid;
  grid-template-columns:minmax(0,1.6fr) 44px 44px 44px 74px minmax(0,1.25fr) 62px;
  gap:8px;align-items:center;padding:7px 0;
}
.acc-head{
  font-size:10.5px;color:var(--dsw-alias-label-tertiary, inherit);
  border-bottom:1px solid var(--line-soft);padding-bottom:5px;
  /* 表头跟列对齐：数字列右对齐，其余左对齐 */
}
.acc-head>span:nth-child(2),.acc-head>span:nth-child(3),.acc-head>span:nth-child(4){text-align:right}
.acc-row{border-top:1px solid var(--line-soft);font-size:12px}
.acc-row:first-of-type{border-top:none}
.acc-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.acc-num{font-variant-numeric:tabular-nums;text-align:right;
  color:var(--dsw-alias-label-secondary, inherit);font-size:11.5px}
/* 输入框压扁一点：这一列是「顺手填个号码」，不该跟正文一样高 */
.acc-uin{padding:4px 8px;font-size:12px;border-radius:6px}
.acc-row .roost-btn{padding:4px 9px;font-size:11.5px}
.acc-claims{display:flex;flex-direction:column;gap:2px;margin-top:2px}
.acc-claim{font-size:10.5px;line-height:1.5;opacity:.72}
/* 「需要 Roost」这类提示条：不是错误，是说明，所以用中性的边框 */
.acc-warn{
  margin:0 0 10px;padding:8px 11px;border-radius:7px;font-size:11.5px;line-height:1.6;
  border:1px solid color-mix(in srgb, currentColor 22%, transparent);
  background:color-mix(in srgb, currentColor 6%, transparent);
}
.acc-tools{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:10px}

.roost-row{display:flex;gap:14px;padding:11px 0;border-top:1px solid var(--line-soft)}
.roost-row:first-of-type{border-top:none;padding-top:2px}
.roost-k{flex:0 0 62px;font-size:12px;color:var(--dsw-alias-label-secondary, inherit);padding-top:1px}
.roost-v{flex:1;min-width:0}
.roost-v-h{display:flex;align-items:center;gap:9px;flex-wrap:wrap}

.roost-mood{display:flex;flex-direction:column;gap:8px}
.roost-mood-row{display:flex;align-items:center;gap:10px}
.roost-mood-k{flex:0 0 42px;font-size:11.5px;color:var(--dsw-alias-label-secondary, inherit)}
.roost-mood-w{flex:0 0 46px;text-align:right;font-size:11.5px;font-variant-numeric:tabular-nums}

/* 接入步骤：普通分节 + 标题行状态徽章，不再有左侧圆圈和竖线轨道。
   省掉轨道是因为长步骤会把线拉断，视觉上比没有更乱。 */
.roost-step{padding:14px 0 16px;border-top:1px solid var(--line-soft)}
.roost-step:first-child{padding-top:2px;border-top:0}
.roost-step-h{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
.roost-step-n{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;
  color:var(--dsw-alias-label-secondary, inherit);opacity:.6;font-variant-numeric:tabular-nums}
.roost-title{font-weight:600;font-size:13.5px}
.roost-step-actions{margin-left:auto;display:flex;gap:6px;flex-wrap:wrap}
.roost-fade{animation:roost-in .22s cubic-bezier(.2,.8,.2,1)}
@keyframes roost-in{from{opacity:0}to{opacity:1}}
@keyframes roost-in{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:none}}

.roost-pill{display:inline-flex;align-items:center;gap:5px;padding:1px 8px;border-radius:20px;font-size:11px;
  border:1px solid var(--line-soft);background:var(--field);color:var(--dsw-alias-label-secondary, inherit)}
.roost-pill.ok{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 40%,transparent)}
.roost-pill.warn{color:var(--warn);border-color:color-mix(in srgb,var(--warn) 40%,transparent)}
.roost-pill.bad{color:var(--bad);border-color:color-mix(in srgb,var(--bad) 40%,transparent)}
/**
 * 可点的 pill：和「纯状态标签」必须看得出区别。
 *
 * 之前两者共用同一个 roost-pill 类，一排下来全是灰底圆角，用户不知道哪个能点、
 * 更看不出选中了哪个。现在：状态是平的（无 cursor），按钮有实边 + hover，
 * 选中态用主色边框 + 淡主色底 + 加粗。
 */
.roost-pill.as-btn{cursor:pointer;background:var(--surface);border-color:var(--line);
  padding:2px 10px;font-size:11.5px;transition:border-color .12s,color .12s,background .12s}
.roost-pill.as-btn:hover{border-color:var(--accent);color:var(--accent)}
.roost-pill.as-btn:disabled{opacity:.55;cursor:default;border-color:var(--line);color:inherit}
.roost-pill.on{border-color:var(--accent);color:var(--accent);font-weight:600;
  background:color-mix(in srgb,var(--accent) 14%,transparent)}
.roost-pill.on::before{content:'✓ ';font-weight:700}
.roost-code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;
  background:var(--dsw-alias-markdown-code-block, var(--field));border-radius:6px;padding:2px 6px}
.roost-pre{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;line-height:1.6;
  background:var(--dsw-alias-markdown-code-block, var(--field));border-radius:8px;padding:10px 12px;
  white-space:pre-wrap;word-break:break-word;max-height:280px;overflow:auto;margin:6px 0 0}
.roost-list{display:flex;flex-direction:column;gap:2px}
.roost-item{display:flex;gap:10px;align-items:baseline;padding:6px 0;border-top:1px solid var(--line-soft);font-size:12.5px}
.roost-item:first-child{border-top:none}
.roost-item .t{flex:1;min-width:0;word-break:break-word}
.roost-item .d{flex:0 0 auto;font-size:11px;color:var(--dsw-alias-label-tertiary, inherit)}
/* 扩展 usage 编辑卡：标题 + 元信息一行、输入框一行、按钮一行，**必须竖排**。
   套 .roost-item 会被两样东西挤死：兄弟「保存 usage」按钮是 flex:0 0 auto，
   textarea 又是 width:100%，.t{flex:1;min-width:0} 只能缩到最小内容宽度 ——
   中文没有词边界，于是变成「一个字一行」（2026-11-12 的截图就是这么来的，
   这是第四次踩同一个坑，前三次是关系确认块 / 档位卡 / 扩展能力页）。 */
.ext-row{padding:7px 0;border-top:1px solid var(--line-soft);font-size:12.5px;min-width:0}
.ext-row:first-child{border-top:none;padding-top:2px}
.ext-row .t{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px;min-width:0;word-break:break-word}
.ext-row .t .d{font-size:11px;color:var(--dsw-alias-label-tertiary, inherit)}
.ext-row > .d{display:block;margin-top:3px;font-size:11px;line-height:1.6;
  color:var(--dsw-alias-label-tertiary, inherit);overflow-wrap:anywhere}
.roost-scroll{max-height:320px;overflow:auto}
/* 拒绝诊断 / 最近拒绝：标题一行、规则一行（**不能套 .roost-item**）。
   .roost-item 是横排 flex，.t{flex:1;min-width:0} 会被兄弟 .d{flex:0 0 auto}
   挤成一个字一行；而 .d 里装的是没有空格的 JSON（{"owner":{"allow":["*"]…}}），
   自己不换行，还会把整行撑出屏幕（截图里右侧被切掉 + 底部横向滚动条）。
   2026-11-04 关系确认块、2026-11-05 档位卡都是这个坑，扩展能力页是第三次。 */
.diag-item{padding:7px 0;border-top:1px solid var(--line-soft);font-size:12.5px;min-width:0}
.diag-item:first-child{border-top:none;padding-top:2px}
.diag-item .t{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px;min-width:0;word-break:break-word}
.diag-item > .d{display:block;margin-top:2px;font-size:11px;line-height:1.6;
  color:var(--dsw-alias-label-tertiary, inherit);overflow-wrap:anywhere;word-break:break-word}
.diag-item .t .d{opacity:.72;font-size:11px}
/* 功能开关的分组：标题一行、条目一列。
   **不能套 .roost-item**（它 .t{flex:1} + 兄弟 flex:0 0 auto，标题会被压成一个字一行，
   2026-11-04 在关系确认块上就是这么错的，这次又犯了一遍）。 */
.cap-group{padding:11px 0;border-top:1px solid var(--line-soft)}
.cap-group:first-child{border-top:none;padding-top:2px}
.cap-group-t{font-size:11px;font-weight:650;letter-spacing:.05em;opacity:.75;margin-bottom:9px}
.cap-group-b{display:flex;flex-direction:column;gap:13px}
.cap-row{display:flex;align-items:flex-start;gap:8px}
.cap-row-b{flex:1 1 auto;min-width:0}
.cap-cap{display:flex;align-items:center;gap:6px;flex:0 0 auto}
.cap-cap input[type=number]{width:62px}
/* 「数值 / 下拉」型功能项：控件要窄且不被 flex 拉伸，否则会挤掉右边的说明文字 */
.cap-row > input.cap-num,.cap-row > .cap-ctl{width:96px;flex:0 0 96px}
.cap-row > .cap-ctl{display:flex;flex-direction:column;gap:4px}
.cap-row > .cap-ctl input{width:100%;min-width:0}
.cap-row > .cap-ctl .roost-dropdown,.cap-row > .cap-ctl .roost-dropdown-btn{width:100%;min-width:0}
/* 档位卡：标题一行、按钮一行、摘要一行。
   原来整块塞进 .roost-item 的 .t 里，兄弟 .d 是 flex:0 0 auto 不换行，
   工具名一长就把整行撑出屏幕（截图里右侧被切掉）。 */
.cap-card{padding:12px 0;border-top:1px solid var(--line-soft)}
.cap-card:first-child{border-top:none;padding-top:2px}
.cap-card-h{display:flex;align-items:baseline;gap:8px;margin-bottom:9px;min-width:0}
.cap-card-h .n{font-size:13px;font-weight:640}
.cap-card-h .m{flex:1 1 auto;min-width:0;font-size:11px;opacity:.6;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cap-card-h .c{flex:0 0 auto;font-size:11px;opacity:.75;font-variant-numeric:tabular-nums}
.cap-card-b{display:flex;flex-wrap:wrap;gap:6px}
.cap-card-a{margin-top:8px;font-size:11px;line-height:1.55;opacity:.6;word-break:break-all}
/* 工具权限：一行一条连续轨道 + 一个滑块，拨到哪档就开放到哪档。
   五个透明热区均分轨道，圆心与表头五个标签严格对齐；轨道左右各让 19px，
   让首尾停靠点正好落在第一、第五个热区的圆心上。 */
.cap-tool-h,.cap-tool{
  display:grid;grid-template-columns:minmax(0,1fr) 190px;
  gap:8px;align-items:center;min-width:0;
}
.cap-tool-h{padding:2px 0 8px;font-size:10px;opacity:.72}
.cap-tool-h .n{min-width:0}
.cap-tool{padding:4px 0;font-size:12px}
.cap-tool .n{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px}
.cap-tool .n .note{font-family:inherit;font-size:10.5px;opacity:.62}
.cap-tiers{position:relative;display:flex;align-items:center;width:190px;height:24px;min-width:0}
.cap-tool-h .cap-tiers .t{flex:1 1 0;min-width:0;text-align:center;font-size:10px;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cap-track{position:absolute;left:19px;right:19px;top:50%;height:5px;
  transform:translateY(-50%);border-radius:3px;
  background:color-mix(in srgb,var(--dsw-alias-label-secondary,inherit) 26%,transparent)}
.cap-fill{position:absolute;left:0;top:0;height:100%;border-radius:3px;
  background:var(--dsw-alias-button-primary-fill,var(--accent,#4d6bfe));
  transition:width .2s ease}
.cap-knob{position:absolute;top:50%;width:16px;height:16px;border-radius:50%;
  background:var(--dsw-alias-button-primary-fill,var(--accent,#4d6bfe));
  border:2px solid var(--dsw-alias-bg-base,#fff);
  box-shadow:0 1px 4px rgba(0,0,0,.3);
  transform:translate(-50%,-50%);transition:left .2s ease;pointer-events:none}
/* 一档都不给时滑块停在起点并转成中性色，别伪装成「主人可用」 */
.cap-tiers[data-level="-1"] .cap-knob{background:var(--dsw-alias-label-secondary,#8a93a6)}
/* 钉住项整条滑块变淡：热区本身是透明的，只给 button 加 opacity 看不出来 */
.cap-tiers[data-locked="1"] .cap-track,.cap-tiers[data-locked="1"] .cap-knob{opacity:.45}
.cap-tier{position:relative;z-index:1;flex:1 1 0;min-width:0;height:24px;padding:0;
  border:0;border-radius:6px;background:transparent;cursor:pointer;
  appearance:none;-webkit-appearance:none}
.cap-tier:hover:enabled{background:var(--hover)}
.cap-tier:focus-visible{outline:2px solid var(--accent,#4d6bfe);outline-offset:-2px}
.cap-tier:disabled{cursor:not-allowed;opacity:.45}
@media (prefers-reduced-motion:reduce){
  .cap-fill,.cap-knob{transition:none}
}
/* 弹窗：搜索 + 长列表，不再把页面撑成一米长 */
.cap-modal{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:60;
  display:flex;justify-content:center;padding:24px;
  overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain}
/* 多数弹窗渲染在 .roost-scroll-body 里；查找弹窗是它的同级节点（见下方父层那条）。
   **主防线**是下面两条：小弹窗靠 :has() 锁住底层唯一滚动区，整页弹窗由
   RoostPage 加 .is-locked；都是纯 CSS，弹窗卸载自动解锁，不用挂 effect。
   **兜底**（不依赖 :has()）：遮罩用 overflow-y:auto 自己接住滚轮，滚到边界
   被 overscroll-behavior:contain 截断，不会 chaining 给祖先。
   ⚠️ 不能写成 overflow:hidden —— 不可滚动的容器不消费滚轮，Chromium 会
   直接滚祖先，contain 也就永远不触发。 */
.roost-scroll-body:has(.cap-modal){overflow:hidden}
/* 查找弹窗是 .roost-scroll-body 的同级节点，上面那条 :has() 够不着；
   在共同父层再兜一条，纯 CSS，弹窗卸载自动解锁 */
.roost-root:has(.cap-modal) .roost-scroll-body{overflow:hidden}
.roost-scroll-body.is-locked{overflow:hidden}
/* 底色必须跟着主题令牌走：原来写 var(--bg, 深色兜底) 时 --bg 在本页根本没定义，
   永远取深色兜底；浅色模式下文字是深色，就成了「深底深字」几乎看不见（2026-11-11 截图）。
   用 --dsw-alias-bg-base 和 .roost-root 同一层底色，层次交给边框和投影。 */
.cap-modal-b{background:var(--dsw-alias-bg-base, #1b1b1b);
  box-shadow:0 16px 48px rgba(0,0,0,.38);
  border:1px solid var(--line-soft);border-radius:12px;
  width:min(760px,100%);max-height:min(78vh,720px);display:flex;flex-direction:column;overflow:hidden;
  margin:auto}
.cap-modal-h{display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid var(--line-soft)}
.cap-modal-h .t{flex:1 1 auto;font-size:13.5px;font-weight:640;min-width:0}
.cap-modal-s{padding:10px 16px;border-bottom:1px solid var(--line-soft)}
.cap-modal-s input{width:100%}
.cap-modal-c{padding:10px 16px 16px;overflow:auto;flex:1 1 auto;min-height:0;
  overscroll-behavior:contain}
/* 人格行：左两行文字、右一排动作。窗口窄时优先保住名字 */
.roost-acts{flex:0 0 auto;display:flex;gap:6px;align-items:center}

/* ── 人格页（pv-*）─────────────────────────────────────────────
   这一页的主体是「一份 200 行的清单」。原来每行四个同级按钮平铺，
   一屏就有几十个按钮，名字被按钮抢走注意力；搜索框也没有，
   200 个人格只能靠肉眼滚。以下分组按「先答案、再工具、后清单」排。 */
.pv-top{display:flex;flex-direction:column;gap:11px;margin-bottom:16px}
.pv-k{flex:0 0 auto;font-size:11px;font-weight:650;letter-spacing:.04em;
  color:var(--dsw-alias-label-secondary,inherit)}
.pv-name{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.pv-name .roost-input{flex:1 1 180px;max-width:360px}
/* 身份卡：与上下「记忆继承」「正在看」一样有内边距/卡片底，名字标签不再贴外沿。
   刻意不复用 .roost-sec —— 它没有折叠开关，会被「分节数=折叠数」的测试抓到。 */
.pv-name-sec{margin-top:0;padding:14px 16px;border:1px solid var(--line-soft);
  border-radius:var(--radius-card);background:var(--roost-card-fill,var(--card-fill));box-shadow:var(--shadow-card)}
.pv-name-sec .pv-hint{margin-top:4px}
.pv-hint{font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-tertiary,inherit);
  margin-top:-7px}
/* 当前生效：先给一个确定答案，再把两个作用域摆开 */
.pv-now{display:flex;flex-direction:column;gap:10px;padding:11px 13px;border-radius:11px;
  border:1px solid var(--line-soft);background:var(--surface)}
.pv-now-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.pv-now-name{font-size:14.5px;font-weight:650;letter-spacing:-.01em}
.pv-sels{display:grid;grid-template-columns:repeat(auto-fit,minmax(196px,1fr));gap:10px}
.pv-sel{display:flex;flex-direction:column;gap:4px;min-width:0}
.pv-sel .roost-input{max-width:none}
.pv-sel-h{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap}
.pv-sel-k{font-size:11.5px;color:var(--dsw-alias-label-secondary,inherit)}
.pv-sel-d{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit)}
/* 工具条：搜索占主位，动作靠右，不与列表标题抢一行 */
.pv-bar{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:0 0 6px}
.pv-bar .roost-input{flex:1 1 220px;min-width:130px;max-width:420px}
/* 第二行：只说数量与状态，别和搜索框抢一行 */
.pv-sub{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0 0 8px;min-height:16px}
.pv-count{font-size:11.5px;color:var(--dsw-alias-label-tertiary,inherit);
  font-variant-numeric:tabular-nums;margin-right:auto}
.pv-sub .roost-btn{padding:2px 9px;font-size:11.5px}
/* 新建/粘贴导入：虚线框，表示「这是就地展开的一块，不是常驻区域」 */
.pv-new{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:0 0 8px;
  padding:9px 10px;border-radius:10px;border:1px dashed var(--line-soft);background:var(--surface)}
.pv-new .roost-input{flex:1 1 190px;max-width:320px}
/* 清单：卡片行；次要操作默认 62% 不透明度，指到/聚焦才全额
   —— 这样默认视觉里每行只剩「名字 + 一个主操作」，可点性没变 */
.pv-list{display:flex;flex-direction:column;gap:1px;padding:2px 0;
  max-height:min(52vh,520px);overflow-y:auto;overscroll-behavior:contain;
  scrollbar-width:thin;border-radius:10px}
.pv-list::-webkit-scrollbar{width:8px}
.pv-list::-webkit-scrollbar-track{background:transparent}
.pv-list::-webkit-scrollbar-thumb{background:color-mix(in srgb,currentColor 16%,transparent);
  border-radius:6px;border:2px solid transparent;background-clip:content-box}
.pv-list:hover::-webkit-scrollbar-thumb{background:color-mix(in srgb,currentColor 30%,transparent);
  background-clip:content-box}
.pv-row{display:flex;align-items:center;gap:12px;padding:7px 10px;border-radius:10px;
  border:1px solid transparent;transition:background .14s ease,border-color .14s ease}
.pv-row:hover{background:var(--hover);border-color:var(--line-soft)}
.pv-row.is-cur{background:color-mix(in srgb,var(--accent) 8%,transparent);
  border-color:color-mix(in srgb,var(--accent) 30%,transparent)}
.pv-row.is-edit{border-color:var(--line);background:var(--hover)}
.pv-row .t{flex:1;min-width:0}
.pv-nm{font-size:13px;font-weight:600;line-height:1.45;overflow-wrap:anywhere}
.pv-row.is-cur .pv-nm{font-weight:650}
/* 状态标签跟在名字后面：一行里读成「名字 · 状态」，不用再去右边对照 */
.pv-nm .roost-pill{margin-left:7px;font-weight:400;vertical-align:1px}
/* 仓库里有、本地没装的：名字降一档字重，和已经装好的区分开
   （顺序上它们本来就在后面，这里只做轻微提示，不做成"禁用"的样子） */
.pv-row.is-repo .pv-nm{font-weight:500}
/* 清单里的分组头：解释"从这里开始是还没装的" */
.pv-group{display:flex;align-items:center;gap:9px;margin:10px 0 3px;padding:0 10px;
  font-size:11px;letter-spacing:.02em;color:var(--dsw-alias-label-tertiary,inherit)}
.pv-group::after{content:'';flex:1;height:1px;background:var(--line-soft)}
.pv-alias{font-size:11px;font-weight:400;margin-left:6px;
  color:var(--dsw-alias-label-tertiary,inherit)}
.pv-meta{font-size:11px;line-height:1.55;overflow-wrap:anywhere;
  color:var(--dsw-alias-label-tertiary,inherit)}
.pv-acts{flex:0 0 auto;display:flex;gap:2px;align-items:center}
/* 次要项只比主操作轻一点，别淡到像禁用；指到这一行或键盘聚焦才给全额。
   真禁用仍回 0.4，否则 0.85 会把禁用态和正常态抹成一样。 */
.pv-acts .roost-btn:not(.pv-main):not(:disabled),.pv-acts .pv-del:not(:disabled){opacity:.85;
  transition:opacity .14s ease}
.pv-acts .roost-btn:disabled,.pv-acts .pv-del:disabled{opacity:.4;cursor:not-allowed}
.pv-row:hover .pv-acts .roost-btn,.pv-row:focus-within .pv-acts .roost-btn,
.pv-row:hover .pv-acts .pv-del,.pv-row:focus-within .pv-acts .pv-del{opacity:1}
.pv-acts .roost-btn{padding:3px 9px;border-color:transparent;background:transparent;
  font-size:11.5px;color:var(--dsw-alias-label-primary,inherit)}
.pv-acts .roost-btn:hover:not(:disabled){background:var(--hover);
  border-color:var(--line-soft);color:var(--dsw-alias-label-primary,inherit)}
.pv-acts .roost-btn.armed{background:var(--bad);border-color:var(--bad);color:#fff}
/* 每行只有一个主操作（用这个 / 更新 / 装上），只有它带边框 */
.pv-acts .pv-main{border-color:var(--line);color:inherit}
.pv-acts .pv-del .roost-btn:hover:not(:disabled){color:var(--bad);
  border-color:color-mix(in srgb,var(--bad) 45%,transparent)}
/* 长篇说明折叠：默认收起，需要时展开，不再把人推到页底 */
.pv-help{margin-top:16px;border-top:1px solid var(--line-soft);padding-top:9px}
.pv-help summary{display:flex;align-items:center;gap:7px;cursor:pointer;list-style:none;
  font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}
.pv-help summary::-webkit-details-marker{display:none}
.pv-help summary::before{content:'›';font-size:15px;line-height:1;display:inline-block;
  transition:transform .14s ease}
.pv-help[open] summary::before{transform:rotate(90deg)}
.pv-help summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:5px}
.pv-empty{padding:14px 10px;font-size:12px;line-height:1.7;text-align:center;
  color:var(--dsw-alias-label-tertiary,inherit)}
/* 预览（装之前先读正文）：和「当前人格」卡片同一套底，别用 currentColor 描边把整页割开 */
.pv-preview{margin:2px 0 8px;padding:11px 12px;border-radius:10px;
  border:1px solid var(--line-soft);background:var(--surface)}
/**
 * 窄栏适配走**容器查询**，不走媒体查询。
 *
 * 这是侧边栏：面板可能只有 400px 宽，而浏览器窗口是 1440——
 * 媒体查询量的是**视口**，这种情况下永远不触发，按钮就一路溢出到看不见。
 * 容器查询量的是这一页自己的宽度，两种情形都对。
 */
.pv-root{container-type:inline-size}
@container (max-width:560px){
  /* 一行放不下四个动作时，动作行整体折到下一行、右对齐；名字拿到整行 */
  .pv-row{flex-wrap:wrap;row-gap:2px}
  .pv-acts{width:100%;justify-content:flex-end}
  .pv-bar .roost-input{flex:1 1 100%;max-width:none}
  .pv-sels{grid-template-columns:1fr}
  .pv-now-name{font-size:13.5px}
}
/* 编辑区顶部的「你改过这份」提示：带一个覆盖动作，所以用警示色而不是红 */
.pv-warn{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:9px;
  padding:8px 11px;border-radius:9px;font-size:11.5px;line-height:1.65;
  border:1px solid color-mix(in srgb,var(--warn) 40%,transparent);
  background:color-mix(in srgb,var(--warn) 8%,transparent)}
.pv-warn span{flex:1;min-width:0}

/* ── 概览用的统计块与故障条 ──
   尺寸与配色严格对齐 dsh-context 的 .lc-stat + .lc-ov-kpi：
   gap 8 · padding 8 · radius 8 · label/sub 11px · value 20px · 三行居中。
   底色跟页面一致，只留 1px 细边框，不再垫一层 --surface。 */
/* 六宫格固定 3 列 2 行：对方 overview.css 的 .lc-ov-kpis 用 repeat(3,minmax(0,1fr)) */
.roost-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.roost-stat{display:flex;flex-direction:column;align-items:center;text-align:center;
  gap:2px;padding:8px;border-radius:8px;min-width:0;
  border:1px solid var(--line);background:var(--dsw-alias-bg-base, transparent);
  transition:border-color .16s ease}
.roost-stat:hover{border-color:var(--dsw-alias-label-tertiary, var(--line))}
.roost-stat b{font-size:20px;font-weight:600;letter-spacing:-.02em;line-height:1.2;
  font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,inherit);
  max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.roost-stat span{font-size:11px;color:var(--dsw-alias-label-secondary,inherit);line-height:1.4;
  max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* 三行统计卡：小标题 / 大数字 / 副标题（对齐 dsh-context 的读法） */
.roost-stat .k{font-weight:600}
.roost-stat .sub{font-weight:400}
/* ── 概览洞察区：网格 / 尺寸 / 配色 / 动效严格对齐 dsh-context overview.css ──
   .lc-ov-first 两列 gap 10、.lc-ov-stats 两列、.lc-ov-tiles 四列且每卡 280px 高、
   .lc-card padding 10px 12px、热力格 20x20、柱宽 10px、字号 9~11px。 */
.ov-first{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-bottom:10px}
.ov-stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-bottom:10px}
.ov-tiles{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;align-items:stretch}
/* 只给下限不锁死高度：280px 配 overflow:hidden 会把 7 行热力格和悬停气泡整条裁掉，
   看起来就是「超框就没了」。四张卡由 grid 的 align-items:stretch 自动对齐高度。 */
.ov-tile{display:flex;flex-direction:column;min-height:280px;min-width:0;overflow:visible}
.ov-panel{border:1px solid var(--line);border-radius:8px;
  background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base,transparent));
  padding:10px 12px;min-width:0;box-sizing:border-box;
  transition:border-color .2s ease,background-color .2s ease,box-shadow .2s ease}
.ov-panel:hover{border-color:var(--dsw-alias-label-secondary,var(--line));
  background:var(--dsw-alias-interactive-bg-hover,var(--hover));
  box-shadow:0 6px 18px rgba(0,0,0,.14)}
.ov-panel h4{margin:0;font-size:12px;font-weight:600;
  color:var(--dsw-alias-label-primary,inherit)}
.ov-cap{font-size:10.5px;color:var(--dsw-alias-label-secondary,inherit);
  margin:2px 0 8px;line-height:1.4}
.ov-bars{display:flex;align-items:flex-end;gap:6px;height:104px;border-bottom:1px solid var(--line-soft)}
.ov-bar{flex:1 1 0;min-width:0;height:100%;display:flex;flex-direction:column;
  justify-content:flex-end;align-items:center;gap:3px}
.ov-bar i{display:block;width:10px;border-radius:3px 3px 0 0;
  background:#3b82f6;min-height:2px;transition:opacity .2s ease,filter .2s ease}
.ov-bar:hover i{filter:brightness(1.15)}
.ov-bar b,.ov-bar span{font-size:9px;font-weight:500;line-height:1.2;
  font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,inherit);white-space:nowrap}
.ov-donut-row{display:flex;align-items:center;gap:14px;min-width:0}
.ov-donut{flex:0 0 auto;width:80px;height:80px}
.ov-donut .ov-seg{transition:opacity .2s ease}
.ov-donut:hover .ov-seg{opacity:.35}
.ov-donut .ov-seg:hover{opacity:1}
.ov-legend{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:5px}
.ov-legend>div{display:flex;align-items:center;gap:6px;font-size:11px;min-width:0;
  border-radius:6px;padding:1px 6px;margin:0 -6px;transition:background-color .2s ease}
.ov-legend>div:hover{background:var(--hover)}
.ov-legend i{width:8px;height:8px;border-radius:2px;flex:0 0 auto}
.ov-legend .t{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ov-legend .v{flex:0 0 auto;font-variant-numeric:tabular-nums;opacity:.8}
/* 对方 .lc-heat-cell 是 20x20 固定格。八周七行共 56 格，
   格子若跟着卡宽涨到 40px，七行就塞不进卡片被裁（2026-11-11 截图）。
   用 max-width 封顶 20px、窄卡再等比缩小，七行始终完整可见。 */
.ov-heat{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:3px;justify-items:center}
.ov-heat i{display:block;width:100%;max-width:20px;aspect-ratio:1;border-radius:20%;
  background:color-mix(in srgb,var(--dsw-alias-label-secondary,inherit) 16%,transparent);
  transition:box-shadow .2s ease,transform .2s ease}
.ov-heat i:hover{box-shadow:0 0 0 1.5px color-mix(in srgb,#3b82f6 70%,transparent);
  transform:scale(1.12)}
.ov-rowline{display:flex;gap:8px;align-items:baseline;font-size:11px;padding:3px 0;min-width:0}
.ov-rowline .t{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ov-rowline .v{flex:0 0 auto;font-variant-numeric:tabular-nums;opacity:.8}
.ov-empty{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);padding:6px 0}
/* 193 · U65-3 用量图形化：范围 chips / 趋势柱 / 横向条 / 命中率条 / 数据表回退 */
.usage-figure{margin:0;min-width:0}
.usage-figure-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.usage-figcap{font-size:10.5px;color:var(--dsw-alias-label-secondary,inherit);line-height:1.4}
.usage-range{display:flex;gap:2px;padding:1px;border:1px solid var(--line-soft);border-radius:6px;background:var(--field,transparent);flex:none}
.usage-range-btn{border:0;background:transparent;font:inherit;font-size:10.5px;line-height:1;padding:3px 7px;border-radius:5px;cursor:pointer;white-space:nowrap;color:var(--dsw-alias-label-secondary,inherit);transition:background-color .2s ease,color .2s ease}
.usage-range-btn:hover{background:var(--hover);color:var(--dsw-alias-label-primary,inherit)}
.usage-range-btn[data-on="1"]{background:var(--dsw-alias-button-primary-fill,var(--accent));color:var(--dsw-alias-label-primary-foreground,#fff)}
.usage-range-btn:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.usage-bars{display:grid;gap:2px;height:104px;align-items:end;border-bottom:1px solid var(--line-soft);margin-top:6px}
.usage-bar{height:100%;min-width:0;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:2px}
.usage-bar i{display:block;width:100%;max-width:10px;border-radius:3px 3px 0 0;background:#3b82f6;min-height:2px;transition:opacity .2s ease,filter .2s ease}
.usage-bar:hover i{filter:brightness(1.15)}
.usage-bar span{font-size:9px;line-height:1.2;color:var(--dsw-alias-label-secondary,inherit);white-space:nowrap;font-variant-numeric:tabular-nums}
.usage-axis{display:flex;justify-content:space-between;gap:6px;font-size:9px;color:var(--dsw-alias-label-tertiary,inherit);margin-top:3px;font-variant-numeric:tabular-nums}
.usage-table{margin-top:8px;font-size:11px}
.usage-table summary{cursor:pointer;color:var(--dsw-alias-label-secondary,inherit);outline:none}
.usage-table summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}
.usage-table table{width:100%;border-collapse:collapse;margin-top:6px;font-size:10.5px;font-variant-numeric:tabular-nums}
.usage-table th,.usage-table td{padding:3px 6px;border-bottom:1px solid var(--line-soft);text-align:right;white-space:nowrap}
.usage-table th:first-child,.usage-table td:first-child{text-align:left}
.usage-table th{font-weight:600;color:var(--dsw-alias-label-secondary,inherit)}
.usage-hit{margin-top:8px}
.usage-hit-head{display:flex;justify-content:space-between;gap:8px;font-size:10.5px;color:var(--dsw-alias-label-secondary,inherit);margin-bottom:3px}
.usage-hit-head b{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,inherit)}
.usage-track{flex:1 1 auto;min-width:0;height:8px;border-radius:999px;overflow:hidden;background:color-mix(in srgb,var(--dsw-alias-label-secondary,inherit) 16%,transparent)}
.usage-track i{display:block;height:100%;border-radius:999px;background:#3b82f6;transition:width .2s ease}
.usage-hrow{display:flex;align-items:center;gap:8px;min-width:0;font-size:11px;padding:3px 0}
.usage-hlabel{flex:0 0 96px;max-width:96px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.usage-hval,.usage-hpct,.usage-hyuan{flex:0 0 auto;font-variant-numeric:tabular-nums;opacity:.85;font-size:10.5px;white-space:nowrap}
.usage-hval{min-width:44px;text-align:right}
.usage-hpct{min-width:42px;text-align:right}
.usage-hyuan{min-width:54px;text-align:right}
.usage-priced-note{margin-top:0}
/* 会话筛选与卡片：尺寸、字号、圆角、过渡对齐 dsh-context overview.css 的
   lc-ov-search / lc-ov-cover / lc-gran / lc-ov-chip / lc-ov-grid / lc-ov-session。
   卡内指标换成我们自己的四类 Token 与 DSH 会话号，不照搬费用或上下文占用。 */
.ov-count{display:inline-block;padding:1px 7px;border-radius:8px;
  background:var(--field,transparent);font-size:11px;font-variant-numeric:tabular-nums;
  color:var(--dsw-alias-label-secondary,inherit)}
.ov-filter{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px}
.ov-filter .roost-input{width:auto}
.ov-filter .ov-search{flex:1 1 160px;min-width:0;padding:4px 10px;font-size:12px}
.ov-filter .ov-cover{flex:none;padding:4px 8px;border-radius:6px;font-size:12px}
/* 数据页（266）：库切换行的表下拉外层与内层按钮同宽同高、一个圆角框里放
   文字 + ▾；筛选行按控件类型分配宽度，窄面板自然换行且整组不超出面板。
   只作用于 db-lib-bar / db-filter-bar，不改全局 .ov-filter 的其它页。 */
.ov-filter.db-lib-bar .roost-dropdown-btn{width:100%;box-sizing:border-box}
.db-filter-bar .roost-input{width:auto;min-width:0}
.db-filter-bar .roost-input.ov-search{flex:1 1 160px;min-width:120px}
.db-filter-bar .db-date{flex:none;width:142px}
.db-filter-bar .db-chat-id{flex:1 1 180px;min-width:140px}
.db-filter-bar .db-kind{flex:0 1 110px;min-width:90px}
.db-filter-bar .roost-btn{flex:none}
.ov-gran{display:flex;gap:2px;padding:1px;border:1px solid var(--line-soft);
  border-radius:6px;background:var(--field,transparent)}
.ov-gran button{border:0;background:transparent;font:inherit;font-size:11px;line-height:1;
  padding:3px 8px;border-radius:5px;cursor:pointer;white-space:nowrap;
  color:var(--dsw-alias-label-secondary,inherit);
  transition:background-color .2s ease,color .2s ease}
.ov-gran button:hover{background:var(--hover);color:var(--dsw-alias-label-primary,inherit)}
.ov-gran button[data-on="1"]{background:var(--dsw-alias-button-primary-fill,var(--accent));
  color:var(--dsw-alias-label-primary-foreground,#fff)}
.ov-groups{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 10px}
.ov-chip{display:inline-flex;align-items:baseline;gap:5px;
  border:1px solid var(--line-soft);background:transparent;
  color:var(--dsw-alias-label-secondary,inherit);font:inherit;
  font-size:11px;line-height:1.5;padding:2px 10px;border-radius:999px;
  cursor:pointer;max-width:220px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  transition:background-color .2s ease,border-color .2s ease,color .2s ease}
.ov-chip:hover{background:var(--hover);color:var(--dsw-alias-label-primary,inherit)}
.ov-chip[data-on="1"]{background:var(--dsw-alias-button-primary-fill,var(--accent));
  border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff)}
.ov-chip .n{font-variant-numeric:tabular-nums;opacity:.65;font-size:10px}
.ov-chip[data-on="1"] .n{opacity:.85}
.ov-sessions{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:10px}
.ov-card{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:10px;
  border:1px solid var(--line);
  background:var(--dsw-alias-bg-layer-1,transparent);
  min-width:0;cursor:pointer;text-align:left;font:inherit;color:inherit;
  transition:border-color .2s ease,background-color .2s ease,box-shadow .2s ease}
.ov-card:hover{border-color:var(--dsw-alias-label-secondary,var(--line));
  background:var(--dsw-alias-interactive-bg-hover,var(--hover));
  box-shadow:0 6px 18px rgba(0,0,0,.14)}
.ov-card[data-today="1"]{border-color:color-mix(in srgb,#3b82f6 65%,transparent)}
.ovc-head{display:flex;align-items:flex-start;gap:6px;min-width:0}
.ovc-dot{flex:none;width:7px;height:7px;border-radius:50%;background:#22c55e;margin-top:5px}
.ovc-title{flex:1 1 auto;min-width:0;font-size:12px;font-weight:600;line-height:1.4;
  overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;
  overflow-wrap:anywhere}
.ovc-tag{flex:none;font-size:10px;line-height:1.5;color:#3b82f6;
  border:1px solid color-mix(in srgb,#3b82f6 45%,transparent);border-radius:4px;padding:0 4px}
.ovc-times{flex:none;display:flex;flex-direction:column;align-items:flex-end;gap:1px}
.ovc-times span{font-size:10px;line-height:1.4;white-space:nowrap;
  color:var(--dsw-alias-label-secondary,inherit);font-variant-numeric:tabular-nums}
.ovc-crumb{display:flex;align-items:center;gap:5px;min-width:0;font-size:11px;
  color:var(--dsw-alias-label-secondary,inherit);white-space:nowrap;overflow:hidden}
.ovc-proj{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;line-height:1.6;
  color:var(--dsw-alias-label-primary,inherit);
  background:color-mix(in srgb,var(--dsw-alias-label-secondary,inherit) 16%,transparent);
  border-radius:999px;padding:0 8px}
.ovc-body{display:flex;gap:14px;align-items:center;min-width:0}
.ovc-ring{flex:0 0 auto;width:64px;height:64px;position:relative}
.ovc-ring svg{display:block;width:64px;height:64px}
.ovc-ring .ov-seg{transition:opacity .2s ease}
.ovc-ring:hover .ov-seg{opacity:.35}
.ovc-ring .ov-seg:hover{opacity:1}
.ovc-mid{position:absolute;inset:0;display:flex;flex-direction:column;
  align-items:center;justify-content:center;pointer-events:none;line-height:1.2}
.ovc-mid b{font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;
  max-width:60px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ovc-mini{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:3px}
.ovc-mini>div{display:flex;justify-content:space-between;align-items:baseline;gap:6px;font-size:11px}
/* 值不参与收缩：窄卡里宁可把标签省略，也不能让三行数值全被挤成空白 */
.ovc-mini .l{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;
  white-space:nowrap;color:var(--dsw-alias-label-secondary,inherit)}
.ovc-mini .v{flex:0 0 auto;max-width:52%;overflow:hidden;text-overflow:ellipsis;
  white-space:nowrap;text-align:right;font-weight:600;font-variant-numeric:tabular-nums}
.ovc-preview{display:flex;align-items:baseline;gap:6px;margin-top:auto;padding-top:6px;
  border-top:1px solid color-mix(in srgb,var(--line) 60%,transparent);min-width:0}
.ovc-preview .l{flex:none;font-size:10px;color:var(--dsw-alias-label-secondary,inherit)}
.ovc-preview .v{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;
  white-space:nowrap;font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.ov-pager{display:flex;align-items:center;justify-content:center;gap:10px;margin-top:12px;font-size:11px}
.ov-pager button{flex:none;width:26px;height:22px;display:flex;align-items:center;
  justify-content:center;border:1px solid var(--line-soft);background:transparent;color:inherit;
  border-radius:6px;font:inherit;line-height:1;cursor:pointer;
  transition:border-color .2s ease,background-color .2s ease}
.ov-pager button:hover:enabled{background:var(--hover)}
.ov-pager button:disabled{opacity:.4;cursor:default}
/* 悬停气泡：对应对方 .lc-hovertip / .lc-stat-tip。
   居中而非左对齐，最右一列格子 hover 时气泡不会整条甩到卡片外面被裁掉。 */
.ov-tipbox{position:relative}
.ov-tipbox[data-tip]:hover::after,
.ov-tipbox[data-tip][data-tip-open="1"]::after{content:attr(data-tip);position:absolute;left:50%;
  transform:translateX(-50%);bottom:calc(100% + 6px);z-index:40;
  max-width:min(180px,50vw);width:max-content;white-space:normal;
  padding:6px 9px;border-radius:6px;
  background:var(--dsw-alias-bg-layer-2,#22242a);border:1px solid var(--line);
  color:var(--dsw-alias-label-primary,inherit);font-size:10.5px;line-height:1.5;
  box-shadow:0 6px 20px rgba(0,0,0,.28);pointer-events:none}
/* 热力格首列与末列的气泡贴边展开，别居中甩出卡片被滚动容器裁掉 */
.ov-heat i:nth-child(8n+1).ov-tipbox:hover::after,
.ov-heat i:nth-child(8n+2).ov-tipbox:hover::after,
.ov-heat i:nth-child(8n+1).ov-tipbox[data-tip-open="1"]::after,
.ov-heat i:nth-child(8n+2).ov-tipbox[data-tip-open="1"]::after{left:0;transform:none}
.ov-heat i:nth-child(8n).ov-tipbox:hover::after,
.ov-heat i:nth-child(8n).ov-tipbox[data-tip-open="1"]::after{left:auto;right:0;transform:none}
@keyframes ov-in{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}
.ov-first>*,.ov-stats>*,.ov-tiles>*,.ov-sessions>*{animation:ov-in .28s ease both}
.ov-first>*:nth-child(2),.ov-stats>*:nth-child(2){animation-delay:.06s}
.ov-tiles>*:nth-child(2),.ov-sessions>*:nth-child(2){animation-delay:.05s}
.ov-tiles>*:nth-child(3),.ov-sessions>*:nth-child(3){animation-delay:.1s}
.ov-tiles>*:nth-child(4),.ov-sessions>*:nth-child(4){animation-delay:.15s}
/* 对方在 932px 退单列，但本面板内容区只有 812px；照抄会永远单列。
   主栏里保持并排，窄栏分别退单列：ov-stats 与 ov-sessions 700px、ov-first 620px。 */
@container (max-width:700px){
  .ov-stats{grid-template-columns:minmax(0,1fr)}
  .ov-sessions{grid-template-columns:minmax(0,1fr)}
}
@container (max-width:640px){.ov-tiles{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container (max-width:620px){.ov-first{grid-template-columns:minmax(0,1fr)}}
@container (max-width:560px){.ov-tiles{grid-template-columns:minmax(0,1fr)}}
@media (prefers-reduced-motion:reduce){
  .ov-first>*,.ov-stats>*,.ov-tiles>*,.ov-sessions>*{animation:none}
  .ov-panel,.ov-card,.ov-chip,.ov-bar i,.ov-heat i,.ov-gran button,
  .ov-donut .ov-seg,.ovc-ring .ov-seg,.usage-range-btn,.usage-bar i,.usage-track i{transition:none}
}
.roost-banner{display:flex;flex-direction:column;gap:3px;padding:12px 16px;margin-bottom:16px;
  border-radius:12px;border:1px solid var(--line-soft);background:var(--surface)}
.roost-banner.bad{border-color:color-mix(in srgb,var(--bad) 45%,transparent);
  background:color-mix(in srgb,var(--bad) 9%,transparent)}
/* 有新版是「建议动作」，不是故障：用 warn 色，别和 .bad 抢同一套红 */
.roost-banner.warn{border-color:color-mix(in srgb,var(--warn) 42%,transparent);
  background:color-mix(in srgb,var(--warn) 9%,transparent)}
/* 横幅里的手动命令：一行等宽字 + 复制按钮，窄屏时按钮换到下一行 */
.roost-cmd{display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap;margin-top:8px}
.roost-cmd>code{flex:1 1 240px;min-width:0;margin:0;padding:6px 8px;border-radius:8px;
  background:color-mix(in srgb,var(--line-soft) 55%,transparent);font-size:11px;
  line-height:1.6;word-break:break-all;white-space:pre-wrap;
  font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace}
.roost-cmd>summary{flex:1 1 100%;cursor:pointer;font-size:11.5px;
  color:var(--dsw-alias-label-tertiary,inherit)}
.roost-banner b{font-size:13px;font-weight:600}
.roost-banner i{font-style:normal;font-size:11.5px;line-height:1.6;
  color:var(--dsw-alias-label-tertiary,inherit)}

/* ── 开关 / 芯片 / 单条记忆 / 文字链接 ── */
/* 开关是 <button>：必须 appearance:none + 自带底色，否则深色下会露出
   UA 的 ButtonFace 浅色皮（2026-11-11 截图里轨道整个发白）。 */
/* 开关颜色一律写死，不碰 DSH 变量：
   ① --dsw-alias-brand-primary 在深色主题下被映射成 --dsw-alias-label-primary
      （主文字色 = 白），拿 --accent 做填充会得到纯白开关（2026-11-11 实测）；
   ② 纯 color-mix / 变量链一旦不被支持，background 整条失效，<button>
      会露出 UA 样式表里的 ButtonFace 白底。 */
.roost-switch{position:relative;width:32px;height:18px;border-radius:9px;
  border:1px solid #4a5060;
  appearance:none;-webkit-appearance:none;
  background:#313640;
  cursor:pointer;padding:0;flex:0 0 auto;
  transition:background .16s ease,border-color .16s ease,box-shadow .16s ease}
.roost-switch::after{content:'';position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;
  background:#c9cedb;
  transition:transform .16s cubic-bezier(.2,.8,.2,1),background .16s ease}
/* 开启态：DSH 品牌蓝（该变量在 app.asar 里的 fallback 值），深色里一眼看出开了 */
.roost-switch[data-on="1"]{background:#4d6bfe;border-color:#4d6bfe;
  box-shadow:0 0 0 2px rgba(77,107,254,.24)}
.roost-switch[data-on="1"]::after{transform:translateX(14px);background:#fff}
.roost-switch:focus-visible{outline:2px solid #4d6bfe;outline-offset:2px}
.roost-switch:disabled{opacity:.4;cursor:not-allowed}
@media (prefers-color-scheme: light){
  .roost-switch{background:#d5d9e2;border-color:#b9bec9}
  .roost-switch::after{background:#697080}
}
.roost-chip{padding:3px 10px;border-radius:20px;border:1px solid var(--line-soft);background:transparent;
  color:inherit;font:inherit;font-size:12px;cursor:pointer;transition:background .14s,border-color .14s}
.roost-chip:hover{background:var(--hover)}
.roost-chip[data-on="1"]{border-color:var(--accent);font-weight:600;
  background:color-mix(in srgb,var(--accent) 14%,transparent)}
.roost-chip[data-on="1"]:hover{filter:brightness(1.06)}
/* 档位预设按能碰到的东西分级上色：只读最轻、全权最重，一眼看出放开到哪一层 */
.roost-chip[data-on="1"][data-role="inherit"]{border-color:var(--accent);
  background:color-mix(in srgb,var(--accent) 14%,transparent)}
.roost-chip[data-on="1"][data-role="chat"]{border-color:#94a3b8;
  background:color-mix(in srgb,#94a3b8 20%,transparent)}
.roost-chip[data-on="1"][data-role="read"]{border-color:#22c55e;
  background:color-mix(in srgb,#22c55e 18%,transparent)}
.roost-chip[data-on="1"][data-role="work"]{border-color:#eab308;
  background:color-mix(in srgb,#eab308 22%,transparent)}
.roost-chip[data-on="1"][data-role="all"]{border-color:#ef4444;
  background:color-mix(in srgb,#ef4444 18%,transparent)}
.roost-fact{display:flex;gap:8px;align-items:flex-start;padding:5px 0;font-size:12.5px;
  border-top:1px solid var(--line-soft)}
.roost-fact:first-child{border-top:none}
.roost-fact span{flex:1;min-width:0;word-break:break-word}
.roost-fact-x{flex:0 0 auto;border:none;background:transparent;color:inherit;opacity:.65;cursor:pointer;
  font:inherit;font-size:14px;line-height:1;padding:2px 5px;border-radius:5px}
/* 删除只在鼠标移到这一行时才显眼：平时淡到几乎看不见，避免误点 */
.roost-fact:hover .roost-fact-x,.roost-fact-x:focus-visible{opacity:.75}
.roost-fact-x:hover{opacity:1;color:var(--bad);background:var(--hover)}
.roost-fact-x:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
@media (hover:none){.roost-fact-x{opacity:.65}}
/* 危险动作：平时和普通按钮一样（列表里挂一排红框非常吵），点一下才变红。
   这里只改边框、不要写 color:inherit——那会盖掉上面「能按的按钮用主文字色」，
   继承到淡色父级后卸载/重装按钮看着像禁用（主人 2026-11-24 反馈）。
   真禁用由 .roost-btn:disabled 的 opacity 负责，armed 由下面的白字负责。 */
.roost-btn.danger{border-color:var(--line)}
.roost-btn.armed{background:var(--bad);border-color:var(--bad);color:#fff}
/* 2026-11-25（主人要求）：卸载重装要显眼——实心红，不能和普通按钮长一个样。
   只给这一处用（另一处是「只卸载」的描边红），**不动 .roost-btn.danger
   的默认口径**：列表里那些危险动作照样「点一下才变红」，
   否则整页挂一排红按钮反而没人当真。
   用 .roost-btn.roost-danger（0,2,0）才压得住上面那条
   .roost-btn:not(:disabled) 的主文字色，否则白字会被它盖掉。 */
.roost-btn.roost-danger,
.roost-primary.roost-danger{background:var(--bad);border-color:var(--bad);color:#fff}
.roost-danger:hover:not(:disabled){filter:brightness(1.1)}
.roost-danger.armed{background:color-mix(in srgb,var(--bad) 78%,#000);border-color:var(--bad);color:#fff}
.roost-link{border:none;background:transparent;color:var(--accent);font:inherit;font-size:11.5px;
  cursor:pointer;padding:0 2px;text-decoration:underline;text-underline-offset:2px}
.roost-link:hover{filter:brightness(1.12)}

/* 条形（只读读数，不是滑块：不给手柄，免得让人以为能拖） */
.roost-bar{display:flex;flex:1;height:8px;border-radius:4px;overflow:hidden;
  background:var(--dsw-alias-fill-l2, color-mix(in srgb, currentColor 13%, transparent));
  box-shadow:inset 0 0 0 1px var(--line-soft)}
/* 双向条的中轴线：用渐变画，不额外放元素（少一个绝对定位的隐患） */
.roost-bar.is-bi{
  background-image:linear-gradient(90deg,transparent 49.6%,var(--line) 49.6%,var(--line) 50.4%,transparent 50.4%)}
.roost-bar i{display:block;height:100%;border-radius:4px;background:var(--accent)}
/* 条形不做过渡：这是读数，不是会连续变化的控件；
   过渡会在数据落地那一下给元素提层，紧接着又整页重排，白白多一轮重绘 */
.roost-bar.is-bi i{background:var(--warn)}

/* ── 2026-11-11 重设计：页头字阶、窄栏收束、动效降级 ── */
.roost-title-lg{font-size:18px;font-weight:600;letter-spacing:-.02em;line-height:1.3}
.roost-sub{font-size:11.5px;line-height:1.55;
  color:var(--dsw-alias-label-tertiary,inherit);margin-top:2px}
/* 标题行：左标题 / 右快速开关。flex-wrap 是给窄栏兜底的，
   正常宽度下永远是一行 */
.roost-head-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.roost-head-quick{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
/* 问题反馈入口（2026-11-27）：与两个总开关同一组、竖线分隔。
   它是「求助」，不是设置项——混在开关中间会被当成第三个开关。 */
.roost-head-right{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-left:auto}
.roost-head-help{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;
  border:1px solid var(--line-soft);border-radius:7px;background:transparent;color:inherit;
  font:inherit;font-size:11.5px;line-height:1;cursor:pointer;opacity:.78;white-space:nowrap}
.roost-head-help:hover{opacity:1;background:color-mix(in srgb,currentColor 7%,transparent)}
.roost-head-help:focus-visible{outline:2px solid #4d6bfe;outline-offset:2px}
.roost-head-sep{width:1px;height:16px;flex:0 0 auto;background:var(--line-soft)}
/* 开关还没读回来时不渲染，但竖线在外面——它会成为最后一个子元素。
   不加这条，面板刚打开的头几百毫秒会看到「问题反馈 │」后面空着一块。 */
.roost-head-sep:last-child{display:none}
/* 反馈弹窗：编号 + 粗标题 + 行，一屏扫完；四张卡会让弹窗变成一个小页面 */
.roost-help-sec{margin-top:16px}
.roost-help-sec:first-child{margin-top:0}
.roost-help-h{display:flex;align-items:baseline;gap:8px;font-size:12.5px;font-weight:640;
  padding-bottom:6px;border-bottom:1px solid var(--line-soft)}
.roost-help-h .n{font-size:10.5px;font-weight:700;letter-spacing:.08em;
  color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}
.roost-help-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;
  padding:8px 0;border-bottom:1px dashed var(--line-soft);font-size:12px}
.roost-help-row:last-child{border-bottom:0}
.roost-help-row .l{flex:1 1 210px;min-width:0}
.roost-help-row .v{font-size:11.5px;color:var(--dsw-alias-label-tertiary,inherit);
  word-break:break-all;line-height:1.5}
.roost-help-pre{margin:4px 0 8px;padding:9px 11px;border-radius:8px;max-height:220px;overflow:auto;
  white-space:pre-wrap;word-break:break-word;font-size:11.5px;line-height:1.6;
  font-family:ui-monospace,monospace;
  background:var(--dsw-alias-fill-secondary,rgba(128,128,128,.12))}
.roost-help-q{border-bottom:1px dashed var(--line-soft);padding:7px 0}
.roost-help-q>summary{cursor:pointer;font-weight:600;font-size:12px;line-height:1.5}
.roost-help-q>div{padding:6px 0 2px;font-size:11.8px;line-height:1.65;
  color:var(--dsw-alias-label-secondary,inherit);white-space:pre-wrap}
/* 最近 error：弹窗里直接看结论，不用为了三个字跳一趟排障页。
   用 grid 而不是 flex：flex 里 auto 列的宽度随内容变，三条消息左边缘会错开；
   grid 的 max-content 取该列最宽那条，所有行对齐。
   消息单行截断 + title 看全文——同一段 stack 原样铺开会把弹窗撑成两屏。 */
.roost-help-errs{margin:0 0 6px}
.roost-help-err{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:0 8px;
  font-size:11.5px;line-height:1.6;padding:2px 0}
.roost-help-err .t{font-family:ui-monospace,monospace;
  font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary,inherit)}
.roost-help-err .m{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* 只有一行文字的（标题、加载中、没有 error）不占两列，否则会被挤到右边 */
.roost-help-err .m:only-child{grid-column:1 / -1}
.roost-head-q{display:flex;align-items:center;gap:6px;font-size:11.5px;line-height:1;
  color:var(--dsw-alias-label-secondary,inherit);cursor:pointer;white-space:nowrap}
/* 窄栏里只留开关本身：三组「文字+开关」会把页签条挤到第二屏 */
@container (max-width:620px){
  .roost-head-q span{display:none}
  .roost-head-quick{gap:10px}
  /* 反馈按钮只留问号图标：带文字会把页签条挤到第二屏 */
  .roost-head-help span{display:none}
  .roost-head-help{padding:0 7px}
}
/* 面板在窄侧栏里：统计卡回到两列，页头与页签一起收紧 */
@container (max-width:620px){
  .roost-head{padding:12px 16px 0}
  .roost-scroll-body{padding:16px 16px 40px}
  /* 窄栏里一级分组要挤进一行：4 个分组在 300px 左右刚好放得下，
     再宽一点就会把最后一个挤到第二行，看着像"系统"掉队了 */
  .roost-grp{padding:0 8px;height:28px;font-size:12px;gap:4px}
  .roost-grp svg{width:13px;height:13px}
  .roost-tab{padding:7px 9px 8px;font-size:12px}
  .roost-tab::after{left:9px;right:9px}
  /* 窄侧栏收成 2 列 3 行，和 dsh-context 在 640px 以下的做法一致 */
  .roost-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
  .roost-stat{padding:6px}
  .roost-stat b{font-size:20px}
}
/* ── 群聊页卡片（2026-11-13）───────────────────────────────────
 * 形态借 aurabot beta 的 Group 页：一张卡 = 一句说明 + 若干行，
 * 每行左边「标题 + 小字解释」、右边控件，总开关挂在卡片右上。
 *
 * 配色不跟它的海蓝（--ab-sea #3d7fd6 / --ab-foam），这里全部走本项目
 * 的主题令牌；唯一的 --g-tint 是 accent 的淡混合，深色主题会自动跟着变，
 * 不会在某天主题切换后变成一块突兀的蓝。
 */
.roost-g-card{
  --g-tint:color-mix(in srgb, var(--accent) 9%, transparent);
  /* 卡片底由外层 .roost-sec 统一提供：2026-11-24 主人恢复所有页的卡片背景，
     群聊页不再单独套一层，免得「卡片里再套卡片」。
     --g-tint 仍保留：下面的提示块/日志行还要用它。 */
  border:0;border-radius:0;background:transparent;padding:0;
}
.roost-g-desc{margin:0 0 10px;font-size:12px;line-height:1.6;
  color:var(--dsw-alias-label-secondary, inherit);opacity:.92}
.roost-g-list{margin-top:4px}
.roost-g-hint{font-size:11.5px;color:var(--dsw-alias-label-secondary, inherit);opacity:.85}
.roost-g-row{display:flex;align-items:center;gap:12px;padding:9px 0;border-top:1px solid var(--line-soft)}
.roost-g-desc + .roost-g-row{border-top:0}
.roost-g-list > .roost-g-row:first-child{border-top:0}
.roost-g-label{flex:1 1 45%;min-width:0}
.roost-g-label b{display:block;font-size:12.5px;font-weight:600}
.roost-g-label small{display:block;font-size:11.5px;line-height:1.5;margin-top:2px;
  color:var(--dsw-alias-label-secondary, inherit);opacity:.85}
.roost-g-ctl{flex:0 0 auto;display:flex;align-items:center;gap:6px;max-width:55%;flex-wrap:wrap;justify-content:flex-end}
.roost-g-num{width:76px;box-sizing:border-box;padding:5px 8px;border:1px solid var(--line);border-radius:8px;
  background:var(--field);color:inherit;font:inherit;font-size:12.5px;text-align:right}
.roost-g-num:focus,.roost-g-sel:focus,.roost-g-area:focus{outline:2px solid var(--accent);outline-offset:-1px;border-color:transparent}
.roost-g-sel{padding:5px 8px;border:1px solid var(--line);border-radius:8px;
  background:var(--field);color:inherit;font:inherit;font-size:12.5px;max-width:100%}
.roost-g-sel option{background:#1c1d22;color:#e9eaee}
.roost-g-unit{font-size:11.5px;color:var(--dsw-alias-label-secondary, inherit);opacity:.85}
.roost-g-area{width:100%;min-height:58px;padding:7px 9px;box-sizing:border-box;
  border:1px solid var(--line);border-radius:8px;background:var(--field);
  color:inherit;font:inherit;font-size:12.5px;resize:vertical}
.roost-g-note{margin-top:10px;padding:8px 10px;border-radius:8px;background:var(--g-tint);
  font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-secondary, inherit)}
/* 2.2b：决策链 / 按群覆写列表。同样只用主题令牌，浅色主题下不会冒出黑底 */
.roost-g-log{display:flex;flex-direction:column;gap:6px;margin-top:8px;max-height:260px;overflow:auto}
.roost-g-log-row{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;
  padding:6px 9px;border-radius:8px;background:var(--g-tint);font-size:11.5px;line-height:1.5}
.roost-g-log-row b{flex:0 0 auto;font-variant-numeric:tabular-nums;font-weight:600}
.roost-g-tag{flex:0 0 auto;padding:1px 6px;border:1px solid var(--line);border-radius:6px;font-size:11px}
.roost-g-log-row span:last-child{flex:1 1 160px;min-width:0;word-break:break-all}
.roost-g-ov{margin-top:8px;border-top:1px solid var(--line-soft);padding-top:8px;
  display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:11.5px}
/* 群聊页顶部快捷卡 / 页签 / 单群三态控件（2026-11-25） */
.roost-quick{margin:18px 0 0;padding:14px 16px 16px;border:1px solid var(--line-soft);
  border-radius:var(--radius-card);background:var(--roost-card-fill,var(--card-fill));
  box-shadow:var(--shadow-card)}
.roost-quick-h{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.roost-quick-h b{font-size:13px}
/* 页内三级导航（2026-11-27）：一级是药丸底、二级是下划线，三级再做小胶囊就三层一个样，
   看着像一排筛选标签而不是「这一页分成几块」。改成分段控件：一整条底槽 + 选中段浮起，
   字号与点击区域都放大，位置在这一页的顶端，一眼能看出是页内分区。 */
.roost-subtabs{display:flex;gap:2px;flex-wrap:wrap;margin:14px 0 4px;padding:3px;
  border:1px solid var(--line-soft);border-radius:10px;
  background:color-mix(in srgb,var(--line-soft) 45%,transparent)}
.roost-subtab{flex:0 0 auto;padding:7px 14px;border:0;border-radius:8px;background:transparent;
  color:var(--dsw-alias-label-secondary,inherit);cursor:pointer;font:inherit;
  font-size:13px;font-weight:500;white-space:nowrap;
  transition:background .15s ease,color .15s ease,box-shadow .15s ease}
.roost-subtab:hover{color:var(--dsw-alias-label-primary,inherit);
  background:color-mix(in srgb,var(--line-soft) 55%,transparent)}
.roost-subtab:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.roost-subtab[data-on="1"]{color:var(--dsw-alias-label-primary,inherit);font-weight:600;
  background:var(--roost-card-fill,var(--card-fill));box-shadow:0 1px 4px var(--tone-foam-2)}
.roost-g-modes{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}
.roost-g-time{display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end}
.roost-g-time-pair{display:inline-flex;gap:6px;align-items:center}
.roost-g-people-groups{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}
@container (max-width:520px){
  .roost-g-row{flex-direction:column;align-items:stretch;gap:6px}
  .roost-g-ctl{max-width:100%;justify-content:flex-start}
}
/* ── 全局视觉升级（2026-11-24）──────────────────────────────────
   对面的好看来自统一色阶 + 卡片语言 + 微交互。这里只借手法不借配色：
   令牌从 --accent 派生，深浅主题和用户自选强调色都自动跟。
   卡片只给「数据展示页」（概览 / 记忆 / 人物）；配置 / 系统 / 群聊
   仍保留 2026-11-13 定的「分节标题 + 上边线」，不翻旧决定。 */
.roost-primary{border-radius:9px;box-shadow:0 2px 8px var(--tone-foam-2)}
.roost-input:hover{border-color:var(--tone-foam-2)}
.roost-item{border-radius:8px;padding-left:8px;padding-right:8px;transition:background .15s ease}
.roost-item:hover{background:var(--tone-foam)}
.roost-empty{padding:9px 12px;border-left:2px solid var(--tone-foam-2);
  border-radius:0 8px 8px 0;background:var(--tone-foam)}
.roost-tab[data-on="1"]::after{background:var(--tone-deep)}
/* 卡片底已在 .roost-sec 上全局生效（2026-11-24 主人改为所有页统一），
   数据页的不同只在下面这些展示令牌：竖线、指标块、星图。 */
.is-data-view .roost-sec:first-child{margin-top:2px}
.is-data-view .roost-sec-h{border-bottom:0;margin-bottom:10px;padding-bottom:6px}
.is-data-view .roost-sec-t{position:relative;padding-left:11px}
.is-data-view .roost-sec-t::before{content:"";position:absolute;left:0;top:50%;
  transform:translateY(-50%);width:3px;height:14px;border-radius:2px;
  /* 竖线两端都取自 --accent，不掺白色、不借 aurabot 的海蓝 */
  background:linear-gradient(180deg,var(--tone-foam-2),var(--accent))}
.is-data-view .roost-stat{background:var(--tone-foam);border-color:var(--tone-foam-2)}
.roost-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px}
.roost-metric{padding:10px 12px;border-radius:10px;min-width:0;
  background:var(--tone-foam);border:1px solid var(--tone-foam-2)}
.roost-metric .k{font-size:11px;color:var(--dsw-alias-label-secondary,inherit)}
.roost-metric .v{font-size:20px;font-weight:600;line-height:1.25;
  font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,inherit)}
.roost-metric .s{font-size:10.5px;color:var(--dsw-alias-label-tertiary,inherit)}
.roost-tl{position:relative;padding-left:16px;margin-left:4px;border-left:1px solid var(--line-soft)}
.roost-tl-day{font-size:11.5px;color:var(--dsw-alias-label-tertiary,inherit);margin:10px 0 6px}
.roost-tl-row{position:relative;margin:0 0 8px}
.roost-tl-row::before{content:"";position:absolute;left:-20px;top:6px;width:7px;height:7px;
  border-radius:50%;background:var(--tone-sea);box-shadow:0 0 0 3px var(--tone-foam-2)}
.roost-tl-row.impression::before{left:-21px;width:9px;height:9px;background:var(--tone-deep)}
.roost-tl-row.impression .t{font-size:13.5px;font-weight:600;color:var(--tone-deep)}
.roost-tl-chip{display:inline-flex;padding:1px 8px;border-radius:999px;font-size:10.5px;
  background:var(--tone-foam-2);color:var(--tone-deep)}
.roost-batch{margin-top:10px;padding:10px 12px;border:1px solid var(--tone-foam-2);
  border-radius:10px;background:var(--tone-foam)}
.roost-batch-h{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.roost-batch-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));
  gap:2px;max-height:180px;overflow:auto;overscroll-behavior:contain}
.roost-batch-row{display:flex;gap:6px;align-items:flex-start;padding:3px 4px;
  border-radius:6px;font-size:11.5px;line-height:1.5}
.roost-batch-row:hover{background:var(--tone-foam-2)}
/* 自驱引擎页（2026-11-28）：一张 Sec = 一个语义块，块内「左标签 + 右控件」两列对齐。
   只借对面 Card > Row > 控件的层级手法，颜色仍走本仓 --tone-*，不引海蓝。 */
.roost-at-rows{margin-top:4px}
.roost-at-row{display:flex;align-items:flex-start;gap:12px;padding:9px 0;
  border-top:1px solid var(--line-soft)}
.roost-at-rows > .roost-at-row:first-child{border-top:0}
.roost-at-label{flex:0 0 190px;font-size:12.5px;font-weight:600;line-height:1.6}
.roost-at-label small{display:block;font-size:11px;font-weight:400;line-height:1.5;
  color:var(--dsw-alias-label-tertiary,inherit)}
.roost-at-ctl{flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.roost-at-status{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px}
.roost-at-actions{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0 0}
.roost-at-block{margin-bottom:10px;padding:10px 12px;border:1px solid var(--tone-foam-2);
  border-radius:10px;background:var(--tone-foam)}
.roost-at-block:last-child{margin-bottom:0}
@container (max-width:560px){
  .roost-at-row{flex-direction:column;gap:4px}
  .roost-at-label{flex:0 0 auto}
}
/* 自定义下拉：原生 select 的弹出层由系统绘制改不了圆角，这里自己画 */
.roost-dropdown{position:relative;display:inline-flex;min-width:0;
  /* 宿主没给主题变量时的兜底：系统浅色要白底深字，别回到早期的黑底深字 */
  --roost-pop-bg:#16181c;--roost-pop-fg:inherit}
@media (prefers-color-scheme: light){
  .roost-dropdown{--roost-pop-bg:#fff;--roost-pop-fg:#1c1d22}
}
.roost-dropdown-btn{display:flex;align-items:center;gap:6px;justify-content:space-between;
  white-space:nowrap;cursor:pointer;text-align:left}
.roost-dropdown-btn:disabled{opacity:.4;cursor:not-allowed}
.roost-dropdown-val{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.roost-dropdown-caret{flex:none;width:0;height:0;border-left:4px solid transparent;
  border-right:4px solid transparent;border-top:5px solid currentColor;opacity:.6}
.roost-dropdown-pop{position:fixed;z-index:80;max-height:240px;overflow:auto;box-sizing:border-box;
  max-width:min(320px,calc(100vw - 32px));
  overscroll-behavior:contain;padding:4px;border:1px solid var(--line-soft);border-radius:10px;
  color:var(--dsw-alias-label-primary, var(--roost-pop-fg));
  /* 宿主没给 --dsw-alias-bg-l1 时退回系统配色对应的兜底，再叠一点文字色与自选色：
     浅色主题不会落回黑底深字（2026-11-24 原生 select 换 Dropdown 后的回归） */
  background:color-mix(in srgb,var(--accent) 4%,
    color-mix(in srgb,currentColor 4%,var(--dsw-alias-bg-l1, var(--dsw-alias-bg-base, var(--roost-pop-bg)))));
  box-shadow:var(--shadow-card)}
.roost-dropdown-opt{display:block;width:100%;box-sizing:border-box;text-align:left;
  padding:5px 9px;border:0;border-radius:7px;background:transparent;color:inherit;
  font:inherit;font-size:11.5px;cursor:pointer}
.roost-dropdown-opt:hover,.roost-dropdown-opt.active{background:var(--tone-foam)}
.roost-dropdown-opt.on{color:var(--tone-deep);font-weight:600}
.roost-dropdown-opt.disabled,.roost-dropdown-opt.disabled:hover{opacity:.42;cursor:not-allowed;background:transparent}
/* 目标选择器（011）：复用 .roost-input / 弹层视觉，只补搜索框 + 候选项排版；
   颜色全走主题变量与 --accent 派生，不写死色值。 */
.roost-tp{position:relative;display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 180px}
.roost-tp-input{width:100%}
.roost-tp-pop{position:absolute;left:0;right:0;top:calc(100% + 4px);z-index:75;
  max-height:240px;overflow:auto;box-sizing:border-box;overscroll-behavior:contain;
  padding:4px;border:1px solid var(--line-soft);border-radius:10px;
  color:inherit;
  background:color-mix(in srgb,var(--accent) 4%,
    color-mix(in srgb,currentColor 4%,var(--dsw-alias-bg-l1,var(--dsw-alias-bg-base,var(--surface,var(--field))))));
  box-shadow:var(--shadow-card)}
.roost-tp-opt{display:flex;align-items:baseline;gap:6px;width:100%;box-sizing:border-box;text-align:left;
  padding:6px 9px;border:0;border-radius:7px;background:transparent;color:inherit;
  font:inherit;font-size:11.5px;line-height:1.45;cursor:pointer}
.roost-tp-opt:hover,.roost-tp-opt.active{background:var(--tone-foam)}
.roost-tp-opt.on{color:var(--tone-deep);font-weight:600}
.roost-tp-opt:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
.roost-tp-opt-l{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.roost-tp-opt-id{flex:0 1 auto;max-width:45%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  opacity:.62;font-size:10.5px}
.roost-tp-msg{padding:7px 9px;font-size:11.5px;line-height:1.5;
  color:var(--dsw-alias-label-secondary,inherit);opacity:.85}
.roost-tp-warn{font-size:11.5px;line-height:1.5;
  color:var(--dsw-alias-state-warn-primary,var(--warn))}
@media (hover:none),(pointer:coarse){
  .roost-tp-opt{min-height:44px}
}
/* 触屏下拉=底部弹窗：复用 cap-modal 的全屏遮罩（已在 dsh-go 验证），
   内层贴底，选项每行 44px；不用 JS 算 fixed 坐标，避开 WebView 视口错位。 */
.cap-modal.roost-sheet{display:flex;justify-content:center;align-items:flex-end;padding:0}
.roost-sheet-b{width:100%;max-width:520px;max-height:72vh;box-sizing:border-box;
  display:flex;flex-direction:column;border-radius:14px 14px 0 0;border:1px solid var(--line);border-bottom:0;
  background:var(--dsw-alias-bg-l1,var(--dsw-alias-bg-base,#1c1d22));
  box-shadow:0 -10px 40px rgba(0,0,0,.35);padding-bottom:env(safe-area-inset-bottom)}
.roost-sheet-h{display:flex;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid var(--line-soft)}
.roost-sheet-h .t{flex:1;font-size:14px;font-weight:600}
.roost-sheet-search{margin:10px 16px 4px;font-size:16px}
.roost-sheet-list{overflow:auto;overscroll-behavior:contain;padding:4px 8px 12px}
.roost-sheet-opt{display:flex;align-items:center;width:100%;box-sizing:border-box;min-height:44px;
  padding:8px 12px;border:0;border-bottom:1px solid var(--line-soft);background:transparent;
  color:inherit;font:inherit;font-size:14px;text-align:left;cursor:pointer}
.roost-sheet-opt.on{color:var(--tone-deep);font-weight:600}
.roost-sheet-opt:disabled{opacity:.42;cursor:not-allowed}
.roost-sheet-empty{padding:18px 12px;text-align:center;font-size:12px;
  color:var(--dsw-alias-label-tertiary,inherit)}
.roost-people-grid{display:grid;gap:8px;grid-template-columns:repeat(auto-fill,minmax(220px,1fr))}
.roost-people-grid .roost-item{transition:border-color .15s,background .15s,transform .15s}
.roost-people-grid .roost-item:hover{transform:translateY(-2px);box-shadow:var(--shadow-card)}
@media (prefers-reduced-motion:reduce){
  .roost-sec{animation:none}
  .roost-stat,.roost-btn,.roost-primary,.roost-tab,.roost-sec-fold,.roost-input,
  .roost-item,.roost-people-grid .roost-item{transition:none}
  .roost-stat:hover,.roost-primary:hover:not(:disabled),.roost-people-grid .roost-item:hover{transform:none}
}
/* 触屏（口径跟 DSH 宿主一致）：hover 才显的操作改常显；输入框 16px 防
   iOS Safari 聚焦缩放；可点控件不低于 44px。 */
@media (hover:none),(pointer:coarse){
  .pv-acts .roost-btn:not(.pv-main):not(:disabled),.pv-acts .pv-del:not(:disabled),
  .roost-fact-x{opacity:1}
  .roost-btn,.roost-dropdown-btn,.roost-tab,.roost-grp,.ov-chip{min-height:44px}
  .roost-input,.roost-sheet-search,input[type=text],input[type=search],textarea,select{font-size:16px}
}
@container (max-width:480px){
  .acc-head{display:none}
  .acc-row{grid-template-columns:repeat(3,minmax(0,1fr));gap:6px 8px;padding:10px 0}
  .acc-key{grid-column:1/-1}
  .acc-row>.acc-num:nth-of-type(2)::before{content:'事实 ';opacity:.6}
  .acc-row>.acc-num:nth-of-type(3)::before{content:'日记 ';opacity:.6}
  .acc-row>.acc-num:nth-of-type(4)::before{content:'关系 ';opacity:.6}
  .acc-row .roost-dropdown,.acc-row input.acc-uin,.acc-row .roost-btn{grid-column:1/-1}
  .cap-tool,.cap-tool-h{grid-template-columns:minmax(0,1fr)}
  .cap-tiers{width:100%}
}
`

function useStyle() {
  useEffect(() => {
    if (document.getElementById('roost-style')) return
    const el = document.createElement('style')
    el.id = 'roost-style'
    el.textContent = CSS
    document.head.appendChild(el)
    // 卸载时不留垃圾；DSH 会重载插件，重复插入会叠加
    return () => {
      el.remove()
    }
  }, [])
}

export { useStyle }
