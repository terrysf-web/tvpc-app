/**
 * 해마다 바뀌는 표어 그림 — 시작 화면(스플래시)과 웰컴 화면이 함께 쓴다.
 *
 * 해를 넘길 때 손댈 곳이 흩어져 있으면 한쪽만 바뀌어 그림과 글이 어긋난다.
 * 그래서 그림 고르는 일은 전부 이 파일 한 곳에 모아 둔다.
 *
 * 그림은 두 가지다.
 *  - 포스터 : 표어·영문·말씀·인장·교회 이름·슬로건·저작권 줄까지 전부 한 장에
 *             들어 있는 그림. 교회가 디자인해 준 그대로다. 이런 해에는 앱이
 *             글씨를 한 자도 따로 그리지 않는다 — 그리면 겹쳐 찍힌다.
 *  - 배너   : 그림만 있는 띠. 글씨는 앱이 그 위에 그린다. 2026년 방식.
 */

/** 표어를 통째로 담은 한 장 (글씨까지 그림 안에) */
const POSTERS: Record<string, string> = {
  '2027': '/splash-2027.jpg',
};

/** 글씨 없는 그림 띠 — 앱이 그 위에 표어를 그린다 */
const BANNERS: Record<string, string> = {
  '2026': '/wall-banner-2026.jpg',
};

/** 그 해 그림이 아직 없을 때 — 빈 자리보다 지난 그림이 낫다 */
const BANNER_FALLBACK = '/wall-banner-2026.jpg';

/**
 * 포스터 왼쪽 가장자리에서 그대로 뽑아낸 세로 색.
 * 포스터는 통째로 보여야 하니(잘라내면 표어든 저작권 줄이든 하나는 잘린다)
 * 화면 비율에 따라 위아래나 좌우에 여백이 생긴다. 그 여백을 이 색으로 이으면
 * 흰 띠 대신 그림이 그대로 번져 나간 것처럼 보인다.
 */
export const POSTER_EDGE = {
  colors: [
    '#AECDE2',
    '#BDD7E6',
    '#D0DFE4',
    '#EEE3C7',
    '#434434',
    '#A86B3C',
    '#BE8E5F',
    '#F5DCB3',
    '#F6DDB4',
  ],
  stops: [0, 0.2, 0.35, 0.5, 0.62, 0.72, 0.82, 0.92, 1],
} as const;

/** 포스터 맨 아랫줄 색 — 포스터 아래에 단추를 놓을 때 바탕으로 쓴다 */
export const POSTER_FOOT_BG = '#F6DDB4';

/** 표어 배지에서 해를 뽑는다 — '2027' · '2027 교회 표어' 모두 '2027' */
function yearIn(badge: string | undefined): string {
  return String(badge ?? '').match(/20\d\d/)?.[0] ?? '';
}

/** 그 해 포스터 (없으면 null — 그러면 배너 + 앱이 그리는 글씨로 간다) */
export function posterFor(badge: string | undefined): string | null {
  return POSTERS[yearIn(badge)] ?? null;
}

export function bannerFor(badge: string | undefined): string {
  return BANNERS[yearIn(badge)] ?? BANNER_FALLBACK;
}
