/** 일회성 — 날짜 범위의 말씀 카드가 화면에 뭐라고 나오는지 그대로 찍어 본다(읽기 전용). */
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
initializeApp({ credential: cert(sa) });
const db = getFirestore();

const from = process.env.FROM || '2026-12-22';
const to = process.env.TO || '2026-12-26';
const dates = [];
for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
  dates.push(d.toISOString().slice(0, 10));
}

const DOW = ['일', '월', '화', '수', '목', '금', '토'];
for (const date of dates) {
  const snap = await db.doc(`verses/${date}`).get();
  const dow = DOW[new Date(`${date}T00:00:00Z`).getUTCDay()];
  console.log(`\n================ ${date} (${dow}) ================`);
  if (!snap.exists) {
    console.log('말씀 문서가 없습니다 — 카드가 빕니다.');
    continue;
  }
  const v = snap.data();
  const p = Array.isArray(v.passage) ? v.passage : [];
  console.log(`reference    : ${v.reference ?? '(없음)'}`);
  console.log(`passageTitle : ${v.passageTitle ?? '(없음)'}`);
  console.log(`restWeek     : ${v.restWeek ?? false}`);
  console.log(`restNote     : ${v.restNote ?? '(없음)'}`);
  console.log(`service      : ${v.service ?? '(없음)'}`);
  console.log(`preacher     : ${v.preacher ?? '(없음)'}`);
  console.log(`sermonUrl    : ${v.sermonUrl ? '있음' : '없음(설교 듣기 버튼 숨김)'}`);
  console.log(`source       : ${v.source ?? '(없음)'} / translation: ${v.translation ?? '(없음)'}`);
  console.log(`heroText     : ${v.heroText ?? '(없음)'}`);
  console.log(`본문 ${p.length}절 — 처음 2절 / 마지막 1절:`);
  for (const line of p.slice(0, 2)) console.log(`   ${typeof line === 'string' ? line : JSON.stringify(line)}`);
  if (p.length > 2) console.log(`   …`);
  if (p.length > 2) {
    const last = p[p.length - 1];
    console.log(`   ${typeof last === 'string' ? last : JSON.stringify(last)}`);
  }
  console.log(`묵상        : ${String(v.meditation ?? '').replace(/\n+/g, ' ⏎ ')}`);
  console.log(`적용        : ${JSON.stringify(v.application ?? [], null, 0)}`);
  console.log(`기도        : ${v.prayer ?? '(없음)'}`);
}
