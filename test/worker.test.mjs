import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { createWorker } from '../src/worker.mjs';

const env = {
  LINE_CHANNEL_SECRET: 'test-signing-secret',
  LINE_CHANNEL_ACCESS_TOKEN: 'test-token',
  LINE_OWNER_ID: 'owner',
  GEMINI_API_KEY: 'test-key',
};

const base = 'https://eqnx.example';
const textEvent = (userId, text, type = 'user') => ({
  mode: 'active', type: 'message', source: { type, userId }, replyToken: 'token',
  message: { type: 'text', text },
});

function webhook(events, { tamper = false } = {}) {
  const body = JSON.stringify({ events });
  const signature = createHmac('sha256', env.LINE_CHANNEL_SECRET).update(body).digest('base64');
  return new Request(base + '/webhook', {
    method: 'POST',
    headers: { 'x-line-signature': signature },
    body: tamper ? body + ' ' : body,
  });
}

test('checks readiness and rejects a body changed after signing', async () => {
  const worker = createWorker();
  assert.equal((await worker.fetch(new Request(base + '/health'), {})).status, 503);
  assert.equal((await worker.fetch(new Request(base + '/health'), env)).status, 200);
  assert.equal((await worker.fetch(webhook([], { tamper: true }), env)).status, 401);
  assert.equal((await worker.fetch(webhook([]), env)).status, 200);
});

test('only replies to /ai in the owner DM and replies once for a repeated token', async () => {
  const calls = [];
  const worker = createWorker(async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (url.startsWith('https://generativelanguage.googleapis.com/')) {
      return Response.json({ candidates: [{ content: { parts: [{
        text: '{"action":"answer","query":"สวัสดีครับ"}',
      }] } }] });
    }
    return new Response(null, { status: 200 });
  });
  const jobs = [];
  const context = { waitUntil: job => jobs.push(job) };
  const event = textEvent('owner', '/ai สวัสดี');
  const response = await worker.fetch(webhook([
    textEvent('someone-else', '/ai ต้องไม่ตอบ'),
    textEvent('owner', '/ai ในกลุ่ม', 'group'),
    textEvent('owner', '/ค้นหา PRDA'),
    event,
    event,
  ]), env, context);
  assert.equal(response.status, 200);
  await Promise.all(jobs);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], {
    url: 'https://api.line.me/v2/bot/message/reply',
    body: { replyToken: 'token', messages: [{ type: 'text', text: 'สวัสดีครับ' }] },
  });
});
