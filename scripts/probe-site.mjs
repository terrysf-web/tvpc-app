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

// 메뉴 링크 모으기
const r = await jfetch(`${ORIGIN}/wp/`);
const html = await r.text();
const seen = new Map();
for (const m of html.matchAll(/<a[^>]+href="(https?:\/\/tvpc\.church[^"]*)"[^>]*>([\s\S]*?)<\/a>/g)) {
  const href = m[1].split('#')[0];
  const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text || /^https?:\/\/tvpc\.church\/wp\/?$/.test(href)) continue;
  if (!seen.has(href)) seen.set(href, text);
}
console.log(`\n[홈] HTTP ${r.status} · 내부 링크 ${seen.size}개`);
for (const [href, text] of seen) console.log(`  ${text.slice(0, 30).padEnd(30)} ${href}`);

// WordPress 페이지 목록도 본다
const pr = await jfetch(`${ORIGIN}/wp/wp-json/wp/v2/pages?per_page=100&_fields=link,title`);
try {
  const pages = JSON.parse(await pr.text());
  console.log(`\n[페이지] ${pages.length}개`);
  for (const p of pages) console.log(`  ${String(p.title?.rendered ?? '').slice(0, 30).padEnd(30)} ${p.link}`);
} catch {
  console.log(`\n[페이지] 목록을 받지 못했습니다 (HTTP ${pr.status})`);
}
