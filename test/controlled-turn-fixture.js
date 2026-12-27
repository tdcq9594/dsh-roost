import { join } from 'node:path';
import { createTurnRequestHook, createControlledTurns } from '../src/turn-request.js';
import { createTurnQueue } from '../src/turnqueue.js';
import { createDecider } from '../src/roost-decide.js';

export function controlledFixture(dir, { groupKnown, queueOpts } = {}) {
  const cfg = {
    enabled: true,
    roostHost: {
      turnRequests: [{ extId: 'fixture', chatId: 'room' }],
      decide: { policy: { interjectChance: 1, quietHours: [0, 0] } },
    },
    awake: { enabled: true, groups: [{ chatId: 'room', enabled: true }], awakeFrom: 0, awakeTo: 24 },
  };
  const f = {
    cfg, calls: [], sent: [], events: [], st: {}, auth: true, known: true,
    client: { id: 'probe', extId: 'fixture', scopes: ['agent:write', 'proactive:write', 'message:write'] },
    body: { chatId: 'room', requestId: 'event1', reason: '结果已出', context: '星象观测结束' },
    t: new Date(2026, 11, 27, 12).getTime(),
    model: () => ({ ok: true, text: '观测顺利吗？' }), deliver: () => ({ ok: true }),
  };
  const now = () => f.t;
  const queue = createTurnQueue({ now, ...queueOpts });
  const d = createDecider({ cfg: () => cfg, now, random: () => 0.2, isMuted: () => f.muted, paceOf: () => f.pace });
  const audit = e => f.events.push(e);
  const turns = createControlledTurns({
    file: join(dir, 'turn.json'), cfgOf: () => cfg, now, paused: () => f.paused,
    groupKnown: groupKnown ?? (() => f.known), authz: () => f.auth, awakeState: () => f.st, queueOf: () => queue,
    decide: () => d, guard: s => s,
    generate: async args => { f.calls.push(args); return f.model(); },
    send: async args => { f.sent.push(args); return f.deliver(); },
    audit,
  });
  const hook = createTurnRequestHook({ run: turns.run, audit, clientOf: () => f.client });
  return Object.assign(f, { turns, queue, d, hook, ask: (patch = {}) => hook({ body: { ...f.body, ...patch }, client: f.client }) });
}
