/**
 * 새벽예배 게시판(/wp/morningworship/) 읽기.
 *
 * 왜 따로 만드는가 — 지금까지 새벽예배 본문은 주보 PDF 안의 표에서 꺼내
 * 왔다. 주보가 그림으로 바뀌면 그 표는 사진이 되어 한 글자도 못 꺼낸다.
 * 그런데 교회가 같은 내용을 이 게시판에 글로 올린다. 글은 글자라서
 * 좌표를 되짚을 일도, 서식이 바뀌어 칸이 섞일 일도 없다.
 *
 * 글 한 편이 한 주다. 제목이 그 주를 말하고("2026년 12월 넷째주(29~2027년
 * 1월 2일) …", "… 는 안식주간입니다."), 본문은 하루 한 줄이다.
 *
 *   29일(화) - 에스겔 9장 / 280장 천부여 의지 없어서
 *   2027년 1월 1일(금) - 새벽기도 없음
 *
 * 날짜가 달을 넘어가면 그 줄만 "2027년 1월 1일"처럼 길게 적는다.
 */

const KDOW = ['일', '월', '화', '수', '목', '금', '토'];

export const unescapeHtml = (s) =>
  String(s)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

/**
 * 글 본문을 글자로 꺼낸다.
 *
 * <head> 안 og:description 에 본문이 통째로 들어 있다 — 다만 줄바꿈이
 * 없어서 "…없어서30일(수)"처럼 붙는다. 날짜 줄로 끊어 읽으므로 상관없고,
 * 오히려 본문 영역의 <div> 중첩을 따라가는 것보다 덜 깨진다.
 * 메타가 없거나 잘린 글을 만나면 본문 영역에서 다시 꺼낸다.
 */
export function postText(html) {
  const meta =
    html.match(/<meta property="og:description" content="([^"]*)"/)?.[1] ??
    html.match(/<meta name="description" content="([^"]*)"/)?.[1] ??
    '';
  const view = html.match(/<div[^>]*class="content-view"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/)?.[1];
  const fromView = view
    ? unescapeHtml(
        view
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<\/p>/gi, '\n')
          .replace(/<[^>]+>/g, ''),
      )
    : '';
  // 둘 다 있으면 긴 쪽 — 메타는 길이 제한에 걸려 잘릴 수 있다
  const m = unescapeHtml(meta);
  return fromView.length > m.length ? fromView : m;
}

/**
 * 제목에서 그 주의 기준 연·월을 집는다.
 *
 * 앞머리의 "2026년 12월"이 늘 맞지는 않는다 — 달 끝자락 주는 11월 글인데
 * 날짜는 12월이다("2026년 11월 다섯째주(12월 1일~5일)"). 괄호 안이 달을
 * 먼저 말하면 그쪽이 그 주의 시작이다. 괄호가 날짜부터 시작하면
 * ("…넷째주(29~2027년 1월 2일)") 앞머리 달이 맞다.
 */
export function weekContext(title) {
  const m = String(title).match(/(\d{4})년\s*(\d{1,2})월/);
  if (!m) return null;
  let year = Number(m[1]);
  let month = Number(m[2]);
  const paren = String(title).match(/\(([^)]*)\)/)?.[1] ?? '';
  const head = paren.match(/^\s*(?:(\d{4})년\s*)?(\d{1,2})월/);
  if (head) {
    const pm = Number(head[2]);
    // 괄호 안 달이 앞머리 달보다 작으면 해가 넘어간 것이다 (12월 글의 1월 주)
    if (head[1]) year = Number(head[1]);
    else if (pm < month) year += 1;
    month = pm;
  }
  return { year, month };
}

/** 제목만으로 그 주 전체가 안식주간인지 ("… 는 안식주간입니다.") */
export const titleSaysRest = (title) => /안식\s*주간/.test(String(title));

const pad = (n) => String(n).padStart(2, '0');
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

/**
 * 글 한 편 → 날짜별 본문.
 *
 * 돌려주는 것: { restWeek, days: [{ date, dow, rest, passage, book, chapter,
 * hymnNo, hymnTitle, raw, dowMismatch }] }
 *
 * dowMismatch — 글에 적힌 요일과 달력이 어긋나는 날. 날짜를 잘못 계산했거나
 * 글에 오타가 있다는 뜻이라, 그대로 등록하지 않고 불러낸 쪽에서 가린다.
 */
export function parseMorningPost(title, text) {
  const ctx = weekContext(title);
  const out = { restWeek: titleSaysRest(title), days: [], restDates: [] };
  if (!ctx) return out;

  // 안식주간 글은 본문에 날짜 줄이 없고 제목만 말한다
  // ("2026년 12월 셋째주(22~26일)는 안식주간입니다.") — 제목 괄호에서
  // 그 주 날짜를 뽑아 둔다. 그래야 주보 없이도 쉬는 주를 알 수 있다.
  if (out.restWeek) {
    const r = String(title).match(/\((?:\d{4}년\s*)?(?:\d{1,2}월\s*)?(\d{1,2})\s*[~∼\-–]\s*(?:\d{1,2}월\s*)?(\d{1,2})\s*일/);
    if (r) {
      const a = Number(r[1]);
      const b = Number(r[2]);
      let { year, month } = ctx;
      for (let d = a; d <= b && d - a < 14; d++) {
        const dt = new Date(Date.UTC(year, month - 1, d));
        if (dt.getUTCMonth() === month - 1 && dt.getUTCDate() === d) {
          out.restDates.push(ymd(year, month, d));
        }
      }
    }
  }

  const RE = /(?:(\d{4})년\s*)?(?:(\d{1,2})월\s*)?(\d{1,2})일\s*\(\s*([월화수목금토일])\s*\)/g;
  const hits = [...String(text).matchAll(RE)];
  let year = ctx.year;
  let month = ctx.month;
  let prevDom = 0;

  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    const [, gy, gm, gd, dow] = h;
    const dom = Number(gd);
    if (gy) year = Number(gy);
    if (gm) month = Number(gm);
    // 연·월을 안 적고 날짜만 작아지면 달이 넘어간 것이다 (31일 → 1일)
    if (!gy && !gm && dom < prevDom) {
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
    }
    prevDom = dom;

    const rest = String(text)
      .slice(h.index + h[0].length, i + 1 < hits.length ? hits[i + 1].index : undefined)
      .replace(/^\s*[-–—:]\s*/, '')
      .replace(/\s+/g, ' ')
      .trim();

    const d = new Date(Date.UTC(year, month - 1, dom));
    const realDow = KDOW[d.getUTCDay()];
    const sane = d.getUTCMonth() === month - 1 && d.getUTCDate() === dom;

    const day = {
      date: sane ? ymd(year, month, dom) : null,
      dow,
      dowMismatch: sane ? realDow !== dow : true,
      raw: rest,
      rest: false,
      passage: '',
      book: '',
      chapter: 0,
      hymnNo: 0,
      hymnTitle: '',
    };

    if (!rest || /새벽\s*기도[^\uAC00-\uD7A3]*없|예배[^\uAC00-\uD7A3]*없|안식/.test(rest)) {
      day.rest = true;
      out.days.push(day);
      continue;
    }

    // "에스겔 9장 / 280장 천부여 의지 없어서" — 앞이 본문, 뒤가 찬송
    const slash = rest.indexOf('/');
    const left = (slash >= 0 ? rest.slice(0, slash) : rest).trim();
    const right = slash >= 0 ? rest.slice(slash + 1).trim() : '';

    day.passage = left;
    const bc = left.match(/^(.+?)\s*(\d{1,3})\s*장/);
    if (bc) {
      day.book = bc[1].trim();
      day.chapter = Number(bc[2]);
    }
    const hy = right.match(/^(\d{1,3})\s*장\s*(.*)$/);
    if (hy) {
      day.hymnNo = Number(hy[1]);
      day.hymnTitle = hy[2].trim();
    } else if (right) {
      day.hymnTitle = right;
    }
    out.days.push(day);
  }
  return out;
}

/** 글 목록에서 (uid 내림차순) 글들을 뽑는다 */
export function listPosts(listHtml) {
  const posts = [];
  for (const m of listHtml.matchAll(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const href = unescapeHtml(m[1]);
    const text = unescapeHtml(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (!/uid=\d+/.test(href) || /mod=(editor|remove)/.test(href) || !text) continue;
    const uid = Number(href.match(/uid=(\d+)/)[1]);
    if (!posts.some((p) => p.uid === uid)) posts.push({ uid, href, title: text });
  }
  return posts.sort((a, b) => b.uid - a.uid);
}
