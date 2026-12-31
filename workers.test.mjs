import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('./workers.js', import.meta.url), 'utf8');
const NOW = 1800000000000;
const UID = 123;
const GROUP = -100123;
const THREAD = 456;

function harness({ ageMs = 0, aiReply = 'NO', aiError = false, trusted = false } = {}) {
  const storage = new Map([
    [`shaw:user:${UID}:profile`, JSON.stringify({ verified: true, verifiedAt: NOW - ageMs, trusted, cooldownUntil: 0 })],
    [`shaw:topic:user:${UID}`, JSON.stringify({ userId: UID, threadId: THREAD, closed: false })],
    [`shaw:topic:thread:${THREAD}`, String(UID)],
  ]);
  const calls = [];
  const aiCalls = [];
  const env = {
    BOT_TOKEN: 'test-token', SUPERGROUP_ID: String(GROUP),
    PM: {
      async get(key, options) {
        const value = storage.get(key) ?? null;
        return options?.type === 'json' && value !== null ? JSON.parse(value) : value;
      },
      async put(key, value) { storage.set(key, value); },
      async delete(key) { storage.delete(key); },
    },
    AI: {
      async run(model, input) {
        aiCalls.push({ model, input });
        if (aiError) throw new Error('mock AI unavailable');
        return { response: aiReply };
      },
    },
  };
  const context = vm.createContext({
    Date: class extends Date { static now() { return NOW; } },
    Response, console: { log() {}, error() {} }, setTimeout,
    fetch: async (url, options) => {
      const method = url.split('/').at(-1);
      const body = JSON.parse(options.body);
      calls.push({ method, body });
      return { json: async () => ({ ok: true, result: { message_id: 100, message_thread_id: body.message_thread_id } }) };
    },
  });
  vm.runInContext(source.replace('export default {', 'globalThis.worker = {') +
    '\nglobalThis.api = { SHAW_SETTINGS, scoreSpamSignals };', context);
  return {
    env, calls, aiCalls, storage, api: context.api,
    async send(fields) {
      const message = { message_id: 1, chat: { id: UID, type: 'private' }, from: { id: UID }, ...fields };
      await context.worker.fetch(new Request('https://worker.test/', {
        method: 'POST', body: JSON.stringify({ message }),
      }), env, { waitUntil() { throw new Error('Unexpected background task'); } });
    },
    async callback(query) {
      await context.worker.fetch(new Request('https://worker.test/', {
        method: 'POST', body: JSON.stringify({ callback_query: query }),
      }), env, {});
    },
    profile() { return JSON.parse(storage.get(`shaw:user:${UID}:profile`)); },
  };
}

function assertNoForward(h) {
  assert.equal(h.calls.some(({ method }) => ['forwardMessage', 'copyMessage', 'sendMediaGroup'].includes(method)), false);
}

const screenshotCaption = '🐜 蚂蚁搜索全新升级，欢迎海搜的家人们回家！';
const photo = [{ file_id: 'test-photo' }];

test('cooldown policies are separated: verification ten minutes, violations two hours', () => {
  assert.equal(harness().api.SHAW_SETTINGS.verify.cooldownMs, 600000);
  assert.equal(harness().api.SHAW_SETTINGS.antiSpam.cooldownMs, 7200000);
});

test('static advertisement blocks before forwarding and freezes for two hours', async () => {
  const h = harness();
  await h.send({ text: '广告推广，请联系我 @test_contact' });
  assertNoForward(h);
  assert.equal(h.profile().cooldownUntil, NOW + 7200000);
  assert.equal(h.aiCalls.length, 0);
  assert.ok(h.calls.some(({ body }) => body.chat_id === GROUP && body.text?.includes('消息已被拦截')));
});

test('AI advertisement verdict blocks before forwarding and freezes for two hours', async () => {
  const h = harness({ aiReply: 'YES', ageMs: 2 * 86400000 });
  const aiOnlyCaption = '这是一段需要语义判断的普通文本';
  await h.send({ caption: aiOnlyCaption, photo });
  assertNoForward(h);
  assert.equal(h.profile().cooldownUntil, NOW + 7200000);
  assert.equal(h.aiCalls[0].input.messages[1].content, aiOnlyCaption);
  assert.equal(h.aiCalls[0].input.images, undefined);
});

test('forwarded private message is blocked even when AI would allow it', async () => {
  const h = harness();
  await h.send({ caption: screenshotCaption, photo, forward_origin: { type: 'hidden_user', sender_user_name: 'Deleted Account', date: 1 } });
  assertNoForward(h);
  assert.equal(h.profile().cooldownUntil, NOW + 7200000);
});

test('advertisement caption is scored and blocked even when image OCR is unavailable', async () => {
  const h = harness({ aiReply: 'YES', ageMs: 2 * 86400000 });
  assert.ok(h.api.scoreSpamSignals({ caption: screenshotCaption, photo }, false).score >= 2);
  await h.send({ caption: screenshotCaption, photo });
  assertNoForward(h);
  assert.equal(h.profile().cooldownUntil, NOW + 7200000);
});

test('AI error allows zero-score caption (documented fail-open behavior)', async () => {
  const h = harness({ aiError: true, ageMs: 2 * 86400000 });
  await h.send({ caption: '这是一段没有广告特征的普通文本', photo });
  assert.ok(h.calls.some(({ method }) => method === 'forwardMessage'));
});

test('new user non-text messages are hard-blocked before forwarding', async () => {
  for (const fields of [
    { sticker: { file_id: 'test-sticker', type: 'regular' } },
    { photo, caption: '附带说明也属于媒体消息' },
    { document: { file_id: 'test-document' } },
    { voice: { file_id: 'test-voice' } },
    { location: { latitude: 1, longitude: 2 } },
  ]) {
    const h = harness();
    await h.send(fields);
    assertNoForward(h);
    assert.ok(h.calls.some(({ body }) => body.chat_id === UID && body.text?.includes('新用户暂时仅接收纯文字消息')));
    assert.ok(h.calls.some(({ body }) => body.chat_id === GROUP && body.text?.includes('消息已被拦截')));
    assert.equal(h.aiCalls.length, 0);
  }
});

test('new user plain text remains allowed', async () => {
  const h = harness();
  await h.send({ text: '你好，请问有人在吗？' });
  assert.ok(h.calls.some(({ method }) => method === 'forwardMessage'));
});

test('users outside the newcomer window may send stickers', async () => {
  const h = harness({ ageMs: 2 * 86400000 });
  await h.send({ sticker: { file_id: 'test-sticker', type: 'regular' } });
  assert.ok(h.calls.some(({ method }) => method === 'forwardMessage'));
});

test('any contact card is hard-blocked and freezes the sender for two hours', async () => {
  const h = harness({ ageMs: 2 * 86400000 });
  const contact = { first_name: '普通联系人', phone_number: '+1 202 555 0100' };
  await h.send({ contact });
  assertNoForward(h);
  assert.equal(h.profile().cooldownUntil, NOW + 7200000);
  assert.ok(h.calls.some(({ body }) => body.text?.includes('不接收联系人名片')));
  assert.ok(h.calls.some(({ body }) => body.text?.includes('包含联系人信息')));
});

test('repeated text freezes for two hours; subsequent messages remain blocked', async () => {
  const h = harness({ ageMs: 2 * 86400000 });
  await h.send({ text: '你好，请问有人在吗？' });
  await h.send({ text: '你好，请问有人在吗？', message_id: 2 });
  h.calls.length = 0;
  await h.send({ text: '你好，请问有人在吗？', message_id: 3 });
  assertNoForward(h);
  assert.equal(h.profile().cooldownUntil, NOW + 7200000);
  h.calls.length = 0;
  await h.send({ text: '换一条正常消息', message_id: 4 });
  assertNoForward(h);
  assert.ok(h.calls.some(({ body }) => body.text?.includes('处于冷却中')));
});

test('verification failure uses ten-minute expiry and matching user-facing text', async () => {
  const h = harness();
  h.storage.set(`shaw:verify:${UID}`, JSON.stringify({ nonce: 'nonce', correctIndex: 1, attempts: 2, maxAttempts: 3, expiresAt: NOW + 10000 }));
  await h.callback({ id: 'query', from: { id: UID }, data: 'verify|nonce|0', message: { chat: { id: UID }, message_id: 99 } });
  assert.equal(h.profile().cooldownUntil, NOW + 600000);
  assert.ok(h.calls.some(({ method, body }) => method === 'editMessageText' && body.text.includes('10 分钟')));
  assertNoForward(h);
});
