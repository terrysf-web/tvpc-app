/**
 * 설교 재생목록에 없는데 설교로 올라가 있는 것을 찾는다.
 *
 * 무엇이 설교인지는 교회가 "설교 말씀" 재생목록으로 정한다. 그런데 동기화가
 * 채널 최근 영상도 함께 훑으면서, 목록에 넣지도 않은 영상을 제목만 보고
 * 설교로 올렸다. 2026-12-20 영어예배 영상이 그렇게 들어와 설교 탭 맨 앞을
 * 차지했다.
 *
 * APPLY=1 이 없으면 무엇이 있는지 보여주기만 한다(기본값).
 * APPLY=1 이면 설교에서 내린다(지우지 않는다 — category만 'etc'로 바꾼다.
 * 교회가 나중에 재생목록에 넣으면 다음 동기화가 다시 설교로 올린다).
 */
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { fetchPlaylist } from './lib/youtube.mjs';
import { MANUAL_SERMONS, dateInTitle, sermonKey } from './lib/sermonTitle.mjs';

initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = getFirestore();
const APPLY = process.env.APPLY === '1';
// ONLY=yt-xxxx,yt-yyyy — 이것만 손댄다. 재생목록에 없는 것 중에는 교회가
// 아직 목록에 안 넣었을 뿐인 진짜 주일 설교도 섞여 있어서, 한꺼번에 내리면
// 멀쩡한 설교가 앱에서 사라진다. 그래서 고를 수 있게 둔다.
const ONLY = new Set((process.env.ONLY || '').split(',').map((x) => x.trim()).filter(Boolean));
const SERMON_LIST = process.env.SERMON_LIST || 'PLbDbHDX38DM1Jb724zG1ZaUcLJHpIEmXF';

const { name, videos } = await fetchPlaylist(SERMON_LIST);
if (!videos.length) {
  console.log('! 재생목록을 읽지 못했습니다 — 아무것도 하지 않습니다.');
  process.exit(0);
}
const inList = new Set(videos.map((v) => v.id));
console.log(`설교 재생목록 "${name}": ${inList.size}개`);

// 재생목록 안에 같은 설교가 두 번 들어 있기도 하다(교회가 다시 올린 영상).
// 앱에는 한 번만 보여야 하므로, 앞선 것 하나만 남기고 나머지는 목록에
// 없는 것과 같이 본다 — 동기화도 쓸 때 같은 기준으로 건너뛴다.
const seenInList = new Map();
const listDupes = new Set();
for (const v of videos) {
  const k = sermonKey(v.title, dateInTitle(v.title) ?? '');
  if (seenInList.has(k)) listDupes.add(v.id);
  else seenInList.set(k, v.id);
}
if (listDupes.size) console.log(`  · 재생목록 안에 같은 설교가 두 번 들어 있는 것 ${listDupes.size}개`);
console.log('');

const all = (await db.collection('sermons').get()).docs
  .map((d) => ({ ref: d.ref, id: d.id, ...d.data() }))
  .sort((a, b) => String(b.date).localeCompare(String(a.date)));

// 사람이 설교로 두기로 한 것인데 설교에서 내려가 있으면 되돌린다
const back = all.filter((s) => s.id.startsWith('yt-') && MANUAL_SERMONS.has(s.id.slice(3)) && s.category !== 'sermon');
if (back.length) {
  console.log(`설교로 두기로 한 ${back.length}편을 되돌립니다${APPLY ? '' : ' (보기만 합니다)'}:`);
  for (const s of back) {
    console.log(`  ${s.date}  ${s.title}  ${s.id}`);
    if (APPLY) {
      await s.ref.set({ category: 'sermon' }, { merge: true });
      s.category = 'sermon';
    }
  }
  console.log('');
}

const rows = all.filter((s) => (s.category ?? 'sermon') === 'sermon');

const yt = rows.filter((s) => s.id.startsWith('yt-'));
const other = rows.filter((s) => !s.id.startsWith('yt-'));
const off = yt.filter(
  (s) =>
    !MANUAL_SERMONS.has(s.id.slice(3)) &&
    (!inList.has(s.id.slice(3)) || listDupes.has(s.id.slice(3))),
);

console.log(`설교로 올라가 있는 것 ${rows.length}편`);
console.log(`  · 유튜브 영상 ${yt.length}편 — 그중 재생목록에 있는 것 ${yt.length - off.length}편, 없는 것 ${off.length}편`);
console.log(`  · 유튜브가 아닌 것(홈페이지 등) ${other.length}편\n`);

// ONLY로 직접 지목한 것은 재생목록에 있든 없든 내린다 — 같은 설교가 두 번
// 올라가 있는 것처럼 눈으로 보고 정해야 하는 경우에 쓴다.
const byId = new Map(rows.map((r) => [r.id, r]));
const named = [...ONLY].filter((id) => byId.has(id) && !off.some((o) => o.id === id));
if (named.length) {
  console.log(`직접 지목한 ${named.length}편${APPLY ? ' (설교에서 내립니다)' : ''}:`);
  for (const id of named) {
    const s = byId.get(id);
    console.log(`  ${s.date}  ${s.title}   [${s.service || '-'}]  ${s.id}${APPLY ? '   ← 내림' : ''}`);
    if (APPLY) await s.ref.set({ category: 'etc' }, { merge: true });
  }
  console.log('');
}

if (off.length) {
  console.log(`재생목록에 없는데 설교로 올라가 있는 ${off.length}편${APPLY ? ' (설교에서 내립니다)' : ''}:`);
  for (const s of off) {
    const pick = !ONLY.size || ONLY.has(s.id);
    console.log(`  ${s.date}  ${s.title}   [${s.service || '-'}]  ${s.id}${APPLY && pick ? '   ← 내림' : ''}`);
    if (APPLY && pick) await s.ref.set({ category: 'etc' }, { merge: true });
  }
}
if (other.length) {
  console.log(`\n유튜브 영상이 아니라 재생목록으로 가릴 수 없는 ${other.length}편 (그대로 둡니다):`);
  for (const s of other.slice(0, 20)) console.log(`  ${s.date}  ${s.title}  ${s.id}`);
  if (other.length > 20) console.log(`  … 그 밖 ${other.length - 20}편`);
}
