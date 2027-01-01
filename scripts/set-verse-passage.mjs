/**
 * 하루치 말씀 카드의 본문을 직접 갈아 끼운다.
 *
 * 특별예배가 있는 날은 그날 본문이 평소 차례(생명의 삶·새벽예배)와 다르다.
 * 2026-12-25 성탄절 연합예배가 그랬다 — 카드에는 생명의 삶 본문이 올라가
 * 있었다. 주보에 적힌 본문으로 바꾸기 위한 도구다.
 *
 * 본문·제목만 바꾸고 그날 올리신 설교 녹음(sermonAudioUrl)과 메모는
 * 건드리지 않는다(merge).
 *
 * 실행: GitHub Actions → "Set verse passage (one-off)"
 *   DATE=2026-12-25  REF=이사야 60:1-3  LABEL=성탄절 연합예배  [SERMON=설교 제목]
 *   TITLE을 주면 제목을 그대로 쓴다(LABEL 대신).
 *   DRY=1 이면 무엇을 쓸지 보여주기만 한다.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const date = (process.env.DATE ?? '').trim();
const refIn = (process.env.REF ?? '').trim();
const label = (process.env.LABEL ?? '').trim();
const sermon = (process.env.SERMON ?? '').trim();
// 제목을 통째로 정하고 싶을 때 — 비우면 "본문 (붙일 말)" 꼴로 만든다
const titleIn = (process.env.TITLE ?? '').trim();
const DRY = process.env.DRY === '1';
if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !refIn) {
  console.error('DATE(YYYY-MM-DD)와 REF(예: 이사야 60:1-3)가 필요합니다.');
  process.exit(1);
}

const scriptDir = new URL('.', import.meta.url).pathname;
const bible = JSON.parse(gunzipSync(readFileSync(join(scriptDir, 'data', 'gae.json.gz'))).toString());

// "이사야 60:1-3" · "이사야 60" · "이사야 60:1-61:3"
const m = refIn.match(/^(.+?)\s*(\d+)(?::(\d+)(?:\s*[-~]\s*(?:(\d+):)?(\d+))?)?$/);
if (!m) {
  console.error(`본문을 읽지 못했습니다: ${refIn}`);
  process.exit(1);
}
const bookName = m[1].trim();
if (!bible[bookName]) {
  console.error(`성경에 "${bookName}" 이라는 책이 없습니다.`);
  process.exit(1);
}
const ch1 = Number(m[2]);
const v1 = m[3] ? Number(m[3]) : 1;
const ch2 = m[4] ? Number(m[4]) : ch1;
const chapters = bible[bookName];
const v2 = m[5] ? Number(m[5]) : m[3] ? v1 : (chapters[ch1 - 1] ?? []).length;

const picked = [];
for (let c = ch1; c <= ch2; c++) {
  const verses = chapters[c - 1] ?? [];
  const from = c === ch1 ? v1 : 1;
  const to = c === ch2 ? Math.min(v2, verses.length) : verses.length;
  for (let v = from; v <= to; v++) {
    if (!verses[v - 1]) continue;
    picked.push({ verse: v, text: ch2 > ch1 ? `[${c}장] ${verses[v - 1]}` : verses[v - 1] });
  }
}
if (!picked.length) {
  console.error('본문 절을 찾지 못했습니다.');
  process.exit(1);
}

const ref =
  ch2 > ch1 ? `${bookName} ${ch1}:${v1}-${ch2}:${v2}`
  : v2 > v1 ? `${bookName} ${ch1}:${v1}-${v2}`
  : `${bookName} ${ch1}:${v1}`;
const first = picked[0].text.replace(/^\[\d+장\]\s*/, '');
const payload = {
  date,
  reference: ref,
  heroText: first.length > 90 ? `${first.slice(0, 90)}…` : first,
  passageTitle: titleIn || (label ? `${ref} (${label})` : ref),
  passage: picked,
  translation: 'gae',
  imageUrl: null,
  source: 'auto',
  // 이 카드는 손으로 올린 것이니 동기화가 덮지 못하게 잠근다 —
  // 2026-12-31 송구영신 본문을 넣은 뒤 새벽 동기화가 도로 덮었다.
  locked: true,
  // 앞서 올라가 있던 '생명의 삶'·'안식 주간' 표시를 함께 지운다.
  // 2026-12-25 성탄절 카드에 "오늘의 말씀 · 생명의 삶"과 "안식 주간으로
  // 새벽예배가 없습니다"가 그대로 남아, 성탄예배 본문 위에 엉뚱한 안내가
  // 붙었다. 본문을 갈아 끼우면 그 본문에 딸린 표시도 같이 새로 써야 한다.
  restWeek: false,
  restNote: null,
};
if (sermon) payload.sermonTitle = sermon.slice(0, 60);

console.log(`${date} 말씀 카드${DRY ? ' (보기만 합니다)' : ''}`);
console.log(`  제목  ${payload.passageTitle}`);
if (sermon) console.log(`  설교  ${payload.sermonTitle}`);
console.log(`  본문  ${picked.length}절`);
for (const p of picked.slice(0, 3)) console.log(`    ${p.verse}. ${p.text}`);
if (picked.length > 3) console.log(`    … 그 밖 ${picked.length - 3}절`);

initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const docRef = getFirestore().doc(`verses/${date}`);
const before = await docRef.get();
console.log(`\n  지금 올라가 있는 것: ${before.exists ? before.get('passageTitle') : '(문서 없음)'}`);
if (!DRY) {
  await docRef.set(payload, { merge: true });
  console.log('  → 바꿨습니다. 설교 녹음과 메모는 그대로입니다.');
}
