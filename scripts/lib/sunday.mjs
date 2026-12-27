/**
 * 주일예배 게시판(/wp/sundayworship/) 읽기.
 *
 * 글 한 편이 주일 하루다. 제목이 날짜와 설교 제목을 말하고, 본문은
 * 라벨이 붙은 줄로 되어 있다.
 *
 *   12-20-2026 주일예배(임마누엘, 하나님의 임재)
 *   ─────────────────────────────────────────
 *   12-20-2026
 *   성경구절: 마태복음 1:18-23
 *   설교제목: 임마누엘, 하나님의 임재
 *   1부 예배 찬송가: 112장 그 맑고 환한 밤중에
 *   결단의 찬양: 주의 임재 앞에 잠잠해 / 아무것도 두려워 말라
 *
 * 주보 PDF에서 좌표로 더듬어 꺼내던 것(성경봉독·설교 제목·찬송)이
 * 여기에는 라벨이 붙은 채로 있다. 라벨은 늘어날 수 있으므로, 아는
 * 라벨만 골라 쓰고 나머지는 그대로 들고 있는다(기록에 남겨 눈으로 본다).
 */

const pad = (n) => String(n).padStart(2, '0');

/** "12-20-2026" 또는 "2026-12-20" → "2026-12-20" */
export function toIsoDate(s) {
  const t = String(s).trim();
  let m = t.match(/\b(\d{1,2})[-./](\d{1,2})[-./](\d{4})\b/);
  if (m) return `${m[3]}-${pad(m[1])}-${pad(m[2])}`;
  m = t.match(/\b(\d{4})[-./](\d{1,2})[-./](\d{1,2})\b/);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  return null;
}

/** 아는 라벨 → 쓸 이름 */
const FIELDS = [
  [/^성경\s*(구절|봉독)$/, 'scripture'],
  [/^설교\s*제목$/, 'sermonTitle'],
  [/^설교자?$/, 'preacher'],
  [/^(\d)부\s*예배\s*찬송가$/, 'hymn'],
  [/^찬송가?$/, 'hymn'],
  [/^결단의?\s*찬양$/, 'decision'],
  [/^특송$/, 'special'],
  [/^설교\s*메모$/, 'noteLines'],
  [/^(나눔|나눔\s*질문|나눔질문)$/, 'shareQuestions'],
];

/** 여러 줄로 이어지는 라벨 — 다음 라벨이 나올 때까지 줄을 모은다 */
const MULTILINE = new Set(['noteLines', 'shareQuestions']);

/**
 * 글 한 편 → 주일 말씀.
 *
 * { date, scripture, sermonTitle, preacher, hymns:[{part,text}],
 *   decision:[], special:[], extra:{라벨:값} }
 */
export function parseSundayPost(title, text) {
  const out = {
    date: toIsoDate(title),
    scripture: '',
    sermonTitle: '',
    preacher: '',
    hymns: [],
    decision: [],
    special: [],
    noteLines: [],
    shareQuestions: [],
    extra: {},
  };
  // 설교 메모·나눔 질문은 여러 줄이다 — 라벨 다음 줄들을 이어 모은다
  let open = null;
  // 제목 괄호 안이 설교 제목이다 — "12-20-2026 주일예배(임마누엘, 하나님의 임재)"
  // 다만 괄호 안이 "1", "2부" 같은 표시일 때가 있다 — 2026-12-27 글이 그랬고
  // 말씀 카드에 "설교: 1"이 찍혔다. 제목으로 볼 수 없는 것은 버린다.
  const paren = String(title).match(/\(([^)]*)\)\s*$/);
  if (paren) {
    const cand = paren[1].trim();
    const looksLikeTitle = cand.length >= 3 && !/^\d+\s*(부|차)?$/.test(cand);
    if (looksLikeTitle) out.sermonTitle = cand;
  }

  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.replace(/\s+/g, ' ').trim();
    if (!line) continue;
    if (!out.date) out.date = toIsoDate(line);
    const kv = line.match(/^([^:：]{1,20})[:：]\s*(.+)$/);
    if (!kv) {
      // 라벨 없는 줄 — 여러 줄짜리 라벨이 열려 있으면 거기에 잇는다
      if (open) out[open].push(line);
      continue;
    }
    const label = kv[1].trim();
    const value = kv[2].trim();
    let hit = null;
    for (const [re, name] of FIELDS) {
      const m = label.match(re);
      if (m) {
        hit = { name, part: m[1] && /^\d$/.test(m[1]) ? Number(m[1]) : null };
        break;
      }
    }
    if (!hit) {
      out.extra[label] = value;
      open = null;
      continue;
    }
    open = MULTILINE.has(hit.name) ? hit.name : null;
    if (open) {
      out[open].push(value);
      continue;
    }
    if (hit.name === 'hymn') out.hymns.push({ part: hit.part, text: value });
    else if (hit.name === 'decision') out.decision = splitSongs(value);
    else if (hit.name === 'special') out.special = splitSongs(value);
    else if (!out[hit.name]) out[hit.name] = value;
  }
  return out;
}

/** "주의 임재 앞에 잠잠해 / 아무것도 두려워 말라" → 두 곡 */
export function splitSongs(s) {
  return String(s)
    .split(/\s*[/／]\s*/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/** "112장 그 맑고 환한 밤중에" → { no: 112, title: '그 맑고 환한 밤중에' } */
export function parseHymn(s) {
  const m = String(s).match(/^(\d{1,3})\s*장\s*(.*)$/);
  return m ? { no: Number(m[1]), title: m[2].trim() } : { no: 0, title: String(s).trim() };
}
