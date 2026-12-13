/** 일회성 — 사역자 화면에 뜨는 '자동 확인 상태'를 그대로 본다(읽기 전용). */
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const snap = await getFirestore().doc('syncStatus/bulletin').get();
if (!snap.exists) {
  console.log('syncStatus/bulletin 문서가 없습니다.');
  process.exit(0);
}
const d = snap.data();
const when = (v) => (v?.toDate ? v.toDate().toISOString() : (v ?? '—'));
console.log(`주보 날짜(bulletinDate): ${d.bulletinDate ?? '—'}`);
console.log(`마지막 확인(at)        : ${when(d.at)}`);
console.log(`메모(note)             : ${d.note ?? '—'}`);
console.log(`\n헌금 경고: ${d.offeringWarning ?? '(없음)'}`);
console.log(`  적힌 때 : ${when(d.offeringWarnedAt)}`);
console.log(`  주보날짜: ${d.offeringWarningDate ?? '(안 적혀 있음)'}`);
console.log(`\n주보 읽기 문제 ${(d.troubles ?? []).length}건:`);
for (const t of d.troubles ?? []) console.log(`  · ${t}`);
console.log(`  적힌 때 : ${when(d.troubledAt)}`);
console.log(`  주보날짜: ${d.troublesDate ?? '(안 적혀 있음)'}`);
console.log(`\n말씀 등록 실패 ${(d.verseFailures ?? []).length}건: ${(d.verseFailures ?? []).join(', ') || '없음'}`);

// 예약 실행(Cloud Scheduler)이 살아 있는지 — 주보가 저절로 안 올라올 때
// 함수가 실패한 건지, 예약 자체가 안 돈 건지 여기서 가린다.
const sch = await getFirestore().doc('syncStatus/scheduler').get();
console.log('\n=== 예약 실행(Cloud Scheduler) ===');
if (!sch.exists) {
  console.log('아직 기록이 없습니다 — 예약이 한 번도 돌지 않았거나 배포 직후입니다.');
} else {
  const c = sch.data();
  console.log(`마지막으로 돈 때   : ${when(c.at)} (${c.heartbeat ?? '—'})`);
  console.log(`깃허브 토큰        : ${c.tokenOk === true ? '정상' : c.tokenOk === false ? `실패 — ${c.tokenError}` : '아직 확인 안 됨'}`);
  console.log(`토큰 확인한 때     : ${when(c.tokenCheckedAt)}`);
  console.log(`마지막 깨운 워크플로: ${c.lastDispatch ?? '—'}`);
  console.log(`마지막 오류        : ${c.lastError ?? '없음'}`);
}
