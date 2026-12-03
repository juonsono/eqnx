const TOKEN = 'https://oauth2.googleapis.com/token';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const MAX = 15 * 1024 * 1024;
const known = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp',
  'image/gif': '.gif', 'application/pdf': '.pdf', 'application/zip': '.zip',
  'application/octet-stream': '.bin', 'text/plain': '.txt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
};

export function isSaveCommand(text) {
  return typeof text === 'string' && /^(?:\/บันทึก|\/save|\/ai\s+(?:บันทึกไฟล์(?:นี้)?|เอา(?:รูป|ไฟล์)(?:นี้)?ไปไว้ใน))(?:\s|$)/iu.test(text.trim());
}

const utf8 = new TextEncoder();
function b64url(bytes) {
  let bytestring = '';
  for (const value of bytes) bytestring += String.fromCharCode(value);
  return btoa(bytestring).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function accessToken(config, call) {
  const now = Math.floor(Date.now() / 1000);
  const b64json = obj => b64url(utf8.encode(JSON.stringify(obj)));
  const unsigned = b64json({alg:'RS256',typ:'JWT'}) + '.' + b64json({
    iss:config.client_email, aud:TOKEN, scope:'https://www.googleapis.com/auth/drive',
    iat:now, exp:now+300,
  });
  const pem = config.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c=>c.charCodeAt(0)),
    {name:'RSASSA-PKCS1-v1_5', hash:'SHA-256'}, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, utf8.encode(unsigned)));
  const res = await call(TOKEN, {method:'POST',body:new URLSearchParams({
    grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion:unsigned+'.'+b64url(sig),
  })});
  if (!res.ok) throw new Error('Drive authentication failed');
  const token = (await res.json()).access_token;
  if (typeof token !== 'string' || !token) throw new Error('Invalid access token');
  return token;
}

async function readBounded(res) {
  if (!res.body || Number(res.headers.get('content-length')) > MAX) {
    await res.body?.cancel();
    return null;
  }
  const reader = res.body.getReader(), chunks = [];
  let size = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    return size ? new Blob(chunks) : null;
  } finally { reader.releaseLock(); }
}

function fileName(headers, id, mime) {
  const disposition = headers.get('content-disposition') || '';
  const utf = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  let name = /filename="([^"]+)"/i.exec(disposition)?.[1];
  if (utf) { try { name = decodeURIComponent(utf); } catch {} }
  const cleaned = name?.normalize('NFC').replace(/[\x00-\x1f\x7f/\\\u202a-\u202e\u2066-\u2069]/g, '_').trim().slice(0,160);
  return cleaned && !/^\.+$/.test(cleaned) ? cleaned : 'LINE-' + id + (known[mime] || '.bin');
}

export function createLineDriveSaver(env, fetchImpl, getToken = accessToken) {
  const folder = env.DRIVE_INBOX_FOLDER_ID;
  const enabled = typeof folder === 'string' && /^[\w-]{12,120}$/.test(folder)
    && Boolean(env.DRIVE_INBOX_SERVICE_ACCOUNT_JSON);
  const call = (url, options={}) => fetchImpl(url, {...options, redirect:'manual', signal:AbortSignal.timeout(8500)});
  const failed = 'ยังบันทึกลง 0_Inbox ไม่สำเร็จ ลองใหม่อีกครั้งได้ครับ';
  const forwarded = 'กดตอบกลับรูปหรือไฟล์ แล้วพิมพ์ /บันทึก ครับ';
  const unavailable = 'LINE ไม่ส่งไฟล์นี้ให้บอตแล้ว ลองส่งรูปหรือไฟล์เข้ามาใหม่ แล้วกดตอบกลับด้วย /บันทึก ครับ';
  const link = id => 'https://drive.google.com/open?id=' + id;
  return async event => {
    if (event?.mode !== 'active' || event.type !== 'message' || event.source?.type !== 'user'
      || !env.LINE_OWNER_ID || event.source.userId !== env.LINE_OWNER_ID || !isSaveCommand(event.message?.text)) return;
    const id = event.message.quotedMessageId;
    if (typeof id !== 'string' || !/^\d{1,32}$/.test(id)) return forwarded;
    // Do not accept a destination in chat text: one configured inbox only.
    if (!enabled) return 'ยังไม่ได้เปิดสิทธิ์ให้บอตเขียนลง 0_Inbox ครับ';
    try {
      const content = await call('https://api-data.line.me/v2/bot/message/'+id+'/content', {
        headers:{Authorization:'Bearer '+env.LINE_CHANNEL_ACCESS_TOKEN},
      });
      if ([400,404,410].includes(content.status)) return unavailable;
      if (content.status !== 200) return failed;
      const mime = (content.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!/^(?:image|application|text)\/[a-z0-9!#$&^_.+-]+$/.test(mime)) {
        await content.body?.cancel(); return 'คำสั่งนี้รองรับเฉพาะรูปหรือไฟล์ที่ LINE ส่งให้บอตได้ครับ';
      }
      const bytes = await readBounded(content);
      if (!bytes) return 'ไฟล์ว่างหรือใหญ่เกิน 15 MB จึงยังไม่ได้บันทึกครับ';
      const config = JSON.parse(env.DRIVE_INBOX_SERVICE_ACCOUNT_JSON);
      const token = await getToken(config, call);
      const auth = {Authorization:'Bearer '+token};
      const targetRes = await call(DRIVE+'/files/'+folder+'?supportsAllDrives=true&fields=id,name,mimeType,driveId,trashed,capabilities(canAddChildren)', {headers:auth});
      if (!targetRes.ok) return failed;
      const target = await targetRes.json();
      if (target.id !== folder || target.name !== '0_Inbox' || target.trashed || !target.driveId ||
          !target.capabilities?.canAddChildren || target.mimeType !== 'application/vnd.google-apps.folder') return failed;
      const list = new URLSearchParams({supportsAllDrives:'true',includeItemsFromAllDrives:'true',
        corpora:'user',fields:'files(id)',pageSize:'1',
        q:"'"+folder+"' in parents and trashed = false and appProperties has { key='eqnxLineMessageId' and value='"+id+"' }"});
      const existing = await call(DRIVE+'/files?'+list, {headers:auth});
      if (!existing.ok) return failed;
      const old = (await existing.json()).files?.[0]?.id;
      if (typeof old === 'string' && /^[\w-]+$/.test(old)) return 'ไฟล์นี้อยู่ใน 0_Inbox แล้วครับ\n'+link(old);
      const name = fileName(content.headers,id,mime);
      const boundary = 'eqnx_'+crypto.randomUUID();
      const metadata = JSON.stringify({name,parents:[folder],appProperties:{eqnxLineMessageId:id}});
      const type = mime === 'text/html' || mime === 'image/svg+xml' ? 'application/octet-stream' : mime;
      const body = new Blob(['--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n',
        metadata,'\r\n--'+boundary+'\r\nContent-Type: '+type+'\r\n\r\n',bytes,'\r\n--'+boundary+'--\r\n']);
      const upload = await call('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,parents', {
        method:'POST',headers:{...auth,'Content-Type':'multipart/related; boundary='+boundary}, body,
      });
      if (!upload.ok) return failed;
      const result = await upload.json();
      if (typeof result.id !== 'string' || !/^[\w-]+$/.test(result.id) || !result.parents?.includes(folder)) return failed;
      return 'บันทึกลง 0_Inbox แล้วครับ: '+name+'\n'+link(result.id);
    } catch {
      console.error('EQNX Drive save failed');
      return failed;
    }
  };
}