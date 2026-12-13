/**
 * 이번 주 주보가 앱에 들어와 있는지 지켜본다.
 *
 * 2026-12-13 주일에 주보가 저절로 올라오지 않았다. 정확한 담당인
 * Cloud Scheduler가 그 주말 한 번도 깃허브를 깨우지 않았고, 예비로 걸어 둔
 * 깃허브 예약도 그날 아침까지 한 번도 돌지 않았다. 둘 다 조용히 멈췄고,
 * 아무 데도 티가 나지 않아 관리자가 앱을 열어 보고서야 알았다.
 *
 * 그래서 자주 도는 다른 동기화(소식)에 이 확인을 얹는다.
 *  1) 이번 주 일요일 주보가 없으면 → 알려 주고(missing=1), 주보 동기화를
 *     한 번 더 돌리게 한다(워크플로 쪽에서 이어받는다).
 *  2) 그러고도 없고 주일 오전이 꽤 지났으면 → 관리자에게 알린다.
 *     그 시간이면 교회는 벌써 올렸을 때라 사람이 봐야 할 일이 맞다.
 *
 * 쓰는 법:
 *   node scripts/check-bulletin-fresh.mjs          확인만(필요하면 missing=1)
 *   NOTIFY=1 node scripts/check-bulletin-fresh.mjs 아직도 없으면 관리자에게 알림
 */
import { cert, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { appendFileSync } from 'node:fs';
import { notifyAdmins } from './lib/notify.mjs';

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
initializeApp({ credential: cert(sa) });
const db = getFirestore();

const NOTIFY = process.env.NOTIFY === '1';
/** 주일 몇 시(태평양)가 지나도록 주보가 없으면 사람이 봐야 한다 */
const LATE_HOUR = Number(process.env.LATE_HOUR || 9);

/** 지금 태평양 시간 */
function nowPacific() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
}

/** 이번 주 일요일 — 오늘이 일요일이면 오늘 */
function thisSunday(d) {
  const s = new Date(d);
  s.setDate(d.getDate() - d.getDay());
  const p = (n) => String(n).padStart(2, '0');
  return `${s.getFullYear()}-${p(s.getMonth() + 1)}-${p(s.getDate())}`;
}

function setOutput(key, value) {
  const f = process.env.GITHUB_OUTPUT;
  if (f) appendFileSync(f, `${key}=${value}\n`);
}

const pt = nowPacific();
const want = thisSunday(pt);
const doc = await db.doc(`bulletins/${want}`).get();

// 지킴이 자체가 잘 도는지 시험할 때 — 주보가 있어도 없는 척한다.
// (주보 동기화는 여러 번 돌아도 "이미 최신입니다"로 끝나 해가 없다)
const FORCE_MISSING = process.env.FORCE_MISSING === '1';
if (FORCE_MISSING) console.log('(시험) 주보가 없는 셈 치고 이어서 돌립니다.');

if (doc.exists && !FORCE_MISSING) {
  console.log(`✓ ${want} 주보가 앱에 들어와 있습니다 (${doc.get('pageCount') ?? '?'}쪽).`);
  setOutput('missing', '0');
  // 지난번 경고가 남아 있으면 지운다
  await db
    .doc('syncStatus/bulletin')
    .set({ missingDate: null, missingNotified: null }, { merge: true })
    .catch(() => {});
  process.exit(0);
}

const late = pt.getDay() === 0 && pt.getHours() >= LATE_HOUR;
console.log(
  `! ${want} 주보가 아직 앱에 없습니다 (지금 태평양 ${pt.toLocaleString('ko-KR')}` +
    `${late ? ', 주일 오전이 지났습니다' : ''}).`,
);
setOutput('missing', '1');

await db
  .doc('syncStatus/bulletin')
  .set({ missingDate: want, missingSeenAt: FieldValue.serverTimestamp() }, { merge: true })
  .catch((e) => console.log(`  ! 상태 기록 실패(무해): ${e.message}`));

if (!NOTIFY) process.exit(0);
if (!late) {
  console.log('  · 아직 이른 시각이라 알리지 않습니다 — 주보 동기화만 다시 돌립니다.');
  process.exit(0);
}

// 같은 주에 두 번 알리지 않는다
const already = (await db.doc('syncStatus/bulletin').get()).get('missingNotified');
if (already === want) {
  console.log('  · 이미 알렸습니다 — 다시 보내지 않습니다.');
  process.exit(0);
}
await notifyAdmins(db, {
  what: '주보 없음',
  title: '⚠️ 오늘 주보가 아직 없습니다',
  body: `${want} 주보를 가져오지 못했습니다 — 홈페이지에 올라왔는지 확인해 주세요.`,
  tag: 'bulletin-missing',
});
await db.doc('syncStatus/bulletin').set({ missingNotified: want }, { merge: true });
process.exit(0);
