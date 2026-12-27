import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildToolDefs } from '../src/tools.js';
import { buildQqToolDefs } from '../src/qq-tools.js';
import { buildStickerToolDefs } from '../src/sticker-tools.js';
import { buildGalleryToolDefs } from '../src/gallery-tools.js';
import { buildSubscriptionToolDefs } from '../src/subscription-tools.js';
import { buildMenuTool } from '../src/menu-tool.js';
import { buildProfileTools } from '../src/profile-tool.js';
import { createTaskTool } from '../src/delegation-tool.js';
import { createExtMemoryStore } from '../src/ext-memory-store.js';
import { createExtMemory } from '../src/ext-memory.js';

export function actualHostDefs() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-171-defs-'));
  const noop = () => ({ ok: true });
  const caller = () => ({ bucket: 'owner', chatId: 'c1', kind: 'group', senderId: 'u1' });
  const cfg = () => ({
    chat: { tools: true }, memory: { tools: true },
    persona: { teach: { enabled: true } }, background: { enabled: true },
  });
  try {
    const store = createExtMemoryStore({ dir, log: noop });
    const extMemory = createExtMemory({ store, log: noop });
    const memory = buildToolDefs({
      journal: { add: () => ({ added: true }), list: () => [] },
      graphOf: () => ({ nodes: [] }), callerOf: caller, cfgOf: cfg,
      allowMemory: true, extMemory, personaSupplement: noop,
      personaRefs: {
        readRefs: () => [], personaIdOf: () => 'p', modelSeesImage: () => false,
        shrinkImage: async () => null, admitPromptContent: async () => [],
        turnKeyOf: () => '', log: noop,
      },
      memeLookup: () => ({ hits: [] }), bgList: noop, bgCancel: noop,
      memoryReview: async () => ({ ok: true }),
    });
    const qq = buildQqToolDefs({
      callerOf: () => ({ bucket: 'owner', chatId: 'c1', kind: 'group', said: '', hasPayload: true, senderId: 'u1' }),
      sendOf: noop, closeOf: noop, fileOf: noop, cfgOf: cfg,
      stateOf: () => ({ parts: 0 }), groupOf: () => null,
      infoOf: noop, searchOf: noop, postThreadOf: noop, reminderOf: noop,
      proposeOf: noop, sayOf: noop, noteOf: noop, modulesOf: noop,
      handOf: noop, retractOf: noop,
    });
    const sticker = buildStickerToolDefs({ pickOf: () => ({ ok: true }) });
    const gallery = buildGalleryToolDefs({
      listOf: () => ({}), saveOf: noop, editOf: noop, removeOf: noop, showOf: noop,
    });
    const sub = buildSubscriptionToolDefs({
      hub: {}, currentRoom: () => 'r', currentText: () => '', permission: () => ({ ok: true }),
    });
    const menu = [buildMenuTool({ rpc: noop, cfgOf: cfg, slots: {}, history: [] })];
    const prof = buildProfileTools({ rpc: noop, cfgOf: cfg, history: [] }).tools;
    const task = [createTaskTool({ runtime: {}, runtimeOf: () => null, cfgOf: () => ({}), actorOf: () => null })];
    const all = [...memory, ...qq, ...sticker, ...gallery, ...sub, ...menu, ...prof, ...task];
    const byName = Object.fromEntries(all.map((d) => [d.name, d]));
    return { all, byName };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
