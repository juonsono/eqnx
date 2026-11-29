# EQNX Gemini สำหรับ LINE

โมดูล Node.js 20+ สำหรับเพิ่มคำสั่ง `/ai` ให้บอต LINE ที่มีอยู่

- `/ai หาไฟล์ PDF ของ PRDA` ค้นจากระบบไฟล์ของบอต แล้วแสดงชื่อ วันที่ และคำสั่ง `/เปิด`
- `/ai สรุปบันทึกวันนี้` อ่านบันทึกของวันปัจจุบันตามเวลาไทย แล้วแยกโน้ตและงานที่ต้องทำ
- `/ai <คำถาม>` ตอบคำถามทั่วไป

โมเดลเริ่มต้นคือ Gemini 3.1 Flash-Lite ใช้คีย์ของโปรเจกต์ **Free tier** ใน [Google AI Studio](https://aistudio.google.com/api-keys) และคง Billing ไว้แบบปิด เมื่อถึงขีดจำกัด บอตจะแจ้งให้ลองใหม่ภายหลัง

## ต่อกับบอตเดิม

เรียกโมดูลจาก worker ที่รับ LINE webhook หลังตรวจลายเซ็นและจัดการ event ID ซ้ำแล้ว ตอบผลผ่านกลไก reply เดิมของบอต

```js
import { createLineGeminiHandler } from './src/line-gemini.mjs';

const handleAi = createLineGeminiHandler({
  ownerId: process.env.LINE_OWNER_ID,
  apiKey: process.env.GEMINI_API_KEY,
  findFiles: ({ query, limit }) => storage.findFiles({ query, limit }),
  readTodayNotes: ({ date, limit }) => storage.readTodayNotes({ date, limit }),
});

const result = await handleAi(event);
if (result === undefined) return handleExistingMessage(event);
if (result === null) return;
return replyText(event.replyToken, result);
```

ตั้งค่า `LINE_OWNER_ID` และ `GEMINI_API_KEY` ในเครื่องหรือ secret store ของตัวที่รันบอต ฟังก์ชัน `storage`, `replyText` และ `handleExistingMessage` ในตัวอย่างคือส่วนที่เชื่อมกับโค้ดเดิม

`findFiles` คืนรายการ `{ id, name, date }` เรียงตามความเกี่ยวข้องหรือวันที่ล่าสุดเมื่อคำค้นว่าง และควรคืนเฉพาะไฟล์ที่เปิดได้จากแชตส่วนตัว `readTodayNotes` คืนรายการ `{ text }` เฉพาะบันทึกของเจ้าของในแชตส่วนตัว วันอยู่ในรูป `YYYY-MM-DD`

คำถามส่งไปที่ Gemini เพื่อจำแนกคำสั่ง คำตอบค้นไฟล์สร้างจากข้อมูลในระบบเดิมโดยตรง คำสั่งสรุปจะส่งข้อความในโน้ตที่อ่านได้ไป Gemini เมื่อเชื่อม `readTodayNotes` แล้วเท่านั้น Google อาจใช้ข้อมูลที่ส่งผ่าน Free Tier เพื่อปรับปรุงบริการ สำหรับข้อมูลที่มีข้อจำกัดในการแชร์ ให้เว้นการเชื่อม `readTodayNotes`

สถานะ: โค้ดเชื่อมต่อพร้อมนำไปประกอบกับบอตเดิม ต้องผูกกับพื้นที่เก็บข้อมูลและทดสอบใน LINE ก่อนใช้งานจริง
