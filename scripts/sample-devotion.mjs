/**
 * 일회성 — 이미 등록된 본문으로 묵상·적용·기도 글 샘플만 찍어 본다.
 * Firestore 에 아무것도 쓰지 않는다. 앱에 넣을지 보고 정하기 위한 것이다.
 */
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { writeDevotion } from './lib/devotion.mjs';

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
initializeApp({ credential: cert(sa) });
const db = getFirestore();

const dates = (process.env.DATES || '2026-12-20,2026-12-23,2026-12-12')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const DOW = ['일', '월', '화', '수', '목', '금', '토'];

/** 제목에 적힌 자리를 읽는다 — "(주일 성경봉독)", "(새벽예배 본문)" … */
function serviceOf(title) {
  const t = String(title ?? '');
  if (t.includes('안식')) return '안식 주간(새벽예배를 쉬는 주) · 생명의 삶 본문';
  if (t.includes('생명의 삶')) return '생명의 삶 본문';
  if (t.includes('주일')) return '주일예배 성경봉독';
  if (t.includes('새벽')) return '새벽예배';
  return '';
}

for (const date of dates) {
  const snap = await db.doc(`verses/${date}`).get();
  const dow = DOW[new Date(`${date}T00:00:00Z`).getUTCDay()];
  console.log(`\n\n========================================`);
  console.log(`  ${date} (${dow})`);
  console.log(`========================================`);
  if (!snap.exists) {
    console.log('말씀 문서가 없습니다.');
    continue;
  }
  const v = snap.data();
  const passage = Array.isArray(v.passage) ? v.passage : [];
  console.log(`본문   : ${v.reference}  (${passage.length}절)`);
  console.log(`자리   : ${serviceOf(v.passageTitle)}`);

  console.log(`\n───── 지금 들어 있는 글(틀 문장) ─────`);
  console.log(`[묵상] ${String(v.meditation ?? '').replace(/\n+/g, ' ⏎ ')}`);
  for (const a of v.application ?? []) console.log(`[적용] ${a}`);
  console.log(`[기도] ${v.prayer ?? ''}`);

  const out = await writeDevotion({
    reference: v.reference,
    passage,
    service: serviceOf(v.passageTitle),
    sermon: v.sermonTitle ?? null,
    preacher: v.preacher ?? null,
  });

  console.log(`\n───── 본문을 읽고 새로 쓴 글 ─────`);
  if (!out) {
    console.log('(만들지 못했습니다 — 위 기록을 보세요)');
    continue;
  }
  console.log(`[묵상]\n${out.meditation}\n`);
  out.application.forEach((a, i) => console.log(`[적용 ${i + 1}] ${a}`));
  console.log(`\n[기도]\n${out.prayer}`);
}
console.log('\n\n끝 — Firestore 에는 아무것도 쓰지 않았습니다.');
