/** 일회성 — 교회 홈페이지에 어떤 게시판·메뉴가 있는지 본다. 아무것도 저장하지 않는다. */
import { chromium } from 'playwright';
const ORIGIN = 'https://tvpc.church';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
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
    return jfetch(new URL(res.headers.get('location'), url).href, depth + 1);
  }
  return res;
}
{
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ userAgent: UA });
    const page = await ctx.newPage();
    await page.goto(`${ORIGIN}/wp/wp-login.php`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#user_login', { timeout: 20000 });
    await page.fill('#user_login', process.env.TVPC_WEB_USER);
    await page.fill('#user_pass', process.env.TVPC_WEB_PASS);
    await Promise.all([
      page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {}),
      page.click('#wp-submit'),
    ]);
    for (const c of await ctx.cookies()) jar.set(c.name, c.value);
  } finally {
    await browser.close();
  }
}
console.log('로그인:', [...jar.keys()].some((k) => k.startsWith('wordpress_logged_in')) ? '✓' : '✗');

// 주일예배 게시판 전부 읽어 보기
import { listPosts, postText } from './lib/morning.mjs';
import { parseSundayPost, parseHymn } from './lib/sunday.mjs';

const r = await jfetch(`${ORIGIN}/wp/sundayworship/`);
const posts = listPosts(await r.text());
console.log(`\n[주일예배] HTTP ${r.status} · 글 ${posts.length}개`);
for (const p of posts) {
  const url = p.href.startsWith('http')
    ? p.href
    : new URL(p.href, `${ORIGIN}/wp/sundayworship/`).href;
  const parsed = parseSundayPost(p.title, postText(await (await jfetch(url)).text()));
  console.log(`\n═══ ${p.title}`);
  console.log(`    날짜   ${parsed.date ?? '(못 읽음)'}`);
  console.log(`    성경   ${parsed.scripture || '(없음)'}`);
  console.log(`    설교   ${parsed.sermonTitle || '(없음)'}`);
  if (parsed.preacher) console.log(`    설교자 ${parsed.preacher}`);
  for (const h of parsed.hymns) {
    const x = parseHymn(h.text);
    console.log(`    찬송   ${h.part ? `${h.part}부 ` : ''}${x.no ? `${x.no}장 ` : ''}${x.title}`);
  }
  if (parsed.decision.length) console.log(`    결단   ${parsed.decision.join(' · ')}`);
  if (parsed.special.length) console.log(`    특송   ${parsed.special.join(' · ')}`);
  const extra = Object.keys(parsed.extra);
  if (extra.length) console.log(`    ‼모르는 라벨  ${extra.map((k) => `${k}: ${parsed.extra[k]}`).join(' | ')}`);
}
