import { createLineDriveSaver, isSaveCommand } from './line-drive.mjs';
import { createLineGeminiHandler } from './line-gemini.mjs';

const encoder = new TextEncoder();

async function verifyLineSignature(rawBody, signature, secret) {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(signature ?? '')) return false;
  const signatureBytes = Uint8Array.from(atob(signature), char => char.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'],
  );
  return crypto.subtle.verify('HMAC', key, signatureBytes, rawBody);
}

// Workers' native fetch requires its global receiver. Manual redirects also
// keep authorization headers on the intended hosts on all compatibility dates.
function workerFetch(url, options) {
  return globalThis.fetch(url, { ...options, redirect: 'manual' });
}

export function createWorker(fetchImpl = workerFetch) {
  return {
    async fetch(request, env, context) {
      const { pathname } = new URL(request.url);
      const configured = Boolean(env.LINE_CHANNEL_SECRET && env.LINE_CHANNEL_ACCESS_TOKEN
        && env.LINE_OWNER_ID && env.GEMINI_API_KEY);

      if (request.method === 'GET' && pathname === '/health') {
        return Response.json({ status: configured ? 'ready' : 'needs_configuration' }, {
          status: configured ? 200 : 503,
          headers: { 'Cache-Control': 'no-store' },
        });
      }
      if (pathname !== '/webhook') return new Response('Not found', { status: 404 });
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!configured) return new Response('Unavailable', { status: 503 });

      const body = await request.arrayBuffer();
      if (!await verifyLineSignature(body, request.headers.get('x-line-signature'), env.LINE_CHANNEL_SECRET)) {
        return new Response('Invalid signature', { status: 401 });
      }

      let payload;
      try {
        payload = JSON.parse(new TextDecoder().decode(body));
      } catch {
        return new Response('Invalid JSON', { status: 400 });
      }
      if (!Array.isArray(payload?.events)) return new Response('Invalid events', { status: 400 });

      const handleAi = createLineGeminiHandler({
        ownerId: env.LINE_OWNER_ID,
        apiKey: env.GEMINI_API_KEY,
        fetchImpl,
      });
      const saveToDrive = createLineDriveSaver(env, fetchImpl);
      const events = payload.events.filter(event =>
        event?.mode === 'active' && event.type === 'message' && event.message?.type === 'text'
        && event.source?.type === 'user' && event.source.userId === env.LINE_OWNER_ID
        && typeof event.replyToken === 'string'
        && typeof event.message.text === 'string' && (isSaveCommand(event.message.text) || /^\/ai(?:\s|$)/i.test(event.message.text.trim()))
      );

      if (events.length) {
        context.waitUntil((async () => {
          const usedReplyTokens = new Set();
          for (const event of events) {
            if (usedReplyTokens.has(event.replyToken)) continue;
            usedReplyTokens.add(event.replyToken);
            try {
              const answer = await (isSaveCommand(event.message.text) ? saveToDrive(event) : handleAi(event));
              if (typeof answer !== 'string' || !answer) continue;
              const result = await fetchImpl('https://api.line.me/v2/bot/message/reply', {
                method: 'POST',
                redirect: 'error',
                signal: AbortSignal.timeout(6500),
                headers: {
                  Authorization: 'Bearer ' + env.LINE_CHANNEL_ACCESS_TOKEN,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  replyToken: event.replyToken,
                  messages: [{ type: 'text', text: answer }],
                }),
              });
              if (!result.ok) console.error('LINE reply failed', result.status);
            } catch (error) {
              const kind = ['TypeError', 'AbortError', 'TimeoutError'].includes(error?.name)
                ? error.name : 'UnknownError';
              console.error('EQNX webhook background processing failed', kind);
            }
          }
        })());
      }
      return new Response('OK');
    },
  };
}

export default createWorker();
