/**
 * 주보 DOCX 읽기 — Google 문서에서 Word(.docx)로 내보낸 주보에서
 * 제목·문단·목록·표를 구조 그대로 꺼낸다.
 *
 * 왜 PDF 대신 이것인가 — PDF에는 "글자와 좌표"만 있다. 1단인지 2단인지,
 * 어디가 제목인지, 어디가 표의 칸인지를 좌표로 되짚어 맞혀야 한다. 상자를
 * 조금만 옮겨도 두 칸이 한 줄로 붙는다(2026-12-20 주보에서 "교회 소식"과
 * "지난주일 헌금"이 한 줄로 붙었고, 안식주간 안내가 교회 주소 줄 끝에
 * 붙었다). DOCX에는 문단·제목·목록·표가 그 자체로 들어 있어 되짚을 일이 없다.
 *
 * 바깥 라이브러리를 쓰지 않는다 — unzip 과 Node 기본 기능만 쓴다(pptx.mjs 와 같다).
 */
import { execFileSync } from 'node:child_process';

const xmlDecode = (s) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');

/** 압축 파일 안의 한 항목을 글자로 꺼낸다 */
function entry(file, name) {
  return execFileSync('unzip', ['-p', file, name], { maxBuffer: 64 * 1024 * 1024 }).toString('utf8');
}

/**
 * 여는 태그 위치에서 짝이 맞는 닫는 태그 끝 위치를 찾는다.
 * 같은 이름의 태그가 안에 또 들어 있어도(표 안의 표) 깊이를 세어 넘어간다.
 */
function matchEnd(s, name, from) {
  const open = new RegExp(`<${name}(?:\\s[^>]*)?>`, 'g');
  const close = new RegExp(`</${name}>`, 'g');
  let depth = 0;
  let i = from;
  for (;;) {
    open.lastIndex = i;
    close.lastIndex = i;
    const o = open.exec(s);
    const c = close.exec(s);
    if (!c) return s.length;
    if (o && o.index < c.index) {
      depth++;
      i = o.index + o[0].length;
      continue;
    }
    depth--;
    i = c.index + c[0].length;
    if (depth === 0) return i;
  }
}

/** <w:t>…</w:t> 를 이어 붙이고, 줄바꿈·탭 표시도 살린다 */
function runsText(xml) {
  let out = '';
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>|<w:noBreakHyphen\s*\/>/g;
  for (const m of xml.matchAll(re)) {
    if (m[1] != null) out += xmlDecode(m[1]);
    else if (m[0].startsWith('<w:tab')) out += '\t';
    else if (m[0].startsWith('<w:br')) out += '\n';
    else out += '-';
  }
  return out;
}

/** 문단 하나 — 제목 단계와 목록 여부까지 */
function parseParagraph(xml) {
  const props = xml.match(/<w:pPr>([\s\S]*?)<\/w:pPr>/)?.[1] ?? '';
  const style = props.match(/<w:pStyle\s+w:val="([^"]+)"/)?.[1] ?? '';
  // Google 문서는 제목을 Heading1·Heading2… 로, 한글 Word는 1·2 로 내보낸다
  const headingLevel = Number(style.match(/^(?:Heading|제목)\s*(\d)$/i)?.[1] ?? 0) || 0;
  const isTitle = /^(Title|제목)$/i.test(style);
  const numPr = props.match(/<w:numPr>([\s\S]*?)<\/w:numPr>/)?.[1] ?? '';
  // Google 문서는 목록 항목에 <w:numPr> 을 직접 넣지만, 목록 모양을 스타일로만
  // 주는 문서도 있다(ListBullet·ListParagraph) — 둘 다 목록으로 본다
  const styleIsList = /^List(Bullet|Number|Paragraph)/i.test(style);
  const listLevel = numPr
    ? Number(numPr.match(/<w:ilvl\s+w:val="(\d+)"/)?.[1] ?? 0)
    : styleIsList
      ? 0
      : null;
  const text = runsText(xml).replace(/\u00a0/g, ' ').trimEnd();
  if (isTitle) return { type: 'heading', level: 1, text: text.trim(), style };
  if (headingLevel) return { type: 'heading', level: headingLevel, text: text.trim(), style };
  if (listLevel != null) return { type: 'item', level: listLevel, text: text.trim(), style };
  return { type: 'p', text, style };
}

/** 표 하나 — 행마다 칸 글자 배열. 가로로 합쳐진 칸은 빈 칸으로 채운다 */
function parseTable(xml) {
  const rows = [];
  let i = 0;
  for (;;) {
    const trOpen = xml.indexOf('<w:tr', i);
    if (trOpen < 0) break;
    const trEnd = matchEnd(xml, 'w:tr', trOpen);
    const tr = xml.slice(trOpen, trEnd);
    const cells = [];
    let j = 0;
    for (;;) {
      const tcOpen = tr.indexOf('<w:tc', j);
      if (tcOpen < 0) break;
      const tcEnd = matchEnd(tr, 'w:tc', tcOpen);
      const tc = tr.slice(tcOpen, tcEnd);
      // 칸 안의 문단들을 줄바꿈으로 이어 한 칸의 글자로
      const lines = [];
      let k = 0;
      for (;;) {
        const pOpen = tc.indexOf('<w:p', k);
        if (pOpen < 0 || /^<w:pPr/.test(tc.slice(pOpen))) {
          if (pOpen < 0) break;
          k = pOpen + 4;
          continue;
        }
        const pEnd = matchEnd(tc, 'w:p', pOpen);
        lines.push(runsText(tc.slice(pOpen, pEnd)).trim());
        k = pEnd;
      }
      cells.push(lines.join('\n').trim());
      const span = Number(tc.match(/<w:gridSpan\s+w:val="(\d+)"/)?.[1] ?? 1);
      for (let n = 1; n < span; n++) cells.push('');
      j = tcEnd;
    }
    rows.push(cells);
    i = trEnd;
  }
  return { type: 'table', rows };
}

/**
 * 문서 전체를 차례대로 읽는다.
 * @returns {Array<{type:'heading'|'p'|'item'|'table', …}>} 나온 순서 그대로
 */
export function readDocx(file) {
  const body =
    entry(file, 'word/document.xml').match(/<w:body>([\s\S]*)<\/w:body>/)?.[1] ?? '';
  const blocks = [];
  let i = 0;
  for (;;) {
    const tbl = body.indexOf('<w:tbl', i);
    const par = body.indexOf('<w:p', i);
    // <w:pPr> 같은 다른 태그를 <w:p>로 잘못 보지 않게 거른다
    const parIsReal = par >= 0 && /^<w:p(?:\s|>)/.test(body.slice(par));
    const next =
      tbl >= 0 && (par < 0 || tbl < par) ? 'tbl' : parIsReal ? 'p' : par >= 0 ? 'skip' : null;
    if (next === null) break;
    if (next === 'skip') {
      i = par + 4;
      continue;
    }
    if (next === 'tbl') {
      const end = matchEnd(body, 'w:tbl', tbl);
      blocks.push(parseTable(body.slice(tbl, end)));
      i = end;
      continue;
    }
    const end = matchEnd(body, 'w:p', par);
    blocks.push(parseParagraph(body.slice(par, end)));
    i = end;
  }
  return blocks;
}

/** 사람이 눈으로 보기 좋게 — 점검 기록에 그대로 찍는다 */
export function describe(blocks) {
  const out = [];
  blocks.forEach((b, i) => {
    const n = String(i).padStart(3);
    if (b.type === 'heading') out.push(`${n} [제목${b.level}] ${b.text}`);
    else if (b.type === 'item') out.push(`${n} [목록${b.level}] ${b.text}`);
    else if (b.type === 'table') {
      out.push(`${n} [표 ${b.rows.length}행 × ${b.rows[0]?.length ?? 0}칸]`);
      b.rows.forEach((r, ri) =>
        out.push(`      ${String(ri).padStart(2)} | ${r.map((c) => c.replace(/\n/g, ' ⏎ ')).join(' | ')}`),
      );
    } else out.push(`${n} [문단] ${b.text.replace(/\n/g, ' ⏎ ') || '(빈 줄)'}`);
  });
  return out.join('\n');
}
