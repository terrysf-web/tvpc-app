import type {
  EventDoc,
  NewsDoc,
  OfferingRecord,
  PraiseVideoDoc,
  PrayerDoc,
  SermonDoc,
  VerseDoc,
} from '../types';

/**
 * Firebase가 설정되지 않았을 때(또는 오프라인 첫 실행 시) 사용하는 번들 샘플 데이터.
 * 내용은 하이파이 프로토타입의 카피를 따른다.
 */

export const sampleVerse: VerseDoc = {
  id: 'sample-verse',
  date: new Date().toISOString().slice(0, 10),
  reference: '시편 23:1',
  heroText: '여호와는 나의 목자시니\n내게 부족함이\n없으리로다',
  passageTitle: '시편 23:1–6',
  passage: [
    { verse: 1, text: '여호와는 나의 목자시니 내가 부족함이 없으리로다' },
    { verse: 2, text: '그가 나를 푸른 초장에 누이시며 쉴만한 물 가으로 인도하시는도다' },
    { verse: 3, text: '내 영혼을 소생시키시고 자기 이름을 위하여 의의 길로 인도하시는도다' },
    {
      verse: 4,
      text: '내가 사망의 음침한 골짜기로 다닐지라도 해를 두려워하지 않을 것은 주께서 나와 함께 하심이라 주의 지팡이와 막대기가 나를 안위하시나이다',
    },
    {
      verse: 5,
      text: '주께서 내 원수의 목전에서 내게 상을 베푸시고 기름으로 내 머리에 바르셨으니 내 잔이 넘치나이다',
    },
    {
      verse: 6,
      text: '나의 평생에 선하심과 인자하심이 정녕 나를 따르리니 내가 여호와의 집에 영원히 거하리로다',
    },
  ],
  meditation:
    '다윗은 왕이 되기 전, 들에서 양을 치던 목자였습니다. 그는 목자가 양을 위해 무엇을 하는지 누구보다 잘 알았습니다. 양은 스스로 길을 찾지 못하고, 스스로를 지키지 못합니다. 그러나 좋은 목자가 있다면 양은 아무것도 걱정할 필요가 없습니다.\n\n"내게 부족함이 없으리로다"라는 고백은 모든 것이 풍족하다는 뜻이 아니라, 목자 되신 여호와께서 채우시기에 더 바랄 것이 없다는 신뢰의 고백입니다. 오늘 나의 목자가 누구인지 돌아보십시오. 내 힘과 계획이 아니라 주님의 인도하심을 따라갈 때, 우리는 푸른 초장과 쉴 만한 물가를 만나게 됩니다.',
  application: [
    '오늘 내가 스스로 해결하려고 붙들고 있는 걱정 하나를 목자 되신 주님께 맡겨봅시다.',
    '하루를 시작하며 "여호와는 나의 목자시니"를 소리 내어 고백해봅시다.',
    '주님이 채워주셨던 지난 은혜 세 가지를 적어보고 감사해봅시다.',
  ],
  prayer:
    '선하신 목자 되신 하나님, 오늘도 저를 푸른 초장으로 인도해 주시니 감사합니다. 제 힘으로 살아가려는 고집을 내려놓고, 주님의 지팡이와 막대기가 주는 안위를 신뢰하게 하소서. 부족함을 두려워하지 않고 채우시는 주님을 바라보며 하루를 살게 하소서. 예수님의 이름으로 기도합니다. 아멘.',
  imageUrl: null,
};

// 설교 예시는 두지 않는다 — 자료를 못 불러오면 이 예시가 진짜 설교처럼
// 보였다(있지도 않은 설교자와 날짜, 눌러도 재생되지 않음).
export const sampleSermons: SermonDoc[] = [];

export const samplePraiseVideos: PraiseVideoDoc[] = [];

export const sampleNews: NewsDoc[] = [];

export const sampleEvents: EventDoc[] = [];

export const samplePrayers: PrayerDoc[] = [];

export const sampleOfferings: OfferingRecord[] = [
  { id: 'off-1', item: '주정헌금', date: '2026-06-28', amount: '$100' },
  { id: 'off-2', item: '감사헌금', date: '2026-06-21', amount: '$50' },
  { id: 'off-3', item: '선교헌금', date: '2026-06-07', amount: '$30' },
];

/** 카테고리 라벨/색 매핑 (기도요청·소식 공용) */
export const prayerCategoryLabel: Record<string, string> = {
  family: '가정',
  health: '건강',
  work: '직장',
  etc: '기타',
  answered: '기도응답',
};
