/**
 * 이미 저장된 설교의 날짜·예배 구분·제목을 '제목에 적힌 그대로'로 다시 맞춘다.
 *
 * 왜 필요한가 — 제목 읽는 규칙을 고쳐도, 동기화는 그때 유튜브에서 받아 온
 * 영상만 다시 쓴다. 유튜브가 응답하지 않거나(실제로 RSS가 HTTP 503) 그 영상이
 * 설교 재생목록에 없으면, 잘못 들어간 자료가 그대로 남는다. 2026-12-20
 * 영어예배 설교가 그랬다 — 날짜를 못 읽어 올린 날(월요일)로 저장되는 바람에
 * 주일 설교보다 최신이 되어 홈과 설교 탭 맨 앞을 차지했다.
 *
 * 유튜브에 묻지 않는다. 이미 저장된 제목만 보고 다시 계산하므로 빠르고,
 * 유튜브가 막혀 있어도 돌아간다.
 *
 * APPLY=1 이 없으면 무엇이 바뀌는지 보여주기만 한다(기본값).
 */
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { classify, dateInTitle, sermonKey } from './lib/sermonTitle.mjs';

initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = getFirestore();
const APPLY = process.env.APPLY === '1';
const W = ['일', '월', '화', '수', '목', '금', '토'];
const dow = (d) =>
  /^\d{4}-\d{2}-\d{2}$/.test(String(d)) ? W[new Date(`${d}T00:00:00Z`).getUTCDay()] : '?';

const rows = (await db.collection('sermons').get()).docs
  .map((d) => ({ ref: d.ref, id: d.id, ...d.data() }))
  .filter((s) => (s.category ?? 'sermon') === 'sermon')
  .sort((a, b) => String(b.date).localeCompare(String(a.date)));

console.log(`설교 ${rows.length}편${APPLY ? ' (고칩니다)' : ' (보기만 합니다)'}\n`);

let changed = 0;
for (const s of rows) {
  const title = String(s.title ?? '');
  const patch = {};

  // 제목 맨 뒤에 붙은 날짜("... | Living Way | 12.20.2026")는 화면에 날짜가
  // 두 번 보이므로 떼어낸다. 날짜는 떼기 전 제목에서 읽는다.
  const inTitle = dateInTitle(title);
  const bare = inTitle
    ? title.replace(/\s*[|·-]?\s*\d{1,2}\s*[./-]\s*\d{1,2}\s*[./-]\s*20\d{2}\s*$/, '').trim()
    : title;

  if (inTitle && inTitle !== s.date) patch.date = inTitle;
  if (bare && bare !== title) patch.title = bare;

  // 예배 구분은 조심해서 고친다. 저장된 제목은 동기화가 이미 앞머리를
  // 떼어낸 뒤라 유튜브 원제목보다 아는 것이 적다. 예를 들어 "설립 44주년
  // 말씀집회 둘째날 새벽 - 나는 성령으로 충만한가?"는 저장될 때 "나는
  // 성령으로 충만한가?"만 남아, 다시 계산하면 '새벽'이 사라져 엉뚱하게
  // 바뀐다. 그래서 저장된 제목만 보고도 확실한 것만 고친다:
  //   · 제목에 예배 이름이 그대로 적혀 있는 것 (영어예배 · 어린이 설교)
  //   · 날짜를 고쳐서 요일이 달라진 것
  const date = patch.date ?? s.date;
  const service = classify(title, date);
  const SAFE = new Set(['영어예배', '어린이 설교']);
  if (service !== s.service && (SAFE.has(service) || patch.date)) {
    patch.service = service;
    patch.subtitle = service;
  }

  if (!Object.keys(patch).length) continue;
  changed++;
  console.log(`  ${s.id}  ${title}`);
  if (patch.date) console.log(`      날짜  ${s.date}(${dow(s.date)}) → ${patch.date}(${dow(patch.date)})`);
  if (patch.title) console.log(`      제목  → ${patch.title}`);
  if (patch.service) console.log(`      예배  ${s.service || '-'} → ${patch.service}`);
  if (APPLY) await s.ref.set(patch, { merge: true });
}

console.log(`\n${changed ? `${changed}편 ${APPLY ? '고쳤습니다' : '고칠 것이 있습니다'}` : '고칠 것이 없습니다'}`);

// 같은 날 같은 제목이 두 번 들어 있는지도 함께 알려준다(지우지는 않는다)
const seen = new Map();
const dupes = [];
for (const s of rows) {
  const k = sermonKey(s.title, s.date);
  if (seen.has(k)) dupes.push(`${s.date}  ${s.title}   (${seen.get(k)} / ${s.id})`);
  else seen.set(k, s.id);
}
if (dupes.length) {
  console.log(`\n같은 설교가 두 번 들어 있습니다 — ${dupes.length}쌍 (지우지 않았습니다):`);
  for (const d of dupes) console.log(`  ${d}`);
}
