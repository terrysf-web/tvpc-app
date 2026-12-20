/**
 * 본문을 읽고 그 본문에 맞는 묵상·적용·기도를 쓴다.
 *
 * 왜 필요한가 — 지금까지 verses/{날짜}에 들어가던 묵상·적용·기도는 틀에 박힌
 * 문장이었다. 본문 이름과 절 수만 바뀌고 나머지는 날마다 똑같아서, 화면에
 * 보여 주면 교인들이 이틀 만에 알아챈다(그래서 여태 어느 화면도 보여 주지
 * 않았다). 본문을 실제로 읽고 쓴 글이어야 보여 줄 값어치가 있다.
 *
 * 안전 장치 — 이 파일이 하는 일은 전부 "있으면 좋은 것"이다. 키가 없거나
 * 호출이 실패하면 null을 돌려주고, 부르는 쪽은 지금까지 쓰던 틀 문장을
 * 그대로 쓴다. 날마다 도는 주보 동기화가 이것 때문에 멈추면 안 된다.
 */

/** 교단(PCUSA 장로교) 설교·주보 톤에 맞춘 지침 */
const SYSTEM = `당신은 미국 장로교(PCUSA) 소속 한인 교회의 주보와 큐티 지면을 오래 써 온 사람입니다.
교인들이 새벽에 또는 하루를 시작하며 휴대폰으로 읽을 묵상 글을 씁니다.

지켜야 할 것:
- 한국어 존댓말로 씁니다. 교회 주보에서 쓰는 단정하고 따뜻한 말투입니다.
- 주어진 본문(개역개정)만을 근거로 씁니다. 본문에 없는 사건·인물·숫자를 지어내지 않습니다.
- 본문의 내용을 실제로 다룹니다. "천천히 읽어 보세요" 같은 빈 권면으로 채우지 않습니다.
- 구절을 짚을 때는 괄호로 절을 밝힙니다. 예: (3절), (9-10절)
- 장로교 신앙고백의 테두리 안에서 씁니다. 번영신학(믿으면 잘된다), 신비 체험 강조,
  정치적 주장, 다른 교단·종교 비판은 쓰지 않습니다.
- 교회 이름, 목사 이름, 교인 이름을 지어내지 않습니다. 주어진 것만 씁니다.
- 과장된 수식, 느낌표 남발, 영어 섞어 쓰기를 피합니다.

쓸 것 세 가지:
1. meditation(묵상) — 두세 문단. 첫 문단은 본문이 어떤 자리에서 무엇을 말하는지
   풀어 줍니다. 다음 문단은 그 말씀이 오늘 읽는 사람의 삶에 닿는 자리를 짚습니다.
   문단 사이는 빈 줄(\\n\\n)로 나눕니다. 전체 400자에서 700자 사이.
2. application(적용) — 세 가지. 오늘 하루 안에 실제로 해 볼 수 있는 것으로 씁니다.
   각 40자에서 80자. 본문에서 나온 것이어야 하고, 어느 본문에나 붙일 수 있는
   일반론("말씀을 묵상해 보세요")은 쓰지 않습니다.
3. prayer(기도) — 한 문단. 본문의 말씀을 받아 드리는 기도로 씁니다.
   150자에서 300자. "예수님의 이름으로 기도합니다. 아멘."으로 맺습니다.`;

const SCHEMA = {
  type: 'object',
  properties: {
    meditation: { type: 'string', description: '묵상 — 두세 문단, 문단 사이는 빈 줄' },
    application: {
      type: 'array',
      description: '적용 — 오늘 해 볼 수 있는 세 가지',
      items: { type: 'string' },
      minItems: 3,
      maxItems: 3,
    },
    prayer: { type: 'string', description: '기도 — 한 문단' },
  },
  required: ['meditation', 'application', 'prayer'],
  additionalProperties: false,
};

/** 본문 배열(앱에 들어가는 모양)을 사람이 읽는 줄로 편다 */
function passageText(passage) {
  return (passage ?? [])
    .map((p) => `${p.verse} ${p.text}`)
    .join('\n');
}

/**
 * @param {object} args
 * @param {string} args.reference  예: "이사야 11:1-9"
 * @param {Array<{verse:number,text:string}>} args.passage  개역개정 본문
 * @param {string} [args.service]  "새벽예배" | "주일 성경봉독" | "생명의 삶" | "안식 주간"
 * @param {string} [args.sermon]   그날 설교 제목(알면)
 * @param {string} [args.preacher] 설교자(알면)
 * @returns {Promise<{meditation:string,application:string[],prayer:string}|null>}
 */
export async function writeDevotion({ reference, passage, service, sermon, preacher }) {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log('  · ANTHROPIC_API_KEY 가 없습니다 — 묵상 글은 기존 문장을 씁니다');
    return null;
  }
  const verses = passageText(passage);
  if (!verses.trim()) return null;

  const where = [];
  if (service) where.push(`읽는 자리: ${service}`);
  if (sermon) where.push(`그날 설교 제목: ${sermon}`);
  if (preacher) where.push(`설교자: ${preacher}`);

  const user =
    `오늘 본문은 ${reference} 입니다.\n` +
    (where.length ? `${where.join('\n')}\n` : '') +
    `\n본문(개역개정):\n${verses}\n\n` +
    `이 본문으로 묵상·적용·기도를 써 주세요.`;

  try {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const { jsonSchemaOutputFormat } = await import('@anthropic-ai/sdk/helpers/json-schema');
    const client = new Anthropic();
    const res = await client.beta.messages.parse({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high', format: jsonSchemaOutputFormat(SCHEMA) },
      system: SYSTEM,
      messages: [{ role: 'user', content: user }],
    });
    if (res.stop_reason === 'refusal') {
      console.log(`  · ${reference}: 글 쓰기를 거절했습니다 — 기존 문장을 씁니다`);
      return null;
    }
    const out = res.parsed_output ?? pickJson(res);
    return validate(out, reference);
  } catch (e) {
    console.log(`  · ${reference}: 묵상 글을 만들지 못했습니다 (${e.message}) — 기존 문장을 씁니다`);
    return null;
  }
}

/** parsed_output 이 비었을 때 본문 블록에서 직접 읽는다 */
function pickJson(res) {
  const text = (res.content ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s < 0 || e <= s) return null;
  return JSON.parse(text.slice(s, e + 1));
}

/** 받은 글이 쓸 만한 모양인지 본다 — 아니면 기존 문장을 쓰게 null */
function validate(out, reference) {
  if (!out || typeof out !== 'object') return null;
  const { meditation, application, prayer } = out;
  const ok =
    typeof meditation === 'string' &&
    meditation.trim().length >= 200 &&
    Array.isArray(application) &&
    application.length === 3 &&
    application.every((a) => typeof a === 'string' && a.trim().length >= 10) &&
    typeof prayer === 'string' &&
    prayer.trim().length >= 80;
  if (!ok) {
    console.log(`  · ${reference}: 받은 묵상 글이 모양에 맞지 않습니다 — 기존 문장을 씁니다`);
    return null;
  }
  return {
    meditation: meditation.trim(),
    application: application.map((a) => a.trim()),
    prayer: prayer.trim(),
  };
}
