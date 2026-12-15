/**
 * 订阅中心 S2a · 三份持久化文件（061）
 *
 * 文件路径的唯一出口：宿主与测试都只经这里拿文件名。
 * 三份文件都放在 `dirOf()`（宿主传 `dataDir`，per-bot 自动跟随）下：
 *   · subscriptions.json        → SubRoutesFile
 *   · subscription-dispatch.json → SubDispatchFile
 *   · subscription-reports.json → SubReportRow[]
 *
 * 写盘失败**不抛**（返回 false + 记日志）：订阅投递不能被磁盘问题拖垮。
 * 读盘遇到坏 JSON / 坏形状 → 回默认值 + 记日志，**绝不删除或改写原文件**。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomic } from './atomic.js';
import type { SubRoutesFile, SubDispatchFile, SubReportRow } from './subscriptions.js';

export const SUB_ROUTES_FILE = 'subscriptions.json';
export const SUB_DISPATCH_FILE = 'subscription-dispatch.json';
export const SUB_REPORTS_FILE = 'subscription-reports.json';

const FILE_OF: Record<string, string> = {
  routes: SUB_ROUTES_FILE,
  dispatch: SUB_DISPATCH_FILE,
  reports: SUB_REPORTS_FILE,
};

const isPlainObject = (v: any): boolean =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** 坏形状 → { plans: {} }；plans 里每项必须是对象，否则丢该项 */
export function parseSubRoutes(raw: any): SubRoutesFile {
  if (!isPlainObject(raw) || !isPlainObject(raw.plans)) return { plans: {} };
  const plans: SubRoutesFile['plans'] = {};
  for (const k of Object.keys(raw.plans)) {
    const v = raw.plans[k];
    if (!isPlainObject(v)) continue;
    plans[k] = v;
  }
  return { plans };
}

/** 坏形状 → { ledger: {}, one: {} }；两项各自只收对象条目 */
export function parseSubDispatch(raw: any): SubDispatchFile {
  if (!isPlainObject(raw)) return { ledger: {}, one: {} };
  const ledger: SubDispatchFile['ledger'] = {};
  const one: SubDispatchFile['one'] = {};
  if (isPlainObject(raw.ledger)) {
    for (const k of Object.keys(raw.ledger)) {
      const v = raw.ledger[k];
      if (!isPlainObject(v)) continue;
      ledger[k] = v;
    }
  }
  if (isPlainObject(raw.one)) {
    for (const k of Object.keys(raw.one)) {
      const v = raw.one[k];
      if (!isPlainObject(v)) continue;
      one[k] = v;
    }
  }
  return { ledger, one };
}

/** 非数组 → []；数组里只留对象行 */
export function parseSubReports(raw: any): SubReportRow[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((r) => isPlainObject(r));
}

export function createSubscriptionStore({ dirOf, log = () => {} }: {
  dirOf: () => string;
  log?: (m: string) => void;
}): {
  read(): { routes: SubRoutesFile; dispatch: SubDispatchFile; reports: SubReportRow[] };
  write(name: 'routes' | 'dispatch' | 'reports', data: any): boolean;
} {
  const say = (m: string) => {
    try {
      log(m);
    } catch {
      /* 日志失败不影响读写 */
    }
  };

  const readOne = <T>(file: string, fallback: () => T, parse: (raw: any) => T): T => {
    let path = '';
    try {
      path = join(dirOf(), file);
    } catch (e: any) {
      say(`订阅文件 ${file} 路径无效，按空库处理（原文件保留）：${String(e?.message ?? e)}`);
      return fallback();
    }
    if (!existsSync(path)) return fallback();
    try {
      const text = readFileSync(path, 'utf8');
      return parse(JSON.parse(text));
    } catch (e: any) {
      say(`订阅文件 ${file} 解析失败，按空库处理（原文件保留）：${String(e?.message ?? e)}`);
      return fallback();
    }
  };

  return {
    read() {
      return {
        routes: readOne(SUB_ROUTES_FILE, () => ({ plans: {} }), parseSubRoutes),
        dispatch: readOne(SUB_DISPATCH_FILE, () => ({ ledger: {}, one: {} }), parseSubDispatch),
        reports: readOne(SUB_REPORTS_FILE, () => [], parseSubReports),
      };
    },
    write(name, data) {
      const file = FILE_OF[name];
      if (!file) {
        say(`订阅文件写入失败：未知文件 ${String(name)}`);
        return false;
      }
      try {
        writeJsonAtomic(join(dirOf(), file), data);
        return true;
      } catch (e: any) {
        say(`订阅文件 ${file} 写入失败：${String(e?.message ?? e)}`);
        return false;
      }
    },
  };
}
