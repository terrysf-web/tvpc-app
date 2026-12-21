/**
 * 일회성 — 새벽예배 게시판(/wp/morningworship/)이 어떻게 생겼는지 본다.
 *
 * 주보가 그림으로 바뀌어도 새벽예배 본문은 이 게시판에서 가져올 수 있을지
 * 보려는 것이다. 아무것도 저장하지 않는다.
 */
import { chromium } from 'playwright';

const ORIGIN = 'https://tvpc.church';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const WEB_USER = process.env.TVPC_WEB_USER;
const WEB_PASS = process.env.TVPC_WEB_PASS;
if (!WEB_USER || !WEB_PASS) {
  console.log('로그인 시크릿이 없습니다.');
  process.exit(0);
}

const jar = new Map();
function storeCookies(res) {
  for (const line of res.headers.getSetCookie?.() ?? []) {
    const [kv] = line.split(';');
    const i = kv.indexOf('=');
    if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
  }
}
async function jfetch(url, depth = 0) {
  const res = await fetch(url, {
    redirect: 'manual',
    headers: {
      'user-agent': UA,
      'accept-language': 'ko,en',
      ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
    },
  });
  storeCookies(res);
  if ([301, 302, 303, 307, 308].includes(res.status) && depth < 6) {
    const loc = res.headers.get('location');
    return jfetch(new URL(loc, url).href, depth + 1);
  }
  return res;
}
const unescapeHtml = (s) =>
  String(s)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

// 로그인
{
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ userAgent: UA });
    const page = await ctx.newPage();
    await page.goto(`${ORIGIN}/wp/wp-login.php`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#user_login', { timeout: 20000 });
    await page.fill('#user_login', WEB_USER);
    await page.fill('#user_pass', WEB_PASS);
    await Promise.all([
      page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {}),
      page.click('#wp-submit'),
    ]);
    for (const c of await ctx.cookies()) jar.set(c.name, c.value);
  } finally {
    await browser.close();
  }
}
console.log(
  [...jar.keys()].some((k) => k.startsWith('wordpress_logged_in'))
    ? '✓ 로그인 성공'
    : '✗ 로그인 실패',
);

// 목록
import { listPosts, postText, parseMorningPost } from './lib/morning.mjs';
const listRes = await jfetch(`${ORIGIN}/wp/morningworship/`);
const listHtml = await listRes.text();
const posts = listPosts(listHtml);
console.log(`\n[목록] HTTP ${listRes.status} · 글 ${posts.length}개`);

for (const p of posts) {
  const url = p.href.startsWith('http')
    ? p.href
    : new URL(p.href, `${ORIGIN}/wp/morningworship/`).href;
  const r = await jfetch(url);
  const html = await r.text();
  const parsed = parseMorningPost(p.title, postText(html));
  console.log(`\n═══ ${p.title}`);
  if (parsed.restWeek) console.log('    (제목이 안식주간이라고 말합니다)');
  if (!parsed.days.length) console.log('    · 날짜 줄 없음');
  for (const d of parsed.days) {
    const what = d.rest
      ? '쉼'
      : `${d.book} ${d.chapter}장${d.hymnNo ? ` · 찬 ${d.hymnNo}장 ${d.hymnTitle}` : ''}`;
    console.log(
      `    ${d.date ?? '????-??-??'} (${d.dow})${d.dowMismatch ? ' ‼요일어긋남' : ''}  ${what}`,
    );
  }
}
