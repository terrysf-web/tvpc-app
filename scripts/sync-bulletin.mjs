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
 * 글자·문단·표가 그대로 들어 있다. 아직 앱에 쓰지는 않고, DEBUG_PPTX 로
 * 돌려 PDF로 읽은 것과 맞춰 보는 중이다.
 */
function findPptxInPost(postHtml, postAnchors) {
  return (
    attachByExt(postHtml, 'pptx') ??
    postAnchors.find((a) => /\.pptx(\?|$)/i.test(a.href)) ??
    null
  );
}

/**
 * 같은 게시글에 DOCX(Word) 주보가 같이 올라와 있으면 그 링크.
 *
 * Google 문서에서 "다운로드 → Microsoft Word(.docx)"로 내보낸 주보다.
 * PDF에는 글자와 좌표만 있어 1단/2단도 표의 칸도 좌표로 되짚어 맞혀야
 * 하지만, DOCX에는 제목·문단·목록·표가 그 자체로 들어 있다. 아직 앱에
 * 쓰지는 않고, 같은 주보를 PDF로 읽은 것과 맞춰 보는 중이다.
 */
function findDocxInPost(postHtml, postAnchors) {
  return (
    attachByExt(postHtml, 'docx') ??
    postAnchors.find((a) => /\.docx(\?|$)/i.test(a.href)) ??
    postAnchors.find((a) => /kboard_file_download|kboard-file-download/i.test(a.href) && /\.docx\s*$/i.test(a.text)) ??
    null
  );
}
// 새벽예배 본문 등록에서 짝지은 요일↔본문 — 주보 화면 표에도 그대로 쓴다.
// (이 파일은 함수 선언 사이에 실행 코드가 섞여 있어, 쓰이는 곳보다 위에서
//  선언해야 한다 — 아래에 두면 'before initialization' 오류가 난다.)
let dawnFromVerses = [];
let dawnFridayFromVerses = null;

// 찾은 PPTX 링크 — 아래 PDF 처리가 끝난 뒤 DEBUG_PPTX 일 때만 쓴다
let pptxUrl = null;
// 찾은 DOCX 링크 — 아래 PDF 처리가 끝난 뒤 기록에만 남긴다
let docxUrl = null;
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
  const dx0 = findDocxInPost(postHtml, postAnchors);
  if (dx0) docxUrl = dx0.href.startsWith('?') ? `${postUrl.split('?')[0]}${dx0.href}` : dx0.href;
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
    const dx = findDocxInPost(postHtml, postAnchors);
    if (dx) docxUrl = dx.href.startsWith('?') ? `${postUrl.split('?')[0]}${dx.href}` : dx.href;
    if (process.env.DEBUG_PPTX) {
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

// ── PPTX 같이 읽어 보기(시험) ─────────────────────────────────────
// 앱에 들어가는 내용은 PDF로 읽은 것 그대로다. 같은 게시글에 PPTX가 같이
// 올라와 있으면 그것도 읽어서 기록에만 남긴다 — 두 방식이 같은 결과를
// 내는지 몇 주 지켜보고 나서 바꾼다. 읽다 실패해도 주보 동기화에는 영향이
// 없다(아래 전부 try로 감싸 두었다).
{
  if (!pptxUrl) {
    console.log('\n[PPTX] 이 게시글에 PPTX 첨부가 없습니다.');
  } else {
    console.log(`\n[PPTX] ${abs(pptxUrl)}`);
    try {
      const r = await jfetch(abs(pptxUrl));
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.subarray(0, 2).toString() !== 'PK') {
        console.log(`[PPTX] 파워포인트 파일이 아닙니다 (HTTP ${r.status}, ${buf.length}B)`);
      } else {
        const pptxPath = join(dir, 'in.pptx');
        writeFileSync(pptxPath, buf);
        console.log(`[PPTX] 받음 ${Math.round(buf.length / 1024)}KB`);
        const { readPptx, describe } = await import('./lib/pptx.mjs');
        const slides = readPptx(pptxPath);
        const all = slides.flatMap((sl) => sl.shapes);
        const nTable = all.filter((sh) => sh.kind === 'table').length;
        console.log(
          `[PPTX] ${slides.length}쪽 · 글상자 ${all.length - nTable}개 · 표 ${nTable}개`,
        );
        // 구조를 통째로 남긴다 — 캔바 주보가 처음 올라오는 날 따로 돌리지
        // 않고도 기록만 보고 맞춰 볼 수 있게.
        console.log(describe(slides));
        const NAME_HINTS = ['예배의 부름', '성경봉독', '설교', '축도', '기도'];
        const nameBox = all
          .filter((t) => t.kind === 'text')
          .map((t) => ({ t, hits: NAME_HINTS.filter((h) => t.lines.some((l) => l.trim() === h)).length }))
          .sort((a, b) => b.hits - a.hits)[0];
        if (nameBox && nameBox.hits >= 3) {
          const names = nameBox.t.lines.filter((l) => l.trim());
          console.log(`[PPTX] 예배 순서 이름 ${names.length}개: ${names.map((n) => n.trim()).join(' · ')}`);
        }
      }
    } catch (e) {
      console.log(`[PPTX] 읽기 실패: ${e.message}`);
    }
  }
}

// 같은 게시글에 DOCX(Google 문서 → Word)가 같이 올라와 있으면 그 구조를
// 기록에 남긴다. 앱에 들어가는 내용은 여전히 PDF로 읽은 것 그대로다 —
// 몇 주 동안 PDF로 읽은 것과 맞춰 보고 나서 바꾼다. 읽다 실패해도 주보
// 동기화에는 영향이 없다(전부 try로 감싸 두었다).
{
  if (!docxUrl) {
    console.log('\n[DOCX] 이 게시글에 .docx 첨부가 없습니다.');
  } else {
    console.log(`\n[DOCX] ${abs(docxUrl)}`);
    try {
      const r = await jfetch(abs(docxUrl));
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.subarray(0, 2).toString() !== 'PK') {
        console.log(`[DOCX] Word 파일이 아닙니다 (HTTP ${r.status}, ${buf.length}B)`);
      } else {
        const docxPath = join(dir, 'in.docx');
        writeFileSync(docxPath, buf);
        console.log(`[DOCX] 받음 ${Math.round(buf.length / 1024)}KB`);
        const { readDocx, describe } = await import('./lib/docx.mjs');
        const blocks = readDocx(docxPath);
        const n = (t) => blocks.filter((b) => b.type === t).length;
        console.log(
          `[DOCX] 제목 ${n('heading')}개 · 문단 ${n('p')}개 · 목록 ${n('item')}개 · 표 ${n('table')}개`,
        );
        console.log(describe(blocks));
      }
    } catch (e) {
      console.log(`[DOCX] 읽기 실패: ${e.message}`);
    }
  }
}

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
/** pdftotext 결과 (한 번만 변환) — 아래 함수들이 공유한다 */
let pdfTextCache = null;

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
 * 주보의 요일 칸 이름을 달력대로 고쳐 준다("목(31일)" → "목(1일)").
 *
 * 주보에 잘못 찍힌 날짜를 앱이 그대로 보여주면, 9월 31일처럼 있지도 않은
 * 날짜가 교인들께 그대로 나간다. 요일은 그대로 두고 날짜만 달력에 맞춘다.
 */
function fixDayLabel(label) {
  const m = String(label ?? '').match(/([월화수목금토일])\s*\(\s*(\d{1,2})\s*일\s*\)/);
  if (!m) return label;
  const real = bulletinWeekDate(m[1], Number(m[2]));
  if (!real) return label;
  const dom = real.getUTCDate();
  if (dom === Number(m[2])) return label;
  console.log(`      · 주보 표기 바로잡음: ${m[1]}(${m[2]}일) → ${m[1]}(${dom}일)`);
  return `${m[1]}(${dom}일)`;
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
 * 화면에 보여줄 본문 표기("예례미야1장")의 책 이름 오타를 바로잡는다.
 * 등록용 이름 찾기(findBookIn)만 고쳐 두면 verses에는 제대로 들어가지만
 * 주보 카드에는 주보 원문 그대로 "예례미야"가 남는다(2026-09-06 주보 실제
 * 사례). 성경에 있는 이름은 그대로 두고, 한 글자 틀린 것만 고친다.
 */
function fixPassageBookName(passage, bible) {
  if (!passage || !bible) return passage;
  return passage.replace(/^([가-힣]+)(\s*\d+\s*장)$/, (whole, book, rest) => {
    if (bible[book]) return whole;
    const fixed = findBookIn(bible, book);
    return fixed ? `${fixed}${rest}` : whole;
  });
}

function pdfText() {
  if (pdfTextCache == null) {
    execFileSync('pdftotext', ['-layout', join(dir, 'in.pdf'), join(dir, 'out.txt')]);
    pdfTextCache = cleanPdfText(readFileSync(join(dir, 'out.txt'), 'utf8'));
    // 그림을 PDF로 감싼 파일은 글자가 한 자도 안 나온다. 그대로 두면
    // 아래 모든 칸이 따로따로 빈 채로 실패해서, 원인 하나가 아홉 가지
    // 고장으로 보인다. 여기서 먼저 한 번에 잡는다.
    // (캔바는 '다운로드 → PDF 표준'으로 받으면 글자가 글자로 들어간다)
    const hangul = (pdfTextCache.match(/[가-힣]/g) ?? []).length;
    if (hangul < 200) {
      console.log(`[주보] ! PDF에서 한글이 ${hangul}자밖에 안 나옵니다 — 그림만 든 PDF로 보입니다.`);
      trouble(
        '주보 PDF에 글자가 없습니다',
        `PDF에서 한글이 ${hangul}자만 읽혔습니다. 그림을 PDF로 감싼 파일이면 글을 꺼낼 수 ` +
          '없습니다 — 캔바에서 "다운로드 → PDF 표준"으로 받아 올려 주세요.',
      );
    } else {
      console.log(`[주보] PDF 글자 확인: 한글 ${hangul}자`);
    }
  }
  return pdfTextCache;
}

/**
 * 주보 PDF에서 뽑은 글에는 눈에 안 보이는 글자가 섞여 나온다. 실제로
 * 2026-09-06 주보의 "토(12일): 예례미야 3장"은 책 이름과 장 사이에 제어
 * 문자가 끼어 있어("예례미야\u00013장") 본문으로 읽히지 않았고, 그날
 * 새벽예배 말씀이 엉뚱한 본문으로 등록됐다.
 *
 * 제어 문자는 칸을 띄운 자리이므로 공백으로 바꾸고, 폭이 없는 글자
 * (zero-width)는 아예 지운다 — 눈에 보이는 글은 그대로 남는다.
 */
function cleanPdfText(t) {
  return t
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '');
}

/**
 * 주보 예배 순서의 "성경봉독" 칸에서 그 주일 본문을 읽어
 * verses/{주일 날짜}에 등록한다. 예) "성경봉독  사도행전 (Acts) 11:19-30".
 * 목사님이 직접 올린 말씀은 덮어쓰지 않는다.
 */
async function syncSundayReading() {
  // 주일예배 게시판에서 그 주일 글을 찾는다. 예전에는 주보 PDF의
  // "성경봉독" 칸을 좌표로 더듬어 꺼냈다 — 게시판에는 라벨이 붙어 있다.
  const post = sundayByDate.get(date);
  if (!post?.scripture) {
    console.log(`[말씀] 주일예배 게시판에 ${date} 글이 아직 없습니다 — 주일 말씀을 건너뜁니다.`);
    return;
  }
  console.log(`[말씀] 주일예배 게시판: 성경구절 "${post.scripture}"`);
  const hay = post.scripture;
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
  const sermon = (post.sermonTitle ?? '').slice(0, 60);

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
 * 그 주 새벽예배를 쉰다는 표시 — 주보에 "안식 주간"처럼 적힌다.
 * (정규식을 함수 안에 둔다 — 이 파일 위쪽에서 먼저 불리므로, 바깥 const로
 *  두면 아직 만들어지기 전이라 'before initialization' 오류가 난다.)
 */
function isRestMark(p) {
  return /안식주간|새벽기도없음|새벽예배없음|없음|휴무/.test(
    String(p ?? '').replace(/\s+/g, ''),
  );
}

/**
 * 아무 줄에서나 "이번 주는 쉰다"는 표시를 찾을 때 쓰는 엄격한 판정.
 * isRestMark 는 맨 '없음'까지 쉬는 표시로 보는데, 그건 요일 칸 안을 볼 때
 * 얘기다 — 표 아래 아무 줄이나 훑을 때 그렇게 보면 엉뚱한 줄("…없음")이
 * 걸린다. 여기서는 오해의 여지가 없는 낱말만 본다.
 */
function hasRestNotice(line) {
  return /안식주간|새벽기도없음|새벽예배없음|새벽예배는없|휴무/.test(
    String(line ?? '').replace(/\s+/g, ''),
  );
}

async function syncDawnVerses() {
  const lines = pdfText().split('\n');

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
    const isoOf = (d) => (d ? d.toISOString().slice(0, 10) : null);
    const want = ['화', '수', '목', '금', '토']
      .map((dow) => isoOf(bulletinWeekDate(dow, null)))
      .filter(Boolean);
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
        '아직 없습니다 — 주보 표로 갑니다',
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


  // 요일 토큰 줄 찾기 — "화(21일) 수(22일) …"(3개 이상, 예전 서식 — 요일들이
  // 한 줄에 가로로 나란함)와, "화(8일):이사야39장"처럼 요일마다 한 줄에
  // 요일·본문이 같이 찍히는 2026-09-06부터의 서식을 모두 지원한다.
  // 앞에 한글이 더 붙어 있으면("다음주일(13일)"의 "주일") 요일 표기가
  // 아니라 "지난주일"·"다음주일" 같은 다른 낱말의 끝 글자일 뿐이다 —
  // 잘못 걸리지 않게 요일 글자 앞이 한글이 아닐 때만 인정한다.
  const DAY_TOKEN = /(?<![가-힣])([월화수목금토일])\((\d{1,2})일\)/g;
  let dayLine = -1;
  let days = [];
  const passages = [];
  for (let i = 0; i < lines.length; i++) {
    const matches = [...lines[i].matchAll(DAY_TOKEN)];
    if (matches.length >= 3) {
      dayLine = i;
      days = matches.map((m) => ({
        dow: m[1],
        dom: Number(m[2]),
        col: m.index + m[0].length / 2,
      }));
      break;
    }
    if (matches.length === 1) {
      // 줄마다 기준점을 크게 벌려 두어(i * 1000), 다른 줄의 요일·본문이
      // 실수로 가까운 걸로 잡히지 않게 한다 — 아래 요일↔본문 짝짓기가 거리
      // 기준(≤10)으로 동작하므로, 같은 줄 안(거리 0)에서만 짝지어진다.
      const m = matches[0];
      const col = i * 1000 + m.index + m[0].length / 2;
      days.push({ dow: m[1], dom: Number(m[2]), col });
      // 본문은 같은 줄 오른쪽에 있는 게 보통이지만, 칸이 좁은 주보에서는
      // 다음 줄로 넘어가 찍힌다(2026-09-06 주보의 토요일이 그랬다 — 그날만
      // 본문이 비어 '생명의 삶'으로 넘어갔다). 다음 줄에 다른 요일이
      // 없을 때만 이어진 것으로 보고 함께 읽는다.
      // 책 이름이 띄어 쓰인 표기("예레미야 애가 4장")까지 읽도록 두 낱말을
      // 집어 오고, 진짜 책 이름은 resolveBookName 이 골라낸다.
      const BOOK_CH =
        /([가-힣]+(?:\d[가-힣]+)?(?:\s+[가-힣]+(?:\d[가-힣]+)?)?)\s*(\d{1,3})\s*장/;
      let rest = lines[i].slice(m.index + m[0].length);
      let bm = rest.match(BOOK_CH);
      for (let j = i + 1; !bm && j <= i + 2 && j < lines.length; j++) {
        if (DAY_TOKEN.test(lines[j])) break;
        DAY_TOKEN.lastIndex = 0;
        rest = lines[j];
        bm = rest.match(BOOK_CH);
      }
      DAY_TOKEN.lastIndex = 0;
      if (bm) passages.push({ book: resolveBookName(bm[1], findBook), chapter: Number(bm[2]), col });
      // 본문이 아니라 "안식 주간"처럼 쉰다는 표시일 수 있다 — 그 줄 나머지를 적어 둔다
      days[days.length - 1].note = lines[i]
        .slice(m.index + m[0].length)
        .replace(/^[\s:：]+/, '')
        .trim();
      // 표 모양이 주보마다 달라, 읽어들인 줄을 늘 기록에 남긴다
      console.log(
        `      | ${lines[i].replace(/\s+/g, ' ').trim().slice(0, 100)}` +
          (bm ? '' : '  ← 본문을 찾지 못함'),
      );
    }
  }
  if (dayLine < 0 && days.length < 3) {
    // 요일표 자체를 못 읽었다. 예전에는 여기서 끝내서 그 주 내내 말씀 카드에
    // 지난 주일 본문이 오늘 것처럼 남았다. 새벽예배 본문을 모르는 날은
    // 생명의 삶 본문으로 채운다 — 날짜에 맞는 그날 본문이라 순서가 맞는다.
    trouble('새벽예배 본문', '주보에서 새벽예배 요일표를 읽지 못했습니다');
    console.log('  → 새벽예배 요일표를 못 읽었습니다 — 화~토를 생명의 삶 본문으로 채웁니다.');
    const toIso = (d) => (d ? d.toISOString().slice(0, 10) : null);
    const dates = ['화', '수', '목', '금', '토']
      .map((dow) => toIso(bulletinWeekDate(dow, null)))
      .filter(Boolean);
    if (dates.length) await syncQtVerses(dates, bible, findBook);
    return;
  }

  if (dayLine >= 0) {
    // 요일 줄 아래에서 본문 칸 수집 — "이사야 34장", "이사야 34:1-20" 두 표기와
    // '생명의 삶'(성경 장이 아닌 QT 날)까지 왼쪽에서 오른쪽 순서 그대로 모은다.
    // 표 사이에 빈 줄이 들어가는 주보도 있어 여섯 줄까지 훑는다.
    //
    // '생명의 삶'도 빠짐없이 모아야 한다 — 그 칸을 건너뛰면 그 뒤 본문들이
    // 한 칸씩 앞으로 당겨져 요일과 어긋난다.
    const CELL =
      /([가-힣]+(?:\d[가-힣]+)?(?:\s+[가-힣]+(?:\d[가-힣]+)?)?)\s*(\d{1,3})\s*(?:장|:\s*\d)|생명의\s*삶/g;
    for (let i = dayLine + 1; i <= Math.min(dayLine + 6, lines.length - 1); i++) {
      for (const m of lines[i].matchAll(CELL)) {
        passages.push(
          m[1] ? { book: resolveBookName(m[1], findBook), chapter: Number(m[2]) } : { qt: true },
        );
      }
      if (passages.length) break;
    }

    // 책 이름과 장이 서로 다른 줄에 찍힌 표도 읽는다.
    //
    // 2026-11-29 주보 — "예레미야 애가 1장"은 한 칸에 다 안 들어가서 두 줄로
    // 나뉘어 찍혔다.
    //    48 │              예레미야 51장  예레미야 52장
    //    49 │ 예레미야 애가  예레미야 애가  예레미야 애가  베드로전서
    //    52 │     1장           2장            3장          강해
    // 예전에는 48줄만 읽고 멈춰서 목·금·토 본문이 통째로 빠졌다. 책 이름만
    // 있는 줄을 만나면 아래에서 "N장"만 늘어선 줄을 찾아 순서대로 이어 붙인다.
    {
      const BARE_BOOK = /[가-힣]+(?:\s[가-힣]+)?/g;
      const BARE_CH = /(\d{1,3})\s*장|강해/g;
      const isChapterRow = (l) => {
        const t = l.trim();
        if (!t) return false;
        const hits = [...t.matchAll(BARE_CH)].length;
        return hits >= 2 && t.replace(BARE_CH, '').replace(/\s+/g, '').length === 0;
      };
      for (let i = dayLine + 1; i <= Math.min(dayLine + 10, lines.length - 1); i++) {
        const line = lines[i];
        if (!line.trim() || /\d{1,3}\s*장/.test(line) || isChapterRow(line)) continue;
        const books = [...line.matchAll(BARE_BOOK)]
          .map((m) => ({ name: m[0].trim(), col: m.index }))
          .filter((b) => findBookIn(bible, b.name));
        if (books.length < 2) continue;
        // 아래 네 줄 안에서 "장"만 늘어선 줄 찾기
        let chRow = null;
        for (let j = i + 1; j <= Math.min(i + 4, lines.length - 1); j++) {
          if (isChapterRow(lines[j])) {
            chRow = [...lines[j].matchAll(BARE_CH)].map((m) => (m[1] ? Number(m[1]) : null));
            break;
          }
        }
        if (!chRow) continue;
        console.log(
          `      · 두 줄로 나뉜 본문 이어 붙임: ${books.map((b) => b.name).join(' / ')}` +
            ` + ${chRow.map((c) => c ?? '강해').join(' / ')}`,
        );
        books.forEach((b, k) => {
          const ch = chRow[k];
          // "강해"처럼 장이 아닌 칸(금요성령집회)은 성경 장으로 등록하지 않는다
          passages.push(ch ? { book: b.name, chapter: ch } : { qt: true, label: `${b.name} 강해` });
        });
        break;
      }
    }
    // 요일과 본문을 "왼쪽에서 몇 번째 칸인가"로 짝지어 준다.
    //
    // 예전에는 글자가 줄에서 몇 번째 글자에 찍혔는지(열 위치)로 짝지었다.
    // 그런데 주보는 여러 단으로 짜여 있어서, 요일 줄 왼쪽에는 "온라인 예배
    // 새가족 등록 봉사 부서 지원 교회 앱"이, 본문 줄 왼쪽에는 주소 기호
    // 하나가 있는 식으로 왼쪽 글자 수가 서로 다르다. 그만큼 두 줄의 글자
    // 번호가 어긋나서, 2026-09-20 주보에서 "화(22일) 예레미야 8장"이
    // 9월 23일로 등록되는 등 한 주 내내 하루씩(=한 장씩) 밀렸다.
    // 주보 화면에 쓰는 표 읽기는 처음부터 순서로 짝지어 맞게 나왔으므로,
    // 등록도 같은 방식으로 맞춘다.
    days.forEach((d, i) => {
      d.col = i;
    });
    passages.forEach((p, i) => {
      p.col = i;
    });
    // 표 모양이 주보마다 조금씩 달라, 읽어들인 표를 항상 기록에 남긴다
    const from = Math.max(0, dayLine - 3);
    const to = Math.min(dayLine + 12, lines.length - 1);
    for (let i = from; i <= to; i++) {
      const t = lines[i].replace(/\s+/g, ' ').trim();
      console.log(`      |${i === dayLine ? '▶' : ' '}${String(i).padStart(4)} ${t.slice(0, 160)}`);
    }
  }
  // 안식 주간처럼 그 주 새벽예배를 통째로 쉬는 주는 성경 본문 칸이 하나도
  // 없다. 예전에는 여기서 그냥 끝내 버려서, 홈 화면 말씀 카드에 지난 주일
  // 본문이 오늘 것처럼 남아 있었다. 이제는 끝내지 않고 그대로 내려간다 —
  // 본문이 없는 날은 아래에서 '생명의 삶' 본문으로 채워진다.
  //
  // 요일이 한 줄에 가로로 늘어선 표(화(22일) 수(23일) …)는 요일마다 안내를
  // 달아 두지 않는다. 그 주 안내는 표 아래 아무 줄에나 찍히고, 2026-12-20
  // 주보에서는 교회 주소 줄 끝에 붙어 나왔다:
  //    44 화(22일) 수(23일) 목(24일) 금(25일) 토(26일) 금(25일)
  //    47 📍5925 W. Las Positas Blvd. … 안식주간(성탄의 평안 속에 …)
  // 그래서 쉬는 주인 줄 모르고 "본문을 찾지 못했다"며 그냥 끝내 버렸고,
  // 12/22~26 닷새 말씀이 통째로 안 들어갔다. 표 아래도 같이 본다.
  const restBelow =
    dayLine >= 0 &&
    lines.slice(dayLine + 1, Math.min(dayLine + 9, lines.length)).some(hasRestNotice);
  const restWeek = !passages.length && (days.some((d) => isRestMark(d.note)) || restBelow);
  if (!passages.length && !restWeek) {
    // 쉬는 주라는 표시도 없는데 본문 칸이 하나도 없다 — 표를 잘못 읽었을
    // 가능성이 높다. 예전에는 여기서 끝내 버려서 그 주 내내 말씀 카드에
    // 지난 본문이 오늘 것처럼 남았다. 끝내지 말고 생명의 삶으로 채운다
    // (날짜에 맞는 그날 본문이라 순서가 맞는다). 사람도 한 번 보도록
    // 사역자 화면에 적어 둔다.
    console.log('  → 새벽예배 본문 칸을 하나도 읽지 못했습니다 — 생명의 삶 본문으로 채웁니다.');
    trouble('새벽예배 본문', '새벽예배 표에서 본문을 하나도 읽지 못했습니다');
    const toIso = (d) => (d ? d.toISOString().slice(0, 10) : null);
    const dates = ['화', '수', '목', '금', '토']
      .map((dow) => toIso(bulletinWeekDate(dow, null)))
      .filter(Boolean);
    if (dates.length) await syncQtVerses(dates, bible, findBook);
    return;
  }
  if (restWeek) {
    console.log('  → 안식 주간입니다 — 새벽예배 본문 대신 생명의 삶 본문으로 채웁니다.');
  }
  console.log(
    `      · 요일 ${days.map((d) => `${d.dom}일@${Math.round(d.col)}`).join(' ')} / ` +
      `본문 ${passages
        .map((p) => `${p.qt ? '생명의삶' : `${p.book}${p.chapter}`}@${Math.round(p.col)}`)
        .join(' ')}`,
  );

  // 주보 날짜(주일) 다음 1~7일 중 요일이 맞는 날짜로 환산.
  //
  // 예전에는 괄호 안 날짜(일)만 보고 셈했다. 그런데 2026-09-27 주보에는
  // 9월에 있지도 않은 "목(31일)"이 찍혀 있었고, 이어지는 "금(1일)"·
  // "토(2일)"도 실제보다 하루씩 앞선 날짜였다(10월 1일은 목요일, 2일이
  // 금요일이다). 날짜 숫자만 믿으면 목요일 본문은 통째로 빠지고 금·토
  // 본문은 하루씩 당겨져 들어간다.
  //
  // 새벽예배는 화~토로 정해져 있고 요일 글자는 늘 맞게 찍히므로 요일을
  // 먼저 믿는다. 괄호 안 날짜는 요일 글자를 못 읽었을 때만 쓴다.
  const iso = (d) => (d ? d.toISOString().slice(0, 10) : null);
  const dayToDate = (day) => {
    const byDow = iso(bulletinWeekDate(day.dow, null));
    const byDom = iso(bulletinWeekDate(null, day.dom));
    // 주보의 요일과 날짜가 서로 안 맞으면 기록에 남긴다 — 주보 표기가
    // 틀린 것이라 사람이 알아볼 수 있어야 한다
    if (byDow && byDom && byDow !== byDom) {
      console.log(
        `      · 주보 표기 확인: ${day.dow}(${day.dom}일)은 실제로 ${byDow}입니다 — 요일을 따릅니다`,
      );
    } else if (byDow && !byDom) {
      console.log(
        `      · 주보 표기 확인: ${day.dow}(${day.dom}일)은 없는 날짜입니다 — 요일을 따라 ${byDow}로 넣습니다`,
      );
    }
    return byDow ?? byDom;
  };

  // 요일↔본문 짝짓기 — 표의 열 위치가 가장 가까운 짝부터 확정한다.
  // 요일마다 "가장 가까운 본문"을 고르면, 어떤 날이 '생명의 삶'처럼 성경 장이
  // 아닐 때 옆 칸 본문을 끌어와 하루씩 밀린다. 전체에서 가까운 순으로 확정하고
  // 허용 폭도 좁혀(≤10) 밀림을 막는다.
  const pairs = [];
  for (const day of days) {
    for (const p of passages) {
      const dist = Math.abs(p.col - day.col);
      if (dist <= 10) pairs.push({ day, p, dist });
    }
  }
  pairs.sort((a, b) => a.dist - b.dist);
  const matched = new Map(); // day → passage
  for (const { day, p } of pairs) {
    if (matched.has(day) || p.used) continue;
    p.used = true;
    matched.set(day, p);
  }

  // 주보 화면에 쓸 표도 여기서 만들어 둔다 — 같은 표를 두 군데서 따로 읽다
  // 보니, 등록은 5일 맞는데 화면에는 3일만 나오는 일이 있었다(2026-11-29).
  // 요일 줄 맨 끝에는 금요성령집회 칸이 한 번 더 붙는다("… 토(5일) 금(4일)").
  // 같은 요일이 두 번 나오면 뒤엣것이 금요집회다 — 새벽예배 표에서 빼낸다.
  dawnFromVerses = [];
  dawnFridayFromVerses = null;
  const seenDay = new Set();
  for (const d of days) {
    const best = matched.get(d);
    const label = best?.label ?? (best && !best.qt ? `${best.book} ${best.chapter}장` : null);
    if (!label) continue;
    const key = `${d.dow}(${d.dom}일)`;
    if (seenDay.has(key)) dawnFridayFromVerses = { day: key, passage: label };
    else {
      seenDay.add(key);
      dawnFromVerses.push({ day: key, passage: label });
    }
  }

  console.log('[말씀] 새벽예배 본문 등록:');
  let wrote = 0;
  const usedDates = new Set();
  // 본문이 없는 날(생명의 삶 등)은 전에 자동 등록해 둔 말씀이 남지 않도록 지운다
  const emptyDates = [];
  for (const day of days) {
    const best = matched.get(day);
    // 짝이 없거나 '생명의 삶' 칸인 날은 성경 장이 아니라 QT 교재를 보는 날이다
    if (!best || best.qt) {
      const d = dayToDate(day);
      if (d) emptyDates.push(d);
      continue;
    }
    const vDate = dayToDate(day);
    if (vDate && usedDates.has(vDate)) continue;
    if (vDate) usedDates.add(vDate);
    const bookName = findBook(best.book);
    if (!vDate || !bookName) {
      const why = !vDate ? '날짜 계산 불가' : '책 이름 인식 불가';
      console.log(`  – ${day.dom}일 ${best.book} ${best.chapter}장: ${why}`);
      verseFailures.push(`${day.dom}일 "${best.book} ${best.chapter}장"(${why})`);
      continue;
    }
    const chapters = bible[bookName];
    if (best.chapter < 1 || best.chapter > chapters.length) {
      console.log(`  – ${bookName} ${best.chapter}장: 장 범위 밖`);
      verseFailures.push(`${day.dom}일 "${bookName} ${best.chapter}장"(장 범위 밖)`);
      continue;
    }

    const ref = `${bookName} ${best.chapter}장`;
    const docRef = db.doc(`verses/${vDate}`);
    const verses = chapters[best.chapter - 1];
    const hero = verses[0].length > 90 ? `${verses[0].slice(0, 90)}…` : verses[0];
    // 어떤 장르의 본문이 와도 자연스럽도록: 인용은 "이렇게 시작합니다" 소개로만,
    // 적용·기도는 인용 없이 구성한다 (역사·심판 본문의 기계적 인용 어색함 방지)
    const clip = (s, n = 60) =>
      s.length > n ? `${s.slice(0, n).replace(/\s+\S*$/, '')}…` : s;
    const q1 = clip(verses[0]);
    await applyBulletinVerse(
      docRef,
      {
        date: vDate,
        reference: ref,
        heroText: hero,
        passageTitle: `${ref} (새벽예배 본문)`,
        passage: verses.map((t, i) => ({ verse: i + 1, text: t })),
      },
      {
      meditation:
        `오늘 새벽예배 본문은 ${ref}, 전체 ${verses.length}절입니다.\n\n` +
        `본문은 이렇게 시작합니다.\n"${q1}" (1절)\n\n` +
        `처음부터 끝까지 천천히 읽어 내려가며, 오늘 나에게 주시는 한 구절을 찾아보세요. ` +
        `마음에 머무는 구절이 있다면 그 앞에 잠시 멈추어 보세요. ` +
        `그 한 구절이 오늘 하나님께서 나에게 건네시는 말씀입니다.`,
      application: [
        '본문에서 가장 마음에 닿은 구절을 골라 소리 내어 한 번 더 읽어 보세요.',
        '그 구절이 지금 나의 형편에 주는 의미를 생각하며, 오늘 실천할 한 가지를 정해 보세요.',
        '받은 은혜를 오늘 만나는 한 사람과 나누어 보세요.',
      ],
      prayer:
        `말씀으로 하루를 열게 하시니 감사합니다. 오늘 ${ref} 말씀을 읽으며 마음에 ` +
        `새긴 구절을 하루 동안 기억하게 하시고, 그 말씀이 저의 생각과 걸음을 인도하게 ` +
        `하옵소서. 읽는 것에서 그치지 않고 삶의 자리에서 열매 맺게 하옵소서. ` +
        `예수님의 이름으로 기도합니다. 아멘.`,
      },
      `  – ${vDate} ${ref}`,
    );
    console.log(`  ✓ ${vDate}  ${ref} (${verses.length}절)`);
    wrote++;
  }
  console.log(`  → 매일 말씀 ${wrote}건 등록`);

  // 새벽예배 본문이 성경 장이 아닌 날은 '생명의 삶' QT를 보는 날이다 —
  // 두란노 공지의 월별 본문표에서 그날 본문 범위를 가져와 등록한다.
  // 금요성령집회 칸 때문에 금요일이 두 번 들어올 수 있다 — 한 번만 등록한다
  const pending = [...new Set(emptyDates)].filter((d) => !usedDates.has(d));
  if (pending.length) await syncQtVerses(pending, bible, findBook, restWeek);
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
    await applyBulletinVerse(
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
    console.log(`  ✓ ${d}  ${ref} (${picked.length}절)`);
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
function guardEmptySections(prevCounts) {
  sectionCounts = {
    '예배 순서': orderOfWorship.length,
    '교회 소식': notices.length,
    '교우 동정': familyNews.length,
    찬송: hymns.length,
    성경봉독: scriptures.length,
    '새벽예배 본문': dawnReadings.length,
    '예배위원 안내': duty.length,
    '섬기는 사람들': staff.length,
    '헌금 표': offering ? 1 : 0,
  };
  const gone = [];
  for (const [name, n] of Object.entries(sectionCounts)) {
    const was = Number(prevCounts?.[name] ?? 0);
    if (n === 0 && was > 0) {
      gone.push(`${name}(지난주 ${was}건)`);
      trouble(name, `지난 주보엔 ${was}건 있었는데 이번 주엔 하나도 못 읽었습니다`);
    }
  }
  if (gone.length) console.log(`[주보] ! 지난주엔 있었는데 이번 주에 빈 칸: ${gone.join(', ')}`);
  else console.log('[주보] 빈 칸 지킴이: 지난주에 있던 칸은 모두 읽었습니다');
}

/** 이번 주 칸별 건수를 남긴다 — 다음 주에 견줄 잣대가 된다 */
async function recordSectionCounts() {
  if (TARGET_DATE || !sectionCounts) return; // 지난 주보 다시 보기는 잣대를 덮지 않는다
  await writeStatusField({ sectionCounts });
}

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

/**
 * 헌금 표 검산 결과를 기록하고, 어긋났으면 사역자에게 알린다.
 *
 * 주보 동기화는 토·일 내내 여러 번 돈다. 같은 경고를 그때마다 다시 보내면
 * 알림이 울려 대기만 하고 아무도 안 보게 된다 — 지난번과 글자까지 똑같으면
 * 기록만 남기고 알림은 건너뛴다.
 */
async function notifyOfferingWarning() {
  // 지난 주보를 일부러 다시 돌린 것(TARGET_BULLETIN_DATE)은 알리지 않는다.
  // 사역자 화면의 상태 칸은 "지금 올라와 있는 주보" 하나를 가리키므로,
  // 지난 주보 결과로 덮으면 이미 지난 일로 경고가 뜬다 — 실제로 지난 8주를
  // 되돌아본 뒤 9/27 경고가 남아 한참을 헷갈리게 했다. 기록에 남기기만 한다.
  if (TARGET_DATE) {
    if (offeringWarning) console.log(`  (지난 주보 다시 보기 — 알림은 보내지 않습니다)`);
    return;
  }
  let prev = null;
  try {
    prev = (await db.doc('syncStatus/bulletin').get()).get('offeringWarning') ?? null;
  } catch {
    /* 못 읽으면 새 경고로 본다 */
  }
  await writeStatusField({
    offeringWarning: offeringWarning ?? null,
    // 어느 주보 이야기인지 함께 적는다 — 경고만 보고는 알 수가 없었다.
    // 지난 주보를 다시 돌리면 그 주보의 경고가 남으므로 더욱 그렇다.
    offeringWarningDate: offeringWarning ? date : null,
    offeringWarnedAt: offeringWarning ? FieldValue.serverTimestamp() : null,
  });
  if (!offeringWarning) return;
  if (offeringWarning === prev) {
    console.log('  (헌금 표 경고는 지난번과 같아 알림은 보내지 않습니다)');
    return;
  }
  await notifyAdmins({
    what: '헌금 표',
    title: '⚠️ 헌금 표가 주보와 맞지 않습니다',
    body: offeringCheck
      ? `${date} 주보 — 칸을 더하면 ${offeringCheck.sum}, 인쇄된 합계는 ${offeringCheck.printed}입니다.`
      : `${date} 주보 헌금 표를 확인해 주세요.`,
    tag: 'offering-mismatch',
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

// ── 3.8 예배 순서·설교·공지·헌금·예배위원·섬기는 사람들 추출 ──────
// 주보 면(각 반쪽) 텍스트에서 정해진 라벨을 찾아 그 아래 내용을 모은다.
// 주보 레이아웃이 조금씩 달라져도 버티도록 각 항목은 실패해도 나머지에
// 영향 없이 빈 값으로 남는다 — 앱 쪽에서는 값이 있는 카드만 보여준다.

/** ¶(면 재구성에서 표시한 열 경계)로만 나눈다 — 표(고정 열) 파싱용. 빈 칸도 자리가
 * 중요하므로 걸러내지 않는다. */
function splitPillar(raw) {
  return raw.split('¶').map((s) => s.trim());
}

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

/**
 * 틀릴 수 없는 자리에서만 띄운다 — 예배 순서 내용에도 그대로 쓴다.
 * (한글 낱말 가르기는 여기 넣지 않는다. 교우 이름에 '사랑'·'은혜'가 들어
 *  있으면 "김 사랑집사"처럼 이름이 갈라진다.)
 */
function spaceMechanical(s) {
  if (!s) return s;
  return s
    .replace(/([,，])(?=\S)/g, '$1 ')
    .replace(/\s*\/\s*/g, ' / ')
    .replace(/([가-힣])([A-Za-z])/g, '$1 $2')
    .replace(/([A-Za-z])([가-힣])/g, '$1 $2')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** 설교 제목 — 위의 기계적인 띄어쓰기에 더해, 제목에 늘 나오는 낱말도 띄운다 */
function spaceTitle(s) {
  if (!s) return s;
  return spaceMechanical(s).replace(TITLE_WORD_RE, ' $1').replace(/\s{2,}/g, ' ').trim();
}

function spaceServiceName(s) {
  let out = s;
  for (const [re, to] of SERVICE_NAME_SPACING) out = out.replace(re, to);
  return out.replace(/\s{2,}/g, ' ').trim();
}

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

/**
 * 1부/2부에서 서로 다른 항목의 두 칸(줄바꿈으로 이어붙임).
 *
 * 두 칸이 다 찬 줄은 마지막 두 ¶ 조각이 곧 1부·2부다. 문제는 한 칸만 찬
 * 줄이다 — 특송 곡목처럼 한쪽 부에만 있는 줄에는 ¶가 안 붙어서 예전에는
 * 무조건 1부로 넣었고, 그래서 2026-09-20 주보의 2부 성가대 곡목
 * "[하나님 없이는]"이 1부 칸에 가 붙고 성가대는 곡목 없이 남았다.
 *
 * 이제는 그 줄이 가로로 어디에서 시작하는지를 본다. 두 칸이 다 찬 줄에서
 * 1부·2부 칸의 가로 자리를 먼저 배우고, 한 칸짜리 줄은 그중 가까운 쪽에
 * 넣는다 — 주보에 찍힌 그대로.
 */
function orderVaryCols(detailLines, detailCols = []) {
  const rows = detailLines.map((raw, i) => ({
    pillars: raw.split('¶').map((s) => s.trim()),
    cols: detailCols[i] ?? [],
  }));

  // 두 칸이 다 찬 줄에서 1부·2부 칸의 가로 자리를 배운다(가운데 맞춤으로
  // 찍힌 칸도 있어 여러 줄의 평균을 쓴다)
  const x1 = [];
  const x2 = [];
  for (const r of rows) {
    if (r.pillars.length >= 2 && r.cols.length >= 2) {
      x1.push(r.cols[r.cols.length - 2]);
      x2.push(r.cols[r.cols.length - 1]);
    }
  }
  const avg = (a) => (a.length ? a.reduce((m, n) => m + n, 0) / a.length : null);
  const mid = x1.length && x2.length ? (avg(x1) + avg(x2)) / 2 : null;

  const c1 = [];
  const c2 = [];
  for (const { pillars, cols } of rows) {
    if (pillars.length === 1) {
      if (!pillars[0]) continue;
      // 배운 자리가 없으면 예전처럼 1부로 — 한 부만 드리는 주보도 있다
      const left = cols[0];
      if (mid != null && left != null && left >= mid) c2.push(pillars[0]);
      else c1.push(pillars[0]);
      continue;
    }
    const a = pillars[pillars.length - 2];
    const b = pillars[pillars.length - 1];
    if (a) c1.push(a);
    if (b) c2.push(b);
  }
  if (!c1.length && c2.length) {
    const last = c2[c2.length - 1];
    const m = last.split(/\s{2,}/).map((s) => s.trim()).filter(Boolean);
    if (m.length >= 2) {
      c2[c2.length - 1] = m.slice(1).join(' ');
      c1.push(m[0]);
    }
  }
  return {
    service1: c1.map(cleanText).filter(Boolean).join('\n'),
    service2: c2.map(cleanText).filter(Boolean).join('\n'),
  };
}

// 접두어만 보면 '찬송'이 '찬송가'까지 집어삼키므로, 라벨 바로 뒤가
// 공백·'*'·'.'(점선 구분선)·끝 중 하나일 때만(=단어 경계) 라벨로 인정한다.
// '.'은 2026-09-06부터 "설교........하나님은..."처럼 라벨과 내용 사이 점선을
// 공백 없이 바로 붙여 찍는 항목이 생겨서 추가했다.
/** 띄어쓰기를 뗀 모양 — 주보마다 띄어쓰기가 달라 비교는 뗀 모양으로 한다 */
const squash = (s) => String(s).replace(/\s+/g, '');

/**
 * 줄 맨 앞이 예배 순서 항목 이름인지 본다.
 *
 * 띄어쓰기는 무시한다 — 2026-10-04 주보는 PDF 안에 띄어쓰기가 아예 없이
 * 찍혀 나왔다("1부특송", "허성영목사"). 그래서 "1부 특송"을 못 알아보고
 * 1부·2부 특송이 둘 다 봉헌 칸에 쏟아져 들어갔다.
 *
 * 이름 바로 뒤에 한글이 더 붙어 있으면 그건 더 긴 낱말이지 이 항목이
 * 아니다("찬송"과 "찬송가", "성찬"과 "성찬식"). 그때만 아니라고 본다 —
 * 뒤에 '*'·'['·숫자·점선이 붙거나 거기서 끝나면 이 항목이 맞다.
 */
function matchOrderLabel(t) {
  const ts = squash(t);
  return ORDER_LABELS.find((l) => {
    const ls = squash(l);
    if (!ts.startsWith(ls)) return false;
    const next = ts[ls.length];
    return next === undefined || !/[가-힣]/.test(next);
  });
}

/**
 * 원문에서 항목 이름이 차지한 글자 수 — 띄어쓰기를 뗀 모양으로 맞췄으므로
 * 원문에서 몇 글자를 떼어내야 하는지 따로 세어 준다.
 */
function labelLen(t, label) {
  const need = squash(label).length;
  let seen = 0;
  for (let i = 0; i < t.length; i++) {
    if (!/\s/.test(t[i])) seen++;
    if (seen === need) return i + 1;
  }
  return t.length;
}

// 몇몇 항목 라벨은 원본 PDF에서 한 글자씩 넓게 벌려 크게 강조한다
// ("찬       양", "봉       헌") — 일반 공백 정리(연속 공백을 하나로)로는
// 여전히 "찬 양"처럼 한 칸이 남아 라벨과 안 맞는다. 줄 맨 앞에서 "한 글자 +
// 넓은 공백"이 반복되면 그 부분만 붙여 라벨로 인식되게 한다(뒤에 이어지는
// 일반 문장·다른 줄에는 영향 없음 — 항상 줄 맨 앞에서만 본다).
function collapseSpacedHeading(s) {
  const m = s.match(/^((?:[가-힣]\s{2,}){1,4}[가-힣])(?=[\s.]|$)/);
  return m ? m[1].replace(/\s+/g, '') + s.slice(m[1].length) : s;
}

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

/** 1면 — 예배 순서(1부/2부 다른 부분은 두 칸) + 설교 제목/본문/설교자 */
function extractOrderAndSermon(lines) {
  const raw = [];
  let serviceHeading = null;
  // 예배 순서가 시작되기 전에 나오는 줄들(날짜·예배 이름·시각)
  const headLines = [];
  // 야외예배 주보는 pdftohtml 스팬 사이 공백이 두 칸 이상으로 나오기도 해
  // 라벨 매칭 전에 연속 공백을 하나로 줄인다(정상 주보엔 영향 없음). 넓게
  // 벌려 찍은 라벨("찬       양")은 그 정리로 없어지지 않는 공백 한 칸이
  // 남으므로, 먼저 그 형태를 붙인 뒤에 정리한다.
  // '✻'(일어서 표시)는 라벨 앞에 붙어 나오므로, 줄 안 넓게 벌린 라벨을
  // 붙이는 collapseSpacedHeading보다 먼저 떼어내야 한다(안 그러면
  // "✻  입       례"의 "입       례"가 맨 앞이 아니게 되어 못 붙는다).
  // 뗀 표시는 stars[]에 같은 줄 번호로 따로 기억해 둔다.
  const cleaned = [];
  const stars = [];
  // 각 줄의 ¶ 조각이 가로로 어디에서 시작하는지(buildFaces에서 적어 둔 것) —
  // 한 칸만 찬 줄이 1부인지 2부인지 가릴 때 쓴다
  const lineCols = lines.cols ?? [];
  const colsArr = [];
  lines.forEach((raw2, idx) => {
    let l = raw2.trim();
    const star = STAR_PREFIX.test(l);
    if (star) l = l.replace(STAR_PREFIX, '');
    l = collapseSpacedHeading(l).replace(/\s+/g, ' ');
    if (!l) return;
    cleaned.push(l);
    stars.push(star);
    colsArr.push(lineCols[idx] ?? []);
  });
  // 서식이 바뀐 주보를 살필 때 — 읽어들인 줄을 그대로 남긴다
  // (워크플로 입력 debug_order로 켠다)
  if (process.env.DEBUG_ORDER) {
    console.log('[예배순서] 읽어들인 줄:');
    cleaned.forEach((l, n) =>
      console.log(
        `   ${String(n).padStart(3)}${stars[n] ? '*' : ' '} ${l}   [칸@${(colsArr[n] ?? []).join(',')}]`,
      ),
    );
  }

  for (let i = 0; i < cleaned.length; i++) {
    let t = cleaned[i];
    // 예배 순서는 축도에서 끝난다. 그 아래 칸에는 "표는 일어서 주시기
    // 바랍니다" 같은 안내와 새벽예배·금요영성집회 본문표가 이어지는데,
    // 라벨이 없는 줄이라 그냥 두면 마지막 항목(축도) 내용으로 끌려 들어간다
    // — 2026-09-13 주보에서 축도 칸에 한 주치 새벽예배 본문표가 통째로
    // 들어가 엉망이 됐다. 안내가 시작되면 거기서 멈춘다.
    //
    // 예전에는 '✻'가 붙은 줄만 안내로 봤는데, 별표를 안 쓰거나 다른 글자를
    // 쓴 주보에서는 그냥 지나쳐 버렸다. 이제 별표 여부와 상관없이 본다.
    if (raw.length && ORDER_END.test(t)) break;

    const star = stars[i];
    // 이 줄 ¶ 조각들의 가로 자리 — 아래에서 라벨 조각을 떼며 함께 따라간다
    let tCols = colsArr[i] ?? [];
    // "경배와 기도"가 이미 있는 주보(1부/2부 서식)에서는 그 칸 안에 드는
    // 글을 새 항목으로 떼어내지 않는다 — 위 INSIDE_WORSHIP_SET 설명 참고
    const inWorshipSet = raw.some((r) => r.name === '경배와 기도');
    const keepAsDetail = (l) => !!l && inWorshipSet && INSIDE_WORSHIP_SET.has(l);
    const found = matchOrderLabel(t);
    if (keepAsDetail(found)) {
      if (raw.length) {
        if (star) {
          raw[raw.length - 1].detailLines.push('*');
          raw[raw.length - 1].detailCols.push([]);
        }
        raw[raw.length - 1].detailLines.push(cleaned[i]);
        raw[raw.length - 1].detailCols.push(colsArr[i] ?? []);
      }
      continue;
    }
    let label = found;
    // "참회의 기도/신앙고백"·"교회소식 / 새가족환영"처럼 긴 라벨은 칸이 좁으면
    // 원본 PDF 자체에서 두 줄로 줄바꿈돼 나온다("참회의" / "기도/신앙고백*") —
    // 이 줄이 어떤 라벨의 앞부분과 정확히 일치하면 다음 줄과 이어붙여 다시
    // 확인한다. 안 그러면 라벨을 못 찾아 앞 항목 상세줄로 잘못 붙어버린다.
    let j = i;
    while (
      !label &&
      ORDER_LABELS.some((l) => squash(l) !== squash(t) && squash(l).startsWith(squash(t))) &&
      j + 1 < cleaned.length
    ) {
      j++;
      t = `${t} ${cleaned[j]}`;
      tCols = [...tCols, ...(colsArr[j] ?? [])];
      label = matchOrderLabel(t);
    }
    if (label) {
      i = j;
      // 큰 흐름 구간 제목(모임/말씀/성찬/파송) 밑에 붙는 작은 부제는 독립된
      // 항목이 아니라 그 제목에 고정으로 딸린 설명일 뿐이다(HEADER_SUBTITLE
      // 에서 이미 채움) — 원문에서 만나도 새 항목을 만들지 않고 건너뛴다.
      // 2026-09-06부터 라벨과 내용 사이를 점선(".......")으로 잇는 항목이
      // 있다 — 내용에 점선이 그대로 남지 않게 앞쪽 공백·점을 걷어낸다.
      const restRaw = t.slice(labelLen(t, label)).replace(/^[\s.]+/, '');
      // 라벨 바로 뒤의 ¶ 하나는 "라벨 칸과 내용 칸의 경계"지, 1부 칸이
      // 비었다는 뜻이 아니다. 떼지 않으면 한 칸짜리 내용이 늘 2부로 밀린다
      // (2026-09-13 주보의 "성도의 교제 ¶ 교회 소식"이 2부 칸에 들어갔다).
      const rest = restRaw.replace(/^¶\s*/, '');
      // 라벨 조각을 뗀 만큼 가로 자리도 앞에서 덜어낸다
      const restCols = rest === restRaw ? tCols : tCols.slice(1);
      // 큰 흐름 구간 제목("말씀" 등)과 그 아래 첫 항목이 같은 줄에 ¶로
      // 붙어 나오기도 한다("말씀 ¶ 교회의 기도 ......."나 "모임 ¶  ¶
      // 공동체 소식") — ¶ 뒤가 다른 라벨로 시작하면 구간 제목과 그 항목을
      // 각각 따로 만든다.
      // 구간 제목과 그 아래 첫 항목이 한 줄에 붙어 나오는지 볼 때는 떼기 전
      // 상태(restRaw)로 판단한다 — 위에서 뗀 ¶이 바로 그 경계이기 때문이다.
      const afterPillar = restRaw.replace(/^(?:¶\s*)+/, '');
      const afterCols = tCols.slice((restRaw.match(/^(?:¶\s*)+/)?.[0].match(/¶/g) ?? []).length);
      // ¶ 뒤 항목 앞에 "✻"(일어서기 표시)가 붙어 오기도 한다 — 떼고 봐야
      // 이름을 알아본다. 2026-12-06 주보의 "파송 ¶ ✻ 결단의찬양"에서
      // 결단의 찬양을 못 알아봐 항목이 통째로 사라졌다.
      const afterStar = /^[✻*]\s*/.test(afterPillar);
      const afterBody = afterPillar.replace(/^[✻*]\s*/, '');
      const pillarLabel = afterPillar !== restRaw ? matchOrderLabel(afterBody) : null;
      // 부제("세상으로" 등)가 옆 항목("축복과 파송")과 ¶로 한 줄에 붙어 나오면
      // 부제만 버리고 그 항목은 살린다.
      if (DECORATIVE_SUBTITLES.has(label)) {
        if (pillarLabel) {
          raw.push({
            name: pillarLabel,
            detailLines: [
              ...(star || afterStar ? ['*'] : []),
              afterBody.slice(labelLen(afterBody, pillarLabel)).replace(/^[\s.]+/, ''),
            ],
            detailCols: [...(star || afterStar ? [[]] : []), afterCols],
          });
        } else if (afterPillar.trim() && raw.length) {
          // ¶ 뒤가 라벨이 아니면 바로 앞 항목의 내용이다 — 부제만 버리고
          // 그 글은 앞 항목에 붙인다.
          // 2026-12-06 주보의 "세상으로 ¶ [주의 사랑을 주의 선하심을 /
          // 에벤에셀 하나님]"에서 결단의 찬양 곡 제목이 통째로 사라졌다.
          const prev = raw[raw.length - 1];
          prev.detailLines.push(afterPillar.trim());
          prev.detailCols.push(afterCols);
        }
        continue;
      }
      const isHeader = HEADER_LABELS.has(label);
      // ¶ 뒤에 라벨처럼 보이는 글이 와도, 앞이 구간 제목(모임·말씀·성찬·파송)일
      // 때만 새 항목으로 갈라낸다. 보통 항목에서는 ¶ 뒤가 1부·2부 칸 내용이다 —
      // 2026-09-13 주보의 "경배와 기도 ¶ 참회의 기도 / 신앙고백* ¶ 찬양팀*"에서
      // "참회의 기도"를 새 항목으로 갈라내는 바람에 경배와 기도 칸이 비고,
      // 뒤따르는 찬송·기도·특송 줄이 전부 그 한 항목에 쏟아져 들어갔다.
      const subLabel = isHeader ? pillarLabel : null;
      const subtitle = isHeader ? HEADER_SUBTITLE[label] : undefined;
      // 구간 제목은 그 구간 세로 칸의 가운데 높이에 찍혀서, 항목 줄 순서로는
      // 구간의 첫 항목보다 뒤에 나오기도 한다("봉헌" 다음에 "성찬") — 서식상
      // 그 구간에 속하는 앞 항목이 바로 앞에 있으면 제목을 그 앞으로 당긴다.
      const pull = HEADER_PULL_BEFORE[label];
      const lastRaw = raw[raw.length - 1];
      if (isHeader && pull && lastRaw && !lastRaw.isHeader && pull.has(lastRaw.name)) {
        raw.splice(raw.length - 1, 0, { name: label, isHeader, subtitle, detailLines: [], detailCols: [] });
        if (subLabel) {
          raw.push({
            name: subLabel,
            detailLines: [
              ...(afterStar ? ['*'] : []),
              afterBody.slice(labelLen(afterBody, subLabel)).replace(/^[\s.]+/, ''),
            ],
            detailCols: [...(afterStar ? [[]] : []), afterCols],
          });
        }
        continue;
      }
      if (subLabel) {
        raw.push({
          name: label,
          isHeader,
          subtitle,
          detailLines: star ? ['*'] : [],
          detailCols: star ? [[]] : [],
        });
        raw.push({
          name: subLabel,
          detailLines: [
            ...(afterStar ? ['*'] : []),
            afterBody.slice(labelLen(afterBody, subLabel)).replace(/^[\s.]+/, ''),
          ],
          detailCols: [...(afterStar ? [[]] : []), afterCols],
        });
      } else {
        raw.push({
          name: label,
          isHeader,
          subtitle,
          detailLines: star ? ['*', rest] : [rest],
          detailCols: star ? [[], restCols] : [restCols],
        });
      }
    } else if (raw.length) {
      if (star) {
        raw[raw.length - 1].detailLines.push('*');
        raw[raw.length - 1].detailCols.push([]);
      }
      raw[raw.length - 1].detailLines.push(cleaned[i]);
      raw[raw.length - 1].detailCols.push(colsArr[i] ?? []);
    } else {
      // 예배 순서 항목이 시작되기 전의 줄들 — 날짜·예배 이름·시각 등.
      // 여기서 바로 판단하지 않고 모아 두었다가, 아래에서 시각이 몇 개인지
      // 세어 단일 예배인지 가린다.
      const t = cleanText(cleaned[i]);
      if (t) headLines.push(t);
    }
  }
  /**
   * 예배가 하나인가 — 시각이 몇 번 적혔는지로 가린다.
   *
   * 1부·2부가 있는 주보는 머리에 시각이 둘 적힌다:
   *     이른 비(1부 8:50AM) ¶ 큰 비(2부 11AM)
   * 하나뿐인 주보는 하나만 적힌다(괄호가 있든 없든) —
   *     주일 야외예배 (오전 10시)        / 추수감사주일연합예배 + 오전11시
   *
   * 예전에는 "(오전 10시)"처럼 괄호가 있을 때만 단일 예배로 봤다. 그래서
   * 2026-11-22 추수감사주일 연합예배가 괄호 없이 시각만 찍혔다고 1부·2부로
   * 갈려 나왔다. 괄호가 아니라 시각 개수로 가린다 — 시간이 하나면 예배도
   * 하나다.
   */
  const times = headLines.join(' | ').match(SERVICE_TIME) ?? [];
  if (times.length === 1) {
    const time = times[0].trim();
    const at = headLines.findIndex((l) => l.includes(time));
    const line = headLines[at] ?? time;
    // 시각만 달랑 있는 줄이면 바로 앞의 예배 이름 줄과 묶는다
    if (line.replace(/\s+/g, '') === time.replace(/\s+/g, '')) {
      let name = '';
      for (let k = at - 1; k >= 0 && k >= at - 2; k--) {
        if (SERVICE_NAME_LINE.test(headLines[k].replace(/\s+/g, ''))) name = headLines[k];
        break;
      }
      serviceHeading = name ? `${spaceServiceName(name)} (${time})` : time;
    } else {
      serviceHeading = spaceServiceName(line);
    }
  }

  if (!raw.length) return { order: [], sermon: null, serviceHeading };

  const scriptureItem = raw.find((r) => r.name === '성경봉독');
  const sermonItem = raw.find((r) => r.name === '설교');
  let scripture = '';
  let preacher = '';
  const titleParts = [];
  if (scriptureItem) {
    for (const l of scriptureItem.detailLines) {
      // 라벨 앞에 붙어 있던 '✻'를 예전처럼 조각으로 되돌려 넣은 것 —
      // 실제 본문·제목 내용이 아니므로 여기서는 건너뛴다.
      if (!l || l === '*') continue;
      if (!scripture && SCRIPTURE_LIKE.test(l)) scripture = cleanText(l.replace(/\([^)]*\)/g, ''));
      else titleParts.push(l);
    }
  }
  if (sermonItem) {
    const rest = [];
    for (const l of sermonItem.detailLines) {
      if (!l || l === '*') continue;
      if (!preacher && PREACHER_SUFFIX.test(l)) preacher = cleanText(l);
      else rest.push(l);
    }
    titleParts.push(...rest);
    // 평소 설교 항목 상세줄은 제목(+가끔 줄바꿈) 1~2개뿐이다 — 이보다 많으면
    // ORDER_LABELS에 없는 새 예배 순서(이번 "선교사 파송" 같은 경우)가 라벨로
    // 안 끊기고 그대로 설교 항목에 붙어버렸을 가능성이 크다. 이때 잠자코
    // 넘어가면 설교 제목이 뒤섞인 채로 조용히 배포되니, 관리자 오류 탭에
    // 남겨 사람이 알아채기 전에 먼저 알 수 있게 한다(동기화 자체는 계속 진행).
    if (rest.length > 2) {
      const msg = `주보 동기화: "설교" 항목 상세줄이 ${rest.length}개(평소 1~2개)라 다른 예배 순서가 섞였을 수 있음 — "${rest.join(' / ')}"`;
      console.log(`  ! ${msg}`);
      db.collection('errorLogs')
        .add({ message: msg.slice(0, 1000), path: 'sync-bulletin(자동 진단)', ua: 'GitHub Actions', ts: Date.now() })
        .catch(() => {});
    }
  }
  const title = spaceTitle(cleanText(titleParts.join(' ')));

  const order = raw.map((item) => {
    // 큰 흐름 구간 제목(모임/말씀/성찬/파송) — 부제(subtitle)만 있고
    // 화면에서 일반 항목과 다르게(굵은 제목처럼) 보여준다.
    if (item.isHeader) return { name: item.name, isHeader: true, subtitle: item.subtitle ?? '' };
    if (item.name === '성경봉독') return { name: item.name, shared: scripture };
    if (item.name === '설교') return { name: item.name, shared: preacher };
    if (VARY_LABELS.has(item.name))
      return { name: item.name, ...orderVaryCols(item.detailLines, item.detailCols) };
    // 라벨 바로 뒤에 붙어 있던 '*'가 조각으로 혼자 떨어져 나오면(예: "* · 인도자")
    // 맨 앞이 아니라 맨 뒤에 붙여 "인도자*"처럼 자연스럽게 보이게 한다.
    const pieces = item.detailLines
      .flatMap((l) => l.split('¶'))
      .map((s) => s.trim())
      .filter(Boolean);
    const hasStar = pieces.some((p) => p === '*');
    const shared =
      spaceMechanical(cleanText(pieces.filter((p) => p !== '*').join(' · '))) +
      (hasStar ? '*' : '');
    return { name: item.name, shared };
  });

  // 어떤 항목이 어떤 내용으로 들어갔는지 늘 기록에 남긴다 — 칸이 밀리거나
  // 항목이 통째로 사라지는 일이 있어(2026-09-13 축도·경배와 기도) 로그만
  // 봐도 바로 알아볼 수 있게 한다.
  console.log('[예배순서] 만들어진 항목:');
  for (const o of order) {
    const v = o.isHeader
      ? `(구간 제목) ${o.subtitle ?? ''}`
      : o.shared !== undefined
        ? o.shared
        : `1부=[${(o.service1 ?? '').replace(/\n/g, ' / ')}] 2부=[${(o.service2 ?? '').replace(/\n/g, ' / ')}]`;
    console.log(`   · ${o.name}: ${v}`);
  }

  return {
    order,
    sermon: title || preacher || scripture ? { title, scripture, preacher } : null,
    serviceHeading,
  };
}

// 새벽예배 칸은 "책이름 N장" 아니면 QT 교재를 보는 "생명의 삶" 둘 중 하나뿐이다
// (syncDawnVerses 쪽 주석 참고) — 칸 사이 공백이 몇 칸인지로 나누면 그 주 PDF의
// 여백이 좁을 때(특히 '생명의 삶'이 연달아 나올 때) 옆 칸과 붙어버리므로,
// 이 두 형태 자체를 패턴으로 찾아 나눈다.
// 책이름과 장 사이 공백은 있을 수도 없을 수도 있다("이사야 39장"/"이사야39장").
const DAWN_CELL = /[가-힣A-Za-z]+\s*\d+장|생명의\s*삶/g;
/** DAWN_CELL과 같은 판정을 공백을 아예 지운 문자열에 대해 쓸 때(줄 뒤섞임 대응용) */
function looksLikeDawnPassage(p) {
  const s = p.replace(/\s+/g, '');
  return /[가-힣A-Za-z]+\d+장/.test(s) || /생명의삶/.test(s) || isRestMark(s);
}

/**
 * 1면 — 예배 순서 아래 "새벽예배 / 금요성령집회" 본문표.
 *
 * 예전 서식 — "새벽예배" 줄 바로 아래 요일 칸 한 줄(화(4일) 등 5개), 그
 * 다음 줄에 본문이 공백으로 나란히 있고 마지막 한 칸(¶ 구분)만 금요성령집회.
 *
 * 2026-09-06부터 생긴 서식 — 요일마다 "화(8일):이사야39장"처럼 한 줄에
 * 요일·날짜·본문이 같이 찍힌다. 이 표가 "섬기는 사람들" 표와 같은 면에
 * 나란히 배치돼(pdftohtml이 반쪽 페이지를 통째로 한 칸으로 보므로) 줄
 * 순서만으로는 두 표 내용이 뒤섞여 나온다 — 그래서 줄 순서에 기대지 않고
 * 이 패턴 자체를 면 전체에서 찾는다. 금요성령집회 칸도 같은 "금(N일):"
 * 표기를 쓰지만 내용이 "책 N장"/"생명의 삶" 형태가 아니라("…강해") 그
 * 형태로 새벽예배 쪽과 구분한다.
 */
function extractDawnReadings(lines) {
  const hdrIdx = lines.findIndex((l) => /^새벽예배/.test(l.trim()));
  if (hdrIdx >= 0 && hdrIdx + 2 < lines.length) {
    const days = splitPillar(lines[hdrIdx + 1].trim()).filter(Boolean);
    const pillarParts = lines[hdrIdx + 2].trim().split('¶').map((s) => s.trim());
    const fridayPassage = pillarParts.length > 1 ? pillarParts.pop() : '';
    const dawnText = pillarParts.join(' ');
    DAWN_CELL.lastIndex = 0;
    const matched = [...dawnText.matchAll(DAWN_CELL)].map((m) => m[0].replace(/\s+/g, ' ').trim());
    // 어느 칸도 "책 N장"/"생명의 삶" 형태가 아니면(예: 서식이 아예 바뀜) 아래로 대체
    const dawnPassages = matched.length
      ? matched
      : dawnText.split(/\s{2,}/).map((s) => s.trim()).filter(Boolean);
    const dawn = [];
    const dawnCount = Math.max(0, days.length - 1);
    // 그 주 새벽예배를 통째로 쉬면 칸마다 본문을 적는 대신 한 칸으로 합쳐
    // 안내만 적는다 — 2026-12-20 주보가 그랬다.
    //    화(22일) 수(23일) 목(24일) 금(25일) 토(26일) │ 금(25일)
    //    안식주간(성탄의 평안 속에 가정에서 쉼을 누리시기 바랍니다)
    // 이걸 한 칸짜리 본문으로 읽으면 앱에는 화요일만 덩그러니 나오고
    // 나머지 요일이 사라진다. 주보 그대로 요일은 다 보여 주고, 안내는
    // 표 아래 한 줄로 따로 내보낸다.
    if (dawnPassages.length === 1 && dawnCount > 1 && hasRestNotice(dawnPassages[0])) {
      for (let i = 0; i < dawnCount; i++) dawn.push({ day: days[i], passage: '' });
      return {
        dawn,
        friday: days.length > dawnCount ? { day: days[days.length - 1], passage: '' } : null,
        note: cleanText(dawnPassages[0]),
      };
    }
    for (let i = 0; i < Math.min(dawnCount, dawnPassages.length); i++) {
      dawn.push({ day: days[i], passage: dawnPassages[i] });
    }
    if (dawn.length) {
      const friday =
        fridayPassage && days.length ? { day: days[days.length - 1], passage: fridayPassage } : null;
      return { dawn, friday };
    }
  }
  // 예전 형태로 못 찾았으면(표 자체가 바뀌었거나 위 표가 다른 표와 뒤섞였으면)
  // "요일(N일):본문" 패턴 자체를 면 전체에서 찾는다 — 줄 순서·인접 여부에
  // 기대지 않으므로 다른 표와 섞여도 영향받지 않는다.
  const DAY_CELL = /(?<![가-힣])([월화수목금토일])\((\d{1,2})일\)\s*[:：]\s*([^\n¶]+)/g;
  const found = [];
  for (const l of lines) {
    for (const m of l.matchAll(DAY_CELL)) {
      found.push({ day: `${m[1]}(${m[2]}일)`, passage: cleanText(m[3]) });
    }
  }
  if (!found.length) return { dawn: [], friday: null };
  const dawn = [];
  const rest = [];
  const seen = new Set();
  for (const f of found) {
    if (looksLikeDawnPassage(f.passage) && !seen.has(f.day)) {
      seen.add(f.day);
      dawn.push(f);
    } else {
      rest.push(f);
    }
  }
  const friday = rest.find((f) => f.day.startsWith('금')) ?? null;
  return { dawn, friday };
}

const HAS_HANGUL = /[가-힣]/;
const HYMN_HEADER = /^찬송가\s*(\d+)\s*장\s*\[([^\]]+)\]/;
// "책이름 [English] 장:절" — 대괄호 안이 영문 책이름인 줄만 성경 본문 시작으로 본다
const READING_HEADER = /^([가-힣A-Za-z0-9() ]+?)\s*\[([A-Za-z][^\]]*)\]\s*(\d+[:.]\d+(?:[-–]\d+)?)/;

/**
 * 1면 왼쪽 — 찬송가 가사·성경 본문 전체(있는 만큼만). 야외예배처럼 예배 순서와
 * 별도로 가사·본문이 통째로 인쇄된 주보에만 있다 — 없으면 조용히 빈 배열.
 * 언어는 줄에 한글이 있는지로 판정한다(한글 없으면 영어로 본다).
 * orderFace·noticesFace는 "책이름 [영문] 장:절" 같은 참조 한 줄이 섞여 들어와
 * 뒤따르는 무관한 줄까지 본문으로 삼켜버리므로 미리 제외해서 받는다.
 */
function extractHymnsAndScriptures(faces, excludeFaces) {
  const hymns = new Map(); // 장 번호 → { number, titleKo, titleEn, lyricsKo:[], lyricsEn:[] }
  const scriptures = new Map(); // "책이름 장:절" → { reference, textKo:[], textEn:[] }
  const seen = new Set(); // 인쇄용으로 양면 중복된 페이지(영어 가사 삽지 등) 걸러내기
  // 찬송가 삽지 면이 "1,2,3절" → (다른 면에서) "4,5,6절"처럼 번호만 이어서
  // 같은 가사가 통째로 또 인쇄되는 경우가 실제로 있었다(원본 PDF 자체의
  // 조판 문제로 보임 — 절 번호가 이어져 있어 seen의 그대로-일치 비교로는
  // 못 걸러짐). 같은 찬송·같은 언어 가사를 이미 다 모았으면 그 언어의
  // 면이 또 나와도 건너뛴다.
  const hymnLangDone = new Set(); // "장번호:ko"|"장번호:en"

  for (const f of faces) {
    if (excludeFaces.includes(f)) continue;
    const sig = f.join('\n');
    if (seen.has(sig)) continue;
    seen.add(sig);

    let cur = null; // { kind: 'hymn'|'scripture', key }
    // 성경 본문은 "10.  느헤미야가…"처럼 한글 문단에만 절 번호가 인쇄되고,
    // 바로 뒤따르는 영어 문단에는 번호가 없다(원본 PDF 자체가 그렇게
    // 조판됨) — 한글 줄에서 절 번호를 보면 기억해뒀다가, 그다음 처음 나오는
    // 영어 문단 앞에 같은 번호를 붙여준다(줄바꿈으로 이어지는 문단의 두
    // 번째 줄부터는 다시 붙이지 않는다).
    const VERSE_NUM = /^(\d{1,3})\s*[.．]\s*/;
    let pendingVerseNum = null;
    for (const raw of f) {
      // '¶'는 원본 디자인의 장식 따옴표(" ")가 폰트 인식 오류로 깨져 나온
      // 것이라(cleanText 쪽 주석 참고) 찬송가 가사·성경 본문에서도 항상
      // 제거한다 — 안 그러면 "1. ¶ This is my Father's world…"처럼
      // 화면에 그대로 보인다.
      const t = raw.replace(/¶/g, ' ').replace(/\s{2,}/g, ' ').trim();
      if (!t) continue; // 문단 중간의 빈 span 줄 — cur는 끊지 않는다

      const hm = t.match(HYMN_HEADER);
      if (hm) {
        const number = hm[1];
        const title = hm[2].trim();
        const lang = HAS_HANGUL.test(title) ? 'ko' : 'en';
        if (!hymns.has(number)) {
          hymns.set(number, { number, titleKo: '', titleEn: '', lyricsKo: [], lyricsEn: [] });
        }
        hymns.get(number)[lang === 'ko' ? 'titleKo' : 'titleEn'] = title;
        const langKey = `${number}:${lang}`;
        if (hymnLangDone.has(langKey)) {
          // 같은 찬송·같은 언어 가사를 이미 다 모았다 — 번호만 이어서
          // 또 나온 중복 면이니 이번 면의 가사는 쌓지 않는다.
          cur = null;
        } else {
          hymnLangDone.add(langKey);
          cur = { kind: 'hymn', key: number };
        }
        pendingVerseNum = null;
        continue;
      }

      const rm = t.match(READING_HEADER);
      if (rm) {
        const korBook = rm[1].trim();
        const ref = rm[3].replace('.', ':');
        const key = `${korBook} ${ref}`;
        if (!scriptures.has(key)) scriptures.set(key, { reference: key, textKo: [], textEn: [] });
        cur = { kind: 'scripture', key };
        pendingVerseNum = null;
        continue;
      }

      // 페이지 맨 아래 교회 주소·연락처 안내(📍…)가 본문 마지막 줄과 같은
      // 가로줄에 붙어 나오는 경우가 있어(찬송가 가사·성경 본문 모두), 그
      // 표시를 만나면 그 앞부분까지만 본문으로 쓰고 이후 줄은 무시한다 —
      // 안 그러면 "...that had been made known to them. 📍5925 W. Las
      // Positas Blvd. ..."처럼 본문 끝에 주소가 그대로 붙어버린다.
      const footerAt = t.search(/📍|온라인\s*바로가기/);
      if (footerAt >= 0) {
        const before = t.slice(0, footerAt).trim();
        if (before && cur) {
          const lang = HAS_HANGUL.test(before) ? 'ko' : 'en';
          if (cur.kind === 'hymn') hymns.get(cur.key)[lang === 'ko' ? 'lyricsKo' : 'lyricsEn'].push(before);
          else scriptures.get(cur.key)[lang === 'ko' ? 'textKo' : 'textEn'].push(before);
        }
        cur = null;
        pendingVerseNum = null;
        continue;
      }

      if (!cur) continue;
      const lang = HAS_HANGUL.test(t) ? 'ko' : 'en';
      if (cur.kind === 'hymn') {
        hymns.get(cur.key)[lang === 'ko' ? 'lyricsKo' : 'lyricsEn'].push(t);
        continue;
      }
      if (cur.kind === 'scripture' && lang === 'ko') {
        const vm = t.match(VERSE_NUM);
        if (vm) pendingVerseNum = vm[1];
        scriptures.get(cur.key).textKo.push(t);
        continue;
      }
      // 영어 문단 — 절 번호를 기다리고 있었으면(=이 문단의 첫 줄) 붙이고 비운다
      const enLine = pendingVerseNum ? `${pendingVerseNum}. ${t}` : t;
      pendingVerseNum = null;
      scriptures.get(cur.key).textEn.push(enLine);
    }
  }

  // Firestore(Admin SDK)는 undefined 값을 못 받으므로 없는 필드는 null로 채운다
  return {
    hymns: [...hymns.values()]
      .map((h) => ({
        number: h.number,
        titleKo: h.titleKo || null,
        titleEn: h.titleEn || null,
        lyricsKo: h.lyricsKo.join('\n') || null,
        lyricsEn: h.lyricsEn.join('\n') || null,
      }))
      .filter((h) => h.lyricsKo || h.lyricsEn),
    scriptures: [...scriptures.values()]
      .map((r) => ({
        reference: r.reference,
        textKo: r.textKo.join(' ').trim() || null,
        textEn: r.textEn.join(' ').trim() || null,
      }))
      .filter((r) => r.textKo || r.textEn),
  };
}

/** 인쇄본에 그 구절의 한글이 아예 없어(예: 영어만 실린 면) textKo가 빈
 * 성경 본문에, 이미 갖고 있는 개역개정 데이터로 한글을 채워 넣는다.
 * 찬송가 가사와 달리 성경은 번역이 고정돼 있어(참조만 맞으면 항상 같은
 * 본문) 이렇게 채워도 안전하다 — 반대로 textEn이 없을 때는 갖고 있는
 * 영어 성경 데이터가 없어 채우지 못한다. */
async function fillMissingKoreanScripture(scriptures) {
  if (!scriptures.some((s) => !s.textKo)) return scriptures;
  const bible = await loadBible();
  return scriptures.map((s) => {
    if (s.textKo) return s;
    const m = s.reference.match(/^(.+?)\s+(\d+)[:.](\d+)(?:[-–](\d+))?$/);
    if (!m) return s;
    const bookName = findBookIn(bible, m[1].trim());
    const chapters = bookName ? bible[bookName] : null;
    if (!chapters) return s;
    const ch = Number(m[2]);
    const v1 = Number(m[3]);
    const v2 = m[4] ? Number(m[4]) : v1;
    const verses = chapters[ch - 1];
    if (!verses) return s;
    const picked = [];
    for (let v = v1; v <= v2; v++) {
      if (verses[v - 1]) picked.push(`${v}. ${verses[v - 1]}`);
    }
    if (!picked.length) return s;
    console.log(`  · ${s.reference}: 인쇄본에 없던 한글(개역개정) 채움`);
    return { ...s, textKo: picked.join(' ') };
  });
}

/** 2면 — 교회 소식(번호 매긴 공지) + 그 아래 "교우 동정"(번호 없이 [태그] 본문
 * 형식) — 둘은 원본에서도 제목이 다른 별개 카테고리라 따로 돌려준다. 교우
 * 동정은 있는 주도 없는 주도 있다. */
function extractNotices(lines) {
  const notices = [];
  const familyNews = [];
  let cur = null;
  let list = notices; // "교우 동정" 제목을 만나면 familyNews로 바뀐다
  // 소식 칸을 하나도 못 읽는 주가 있어(2026-12-20) 원본 줄을 그대로 보기
  // 위한 것 — 워크플로 입력 debug_notices 로 켠다
  if (process.env.DEBUG_NOTICES) {
    console.log('[소식] 읽어들인 줄:');
    lines.forEach((l, i) => console.log(`  ${String(i).padStart(3)} | [${l}]`));
  }
  for (const raw of lines) {
    const t = raw.trim();
    if (!t) continue;
    if (/^교우\s*동정$/.test(t)) {
      list = familyNews;
      cur = null;
      continue;
    }
    // "N. [제목] 본문…" — 본문이 같은 줄에 있을 수도, 다음 줄로 넘어갈 수도 있다
    const numbered = t.match(/^(\d{1,2})\s*[.．]\s*\[([^\]]+)\]\s*(.*)$/);
    if (numbered) {
      cur = { title: numbered[2].trim(), body: numbered[3].trim() };
      list.push(cur);
      continue;
    }
    // "○ 공동의회    오늘 2부 예배 후, 본당" — 2026-12-20 주보부터 소식을
    // [분류] 아래 ○ 항목으로 적어 온다. ○ 하나가 소식 하나다. 제목과 내용은
    // 넓은 빈칸으로 갈라져 있다.
    const bullet = t.match(/^[○●◦·•]\s*(.+)$/);
    if (bullet) {
      const rest = bullet[1].trim();
      const gap = rest.match(/^(.+?)\s{2,}(.+)$/);
      cur = gap
        ? { title: gap[1].trim(), body: gap[2].trim() }
        : { title: rest, body: '' };
      list.push(cur);
      continue;
    }
    // 번호 없이 "[태그] 본문…"으로만 적힌 주보도 있다(교우 동정은 늘 그랬다).
    const tagged = t.match(/^\[([^\]]+)\]\s*(.*)$/);
    if (tagged) {
      const body = tagged[2].trim();
      // 내용이 같은 줄에 있으면 그게 소식 하나다("[환영] 예배 가운데 …").
      if (body) {
        cur = { title: tagged[1].trim(), body };
        list.push(cur);
        continue;
      }
      // 내용 없이 대괄호만 있는 줄은 아래 ○ 항목들을 묶는 분류 머리글이다
      // ("[예배]", "[주요 일정]"). 그 자체는 소식이 아니다.
      cur = null;
      continue;
    }
    // 다음 줄로 넘어간 내용 — 줄머리 "-"는 주보에서 줄 바꿈 표시로 쓴다
    if (cur) cur.body = `${cur.body} ${t.replace(/^[-–]\s*/, '· ')}`.trim();
  }
  const clean = (list2) =>
    list2
      .map((n) => ({ title: n.title, body: n.body.replace(/¶/g, ' ').replace(/\s+/g, ' ').trim() }))
      .filter((n) => n.title && n.body)
      .slice(0, 20);
  return { notices: clean(notices), familyNews: clean(familyNews) };
}

/** 3면 위 — 지난주일 헌금 표 */
function extractOffering(lines) {
  const start = lines.findIndex((l) => /지난주일\s*헌금/.test(l));
  if (start < 0) return null;
  // 헌금 표가 어긋날 때 원본 줄을 그대로 보기 위한 것(워크플로 입력
  // debug_offering으로 켠다) — 칸은 ¶ 로 나뉜 그대로 보여준다
  if (process.env.DEBUG_OFFERING) {
    console.log('[헌금] 읽어들인 줄:');
    for (let i = start; i < lines.length; i++) {
      const t = lines[i].trim();
      if (/예배위원\s*안내/.test(t)) {
        console.log(`   ${String(i).padStart(3)} | ${t}   ← 여기서 끝`);
        break;
      }
      console.log(`   ${String(i).padStart(3)} | ${splitPillar(t).map((c) => `[${c}]`).join(' ')}`);
    }
  }
  let columns = null;
  const rows = [];
  let total = '';
  // 그 주에 헌금이 아예 없던 칸은 원본 PDF에 값 자체가 안 찍혀서, 있는 값만으로는
  // 그게 유초등부·중고등부(앞쪽) 중 어디가 빈 건지 알 수 없다. 실제로는 거의
  // 항상 한어부·영어부(뒤쪽)에만 값이 있으므로, 칸 수가 모자라면 앞쪽을 '–'로
  // 채워 뒤쪽 칸에 값이 맞춰지게 한다.
  const toValues = (cols, wholeAsValues = false) => {
    const raw = (wholeAsValues ? cols : cols.slice(1)).map((v) => v || '–');
    const pad = Math.max(0, columns.length - raw.length);
    return [...Array(pad).fill('–'), ...raw].slice(0, columns.length);
  };
  // 칸이 하나뿐인 표(야외예배처럼 1부/2부 구분 없는 단일 예배 주)는 라벨과
  // 값이 세로로 어긋나면 값 줄에 라벨 칸 자체가 없다 — "1,050.00"처럼
  // 숫자 하나만 있는 줄이 cols[0]에 그대로 들어와 라벨로 오인되고(진짜
  // 라벨인 "주일헌금"은 값을 못 받아 '–'로 남는다). 그런 줄은 라벨이
  // 아니라 값으로 보고, 통째로(cols.slice(1)이 아니라 cols 그대로) 앞
  // 항목에 이어붙인다.
  const NUMERIC_ONLY = /^[\d,]+(\.\d+)?$/;
  for (let i = start + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (/예배위원\s*안내/.test(t)) break;
    const cols = splitPillar(t);
    const rawLabel = cols[0].replace(/\s+/g, '');
    const isNumericOnly = NUMERIC_ONLY.test(rawLabel);
    const label = isNumericOnly ? '' : rawLabel;
    if (!columns) {
      if (label === '구분') columns = cols.slice(1).map((c) => c.replace(/\s+/g, ''));
      continue;
    }
    // 부서 칸이 늘어(4개 이상) 칸 이름이 "구분" 줄 하나에 다 못 들어가면
    // 다음 줄로 이어져 나온다("유초등부 ¶ 한어부"처럼) — 아직 값 줄이
    // 하나도 없고 이 줄 전체가 숫자·'–' 없이 이름뿐이면, 표 칸 이름이
    // 이어지는 걸로 보고 합친다(안 그러면 이 줄이 값 줄로 오인돼 뒤 값
    // 줄들의 칸 수가 실제보다 적게 잡혀 뒤쪽 값이 통째로 잘려나간다).
    //
    // 단, 이어지는 칸 이름은 이름이 둘 이상 나온다("유초등부 ¶ 한어부").
    // 칸이 하나뿐인 줄은 칸 이름이 아니라, 값과 세로로 어긋나 저 혼자
    // 찍힌 줄 라벨이다 — 실제 주보가 이렇다:
    //     [주일 헌금]                          ← 라벨만
    //     [31.00] [10.00] [1,580.00] [260.00]  ← 값만
    // 이걸 칸 이름으로 삼키면 그 줄이 표에서 통째로 사라지고(값 줄도
    // 붙을 데가 없어 버려진다), 칸 이름에는 "주일헌금"이 끼어든다.
    // 2026-11-15 주보에서 주일헌금·십일조 두 줄이 그렇게 날아갔다.
    if (
      !rows.length &&
      cols.length > 1 &&
      cols.every((c) => {
        const v = c.trim();
        return v && !NUMERIC_ONLY.test(v.replace(/\s+/g, '')) && v !== '–';
      })
    ) {
      columns.push(...cols.map((c) => c.replace(/\s+/g, '')));
      continue;
    }
    if (!label) {
      // 라벨과 값이 세로로 살짝 어긋나 두 줄로 쪼개진 경우(예: "선교 헌금" 다음
      // 줄에 "800.00"만 단독으로 찍힘) — 버리지 않고 바로 앞 항목에 이어붙인다.
      if (rows.length) {
        const cont = toValues(cols, isNumericOnly);
        const prev = rows[rows.length - 1].values;
        for (let k = 0; k < prev.length; k++) {
          if (prev[k] === '–' && cont[k] !== '–') prev[k] = cont[k];
        }
      }
      continue;
    }
    if (label === '합계') {
      // 합계 줄은 "지난주일 헌금" 표의 마지막 줄 — 다음 줄에 숫자만 있으면
      // 그게 합계 값이고(줄바꿈으로 따로 찍힘), 표는 여기서 끝난다.
      total = (cols[1] || lines[i + 1] || '').trim();
      break;
    }
    rows.push({ label, values: toValues(cols) });
  }
  if (!columns || !rows.length) return null;
  return { columns, rows, total };
}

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

/** 위 목록대로 고치고, 무엇을 고쳤는지 남긴다 */
function applyOfferingFixes(off, forDate) {
  const fixes = OFFERING_FIXES[forDate];
  if (!off || !fixes) return off;
  for (const f of fixes) {
    const row = off.rows.find((r) => r.label.replace(/\s+/g, '') === f.row.replace(/\s+/g, ''));
    const col = off.columns.findIndex(
      (c) => c.replace(/\s+/g, '') === f.column.replace(/\s+/g, ''),
    );
    if (!row || col < 0) {
      console.log(`  ! 헌금 바로잡기 건너뜀(${f.row}/${f.column} 칸을 못 찾음)`);
      continue;
    }
    if (row.values[col] === f.value) continue;
    console.log(`  · 헌금 바로잡음 ${f.row} ${f.column}: ${row.values[col]} → ${f.value} (교회 확인)`);
    row.values[col] = f.value;
  }
  return off;
}

/**
 * 헌금 표 검산 — 각 칸을 더한 값이 주보에 인쇄된 합계와 맞는지 본다.
 *
 * 헌금 표는 PDF에서 글자 위치만 보고 다시 짜 맞추는 것이라, 교회가
 * 서식을 조금만 바꿔도(라벨이 한 줄 내려가거나, 칸이 하나 비거나, 부서가
 * 늘거나) 숫자가 통째로 빠지거나 다른 칸으로 밀린다. 그동안 그걸 사람이
 * 눈으로 보고 알려 줘야 했다.
 *
 * 다행히 주보에는 합계가 함께 인쇄돼 있다. 더해 보면 제대로 옮겼는지
 * 스스로 확인할 수 있다 — 안 맞으면 뭔가 잘못 옮긴 것이다(또는 주보
 * 숫자 자체가 안 맞는 것이고, 그것도 알아야 할 일이다).
 *
 * 반환: 맞으면 null, 아니면 사람이 읽을 설명.
 */
function checkOffering(off) {
  if (!off || !off.total) return null;
  const num = (v) => {
    const t = String(v ?? '').replace(/[,\s]/g, '');
    return /^\d+(\.\d+)?$/.test(t) ? Number(t) : null;
  };
  const printed = num(off.total);
  if (printed === null) return null;
  let sum = 0;
  for (const r of off.rows) for (const v of r.values) sum += num(v) ?? 0;
  const gap = Math.round((sum - printed) * 100) / 100;
  if (Math.abs(gap) < 0.005) return null;
  const money = (n) => n.toLocaleString('en-US', { minimumFractionDigits: 2 });
  return {
    sum: money(sum),
    printed: money(printed),
    message:
      `지난주일 헌금 표: 칸을 더하면 ${money(sum)}인데 주보에 인쇄된 합계는 ` +
      `${money(printed)}입니다(${gap > 0 ? '+' : ''}${money(gap)} 차이). ` +
      `옮기는 과정에서 빠진 숫자가 있거나, 주보 숫자가 서로 안 맞습니다.`,
  };
}

/** 예배위원 표 한 구간(주일/금요) 안에서, 담당별 칸 값을 채운다""" — 라벨 줄이
 * 없는 값 줄(칸이 두 줄에 걸친 경우)은 직전까지 확정된 담당에 붙인다.
 *
 * 값 줄이 실제 칸 수와 똑같이 나오면("헌금" 담당의 "안현숙[1부]"가 매주
 * 반복돼 4칸 모두 채우는 경우처럼) 칸마다 하나씩 그대로 대응시켜 쌓는다.
 * 반면 칸 수보다 적게 나오면(대개 이름 하나) 그 담당이 "아직 안 채운 칸"을
 * 앞에서부터 순서대로 채우는 값으로 본다 — 이름이 길어 원래 칸(특히 맨
 * 오른쪽 칸)에 안 들어가고 다음 줄로 밀려난 경우다. 예전엔 이런 짧은 값
 * 줄을 무조건 0번 칸으로 착각해서, "금요기도" 표에서 맨 오른쪽 칸(10/2)
 * 담당자 이름이 밀려 나오면 엉뚱하게 맨 왼쪽 칸(9/11) 이름과 줄바꿈으로
 * 겹쳐 붙어버렸다(실제 사례로 확인) — 이제는 그 담당의 앞 칸들이 이미
 * 몇 개나 채워졌는지 세어서, 그다음 빈 칸에 넣는다. */
function collectDutyRows(lines, startIdx, endIdx, dutyOrder, columnCount) {
  const marks = [];
  for (let i = startIdx; i < endIdx; i++) {
    const cols = splitPillar(lines[i].trim());
    const name = cols[0].replace(/\s+/g, '');
    const pos = dutyOrder.indexOf(name);
    if (pos === marks.length) marks.push({ idx: i, ownVals: cols.slice(1) });
  }
  const perDuty = dutyOrder.map(() => Array.from({ length: columnCount }, () => []));
  if (!marks.length) return perDuty.map((cols) => cols.map(() => ''));
  const nextSlot = dutyOrder.map(() => 0);
  const fill = (d, vals) => {
    if (vals.length === columnCount) {
      vals.forEach((v, c) => {
        if (v) perDuty[d][c].push(v);
      });
      return;
    }
    for (const v of vals) {
      if (nextSlot[d] >= columnCount) break;
      if (v) perDuty[d][nextSlot[d]].push(v);
      nextSlot[d]++;
    }
  };
  for (let d = 0; d < marks.length; d++) {
    fill(d, marks[d].ownVals);
    const nextIdx = d + 1 < marks.length ? marks[d + 1].idx : endIdx;
    const nextOwnEmpty = d + 1 < marks.length ? !marks[d + 1].ownVals.some(Boolean) : false;
    for (let i = marks[d].idx + 1; i < nextIdx; i++) {
      const t = lines[i].trim();
      if (!t) continue;
      const vals = splitPillar(t);
      // 다음 담당 라벨 줄에 값이 없으면(라벨이 두 줄짜리 칸 가운데 찍혀 값 줄이
      // 라벨 위아래로 갈린 경우) 그 사이 줄은 다음 담당 것 — 단, 칸 수보다
      // 짧은 줄인데 지금 담당에 아직 빈 칸이 남아 있으면 지금 담당의 마지막
      // 칸이 밀려 내려온 것이다(2026-09-06 주일 기도 "권국환"이 9/27 칸인데
      // 헌금 담당으로 잘못 붙던 실제 사례).
      const owner =
        nextOwnEmpty && (vals.length === columnCount || nextSlot[d] >= columnCount) ? d + 1 : d;
      fill(Math.min(owner, dutyOrder.length - 1), vals);
    }
  }
  return perDuty.map((cols) => cols.map((vs) => vs.join('\n')));
}

/** 3면 아래 — 예배위원 안내(주일/금요기도 로테이션 표) */
function extractDuty(lines) {
  const secStart = lines.findIndex((l) => /예배위원\s*안내/.test(l));
  if (secStart < 0) return [];
  const DUTY_ORDER = ['기도', '헌금', '안내', '친교'];
  const sectionEnd = (() => {
    const idx = lines.findIndex((l, i) => i > secStart && /설교\s*메모|나눔\s*질문/.test(l));
    return idx >= 0 ? idx : lines.length;
  })();
  const findHeader = (word, from) =>
    lines.findIndex((l, i) => {
      if (i <= from || i >= sectionEnd) return false;
      const cols = splitPillar(l.trim());
      return cols[0].replace(/\s+/g, '') === word && cols.length > 1 && /\d/.test(cols[1]);
    });
  const sundayHdr = findHeader('주일', secStart);
  const fridayHdr = findHeader('금요', secStart);

  const buildTable = (hdrIdx, endIdx, title) => {
    if (hdrIdx < 0) return null;
    const columns = splitPillar(lines[hdrIdx].trim()).slice(1);
    const values = collectDutyRows(lines, hdrIdx + 1, endIdx, DUTY_ORDER, columns.length);
    const rows = DUTY_ORDER.map((name, d) => ({
      label: name,
      values: values[d],
    })).filter((r) => r.values.some(Boolean));
    return rows.length ? { title, columns, rows } : null;
  };

  const tables = [];
  const sundayEnd = fridayHdr >= 0 ? fridayHdr : sectionEnd;
  const sunday = buildTable(sundayHdr, sundayEnd, '주일');
  if (sunday) tables.push(sunday);
  const friday = buildTable(fridayHdr, sectionEnd, '금요기도');
  if (friday) tables.push(friday);
  return tables;
}

/** 4면 — 섬기는 사람들 */
// 새벽예배·금요성령집회 표와 같은 줄에 섞여 들어오는 잡음(아래 extractStaff
// 주석 참고) — 담당 이름으로 이어붙이면 안 되는 줄들.
const STAFF_NOISE = /^(새벽예배|금요성령집회)$/;

/** 같은 면의 새벽예배 표에서 흘러들어온 줄인가 — 이름으로 이어붙이면 안 된다 */
function looksLikeDawnTableCell(t) {
  return (
    STAFF_NOISE.test(t) ||
    /^[월화수목금토일]\s*\(\s*\d{1,2}\s*일\s*\)/.test(t) ||
    /^[가-힣]+\s*\d{1,3}\s*장/.test(t) ||
    /생명의\s*삶|강해/.test(t)
  );
}

function extractStaff(lines) {
  const start = lines.findIndex((l) => /섬기는\s*사람들/.test(l));
  if (start < 0) return [];
  const ROLES = ['담임목사', '원로목사', '협동목사', '부목사', '교역자', '시무장로', '시무안수집사', '안수집사'];
  const staff = [];
  let cur = null;
  for (let i = start + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (/온라인\s*바로가기|📍/.test(t)) break;
    const cols = splitPillar(t);
    // 이 표가 "새벽예배" 표와 같은 면에 나란히 배치돼(pdftohtml이 반쪽
    // 페이지를 통째로 한 칸으로 봄) 줄이 섞여 나올 수 있다 — 첫 칸만 이
    // 표 내용으로 보고, ¶ 뒤에 붙은 나머지 칸은 다른 표 내용일 수 있어
    // 무시한다.
    // 이어지는 이름 줄은 이름 칸에 맞춰 들여 찍혀서 첫 칸이 비어 나온다
    // (시무안수집사의 영문 이름 "Mike Kim, Stephanie Lee, Toni Cheng"이 그래서
    // 통째로 빠졌다). 첫 칸이 비었으면 그다음 칸을 본다.
    const first = (cols[0] ?? '').trim() || (cols.find((c) => c.trim()) ?? '').trim();
    if (!first) continue;
    const stripped = first.replace(/\s+/g, '');
    // 예전: "역할"과 "이름"이 서로 다른 칸(¶)에 떨어져 있었다.
    // 2026-09-06부터: 한 칸에 "역할 :이름"으로 붙어 나온다.
    let role = ROLES.find((r) => stripped === r);
    let names;
    if (role) {
      names = cols.slice(1).join(' ');
    } else {
      role = ROLES.find((r) => stripped.startsWith(r) && stripped[r.length] === ':');
      if (role) names = stripped.slice(role.length + 1);
    }
    if (role) {
      cur = { role, names: names ?? '' };
      staff.push(cur);
    } else if (cur && !looksLikeDawnTableCell(first)) {
      cur.names = `${cur.names} ${first}`.trim();
    }
  }
  const out = staff.map((s) => ({ role: s.role, names: s.names.replace(/\s*,\s*/g, ', ').trim() }));
  for (const s of out) console.log(`   · ${s.role}: ${s.names}`);
  return out;
}

/** 텍스트로 찾은 면들 중 특정 표식이 있는 면을 고른다 */
function findFaceByMarker(faces, test) {
  return faces.find((f) => f.some((l) => test.test(l))) ?? [];
}
function findOrderFace(faces) {
  let best = null;
  let bestCount = 0;
  for (const f of faces) {
    const count = ORDER_LABELS.filter((l) => f.some((line) => line.trim().startsWith(l))).length;
    if (count > bestCount) {
      bestCount = count;
      best = f;
    }
  }
  return bestCount >= 3 ? best : [];
}

let noteLines = [];
let shareQuestions = [];
let orderOfWorship = [];
let sermonInfo = null;
let serviceHeading = null;
let notices = [];
let familyNews = [];
let offering = null;
// 헌금 표 검산 결과 — 어긋나면 사역자 화면에 띄우고 알림도 보낸다
let offeringWarning = null;
let offeringCheck = null;
let duty = [];
let staff = [];
let dawnReadings = [];
// 그 주 새벽예배를 쉴 때 표 아래 한 줄로 보여 줄 안내("안식주간(…)")
let dawnNote = '';
// 안식 주간 — 새벽예배와 금요성령집회를 그 주 통째로 쉰다.
// 앱이 "금요성령집회 금(25일)"을 본문만 빈 채로 보여 주면 집회는 있는 것처럼
// 읽히므로, 쉬는 주인지를 따로 남겨 둔다.
let restWeekFlag = false;
let fridayReading = null;
let hymns = [];
let scriptures = [];
try {
  const faces = buildFaces();
  noteLines = extractNoteLines(faces);
  shareQuestions = extractShareQuestions(faces);

  let orderFace = [];
  let noticesFace = [];
  try {
    orderFace = findOrderFace(faces);
    const r = extractOrderAndSermon(orderFace);
    orderOfWorship = r.order;
    sermonInfo = r.sermon;
    serviceHeading = r.serviceHeading;
    if (orderOfWorship.length) console.log(`[주보] 예배 순서 ${orderOfWorship.length}개 항목 추출`);
    else trouble('예배 순서를 못 읽었습니다', '주보 서식이 바뀌었을 수 있습니다');
    if (serviceHeading) console.log(`[주보] 예배 안내 줄 추출: ${serviceHeading}`);
    // "새벽예배" 표는 주보마다 실리는 면이 다르다 — 예배 순서와 같은 면일
    // 때도 있고(2026-09-13), 사역캘린더·섬기는 사람들과 같은 면일 때도
    // 있다(2026-09-06). "새벽예배" 글자가 있는 면을 먼저 보되, 그 면에서
    // 표를 못 읽으면 다른 면도 차례로 본다 — 어느 면인지 맞히려 들지 않고
    // 실제로 표가 읽히는 면을 쓴다(면을 잘못 골라 표가 통째로 빠지는 일이
    // 있었다).
    const dawnCandidates = [
      findFaceByMarker(faces, /새벽예배/),
      orderFace,
      ...faces,
    ].filter((f) => f.length);
    let dr = { dawn: [], friday: null, note: '' };
    for (const face of dawnCandidates) {
      const got = extractDawnReadings(face);
      if (got.dawn.length) {
        dr = got;
        break;
      }
    }
    // 주보에 책 이름이 한 글자 틀리게 찍히는 일이 있어(예례미야) 보여줄 때 바로잡는다
    const bibleForNames = await loadBible().catch(() => null);
    // 요일 이름은 달력대로 바로잡아 내보낸다 — 주보에 잘못 찍힌 날짜(9월 31일
    // 같은 없는 날)를 앱이 그대로 보여주면 교인들이 불안해하신다.
    dawnReadings = dr.dawn.map((d) => ({
      ...d,
      day: fixDayLabel(d.day),
      passage: fixPassageBookName(d.passage, bibleForNames),
    }));
    dawnNote = dr.note ?? '';
    // 안식 주간은 주보 표 아래 안내로도, 새벽예배 게시판 글 제목으로도
    // 알 수 있다("… 는 안식주간입니다."). 주보가 그림이 되어도 게시판만
    // 있으면 쉬는 주를 안다.
    if (morningRestWeek && !dawnNote) dawnNote = '안식주간';
    restWeekFlag = hasRestNotice(dawnNote) || morningRestWeek;
    fridayReading = dr.friday
      ? {
          ...dr.friday,
          day: fixDayLabel(dr.friday.day),
          passage: fixPassageBookName(dr.friday.passage, bibleForNames),
        }
      : null;
    // 등록 쪽이 더 많은 날을 읽었으면 그걸 쓴다 — 같은 표를 두 군데서 읽는데,
    // 책 이름과 장이 두 줄로 나뉜 주보는 등록 쪽만 제대로 이어 붙인다.
    if (dawnFromVerses.length > dawnReadings.length) {
      console.log(
        `[주보] 새벽예배 표: 화면용 ${dawnReadings.length}일 → 등록 결과 ${dawnFromVerses.length}일로 맞춥니다`,
      );
      dawnReadings = dawnFromVerses.map((d) => ({
        ...d,
        day: fixDayLabel(d.day),
        passage: fixPassageBookName(d.passage, bibleForNames),
      }));
      // 금요집회 본문도 등록 쪽이 더 자세하다("베드로전서" → "베드로전서 강해")
      if (dawnFridayFromVerses) {
        fridayReading = {
          day: fixDayLabel(dawnFridayFromVerses.day),
          passage: fixPassageBookName(dawnFridayFromVerses.passage, bibleForNames),
        };
      }
    }
    if (dawnReadings.length) {
      console.log(`[주보] 새벽예배 본문 ${dawnReadings.length}일 추출`);
      if (dawnNote) console.log(`   · 표 아래 안내: ${dawnNote}`);
      for (const d of dawnReadings) console.log(`   · ${d.day}: ${d.passage || '(본문 없음)'}`);
      if (fridayReading) console.log(`   · 금요집회 ${fridayReading.day}: ${fridayReading.passage}`);
    } else {
      console.log('[주보] 새벽예배 표를 읽지 못했습니다 — 어느 면에서도 못 찾음');
    }
  } catch (e) {
    trouble('예배 순서 읽기', e.message);
  }
  try {
    // 소식 칸을 "번호. [제목]" 줄이 두 개 이상인 면으로 찾고 있었다.
    // 2026-12-20 주보가 번호 없이 "[환영] …", "[오늘 모임 및 행사] …"로
    // 적어 오자 어느 면도 걸리지 않아 소식이 통째로 비었다. 칸 머리의
    // "교회 소식" 글자를 먼저 믿고, 그게 없을 때만 예전 규칙으로 찾는다.
    const notOrder = faces.filter((f) => f !== orderFace);
    const headHit = notOrder.find((f) => f.slice(0, 4).some((l) => /^교회\s*소식$/.test(l.trim())));
    const numHit = notOrder.find(
      (f) => f.filter((l) => /^\d{1,2}\s*[.．]\s*\[/.test(l.trim())).length >= 2,
    );
    const tagHit = notOrder.find(
      (f) => f.filter((l) => /^\[[^\]]+\]/.test(l.trim())).length >= 2,
    );
    noticesFace = headHit ?? numHit ?? tagHit ?? [];
    console.log(
      `[주보] 소식 칸 찾기: ${headHit ? '"교회 소식" 머리글' : numHit ? '번호 매긴 줄' : tagHit ? '[제목] 줄' : '못 찾음'}`,
    );
    const nr = extractNotices(noticesFace);
    notices = nr.notices;
    familyNews = nr.familyNews;
    if (notices.length) console.log(`[주보] 교회 소식 ${notices.length}건 추출`);
    if (familyNews.length) console.log(`[주보] 교우 동정 ${familyNews.length}건 추출`);
  } catch (e) {
    trouble('교회 소식 읽기', e.message);
  }
  try {
    const hr = extractHymnsAndScriptures(faces, [orderFace, noticesFace]);
    hymns = hr.hymns;
    scriptures = await fillMissingKoreanScripture(hr.scriptures);
    if (hymns.length) console.log(`[주보] 찬송가 가사 ${hymns.length}곡 추출`);
    if (scriptures.length) console.log(`[주보] 성경 본문 ${scriptures.length}건 추출`);
  } catch (e) {
    trouble('찬송가·성경 본문 읽기', e.message);
  }
  try {
    const financeFace = findFaceByMarker(faces, /지난주일\s*헌금/);
    offering = applyOfferingFixes(extractOffering(financeFace), date);
    offeringCheck = checkOffering(offering);
    offeringWarning = offeringCheck?.message ?? null;
    if (offeringWarning) console.log(`  ! ${offeringWarning}`);
    duty = extractDuty(financeFace);
    if (offering) console.log('[주보] 지난주일 헌금 표 추출');
    else trouble('지난주일 헌금 표를 못 읽었습니다', '표 서식이 바뀌었을 수 있습니다');
    if (duty.length) console.log(`[주보] 예배위원 안내 ${duty.length}개 표 추출`);
    else trouble('예배위원 안내를 못 읽었습니다', '표 서식이 바뀌었을 수 있습니다');
  } catch (e) {
    trouble('헌금·예배위원 읽기', e.message);
  }
  try {
    const staffFace = findFaceByMarker(faces, /섬기는\s*사람들/);
    staff = extractStaff(staffFace);
    if (staff.length) console.log(`[주보] 섬기는 사람들 ${staff.length}건 추출`);
  } catch (e) {
    trouble('섬기는 사람들 읽기', e.message);
  }
} catch (e) {
  trouble('주보 읽기', e.message);
}

/**
 * 주보의 "교회 소식"을 news 컬렉션(소식 탭 · 공지)에도 반영한다.
 * 홈페이지의 별도 소식 게시판은 관리자가 깜빡 잊고 안 올리면 그대로 방치되지만,
 * 주보는 매주 반드시 새로 만들어지는 문서라 이쪽을 기준으로 삼으면 소식 탭도
 * 늘 최신을 유지한다. 주(週)마다 카드 한 장 — 주보 안의 번호 매긴 소식을
 * 그대로 옮겨 담는다. 문서 id를 주보 날짜로 고정해 재실행해도 덮어쓰기만 한다.
 */
async function syncNoticesToNews() {
  if (!notices.length) return;
  const col = db.collection('news');
  // 예전에 공지 하나당 문서를 따로 만들던 방식의 잔재가 있으면 정리하고 한 장으로 합친다
  const old = await col.where('bulletinDate', '==', date).get();
  const batch = db.batch();
  for (const d of old.docs) batch.delete(d.ref);
  const [yr, mo, d0] = date.split('-').map(Number);
  const body = notices.map((n, i) => `${i + 1}. ${n.title}\n${n.body}`).join('\n\n');
  batch.set(col.doc(`bulletin-${date}`), {
    category: 'notice',
    // 기존(홈페이지 게시판 스크레이핑) 방식이 쓰던 표기와 그대로 맞춘다 —
    // "교회 소식 · " 접두어가 있어야 소식 탭에서 배너 썸네일도 자동으로 붙는다.
    title: `교회 소식 · ${yr}년 ${mo}월 ${d0}일`,
    date,
    body,
    imageUrl: null,
    // 주보 전체가 아니라 이 소식만 보여주는 전용 화면으로 연결한다
    url: `/notices/${date}`,
    alert: false,
    bulletinDate: date,
  });
  await batch.commit();
  console.log(`[소식] 주보 교회소식 ${notices.length}건 → news 컬렉션 카드 1건으로 반영`);
}

const existing = await db.doc(`bulletins/${date}`).get();
if (existing.exists && existing.get('pdfHash') === pdfHash) {
  console.log(`완료: ${date} 주보는 이미 최신입니다 (변경 없음).`);
  // 추출 결과가 기존 값과 다르면(로직 개선 등) 이미지는 그대로 두고 텍스트만 갱신
  const patch = {};
  const patchIfChanged = (key, val) => {
    if (val == null) return;
    if (Array.isArray(val) && !val.length) return;
    if (JSON.stringify(existing.get(key) ?? null) !== JSON.stringify(val)) patch[key] = val;
  };
  patchIfChanged('noteLines', noteLines);
  patchIfChanged('shareQuestions', shareQuestions);
  patchIfChanged('order', orderOfWorship);
  patchIfChanged('sermon', sermonInfo);
  patchIfChanged('serviceHeading', serviceHeading);
  patchIfChanged('notices', notices);
  patchIfChanged('familyNews', familyNews);
  patchIfChanged('offering', offering);
  patchIfChanged('duty', duty);
  patchIfChanged('staff', staff);
  patchIfChanged('dawnReadings', dawnReadings);
  patchIfChanged('dawnNote', dawnNote);
  patchIfChanged('restWeek', restWeekFlag);
  patchIfChanged('fridayReading', fridayReading);
  patchIfChanged('hymns', hymns);
  patchIfChanged('scriptures', scriptures);
  if (Object.keys(patch).length) {
    await db.doc(`bulletins/${date}`).set(patch, { merge: true });
    console.log(`  → 텍스트 내용 갱신: ${Object.keys(patch).join(', ')}`);
  }
  await syncNoticesToNews();
  guardEmptySections(existingStatus);
  await writeStatus(false, '이미 최신 (변경 없음)');
  await recordSectionCounts();
  await notifyOfferingWarning();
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

const halves = [];
for (const f of sheetFiles) {
  const img = sharp(readFileSync(join(dir, f)));
  const { width, height } = await img.metadata();
  if (width > height * 1.15) {
    const half = Math.floor(width / 2);
    for (const left of [0, width - half]) {
      const crop = sharp(await img.clone().extract({ left, top: 0, width: half, height }).toBuffer());
      halves.push({ buf: await encode(crop), w: half, h: height });
    }
  } else {
    halves.push({ buf: await encode(img), w: width, h: height });
  }
}
// 접는 주보(가로 2장 = [4면|1면][2면|3면]) → 읽는 순서로 재배열
const ordered =
  sheetFiles.length === 2 && halves.length === 4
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
  noteLines,
  shareQuestions,
  order: orderOfWorship,
  sermon: sermonInfo,
  serviceHeading,
  notices,
  familyNews,
  offering,
  duty,
  staff,
  dawnReadings,
  dawnNote,
  restWeek: restWeekFlag,
  fridayReading,
  hymns,
  scriptures,
  updatedAt: FieldValue.serverTimestamp(),
});
await syncNoticesToNews();
guardEmptySections(existingStatus);
await writeStatus(true, `새 주보 ${ordered.length}면 등록`);
await recordSectionCounts();
await notifyOfferingWarning();
await notifyVerseFailures();
await notifyTroubles();
console.log(`완료: ${date} 주보 ${ordered.length}페이지 등록`);
