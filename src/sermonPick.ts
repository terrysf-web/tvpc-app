import type { SermonDoc } from './types';

/**
 * '이번 주 설교'로 내세울 한 편을 고른다 — 홈 화면과 설교 탭이 함께 쓴다.
 *
 * 그냥 가장 최근 설교를 집으면 안 된다. 같은 주일에 한국어 본 예배 말고도
 * 영어예배(Living Way), 어린이 설교, 특별집회 영상이 함께 올라오기 때문이다.
 * 실제로 2026-12-20 주일에 영어예배 설교가 홈과 설교 탭 맨 앞을 차지해
 * 그 주 주일 설교("임마누엘, 하나님의 임재")가 아래로 밀렸다.
 *
 * 고르는 순서는 하나뿐이고, 두 화면이 같은 것을 보여야 하므로 여기 모아 둔다.
 */

/** 한국어 주일 본 예배 중 가장 최근 것. 하나도 없으면 그냥 가장 최근 설교. */
export function latestMainSermon(sermons: SermonDoc[]): SermonDoc | undefined {
  // 목록은 날짜 내림차순으로 들어온다 — 먼저 걸리는 것이 가장 최근이다.
  return sermons.find((s) => (s.service || '주일예배') === '주일예배') ?? sermons[0];
}

/** 관리자가 직접 고른 것이 있으면 그것, 없으면 가장 최근 주일 본 예배. */
export function pickFeaturedSermon(sermons: SermonDoc[]): SermonDoc | undefined {
  return sermons.find((s) => s.featured) ?? latestMainSermon(sermons);
}
