/** 일회성 — 주보 쪽 이미지를 파일로 꺼낸다(읽기 전용). 눈으로 보려는 것. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = getFirestore();
const date = process.env.DATE;
if (!date) throw new Error('DATE가 필요합니다.');

mkdirSync('out', { recursive: true });
const snap = await db.collection(`bulletins/${date}/pages`).get();
console.log(`${date} 주보 ${snap.size}쪽`);
for (const d of snap.docs) {
  const b64 = String(d.get('image') ?? '').replace(/^data:image\/jpeg;base64,/, '');
  const buf = Buffer.from(b64, 'base64');
  writeFileSync(`out/${d.id}.jpg`, buf);
  console.log(`  ${d.id}  ${d.get('w')}×${d.get('h')}  ${buf.length} bytes`);
}
