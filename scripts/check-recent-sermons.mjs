/** 일회성 — 설교 탭·영상 탭에 최근 무엇이 보이는지 나란히 확인(읽기 전용). */
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = getFirestore();
const N = Number(process.env.N || 10);

const all = (await db.collection('sermons').get()).docs.map((d) => ({ id: d.id, ...d.data() }));
const byDate = (a, b) => String(b.date).localeCompare(String(a.date));

console.log(`=== 설교 탭 (category=sermon) 최근 ${N}개 ===`);
for (const s of all.filter((s) => (s.category ?? 'sermon') === 'sermon').sort(byDate).slice(0, N)) {
  console.log(
    `  ${s.date}  ${s.title}\n` +
      `      설교자=${s.preacher ?? '-'}  예배=${s.service ?? '-'}  본문=${s.scripture ?? '-'}` +
      `  ${s.churchVideo ? '[영상탭에도 있음]' : ''}  ${s.id}`,
  );
}

console.log(`\n=== 영상 탭 (churchVideo) 최근 ${N}개 ===`);
for (const s of all.filter((s) => s.churchVideo).sort(byDate).slice(0, N)) {
  console.log(
    `  ${s.date}  [${s.category ?? 'sermon'}] ${s.title}` +
      `${(s.category ?? 'sermon') === 'sermon' ? '  ← 설교가 영상 탭에 있음' : ''}  ${s.id}`,
  );
}
