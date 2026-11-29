/** 일회성 — 연도가 잘못 들어간 주보·말씀 문서를 찾아 지운다.
 *  APPLY=1 일 때만 실제로 지우고, 기본은 보여주기만 한다. */
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = getFirestore();
const thisYear = new Date().getFullYear();
const apply = process.env.APPLY === '1';

for (const coll of ['bulletins', 'verses']) {
  const snap = await db.collection(coll).get();
  const bad = snap.docs.filter((d) => {
    const m = d.id.match(/^(\d{4})-\d{2}-\d{2}$/);
    return m && Math.abs(Number(m[1]) - thisYear) > 1;
  });
  console.log(`\n[${coll}] 연도가 이상한 문서 ${bad.length}건`);
  for (const d of bad) {
    console.log(`  · ${d.id}  ${d.get('reference') ?? d.get('serviceHeading') ?? ''}`);
    if (apply) await d.ref.delete();
  }
}
console.log(apply ? '\n지웠습니다.' : '\n(APPLY=1 로 돌리면 실제로 지웁니다)');
