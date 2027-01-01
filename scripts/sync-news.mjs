/**
 * 교회 홈페이지(tvpc.church) → Firestore `events` 자동 동기화 (+ `news`의
 * "행사" 카드).
 *
 * GitHub Actions(.github/workflows/sync-news.yml)가 매일 실행한다.
 * - 일정: 워드프레스 일정(The Events Calendar) iCal/RSS
 * 여러 후보 주소를 순서대로 시도하고, 성공한 소스만 가져온다.
 * 홈페이지에서 가져온 문서는 id가 web- 으로 시작 → 관리자 화면에서 직접
 * 등록한 문서와 섞이지 않고, 재실행 시 같은 글은 덮어쓴다(중복 없음).
 *
 * "교회 소식"(공지)은 더 이상 여기서 홈페이지 게시판을 긁어오지 않는다 —
 * 관리자가 홈페이지에 따로 올리는 걸 깜빡하면 그대로 방치되는 문제가 있어,
 * 매주 반드시 새로 나오는 주보 쪽(scripts/sync-bulletin.mjs의
 * syncNoticesToNews)에서만 채운다. 이 스크립트는 예전 방식으로 긁어온
 * 옛 공지 문서만 정리한다.
 *
 * 로컬 실행:
 *   FIREBASE_SERVICE_ACCOUNT="$(cat serviceAccount.json)" node scripts/sync-news.mjs
 */
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { createHash } from 'node:crypto';
import { notifyAdmins } from './lib/notify.mjs';

const saRaw = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!saRaw) {
  console.error('FIREBASE_SERVICE_ACCOUNT 환경변수(서비스 계정 JSON)가 필요합니다.');
  process.exit(1);
}
initializeApp({ credential: cert(JSON.parse(saRaw)) });
const db = getFirestore();

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

// 게시판 본문(썸네일 이미지)이 회원에게만 보이는 경우를 위한 로그인 —
// 시크릿이 없으면 로그인 없이 공개 이미지만 쓴다.
const WEB_USER = process.env.TVPC_WEB_USER;
const WEB_PASS = process.env.TVPC_WEB_PASS;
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
let siteLoginTried = false;
async function ensureSiteLogin() {
  if (siteLoginTried || !WEB_USER || !WEB_PASS) return;
  siteLoginTried = true;
  try {
    await jfetch('https://tvpc.church/wp/wp-login.php');
    await jfetch('https://tvpc.church/wp/wp-login.php', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        log: WEB_USER,
        pwd: WEB_PASS,
        rememberme: 'forever',
        'wp-submit': 'Log In',
        redirect_to: 'https://tvpc.church/wp/',
        testcookie: '1',
      }).toString(),
    });
    const ok = [...jar.keys()].some((k) => k.startsWith('wordpress_logged_in'));
    console.log(ok ? '  ✓ 홈페이지 로그인 (썸네일용)' : '  ! 홈페이지 로그인 실패 — 공개 이미지만 사용');
  } catch {
    /* 로그인 실패해도 계속 */
  }
}

const MAX_EVENTS = Number(process.env.MAX_EVENTS || 120);
/** 소식 탭 "행사" 카드로 함께 노출할 일정 수 (반복 모임까지 다 올리면 소식이 넘침) */
const MAX_EVENT_NEWS = Number(process.env.MAX_EVENT_NEWS || 6);

async function tryFetch(url) {
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': UA, 'accept-language': 'ko,en', accept: '*/*' },
      redirect: 'follow',
    });
    const body = await res.text();
    console.log(`  ${res.ok ? '✓' : '✗'} ${url} → HTTP ${res.status}, ${body.length}B`);
    return res.ok ? body : null;
  } catch (e) {
    console.log(`  ✗ ${url} → ${e.message}`);
    return null;
  }
}

const unescape = (s) =>
  (s ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#0?38;/g, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&nbsp;/g, ' ')
    .trim();

/** iCal 날짜 문자열 → { date, allDay } (시간 없으면 정오) */
function icalDate(s) {
  const m = (s || '').match(/(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2}))?/);
  if (!m) return null;
  const [, y, mo, da, hh, mi] = m;
  // 끝에 Z가 붙은 값은 협정시(UTC)다 — 교회 현지 시각으로 옮겨야 "오후
  // 1:15"가 "오후 8:15"로 나오지 않는다. TZID가 붙은 값은 이미 현지
  // 시각이라 그대로 쓴다. (이 스크립트는 날짜·시간을 표시용으로만 쓰므로,
  // 현지 시각을 그대로 담은 Date를 만든다.)
  if (hh && /Z\s*$/.test(s)) {
    const utc = Date.UTC(Number(y), Number(mo) - 1, Number(da), Number(hh), Number(mi));
    const local = new Date(
      new Date(utc).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }),
    );
    return { date: local, allDay: false };
  }
  return {
    date: new Date(Number(y), Number(mo) - 1, Number(da), Number(hh ?? 12), Number(mi ?? 0)),
    allDay: !hh,
  };
}

const ICAL_DOW = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

/**
 * 반복 일정(RRULE) 전개 — WEEKLY/MONTHLY/YEARLY를 오늘~horizon 사이
 * 발생일로 펼친다 (교회 달력의 매주 모임·월례회 대응, 근사 구현).
 */
function expandRrule(rule, first, exdates, horizon) {
  const freq = rule.match(/FREQ=(\w+)/)?.[1];
  if (!freq || freq === 'DAILY') return [first];
  const interval = Number(rule.match(/INTERVAL=(\d+)/)?.[1] || 1);
  const until = icalDate(rule.match(/UNTIL=([\dTZ]+)/)?.[1])?.date;
  // BYDAY는 "SU"처럼 요일만 오기도 하고, "1SU"(첫째 주일) · "-1SU"(마지막
  // 주일)처럼 순서가 붙어 오기도 한다. 순서를 버리면 성찬주일(매월 첫 주일)이
  // 엉뚱한 날로 간다 — 2026-12-01(화)이 성찬주일로 올라간 게 그 때문이었다.
  const byday = (rule.match(/BYDAY=([^;]+)/)?.[1] || '')
    .split(',')
    .map((s) => s.trim().match(/^([+-]?\d+)?([A-Z]{2})$/))
    .map((m) => (m && ICAL_DOW[m[2]] !== undefined
      ? { ord: m[1] ? Number(m[1]) : 0, dow: ICAL_DOW[m[2]] }
      : null))
    .filter(Boolean);
  const bymonthday = (rule.match(/BYMONTHDAY=([^;]+)/)?.[1] || '')
    .split(',')
    .map((v) => Number(v.trim()))
    .filter((n) => Number.isFinite(n) && n !== 0);
  const bymonth = (rule.match(/BYMONTH=([^;]+)/)?.[1] || '')
    .split(',')
    .map((v) => Number(v.trim()) - 1)
    .filter((n) => n >= 0 && n <= 11);
  const days = byday.length ? byday.map((p) => p.dow) : [first.getDay()];
  // 그 달에서 이 날이 몇 번째 해당 요일인지(1,2,3…) / 끝에서 몇 번째인지(-1,-2…)
  const daysInMonth = (d) => new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  const weekOfMonth = (d) => Math.floor((d.getDate() - 1) / 7) + 1;
  const weekFromEnd = (d) => -(Math.floor((daysInMonth(d) - d.getDate()) / 7) + 1);
  const matchesByday = (d) =>
    byday.some(
      (p) =>
        p.dow === d.getDay() &&
        (p.ord === 0 || p.ord === weekOfMonth(d) || p.ord === weekFromEnd(d)),
    );
  const matchesMonthday = (d) =>
    bymonthday.some((n) => (n > 0 ? d.getDate() === n : d.getDate() === daysInMonth(d) + 1 + n));

  const out = [];
  const startScan = new Date(Math.max(first.getTime(), Date.now() - 86400e3));
  const end = until && until < horizon ? until : horizon;
  const weekMs = 7 * 86400e3;
  for (let t = startScan.getTime(); t <= end.getTime() && out.length < 40; t += 86400e3) {
    const d = new Date(t);
    d.setHours(first.getHours(), first.getMinutes(), 0, 0);
    let hit = false;
    if (freq === 'WEEKLY') {
      const weeks = Math.floor((t - first.getTime()) / weekMs);
      hit = days.includes(d.getDay()) && weeks % interval === 0;
    } else if (freq === 'MONTHLY') {
      const months =
        (d.getFullYear() - first.getFullYear()) * 12 + d.getMonth() - first.getMonth();
      hit =
        months % interval === 0 &&
        (byday.length
          ? matchesByday(d)
          : bymonthday.length
            ? matchesMonthday(d)
            : d.getDate() === first.getDate());
    } else if (freq === 'YEARLY') {
      const inMonth = bymonth.length ? bymonth.includes(d.getMonth()) : d.getMonth() === first.getMonth();
      hit =
        inMonth &&
        (byday.length
          ? matchesByday(d)
          : bymonthday.length
            ? matchesMonthday(d)
            : d.getDate() === first.getDate());
    }
    if (hit && !exdates.has(ymd(d))) out.push(d);
  }
  return out;
}

/** iCal VEVENT 파싱 (줄바꿈 접기 해제 + 반복 일정 전개) */
function parseIcal(ics) {
  const unfolded = ics.replace(/\r?\n[ \t]/g, '');
  const events = [];
  const horizon = new Date(Date.now() + 120 * 86400e3);
  const re = /BEGIN:VEVENT([\s\S]*?)END:VEVENT/g;
  let m;
  while ((m = re.exec(unfolded))) {
    const b = m[1];
    const get = (k) => b.match(new RegExp(`^${k}[^:\\n]*:(.*)$`, 'm'))?.[1]?.trim();
    const dt = get('DTSTART');
    const summary = unescape((get('SUMMARY') || '').replace(/\\,/g, ',').replace(/\\n/g, ' '));
    const location = unescape((get('LOCATION') || '').replace(/\\,/g, ',')).split(',')[0];
    const uid = get('UID') || summary + dt;
    const url = get('URL') || null;
    if (!dt || !summary) continue;
    const parsed = icalDate(dt);
    if (!parsed) continue;

    const exdates = new Set();
    for (const ex of b.match(/^EXDATE[^:\n]*:(.*)$/gm) || []) {
      for (const v of ex.split(':')[1].split(',')) {
        const e = icalDate(v);
        if (e) exdates.add(ymd(e.date));
      }
    }
    const rrule = get('RRULE');
    const starts = rrule ? expandRrule(rrule, parsed.date, exdates, horizon) : [parsed.date];
    for (const start of starts) {
      events.push({
        uid: `${uid}@${ymd(start)}`,
        summary,
        location,
        start,
        allDay: parsed.allDay,
        url,
      });
    }
  }
  return events;
}

// 달력 그리드의 "date_in_hover_block"에 쓰이는 요일 표기 → 요일 번호(일=0)
const HOVER_WEEKDAY = {
  주일: 0, 일요일: 0, 월요일: 1, 화요일: 2, 수요일: 3, 목요일: 4, 금요일: 5, 토요일: 6,
};

/**
 * 달력 페이지(Simple Calendar 플러그인) 그리드 파싱 — 날짜별 <ul class="events">
 * 블록에서 일정 제목·설명을 추출한다. 구글 캘린더 공개 ICS가 막혀 있어
 * 서버 렌더링된 이 그리드가 전체 일정의 소스다.
 *
 * 함정: "새가족반 모임"처럼 매주 같은 요일에만 하는 모임을, 관리자가 반복
 * 설정 대신 "8/2~8/30" 같은 긴 기간으로 등록해 두면, 이 플러그인은 그 기간의
 * 날마다(월~토도 포함) 그 일정을 나열한다 — 실제로는 그 요일에만 하는데도.
 * 다행히 호버 설명의 "주일 08/02 – 주일 08/30"처럼 시작·끝 요일 표기가 있어,
 * 둘이 같은 요일이면(=진짜 매주 모임을 기간으로만 등록한 경우) 그 요일로
 * weeklyDow를 표시해 두고, 실제로 다른 요일에 걸치는 여름 성경 학교 같은
 * 진짜 연속 행사("월요일 08/03 – 금요일 08/07")는 건드리지 않는다.
 */
function parseCalendarGrid(html) {
  const events = [];
  const re = /<ul class="events" aria-labelledby="[^"]*?(\d{8})">([\s\S]*?)<\/ul>/g;
  let m;
  while ((m = re.exec(html))) {
    const [, d8, block] = m;
    const start = new Date(
      Number(d8.slice(0, 4)),
      Number(d8.slice(4, 6)) - 1,
      Number(d8.slice(6, 8)),
      12,
      0,
    );
    for (const li of block.split(/<li[\s>]/).slice(1)) {
      // class 속성이 뒤에 오는 경우도 잡는다 — <span tabindex="0" ... class="title confirmed">
      const t = li.match(/<span[^>]*class="title[^"]*"[^>]*>([\s\S]*?)<\/span>/);
      if (!t) continue;
      const summary = unescape(t[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      if (!summary) continue;
      // 늦은 밤 일정이 다음 날까지 번지는 것 걷어내기 ─────────────────
      // 구글 캘린더의 "성찬주일"은 12:00 AM – 1:00 AM 짜리 한 시간 일정인데,
      // 달력 플러그인이 그걸 12/06~12/07 이틀에 걸쳐 그린다(multiday_first +
      // multiday_last). 그대로 받으면 일정 탭에 "12.06 일요일~12.07 월요일"로
      // 뜬다 — 12/07에는 아무것도 없는데.
      // 시간이 적힌(time_in_hover_block) 일정이 여러 날로 그려졌다면 그건 진짜
      // 며칠짜리가 아니라 자정을 넘긴 것뿐이므로 첫날만 남긴다. 안식주간·VBS
      // 처럼 진짜 며칠 가는 일정은 시간 표기가 없어 그대로 둔다.
      const hasHoverTime = li.includes('class="time_in_hover_block"');
      const spillover = /class="[^"]*multiday_(?:middle|last)/.test(li);
      if (hasHoverTime && spillover) {
        if (process.env.DEBUG_CALENDAR) {
          console.log(`  [달력] ${d8} ${summary} — 자정 넘긴 일정의 다음 날 조각, 건너뜀`);
        }
        continue;
      }

      const desc = li.match(/<div class="eventdesc">([\s\S]*?)<\/div>/);
      const detail = desc
        ? unescape(desc[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
        : '';
      // 서식을 살필 때 — 시간이 어떻게 찍혀 있는지 원본 그대로 남긴다
      if (process.env.DEBUG_CALENDAR) {
        console.log(`  [달력] ${d8} ${summary}\n      ${li.replace(/\s+/g, ' ').slice(0, 600)}`);
      }
      const tm = li.match(/class="event-time[^"]*"[^>]*>([^<]+)</);
      if (tm) {
        const hm = tm[1].match(/(\d{1,2}):(\d{2})/);
        if (hm) start.setHours(Number(hm[1]) + (/오후|PM/i.test(tm[1]) && Number(hm[1]) < 12 ? 12 : 0), Number(hm[2]));
      }
      let weeklyDow;
      const rangeText = li.match(/<div class="date_in_hover_block">([\s\S]*?)<\/div>/)?.[1];
      if (rangeText) {
        const dows = [...unescape(rangeText).matchAll(/주일|일요일|월요일|화요일|수요일|목요일|금요일|토요일/g)].map(
          (mm) => HOVER_WEEKDAY[mm[0]],
        );
        if (dows.length === 2 && dows[0] === dows[1]) weeklyDow = dows[0];
      }
      events.push({
        uid: `grid-${d8}-${summary}`,
        summary,
        location: '',
        start: new Date(start),
        allDay: !tm,
        url: null,
        detail,
        weeklyDow,
      });
    }
  }
  return events;
}

/** 달력 페이지에서 ICS 구독 링크 자동 발견 (구독 버튼·구글 캘린더 embed) */
function findIcsLinks(html) {
  const out = new Set();
  let m;
  const re =
    /["'](webcal:\/\/[^"']+|https?:\/\/[^"']+?(?:\.ics[^"']*|[?&](?:ical|outlook-ical)=1[^"']*))["']/gi;
  while ((m = re.exec(html))) {
    out.add(unescape(m[1]).replace(/^webcal:\/\//, 'https://'));
  }
  const g = /calendar\.google\.com\/calendar\/(?:embed|u\/\d+\/embed)\?[^"']*?src=([^&"']+)/gi;
  while ((m = g.exec(html))) {
    const id = encodeURIComponent(decodeURIComponent(m[1]));
    out.add(`https://calendar.google.com/calendar/ical/${id}/public/basic.ics`);
  }
  return [...out];
}

const KDAYS = ['일요일', '월요일', '화요일', '수요일', '목요일', '금요일', '토요일'];
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function timeLabel(d) {
  const h = d.getHours();
  const ampm = h < 12 ? '오전' : '오후';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${ampm} ${h12}:${pad(d.getMinutes())}`;
}

const hash = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12);

/** 글 페이지의 대표 이미지(og:image) — 카드 썸네일용. 실패해도 무시 */
const ogImageCache = new Map();
async function fetchOgImage(url) {
  if (!url || !url.includes('tvpc.church')) return null;
  if (ogImageCache.has(url)) return ogImageCache.get(url);
  let img = null;
  try {
    await ensureSiteLogin();
    const res = await jfetch(url);
    if (res.ok) {
      const html = await res.text();
      const m =
        html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/) ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/);
      let cand = m ? m[1] : null;
      // og:image가 없으면(주보 게시판 등) 본문 영역의 첫 이미지를 쓴다 —
      // 교회소식 배너처럼 글 머리에 넣는 그림이 카드 썸네일이 된다
      if (!cand) {
        const area = html.match(
          /class=["'][^"']*(?:content-view|kboard-content|document-content)[^"']*["'][\s\S]{0,20000}?<img[^>]+src=["']([^"']+)["']/,
        );
        cand = area ? area[1] : null;
      }
      if (!cand) {
        // 지연 로딩(data-src)·배경 이미지까지 포함해 업로드 이미지를 찾는다
        for (const m2 of html.matchAll(
          /<img[^>]+(?:data-src|src)=["']([^"']+)["']|background(?:-image)?\s*:\s*url\(["']?([^"')]+)["']?\)/g,
        )) {
          const s = m2[1] || m2[2] || '';
          if (s.includes('/wp-content/uploads/') && !/logo|icon|favicon|emoji|avatar/i.test(s)) {
            cand = s;
            break;
          }
        }
      }
      if (!cand) console.log(`    (썸네일 이미지 없음: ${url})`);
      if (cand) {
        img = unescape(cand).replace(/&amp;/g, '&');
        if (img.startsWith('/')) img = 'https://tvpc.church' + img;
        if (!/^https?:\/\//.test(img)) img = null;
      }
    }
  } catch {
    /* 썸네일은 없어도 됨 */
  }
  ogImageCache.set(url, img);
  return img;
}

// ── 1. 교회 소식 — 홈페이지 게시판(/wp/ko/anouncement/) ─────────
//
// 교회가 매주 여기에 글을 올린다. 한동안 주보 PDF에서 읽어 왔는데, 주보를
// 그림으로만 보여주기로 하면서 소식을 만드는 곳이 아예 없어졌다(12월 20일
// 이후 공지가 끊겼다). 다시 게시판에서 가져온다 — 주보는 건드리지 않는다.
//
// 게시판은 KBoard 플러그인이고 목록 칸은 이렇게 생겼다:
//   <td class="kboard-list-title"><a href="...?mod=document&#038;uid=1929">
//     <div class="kboard-default-cut-strings"> 2026년 12월 31일 </div></a>
//   <td class="kboard-list-date">2026.12.31</td>
const NOTICE_BOARD = 'https://tvpc.church/wp/ko/anouncement/';
/** 게시판에서 가져올 글 수 — 소식 탭이 넘치지 않게 */
const MAX_NOTICES = Number(process.env.MAX_NOTICES || 12);

/** "2026년 12월 31일" 또는 "2026.12.31" → 2026-12-31
 *  (글 제목에 "10얼 11일"처럼 오타가 있어도 읽는다) */
function noticeDate(title, listed) {
  const k = String(title).match(/(\d{4})\s*년\s*(\d{1,2})\s*[월얼워]\s*(\d{1,2})\s*일/);
  if (k) return `${k[1]}-${pad(Number(k[2]))}-${pad(Number(k[3]))}`;
  const d = String(listed).match(/(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/);
  if (d) return `${d[1]}-${pad(Number(d[2]))}-${pad(Number(d[3]))}`;
  return null;
}

function parseNoticeBoard(html) {
  const out = [];
  // 한 줄(<tr>)씩 끊어 제목·주소·작성일을 함께 읽는다
  for (const row of html.split(/<tr[\s>]/).slice(1)) {
    const a = row.match(
      /<td class="kboard-list-title">[\s\S]*?<a href="([^"]+)"[\s\S]*?<div class="kboard-default-cut-strings">([\s\S]*?)<\/div>/,
    );
    if (!a) continue;
    const href = unescape(a[1]);
    const title = unescape(a[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const listed = (row.match(/<td class="kboard-list-date">([^<]+)<\/td>/) ?? [])[1] ?? '';
    const date = noticeDate(title, listed);
    if (!date) continue;
    out.push({
      title,
      date,
      url: href.startsWith('http') ? href : `https://tvpc.church${href}`,
    });
  }
  return out;
}

console.log('[소식] 교회 소식 게시판:');
// 게시판은 한 쪽에 10건씩이다. 지난 소식 카드도 게시판 글로 이어 주려고
// 몇 쪽 더 읽는다 — 예전에 주보에서 만든 문서들은 본문이 비어 있다.
const NOTICE_PAGES = Number(process.env.NOTICE_PAGES || 5);
const boardHtml = await tryFetch(NOTICE_BOARD);
const notices = boardHtml ? parseNoticeBoard(boardHtml) : [];
if (boardHtml) {
  const seenNotice = new Set(notices.map((n) => n.date));
  for (let page = 2; page <= NOTICE_PAGES; page++) {
    const more = await tryFetch(`${NOTICE_BOARD}?pageid=${page}`);
    if (!more) break;
    const rows = parseNoticeBoard(more).filter((n) => !seenNotice.has(n.date));
    if (rows.length === 0) break;
    for (const r of rows) seenNotice.add(r.date);
    notices.push(...rows);
  }
}
if (!boardHtml) {
  console.log('  ✗ 게시판을 읽지 못했습니다 — 지난 소식은 그대로 둡니다.');
} else if (notices.length === 0) {
  console.log('  ✗ 글을 하나도 읽지 못했습니다 — 게시판 모양이 바뀌었을 수 있습니다.');
} else {
  // 새 글이 위에 오도록 날짜 내림차순으로 자른다
  notices.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  let added = 0;
  for (const [i, n] of notices.entries()) {
    // 예전에 주보에서 만든 같은 날짜 문서가 있으면 그것을 고쳐 쓴다 —
    // 같은 주가 두 번 보이지 않게, 그리고 비어 있던 본문 대신 게시판 글로
    // 열리게 한다. 글 제목의 날짜가 하루 어긋나게 적힌 주도 있어 앞뒤
    // 하루까지 같은 주로 본다.
    const near = [n.date];
    for (const d of [-1, 1]) {
      const t = new Date(`${n.date}T12:00:00Z`);
      t.setUTCDate(t.getUTCDate() + d);
      near.push(t.toISOString().slice(0, 10));
    }
    let ref = null;
    for (const d of near) {
      for (const id of [`bulletin-${d}`, `web-${d}`]) {
        const snap = await db.doc(`news/${id}`).get();
        if (snap.exists) { ref = snap.ref; break; }
      }
      if (ref) break;
    }
    // 새로 만드는 것은 최근 글까지만 — 지난 글은 이미 있는 카드만 고친다
    if (!ref) {
      if (i >= MAX_NOTICES) continue;
      ref = db.doc(`news/web-${n.date}`);
    }
    added++;
    await ref.set(
      {
        title: `교회 소식 · ${n.title}`,
        date: n.date,
        category: 'notice',
        url: n.url,
        source: 'board',
      },
      { merge: true },
    );
    console.log(`  ✓ ${n.date}  ${n.title}  → ${ref.id}`);
  }
  console.log(`[소식] 교회 소식 ${added}건 등록(게시판 글 ${notices.length}건)`);
}

// ── 2. 일정 ────────────────────────────────────────────────────
// 달력 페이지(/wp/ko/calendar/)의 "달력 구독" 링크가 전체 일정 피드 —
// 페이지에서 ICS 주소를 자동 발견하고, 알려진 소스와 함께 전부 병합한다.
console.log('[일정] 달력 페이지 수집:');
const calEvents = [];
// 같은 일정이 여러 소스에 있을 수 있어 날짜+제목으로 중복 제거
const seenKeys = new Map();
const addEvent = (e) => {
  const key = `${ymd(e.start)}|${e.summary}`;
  const prev = seenKeys.get(key);
  if (prev) {
    // 같은 일정이 달력 그리드와 구독 피드 양쪽에 있을 때가 많다. 그리드는
    // 시간 없이 "하루 종일"로 나오는 일정이 있고, 피드에는 시작 시각이 들어
    // 있다 — 시간이 있는 쪽으로 채워 준다(홈페이지 달력에 1:15 PM이라고
    // 적혀 있는데 앱에는 시간이 안 나오던 이유).
    if (prev.allDay && !e.allDay) {
      prev.start = e.start;
      prev.allDay = false;
    }
    if (!prev.location && e.location) prev.location = e.location;
    if (!prev.url && e.url) prev.url = e.url;
    if (!prev.detail && e.detail) prev.detail = e.detail;
    return false;
  }
  seenKeys.set(key, e);
  calEvents.push(e);
  return true;
};

// 1순위: 달력 페이지 그리드 (구글 캘린더가 서버 렌더링됨 — 전체 일정)
const icalSources = new Set([
  'https://tvpc.church/wp/events/?ical=1',
  'https://tvpc.church/wp/?post_type=tribe_events&ical=1',
]);
for (const page of ['https://tvpc.church/wp/ko/calendar/', 'https://tvpc.church/wp/calendar/']) {
  const html = await tryFetch(page);
  if (!html) continue;
  const gridEvents = parseCalendarGrid(html);
  let added = 0;
  for (const e of gridEvents) if (addEvent(e)) added++;
  console.log(`  → 달력 그리드에서 ${added}건 파싱`);
  for (const u of findIcsLinks(html)) icalSources.add(u);
  if (added > 0) break;
}

// 2순위: iCal 피드(행사 포스트·구독 링크) 병합
console.log('[일정] iCal 소스 수집:');
for (const url of icalSources) {
  const body = await tryFetch(url);
  if (!body) continue;
  if (!body.includes('BEGIN:VCALENDAR')) {
    console.log(`  → iCal 형식 아님. 앞부분: ${body.slice(0, 200).replace(/\s+/g, ' ')}`);
    continue;
  }
  let added = 0;
  for (const e of parseIcal(body)) if (addEvent(e)) added++;
  console.log(`  → ${url} 에서 ${added}건 병합`);
}

const now = new Date();
now.setHours(0, 0, 0, 0);
// 오늘 이후 일정만 — 지난 일정은 목록·달력에 남기지 않는다.
// weeklyDow가 있으면(매주 같은 요일 모임을 기간으로만 등록해 둔 경우)
// 그 요일이 아닌 날짜는 실제로 모이지 않는 날이므로 걸러낸다.
const upcoming = calEvents
  .filter((e) => e.start >= now && (e.weeklyDow == null || e.start.getDay() === e.weeklyDow))
  .sort((a, b) => a.start - b.start)
  .slice(0, MAX_EVENTS);

// ── 행사 페이지(The Events Calendar) 매칭 ─────────────────────
// 홈페이지 /wp/events/ 의 행사에는 포스터와 개별 페이지가 있다.
// 공개 REST에서 제목으로 매칭해 일정·행사 카드에 링크와 포스터를 붙인다.
const tribeMap = new Map();
const normTitle = (s) =>
  String(s).replace(/\([^)]*\)/g, '').replace(/[\s·.\-]/g, '').toLowerCase();
{
  const from = new Date(now);
  from.setDate(from.getDate() - 60);
  const body = await tryFetch(
    `https://tvpc.church/wp/wp-json/tribe/events/v1/events?per_page=50&start_date=${ymd(from)}`,
  );
  if (body) {
    try {
      for (const ev of JSON.parse(body).events ?? []) {
        const title = unescape(String(ev.title ?? '').replace(/<[^>]+>/g, '')).trim();
        if (!title) continue;
        const entry = {
          title,
          url: ev.url || null,
          image: (ev.image && (ev.image.sizes?.large?.url || ev.image.url)) || null,
          start: String(ev.start_date ?? '').slice(0, 10),
          end: String(ev.end_date ?? ev.start_date ?? '').slice(0, 10),
        };
        tribeMap.set(normTitle(title), entry);
        // 괄호 별칭도 색인 — "여름 성경 학교 (VBS)" ↔ 달력의 "VBS"
        for (const m of title.matchAll(/\(([^)]+)\)/g)) {
          const alias = normTitle(m[1]);
          if (alias && !tribeMap.has(alias)) tribeMap.set(alias, entry);
        }
      }
      console.log(`[행사] 행사 페이지(REST)에서 ${tribeMap.size}건 — 포스터·링크 매칭 준비`);
    } catch {
      console.log('[행사] REST 응답이 JSON이 아님 — 매칭 생략');
    }
  }
}
const tribeFor = (summary) => {
  const key = normTitle(summary);
  if (!key) return null;
  if (tribeMap.has(key)) return tribeMap.get(key);
  for (const [k, v] of tribeMap) if (k.includes(key) || key.includes(k)) return v;
  return null;
};

// 같은 행사 중복 제거 — 소스 달력에 같은 행사가 두 이름("여름 성경 학교
// (VBS)"와 "VBS")으로 있거나, 여러 날짜에 걸친 행사가 날마다 등장한다.
// 행사 페이지가 같으면 같은 행사로 보고, 같은 날에는 긴 제목 하나만 남긴다.
const dedupeKeyOf = (e) => tribeFor(e.summary)?.url ?? normTitle(e.summary);

/** 제목 두 개가 몇 글자 다른지 — 2를 넘으면 2에서 멈춘다(빨리 끝내려고) */
function titleDiff(a, b) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(
        prev[j] + 1,
        row[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    if (Math.min(...row) > 2) return 3;
    prev = row;
  }
  return prev[b.length];
}

/** byDay 를 날짜별로 묶어 [날짜, [[키, 일정], …]] 로 돌려준다 */
function groupByDay(map) {
  const out = new Map();
  for (const [k, e] of map) {
    const day = k.slice(0, k.indexOf('|'));
    const key = k.slice(k.indexOf('|') + 1);
    if (!out.has(day)) out.set(day, []);
    out.get(day).push([key, e]);
  }
  return out;
}
const byDay = new Map();
for (const e of upcoming) {
  const k = `${ymd(e.start)}|${dedupeKeyOf(e)}`;
  const cur = byDay.get(k);
  // 시간이 적힌 쪽을 우선하고, 둘 다 같으면 제목이 자세한 쪽을 남긴다
  const better =
    !cur ||
    (cur.allDay && !e.allDay) ||
    (cur.allDay === e.allDay && e.summary.length > cur.summary.length);
  if (better) byDay.set(k, e);
}
// 같은 날, 제목이 한 글자만 다른 일정은 같은 행사로 본다 — 홈페이지 달력과
// 행사 페이지가 "성탄 연합예배"/"성탄절 연합예배"처럼 한 글자 다르게 적어
// 두면 위 중복 제거가 서로 다른 행사로 보고 둘 다 올린다(2026-12-25 실측).
// 둘 다 올라가면 주보의 "사역 캘린더"가 칸을 하나 더 먹어서 뒤 일정이
// 밀려난다(그래서 12월 31일 송구영신예배가 안 보였다).
// 한 글자까지만 봐준다 — 두 글자까지 넓히면 같은 날 다른 모임끼리
// 엉겨 붙을 위험이 있다.
for (const [day, list] of groupByDay(byDay)) {
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const [ka, ea] = list[i];
      const [kb, eb] = list[j];
      if (!ea || !eb) continue;
      // 열쇠가 아니라 제목으로 견준다. 열쇠는 행사 페이지가 걸린 쪽만 주소라서
      // "성탄절 연합예배"(행사 페이지 있음)와 "성탄 연합예배"(달력에만 있음)처럼
      // 한쪽만 주소면 견줄 수가 없었다 — 2026-12-25 가 바로 그래서 두 번 올라갔다.
      if (titleDiff(normTitle(ea.summary), normTitle(eb.summary)) !== 1) continue;
      // 시간이 적힌 쪽을 남기고, 제목은 자세한 쪽(긴 쪽)을 쓴다
      const keep = eb.allDay && !ea.allDay ? ea : ea.allDay && !eb.allDay ? eb : ea;
      const drop = keep === ea ? eb : ea;
      const title = drop.summary.length > keep.summary.length ? drop.summary : keep.summary;
      keep.summary = title;
      byDay.delete(`${day}|${keep === ea ? kb : ka}`);
      list[keep === ea ? j : i] = [keep === ea ? kb : ka, null];
      console.log(`  · 같은 행사로 합침: "${ea.summary}" + "${eb.summary}" → "${title}" (${day})`);
    }
  }
}
const deduped = [...byDay.values()].sort((a, b) => a.start - b.start);

// 여러 날에 걸친 행사(예: 여름 성경 학교 8/3~8/7)는 소스 달력이 날짜
// 칸마다 한 번씩 나열해서, 위 중복 제거를 거쳐도 날마다 똑같은 카드가
// 남는다(요일마다 떨어져 반복되는 진짜 주간 모임과는 다름 — 그건 날짜가
// 하루 간격이 아니라 7일 간격이라 아래 로직에 안 걸린다). 같은 행사가
// 연속된 날짜로 이어지면 첫날 카드 하나로 합치고 날짜를 범위로 보여준다.
const runsByKey = new Map();
for (const e of deduped) {
  const k = dedupeKeyOf(e);
  if (!runsByKey.has(k)) runsByKey.set(k, []);
  runsByKey.get(k).push(e);
}
const ONE_DAY_MS = 86400e3;
const dayLabel = (d) => `${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${KDAYS[d.getDay()]}`;
const collapsed = [];
for (const list of runsByKey.values()) {
  list.sort((a, b) => a.start - b.start);
  let runStart = 0;
  for (let i = 1; i <= list.length; i++) {
    const prev = list[i - 1];
    const cur = list[i];
    const consecutive = cur && cur.start.getTime() - prev.start.getTime() === ONE_DAY_MS;
    if (consecutive) continue;
    const first = list[runStart];
    const last = list[i - 1];
    collapsed.push(
      last === first ? first : { ...first, rangeLabel: `${dayLabel(first.start)}~${dayLabel(last.start)}` },
    );
    runStart = i;
  }
}
collapsed.sort((a, b) => a.start - b.start);

let eventsWrote = 0;
const writtenEventIds = new Set();
for (const e of collapsed) {
  const d = e.start;
  writtenEventIds.add(`web-${hash(e.uid)}`);
  const tribe = tribeFor(e.summary);
  const url = e.url || tribe?.url || null;
  const imageUrl = tribe?.image ?? (await fetchOgImage(url));
  await db.doc(`events/web-${hash(e.uid)}`).set(
    {
      dateLabel: e.rangeLabel || dayLabel(d),
      title: e.summary,
      detail: [e.allDay ? null : timeLabel(d), e.location || null, e.detail || null]
        .filter(Boolean)
        .join(' · '),
      imageUrl,
      url,
      sortKey: ymd(d),
    },
    { merge: true },
  );
  console.log(`  ✓ ${ymd(d)}  ${e.summary}${imageUrl ? ' [포스터]' : ''}${url ? `\n      링크: ${url}` : ''}`);
  eventsWrote++;
}

// ── 소식 탭 "행사" 카드 — 홈페이지 행사 페이지(/wp/events/)의 행사만 ──
// 정기 일정(금요예배 등)은 달력에만 두고, 포스터가 있는 공식 행사만 카드로.
{
  const todayY = ymd(now);
  const seenUrls = new Set();
  const upcomingTribe = [...tribeMap.values()]
    .filter((t) => t.url && (t.end || t.start) >= todayY && !seenUrls.has(t.url) && seenUrls.add(t.url))
    .sort((a, b) => a.start.localeCompare(b.start))
    .slice(0, MAX_EVENT_NEWS);
  for (const t of upcomingTribe) {
    const id = `web-ev-${hash(t.url)}`;
    writtenEventIds.add(id);
    await db.doc(`news/${id}`).set(
      {
        title: t.title,
        category: 'event',
        date: t.start,
        url: t.url,
        imageUrl: t.image ?? null,
      },
      { merge: true },
    );
    console.log(`  ✓ 행사 카드: ${t.start}  ${t.title}`);
  }
}

// web- 일정 정리 — 지나갔거나 이번 동기화 결과에 없는 문서 삭제
// (홈페이지 피드가 원본이므로 매번 새로 쓰고, 옛 형식·취소된 일정을 남기지 않는다)
if (eventsWrote > 0) {
  const oldDocs = await db.collection('events').get();
  for (const snap of oldDocs.docs) {
    if (!snap.id.startsWith('web-')) continue;
    if (!writtenEventIds.has(snap.id)) {
      await snap.ref.delete();
      console.log(`  – 옛/지난 일정 삭제: ${snap.get('title')}`);
    }
  }
  // 소식 탭의 행사 카드도 같은 기준으로 정리
  const oldEvNews = await db.collection('news').get();
  for (const snap of oldEvNews.docs) {
    if (!snap.id.startsWith('web-ev-')) continue;
    if (!writtenEventIds.has(snap.id)) {
      await snap.ref.delete();
      console.log(`  – 옛 행사 카드 삭제: ${snap.get('title')}`);
    }
  }
}

// ── 요일이 이름에 박힌 일정 검산 ──────────────────────────────────────
// "성찬주일"이 화요일에, "금요예배"가 수요일에 올라가도 아무도 모른 채
// 넘어갔다(2026-12-01 성찬주일). 이름에 요일이 들어 있으면 그 요일에만
// 있어야 한다 — 어긋나면 관리자에게 알린다. 반복 규칙을 잘못 펼쳤거나
// 홈페이지 달력이 틀렸다는 신호다.
const WEEKDAY_IN_TITLE = [
  [/주일(?!학교)|일요일/, 0, '일요일'],
  [/월요(?:일|예배|모임|기도)/, 1, '월요일'],
  [/화요(?:일|예배|모임|기도)/, 2, '화요일'],
  [/수요(?:일|예배|모임|기도)/, 3, '수요일'],
  [/목요(?:일|예배|모임|기도)/, 4, '목요일'],
  [/금요(?:일|예배|모임|기도)/, 5, '금요일'],
  [/토요(?:일|예배|모임|기도)/, 6, '토요일'],
];
const KDAY_NAMES = ['일', '월', '화', '수', '목', '금', '토'];

async function checkEventWeekdays(list) {
  const bad = [];
  for (const e of list) {
    // 여러 날에 걸친 일정은 시작일만 보고 판단할 수 없으니 건너뛴다
    if (e.rangeLabel) continue;
    for (const [re, want, wantName] of WEEKDAY_IN_TITLE) {
      if (!re.test(e.summary)) continue;
      if (e.start.getDay() === want) continue;
      bad.push(
        `${ymd(e.start)}(${KDAY_NAMES[e.start.getDay()]}) ${e.summary} — ${wantName}이어야 합니다`,
      );
      break;
    }
  }
  for (const line of bad) console.log(`  ! 요일이 맞지 않는 일정: ${line}`);

  const ref = db.doc('syncStatus/events');
  let prev = [];
  try {
    prev = (await ref.get()).get('weekdayWarnings') ?? [];
  } catch {
    /* 못 읽으면 새 문제로 본다 */
  }
  await ref.set(
    {
      weekdayWarnings: bad,
      weekdayWarningsAt: bad.length ? new Date() : null,
      at: new Date(),
    },
    { merge: true },
  );
  if (bad.length === 0) return;
  // 소식 동기화는 하루에 여러 번 돈다 — 지난번과 똑같으면 알림은 건너뛴다
  if (prev.length === bad.length && prev.every((v, i) => v === bad[i])) {
    console.log('  (지난번과 같은 문제 — 알림은 다시 보내지 않습니다)');
    return;
  }
  await notifyAdmins(db, {
    what: '일정 요일',
    title: '일정의 요일이 맞지 않습니다',
    body:
      bad.length === 1
        ? bad[0]
        : `${bad[0]} 외 ${bad.length - 1}건 — 관리자 화면에서 확인해 주세요`,
    tag: 'event-weekday',
  });
}

await checkEventWeekdays(collapsed);

console.log(`완료: 일정 ${eventsWrote}건 동기화`);
if (eventsWrote === 0) {
  console.log('가져온 일정이 없습니다 — 위 탐색 로그에서 소스 상태를 확인하세요.');
}
process.exit(0);
