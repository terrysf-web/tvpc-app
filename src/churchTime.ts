/**
 * 교회 현지 시각(태평양 시간) — 여행 중이거나 기기 시계가 다른 지역이어도
 * 예배 시간 판단은 교회 기준으로 한다.
 */
const TZ = 'America/Los_Angeles';

export type ChurchNow = { weekday: number; minutes: number };

/** 지금의 교회 현지 요일(일=0)과 자정부터의 분 */
export function churchNow(now: Date = new Date()): ChurchNow {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: TZ,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
    const hour = Number(get('hour')) % 24;
    const minute = Number(get('minute'));
    if (wd < 0 || Number.isNaN(hour) || Number.isNaN(minute)) throw new Error('parse');
    return { weekday: wd, minutes: hour * 60 + minute };
  } catch {
    // Intl 시간대를 못 쓰는 환경 — 기기 시계로 대신한다
    return { weekday: now.getDay(), minutes: now.getHours() * 60 + now.getMinutes() };
  }
}

/** 교회 현지 날짜 'YYYY-MM-DD' — 해가 바뀌는 시점을 교회 기준으로 판단할 때 쓴다 */
export function churchDate(now: Date = new Date()): string {
  try {
    // en-CA 는 2027-01-01 꼴로 내준다
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
  }
}

/** 2부 온라인예배가 끝나는 시각 — 주일 오후 12시 30분 */
export const SUNDAY_LIVE_END = 12 * 60 + 30;

/**
 * 홈 화면의 주일 모드.
 *  - 'live'   주일 예배 시간 (~ 낮 12시 30분): 온라인예배로 안내
 *  - 'after'  주일 오후·저녁: 최신 설교로 안내
 *  - 'monday' 월요일 하루 종일 (화요일 새벽 12시 1분에 끝난다): 주일의 여운
 *  - null     그 밖의 날: 평소처럼 오늘의 말씀
 */
export type SundayPhase = 'live' | 'after' | 'monday' | null;

export function sundayPhase(now: Date = new Date()): SundayPhase {
  const { weekday, minutes } = churchNow(now);
  if (weekday === 0) return minutes < SUNDAY_LIVE_END ? 'live' : 'after';
  if (weekday === 1) return 'monday';
  // 화요일 0시 1분에 평일 화면으로 돌아간다
  if (weekday === 2 && minutes < 1) return 'monday';
  return null;
}

/**
 * 주일이 아닌 날의 특별예배 — 성탄절·송구영신처럼 교회가 따로 드리는 예배.
 *
 * 홈 화면의 큰 카드는 주일에만 떴다. 2026년 성탄절 연합예배는 금요일이라
 * 카드가 안 떠서, 온라인으로 드리는 분들이 들어올 자리가 주보 탭 안쪽에만
 * 있었다. 날짜를 적어 두면 그날 하루 홈 카드가 예배 안내로 바뀐다.
 *
 * 주일예배와 달리 시작 시각도 함께 본다 — 금요일 새벽부터 "지금 예배 중"이라고
 * 할 수는 없다. 끝나는 시각이 지나면 다시보기로 넘어간다.
 */
export type SpecialService = {
  /** 배지와 다시보기 단추에 쓰는 이름 */
  name: string;
  /** 자정부터의 분. 자정을 넘기는 예배(송구영신)는 end 가 1440 을 넘는다. */
  start: number;
  end: number;
  /** 배지 아래 작은 줄 — 그날의 설교 제목 */
  eyebrow: string;
  /** 금빛 줄 — 본문과 시간·장소 */
  scripture: string;
  /** 카드 가운데 큰 글씨 (줄바꿈 가능) */
  heroLine: string;
  /** 시간·장소 한 줄 */
  times: string;
  /**
   * 배경 그림이 예배 이름을 스스로 말하는가. 참이면 카드 위 글을 줄이고
   * 시각·말씀 한 줄과 단추만 둔다 — 교회가 만든 배너를 그대로 쓰는 날이다.
   */
  artOnly?: boolean;
  /**
   * 그 예배의 말씀이 올라간 날짜(YYYY-MM-DD). 비우면 오늘 것을 연다.
   * 송구영신은 자정을 넘겨 끝나 말씀을 1월 1일 카드에 올렸다 — 예배 중에
   * "말씀 보기"를 누르면 오늘(12/31) 새벽 본문이 아니라 그 카드가 열려야 한다.
   */
  verseDate?: string;
};

/** 날짜(교회 기준 YYYY-MM-DD) → 그날의 특별예배. 새 예배는 여기에 한 줄 추가. */
const SPECIAL_SERVICES: Record<string, SpecialService> = {
  '2026-12-25': {
    name: '성탄절 연합예배',
    start: 10 * 60,
    end: 11 * 60 + 30,
    // 주보에 적힌 설교 제목 그대로 — 지어낸 말을 올리지 않는다
    eyebrow: 'The Light has come!',
    scripture: '이사야 60:1-3',
    // 성경봉독 첫 구절 — 한 문장으로 끊기는 자리까지만
    heroLine: '일어나라 빛을 발하라',
    times: '오전 10:00 · 본당',
  },
  '2026-12-31': {
    name: '송구영신예배',
    start: 23 * 60 + 15,
    // 자정을 넘겨 새해 0시 30분까지 — 1월 1일로 넘어가도 카드가 남는다
    end: 24 * 60 + 30,
    // 주보에 적힌 그대로 — 로마서(Romans) 12:1 · "산 제물(Living Sacrifice)"
    // 줄이 많으면 카드가 빽빽해진다. 배지가 이미 예배 이름을 말하므로
    // 작은 줄은 비우고(교회 이름으로 대신), 큰 글씨는 한 줄만 둔다.
    eyebrow: '',
    scripture: '로마서 12:1',
    heroLine: '산 제물',
    times: '밤 11:15 · 본당',
    artOnly: true,
    verseDate: '2027-01-01',
  },
};

/** 교회 기준 어제 날짜 */
function prevChurchDate(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  t.setUTCDate(t.getUTCDate() - 1);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}`;
}

export type SpecialServiceNow = SpecialService & { over: boolean };

/** 오늘이 특별예배 날이면 그 예배를, 아니면 null */
export function specialService(now: Date = new Date()): SpecialServiceNow | null {
  const today = churchDate(now);
  const { minutes } = churchNow(now);
  const s = SPECIAL_SERVICES[today];
  if (s) return { ...s, over: minutes >= s.end };
  // 자정을 넘기는 예배 — 날짜가 바뀌었다고 예배 중인 카드를 내리면 안 된다.
  // 송구영신예배는 새해 0시를 지나 끝난다.
  const last = SPECIAL_SERVICES[prevChurchDate(today)];
  if (last && last.end > 24 * 60 && minutes < last.end - 24 * 60) {
    return { ...last, over: false };
  }
  return null;
}
