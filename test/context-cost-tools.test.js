import test from 'node:test';
import assert from 'node:assert/strict';
import { buildToolDefs } from '../src/tools.js';
import { buildQqToolDefs } from '../src/qq-tools.js';
import { buildGalleryToolDefs } from '../src/gallery-tools.js';
import { buildStickerToolDefs } from '../src/sticker-tools.js';
import { TOOL_LOADER_TOKEN_ESTIMATES, estimateToolTokens } from '../src/tool-loader.js';

const noop = () => {};
const defs = [
  ...buildToolDefs({ cfgOf: () => ({}), personaSupplement: noop }),
  ...buildQqToolDefs({ retractOf: noop, reminderOf: {}, fileOf: noop, infoOf: noop, searchOf: noop, postThreadOf: noop }),
  ...buildGalleryToolDefs({ showOf: noop }),
  ...buildStickerToolDefs({ pickOf: noop }),
];

test('工具折叠估值跟随真实定义（默认不启用语音）', () => {
  for (const def of defs) {
    assert.equal(TOOL_LOADER_TOKEN_ESTIMATES[def.name], estimateToolTokens(def), def.name);
  }
});

test('精简工具说明仍标明检索边界、图片用途和身份依据', () => {
  const by = Object.fromEntries(defs.map(d => [d.name, d]));
  assert.match(by.qq_search.description, /普通成员.*只能搜到自己的消息.*主人和管理员才能按别人查/);
  assert.match(by.qq_search.description, /把那张图再发一遍.*没说就别主动发别人的图/);
  assert.match(by.qq_search.parameters.around.description, /普通成员.*自己.*拒/);
  assert.match(by.qq_who.description, /身份以 QQ 号或 openid 为准/);
  assert.match(by.memory_search.parameters.scope.description, /global.*仅主人或管理员/);
  assert.match(by.chat_look.parameters.chatId.description, /默认本会话，跨会话范围以工具返回值为准/);
  assert.match(by.persona_supplement.description, /仅当主人或管理员明确要求/);
});

test('精简工具说明保留发言、文件、收尾和提醒约束', () => {
  const by = Object.fromEntries(defs.map(d => [d.name, d]));
  assert.match(by.qq_send.description, /正文就不会再自动发出去.*正文只当思考用/);
  assert.match(by.qq_send.parameters.at.description, /群聊里默认不填.*只有这一轮第一段有效/);
  assert.match(by.qq_send_file.description, /每轮最多 1 个.*不支持文件夹.*真实文件路径.*不得猜测/);
  assert.match(by.qq_close.description, /仅私聊.*提问时禁用.*不发言、不动记忆/);
  assert.match(by.qq_set_reminder.description, /只在当前私聊.*禁止向第三方传话/);
  assert.match(by.gallery_list.description, /图库只用序号，禁止拼路径/);
  assert.match(by.sticker_pick.description, /真实文件路径.*没有合适的分类就不要调/);
});
