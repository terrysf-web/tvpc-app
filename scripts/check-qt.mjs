/** 일회성 — 생명의 삶(두란노) 월별 본문표 글을 그대로 들여다본다(읽기 전용).
 *  사용법: QT_YEAR=2026 QT_MONTH=12 node scripts/check-qt.mjs */
import { fetchQtMonth, findNoticeUrl, htmlToLines, parseQtNotice } from './qt-passages.mjs';

const year = Number(process.env.QT_YEAR || new Date().getFullYear());
const month = Number(process.env.QT_MONTH || new Date().getMonth() + 1);
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

const fetchText = async (url) => {
  const res = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'ko,en' } });
  const buf = Buffer.from(await res.arrayBuffer());
  console.log(`  ← ${url} HTTP ${res.status}, ${buf.length}B`);
  return new TextDecoder('euc-kr').decode(buf);
};

let url = null;
for (const pg of [1, 2]) {
  const list = await fetchText(`https://www.duranno.com/qt/view/notice.asp?page=notice&pg=${pg}`);
  url = findNoticeUrl(list, year, month);
  if (url) break;
}
console.log(`\n${year}년 ${month}월호 본문표 글: ${url ?? '(찾지 못함)'}`);
if (!url) process.exit(0);

const html = await fetchText(url);
const lines = htmlToLines(html).filter(Boolean);
console.log(`\n=== 글에서 뽑아낸 줄 ${lines.length}개 (앞 120줄) ===`);
lines.slice(0, 120).forEach((l, i) => console.log(`${String(i).padStart(4)} ${l.slice(0, 160)}`));

const days = parseQtNotice(html);
console.log(`\n=== 지금 읽기 규칙으로 읽힌 날 ${days.size}일 ===`);
for (const [d, p] of [...days].sort((a, b) => a[0] - b[0])) {
  console.log(`  ${d}일: ${p.book} ${p.ch1}:${p.v1}-${p.ch2}:${p.v2}`);
}
const { days: viaFetch } = await fetchQtMonth(year, month, fetchText);
console.log(`\nfetchQtMonth 결과: ${viaFetch.size}일`);
