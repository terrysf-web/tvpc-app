/**
 * 주보 자동 동기화 — 교회 홈페이지에 로그인해 최신 주보 PDF를 내려받아
 * 접는 주보의 세로 반쪽 4면(읽는 순서 1→2→3→4면)으로 잘라
 * Firestore bulletins/{날짜}/pages 에 저장한다.
 *
 * 필요 시크릿:
 *  - TVPC_WEB_USER / TVPC_WEB_PASS : tvpc.church 워드프레스 로그인
 *  - FIREBASE_SERVICE_ACCOUNT      : 기존 동기화와 공용
 *
 * PDF 렌더링은 poppler(pdftoppm), 자르기·JPEG 인코딩은 sharp를 쓴다
 * (GitHub Actions 러너에서 실행).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { notifyAdmins as notifyAdminsTo } from './lib/notify.mjs';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cert, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { chromium } from 'playwright';
import sharp from 'sharp';

const WEB_USER = process.env.TVPC_WEB_USER;
const WEB_PASS = process.env.TVPC_WEB_PASS;
if (!WEB_USER || !WEB_PASS) {
  console.log('TVPC_WEB_USER / TVPC_WEB_PASS 시크릿이 없어 주보 동기화를 건너뜁니다.');
  process.exit(0);
}

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
initializeApp({ credential: cert(sa) });
const db = getFirestore();

// 지난주 칸별 건수 — writeStatus 가 syncStatus/bulletin 을 merge 없이 덮어쓰므로
// 반드시 여기서 먼저 읽어 둔다. 빈 칸 지킴이가 이걸 잣대로 쓴다.
let existingStatus = null;
try {
  existingStatus = (await db.doc('syncStatus/bulletin').get()).get('sectionCounts') ?? null;
} catch {
  /* 못 읽으면 견줄 잣대가 없을 뿐 — 지킴이는 조용히 넘어간다 */
}

/**
 * 주보에서 쓰는 줄임 표기 → 개역개정 책 이름.
 * '애가'는 한 글자 차이로 '아가'·'미가'와 헷갈리기 때문에(둘 다 후보가 되어
 * 포기한다) 여기에 못 박아 둔다.
 */
const BOOK_ALIAS = {
  애가: '예레미야애가',
  아가서: '아가',
};

const ORIGIN = 'https://tvpc.church';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

// 이미지로만 올라갔던 지난 주보를 8/2 이후처럼 구조화된 형태(예배 순서·설교·괄호
// 채우기 등)로 다시 만들고 싶을 때: TARGET_BULLETIN_DATE=YYYY-MM-DD 로 지정하면
// "최신 글"이 아니라 그 날짜의 "M/D/YYYY 주보" 게시글을 목록에서 찾아 처리한다.
// 지정하지 않으면 기존과 동일하게 항상 최신 주보를 찾는다.
const TARGET_DATE = process.env.TARGET_BULLETIN_DATE?.trim() || null;
if (TARGET_DATE && !/^\d{4}-\d{2}-\d{2}$/.test(TARGET_DATE)) {
  console.error(`  ✗ TARGET_BULLETIN_DATE 형식이 올바르지 않습니다: "${TARGET_DATE}" (YYYY-MM-DD)`);
  process.exit(1);
}
if (TARGET_DATE) console.log(`[주보] 특정 날짜 지정: ${TARGET_DATE} 주보를 찾습니다.`);

// 같은 날짜로 게시글이 두 개 올라온 경우(먼저 올린 글에 실수가 있어 새로
// 고쳐 다시 올린 경우 등) — 제목/날짜 매칭으로는 어느 쪽인지 알 수 없어
// 게시글 URL을 직접 지정한다. TARGET_BULLETIN_DATE와 같이 쓰면 그 날짜로
// 등록하되 PDF는 이 게시글에서 찾는다.
const TARGET_URL = process.env.TARGET_BULLETIN_URL?.trim() || null;
if (TARGET_URL) console.log(`[주보] 특정 게시글 지정: ${TARGET_URL}`);

// ── 쿠키 유지 fetch ────────────────────────────────────────────
const jar = new Map();
function storeCookies(res) {
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [kv] = c.split(';');
    const i = kv.indexOf('=');
    if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1));
  }
}
async function jfetch(url, opts = {}, depth = 0) {
  const res = await fetch(url, {
    redirect: 'manual',
    ...opts,
    headers: {
      'user-agent': UA,
      'accept-language': 'ko,en',
      ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
      ...(opts.headers ?? {}),
    },
  });
  storeCookies(res);
  if ([301, 302, 303, 307, 308].includes(res.status) && depth < 6) {
    const loc = res.headers.get('location');
    if (loc) return jfetch(new URL(loc, url).href, { method: 'GET' }, depth + 1);
  }
  return res;
}

const unescapeHtml = (s) =>
  s
    .replace(/&amp;|&#0?38;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;|&#0?34;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

// ── 1. 로그인 (실제 브라우저) ──────────────────────────────────
// 홈페이지 앞단에 봇 차단 스크립트가 붙었다(로그인 페이지가 HTTP 409로,
// JS로 쿠키를 심고 스스로 새로고침하는 도전 페이지만 내려줌 — 일반 fetch는
// JS를 실행하지 못해 이 관문을 절대 통과할 수 없다). 로그인만 헤드리스
// 브라우저로 통과시켜 쿠키를 받아온 뒤, 나머지는 기존처럼 fetch로 처리한다.
console.log('[주보] 홈페이지 로그인(브라우저):');
{
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ userAgent: UA });
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/wp/wp-login.php`, { waitUntil: 'domcontentloaded' });
    try {
      // 차단 스크립트가 쿠키를 심고 스스로 새로고침한 뒤에야 진짜 로그인 폼이 뜬다
      await page.waitForSelector('#user_login', { timeout: 20000 });
    } catch {
      console.error(`  ✗ 로그인 폼을 찾지 못했습니다 (제목: ${await page.title()})`);
      console.error(
        `  ! 페이지 앞부분(진단용): ${(await page.content()).replace(/\s+/g, ' ').slice(0, 800)}`,
      );
      process.exit(1);
    }
    await page.fill('#user_login', WEB_USER);
    await page.fill('#user_pass', WEB_PASS);
    await Promise.all([
      page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {}),
      page.click('#wp-submit'),
    ]);
    for (const c of await context.cookies()) jar.set(c.name, c.value);
  } finally {
    await browser.close();
  }
}
const loggedIn = [...jar.keys()].some((k) => k.startsWith('wordpress_logged_in'));
if (!loggedIn) {
  console.error('  ✗ 로그인 실패 — 아이디/비밀번호를 확인해 주세요.');
  process.exit(1);
}
console.log('  ✓ 로그인 성공');

// ── 1-2. 새벽예배 게시판 읽기 ───────────────────────────────────
// 새벽예배 본문은 그동안 주보 PDF 안의 표에서 꺼냈다. 그 표는 글자의
// 좌표를 되짚어 칸을 맞히는 것이라, 주보 서식이 조금만 바뀌어도 통째로
// 빗나갔다(2026-11-29, 12-20). 그런데 교회가 같은 내용을 새벽예배
// 게시판에 글로 올린다 — 하루 한 줄, 찬송가까지.
//
//   29일(화) - 에스겔 9장 / 280장 천부여 의지 없어서
//
// 글은 글자라서 좌표도 칸도 없다. 읽히면 이쪽을 먼저 쓴다. 주보가
// 그림으로 바뀌어도 여기만 살아 있으면 말씀 카드는 그대로 돈다.
const morningByDate = new Map();
const morningRestDates = new Set();
let morningRestWeek = false;
try {
  const { listPosts, postText, parseMorningPost } = await import('./lib/morning.mjs');
  const r = await jfetch(`${ORIGIN}/wp/morningworship/`);
  const posts = listPosts(await r.text()).slice(0, 6);
  let odd = 0;
  for (const p of posts) {
    const url = p.href.startsWith('http')
      ? p.href
      : new URL(p.href, `${ORIGIN}/wp/morningworship/`).href;
    const parsed = parseMorningPost(p.title, postText(await (await jfetch(url)).text()));
    for (const d of parsed.restDates) morningRestDates.add(d);
    for (const d of parsed.days) {
      // 글에 적힌 요일과 달력이 어긋나는 날은 쓰지 않는다 — 날짜를 잘못
      // 짚었다는 뜻이라, 엉뚱한 날에 말씀이 들어가느니 비워 두는 게 낫다
      if (!d.date || d.dowMismatch) {
        odd++;
        continue;
      }
      if (!morningByDate.has(d.date)) morningByDate.set(d.date, d);
    }
  }
  console.log(
    `[새벽] 게시판 글 ${posts.length}편 · 본문 ${morningByDate.size}일 · 안식 ${morningRestDates.size}일` +
      (odd ? ` · 요일 어긋나 건너뜀 ${odd}일` : ''),
  );
} catch (e) {
  console.log(`[새벽] 게시판을 읽지 못했습니다 — 주보 표로 갑니다 (${e.message})`);
}

// ── 1-3. 주일예배 게시판 읽기 ───────────────────────────────────
// 주일 성경봉독·설교 제목도 주보 PDF에서 좌표로 더듬어 꺼내 왔다. 교회가
// 주일예배 게시판에 라벨을 붙여 올린다 — 더듬을 것이 없다.
//
//   12-20-2026 주일예배(임마누엘, 하나님의 임재)
//   성경구절: 마태복음 1:18-23
//
// 이 게시판에는 성가대 곡·찬양 가사·장비 매뉴얼도 같이 올라온다.
// 제목이 "주일예배"이거나 성경구절이 적힌 글만 예배 글로 본다.
const sundayByDate = new Map();
try {
  const { listPosts, postText } = await import('./lib/morning.mjs');
  const { parseSundayPost } = await import('./lib/sunday.mjs');
  const r = await jfetch(`${ORIGIN}/wp/sundayworship/`);
  const posts = listPosts(await r.text()).slice(0, 12);
  for (const p of posts) {
    const url = p.href.startsWith('http')
      ? p.href
      : new URL(p.href, `${ORIGIN}/wp/sundayworship/`).href;
    const parsed = parseSundayPost(p.title, postText(await (await jfetch(url)).text()));
    parsed.postTitle = p.title;
    const isWorship = /주일\s*예배/.test(p.title) || parsed.scripture;
    if (!parsed.date || !isWorship) continue;
    if (!sundayByDate.has(parsed.date)) sundayByDate.set(parsed.date, parsed);
  }
  console.log(
    `[주일] 게시판 글 ${posts.length}편 · 예배 글 ${sundayByDate.size}편` +
      (sundayByDate.size ? ` (${[...sundayByDate.keys()].slice(0, 4).join(', ')})` : ''),
  );
} catch (e) {
  console.log(`[주일] 게시판을 읽지 못했습니다 (${e.message})`);
}

// ── 2. 주보 목록에서 최신 글/PDF 링크 찾기 ─────────────────────
const listRes = await jfetch(`${ORIGIN}/wp/jubo/`);
const listHtml = await listRes.text();
console.log(`[주보] 목록 페이지: HTTP ${listRes.status}, ${listHtml.length}B`);

const anchors = [];
for (const m of listHtml.matchAll(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
  const href = unescapeHtml(m[1]);
  const text = unescapeHtml(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  anchors.push({ href, text });
}

// 진단용: 흥미로운 링크(첨부/게시글/날짜 포함)만 추려 출력
function dumpInteresting(list, html) {
  const inter = list.filter((a) =>
    /\.pdf|download|attach|kboard|uid=|mod=document|action=|\d{8}|20\d{2}[-./년]/i.test(
      `${a.href} ${a.text}`,
    ),
  );
  console.error(`  발견한 관련 링크 ${inter.length}건:`);
  for (const a of inter.slice(0, 80)) console.error(`    - "${a.text}" → ${a.href}`);
  const pdfish = html.match(/[^"'\s>]{0,140}\.pdf[^"'\s<]{0,60}/gi) ?? [];
  console.error(`  HTML 안 ".pdf" 흔적 ${pdfish.length}건:`);
  for (const p of pdfish.slice(0, 10)) console.error(`    · ${p}`);
}

// PDF 직링크가 목록에 바로 있으면 그것부터, 없으면 최신 게시글로 들어가서 찾는다.
const abs = (h) => (h.startsWith('http') ? h : ORIGIN + (h.startsWith('/') ? h : `/${h}`));
const listUrl = `${ORIGIN}/wp/jubo/`;
// TARGET_DATE/TARGET_URL이 있으면 목록의 "가장 최근" PDF 직링크를 그냥
// 집어오면 안 되므로, 이 지름길을 건너뛰고 아래 경로로 보낸다.
const skipShortcut = TARGET_DATE || TARGET_URL;
let pdfUrl = skipShortcut ? null : anchors.find((a) => /\.pdf(\?|$)/i.test(a.href))?.href ?? null;
let pdfLabel = skipShortcut ? '' : anchors.find((a) => /\.pdf(\?|$)/i.test(a.href))?.text ?? '';

/**
 * 게시글의 첨부 목록 — KBoard는 다운로드 단추의 onclick 안에 주소를 넣고,
 * 단추 글씨에 파일 이름을 쓴다. 주보 글에 PDF와 PPTX가 같이 올라오면서
 * "첫 번째 다운로드 링크"를 집던 예전 방식으로는 둘을 가릴 수 없게 됐다
 * (2026-11-22 글에 PPTX만 올라왔을 때 그걸 PDF로 알고 받아 와 멈췄다).
 */
function attachmentsInPost(postHtml) {
  const out = [];
  for (const m of postHtml.matchAll(
    /<button[^>]*onclick="[^"]*?'([^']*(?:action=kboard_file_download|kboard-file-download)[^']*)'[^"]*"[^>]*>([\s\S]*?)<\/button>/g,
  )) {
    out.push({
      href: unescapeHtml(m[1]),
      text: unescapeHtml(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim(),
    });
  }
  return out;
}

/** 첨부 중 확장자가 맞는 것 */
const attachByExt = (postHtml, ext) =>
  attachmentsInPost(postHtml).find((a) => new RegExp(`\\.${ext}\\s*$`, 'i').test(a.text)) ?? null;

/** 게시글 HTML에서 주보 PDF 링크 찾기 — 없으면 null */
function findPdfInPost(postHtml, postAnchors) {
  return (
    // 첨부 이름이 .pdf 로 끝나는 것을 가장 먼저 — PPTX가 같이 올라와도 안 헷갈린다
    attachByExt(postHtml, 'pdf') ??
    postAnchors.find((a) => /\.pdf(\?|$)/i.test(a.href)) ??
    // KBoard 첨부파일 다운로드 링크 (파일명이 표시 텍스트에 옴) — pptx는 뺀다
    postAnchors.find(
      (a) =>
        /kboard_file_download|kboard-file-download/i.test(a.href) && !/\.pptx\s*$/i.test(a.text),
    ) ??
    postAnchors.find(
      (a) =>
        /download|attach|action=file/i.test(a.href) &&
        /pdf|주보|\d{8}|20\d{2}/i.test(`${a.text} ${a.href}`),
    ) ??
    // 본문에 링크 대신 <embed>/<iframe>으로 넣는 경우
    (() => {
      const m =
        postHtml.match(/<(?:embed|iframe|object)[^>]+(?:src|data)="([^"]+\.pdf[^"]*)"/i) ??
        postHtml.match(/(?:src|data|href)="([^"]+\.pdf[^"]*)"/i);
      return m ? { href: unescapeHtml(m[1]), text: '' } : null;
    })() ??
    // KBoard 다운로드 버튼 — URL이 onclick/data 속성 안에 있는 경우: HTML 전체에서
    // 탐색. 단, 첨부가 PPTX뿐이면 집지 않는다(그걸 PDF로 알고 받으면 멈춘다).
    (() => {
      if (attachmentsInPost(postHtml).some((a) => /\.pptx\s*$/i.test(a.text))) return null;
      const m = postHtml.match(
        /[^"'\s<>()]*(?:action=kboard_file_download|kboard-file-download)[^"'\s<>()]*/,
      );
      return m ? { href: unescapeHtml(m[0]), text: '' } : null;
    })() ??
    null
  );
}

/**
 * 같은 게시글에 PPTX(파워포인트) 주보가 같이 올라와 있으면 그 링크.
 *
 * PDF는 "글자 + 좌표"뿐이라 띄어쓰기도 칸도 좌표로 되짚어야 하는데, PPTX는
 * 글자·문단·표가 그대로 들어 있다. 아직 앱에 쓰지는 않고, DEBUG_ATTACH 로
 * 돌려 PDF로 읽은 것과 맞춰 보는 중이다.
 */
function findPptxInPost(postHtml, postAnchors) {
  return (
    attachByExt(postHtml, 'pptx') ??
    postAnchors.find((a) => /\.pptx(\?|$)/i.test(a.href)) ??
    null
  );
}

// 새벽예배 본문 등록에서 짝지은 요일↔본문 — 주보 화면 표에도 그대로 쓴다.
// (이 파일은 함수 선언 사이에 실행 코드가 섞여 있어, 쓰이는 곳보다 위에서
//  선언해야 한다 — 아래에 두면 'before initialization' 오류가 난다.)
let dawnFromVerses = [];
let dawnFridayFromVerses = null;

// 찾은 PPTX 링크 — 아래 PDF 처리가 끝난 뒤 DEBUG_ATTACH 일 때만 쓴다
let pptxUrl = null;
// 받은 PDF의 첨부 파일 이름 — 날짜를 읽을 때 게시글 제목보다 먼저 본다
let pdfFileName = '';
// PDF 없이 PPTX만 올라온 글을 만났을 때 그 파일 이름 (안내 문구에 쓴다)
let lastPptxName = null;

if (!pdfUrl && TARGET_URL) {
  // 게시글 URL을 직접 지정한 경우 — 목록에서 후보를 고르지 않고 그 글만 연다.
  const postUrl = abs(TARGET_URL);
  console.log(`  → 게시글 확인(직접 지정): ${postUrl}`);
  const postHtml = await (await jfetch(postUrl)).text();
  const postAnchors = [];
  for (const m of postHtml.matchAll(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    postAnchors.push({
      href: unescapeHtml(m[1]),
      text: unescapeHtml(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim(),
    });
  }
  const cand = findPdfInPost(postHtml, postAnchors);
  if (!cand) {
    console.error('  ✗ 지정한 게시글에서 PDF 링크를 찾지 못했습니다.');
    dumpInteresting(postAnchors, postHtml);
    process.exit(1);
  }
  pdfLabel = cand.text || pdfLabel;
  pdfFileName = cand.text || '';
  pdfUrl = cand.href.startsWith('?') ? `${postUrl.split('?')[0]}${cand.href}` : cand.href;
  const pp = findPptxInPost(postHtml, postAnchors);
  if (pp) pptxUrl = pp.href.startsWith('?') ? `${postUrl.split('?')[0]}${pp.href}` : pp.href;
}

if (!pdfUrl) {
  // 게시글 후보: KBoard 글 링크(?mod=document&uid=) 중 "M/D/YYYY 주보" 제목의 최신 날짜.
  // 야외예배 등 특별 주보는 "8/16 주보"처럼 연도 없이 올라오기도 해(2026-08-16 확인),
  // 그런 제목은 오늘(LA 기준)과 가장 가까운 해로 연도를 추정해서 채워 넣는다 —
  // 안 그러면 날짜 있는 글 목록에서 아예 빠져 지난주 주보를 잘못 고르게 된다.
  function inferYear(month, day) {
    const la = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
    let best = la.getFullYear();
    let bestDiff = Infinity;
    for (const cy of [la.getFullYear() - 1, la.getFullYear(), la.getFullYear() + 1]) {
      const diff = Math.abs(new Date(cy, month - 1, day) - la);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = cy;
      }
    }
    return best;
  }
  const dated = [];
  const seen = new Set();
  for (const a of anchors) {
    if (!/uid=\d+/.test(a.href) || /mod=(editor|remove)/.test(a.href)) continue;
    const uid = a.href.match(/uid=(\d+)/)[1];
    if (seen.has(uid) || !/주보/.test(a.text)) continue;
    let y;
    let mo;
    let d;
    let m = a.text.match(/(\d{1,2})\/(\d{1,2})\/(20\d{2})/);
    if (m) {
      [mo, d, y] = [m[1], m[2], m[3]];
    } else if ((m = a.text.match(/(20\d{2})[-.년\s]*(\d{1,2})[-.월\s]*(\d{1,2})/))) {
      [y, mo, d] = [m[1], m[2], m[3]];
    } else if ((m = a.text.match(/(?<![\d/])(\d{1,2})\/(\d{1,2})(?![\d/])/))) {
      [mo, d] = [m[1], m[2]];
      y = String(inferYear(Number(mo), Number(d)));
    } else {
      continue;
    }
    // 제목의 연도가 오타일 수 있다 — "11/29/2006"처럼 20년 전으로 적히면
    // 그 글이 목록 맨 뒤로 밀려 이번 주 주보를 못 찾는다(2026-11-29).
    // 올해 앞뒤 1년을 벗어나면 월·일만 믿고 연도는 달력에서 고쳐 쓴다.
    const la = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
    if (Math.abs(Number(y) - la.getFullYear()) > 1) {
      const fixed = String(inferYear(Number(mo), Number(d)));
      console.log(
        `  · 게시글 제목의 연도가 이상합니다: "${a.text}" — ${y}년을 ${fixed}년으로 보고 읽습니다.`,
      );
      y = fixed;
    }
    seen.add(uid);
    dated.push({ ...a, key: `${y}${mo.padStart(2, '0')}${d.padStart(2, '0')}` });
  }
  dated.sort((x, y) => y.key.localeCompare(x.key));
  let candidates = dated.length
    ? dated
    : anchors.filter(
        (a) =>
          /uid=\d+|mod=document/.test(a.href) &&
          !/mod=(editor|remove)/.test(a.href) &&
          /주보/.test(a.text),
      );
  if (TARGET_DATE) {
    const targetKey = TARGET_DATE.replace(/-/g, '');
    candidates = dated.filter((d) => d.key === targetKey);
    if (!candidates.length) {
      console.error(
        `  ✗ ${TARGET_DATE} 날짜의 주보 게시글을 목록에서 찾지 못했습니다 ` +
          `(게시글 제목이 "M/D/YYYY 주보" 형식의 날짜를 포함해야 합니다).`,
      );
      dumpInteresting(anchors, listHtml);
      process.exit(1);
    }
  }
  if (!candidates.length) {
    console.error('  ✗ 주보 게시글 링크를 찾지 못했습니다.');
    dumpInteresting(anchors, listHtml);
    process.exit(1);
  }
  // 게시판에는 "7/26/2026 주보에 광고 부탁드립니다" 같은 안내 글도 주보 제목으로 올라온다.
  // 첨부가 없으면 실패로 끝내지 말고 다음(지난주) 주보 글로 내려가며 찾는다.
  let last = null;
  for (const post of candidates.slice(0, 5)) {
    const postUrl = abs(post.href);
    console.log(`  → 게시글 확인: "${post.text}" ${postUrl}`);
    const postHtml = await (await jfetch(postUrl)).text();
    const postAnchors = [];
    for (const m of postHtml.matchAll(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
      postAnchors.push({
        href: unescapeHtml(m[1]),
        text: unescapeHtml(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim(),
      });
    }
    const cand = findPdfInPost(postHtml, postAnchors);
    if (!cand) {
      const pp = findPptxInPost(postHtml, postAnchors);
      if (pp) lastPptxName ??= pp.text || 'PPTX';
      console.log(
        pp
          ? `    · PDF 첨부가 없습니다 (PPTX "${pp.text}" 만 있음) — 이전 주보 글을 확인합니다.`
          : '    · PDF 첨부가 없습니다 — 이전 주보 글을 확인합니다.',
      );
      last = { postHtml, postAnchors };
      continue;
    }
    pdfLabel = post.text;
    pdfUrl = cand.href.startsWith('?') ? `${postUrl.split('?')[0]}${cand.href}` : cand.href;
    if (!pdfLabel) pdfLabel = cand.text;
    pdfFileName = cand.text || '';
    const pp = findPptxInPost(postHtml, postAnchors);
    if (pp) pptxUrl = pp.href.startsWith('?') ? `${postUrl.split('?')[0]}${pp.href}` : pp.href;
    if (process.env.DEBUG_ATTACH) {
      console.log('    · 이 게시글의 첨부(원본 마크업):');
      for (const m of postHtml.matchAll(
        /[^"'\s<>()]*(?:action=kboard_file_download|kboard-file-download)[^"'\s<>()]*/g,
      )) {
        const at = m.index ?? 0;
        const around = postHtml
          .slice(Math.max(0, at - 300), at + 400)
          .replace(/\s+/g, ' ');
        console.log(`        링크: ${m[0].slice(0, 140)}`);
        console.log(`        주변: ${around}`);
        console.log('        ---');
      }
    }
    break;
  }
  if (!pdfUrl) {
    // PPTX만 올라온 경우 — 앱은 주보를 그림으로도 보여줘야 해서 PDF가 꼭 필요하다
    if (lastPptxName) {
      console.error(
        `  ✗ 이 주보 글에는 "${lastPptxName}" 하나만 올라와 있습니다 — PDF가 없습니다.`,
      );
      console.error('    앱은 주보를 그림으로도 보여주기 때문에 PDF가 꼭 있어야 합니다.');
      await notifyAdmins({
        what: '주보 PDF 없음',
        title: '주보 PDF가 올라오지 않았습니다',
        body: `게시글에 ${lastPptxName} 만 있습니다. PDF도 같이 올려 주세요.`,
        tag: 'bulletin-no-pdf',
      });
      process.exit(1);
    }
    console.error('  ✗ 최근 주보 게시글 어디에서도 PDF 링크를 찾지 못했습니다.');
    if (last) {
      dumpInteresting(last.postAnchors, last.postHtml);
      // ".pdf" 주변 마크업을 보여 구조 파악
      const idx = last.postHtml.search(/\.pdf/i);
      if (idx >= 0) {
        console.error('  ".pdf" 주변 마크업:');
        console.error(
          '  ' + last.postHtml.slice(Math.max(0, idx - 700), idx + 300).replace(/\s+/g, ' '),
        );
      }
    }
    process.exit(1);
  }
}
pdfUrl = abs(pdfUrl);
console.log(`  → PDF: ${pdfUrl}`);

// ── 3. PDF 다운로드 ────────────────────────────────────────────
const pdfRes = await jfetch(pdfUrl);
const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
if (pdfBuf.subarray(0, 5).toString() !== '%PDF-') {
  console.error(`  ✗ PDF가 아닌 응답 (HTTP ${pdfRes.status}, ${pdfBuf.length}B) — 권한/링크 확인 필요`);
  process.exit(1);
}
console.log(`  ✓ 다운로드 ${Math.round(pdfBuf.length / 1024)}KB`);

// 날짜: 링크/제목/파일명에서 YYYYMMDD 우선, 없으면 다가오는 주일(LA 기준)
function bulletinDate() {
  /**
   * 연도가 터무니없으면(오타) 월·일만 믿고 달력에서 고쳐 쓴다.
   * 2026-11-29 주보가 "New 11/29/2006 주보"로 올라와, 20년 전 날짜로
   * 저장될 뻔했다.
   */
  const sane = (y, mo, d) => {
    const la = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
    let yy = Number(y);
    if (Math.abs(yy - la.getFullYear()) > 1) {
      let best = la.getFullYear();
      let bestDiff = Infinity;
      for (const cy of [la.getFullYear() - 1, la.getFullYear(), la.getFullYear() + 1]) {
        const diff = Math.abs(new Date(cy, Number(mo) - 1, Number(d)) - la);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = cy;
        }
      }
      console.log(`  · 주보 날짜의 연도가 이상합니다 — ${yy}년을 ${best}년으로 보고 씁니다.`);
      yy = best;
    }
    return `${yy}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  };
  // 첨부 파일 이름(20261129.pdf)이 제목보다 믿을 만해서 먼저 본다
  const hay = `${pdfFileName} ${pdfUrl} ${pdfLabel}`;
  let m = hay.match(/(20\d{2})[-._/]?(\d{2})[-._/]?(\d{2})/) ?? hay.match(/(20\d{2})년\s*(\d{1,2})월\s*(\d{1,2})일/);
  if (m) return sane(m[1], m[2], m[3]);
  // 게시글 제목의 M/D/YYYY (예: 7/19/2026 주보)
  m = hay.match(/(\d{1,2})\/(\d{1,2})\/(20\d{2})/);
  if (m) return sane(m[3], m[1], m[2]);
  const la = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  la.setDate(la.getDate() + ((7 - la.getDay()) % 7));
  return `${la.getFullYear()}-${String(la.getMonth() + 1).padStart(2, '0')}-${String(la.getDate()).padStart(2, '0')}`;
}
// TARGET_DATE로 지정했으면 추정하지 않고 그 날짜를 그대로 쓴다 (게시글 제목 매칭에서
// 이미 검증됨). 지정하지 않았을 때만 URL/제목에서 날짜를 추정한다.
const date = TARGET_DATE ?? bulletinDate();
const pdfHash = createHash('sha256').update(pdfBuf).digest('hex');
const dir = mkdtempSync(join(tmpdir(), 'jubo-'));
writeFileSync(join(dir, 'in.pdf'), pdfBuf);

// 주보는 PDF 원본 그대로만 보여주므로 PPTX·DOCX를 읽지 않는다.
// (첨부 자리는 그대로 봐 둔다 — PDF 없이 PPTX만 올라온 글을 만나면
//  "PDF 첨부가 없습니다"라고 제대로 알려 주어야 하기 때문이다)

// 주보 PDF가 어떤 프로그램에서 나왔고, 글자가 어떻게 들어 있는지 — 서식을
// 바꿀지 의논할 때(스캔인지, Canva 같은 디자인 도구 내보내기인지) 쓴다.
if (process.env.DEBUG_PDF_INFO) {
  const show = (cmd, args) => {
    try {
      console.log(`\n[PDF정보] ${cmd}\n${execFileSync(cmd, args).toString().trim()}`);
    } catch (e) {
      console.log(`[PDF정보] ${cmd} 실패: ${e.message}`);
    }
  };
  show('pdfinfo', [join(dir, 'in.pdf')]);
  show('pdffonts', [join(dir, 'in.pdf')]);
  try {
    execFileSync('pdftotext', ['-f', '1', '-l', '1', join(dir, 'in.pdf'), join(dir, 'probe.txt')]);
    const t = readFileSync(join(dir, 'probe.txt'), 'utf8');
    const words = t.split(/\s+/).filter(Boolean);
    console.log(
      `\n[PDF정보] 1면에서 뽑은 글자 ${t.length}자, 덩어리 ${words.length}개` +
        ` — 글자가 아예 안 나오면 스캔(그림)이고, 나오면 디지털 PDF다.`,
    );
    console.log(`[PDF정보] 1면 앞부분:\n${t.slice(0, 400)}`);
  } catch (e) {
    console.log(`[PDF정보] 글자 뽑기 실패: ${e.message}`);
  }
}

/**
 * 주보에서 읽은 본문을 그날 말씀(verses/{날짜})에 적는다.
 *
 * 본문의 주인은 주보다. 목사님이 사역자 페이지에서 직접 등록하신 날이라도
 * 본문·장절은 주보에 실린 대로 맞춘다 — 예전에는 직접 등록된 날을 통째로
 * 건너뛰어서, 주보에 예레미야가 실린 날에 엉뚱한 본문(시편)이 그대로 남아
 * 있었다.
 *
 * 본문이 이미 주보와 같으면 아무것도 하지 않는다 — 목사님이 쓰신 묵상·적용·
 * 기도가 그대로 남는다. 본문이 다를 때만 본문과 그에 딸린 안내 문구를 새로
 * 맞추고, 그날 올리신 설교 녹음(sermonAudioUrl)은 어느 쪽이든 건드리지
 * 않는다.
 */
async function applyBulletinVerse(docRef, scripture, auto, label) {
  const cur = await docRef.get();
  // 잠근 날은 건드리지 않는다. 특별예배 본문을 손으로 올려 둔 날이다 —
  // 2026-12-31 송구영신(로마서 12:1)을 1월 1일 카드에 올렸더니, 그 뒤
  // 동기화가 생명의 삶 본문으로 도로 덮었다.
  if (cur.exists && cur.get('locked') === true) {
    console.log(`${label}: 잠긴 말씀입니다 — 그대로 둡니다`);
    return false;
  }
  const isManual = cur.exists && cur.get('source') !== 'auto';
  if (isManual) {
    if (String(cur.get('reference') ?? '') === scripture.reference) {
      console.log(`${label}: 직접 등록된 말씀이 주보와 같은 본문입니다 — 그대로 둡니다`);
      return false;
    }
    // 본문이 바뀌면 그 본문을 두고 쓴 묵상·적용·기도도 더는 맞지 않는다
    // (시편을 두고 쓴 묵상이 예레미야 본문 아래 남는다). 함께 새 본문에
    // 맞춰 다시 쓰되, 그날 올리신 설교 녹음은 그대로 둔다.
    await docRef.set({ ...scripture, ...auto, translation: 'gae' }, { merge: true });
    console.log(`${label}: 직접 등록된 말씀의 본문을 주보대로 맞췄습니다`);
    return true;
  }
  // merge로 쓴다 — 통째로 덮어쓰면 그날 올리신 설교 녹음 주소
  // (sermonAudioUrl)까지 같이 지워진다. 실제로 9월 11일 새벽설교가 그렇게
  // 사라졌다. 본문에 딸린 항목은 이 payload가 모두 새로 채우므로, merge로
  // 써도 지난 본문 내용이 남지 않는다.
  await docRef.set(
    { ...scripture, ...auto, imageUrl: null, source: 'auto', translation: 'gae' },
    { merge: true },
  );
  return true;
}

// ── 3.5 주보의 새벽예배 본문표 → 매일 말씀(verses/{날짜}) 자동 등록 ──
// 주보에 "화(21일) 수(22일) …" / "이사야 34장 이사야 35장 …" 두 줄이 있어
// 각 요일의 본문을 개역개정 본문과 함께 등록한다. 목사님이 직접 올린 날은 건너뜀.
/**
 * 주보에 적힌 요일·날짜를 그 주 실제 달력 날짜로 옮긴다.
 *
 * 주보 날짜(그 주일) 다음 이레 안에서 찾는다. 요일 글자를 먼저 믿고,
 * 요일을 못 읽었을 때만 괄호 안 날짜로 찾는다 — 2026-09-27 주보에는
 * 9월에 있지도 않은 "목(31일)"이 찍혀 있었고 "금(1일)"·"토(2일)"도 실제보다
 * 하루씩 앞섰다(10월 1일이 목요일, 2일이 금요일). 새벽예배는 화~토로
 * 정해져 있어 요일 글자가 늘 맞다.
 */
function bulletinWeekDate(dow, dom) {
  const DOW = ['일', '월', '화', '수', '목', '금', '토'];
  const [by, bm, bd] = date.split('-').map(Number);
  const sunday = new Date(Date.UTC(by, bm - 1, bd));
  const pick = (test) => {
    for (let add = 1; add <= 7; add++) {
      const d = new Date(sunday);
      d.setUTCDate(d.getUTCDate() + add);
      if (test(d)) return d;
    }
    return null;
  };
  const byDow = dow ? pick((d) => DOW[d.getUTCDay()] === dow) : null;
  const byDom = dom ? pick((d) => d.getUTCDate() === dom) : null;
  return byDow ?? byDom;
}


/**
 * 등록하지 못한 날을 모아 둔다(사역자 알림용 — 아래 notifyVerseFailures 참고).
 *
 * 예전에는 이 선언이 파일 한참 아래, 쓰는 곳보다 뒤에 있었다. 자바스크립트는
 * 그런 값을 선언 전에 건드리면 그 자리에서 멈춘다 — 2026-09-27 주보에서
 * "목(31일)"을 못 셈하고 여기에 적으려다 동기화가 통째로 멈췄고, 그 뒤
 * 금·토 본문과 '생명의 삶' 등록이 조용히 빠졌다. 쓰기 전에 선언해 둔다.
 */
const verseFailures = [];

/**
 * 주보를 읽다가 생긴 문제들 — 끝에 한 번에 사역자에게 알린다.
 *
 * 주보 읽기는 어느 한 부분이 깨져도 나머지는 올라가도록 조각마다 따로
 * 감싸 두었다. 그 덕에 주보 자체는 늘 올라가지만, 깨진 조각은 기록에만
 * 남고 아무도 안 봐서 교인들이 먼저 발견하곤 했다. 그런 자리를 여기
 * 모아 두고 끝에 한 번 알린다.
 */
const troubles = [];
function trouble(what, why) {
  const line = why ? `${what}: ${why}` : what;
  console.log(`  ! ${line}`);
  troubles.push(line);
}

try {
  await syncDawnVerses();
} catch (e) {
  trouble('새벽예배 본문 등록', e.message);
}

// ── 3.6 주보의 주일 성경봉독 → 그 주일의 말씀(verses/{주일}) 자동 등록 ──
try {
  await syncSundayReading();
} catch (e) {
  trouble('주일 성경봉독 등록', e.message);
}

/** 개역개정 본문 로드 — 책이름 → 장별 절 배열 */
async function loadBible() {
  const { gunzipSync } = await import('node:zlib');
  const scriptDir = new URL('.', import.meta.url).pathname;
  return JSON.parse(gunzipSync(readFileSync(join(scriptDir, 'data', 'gae.json.gz'))).toString());
}

/** 숫자·한글 표기 차이(요한1서↔요한일서 등)를 허용해 책 이름 찾기 */
/** 숫자·한글 표기 차이(요한1서↔요한일서 등)를 없앤 이름 */
function normBookName(s) {
  return s.replace(/\s/g, '').replace(/1서/, '일서').replace(/2서/, '이서').replace(/3서/, '삼서');
}

/** 길이가 같은 두 이름에서 서로 다른 글자 수(다르면 Infinity) */
function bookNameDiff(a, b) {
  if (a.length !== b.length) return Infinity;
  let n = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
  return n;
}

/**
 * 성경 책 이름 찾기 — 표기 차이와 한 글자 오타를 견딘다.
 *
 * 주보에 "예례미야"(레 → 례)처럼 한 글자가 틀리게 찍히는 일이 실제로 있다
 * (2026-09-06 주보). 그 바람에 9/10~9/12 새벽예배 본문이 통째로 등록되지
 * 않았고, 앱 홈에는 그 전날(9/9) 말씀이 계속 남아 있었다.
 *
 * 한 글자만 다른 후보가 "하나뿐일 때만" 그 책으로 본다 — 요한일서·요한이서·
 * 요한삼서처럼 서로 한 글자 차이인 이름들이 있어서, 후보가 둘 이상이면
 * 엉뚱한 책을 고를 수 있으니 차라리 포기한다.
 */
function findBookIn(bible, name) {
  if (bible[name]) return name;
  const keys = Object.keys(bible);
  const target = normBookName(name);
  const exact = keys.find((k) => normBookName(k) === target);
  if (exact) return exact;
  if (BOOK_ALIAS[target] && bible[BOOK_ALIAS[target]]) return BOOK_ALIAS[target];
  const near = keys.filter((k) => bookNameDiff(normBookName(k), target) === 1);
  return near.length === 1 ? near[0] : null;
}

/**
 * 띄어 쓴 책 이름("예레미야 애가 4장")에서 진짜 책 이름만 골라낸다.
 *
 * 주보는 "화(8일): 예레미야 애가 4장"처럼 책 이름 안에 띄어쓰기를 넣는다.
 * 예전 읽기 규칙은 한글 덩어리 하나만 책 이름으로 봐서 "애가"만 집었고,
 * 성경에 그런 이름이 없어 2026-12-08·09 새벽예배 말씀이 등록되지 않았다.
 * 이제는 두 낱말까지 함께 집어 오고, 여기서 앞에서부터 하나씩 떼어 보며
 * 성경에 있는 이름을 찾는다 — "새벽예배 이사야"처럼 앞 낱말이 섞여 들어와도
 * "이사야"로 바로잡힌다. 끝내 못 찾으면 마지막 낱말을 돌려준다(기록용).
 */
function resolveBookName(raw, findBook) {
  const parts = String(raw).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return String(raw).trim();
  for (let i = 0; i < parts.length; i++) {
    const cand = parts.slice(i).join(' ');
    if (findBook(cand)) return cand;
  }
  return parts[parts.length - 1];
}




/**
 * 주보 예배 순서의 "성경봉독" 칸에서 그 주일 본문을 읽어
 * verses/{주일 날짜}에 등록한다. 예) "성경봉독  사도행전 (Acts) 11:19-30".
 * 목사님이 직접 올린 말씀은 덮어쓰지 않는다.
 */
async function syncSundayReading() {
  // 주일예배 게시판에서 그 주일 글을 찾는다. 예전에는 주보 PDF의
  // "성경봉독" 칸을 좌표로 더듬어 꺼냈다 — 게시판에는 라벨이 붙어 있다.
  const post = sundayByDate.get(date) ?? {};
  let scripture = post.scripture ?? '';
  let from = '주일예배 게시판';
  if (!scripture) {
    // 주보 날짜가 주일이 아니면(성탄절·송구영신 같은 특별예배 주보) 주일예배
    // 게시판에 글이 있을 리 없다. 2026-12-25 성탄 주보에서 "주일예배 게시판에
    // 글이 없습니다" 알림이 돌릴 때마다 쌓였다 — 없는 것이 당연한 글이었다.
    const isSunday = new Date(`${date}T12:00:00Z`).getUTCDay() === 0;
    if (!isSunday) {
      console.log(`[말씀] ${date}은 주일이 아닙니다 — 주일예배 게시판은 보지 않습니다.`);
      return;
    }
    // 게시판 글이 늦으면 주보에서 읽는다. 표나 칸을 좌표로 맞히는 것이
    // 아니라 "성경봉독"이라는 뚜렷한 말을 찾는 방식이다.
    try {
      scripture = extractSundayScripture(buildFaces());
    } catch (e) {
      console.log(`[말씀] 주보에서 성경봉독을 읽지 못했습니다: ${e.message}`);
    }
    if (scripture) {
      from = '주보';
    } else {
      console.log(`[말씀] 주일예배 게시판에 ${date} 글이 아직 없습니다 — 주일 말씀을 건너뜁니다.`);
      // 게시판에도 주보에도 없으면 말씀 카드가 빈다. 아무도 모르면
      // 주일 아침에 교인이 먼저 발견하게 된다.
      trouble(
        '주일 말씀',
        `주일예배 게시판에 ${date} 글이 없고 주보에서도 성경봉독을 찾지 못했습니다.`,
      );
      return;
    }
  }
  console.log(`[말씀] ${from}: 성경구절 "${scripture}"`);
  if (process.env.DEBUG_FALLBACK) {
    // 게시판이 멀쩡한 날에도, 글이 늦었다면 주보에서 무엇을 읽었을지 보여준다.
    try {
      const f = buildFaces();
      console.log(`[예비] 주보에서 읽었다면 — 성경봉독 "${extractSundayScripture(f)}"`);
      const st = extractSermonTitle(f);
      console.log(`[예비] 주보에서 읽었다면 — 설교 제목 "${st}"`);
      if (!st) {
        // 못 찾았으면 '설교'가 든 줄의 칸을 보여준다 — 서식을 맞추기 위해
        let shown = 0;
        for (const lines of f) {
          for (const l of lines) {
            if (/^설\s*교$/.test(cells(l)[0] ?? '') && shown < 3) {
              const at = lines.indexOf(l);
              console.log(`[예비]   '설교' 줄 뒤 3줄: ${JSON.stringify(lines.slice(at, at + 4).map((x) => cells(x)))}`);
              shown += 1;
            }
          }
        }
      }
    } catch (e) {
      console.log(`[예비] 주보를 읽지 못했습니다: ${e.message}`);
    }
  }
  if (post.postTitle)
    console.log(`[말씀] 글 제목 "${post.postTitle}" → 설교 제목 "${post.sermonTitle ?? ''}"`);
  const hay = scripture;
  // 영어 병기 "(Acts)" 제거 후 "책 장:절-절" / "책 장:절-장:절" 인식
  const cleaned = hay.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ');
  const m = cleaned.match(
    // 책 이름은 "요한1서"처럼 숫자가 낀 경우도 허용
    /([가-힣]+(?:\d[가-힣]+)?(?:\s+[가-힣]+(?:\d[가-힣]+)?)?)\s*(\d{1,3})\s*(?::|장)\s*(\d{1,3})(?:\s*절)?(?:\s*[-–~]\s*(?:(\d{1,3})\s*(?::|장)\s*)?(\d{1,3})(?:\s*절)?)?/,
  );
  if (!m) {
    console.log(`[말씀] 성경봉독 본문을 인식하지 못했습니다: "${cleaned.trim().slice(0, 60)}"`);
    return;
  }
  const bible = await loadBible();
  // "예레미야 애가 4:1"처럼 띄어 쓴 책 이름도 읽는다
  const bookName = findBookIn(bible, resolveBookName(m[1], (n) => findBookIn(bible, n)));
  if (!bookName) {
    console.log(`[말씀] 성경봉독 책 이름을 인식하지 못했습니다: "${m[1]}"`);
    return;
  }
  const ch1 = Number(m[2]);
  const v1 = Number(m[3]);
  const ch2 = m[4] ? Number(m[4]) : ch1;
  const v2 = m[5] ? Number(m[5]) : v1;
  const chapters = bible[bookName];
  if (ch1 < 1 || ch1 > chapters.length || ch2 < 1 || ch2 > chapters.length || ch2 < ch1) {
    console.log(`[말씀] 성경봉독 범위가 올바르지 않습니다: ${bookName} ${ch1}:${v1}-${ch2}:${v2}`);
    return;
  }

  // 절 모으기 (장을 넘어가는 본문도 지원)
  const picked = [];
  for (let c = ch1; c <= ch2; c++) {
    const verses = chapters[c - 1] ?? [];
    const from = c === ch1 ? v1 : 1;
    const to = c === ch2 ? Math.min(v2, verses.length) : verses.length;
    for (let v = from; v <= to; v++) {
      if (!verses[v - 1]) continue;
      // 여러 장에 걸치면 어느 장인지 표시
      picked.push({ verse: v, text: ch2 > ch1 ? `[${c}장] ${verses[v - 1]}` : verses[v - 1] });
    }
  }
  if (!picked.length) {
    console.log('[말씀] 성경봉독 본문 절을 찾지 못했습니다.');
    return;
  }
  const ref =
    ch2 > ch1
      ? `${bookName} ${ch1}:${v1}-${ch2}:${v2}`
      : v2 > v1
        ? `${bookName} ${ch1}:${v1}-${v2}`
        : `${bookName} ${ch1}:${v1}`;

  // 설교 제목 — 게시판 글의 "설교제목:" 줄, 없으면 제목 괄호 안
  let sermon = (post.sermonTitle ?? '').slice(0, 60);
  if (!sermon) {
    // 게시판에 설교 제목이 없으면 주보에서 찾는다.
    try {
      sermon = extractSermonTitle(buildFaces()).slice(0, 60);
    } catch {
      /* 주보를 못 읽으면 설교 제목 없이 간다 */
    }
    if (sermon) console.log(`[말씀] 주보에서 설교 제목 "${sermon}"`);
  }

  const docRef = db.doc(`verses/${date}`);
  const first = picked[0].text.replace(/^\[\d+장\]\s*/, '');
  const hero = first.length > 90 ? `${first.slice(0, 90)}…` : first;
  await applyBulletinVerse(
    docRef,
    {
      date,
      reference: ref,
      heroText: hero,
      passageTitle: `${ref} (주일 성경봉독)`,
      passage: picked,
      // 괄호 채우기 카드 머리에 쓴다 — 무슨 설교의 빈칸인지 보이게
      ...(sermon ? { sermonTitle: sermon } : {}),
    },
    {
    meditation:
      `오늘 주일예배 성경봉독은 ${ref}, 모두 ${picked.length}절입니다.` +
      (sermon ? `\n설교: ${sermon}` : '') +
      `\n\n예배 전에 본문을 소리 내어 한 번 읽어 보세요. ` +
      `읽으면서 마음에 머무는 구절이 있다면 그 앞에 잠시 멈추어 보세요. ` +
      `그 구절이 오늘 예배에서 하나님께서 나에게 건네시는 말씀입니다.`,
    application: [
      '예배 전에 본문 전체를 한 번 읽어 보세요.',
      '설교를 들으며 마음에 새겨진 구절을 주보 메모에 적어 보세요.',
      '오늘 받은 은혜를 한 사람과 나누어 보세요.',
    ],
    prayer:
      `오늘 주일예배로 나아가게 하시니 감사합니다. ${ref} 말씀을 통해 주시는 음성에 ` +
      `귀 기울이게 하시고, 들은 말씀이 한 주간 삶의 자리에서 열매 맺게 하옵소서. ` +
      `예수님의 이름으로 기도합니다. 아멘.`,
    },
    `[말씀] 주일 성경봉독 ${date} ${ref}`,
  );
  console.log(`[말씀] 주일 성경봉독 등록: ${date}  ${ref} (${picked.length}절)`);
}




/**
 * 새벽예배 주간(화~토) — 오늘(교회 시각)이 속한 주.
 *
 * 예전에는 주보 날짜에서 셈했다. 주보가 늘 주일 것이라고 본 것인데,
 * 12/31 송구영신처럼 하루짜리 특별예배 주보가 최신이 되면 목요일을
 * 주일로 치고 화~토를 셌다. 2027-01-02 토요일에 주간이
 * "1/5, 1/6, 1/7, 1/1, 1/2"로 엉켜, 게시판에 있는 1/1·1/2 본문을
 * 못 찾고 생명의 삶으로 덮었다. 주보가 아니라 달력으로 센다.
 */
function dawnWeekDates(now = new Date()) {
  // 교회 시각(태평양)의 오늘
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const [ty, tm, td] = f.format(now).split('-').map(Number);
  const today = new Date(Date.UTC(ty, tm - 1, td));
  // 이번 주 주일(오늘 포함 이전) → 그 주 화~토
  const sunday = new Date(today);
  sunday.setUTCDate(sunday.getUTCDate() - sunday.getUTCDay());
  const out = [];
  for (let add = 2; add <= 6; add++) {
    const d = new Date(sunday);
    d.setUTCDate(d.getUTCDate() + add);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

async function syncDawnVerses() {


  // 개역개정 본문 로드 (책이름 → 장별 절 배열)
  const { gunzipSync } = await import('node:zlib');
  const scriptDir = new URL('.', import.meta.url).pathname;
  const bible = JSON.parse(gunzipSync(readFileSync(join(scriptDir, 'data', 'gae.json.gz'))).toString());
  // 표기 차이(요한1서↔요한일서)와 한 글자 오타(예례미야→예레미야) 모두 허용
  const findBook = (name) => findBookIn(bible, name);

  // ── 새벽예배 게시판이 이번 주를 담고 있으면 그쪽을 쓴다 ───────────
  // 주보 표를 좌표로 되짚는 것보다 훨씬 덜 깨진다. 게시판에 그 주 글이
  // 아직 안 올라왔으면 지금까지 하던 대로 주보 표로 간다.
  {
    const want = dawnWeekDates();
    const got = want.filter((d) => morningByDate.has(d));
    const rested = want.filter((d) => morningRestDates.has(d));
    if (want.length && (got.length >= 3 || rested.length >= 3)) {
      console.log(
        `[새벽] 게시판으로 등록합니다 (${want[0]} ~ ${want[want.length - 1]}) — ` +
          `본문 ${got.length}일 · 안식 ${rested.length}일`,
      );
      if (rested.length >= 3) morningRestWeek = true;
      await registerFromMorningBoard(want);
      return;
    }
    console.log(
      `[새벽] 게시판에 이번 주(${want[0] ?? '?'} ~ ${want[want.length - 1] ?? '?'})가 ` +
        '아직 없습니다 — 생명의 삶 본문으로 채웁니다',
    );
    // 새벽예배 본문은 이제 이 게시판에만 있다. 글이 안 올라오면 교회가
    // 읽는 본문 대신 생명의 삶이 들어가므로, 사람이 알아볼 수 있어야 한다.
    trouble(
      '새벽예배 본문',
      `새벽예배 게시판에 ${want[0] ?? '이번 주'} 주간 글이 없습니다. 그동안은 생명의 삶 본문으로 채웁니다.`,
    );
  }

  /**
   * 새벽예배 게시판 글로 그 주 말씀을 등록한다.
   * 본문이 없는 날(안식주간·새벽기도 없음)은 생명의 삶 본문으로 채운다.
   */
  async function registerFromMorningBoard(dates) {
    const KD = ['일', '월', '화', '수', '목', '금', '토'];
    dawnFromVerses = [];
    dawnFridayFromVerses = null;
    const empty = [];
    let wrote = 0;
    for (const vDate of dates) {
      const dt = new Date(`${vDate}T00:00:00Z`);
      const dayLabel = `${KD[dt.getUTCDay()]}(${dt.getUTCDate()}일)`;
      const d = morningByDate.get(vDate);
      if (!d || d.rest || !d.book) {
        empty.push(vDate);
        continue;
      }
      const bookName = findBook(d.book);
      if (!bookName) {
        console.log(`  – ${vDate} "${d.book} ${d.chapter}장": 책 이름 인식 불가`);
        verseFailures.push(`${vDate} "${d.book} ${d.chapter}장"(책 이름 인식 불가)`);
        empty.push(vDate);
        continue;
      }
      const chapters = bible[bookName];
      if (d.chapter < 1 || d.chapter > chapters.length) {
        console.log(`  – ${vDate} ${bookName} ${d.chapter}장: 장 범위 밖`);
        verseFailures.push(`${vDate} "${bookName} ${d.chapter}장"(장 범위 밖)`);
        empty.push(vDate);
        continue;
      }
      const ref = `${bookName} ${d.chapter}장`;
      const verses = chapters[d.chapter - 1];
      const hero = verses[0].length > 90 ? `${verses[0].slice(0, 90)}…` : verses[0];
      const q1 = verses[0].length > 60 ? `${verses[0].slice(0, 60).replace(/\s+\S*$/, '')}…` : verses[0];
      const hymn = d.hymnNo ? `찬송 ${d.hymnNo}장 ${d.hymnTitle}`.trim() : '';
      await applyBulletinVerse(
        db.doc(`verses/${vDate}`),
        {
          date: vDate,
          reference: ref,
          heroText: hero,
          passageTitle: `${ref} (새벽예배 본문)`,
          passage: verses.map((t, i) => ({ verse: i + 1, text: t })),
          ...(d.hymnNo ? { hymnNo: d.hymnNo, hymnTitle: d.hymnTitle } : {}),
        },
        {
          meditation:
            `오늘 새벽예배 본문은 ${ref}, 전체 ${verses.length}절입니다.\n\n` +
            `본문은 이렇게 시작합니다.\n"${q1}" (1절)\n\n` +
            (hymn ? `오늘 찬송은 ${hymn}입니다.\n\n` : '') +
            '처음부터 끝까지 천천히 읽어 내려가며, 오늘 나에게 주시는 한 구절을 찾아보세요. ' +
            '마음에 머무는 구절이 있다면 그 앞에 잠시 멈추어 보세요. ' +
            '그 한 구절이 오늘 하나님께서 나에게 건네시는 말씀입니다.',
          application: [
            '본문에서 가장 마음에 닿은 구절을 골라 소리 내어 한 번 더 읽어 보세요.',
            '그 구절이 지금 나의 형편에 주는 의미를 생각하며, 오늘 실천할 한 가지를 정해 보세요.',
            '받은 은혜를 오늘 만나는 한 사람과 나누어 보세요.',
          ],
          prayer:
            `말씀으로 하루를 열게 하시니 감사합니다. 오늘 ${ref} 말씀을 읽으며 마음에 ` +
            '새긴 구절을 하루 동안 기억하게 하시고, 그 말씀이 저의 생각과 걸음을 인도하게 ' +
            '하옵소서. 읽는 것에서 그치지 않고 삶의 자리에서 열매 맺게 하옵소서. ' +
            '예수님의 이름으로 기도합니다. 아멘.',
        },
        `  – ${vDate} ${ref}`,
      );
      console.log(`  ✓ ${vDate}  ${ref} (${verses.length}절)${hymn ? ` · ${hymn}` : ''}`);
      dawnFromVerses.push({ day: dayLabel, passage: ref, hymnNo: d.hymnNo || null });
      wrote++;
    }
    console.log(`  → 매일 말씀 ${wrote}건 등록 (새벽예배 게시판)`);
    if (empty.length) await syncQtVerses(empty, bible, findBook, morningRestWeek);
  }

  // 게시판에 그 주 글이 없다 — 생명의 삶 본문으로 채운다.
  // 주보 PDF 표를 좌표로 더듬어 읽던 길은 2026-12에 걷어냈다.
  const week = dawnWeekDates();
  // 게시판에 있는 날은 생명의 삶으로 덮지 않는다 — 주간을 잘못 잡았더라도
  // 교회가 읽는 본문이 있으면 그것이 먼저다.
  const fromBoard = week.filter((d) => morningByDate.get(d)?.book);
  const rest = week.filter((d) => !fromBoard.includes(d));
  if (fromBoard.length) {
    console.log(`[새벽] 주간은 못 맞췄지만 게시판에 있는 ${fromBoard.length}일은 게시판으로 등록합니다`);
    await registerFromMorningBoard(fromBoard);
  }
  if (rest.length) await syncQtVerses(rest, bible, findBook, morningRestWeek);
}

/**
 * 생명의 삶(두란노 QT) 본문표로 그날 말씀 등록.
 * restWeek — 안식 주간이라 새벽예배 자체가 없는 주. 안내 문구가 달라지고,
 * 앱에서 '설교 듣기'를 숨기도록 문서에 표시를 남긴다.
 */
async function syncQtVerses(dates, bible, findBook, restWeek = false) {
  const { fetchQtMonth } = await import('./qt-passages.mjs');
  console.log(
    restWeek ? '[말씀] 안식 주간 — 생명의 삶 본문 등록:' : '[말씀] 생명의 삶 QT 본문 등록:',
  );
  // 두란노 페이지는 EUC-KR
  const fetchText = async (url) => {
    const res = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'ko,en' } });
    const buf = Buffer.from(await res.arrayBuffer());
    return new TextDecoder('euc-kr').decode(buf);
  };

  const months = new Map(); // "YYYY-M" → Map(일 → 본문)
  for (const d of dates) {
    const [y, m, dd] = d.split('-').map(Number);
    const key = `${y}-${m}`;
    if (!months.has(key)) {
      const { url, days } = await fetchQtMonth(y, m, fetchText);
      console.log(`  · ${y}년 ${m}월호 본문표: ${days.size}일치 ${url ?? '(글을 찾지 못함)'}`);
      months.set(key, days);
    }
    const p = months.get(key).get(dd);
    if (!p) {
      console.log(`  – ${d}: 본문표에 그날 본문이 없습니다`);
      await removeAutoVerse(d);
      continue;
    }
    const bookName = findBook(p.book);
    const chapters = bookName ? bible[bookName] : null;
    if (!chapters) {
      console.log(`  – ${d}: 책 이름 인식 불가 (${p.book})`);
      verseFailures.push(`${d} "${p.book}"(책 이름 인식 불가)`);
      continue;
    }
    const picked = [];
    for (let c = p.ch1; c <= p.ch2; c++) {
      const verses = chapters[c - 1] ?? [];
      const from = c === p.ch1 ? p.v1 : 1;
      const to = c === p.ch2 ? Math.min(p.v2, verses.length) : verses.length;
      for (let v = from; v <= to; v++) {
        if (!verses[v - 1]) continue;
        picked.push({ verse: v, text: p.ch2 > p.ch1 ? `[${c}장] ${verses[v - 1]}` : verses[v - 1] });
      }
    }
    if (!picked.length) {
      console.log(`  – ${d}: 본문 절을 찾지 못했습니다`);
      continue;
    }
    const ref =
      p.ch2 > p.ch1
        ? `${bookName} ${p.ch1}:${p.v1}-${p.ch2}:${p.v2}`
        : p.v2 > p.v1
          ? `${bookName} ${p.ch1}:${p.v1}-${p.v2}`
          : `${bookName} ${p.ch1}:${p.v1}`;
    const docRef = db.doc(`verses/${d}`);
    const first = picked[0].text.replace(/^\[\d+장\]\s*/, '');
    const wrote = await applyBulletinVerse(
      docRef,
      {
        date: d,
        reference: ref,
        heroText: first.length > 90 ? `${first.slice(0, 90)}…` : first,
        passageTitle: restWeek
          ? `${ref} (안식 주간 · 생명의 삶 본문)`
          : `${ref} (생명의 삶 본문)`,
        passage: picked,
        restWeek,
        restNote: restWeek ? '안식 주간으로 새벽예배가 없습니다' : null,
      },
      {
      meditation:
        (restWeek
          ? `안식 주간으로 새벽예배가 없습니다. 생명의 삶 본문으로 함께합니다. 오늘 본문은 ${ref}, 모두 ${picked.length}절입니다.\n\n`
          : `오늘 새벽예배는 생명의 삶 본문으로 드립니다. 오늘 본문은 ${ref}, 모두 ${picked.length}절입니다.\n\n`) +
        `천천히 소리 내어 읽으며, 마음에 머무는 한 구절을 찾아보세요. ` +
        `그 구절 앞에 잠시 멈추어 오늘 나에게 주시는 말씀으로 받아보세요.`,
      application: [
        '본문에서 가장 마음에 닿은 구절을 한 번 더 읽어 보세요.',
        '그 구절이 오늘 나의 형편에 주는 의미를 생각하며, 실천할 한 가지를 정해 보세요.',
        '받은 은혜를 오늘 만나는 한 사람과 나누어 보세요.',
      ],
      prayer:
        `말씀으로 하루를 열게 하시니 감사합니다. 오늘 ${ref} 말씀을 마음에 새기게 하시고, ` +
        `그 말씀이 하루의 생각과 걸음을 인도하게 하옵소서. ` +
        `예수님의 이름으로 기도합니다. 아멘.`,
      },
      `  – ${d} ${ref}`,
    );
    // 쓰지 않았는데 ✓를 찍으면 기록을 믿을 수 없다 — 잠긴 날(손으로 올린
    // 특별예배 본문)을 건너뛰고도 "등록했다"고 적어, 덮어쓴 줄 알았다.
    if (wrote) console.log(`  ✓ ${d}  ${ref} (${picked.length}절)`);
  }
}

/** 자동 등록해 둔 말씀 지우기 (직접 올린 말씀은 그대로 둔다) */
async function removeAutoVerse(d) {
  const ref = db.doc(`verses/${d}`);
  const cur = await ref.get();
  if (cur.exists && cur.get('source') === 'auto') {
    await ref.delete();
    console.log(`  – ${d}: 자동 등록분을 지웠습니다`);
  }
}

// 마지막 자동 확인 결과 — 관리자 화면 '자동 동기화 상태'에 표시된다
async function writeStatus(changed, note) {
  try {
    await db.doc('syncStatus/bulletin').set({
      at: FieldValue.serverTimestamp(),
      bulletinDate: date,
      changed,
      note,
    });
  } catch (e) {
    console.log(`  ! 상태 기록 실패(무해): ${e.message}`);
  }
}

/**
 * 말씀 등록에 실패한 날들 — 주보에 책 이름이 틀리게 찍히거나(예례미야) 장
 * 번호가 성경 범위를 벗어나면 그날 말씀이 통째로 안 들어간다. 그런데 홈
 * 말씀 카드는 "오늘 이하 최신"을 보여주므로, 앱에서는 어제 말씀이 그대로
 * 남아 있을 뿐 아무 표시가 없다 — 실제로 2026-09-10에 그렇게 하루가
 * 조용히 빠졌다. 그래서 실패를 모아 두었다가 사역자에게 알린다.
 */
/**
 * 등록 실패를 관리자에게 알린다 — 목회자에게는 보내지 않는다.
 * 주보 표기 오류는 파싱을 손봐야 풀리는 일이라 목사님이 하실 수 있는 게
 * 없다. 고칠 수 있는 사람에게만 간다(admins 중 role이 pastor가 아닌 계정).
 */
async function notifyVerseFailures() {
  if (verseFailures.length === 0) {
    // 지난번 실패 기록이 남아 관리자 화면에 계속 경고가 뜨지 않도록 지운다
    await writeStatusField({ verseFailures: [], verseFailedAt: null, verseFailedNotified: [] });
    return;
  }
  const lines = verseFailures.join(', ');
  // 같은 실패를 매번 다시 알리지 않는다 — 주보는 하루에도 여러 번 다시 읽히고,
  // 그때마다 똑같은 알림이 쌓였다(2026-12-05·06에 같은 알림이 세 번 왔다).
  // 관리자 화면 경고는 그대로 두고, 밀어주는 알림만 내용이 바뀔 때 보낸다.
  let already = null;
  try {
    already = (await db.doc('syncStatus/bulletin').get()).data()?.verseFailedNotified ?? null;
  } catch {
    already = null;
  }
  const same = Array.isArray(already) && already.join(', ') === lines;
  await writeStatusField({
    verseFailures,
    verseFailedAt: FieldValue.serverTimestamp(),
    verseFailedNotified: verseFailures,
  });
  if (same) {
    console.log(`  · 같은 실패를 이미 알렸습니다 — 알림은 보내지 않습니다: ${lines}`);
    return;
  }
  await notifyAdmins({
    what: '등록 실패',
    title: '⚠️ 말씀 등록 실패',
    body: `${lines} — 주보 본문 표기를 확인해 주세요.`,
    tag: 'verse-fail',
  });
}

/**
 * 관리자(목회자 제외)의 알림 켠 기기로 보낸다 — scripts/lib/notify.mjs 를 쓴다.
 *
 * 주보를 자동으로 읽다 보면 사람이 봐야 할 일이 생긴다 — 말씀을 등록하지
 * 못했거나, 헌금 표 숫자가 서로 안 맞거나. 그동안은 관리자 화면에 적어
 * 두기만 해서, 들어가 보셔야 알 수 있었다. 눌러서 바로 관리자 화면으로
 * 가게 한다.
 */
function notifyAdmins(args) {
  return notifyAdminsTo(db, args);
}

/**
 * 주보를 읽다 생긴 문제들을 기록하고, 사역자에게 한 번에 알린다.
 *
 * 조각마다 알림을 보내면 울려 대기만 하므로 끝에 모아 한 번 보낸다.
 * 주보 동기화는 토·일 내내 여러 번 도니, 지난번과 똑같은 문제면 기록만
 * 남기고 알림은 건너뛴다. 문제가 없어지면 기록도 지워 사역자 화면에
 * 묵은 경고가 남지 않게 한다.
 */
/**
 * 빈 칸 지킴이 — 지난주엔 있던 칸이 이번 주에 통째로 비면 알린다.
 *
 * 주보는 사람이 손으로 만든다. 서식이 조금만 달라져도 어느 칸 하나가
 * 조용히 비는데, 예외가 나는 게 아니라서 아무도 모른 채 넘어갔다.
 * 2026-12-20 주보의 교회 소식이 그렇게 빠졌고, 형님이 앱을 보고 나서야
 * 알았다. 사람이 아니라 앱이 먼저 알아채야 한다.
 *
 * 지난주와 견주는 이유 — 야외예배 주보처럼 칸이 원래 없는 주가 있어서,
 * "0건이면 무조건 문제"로 보면 헛알림이 쌓인다.
 */
let sectionCounts = null;


async function notifyTroubles() {
  // 지난 주보 다시 보기는 알리지 않는다 — notifyOfferingWarning 쪽 설명 참고
  if (TARGET_DATE) {
    if (troubles.length) console.log(`  (지난 주보 다시 보기 — 알림은 보내지 않습니다)`);
    return;
  }
  let prev = [];
  try {
    prev = (await db.doc('syncStatus/bulletin').get()).get('troubles') ?? [];
  } catch {
    /* 못 읽으면 새 문제로 본다 */
  }
  if (troubles.length === 0) {
    await writeStatusField({ troubles: [], troublesDate: null, troubledAt: null });
    return;
  }
  await writeStatusField({
    troubles,
    troublesDate: date,
    troubledAt: FieldValue.serverTimestamp(),
  });
  if (JSON.stringify(prev) === JSON.stringify(troubles)) {
    console.log('  (주보 읽기 문제는 지난번과 같아 알림은 보내지 않습니다)');
    return;
  }
  const head = troubles[0];
  await notifyAdmins({
    what: '주보 읽기',
    title: '⚠️ 주보를 읽다 문제가 있었습니다',
    body:
      troubles.length === 1
        ? `${date} 주보 — ${head}`
        : `${date} 주보 — ${head} 외 ${troubles.length - 1}건`,
    tag: 'bulletin-trouble',
  });
}


/** syncStatus/bulletin에 항목만 덧붙인다(다른 값은 건드리지 않는다) */
async function writeStatusField(fields) {
  try {
    await db.doc('syncStatus/bulletin').set(fields, { merge: true });
  } catch (e) {
    console.log(`  ! 상태 기록 실패(무해): ${e.message}`);
  }
}




// ── 3.8 예배 순서·설교·공지·헌금·예배위원·섬기는 사람들 추출 ──────
// 주보 면(각 반쪽) 텍스트에서 정해진 라벨을 찾아 그 아래 내용을 모은다.
// 주보 레이아웃이 조금씩 달라져도 버티도록 각 항목은 실패해도 나머지에
// 영향 없이 빈 값으로 남는다 — 앱 쪽에서는 값이 있는 카드만 보여준다.


const ORDER_LABELS = [
  '성도의 교제', '예배의 부름', '경배와 기도', '성찬식',
  '성경봉독', '설교', '선교사 파송', '결단의 찬양', '봉헌', '축도',
  // 야외예배 등 1부/2부 구분 없는 단일 예배 주보 — 항목 이름 자체가 다르다.
  // ('찬송 / 헌금'을 짧은 '찬송'보다 먼저 둬야 그 줄이 '찬송'으로 잘못 잘리지 않는다)
  '참회의 기도/신앙고백', '찬송 / 헌금', '어린이 설교', '교회소식 / 새가족환영', '기도', '찬송',
  // 2026-09-06(성찬주일)부터 예배 순서 서식이 통째로 바뀌었다 — 이름도
  // 새로 생기고("예배로의 부름", "경배 찬양" 등), 큰 흐름 구간 표시("말씀",
  // "듣고응답함", "성찬", "파송")까지 라벨처럼 한 줄만 따로 찍힌다. 이런
  // 구간 표시도 그냥 라벨 하나로 잡아 둬야, 라벨 없는 다음 줄로 오인해
  // 앞 항목 상세줄에 잘못 이어붙는 걸 막는다("파송 찬양"을 "파송"보다
  // 먼저 둬야 "파송 찬양 [...]" 줄이 "파송"으로 짧게 잘리지 않는다).
  '모임', '공동체 소식', '예배로의 부름', '하나님앞으로', '경배 찬양', '입례',
  '참회의 기도', '신앙고백', '용서의 선언', '평화의 나눔', '말씀', '교회의 기도',
  '듣고응답함', '찬양', '성찬으로의 초대', '분병과 분잔', '믿음의재고백',
  '믿음의 재고백', '성찬', '파송 찬양', '파송', '세상으로',
  // "1부 특송"/"2부 특송"도 자체 라벨로 잡아야 한다 — 바로 앞 줄이 "성찬"
  // 같은 구간 표시(HEADER_LABELS)면, 라벨 없는 줄로 오인될 경우 화면에서
  // 아예 안 쓰는 그 구간 표시의 상세줄에 묻혀 통째로 사라진다.
  '1부 특송', '2부 특송', '축복과 파송',
  // 2026-11-22 추수감사 연합예배 주보에서 빠져 있던 이름들. 라벨로 못 잡으면
  // 그 줄이 바로 앞 항목의 상세줄로 빨려 들어간다 — "송영 거룩하신 하나님
  // (Give Thanks)"이 설교 제목 뒤에 붙어 버렸고, "입교식"과 입교자 세 분
  // 이름은 '성도의 교제' 칸에 묻혀 화면에서 아예 안 보였다.
  // ('찬송가'를 '찬송'보다, '어린이 찬양'을 '찬양'보다 먼저 둔다.)
  '어린이 찬양', '어린이찬양', '특별 찬양', '특별찬양', '찬송가', '송영',
  '입교식', '세례식', '헌금',
];
const VARY_LABELS = new Set(['성도의 교제', '경배와 기도']);

/**
 * 1부/2부로 나뉜 주보에서 "경배와 기도" 칸 안에 들어가는 글들.
 *
 * 이 이름들은 다른 서식(2026-09-06 성찬주일 서식, 야외예배 주보)에서는
 * 저마다 독립된 예배 순서라 라벨 목록에 들어 있다. 그런데 1부/2부 주보에서
 * 라벨로 잡아 버리면 경배와 기도 칸이 비고, 1부·2부로 나뉘어 있던 내용이
 * 한 줄에 통째로 쏟아진다(2026-10-11 주보에서 그렇게 됐다).
 *
 * 그래서 "경배와 기도" 항목을 이미 만든 주보에서는 이 이름들을 라벨로 보지
 * 않고 그 칸의 내용으로 둔다. 두 서식은 같은 주보에 섞여 나오지 않는다 —
 * 경배와 기도가 있으면 1부/2부 서식이고, 없으면 다른 서식이다.
 */
const INSIDE_WORSHIP_SET = new Set([
  '참회의 기도/신앙고백',
  '참회의 기도',
  '신앙고백',
  '용서의 선언',
  '평화의 나눔',
  '찬송',
  '찬송 / 헌금',
  // 아래는 단일 예배 주보에서만 독립된 항목이다 — 1부/2부 주보에서는
  // "경배와 기도" 칸 안에 들어가는 글이라 라벨로 보면 그 칸이 비어 버린다.
  '찬송가',
  '특별 찬양',
  '특별찬양',
  '어린이 찬양',
  '어린이찬양',
  '송영',
  '헌금',
]);
// 2026-09-06 서식은 예배 전체를 "모임·말씀·성찬·파송" 네 흐름으로 크게
// 나누고, 그 제목 밑에 작은 부제를 하나씩 곁들인다(모임=하나님 앞으로,
// 말씀=듣고 응답함, 성찬=믿음의 재고백, 파송=세상으로). 이 짝은 매주
// 바뀌는 내용이 아니라 서식 자체에 고정된 것이라 표로 바로 둔다(부제 글자
// 자체는 원문에 띄어쓰기 없이 찍혀 나오는데, 화면엔 띄어서 보여준다).
const HEADER_SUBTITLE = {
  모임: '하나님 앞으로',
  말씀: '듣고 응답함',
  성찬: '믿음의 재고백',
  파송: '세상으로',
};
const HEADER_LABELS = new Set(Object.keys(HEADER_SUBTITLE));
// 구간 제목 줄보다 먼저 나오지만 서식상 그 구간에 속하는 항목(성찬 칸의 첫 줄 "봉헌")
const HEADER_PULL_BEFORE = { 성찬: new Set(['봉헌']) };
// 위 부제 글자들은 그 자체로는 독립된 예배 순서 항목이 아니라 제목에 딸린
// 설명일 뿐이다 — 원문에서 만나면 이미 HEADER_SUBTITLE로 채워 뒀으니 그냥
// 건너뛴다(달리 다루지 않으면 바로 앞/뒤 실제 항목에 잘못 이어붙는다).
// ('세상으로'는 실제 원문에서 "세상으로 ¶ 축복과 파송"처럼 옆 항목과 ¶로
// 한 줄에 붙어 나온다 — 아래 라벨 처리에서 ¶ 뒤 항목은 살리고 부제만 버린다.
// '믿음의재고백'(띄어쓰기 없음)은 성찬 칸 부제가 목록 줄에 겹쳐 찍힌 잔여물.)
const DECORATIVE_SUBTITLES = new Set(['하나님앞으로', '듣고응답함', '믿음의재고백', '믿음의 재고백', '세상으로']);
const SCRIPTURE_LIKE = /\d{1,3}\s*[:：\-–~]\s*\d{1,3}|\d{1,3}\s*장/;
const PREACHER_SUFFIX = /(목사|전도사|강도사|선교사|장로|집사|권사)\s*$/;
// '*'(또는 새 서식의 '✻')는 "일어서 주시기 바랍니다" 표시라 그대로 남긴다.
// '¶'는 원본 디자인의 장식 따옴표(“ ”)가 폰트 인식 오류로 깨져 나온 것이라
// 항상 제거한다.
/**
 * 종이 주보의 오타·붙어 버린 글자를 바로잡는 표.
 *
 * 주보는 그대로 옮기는 게 원칙이라, 관리자가 "이건 고쳐 달라"고 짚어 준
 * 것만 여기에 적는다. 짐작으로 고치지 않는다. pdftotext가 글자 사이
 * 띄어쓰기를 지워 버리는 탓에, 띄어쓰기까지 같이 되살릴 수 있게 찾을 글도
 * 띄어쓰기를 뗀 모양으로 둔다.
 */
const TEXT_FIXES = [
  // 2026-11-22 송영 — 주보에 "거룩하신하니님"으로 인쇄됨(관리자 확인)
  { from: '거룩하신하니님', to: '거룩하신 하나님' },
];

/**
 * 예배 이름의 띄어쓰기 되살리기.
 *
 * pdftotext는 글자 사이 띄어쓰기를 지워 버려서 "추수감사주일연합예배"처럼
 * 한 덩어리로 들어온다. 화면에 그대로 쓰면 읽기 어렵다. 짐작으로 자르면
 * 엉뚱해지므로, 교회가 실제로 쓰는 예배 이름만 표로 적어 둔다.
 */
const SERVICE_NAME_SPACING = [
  [/추수\s*감사\s*주일\s*연합\s*예배/g, '추수 감사주일 연합예배'],
  [/추수\s*감사\s*주일\s*예배/g, '추수 감사주일예배'],
  [/성탄\s*주일\s*연합\s*예배/g, '성탄주일 연합예배'],
  [/성탄\s*연합\s*예배/g, '성탄 연합예배'],
  [/주일\s*연합\s*예배/g, '주일 연합예배'],
  [/야외\s*예배\s*및\s*체육\s*대회/g, '야외예배 및 체육대회'],
  [/송구\s*영신\s*예배/g, '송구영신예배'],
  [/신년\s*주일\s*예배/g, '신년주일예배'],
];

/**
 * 설교 제목의 띄어쓰기 되살리기.
 *
 * pdftotext가 띄어쓰기를 지워서 '"그럼에도,여전히하나님/Yet,StillGod"'처럼
 * 다 붙어 들어온다. 한글을 낱말로 가르는 건 기계가 함부로 할 일이 아니라서,
 * 틀릴 수 없는 자리에서만 띄운다 —
 *   · 쉼표 뒤          "그럼에도,여전히" → "그럼에도, 여전히"
 *   · 빗금 양쪽        "하나님/Yet"      → "하나님 / Yet"
 *   · 한글과 영문 사이 "하나님Yet"       → "하나님 Yet"
 *   · 영문 대문자 앞   "StillGod"        → "Still God"
 * 그리고 설교 제목에 거의 늘 나오는 낱말 앞(아래 표)에서만 한 칸 띄운다.
 * 표에 없는 한글 붙음은 그대로 둔다 — 짐작으로 자르면 없는 말이 생긴다.
 */
const TITLE_WORDS = [
  '하나님', '예수님', '예수', '그리스도', '성령', '주님',
  '말씀', '복음', '교회', '기도', '은혜', '사랑', '믿음', '감사', '소망',
];
// 뒤돌아보기(lookbehind)로 찾아야 "예수그리스도"처럼 표의 낱말이 잇달아
// 붙은 것도 다 띄어진다(앞 글자를 먹어 버리면 다음 낱말을 놓친다).
const TITLE_WORD_RE = new RegExp(`(?<=[가-힣])(${TITLE_WORDS.join('|')})`, 'g');




/** 위 표대로 고치고, 무엇을 고쳤는지 기록에 남긴다 */
function applyTextFixes(s) {
  let out = s;
  for (const f of TEXT_FIXES) {
    if (!out.includes(f.from)) continue;
    out = out.split(f.from).join(f.to);
    console.log(`  · 주보 글자 바로잡기: "${f.from}" → "${f.to}"`);
  }
  return out;
}

const cleanText = (s) =>
  applyTextFixes(s.replace(/¶/g, ' ').replace(/\s+/g, ' ').trim());


// 접두어만 보면 '찬송'이 '찬송가'까지 집어삼키므로, 라벨 바로 뒤가
// 공백·'*'·'.'(점선 구분선)·끝 중 하나일 때만(=단어 경계) 라벨로 인정한다.
// '.'은 2026-09-06부터 "설교........하나님은..."처럼 라벨과 내용 사이 점선을
// 공백 없이 바로 붙여 찍는 항목이 생겨서 추가했다.
/** 띄어쓰기를 뗀 모양 — 주보마다 띄어쓰기가 달라 비교는 뗀 모양으로 한다 */
const squash = (s) => String(s).replace(/\s+/g, '');




// 2026-09-06부터 "일어서 주십시오" 표시가 라벨 뒤에 붙는 '*' 대신, 라벨
// 앞에 붙는 '✻'(또는 '＊') 기호로 바뀌었다 — 라벨 매칭 전에 떼어내고,
// 있었으면 표시해 둔다(찾은 라벨 뒤에 예전처럼 '*' 조각으로 되돌려 넣어
// 기존 hasStar 처리가 그대로 동작하게 한다).
const STAR_PREFIX = /^[✻＊]\s*/;

// 예배 순서가 끝났음을 알리는 줄 — 일어서기 안내, 그리고 그 아래 이어지는
// 새벽예배·금요영성집회 본문표(요일 칸 포함).
const ORDER_END =
  /^[*✻＊]?\s*(표는|일어서|새벽\s*예배|금요\s*영성집회|생명의\s*삶)|^[월화수목금토일]\s*\(\s*\d{1,2}\s*일\s*\)/;

// 예배 순서 항목 라벨이 시작되기 전, "주일 야외예배 (오전 10시)"처럼 그 주
// 예배 자체를 소개하는 줄 — 있으면 홈 화면이 그 주만 다른 예배 시간·형태를
// 안내하는 데 쓴다(1부/2부 없는 단일 예배 주 등).
// 예배 시각 표기 — 한글("오전 11시", "오후 7시 30분")과 영문("8:50AM", "11AM") 둘 다.
const SERVICE_TIME = /(?:오전|오후)\s*\d{1,2}\s*시(?:\s*\d{1,2}\s*분)?|\d{1,2}(?::\d{2})?\s*[AaPp]\.?[Mm]\.?/g;

/** 예배 이름처럼 보이는 줄인가 — "…예배", "…연합예배" 등 */
const SERVICE_NAME_LINE = /예배$/;


// 새벽예배 칸은 "책이름 N장" 아니면 QT 교재를 보는 "생명의 삶" 둘 중 하나뿐이다
// (syncDawnVerses 쪽 주석 참고) — 칸 사이 공백이 몇 칸인지로 나누면 그 주 PDF의
// 여백이 좁을 때(특히 '생명의 삶'이 연달아 나올 때) 옆 칸과 붙어버리므로,
// 이 두 형태 자체를 패턴으로 찾아 나눈다.
// 책이름과 장 사이 공백은 있을 수도 없을 수도 있다("이사야 39장"/"이사야39장").
const DAWN_CELL = /[가-힣A-Za-z]+\s*\d+장|생명의\s*삶/g;


const HAS_HANGUL = /[가-힣]/;
const HYMN_HEADER = /^찬송가\s*(\d+)\s*장\s*\[([^\]]+)\]/;
// "책이름 [English] 장:절" — 대괄호 안이 영문 책이름인 줄만 성경 본문 시작으로 본다
const READING_HEADER = /^([가-힣A-Za-z0-9() ]+?)\s*\[([A-Za-z][^\]]*)\]\s*(\d+[:.]\d+(?:[-–]\d+)?)/;





/**
 * 주보에 잘못 인쇄된 헌금 숫자를 바로잡는다.
 *
 * 주보를 그대로 옮기는 것이 원칙이다. 다만 인쇄된 숫자 자체가 틀린 때가
 * 있고, 그대로 두면 앱에서도 합계가 안 맞는다. 동기화는 매번 PDF를 다시
 * 읽으므로 데이터베이스만 고치면 다음 주에 도로 돌아간다 — 그래서 여기
 * 적어 둔다.
 *
 * 교회에서 확인해 주신 값만 적는다. 짐작으로 고치지 않는다.
 */
const OFFERING_FIXES = {
  // 2026-11-15: 감사헌금 한어부가 1,915.00으로 인쇄됐는데 1,195.00이 맞다
  // (교회 확인). 1,195로 하면 인쇄된 합계 12,646.00과 정확히 맞는다.
  '2026-11-15': [{ row: '감사헌금', column: '한어부', value: '1,195.00' }],
};





/** 4면 — 섬기는 사람들 */
// 새벽예배·금요성령집회 표와 같은 줄에 섞여 들어오는 잡음(아래 extractStaff
// 주석 참고) — 담당 이름으로 이어붙이면 안 되는 줄들.
const STAFF_NOISE = /^(새벽예배|금요성령집회)$/;




// 안식 주간 — 새벽예배와 금요성령집회를 그 주 통째로 쉰다.
// 앱이 "금요성령집회 금(25일)"을 본문만 빈 채로 보여 주면 집회는 있는 것처럼
// 읽히므로, 쉬는 주인지를 따로 남겨 둔다.
// 새벽예배 게시판 글 제목이 "… 는 안식주간입니다"라고 말해 준다
let restWeekFlag = morningRestWeek;
// ── 주보 읽기는 하지 않는다 ────────────────────────────────────
// 2026-12 결정: 주보는 PDF 원본 그대로만 보여준다.
//
// 주보 PDF에는 "글자와 그 좌표"만 들어 있다. 어느 글자가 어느 칸에
// 속하는지는 좌표로 되짚어 맞혀야 했고, 상자를 조금만 옮겨도 빗나갔다.
// 12월 한 달에만 여섯 번 깨졌다 — 결단찬양의 ✻, 띄어 쓴 "예레미야 애가",
// 봉헌 칸에 들어앉은 특송, 교회 주소 줄에 붙은 안식주간 안내, 번호가
// 사라진 교회 소식… 그때마다 사람이 먼저 발견해서 고쳐 달라고 해야 했다.
//
// 앱에 정말 필요한 것(새벽예배 본문, 주일 성경봉독·설교 제목)은 교회가
// 홈페이지 게시판에 글로 올린다. 글은 글자라서 더듬을 것이 없다. 그래서
// 그 둘은 게시판에서 가져오고(위 1-2·1-3), 주보는 쪽 그림으로만 보여준다.
//
// 아래 칸들은 더 이상 채우지 않는다. 앱 주보 화면도 그림만 보여준다.
console.log('[주보] 주보는 PDF 원본 그대로만 보여줍니다 — 내용을 읽지 않습니다.');

// 특별예배(송구영신·성탄 등) 본문을 사람이 확인할 때만 쓰는 출력.
// 아무것도 저장하지 않는다 — 주보에 적힌 성경봉독·설교 제목을 그대로 보여줄 뿐.
if (process.env.DEBUG_FALLBACK) {
  try {
    const faces = buildFaces();
    console.log('[예비] 주보 성경봉독:', extractSundayScripture(faces) || '(못 찾음)');
    console.log('[예비] 주보 설교 제목:', extractSermonTitle(faces) || '(못 찾음)');
  } catch (e) {
    console.log('[예비] 주보를 읽지 못했습니다:', e.message);
  }
}

// ── 설교 메모만은 가져온다 ─────────────────────────────────────
// 말씀 탭 메모 칸의 "괄호 채우기"와 "나눔 질문"이다. 교인이 주일에 직접
// 적어 넣는 칸이라 내용이 있어야 쓸모가 있다.
//
// 주일예배 게시판 글에 "설교메모:"·"나눔질문:" 줄이 있으면 그걸 쓴다 —
// 글이라 깨질 일이 없고, 주보가 그림이 되어도 산다. 없으면 주보 PDF에서
// 읽는다. 표나 칸을 좌표로 맞히는 것이 아니라 "(____)"와 "[나눔 질문]"
// 처럼 뚜렷한 표시를 찾는 방식이라, 걷어낸 다른 추출보다 덜 깨진다.
let noteLines = [];
let shareQuestions = [];
{
  const post = sundayByDate.get(date);
  if (post?.noteLines?.length || post?.shareQuestions?.length) {
    noteLines = post.noteLines ?? [];
    shareQuestions = post.shareQuestions ?? [];
    console.log(
      `[설교노트] 주일예배 게시판에서 가져옴 — 괄호 채우기 ${noteLines.length}줄 · 나눔 질문 ${shareQuestions.length}개`,
    );
  } else {
    try {
      const faces = buildFaces();
      noteLines = extractNoteLines(faces);
      shareQuestions = extractShareQuestions(faces);
    } catch (e) {
      console.log(`[설교노트] 주보에서 읽지 못했습니다: ${e.message}`);
    }
  }
}


// 같은 PDF라도 다시 그려야 할 때가 있다 — 쪽을 나누는 방식을 고쳤을 때처럼.
// 평소에는 꺼져 있어, 같은 주보로 여러 번 돌아도 그림을 다시 만들지 않는다.
const REBUILD = process.env.REBUILD === '1';
if (REBUILD) console.log('[주보] 다시 그리기: 같은 PDF라도 쪽 이미지를 새로 만듭니다.');

const existing = await db.doc(`bulletins/${date}`).get();
if (!REBUILD && existing.exists && existing.get('pdfHash') === pdfHash) {
  console.log(`완료: ${date} 주보는 이미 최신입니다 (변경 없음).`);
  // 추출 결과가 기존 값과 다르면(로직 개선 등) 이미지는 그대로 두고 텍스트만 갱신
  const patch = {};
  const patchIfChanged = (key, val) => {
    if (val == null) return;
    if (Array.isArray(val) && !val.length) return;
    if (JSON.stringify(existing.get(key) ?? null) !== JSON.stringify(val)) patch[key] = val;
  };
  patchIfChanged('restWeek', restWeekFlag);
  patchIfChanged('noteLines', noteLines);
  patchIfChanged('shareQuestions', shareQuestions);
  if (Object.keys(patch).length) {
    await db.doc(`bulletins/${date}`).set(patch, { merge: true });
    console.log(`  → 텍스트 내용 갱신: ${Object.keys(patch).join(', ')}`);
  }
  await writeStatus(false, '이미 최신 (변경 없음)');
  await notifyVerseFailures();
  await notifyTroubles();
  process.exit(0);
}

// ── 4. PDF → 반쪽 페이지 JPEG ──────────────────────────────────
execFileSync('pdftoppm', ['-jpeg', '-r', '200', '-jpegopt', 'quality=90', join(dir, 'in.pdf'), join(dir, 'sheet')]);
const sheetFiles = readdirSync(dir).filter((f) => f.startsWith('sheet')).sort();
console.log(`[변환] ${sheetFiles.length}장 렌더링`);

const MAX_BYTES = 675_000; // base64 후 ~900KB (Firestore 1MB 한도 아래)
async function encode(img) {
  for (const q of [82, 70, 58, 45]) {
    const buf = await img.clone().jpeg({ quality: q }).toBuffer();
    if (buf.length <= MAX_BYTES) return buf;
  }
  throw new Error('페이지 이미지가 너무 큽니다.');
}

/**
 * 같은 면이 두 번 올라가는 것을 막는다.
 *
 * 2026-12-25 성탄 주보가 두 쪽인데 앱에 네 쪽으로 올라갔다. 가로로 된 장을
 * 반으로 가르는데, 같은 내용이 두 번 들어 있으면 똑같은 면이 거듭 나온다.
 *
 * 같은 PDF 내용을 같은 해상도로 그린 것이라 두 면은 거의 똑같이 나오므로,
 * 작게 줄여 견주면 확실히 가려낸다. 가로 폭이 홀수일 때 한 점씩 어긋날 수
 * 있어 아주 조금만 봐준다 — 서로 다른 면은 이 기준에 걸리지 않는다
 * (같은 주보의 다른 면끼리 실측 8.2·8.4, 기준은 3).
 */
/**
 * 한 면에 적힌 글을 가져온다 — 그림만 견주면 가릴 수 없는 것을 가린다.
 *
 * 같은 쪽을 두 번 찍은 주보인지, 서로 다른 두 면인지는 글을 보면 확실하다.
 * 그림은 비슷해 보여도(흰 바탕에 글이 있는 두 면은 늘 비슷하다) 글이 같으면
 * 같은 쪽이고, 글이 다르면 다른 쪽이다. 글은 밖으로 내보내지 않고, 길이와
 * 같은지 여부만 기록에 남긴다.
 */
function faceText(pageNo, x, y, w, h) {
  try {
    return execFileSync(
      'pdftotext',
      ['-f', String(pageNo), '-l', String(pageNo),
       '-x', String(Math.round(x)), '-y', String(Math.round(y)),
       '-W', String(Math.round(w)), '-H', String(Math.round(h)),
       join(dir, 'in.pdf'), '-'],
      { encoding: 'utf8' },
    ).replace(/\s+/g, '');
  } catch {
    return '';
  }
}

/**
 * 두 면의 글이 사실상 같은가.
 *
 * 같은 쪽을 두 번 찍었어도 글자 수가 한둘 어긋날 수 있다 — 가운데 자르는
 * 자리에 글자가 걸치면 한쪽에서만 떨어져 나가기 때문이다(2026-12-25 성탄
 * 주보가 343자 대 342자였다). 그래서 글자 하나까지 같기를 바라지 않고,
 * 앞뒤로 얼마나 겹치는지를 본다. 서로 다른 면은 앞머리부터 갈라지므로
 * 이 기준에 걸리지 않는다.
 */
function textSame(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const max = Math.max(a.length, b.length);
  if (Math.min(a.length, b.length) / max < 0.9) return false;
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  return (head + tail) / max >= 0.95;
}

/** PDF 한 쪽의 크기(포인트) — 글을 가져올 자리를 잡는 데 쓴다 */
function pageSizePts() {
  try {
    const info = execFileSync('pdfinfo', [join(dir, 'in.pdf')], { encoding: 'utf8' });
    const m = info.match(/Page size:\s+([\d.]+) x ([\d.]+)/);
    return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
  } catch {
    return null;
  }
}
const ptSize = pageSizePts();

const thumbOf = (img) => img.clone().greyscale().resize(64, 88, { fit: 'fill' }).raw().toBuffer();
const diffOf = (a, b) => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
};

const halves = [];
let hadTwin = false;

async function addFace(img, w, h, label, text = '') {
  const thumb = await thumbOf(img);
  for (const prev of halves) {
    const d = diffOf(thumb, prev.thumb);
    const sameText = textSame(text, prev.text);
    console.log(`    ${label} ↔ ${prev.label}: 그림 차이 ${d.toFixed(1)}${sameText ? ' · 글이 똑같음' : ''}`);
    if (d < 3 || sameText) {
      hadTwin = true;
      console.log(`    · ${label}은 ${prev.label}과 같은 면입니다 — 건너뜁니다`);
      return;
    }
  }
  halves.push({ buf: await encode(img), w, h, thumb, label, text });
}

/**
 * 가로로 된 장을 반으로 갈라야 하는가.
 *
 * 접는 주보는 한 장에 두 면이 나란히 있고, 그 사이에 접히는 여백이 있다.
 * 반면 가로로 디자인한 한 면짜리 주보는 가운데에도 글과 그림이 지나간다.
 *
 * 예전에는 가운데 띠가 "흰가"를 봤다. 2026-12-27 주보는 바탕이 연한
 * 미색이라 먹 100%로 읽혀 가르지 못했고, 한 장에 두 면이 작게 들어갔다.
 * 그래서 밝기가 아니라 "고른가"를 본다 — 접히는 자리는 바탕색 하나로
 * 고르고, 내용이 지나가면 들쭉날쭉하다. 양옆 1/4·3/4 자리와 견주어,
 * 가운데만 유독 고를 때에만 가른다.
 */
async function middleIsBlank(img, width, height) {
  const band = Math.max(6, Math.round(width * 0.012));
  const devAt = async (cx) => {
    const strip = await img
      .clone()
      .extract({ left: Math.round(cx - band / 2), top: 0, width: band, height })
      .greyscale()
      .raw()
      .toBuffer();
    const hist = new Array(256).fill(0);
    for (const v of strip) hist[v] += 1;
    let seen = 0;
    let med = 0;
    for (let v = 0; v < 256; v++) {
      seen += hist[v];
      if (seen >= strip.length / 2) {
        med = v;
        break;
      }
    }
    let off = 0;
    for (const v of strip) if (Math.abs(v - med) > 12) off += 1;
    return off / strip.length;
  };
  const mid = await devAt(width / 2);
  const l = await devAt(width * 0.25);
  const r = await devAt(width * 0.75);
  // 가운데가 거의 고르고, 양옆보다 확실히 고를 때만 접는 자리로 본다
  const blank = mid < 0.01 && mid < Math.min(l, r) * 0.3;
  return { blank, ratio: mid, sides: Math.min(l, r) };
}

for (const f of sheetFiles) {
  const img = sharp(readFileSync(join(dir, f)));
  const { width, height } = await img.metadata();
  const landscape = width > height * 1.15;
  const mid = landscape ? await middleIsBlank(img, width, height) : { blank: false, ratio: 0 };
  const wide = landscape && mid.blank;
  console.log(
    `  ${f}: ${width}×${height} ${
      !landscape
        ? '세로'
        : mid.blank
          ? `가로 · 가운데가 고름(얼룩 ${(mid.ratio * 100).toFixed(2)}% · 양옆 ${(mid.sides * 100).toFixed(2)}%) — 접는 주보로 보고 반으로 가름`
          : `가로 · 가운데에 내용이 있음(얼룩 ${(mid.ratio * 100).toFixed(2)}% · 양옆 ${(mid.sides * 100).toFixed(2)}%) — 한 면으로 둠`
    }`,
  );
  if (wide) {
    const half = Math.floor(width / 2);
    const sides = ['왼쪽', '오른쪽'];
    const pageNo = sheetFiles.indexOf(f) + 1;
    const texts = ptSize
      ? [0, 1].map((k) => faceText(pageNo, (ptSize.w / 2) * k, 0, ptSize.w / 2, ptSize.h))
      : ['', ''];
    if (texts[0] || texts[1]) {
      const sameText = textSame(texts[0], texts[1]);
      console.log(
        `    글자 수 왼쪽 ${texts[0].length} · 오른쪽 ${texts[1].length} — ${sameText ? '글이 똑같습니다(같은 쪽)' : '글이 다릅니다(다른 쪽)'}`,
      );
    }
    for (const [k, left] of [0, width - half].entries()) {
      const crop = sharp(await img.clone().extract({ left, top: 0, width: half, height }).toBuffer());
      await addFace(crop, half, height, `${f} ${sides[k]}`, texts[k]);
    }
  } else {
    await addFace(img, width, height, f);
  }
}
console.log(`[변환] 쓸 면 ${halves.length}개${hadTwin ? ' (같은 면을 걸러냈습니다)' : ''}`);

// 접는 주보(가로 2장 = [4면|1면][2면|3면]) → 읽는 순서로 재배열.
// 같은 면을 걸러낸 주보는 접는 주보가 아니므로 순서를 건드리지 않는다.
const ordered =
  !hadTwin && sheetFiles.length === 2 && halves.length === 4
    ? [halves[1], halves[2], halves[3], halves[0]]
    : halves;

// ── 5. Firestore 저장 ─────────────────────────────────────────
const oldPages = await db.collection(`bulletins/${date}/pages`).get();
for (const d of oldPages.docs) await d.ref.delete();
for (let i = 0; i < ordered.length; i++) {
  await db.doc(`bulletins/${date}/pages/${String(i).padStart(3, '0')}`).set({
    order: i,
    image: `data:image/jpeg;base64,${ordered[i].buf.toString('base64')}`,
    w: ordered[i].w,
    h: ordered[i].h,
  });
}
await db.doc(`bulletins/${date}`).set({
  date,
  pageCount: ordered.length,
  pdfHash,
  source: 'auto',
  restWeek: restWeekFlag,
  noteLines,
  shareQuestions,
  updatedAt: FieldValue.serverTimestamp(),
});
await writeStatus(true, `새 주보 ${ordered.length}면 등록`);
await notifyVerseFailures();
await notifyTroubles();
console.log(`완료: ${date} 주보 ${ordered.length}페이지 등록`);

// ── 3.7 설교 노트(괄호 채우기 · 나눔 질문) 추출 ────────────────
// 주보의 설교 개요에서 "( … )" 빈칸이 있는 문장들과 "[나눔 질문]" 아래
// 번호 매긴 질문들을 뽑아 앱 메모장에 깔아준다. 접는 주보라 페이지를
// 반쪽(면) 단위로 나눠 줄을 복원한다.
function buildFaces() {
  execFileSync('pdftohtml', ['-xml', '-q', join(dir, 'in.pdf'), join(dir, 'note')], { cwd: dir });
  const xml = readFileSync(join(dir, 'note.xml'), 'utf8');
  const pages = [
    ...xml.matchAll(
      /<page number="(\d+)"[^>]*height="([\d.]+)"[^>]*width="([\d.]+)"[^>]*>([\s\S]*?)<\/page>/g,
    ),
  ];
  const faces = [];
  for (const pm of pages) {
    const pageW = Number(pm[3]);
    const spans = [
      ...pm[4].matchAll(
        /<text top="([\d.]+)" left="([\d.]+)" width="([\d.]+)" height="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g,
      ),
    ].map((m) => ({
      top: Number(m[1]),
      left: Number(m[2]),
      w: Number(m[3]),
      s: unescapeHtml(m[5].replace(/<[^>]+>/g, '')),
    }));
    // 가로 2단(접는 주보)이면 반쪽씩, 아니면 페이지 전체를 한 면으로
    const halves = pageW > 700 ? [0, 1] : [null];
    for (const half of halves) {
      const hs =
        half === null
          ? spans
          : spans.filter((t) => (t.left + t.w / 2 < pageW / 2) === (half === 0));
      const byLine = new Map();
      for (const t of hs) {
        const k = Math.round(t.top / 8);
        if (!byLine.has(k)) byLine.set(k, []);
        byLine.get(k).push(t);
      }
      // ¶는 "칸 경계"가 아니라 "한 줄 안에서 글자가 멀리 떨어진 자리"일
      // 뿐이다 — 그 줄에 한 칸만 글이 있으면 ¶가 아예 안 붙어서, 그 글이
      // 1부 칸인지 2부 칸인지 알 길이 없어진다(2026-09-20 주보에서 2부
      // 성가대 곡목 "[하나님 없이는]"이 1부 칸으로 넘어갔다). 그래서 각
      // 조각이 가로로 어디에서 시작하는지를 함께 적어 둔다.
      const lineCols = [];
      const lines = [...byLine.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, sp]) => {
          sp.sort((a, b) => a.left - b.left);
          let s = '';
          let prev = null;
          const cols = [];
          for (const t of sp) {
            if (prev == null) cols.push(t.left);
            else if (t.left - prev > 14) {
              s += ' ¶ ';
              cols.push(t.left);
            } else s += ' ';
            s += t.s;
            prev = t.left + t.w;
          }
          lineCols.push(cols);
          return s;
        });
      // 줄 배열에 얹어 둔다 — 쓰는 곳(예배 순서)만 꺼내 보고, 나머지는
      // 예전처럼 글자만 다룬다.
      lines.cols = lineCols;
      faces.push(lines);
    }
  }
  return faces;
}

function extractNoteLines(faces) {
  // 괄호 빈칸 표준화: "( ¶ )", "(____)", "(   )" → "(____)"
  const normBlank = (s) =>
    s
      .replace(/\(\s*[¶_\s.·]*\s*\)/g, '(____)')
      .replace(/¶/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  let best = null;
  for (const lines of faces) {
    const nl = lines.map(normBlank);
    const idxs = nl.map((s, i) => (/\(____\)/.test(s) ? i : -1)).filter((i) => i >= 0);
    if (idxs.length && (!best || idxs.length > best.count)) {
      const block = nl.slice(idxs[0], idxs[idxs.length - 1] + 1).filter((s) => s);
      best = { count: idxs.length, block: block.slice(0, 30) };
    }
  }
  if (best) {
    console.log(`[설교노트] 괄호 채우기 ${best.count}칸 추출:`);
    for (const l of best.block) console.log(`    ${l}`);
  } else {
    console.log('[설교노트] 괄호 채우기 문장을 찾지 못했습니다.');
  }
  return best ? best.block : [];
}

// "[나눔 질문]" 아래 "1. …" "2. …" 처럼 번호 매긴 문단을 뽑는다.
// 줄 복원 단계에서 한 질문이 여러 줄로 쪼개져 있으므로, 번호로 시작하는
// 줄을 새 질문으로 보고 그 다음 줄들은 앞 질문에 이어붙인다.
function extractShareQuestions(faces) {
  for (const lines of faces) {
    const startIdx = lines.findIndex((l) => /나눔\s*질문/.test(l));
    if (startIdx < 0) continue;
    const rest = lines.slice(startIdx + 1).filter((s) => s.trim());
    const qs = [];
    for (const line of rest) {
      if (/^\s*\d+\s*[.).]\s*/.test(line)) {
        qs.push(line.trim());
      } else if (qs.length) {
        qs[qs.length - 1] += ` ${line.trim()}`;
      }
    }
    const cleaned = qs
      .map((q) => q.replace(/^\s*\d+\s*[.).]\s*/, '').replace(/\s+/g, ' ').trim())
      .filter((q) => q.length > 3)
      .slice(0, 10);
    if (cleaned.length) {
      console.log(`[설교노트] 나눔 질문 ${cleaned.length}개 추출:`);
      for (const q of cleaned) console.log(`    ${q}`);
      return cleaned;
    }
  }
  console.log('[설교노트] 나눔 질문을 찾지 못했습니다.');
  return [];
}

/**
 * 주보 한 줄을 칸으로 쪼갠다 — pdftohtml 이 칸 사이를 ¶ 로 남긴다.
 * "¶ 설교 ¶ 당연하지 않았던 하나님의 은혜 ¶ 허성영 목사" → 세 칸
 */
function cells(line) {
  return String(line)
    .split(/[¶|]/)
    .map((t) => t.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** 칸들 중 label 칸 바로 뒤의 값을 돌려준다 */
function cellAfter(lines, i, labelRe) {
  const cs = cells(lines[i]);
  const at = cs.findIndex((c) => labelRe.test(c));
  if (at < 0) return '';
  if (cs[at + 1]) return cs[at + 1];
  // 라벨만 한 칸에 있고 값은 다음 줄에 있는 주보도 있다
  const next = cells(lines[i + 1] ?? '');
  return next[0] ?? '';
}

/**
 * 주보에서 주일 성경봉독을 찾는다 — 게시판 글이 아직 없을 때만 쓴다.
 *
 * 예배 순서표에 "성경봉독  사무엘상 7:3-12"처럼 적혀 있다. 칸을 좌표로
 * 맞히는 것이 아니라 "성경봉독"이라는 말이 든 칸을 찾고 그 다음 칸을
 * 읽는다. 걷어낸 표 읽기보다 덜 깨진다.
 */
function extractSundayScripture(faces) {
  const isRef = /[가-힣]{2,}\s*\d+\s*[:：]\s*\d+/;
  for (const lines of faces) {
    for (let i = 0; i < lines.length; i++) {
      const v = tidyCell(cellAfter(lines, i, /^성경\s*봉독$/));
      if (v && isRef.test(v)) return v.slice(0, 40);
    }
  }
  return '';
}

/**
 * 칸에 적힌 말을 다듬는다 — 괄호 안 영문과 따옴표를 걷어낸다.
 *
 * 송구영신 주보는 "로마서(Romans) 12:1", "산 제물(Living Sacrifice)"처럼
 * 영문을 나란히 적는다. 그대로 두면 책 이름과 장·절 사이에 글자가 끼어
 * 성경구절로 읽히지 않는다(2026-12-31에 로마서 12:1을 놓쳤다).
 */
function tidyCell(v) {
  if (!v) return '';
  return String(v)
    .replace(/[（(][^)）]*[)）]/g, ' ')
    .replace(/["“”'']/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 주보에서 설교 제목을 찾는다 — 게시판 글에 없을 때만 쓴다.
 * "설교 ¶ 당연하지 않았던 하나님의 은혜" 꼴. 2면의 "설교 메모"와는 다르다.
 */
function extractSermonTitle(faces) {
  const bad = /메모|노트|봉독|찬양|찬송|기도|광고|축도|헌금|목사$|전도사$|선교사$/;
  for (const lines of faces) {
    for (let i = 0; i < lines.length; i++) {
      // 특별예배는 "설교" 대신 "송구영신 특별메시지"처럼 적는다
      const v = tidyCell(cellAfter(lines, i, /^(설\s*교|[^\s].*특별\s*메시지|말씀\s*선포)$/));
      if (v && v.length >= 3 && v.length <= 40 && !bad.test(v)) return v;
    }
  }
  return '';
}
