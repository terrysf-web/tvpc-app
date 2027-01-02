/**
 * 일정의 "실제 날짜"를 구한다 — 홈과 소식 탭이 같은 기준으로 고르고 늘어놓게.
 *
 * 달력에는 지난 일정도 보관한다(달력 화면에서 돌아볼 수 있게). 그래서 목록에
 * 낼 때는 오늘 이후만 골라야 하는데, 홈에는 그 거르기가 있고 소식 탭에는
 * 없어서 소식 › 일정 맨 위에 몇 달 전 일정이 올라와 있었다. 같은 함수를
 * 두 곳에서 쓰도록 여기로 옮긴다.
 */
export type DatedEvent = { sortKey?: string | null; dateLabel: string };

/** 일정 → YYYY-MM-DD. sortKey가 없으면 "1.3 일" 같은 표기에서 읽는다. */
export function eventKey(e: DatedEvent): string {
  if (e.sortKey && /^\d{4}-\d{2}-\d{2}$/.test(e.sortKey)) return e.sortKey;
  const m = e.dateLabel.match(/(\d{1,2})\s*[.\-/월]\s*(\d{1,2})/);
  if (!m) return '9999-99-99';
  const nowD = new Date();
  let yy = nowD.getFullYear();
  // 반년 넘게 지난 날짜면 내년 것으로 본다 (12월에 보는 "1.3"은 내년 1월)
  const cand = new Date(yy, Number(m[1]) - 1, Number(m[2]));
  if (cand.getTime() < nowD.getTime() - 180 * 86400e3) yy += 1;
  return `${yy}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
}

/** 오늘 — YYYY-MM-DD (보는 사람 기기 기준) */
export function todayKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
