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
const listRes = await jfetch(`${ORIGIN}/wp/morningworship/`);
const listHtml = await listRes.text();
console.log(`\n[목록] HTTP ${listRes.status}, ${listHtml.length}B`);

const posts = [];
for (const m of listHtml.matchAll(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
  const href = unescapeHtml(m[1]);
  const text = unescapeHtml(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  if (!/uid=\d+/.test(href) || /mod=(editor|remove)/.test(href)) continue;
  if (!text) continue;
  const uid = Number(href.match(/uid=(\d+)/)[1]);
  if (!posts.some((p) => p.uid === uid)) posts.push({ uid, href, text });
}
posts.sort((a, b) => b.uid - a.uid);
console.log(`[목록] 글 ${posts.length}개 — 최근 8개:`);
for (const p of posts.slice(0, 8)) console.log(`  uid=${p.uid}  ${p.text}`);

// 최근 글 2개의 본문
for (const p of posts.slice(0, 2)) {
  const url = p.href.startsWith('http') ? p.href : new URL(p.href, `${ORIGIN}/wp/morningworship/`).href;
  console.log(`\n═══ uid=${p.uid} · ${p.text}\n${url}`);
  const r = await jfetch(url);
  const html = await r.text();
  console.log(`[글] HTTP ${r.status}, ${html.length}B`);
  // 본문 영역 후보를 몇 가지로 잘라 본다
  for (const [name, re] of [
    ['kboard-document-content', /<div[^>]*class="[^"]*kboard-document-content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/],
    ['entry-content', /<div[^>]*class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/],
  ]) {
    const hit = html.match(re);
    if (!hit) {
      console.log(`  (${name} 없음)`);
      continue;
    }
    const txt = unescapeHtml(
      hit[1].replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, ''),
    );
    console.log(`  ── ${name} ──`);
    for (const l of txt.split('\n').map((s) => s.trim()).filter(Boolean)) console.log(`     ${l}`);
  }
}
