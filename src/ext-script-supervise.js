/**
 * 脚本监督策略（C1b PR3 · 054）
 * ============================================================
 *
 * 零依赖纯逻辑：只做「崩溃 / 卡住」的记账与判定，**不碰 worker、不写配置**。
 * 停用由注入的 `disable(id, reason)` 落地，宿主负责 `cfg = patchConfig(...)`。
 *
 * 两个计数分开：
 *   · `crashStreak`：非预期退出（真崩溃），带 1/2/4/8/16/30 s 退避；
 *   · `hangStreak`：心跳超时 / 动作超时（卡住），不带退避；
 *   · 任一达 `limit`（默认 3）→ `disable` 只调一次（幂等，避免每秒刷配置）；
 *   · 一次成功动作把两个计数清零（成功即证明能用）。
 *
 * `isDisabled` 是**配置读**（不在本模块缓存）：否则面板点重试 / 重启后的状态会分叉。
 */
/** 退避序列（ms）：末尾 30 s 封顶；`streak` 从 1 开始 */
export const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000];
export function backoffOf(streak) {
    const i = Math.min(BACKOFF_MS.length - 1, Math.max(0, Math.round(Number(streak) || 0) - 1));
    return BACKOFF_MS[i];
}
/**
 * 创建一份脚本监督记账表。
 *
 * @param now        时钟（测试注入用）
 * @param disable    达阈值时回调一次（宿主在里面写配置）
 * @param isDisabled 现读配置里的停用标记
 * @param limit      连续失败多少次停用
 */
export function createScriptSupervisor({ now = () => Date.now(), disable = null, isDisabled = () => false, limit = 3, } = {}) {
    const maxStreak = Number(limit) > 0 ? Math.floor(Number(limit)) : 3;
    /** id -> { crashStreak, hangStreak, nextWarmAt, disabledReason } */
    const states = new Map();
    /** 已经回调过 disable 的 id（幂等：同一个 id 只调一次） */
    const disableNotified = new Set();
    const stateOf = (id) => {
        const key = String(id ?? '');
        const st = states.get(key);
        if (!st) {
            return { crashStreak: 0, hangStreak: 0, nextWarmAt: 0, disabledReason: '' };
        }
        return {
            crashStreak: st.crashStreak,
            hangStreak: st.hangStreak,
            nextWarmAt: st.nextWarmAt,
            disabledReason: st.disabledReason,
        };
    };
    const ensure = (id) => {
        const key = String(id ?? '');
        let st = states.get(key);
        if (!st) {
            st = { crashStreak: 0, hangStreak: 0, nextWarmAt: 0, disabledReason: '' };
            states.set(key, st);
        }
        return { key, st };
    };
    const maybeDisable = (key, st, reason) => {
        if (disableNotified.has(key))
            return;
        disableNotified.add(key);
        st.disabledReason = reason;
        if (typeof disable === 'function') {
            try {
                disable(key, reason);
            }
            catch { /* 旁路：停用失败不影响记账 */ }
        }
    };
    const noteCrash = (id) => {
        const { key, st } = ensure(id);
        st.crashStreak += 1;
        st.nextWarmAt = Number(now()) + backoffOf(st.crashStreak);
        if (st.crashStreak >= maxStreak)
            maybeDisable(key, st, 'crash');
        return stateOf(key);
    };
    const noteHang = (id) => {
        const { key, st } = ensure(id);
        st.hangStreak += 1;
        /** 卡住不带退避：不动 nextWarmAt（见附录 D） */
        if (st.hangStreak >= maxStreak)
            maybeDisable(key, st, 'hang');
        return stateOf(key);
    };
    const noteOk = (id) => {
        const key = String(id ?? '');
        const st = states.get(key);
        if (!st)
            return;
        st.crashStreak = 0;
        st.hangStreak = 0;
        st.nextWarmAt = 0;
    };
    const canWarm = (id) => {
        const key = String(id ?? '');
        let off = false;
        try {
            off = isDisabled(key) === true;
        }
        catch {
            off = false;
        }
        if (off)
            return { ok: false, waitMs: 0, reason: 'disabled' };
        const st = states.get(key);
        if (st && st.nextWarmAt > Number(now())) {
            return { ok: false, waitMs: st.nextWarmAt - Number(now()), reason: 'backoff' };
        }
        return { ok: true, waitMs: 0 };
    };
    const reset = (id) => {
        const key = String(id ?? '');
        states.delete(key);
        disableNotified.delete(key);
    };
    /**
     * 055：当前有记账的 id（含未停用、正在退避的）——面板健康行靠它数到「退避中」。
     * 注意：**不是**运行中的 id、也不是已安装清单；`noteOk` 清零后 id 仍在（计数全 0），`reset` 才删。
     */
    const ids = () => Array.from(states.keys());
    return { stateOf, noteCrash, noteHang, noteOk, canWarm, reset, ids };
}
