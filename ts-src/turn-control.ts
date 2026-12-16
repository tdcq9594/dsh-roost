/**
 * U34 批 2：软打断的「每会话活跃轮」状态机（零 IO、纯逻辑）
 * ===================================================================
 *
 * 一次主对话轮（`host.ts` 的 `handleTurn`）在跑时登记一条活跃轮记录；新消息
 * 到达时由 `onSteer` 先问 `tryInterrupt()`，命中就把旧轮标成 `superseded`
 * （路线 B 软打断：不 abort 在途模型，等它自己结束后丢弃结果）。
 *
 * 状态与判定口径：
 *   · 每个实例一份 `Map`（**无模块级单例**），键由调用方给（host 用 `chat.chatId`）；
 *     两个 `createTurnControl()` 实例的状态互不影响，单测可直接建两份。
 *   · 阶段：`preparing → model → review → sending → done`；只有 `model` 阶段可被打断
 *     （审核 / 发送窗口不打断——发出去的回不来）。
 *   · `interruptible` 默认 `true`（默认可打断）；`markInterruptible(key, false)`
 *     只能**收紧**，`true` 不能解锁已锁定的轮（对齐批 1 `interrupt-policy.ts` 的方向性）。
 *   · 判定本身全部复用批 1 的 `decideInterrupt()`（开关 / 阶段 / 锁定 / 幂等 /
 *     权限门：私聊、群聊主人、本轮触发者、mode==='must'），本模块只负责状态迁移。
 *   · 入参 getter（`enabled` / `hard`）抛错按「开 / true」处理，不崩；
 *     非字符串 key 归一 `String(key ?? '')`；空 key 所有操作 no-op。
 */

import { decideInterrupt } from './interrupt-policy.js';

export type TurnStage = 'preparing' | 'model' | 'review' | 'sending' | 'done';

/** 允许的阶段值（运行时校验，防脏值写进状态机） */
const STAGES: TurnStage[] = ['preparing', 'model', 'review', 'sending', 'done'];

export type BeginTurnInput = {
  senderId?: string;
  bucket?: string;
  kind?: string;
  chatId?: string;
};

export type BindTurnInput = {
  agent?: any;
  sid?: string;
};

export type TryInterruptInput = {
  senderId?: string;
  bucket?: string;
  mode?: string;
};

export type TryInterruptResult = {
  interrupted: boolean;
  reason: string;
};

/** 活跃轮条目（对外 `get()` 只给浅拷贝，不暴露内部可变引用） */
export type ActiveTurn = {
  key: string;
  chatId: string;
  senderId: string;
  bucket: string;
  kind: string;
  agent?: any;
  sid?: string;
  stage: TurnStage;
  interruptible: boolean;
  superseded: boolean;
  interrupted: boolean;
  startedAt: number;
  boundAt?: number;
};

export type TurnControlOptions = {
  /** 总开关；缺省开。返回 `false` 才算关，抛错按开 */
  enabled?: () => boolean;
  /** 真中止开关（批 3 用；本批行为等价软打断）；缺省 true，抛错按 true */
  hard?: () => boolean;
  /** 时钟（单测注入）；缺省 Date.now */
  now?: () => number;
};

export type TurnControl = {
  begin(key: any, init?: BeginTurnInput): ActiveTurn | null;
  bind(key: any, info?: BindTurnInput): boolean;
  setStage(key: any, stage: TurnStage): boolean;
  markInterruptible(key: any, value: any): boolean;
  tryInterrupt(key: any, input?: TryInterruptInput): TryInterruptResult;
  shouldDiscard(key: any): boolean;
  get(key: any): ActiveTurn | null;
  finish(key: any): boolean;
  size(): number;
  isActive(key: any): boolean;
  hardEnabled(): boolean;
};

/** key 归一：非字符串一律 `String(key ?? '')`；空串表示「没有这个键」 */
function normKey(key: any): string {
  return String(key ?? '');
}

/** 读布尔 getter：只有显式 `false` 算关，抛错 / 非布尔一律按缺省（开 / true） */
function flagOf(fn: any, fallback: boolean): boolean {
  try {
    if (typeof fn !== 'function') return fallback;
    const v = fn();
    return v === false ? false : fallback;
  } catch {
    return fallback;
  }
}

export function createTurnControl(opts: TurnControlOptions = {}): TurnControl {
  const { enabled, hard, now } = opts || ({} as TurnControlOptions);
  const turns = new Map<string, ActiveTurn>();

  const stamp = (): number => {
    try {
      const n = typeof now === 'function' ? now() : Date.now();
      return Number.isFinite(Number(n)) ? Number(n) : Date.now();
    } catch {
      return Date.now();
    }
  };

  const hardEnabled = (): boolean => flagOf(hard, true);

  return {
    /** 新建（或覆盖）一条活跃轮：`preparing` / 可打断 / 未过期 / 未打断 */
    begin(key: any, init: BeginTurnInput = {}): ActiveTurn | null {
      const k = normKey(key);
      if (!k) return null;
      const input = init && typeof init === 'object' ? init : ({} as BeginTurnInput);
      const entry: ActiveTurn = {
        key: k,
        chatId: String(input.chatId ?? ''),
        senderId: String(input.senderId ?? ''),
        bucket: String(input.bucket ?? ''),
        kind: String(input.kind ?? ''),
        stage: 'preparing',
        interruptible: true,
        superseded: false,
        interrupted: false,
        startedAt: stamp(),
      };
      turns.set(k, entry);
      return { ...entry };
    },

    /** 记下这条轮用的 agent / 会话 id（不推进阶段）；条目不存在返 false */
    bind(key: any, info: BindTurnInput = {}): boolean {
      const k = normKey(key);
      const cur = k ? turns.get(k) : undefined;
      if (!cur) return false;
      const input = info && typeof info === 'object' ? info : ({} as BindTurnInput);
      if (input.agent !== undefined) cur.agent = input.agent;
      if (input.sid !== undefined) cur.sid = String(input.sid ?? '');
      cur.boundAt = stamp();
      return true;
    },

    /**
     * 阶段迁移：只对存在的条目生效；`done` 是终态，迟到的迁移不得覆盖它。
     * 非法阶段值 / 空 key / 找不到条目一律返 false。
     */
    setStage(key: any, stage: TurnStage): boolean {
      const k = normKey(key);
      const cur = k ? turns.get(k) : undefined;
      if (!cur) return false;
      if (cur.stage === 'done') return false;
      if (!STAGES.includes(stage)) return false;
      cur.stage = stage;
      return true;
    },

    /**
     * 只允许收紧：`value === false` 才把 `interruptible` 置 false；
     * `true`（或别的值）**不能**把已锁定的轮解锁——返回是否发生了收紧之外的失败？
     * 统一返回「调用后该轮是否可打断」的现状之外更直白：返回是否真的改动了状态。
     */
    markInterruptible(key: any, value: any): boolean {
      const k = normKey(key);
      const cur = k ? turns.get(k) : undefined;
      if (!cur) return false;
      if (value !== false) return false;
      if (cur.interruptible === false) return false;
      cur.interruptible = false;
      return true;
    },

    /**
     * 尝试用一条新消息打断这一轮。
     * 命中：置 `superseded` + `interrupted`，返回 `{ interrupted:true, reason:'allow' }`；
     * 未命中：原样返回 `decideInterrupt` 的 `reason`（无条目 → `no_active`；
     * 已 superseded → `superseded`，幂等）。
     */
    tryInterrupt(key: any, input: TryInterruptInput = {}): TryInterruptResult {
      const k = normKey(key);
      if (!k) return { interrupted: false, reason: 'no_active' };
      const cur = turns.get(k);
      if (!cur) return { interrupted: false, reason: 'no_active' };
      const args = input && typeof input === 'object' ? input : ({} as TryInterruptInput);
      const decision = decideInterrupt({
        enabled: flagOf(enabled, true),
        active: cur,
        senderId: args.senderId,
        bucket: args.bucket,
        mode: args.mode,
      });
      if (!decision?.allow) return { interrupted: false, reason: String(decision?.reason ?? 'deny') };
      /** 幂等兜底：decideInterrupt 已经对 superseded 返回拒，这里再守一道 */
      if (cur.superseded) return { interrupted: false, reason: 'superseded' };
      cur.superseded = true;
      cur.interrupted = true;
      return { interrupted: true, reason: 'allow' };
    },

    /** 这条轮是否已被新消息取代（结果应丢弃） */
    shouldDiscard(key: any): boolean {
      const k = normKey(key);
      const cur = k ? turns.get(k) : undefined;
      return Boolean(cur && cur.superseded === true);
    },

    /** 读条目：浅拷贝，外部改返回值不影响内部状态；不存在返 null */
    get(key: any): ActiveTurn | null {
      const k = normKey(key);
      const cur = k ? turns.get(k) : undefined;
      return cur ? { ...cur } : null;
    },

    /** 删除条目（轮次收尾）；返回是否确实删掉了一条 */
    finish(key: any): boolean {
      const k = normKey(key);
      if (!k) return false;
      return turns.delete(k);
    },

    size(): number {
      return turns.size;
    },

    isActive(key: any): boolean {
      const k = normKey(key);
      return k ? turns.has(k) : false;
    },

    /** 真中止开关（批 3 用）：读 getter，缺省 / 抛错按 true */
    hardEnabled,
  };
}
