import test from 'node:test';
import assert from 'node:assert/strict';
import { createLineDriveSaver } from '../src/line-drive.mjs';
import { createWorker } from '../src/worker.mjs';
const folder='onlyApprovedFolder7777';
const env={LINE_OWNER_ID:'owner', LINE_CHANNEL_ACCESS_TOKEN:'line-token', LINE_CHANNEL_SECRET:'test-only-signature',
  GEMINI_API_KEY:'test-only-gemini', DRIVE_INBOX_FOLDER_ID:folder,DRIVE_INBOX_SERVICE_ACCOUNT_JSON:'{}'};
const event={type:'message',mode:'active',replyToken:'testReply',source:{type:'user',userId:'owner'},
  message:{type:'text',text:'/Ai เอาไฟล์นี้ไปไว้ใน https://drive.google.com/drive/folders/other',quotedMessageId:'1234'}};
const json = value => Response.json(value);
const folderData={id:folder,name:'0_Inbox',mimeType:'application/vnd.google-apps.folder',
  driveId:'shared',capabilities:{canAddChildren:true}};
function mock({target=folderData,existing=[],sourceStatus=200,uploadStatus=200,sourceSize}={}) {
  const calls=[];
  const fetcher=async (url,opts) => {
    calls.push(url);
    assert.equal(opts.redirect,'manual');
    if (url==='https://api-data.line.me/v2/bot/message/1234/content') {
      assert.equal(opts.headers.Authorization,'Bearer line-token');
      return new Response('test-bytes',{status:sourceStatus,headers:{'content-type':'image/png',
        ...(sourceSize && {'content-length':sourceSize})}});
    }
    if (url.includes('/files/'+folder+'?')) return json(target);
    if (url.includes('drive/v3/files?') && !url.includes('/upload/')) {
      assert.ok(new URL(url).searchParams.get('q').includes("'"+folder+"' in parents"));
      return json({files:existing});
    }
    if (url.includes('/upload/')) {
      assert.equal(opts.headers.Authorization,'Bearer drive-token');
      const body=await opts.body.text();
      assert.match(body, new RegExp('"parents":\\["'+folder+'"\\]'));
      assert.match(body,/test-bytes/);
      assert.doesNotMatch(body,/\/folders\/other/);
      return uploadStatus===200?json({id:'saved123',parents:[folder]}):new Response('',{status:uploadStatus});
    }
    throw Error('Unexpected endpoint');
  };
  return {calls,save:createLineDriveSaver(env,fetcher,async()=> 'drive-token')};
}
test('commands route a selected LINE image to the only configured folder',async()=>{
  const {save,calls}=mock();
  assert.match(await save(event), /บันทึกลง 0_Inbox แล้ว.+LINE-1234.png/);
  assert.equal(calls.length,4);
});
test('other senders, groups, ordinary messages, and arbitrary attachment ids cannot fetch or upload',async()=>{
  const {save,calls}=mock();
  assert.equal(await save({...event,source:{type:'user',userId:'stranger'}}),undefined);
  assert.equal(await save({...event,source:{type:'group',userId:'owner'}}),undefined);
  assert.equal(await save({...event,message:{...event.message,text:'/ai hello'}}),undefined);
  assert.match(await save({...event,message:{...event.message,quotedMessageId:'../foo'}}), /กดตอบกลับ/);
  assert.equal(calls.length,0);
});
test('the route is inert until explicitly configured',async()=>{
  let touched=false;
  const save=createLineDriveSaver({...env,DRIVE_INBOX_SERVICE_ACCOUNT_JSON:''},()=>{touched=true;});
  assert.match(await save(event), /ยังไม่ได้เปิดสิทธิ์/);
  assert.equal(touched,false);
});
test('missing old content and oversize files cannot reach Drive',async()=>{
  for (const opts of [{sourceStatus:410},{sourceSize:'17000000'}]) {
    const {save,calls}=mock(opts);
    assert.doesNotMatch(await save(event), /บันทึกลง 0_Inbox แล้ว/);
    assert.equal(calls.length,1);
  }
});
test('permission and shared-drive checks fail closed',async()=>{
  for (const target of [{...folderData,capabilities:{canAddChildren:false}},{...folderData,name:'other'}]) {
    const {save,calls}=mock({target});
    assert.match(await save(event),/ไม่สำเร็จ/);
    assert.equal(calls.length,2);
  }
});
test('does not upload a saved file again or report success after failure',async()=>{
  const dup=mock({existing:[{id:'priorSaved'}]});
  assert.match(await dup.save(event),/อยู่ใน 0_Inbox แล้ว/);
  assert.equal(dup.calls.length,3);
  assert.match(await mock({uploadStatus:403}).save(event),/ไม่สำเร็จ/);
});
test('the signed webhook bypasses Gemini for /บันทึก and leaves ordinary /ai working',async()=>{
  const calls=[];
  const answers=[];
  const worker=createWorker(async (url,opts)=>{
    calls.push(url);
    if(url.includes('generativelanguage.googleapis.com')) return json({candidates:[{content:{parts:[{text:JSON.stringify({action:'answer',query:'25'})}]}}]});
    assert.equal(url,'https://api.line.me/v2/bot/message/reply');
    const response=JSON.parse(opts.body).messages[0].text;
    answers.push(response);
    return json({});
  });
  const body=JSON.stringify({events:[event,{...event,replyToken:'anotherReply',message:{type:'text',text:'/ai 17+8'}}]});
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.LINE_CHANNEL_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const sig=await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(body));
  const signature=Buffer.from(sig).toString('base64');
  let work;
  const request=new Request('https://eqnx.test/webhook',{method:'POST',body,headers:{'x-line-signature':signature}});
  assert.equal((await worker.fetch(request,{...env,DRIVE_INBOX_SERVICE_ACCOUNT_JSON:''},{waitUntil:p=>{work=p;}})).status,200);
  await work;
  assert.equal(calls.filter(url=>url.includes('generativelanguage')).length,1);
  assert.equal(calls.filter(url=>url.includes('/reply')).length,2);
  assert.match(answers[0], /ยังไม่ได้เปิดสิทธิ์/);
  assert.equal(answers[1], '25');
});