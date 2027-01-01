import { LinearGradient } from 'expo-linear-gradient';
import { useRouter } from 'expo-router';
import Bell from 'lucide-react-native/dist/esm/icons/bell.mjs';
import Mic from 'lucide-react-native/dist/esm/icons/mic.mjs';
import BookOpen from 'lucide-react-native/dist/esm/icons/book-open.mjs';
import CircleQuestionMark from 'lucide-react-native/dist/esm/icons/circle-question-mark.mjs';
import FileText from 'lucide-react-native/dist/esm/icons/file-text.mjs';
import HandCoins from 'lucide-react-native/dist/esm/icons/hand-coins.mjs';
import Images from 'lucide-react-native/dist/esm/icons/images.mjs';
import Megaphone from 'lucide-react-native/dist/esm/icons/megaphone.mjs';
import Moon from 'lucide-react-native/dist/esm/icons/moon.mjs';
import MoonStar from 'lucide-react-native/dist/esm/icons/moon-star.mjs';
import Play from 'lucide-react-native/dist/esm/icons/play.mjs';
import Sun from 'lucide-react-native/dist/esm/icons/sun.mjs';
import Sunrise from 'lucide-react-native/dist/esm/icons/sunrise.mjs';
import Sunset from 'lucide-react-native/dist/esm/icons/sunset.mjs';
import React from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useHasUnreadAlerts } from '../../src/alertsUnread';
import { latestMainSermon, pickFeaturedSermon } from '../../src/sermonPick';
import { FadeInUp } from '../../src/components/FadeInUp';
import { PhotoSlot } from '../../src/components/PhotoSlot';
import { useLatestBulletinWeekInfo } from '../../src/data/bulletin';
import { useClockTick, useEvents, useSermons, useTodayVerse } from '../../src/data/hooks';
import { useServices } from '../../src/data/services';
import { yearlyPrayerSeason } from '../../src/data/prayerRequests';
import { churchInfo } from '../../src/churchInfo';
import { specialService, sundayPhase } from '../../src/churchTime';
import {
  openLiveWorship,
  openWorshipReplay,
  playSermon,
  playSermonAudio,
  sermonThumb,
} from '../../src/links';
import { colors, font, scrim, shadows, textShadow } from '../../src/theme';
import { useSundayBg, useVerseBg } from '../../src/verseBg';
import { mmss, useInlineAudio } from '../../src/inlineAudio';
import { NewDot } from '../../src/components/NewDot';
import { useUnread } from '../../src/unread';
import { setAppReady } from '../../src/appBoot';
import { useAdminAuth } from '../../src/data/admin';
import { canManageSermonAudio } from '../../src/roles';
import { ListEnd, MoreBelow, useScrollMore } from '../../src/components/ScrollMore';

/**
 * 유튜브 섬네일(hqdefault)은 480×360, 곧 16:9 영상 위아래에 검은 띠를 덧댄
 * 4:3 그림이다. 카드에 맞춰 가운데를 자르면 띠 두께만큼 영상 윗부분이
 * 함께 잘려 설교자 머리가 날아간다. 아래 값은 '영상의 맨 윗줄'을 카드
 * 위끝에 맞추는 세로 위치 — 카드를 비율(2.4:1)로 고정했기에 화면 폭이
 * 달라져도 그대로다.  띠높이 0.125·0.75W ÷ (0.75W − W/2.4) = 0.281
 */
const YT_TOP = { top: '28.1%', left: '50%' } as const;

/** 시간대 — 아침(6~12) · 오후(12~18) · 저녁(18~20) · 밤(20~24) · 새벽(0~6) */
function timeSlot(): 'morning' | 'afternoon' | 'evening' | 'night' | 'dawn' {
  const h = new Date().getHours();
  if (h < 6) return 'dawn';
  if (h < 12) return 'morning';
  if (h < 18) return 'afternoon';
  if (h < 20) return 'evening';
  return 'night';
}

const GREETING_TEXT = {
  dawn: '은혜로운 새벽입니다',
  morning: '좋은 아침입니다',
  afternoon: '좋은 오후입니다',
  evening: '좋은 저녁입니다',
  night: '좋은 밤입니다',
} as const;

/**
 * 인사말 아래 문구 — 시간대에 맞게.
 * 오른쪽 단추를 피해 폭 262를 쓰므로 한 줄 23자, 두 줄까지 45자.
 * 두 줄까지는 감당한다(그만큼 말씀 카드 높이를 낮춰 뒀다).
 * 세 줄이 되면 최근 설교 카드가 탭 막대에 잘린다.
 */
const GREETING_SUB = {
  dawn: '고요한 새벽, 주님과 함께 하루를 시작해 볼까요?',
  morning: '오늘도 주님의 은혜 안에서 함께 걸어요.',
  afternoon: '바쁜 오후네요. 주님이 주시는 평안 속에서 잠시 쉬어가세요.',
  evening: '오늘도 애쓰셨습니다. 주님의 평안을 깊이 누리는 저녁 되시길 바랍니다.',
  night: '하루의 끝자락, 주님의 평강 속에 모든 것을 내려놓으시고 편안한 밤 되세요',
} as const;

function todayLabel(): string {
  const d = new Date();
  const days = ['일', '월', '화', '수', '목', '금', '토'];
  return `${d.getMonth() + 1}월 ${d.getDate()}일 (${days[d.getDay()]})`;
}

export default function HomeScreen() {
  const router = useRouter();
  // 연말 기도제목 철인지 — 12월·1월에만 카드를 띄운다
  const yearlySeason = yearlyPrayerSeason();
  const insets = useSafeAreaInsets();
  // 아래에 더 있는지 — 화살표를 띄우고, 끝에 닿으면 거둔다
  const scrollRef = React.useRef<ScrollView>(null);
  const scroll = useScrollMore();
  // 설교 녹음 단추는 목회자에게만 보인다(점검 계정도 — 직접 눌러 봐야
  // 새로 만든 것이 되는지 확인할 수 있다. 관리자 화면도 같은 기준이다).
  //
  // 요일은 가리지 않는다. 특별예배나 주일 녹음이 필요한 날이 있는데,
  // 그날 단추가 없으면 예배 직전에 메뉴를 더듬어야 한다.
  const { email, role } = useAdminAuth();
  const canRecord = canManageSermonAudio(email, role);
  // 시간이 흐르면(오후 → 저녁) 인사말·배경이 저절로 바뀌도록 1분마다 갱신
  useClockTick();
  const { verse } = useTodayVerse();
  const { events } = useEvents();
  const { sermons } = useSermons();
  const { services } = useServices();
  // 종 아이콘에 안 읽은 알림(긴급 공지·오늘의 말씀·감사일기 등)이 있으면 점 표시
  const hasUnreadAlerts = useHasUnreadAlerts();

  // 홈 최근 설교 카드에는 실제 설교만 (팟캐스트·찬양 영상 제외)
  const onlySermons = sermons.filter((s) => (s.category ?? 'sermon') === 'sermon');
  // 홈에 '이번 주 설교'로 내세우는 것은 한국어 주일 본 예배다. 같은 주일에
  // 영어예배(Living Way)나 어린이 설교 영상이 함께 올라오면 그쪽이 먼저
  // 잡혀 주일 설교가 밀려났다 — 실제로 2026-12-20 영어예배가 홈 맨 앞을
  // 차지했다. 본 예배가 하나도 없을 때만 나머지 중 최신으로 내려간다.
  // 주일예배 다시보기는 관리자가 고른 featured가 아니라 가장 최근 설교를
  // 바로 튼다 — 재생목록 페이지만 뜨고 안 넘어가던 문제 수정
  const latestSermon = latestMainSermon(onlySermons);
  const featured = pickFeaturedSermon(onlySermons);
  // 다가오는 일정 — 달력 표시용으로 보관하는 지난 일정은 건너뛴다
  const eventKey = (e: (typeof events)[number]): string => {
    if (e.sortKey && /^\d{4}-\d{2}-\d{2}$/.test(e.sortKey)) return e.sortKey;
    const m = e.dateLabel.match(/(\d{1,2})\s*[.\-/월]\s*(\d{1,2})/);
    if (!m) return '9999-99-99';
    const nowD = new Date();
    let yy = nowD.getFullYear();
    const cand = new Date(yy, Number(m[1]) - 1, Number(m[2]));
    if (cand.getTime() < nowD.getTime() - 180 * 86400e3) yy += 1;
    return `${yy}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  };
  const todayKey = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  const futureEvents = events
    .filter((e) => eventKey(e) >= todayKey)
    .sort((a, b) => (eventKey(a) < eventKey(b) ? -1 : 1));
  const nextEvent = futureEvents[0];
  // 같은 날 일정은 카드에 모두 표시
  const nextDayEvents = nextEvent
    ? futureEvents.filter((e) => e.dateLabel === nextEvent.dateLabel)
    : [];
  // 일정 카드용 날짜 정보 — 날짜 박스(월·일), 요일, D-day
  const nextKey = nextEvent ? eventKey(nextEvent) : null;
  const nextMonth = nextKey ? Number(nextKey.slice(5, 7)) : 0;
  const nextDay = nextKey ? Number(nextKey.slice(8, 10)) : 0;
  const ddayNum = nextKey
    ? Math.round(
        (new Date(nextKey + 'T00:00:00').getTime() -
          new Date(todayKey + 'T00:00:00').getTime()) /
          86400000,
      )
    : 0;
  const ddayLabel = ddayNum <= 0 ? 'D-DAY' : `D-${ddayNum}`;

  // 유튜브 섬네일 — 없으면 null(그림 대신 색으로 채워짐)
  const thumb = featured ? sermonThumb(featured) : null;
  // 섬네일을 못 불러오면(통신 끊김 등) 카드가 텅 비지 않도록 제목을 대신 보여준다
  const [thumbFailed, setThumbFailed] = React.useState(false);
  React.useEffect(() => setThumbFailed(false), [thumb]);
  const showSermonText = !thumb || thumbFailed;
  // 최신 주보 — 교인·관리자는 앱 안 이미지 주보, 그 외는 홈페이지 게시글로 (뷰어에서 분기)
  const openBulletin = () => router.push('/bulletin');

  // 시간대별 기본 배경 (새벽·저녁·밤은 어두운 그림 → 흰 글씨)
  const bg = useVerseBg();
  // "한눈에 보기" 카드에 새 소식·새 미디어 표시
  const { groupIsNew } = useUnread();

  // 그날 설교 — 홈 카드에서 바로 듣는다. 유튜브 주소로 등록된 설교는 오디오
  // 재생기로 틀 수 없고, 폰 앱(네이티브)에도 이 재생기가 없으므로 예전처럼
  // 밖에서 연다.
  const sermonUrl = verse.sermonAudioUrl ?? null;
  const sermonTitle = `${verse.reference} 설교`;
  const isYoutube = !!sermonUrl?.match(/youtu\.be\/|[?&]v=|youtube\.com\//);
  const playInline = !!sermonUrl && !isYoutube && Platform.OS === 'web';
  const sermon = useInlineAudio(playInline ? sermonUrl : null, {
    // 화면을 꺼도 잠금 화면에 제목과 재생 단추가 남아 계속 들린다
    title: sermonTitle,
    artist: '트라이밸리장로교회',
  });
  // 진행 막대의 너비 — 누른 자리가 몇 퍼센트 지점인지 셈할 때 쓴다
  const [playW, setPlayW] = React.useState(0);
  // 주일 전용 배경(관리자 등록 시) — 없으면 시간대 배경
  const sunday = useSundayBg();
  // 주일·월요일에는 히어로가 오늘의 말씀 대신 주일예배 화면으로 바뀐다.
  // (화요일 새벽 12시 1분에 평일 화면으로 돌아간다)
  // 여행 중이어도 예배 안내는 교회 현지(태평양) 시각을 따른다.
  const phase = sundayPhase();
  // 성탄절·송구영신처럼 주일이 아닌 날의 특별예배 — 그날은 홈 카드가 예배
  // 안내로 바뀐다. 2026년 성탄절은 금요일이라 카드가 안 떠서, 온라인으로
  // 드리는 분들이 들어올 자리가 주보 탭 안쪽에만 있었다.
  const special = specialService();
  const isSunday = phase !== null;
  // 2부 예배는 주일 낮 12시 30분이면 끝난다 —
  // 그 뒤로는 생중계 대신 최신 설교 영상으로 이어준다.
  const liveEnded = special ? special.over : isSunday && phase !== 'live';
  // 특별예배 날은 주일 카드와 같은 틀을 쓰되 글귀·시간·배지만 그 예배 것으로
  const showService = isSunday || !!special;
  // 월요일은 예배로 나아가는 날이 아니라, 주일의 은혜가 남아 있는 날
  const isMonday = phase === 'monday';
  // 주일 당일이지만 2부 예배가 끝난 오후·저녁 — "예배로 나아가요"가 아니라
  // 다녀온 예배를 돌아보는 문구로 (다시보기 버튼과 결을 맞춘다)
  const serviceOver = phase === 'after';
  // 히어로는 처음부터 바로 그린다 — 캐시(재방문자는 동기로 즉시 읽힘) 또는
  // 번들 기본값(오늘의 말씀 샘플·시간대 배경)으로 시작해서, 실제 데이터가
  // 늦게 와도 뒤에서 조용히 바뀐다. 처음 보는 방문자는 이 순간 웰컴
  // 화면이 곧 덮으므로 안 보이고, 재방문자는 캐시라 번쩍임이 없다.
  // (예전엔 실제 데이터가 확정될 때까지 빈 배경만 보여줬는데, 느린
  // 통신에서 그 대기 자체가 체감·측정 로딩 속도를 몇 초씩 늦췄다)
  React.useEffect(() => {
    setAppReady();
  }, []);
  const sundayTimes = services
    .filter((s) => s.name.startsWith('주일예배'))
    .map((s) => `${s.name.replace('주일예배 ', '')} ${s.time.replace('주일 ', '')}`)
    .join(' · ');

  // 야외예배 등 1부/2부 없는 단일 예배 주는 관리자가 등록해 둔 고정 예배
  // 시간표(위 sundayTimes)가 아니라 이번 주 주보에서 뽑아낸 실제 예배
  // 안내("주일 야외예배 (오전 10시)")를 보여준다 — 시간도 다르고 본당이
  // 아니라 온라인 중계도 없다.
  const { serviceHeading: latestServiceHeading } = useLatestBulletinWeekInfo(isSunday);
  const isSingleServiceWeek = !!latestServiceHeading;
  const weekServiceHeading = isSingleServiceWeek ? latestServiceHeading : null;
  // 특별한 예배로 드리는 주는 그 예배에 맞는 배경 사진을 쓴다 — 어두운
  // 사진들이라 기존 sb.dark=true 톤(흰 글씨)을 그대로 쓰면 된다.
  //
  // 예전엔 "1부·2부로 나뉘지 않은 주"면 무조건 야외예배 사진을 썼다.
  // 그래서 추수감사절 연합예배(단일 예배)에도 야외예배 사진이 떴다.
  // 이제 주보의 예배 안내 줄("추수감사주일연합예배")을 보고 고른다.
  // 어디에도 안 맞으면 평소처럼 관리자가 등록한 주일 배경을 쓴다.
  // 위에서부터 먼저 맞는 것을 쓴다. 새 특별예배 배경은 여기에 한 줄 추가.
  // dark=false 는 밝은 그림 — 흰 글씨 대신 진한 남색 글씨를 쓴다.
  const SPECIAL_SERVICE_BG: { test: RegExp; uri: string; dark?: boolean }[] = [
    { test: /송구영신|송구\s*영신/, uri: '/hero-newyear.jpg', dark: false },
    { test: /성탄|크리스마스|christmas/i, uri: '/hero-christmas.jpg', dark: false },
    { test: /추수\s*감사/, uri: '/hero-thanksgiving.jpg' },
    { test: /야외|체육대회/, uri: '/hero-outdoor-2026.jpg' },
  ];
  const specialBg = SPECIAL_SERVICE_BG.find((b) =>
    b.test.test(special?.name ?? latestServiceHeading ?? ''),
  );
  const sb = specialBg ? { uri: specialBg.uri, dark: specialBg.dark ?? true } : (sunday.bg ?? bg);
  // 온라인 중계가 없는 예배 — 야외예배·체육대회는 본당이 아니라 중계를 안 한다.
  // 예전엔 "1부·2부로 안 나뉜 주"면 다 중계가 없다고 보고 버튼을 숨겼는데,
  // 추수감사절 연합예배처럼 본당에서 드리는 연합예배까지 같이 숨어 버렸다.
  const noOnlineService = !special && /야외|체육대회/.test(latestServiceHeading ?? '');
  // 단일 예배 주는 히어로 큰 글씨도 "오늘은 주일입니다" 대신 오늘 예배가 실제로
  // 어떤 형태인지 안내한다 — 달력에 등록된 오늘 일정 제목("야외 예배 및
  // 체육대회")을 쓰고, 마침 등록된 일정이 없으면 주보 예배 안내 줄에서
  // 예배 이름만 뽑아 대신 쓴다.
  const todayOutdoorEvent = isSingleServiceWeek
    ? events.find((e) => eventKey(e) === todayKey && /야외|체육대회/.test(e.title))
    : undefined;
  const weekServiceName = weekServiceHeading?.replace(/^주일\s*/, '').replace(/\s*\(.*?\)\s*$/, '');
  const weekHeroVerse = isSingleServiceWeek
    ? `오늘 주일예배는\n${todayOutdoorEvent?.title ?? weekServiceName ?? '특별예배'}로 드립니다`
    : null;

  // 주일 메뉴 — 온라인예배는 위 카드에 있으므로 뺀다.
  // 특별예배 날도 평일 차림 그대로 둔다 — 말씀은 위 카드의 "말씀 보기"로
  // 열 수 있어, 아래에 같은 칸을 또 두면 겹친다.
  const quickMenu = isSunday
    ? [
        {
          key: 'word',
          label: '주일말씀',
          icon: <BookOpen size={21} color={colors.primary} strokeWidth={1.9} />,
          chipBg: colors.tagBlueBg,
          onPress: () => router.push('/word'),
        },
        {
          key: 'bulletin',
          label: '주보 보기',
          icon: <FileText size={21} color={colors.tagGrayText} strokeWidth={1.9} />,
          chipBg: colors.tagGrayBg,
          onPress: openBulletin,
        },
        {
          key: 'media',
          label: '교회 미디어',
          icon: <Images size={21} color={colors.tagOrangeText} strokeWidth={1.9} />,
          chipBg: colors.tagOrangeBg,
          onPress: () => router.push('/media'),
        },
        // 목회자는 온라인 헌금을 쓸 일이 없다 — 그 자리에 설교 녹음을 둔다.
        // 예배 직전에 메뉴를 더듬지 않도록, 누르면 바로 녹음이 걸린다.
        canRecord
          ? {
              key: 'sermonRec',
              label: '설교 녹음',
              icon: <Mic size={21} color={colors.tagOrangeText} strokeWidth={1.9} />,
              chipBg: colors.tagOrangeBg,
              onPress: () => router.push('/admin?tab=sermonRec'),
            }
          : {
              key: 'offering',
              label: '온라인 헌금',
              icon: <HandCoins size={21} color={colors.tagGreenText} strokeWidth={1.9} />,
              chipBg: colors.tagGreenBg,
              onPress: () => router.push('/offering'),
            },
      ]
    : [
    {
      key: 'news',
      label: '교회소식',
      icon: <Megaphone size={21} color={colors.tagOrangeText} strokeWidth={1.9} />,
      chipBg: colors.tagOrangeBg,
      onPress: () => router.push('/news'),
    },
    {
      key: 'bulletin',
      label: '주보 보기',
      icon: <FileText size={21} color={colors.tagGrayText} strokeWidth={1.9} />,
      chipBg: colors.tagGrayBg,
      onPress: openBulletin,
    },
    {
      key: 'media',
      label: '교회 미디어',
      icon: <Images size={21} color={colors.primary} strokeWidth={1.9} />,
      chipBg: colors.tagBlueBg,
      onPress: () => router.push('/media'),
    },
    canRecord
      ? {
          key: 'sermonRec',
          label: '설교 녹음',
          icon: <Mic size={21} color={colors.tagOrangeText} strokeWidth={1.9} />,
          chipBg: colors.tagOrangeBg,
          onPress: () => router.push('/admin?tab=sermonRec'),
        }
      : {
          key: 'offering',
          label: '온라인 헌금',
          icon: <HandCoins size={21} color={colors.tagGreenText} strokeWidth={1.9} />,
          chipBg: colors.tagGreenBg,
          onPress: () => router.push('/offering'),
        },
  ];

  return (
    <View style={styles.screenWrap}>
    <ScrollView
      ref={scrollRef}
      style={styles.screen}
      contentContainerStyle={[
        styles.content,
        { paddingTop: Math.max(insets.top, 28) + 2 },
      ]}
      showsVerticalScrollIndicator={false}
      {...scroll.props}
    >
      {/* 1. 인사 헤더 */}
      <FadeInUp>
        <View style={styles.greetingRow}>
          <View style={{ flex: 1 }}>
            <View style={styles.greetingTitleRow}>
              <Text style={styles.greetingTitle}>{GREETING_TEXT[timeSlot()]}</Text>
              {/* 시간대별 아이콘 — 새벽 달 · 아침 해돋이 · 오후 해 · 저녁 노을 · 밤 달별 */}
              {timeSlot() === 'dawn' ? (
                <Moon size={20} color="#9AA8D8" strokeWidth={2} />
              ) : timeSlot() === 'morning' ? (
                <Sunrise size={20} color={colors.sun} strokeWidth={2} />
              ) : timeSlot() === 'afternoon' ? (
                <Sun size={20} color={colors.sun} strokeWidth={2} />
              ) : timeSlot() === 'evening' ? (
                <Sunset size={20} color="#E8935E" strokeWidth={2} />
              ) : (
                <MoonStar size={20} color="#7E8EC9" strokeWidth={2} />
              )}
            </View>
            <Text style={styles.greetingSub}>
              {isMonday
                ? '주일의 은혜를 품고, 새로운 한 주를 힘차게 시작해 봐요.'
                : serviceOver
                  ? '은혜로운 주일 보내셨나요? 오늘도 평안하시길 바랍니다.'
                  : isSunday
                    ? '복된 주일입니다. 기쁜 마음으로 예배의 자리로 나아가요.'
                    : GREETING_SUB[timeSlot()]}
            </Text>
          </View>
          <View style={styles.headBtns}>
            <Pressable style={styles.bellBtn} onPress={() => router.push('/alerts')} hitSlop={6}>
              <Bell size={20} color={colors.title} strokeWidth={1.9} />
              {hasUnreadAlerts ? <View style={styles.bellDot} /> : null}
            </Pressable>
            {/* 앱이 낯선 분이 언제든 찾을 수 있게 물음표를 종 오른쪽에 둔다 */}
            <Pressable
              style={styles.bellBtn}
              onPress={() => router.push('/help')}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="앱 사용 안내서"
            >
              <CircleQuestionMark size={20} color={colors.title} strokeWidth={1.9} />
            </Pressable>
          </View>
        </View>
      </FadeInUp>


      {/* 2. 히어로 — 주중엔 오늘의 말씀, 주일엔 주일예배 안내 */}
      <FadeInUp delay={40}>
        <View style={[styles.heroWrap, shadows.hero]}>
          {showService ? (
            // 주일예배 안내도 시간대별 배경을 쓴다 (아침 예배 시간엔 아침 그림)
            <PhotoSlot uri={sb.uri} tone="deep" style={styles.hero}>
              {/* 어두운 사진엔 위·아래 그늘, 밝은 수채화엔 왼쪽 흰 바탕.
                  성탄 배경처럼 밝은 그림에 그늘을 덮으면 진한 남색 글씨가
                  오히려 바탕에 묻힌다(교회 이름·시간 줄이 안 보였다).
                  글씨가 놓이는 왼쪽만 흰빛으로 받치고, 별과 구유가 있는
                  오른쪽은 그대로 둔다. */}
              <LinearGradient
                colors={
                  sb.dark
                    ? ['rgba(10,26,52,0.55)', 'rgba(10,26,52,0.04)', 'rgba(10,26,52,0.50)']
                    : ['rgba(255,255,255,0)', 'rgba(255,255,255,0)', 'rgba(255,255,255,0)']
                }
                locations={[0, 0.42, 1]}
                style={StyleSheet.absoluteFill}
              />
              <View style={styles.heroTopRow}>
                {/* 배너에 예배 이름이 크게 적혀 있으면 같은 말을 배지로 또
                    붙이지 않는다 — 그림이 칩에 가려 좁아 보였다. */}
                {special?.artOnly && !special.over ? (
                  <View />
                ) : (
                  <View style={[styles.heroBadge, !sb.dark && styles.heroBadgeDark]}>
                    <Text style={styles.heroBadgeText}>
                      {special ? special.name : isMonday ? '지난 주일' : '주일예배'}
                    </Text>
                  </View>
                )}
                <Text style={[styles.heroDate, !sb.dark && styles.heroDateDark]}>
                  {todayLabel()}
                </Text>
              </View>
              <View style={styles.heroBottom}>
                <Text style={[styles.heroRef, !sb.dark && styles.heroRefDark]}>
                  {/* 예배 시각은 맨 위 줄에 둔다 — 본문과 한 줄에 붙여 놓으면
                      읽을 것이 뭉쳐 보인다. 배너를 쓰는 날은 그림이 예배
                      이름을 말하므로, 이 줄에 시각과 말씀을 함께 적는다. */}
                  {special && !special.over
                    ? special.artOnly
                      ? [special.times, special.scripture].filter(Boolean).join(' · ')
                      : special.eyebrow || special.times || churchInfo.nameKo
                    : churchInfo.nameKo}
                </Text>
                {/* 금빛 한 줄 — 본문과 시간·장소. 교회에서 보내주신 시안의 결을 따른다. */}
                {special && !special.over && !special.artOnly && (
                  <Text style={[styles.heroScripture, sb.dark && styles.heroScriptureOnDark]}>
                    {special.scripture}
                  </Text>
                )}
                {/* 배너가 예배 이름을 크게 적고 있는 날은 큰 글씨를 겹치지
                    않게 비운다 — 예배가 끝난 뒤 인사는 그대로 나온다. */}
                {!(special && !special.over && special.artOnly) && (
                  <Text style={[styles.heroVerse, !sb.dark && styles.heroVerseDark]}>
                    {/* 줄을 억지로 끊지 않는다 — 글씨를 19.5로 줄이면서 한 줄에
                        들어가는 말까지 두 줄로 내려가 가운데가 비어 보였다.
                        넘치는 말만 끊어 둔다(끊을 자리를 글자 수에 맡기면
                        "예배로 함께 / 나아가요"처럼 엉뚱한 데서 갈린다). */}
                    {special
                      ? special.over
                        ? '은혜로운 예배였기를 바랍니다'
                        : special.heroLine
                      : isMonday
                        ? '주일의 은혜가 한 주간 이어지기를'
                        : serviceOver
                          ? '은혜로운 예배였기를 바랍니다'
                          : (weekHeroVerse ?? '오늘은 주일입니다\n예배로 함께 나아가요')}
                  </Text>
                )}
                <Text style={[styles.sundayTimes, !sb.dark && styles.sundayTimesDark]}>
                  {special
                    ? special.over
                      ? [special.scripture, special.times].filter(Boolean).join(' · ')
                      : ''
                    : isMonday
                      ? '어제 받은 말씀을 품고 한 주를 시작해요'
                      : weekServiceHeading
                        ? weekServiceHeading
                        : `${sundayTimes} · 본당`}
                </Text>
                {/* 야외예배·체육대회는 온라인 중계가 없다 — 버튼 자체를 숨긴다. */}
                {!noOnlineService && (
                  <View style={styles.heroBtnRow}>
                    {/* 1부는 온라인 중계가 없어 2부만 안내한다.
                        예배가 끝난 뒤(주일 오후~월요일)에는 재생목록 페이지가 아니라
                        가장 최근 설교 영상을 바로 튼다 — 등록된 영상이 아직 없을
                        때만 재생목록으로 안내한다. */}
                    <Pressable
                      style={[styles.heroBtn, !sb.dark && styles.heroBtnDark]}
                      onPress={() => {
                        if (!liveEnded) return openLiveWorship();
                        // 특별예배는 끝난 직후라 아직 설교 목록에 없다 —
                        // 교회 유튜브로 바로 보낸다(방금 끝난 중계가 거기 남는다)
                        if (special) return openLiveWorship();
                        if (latestSermon) return playSermon(latestSermon);
                        return openWorshipReplay();
                      }}
                    >
                      <Text style={[styles.heroBtnText, !sb.dark && styles.heroBtnTextDark]}>
                        {special
                          ? special.over
                            ? `▶ ${special.name} 다시보기`
                            : '▶ 예배 참여하기'
                          : liveEnded
                            ? '▶ 주일 온라인예배 다시보기'
                            : isSingleServiceWeek
                              ? '▶ 온라인예배'
                              : '▶ 2부 온라인예배'}
                      </Text>
                    </Pressable>
                    {/* 특별예배는 평일에 드려 홈 바로가기에 말씀 칸이 없다 —
                        예배 중에 본문을 열 수 있게 단추를 나란히 둔다. */}
                    {special && !special.over && (
                      <Pressable
                        style={[
                          styles.heroBtn,
                          sb.dark ? styles.heroBtnGhost : styles.heroBtnGhostLight,
                        ]}
                        onPress={() =>
                          router.push(
                            special.verseDate ? `/verse/${special.verseDate}` : '/word',
                          )
                        }
                        accessibilityRole="button"
                        accessibilityLabel="오늘의 말씀 보기"
                      >
                        <Text
                          style={[
                            styles.heroBtnText,
                            sb.dark ? styles.heroBtnGhostText : styles.heroBtnGhostTextLight,
                          ]}
                        >
                          말씀 보기
                        </Text>
                      </Pressable>
                    )}
                  </View>
                )}
              </View>
            </PhotoSlot>
          ) : (
            // 기본(밝은) 배경일 땐 진한 남색 글씨가 또렷하다.
            // 관리자가 어두운 사진을 넣으면 흰 글씨 + 어두운 덮개로 전환.
            <PhotoSlot uri={verse.imageUrl ?? bg.uri} tone="deep" style={styles.hero}>
              {verse.imageUrl ? (
                <LinearGradient colors={[...scrim]} style={StyleSheet.absoluteFill} />
              ) : null}
              <View style={styles.heroTopRow}>
                <View style={[styles.heroBadge, !verse.imageUrl && !bg.dark && styles.heroBadgeDark]}>
                  <Text style={styles.heroBadgeText}>
                    {verse.restWeek
                      ? '오늘의 말씀 · 생명의 삶'
                      : verse.passageTitle?.includes('새벽예배')
                        ? '오늘의 말씀 · 새벽예배'
                        : '오늘의 말씀'}
                  </Text>
                </View>
                <Text style={[styles.heroDate, !verse.imageUrl && !bg.dark && styles.heroDateDark]}>
                  {todayLabel()}
                </Text>
              </View>
              <View style={styles.heroBottom}>
                {/* 관리자가 올린 사진(verse.imageUrl)은 밝기를 가리지 않아
                    흰 글씨가 묻힐 수 있다 — 뒤에 반투명 어두운 패널을 깔아
                    어떤 사진이 와도 늘 또렷하게 */}
                <View style={verse.imageUrl ? styles.heroTextPanelDark : undefined}>
                  {/* 안식 주간 — 왜 새벽예배 본문이 아닌지 먼저 알려드린다 */}
                  {!!verse.restNote && (
                    <Text
                      style={[
                        styles.heroRestNote,
                        !verse.imageUrl && !bg.dark && styles.heroRestNoteDark,
                      ]}
                    >
                      {verse.restNote}
                    </Text>
                  )}
                  <Text style={[styles.heroRef, !verse.imageUrl && !bg.dark && styles.heroRefDark]}>
                    {verse.reference}
                  </Text>
                  <Text
                    style={[styles.heroVerse, !verse.imageUrl && !bg.dark && styles.heroVerseDark]}
                    numberOfLines={2}
                  >
                    {verse.heroText}
                  </Text>
                </View>
                <View style={styles.heroBtnRow}>
                  <Pressable
                    style={[styles.heroBtn, !verse.imageUrl && !bg.dark && styles.heroBtnDark]}
                    onPress={() => router.push('/word')}
                  >
                    <Text
                      style={[
                        styles.heroBtnText,
                        !verse.imageUrl && !bg.dark && styles.heroBtnTextDark,
                      ]}
                    >
                      말씀 보기
                    </Text>
                  </Pressable>
                  {/* 그날 설교가 없으면 단추를 아예 안 보여준다 — 안식 주간처럼
                      새벽예배가 없는 주에 눌러 봐야 "준비 중"만 떴다. */}
                  {!!sermonUrl && (
                  <Pressable
                    style={[styles.heroBtn, !verse.imageUrl && !bg.dark && styles.heroBtnDark]}
                    // 설교는 이 카드에서 바로 튼다 — 화면을 옮기면 "말씀 보기"와
                    // 가는 곳이 같아져 두 단추가 같은 일처럼 보였다.
                    // 유튜브 주소·폰 앱은 예전처럼 밖에서 열고, 아직 안 올라온
                    // 날은 준비 중이라고 알린다.
                    onPress={playInline ? sermon.toggle : () => playSermonAudio(sermonUrl, sermonTitle)}
                  >
                    <Text
                      style={[
                        styles.heroBtnText,
                        !verse.imageUrl && !bg.dark && styles.heroBtnTextDark,
                      ]}
                    >
                      {sermon.playing
                        ? '⏸ 설교 멈춤'
                        : sermon.loading
                          ? '설교 켜는 중…'
                          : '설교 듣기'}
                    </Text>
                  </Pressable>
                  )}
                </View>
                {/* 듣는 동안 어디쯤인지 — 한 번이라도 튼 뒤에만 나온다.
                    막대를 손가락으로 끌어 듣던 자리를 옮길 수 있다(얇은 막대는
                    잡기 어려워 위아래로 여유를 둔 자리를 함께 만든다). */}
                {sermon.active && (
                  <View style={styles.heroPlayRow}>
                    <View
                      style={styles.heroPlayGrab}
                      onLayout={(e) => setPlayW(e.nativeEvent.layout.width)}
                      onStartShouldSetResponder={() => true}
                      onMoveShouldSetResponder={() => true}
                      onResponderGrant={(e) =>
                        playW > 0 && sermon.seek(e.nativeEvent.locationX / playW)
                      }
                      onResponderMove={(e) =>
                        playW > 0 && sermon.seek(e.nativeEvent.locationX / playW)
                      }
                    >
                      <View
                        style={[
                          styles.heroPlayTrack,
                          !verse.imageUrl && !bg.dark && styles.heroPlayTrackDark,
                        ]}
                      >
                        <View
                          style={[
                            styles.heroPlayFill,
                            !verse.imageUrl && !bg.dark && styles.heroPlayFillDark,
                            {
                              width: `${
                                Number.isFinite(sermon.total) && sermon.total > 0
                                  ? Math.min(sermon.at / sermon.total, 1) * 100
                                  : 0
                              }%`,
                            },
                          ]}
                        />
                      </View>
                    </View>
                    <Text
                      style={[
                        styles.heroPlayTime,
                        !verse.imageUrl && !bg.dark && styles.heroPlayTimeDark,
                      ]}
                    >
                      {mmss(sermon.at)} / {mmss(sermon.total)}
                    </Text>
                  </View>
                )}
              </View>
            </PhotoSlot>
          )}
        </View>
      </FadeInUp>

      {/* 2-1. 연말에만 — 내년 기도제목. 종이 주보에 끼워 나눠드린 양식과 같은
          것이라, 종이를 못 받으셨거나 잃어버리신 분이 여기서 내신다.
          히어로 바로 아래 — 주보 공지를 보고 들어오신 분이 첫 화면에서
          찾으시게. 12월·1월에만 보이고 지나면 저절로 사라진다. */}
      {yearlySeason.open && (
        <FadeInUp delay={60}>
          <Pressable
            style={styles.yearlyCard}
            onPress={() => router.push('/pray-request?kind=yearly')}
          >
            <View style={styles.yearlyChip}>
              <Text style={styles.yearlyChipText}>{yearlySeason.year}</Text>
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.yearlyLabel}>{yearlySeason.year}년 기도제목</Text>
              <Text style={styles.yearlySub} numberOfLines={1}>
                {yearlySeason.deadline}까지 · 목사님이 한 해 동안 함께 기도합니다
              </Text>
            </View>
            <Text style={styles.yearlyArrow}>›</Text>
          </Pressable>
        </FadeInUp>
      )}

      {/* 3. 오늘의 한눈에 — 4열 빠른 메뉴 */}
      <FadeInUp delay={80}>
        <Text style={styles.sectionTitle}>
          {isMonday ? '주일 다시 보기' : isSunday ? '오늘 예배' : '한눈에 보기'}
        </Text>
        <View style={styles.quickRow}>
          {quickMenu.map((m) => (
            <Pressable key={m.key} style={[styles.quickCard, shadows.card]} onPress={m.onPress}>
              <View style={[styles.quickChip, { backgroundColor: m.chipBg }]}>{m.icon}</View>
              <Text style={styles.quickLabel}>{m.label}</Text>
              {/* 지난번 본 뒤로 새로 올라온 것이 있으면 빨간 점 —
                  그 안에서 새 탭을 열어 보면 사라진다 */}
              {groupIsNew(m.key) && <NewDot style={styles.quickDot} />}
            </Pressable>
          ))}
        </View>
      </FadeInUp>

      {/* 4. 다가오는 일정 */}
      {nextEvent && (
        <FadeInUp delay={120}>
          <View style={styles.sectionRow}>
            <Text style={styles.sectionTitle}>다가오는 일정</Text>
            <Pressable hitSlop={8} onPress={() => router.push('/calendar')}>
              <Text style={styles.sectionLink}>전체 달력 ›</Text>
            </Pressable>
          </View>
          {/* 배경 없이 날짜 박스 + D-day 배지의 깔끔한 카드 */}
          <Pressable
            style={[styles.eventPlain, shadows.card]}
            onPress={() => {
              // 일정이 하나이고 상세 링크가 있으면 바로 열고, 여러 개면 달력으로
              if (nextDayEvents.length === 1 && nextEvent.url) {
                router.push({
                  pathname: '/browser',
                  params: { url: nextEvent.url, t: nextEvent.title },
                });
              } else {
                router.push('/calendar');
              }
            }}
          >
            <View style={styles.eventDateBox}>
              <Text style={styles.eventDateBoxMonth}>{nextMonth}월</Text>
              <Text style={styles.eventDateBoxDay}>{nextDay}</Text>
            </View>
            <View style={{ flex: 1 }}>
              {/* 제목만 깔끔하게 — 요일·시간·장소 설명은 표시하지 않는다 */}
              {nextDayEvents.map((e, i) => (
                <Text
                  key={e.id}
                  style={[styles.eventPlainTitle, i === 0 ? undefined : styles.eventRow]}
                  numberOfLines={1}
                >
                  {e.title}
                </Text>
              ))}
            </View>
            <View style={styles.ddayChip}>
              <Text style={styles.ddayChipText}>{ddayLabel}</Text>
            </View>
          </Pressable>
        </FadeInUp>
      )}

      {/* 5. 최근 설교 — 주일에는 예배(온라인 예배)와 겹쳐 보여 숨긴다.
          맨 아래에 둔다 — 홈에서 가장 자주 쓰는 오늘의 말씀·다가오는 일정이
          먼저 보여야 해서. */}
      {featured && !isSunday && (
        <FadeInUp delay={160}>
          <Text style={styles.sectionTitle}>최근 설교</Text>
          <Pressable
            style={[styles.sermonWrap, shadows.imageCard]}
            onPress={() => playSermon(featured)}
          >
            <PhotoSlot
              uri={thumb}
              alt={featured.title}
              tone="deep"
              style={styles.sermonCard}
              onError={() => setThumbFailed(true)}
              contentPosition={YT_TOP}
            >
              {/* 유튜브 섬네일에 이미 설교 제목·강사가 박혀 있어 글씨를 덧씌우지
                  않는다. 섬네일이 없어 그림이 대신 나올 때만 제목을 보여준다. */}
              {showSermonText && (
                <>
                  <LinearGradient colors={[...scrim]} style={StyleSheet.absoluteFill} />
                  <View style={styles.sermonBottom}>
                    <Text style={styles.sermonTitle} numberOfLines={2}>
                      {featured.title}
                    </Text>
                    <Text style={styles.sermonMeta}>
                      {[featured.subtitle, featured.preacher].filter(Boolean).join(' · ')}
                    </Text>
                  </View>
                </>
              )}
              {/* 섬네일 오른쪽에 제목·강사가 들어가므로 왼쪽 아래 구석에 작게 —
                  제목을 대신 얹는 경우에는 그 글씨를 피해 오른쪽으로 */}
              <View style={[styles.playBtn, showSermonText ? styles.playBtnRight : styles.playBtnLeft]}>
                <Play size={17} color={colors.primary} fill={colors.primary} strokeWidth={0} />
              </View>
            </PhotoSlot>
          </Pressable>
        </FadeInUp>
      )}
      <ListEnd />
    </ScrollView>
      <MoreBelow
        visible={scroll.more}
        onPress={() => scrollRef.current?.scrollTo({ y: scroll.nextY(), animated: true })}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screenWrap: { flex: 1, backgroundColor: colors.screenBg },
  screen: { flex: 1, backgroundColor: colors.screenBg },
  content: { paddingHorizontal: 20, paddingBottom: 24 },

  greetingRow: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: 12 },
  headBtns: { flexDirection: 'row', gap: 8 },
  greetingTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  greetingTitle: {
    fontFamily: font.extraBold,
    fontSize: 21,
    letterSpacing: -0.4,
    color: colors.title,
  },
  greetingSub: {
    marginTop: 4,
    fontFamily: font.medium,
    fontSize: 13.5,
    lineHeight: 18,
    // 문구가 한 줄이어도 두 줄 자리를 잡아 둔다 — 시간대마다 카드가
    // 오르락내리락하지 않고 늘 같은 위치에 있게
    minHeight: 36,
    color: colors.muted,
  },
  bellBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.card,
    alignItems: 'center',
    justifyContent: 'center',
    ...shadows.card,
  },
  bellDot: {
    position: 'absolute',
    top: 10,
    right: 11,
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: colors.badge,
    borderWidth: 1.5,
    borderColor: colors.card,
  },

  heroWrap: { borderRadius: 22, marginBottom: 8 },
  // 높이·글씨를 한 단계씩 줄였다 — 그만큼을 연말 기도제목 줄이 쓰고,
  // 날마다 보는 다가오는 일정·최근 설교는 내려가지 않는다.
  hero: { borderRadius: 22, minHeight: 178, padding: 16, justifyContent: 'space-between' },
  heroTopRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  heroBadge: {
    backgroundColor: 'rgba(10,26,52,0.45)',
    borderRadius: 20,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  heroBadgeText: { fontFamily: font.bold, fontSize: 12, color: '#FFFFFF', ...textShadow },
  heroDate: {
    fontFamily: font.medium,
    fontSize: 12.5,
    color: '#FFFFFF',
    // 배지와 같은 짙은 반투명 바탕 — 밝은 사진 위에서도 날짜가 또렷하게
    backgroundColor: 'rgba(10,26,52,0.45)',
    borderRadius: 20,
    paddingHorizontal: 11,
    paddingVertical: 5,
    overflow: 'hidden',
    ...textShadow,
  },
  heroBottom: { marginTop: 7 },
  heroTextPanelDark: {
    alignSelf: 'flex-start',
    backgroundColor: 'rgba(10,22,44,0.52)',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: 10,
  },
  heroRef: {
    fontFamily: font.bold,
    fontSize: 12.5,
    color: 'rgba(255,255,255,0.85)',
    marginBottom: 6,
    ...textShadow,
  },
  // 안식 주간 안내 — 본문 표기 바로 위에 작게
  heroRestNote: {
    fontFamily: font.bold,
    fontSize: 12,
    color: 'rgba(255,255,255,0.92)',
    marginBottom: 4,
    ...textShadow,
  },
  heroRestNoteDark: { color: colors.primary },
  // 시안의 금빛 줄 — 본문과 시간을 한 줄에
  heroScripture: {
    fontFamily: font.extraBold,
    fontSize: 13.5,
    // 밝은 그림 위에서는 다른 글씨와 같은 남색으로 둔다 — 색이 하나 줄면
    // 카드가 덜 복잡해 보인다. 어두운 그림 위는 아래 OnDark 가 맡는다.
    color: '#1F3A5F',
    marginBottom: 7,
    textShadowColor: 'rgba(255,255,255,0.95)',
    textShadowRadius: 7,
    textShadowOffset: { width: 0, height: 0 },
  },
  // 어두운 사진 위에서는 같은 짙은 금빛이 배경에 묻힌다(송구영신 숲 사진).
  // 밝은 금빛으로 올리고 그림자도 어둡게 바꿔 글자가 떠 보이게 한다.
  heroScriptureOnDark: {
    fontSize: 14.5,
    color: '#FFD98A',
    // 숲 사진은 자리마다 밝기가 달라(햇살 줄기) 글씨 색만 바꿔서는 안 된다 —
    // 글자 뒤에 어두운 바탕을 깔아 어디에 놓이든 또렷하게 읽히게 한다.
    backgroundColor: 'rgba(0,0,0,0.6)',
    alignSelf: 'flex-start',
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 9,
    overflow: 'hidden',
    textShadowColor: 'rgba(0,0,0,0.6)',
    textShadowRadius: 4,
    textShadowOffset: { width: 0, height: 1 },
  },
  heroVerse: {
    fontFamily: font.extraBold,
    fontSize: 19.5,
    lineHeight: 28,
    color: '#FFFFFF',
    marginBottom: 8,
    ...textShadow,
  },
  heroBtn: {
    alignSelf: 'flex-start',
    backgroundColor: '#FFFFFF',
    borderRadius: 11,
    paddingHorizontal: 16,
    paddingVertical: 9,
  },
  heroBtnText: { fontFamily: font.bold, fontSize: 13, color: colors.primary },
  heroBtnRow: { flexDirection: 'row', gap: 9 },
  // 설교를 듣는 동안 나오는 진행 막대 (홈 카드 안)
  heroPlayRow: { flexDirection: 'row', alignItems: 'center', gap: 9, marginTop: 9 },
  // 막대는 얇게 두되 손가락이 닿는 자리는 넉넉하게
  heroPlayGrab: { flex: 1, paddingVertical: 9, justifyContent: 'center' },
  heroPlayTrack: {
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255,255,255,0.38)',
    overflow: 'hidden',
  },
  heroPlayFill: { height: 4, borderRadius: 2, backgroundColor: '#FFFFFF' },
  // 밝은 기본 배경에서는 흰 막대가 안 보인다 — 진한 남색으로
  heroPlayTrackDark: { backgroundColor: 'rgba(23,64,110,0.22)' },
  heroPlayFillDark: { backgroundColor: '#17406E' },
  heroPlayTime: { fontFamily: font.medium, fontSize: 11.5, color: '#FFFFFF' },
  heroPlayTimeDark: { color: '#17406E' },

  // 밝은 기본 배경용 — 진한 남색 글씨 + 흰 광택(그림 위에서도 또렷하게)
  heroBadgeDark: { backgroundColor: 'rgba(18,50,91,0.75)' },
  // 밝은 사진 위에서는 바탕을 조금 더 진하게 (글씨는 그대로 흰색)
  heroDateDark: { backgroundColor: 'rgba(10,26,52,0.62)' },
  heroRefDark: {
    color: '#1F3A5F',
    textShadowColor: 'rgba(255,255,255,0.95)',
    textShadowRadius: 7,
    textShadowOffset: { width: 0, height: 0 },
  },
  heroVerseDark: {
    color: '#11161F',
    textShadowColor: 'rgba(255,255,255,0.95)',
    textShadowRadius: 9,
    textShadowOffset: { width: 0, height: 0 },
  },
  // 밝은 배경에서는 단색 남색이 수채화 위에서 무겁게 튀므로,
  // 젖빛 유리 느낌의 반투명 흰 버튼 + 남색 글씨 + 얇은 테두리로.
  heroBtnDark: {
    backgroundColor: 'rgba(255,255,255,0.72)',
    borderWidth: 1,
    borderColor: 'rgba(23,64,110,0.3)',
  },
  heroBtnTextDark: { color: '#17406E' },
  sundayTimesDark: {
    color: '#1F3A5F',
    textShadowColor: 'rgba(255,255,255,0.95)',
    textShadowRadius: 7,
    textShadowOffset: { width: 0, height: 0 },
  },
  heroBtnGhostLight: {
    backgroundColor: 'rgba(18,50,91,0.08)',
    borderColor: 'rgba(18,50,91,0.45)',
  },
  heroBtnGhostTextLight: { color: '#122B4F' },
  heroBtnGhost: {
    backgroundColor: 'rgba(255,255,255,0.14)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.45)',
  },
  heroBtnGhostText: { color: '#FFFFFF' },
  sundayTimes: {
    fontFamily: font.medium,
    fontSize: 12.5,
    color: 'rgba(255,255,255,0.9)',
    marginBottom: 11,
    ...textShadow,
  },

  // 연말 기도제목 카드 — 종이 양식과 같은 짙은 초록·미색
  yearlyCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    backgroundColor: '#FBFAF4',
    borderWidth: 1,
    borderColor: '#D9D6C6',
    borderRadius: 14,
    paddingVertical: 11,
    paddingHorizontal: 13,
    marginTop: 4,
    marginBottom: 14,
  },
  yearlyLabel: { fontFamily: font.bold, fontSize: 14.5, color: '#38513F' },
  yearlySub: { fontFamily: font.regular, fontSize: 12, color: '#6E7A68', marginTop: 2 },
  yearlyChip: {
    backgroundColor: '#38513F',
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  yearlyChipText: { fontFamily: font.bold, fontSize: 12, color: '#FFFFFF', letterSpacing: 0.5 },
  yearlyArrow: { fontFamily: font.bold, fontSize: 20, color: '#A8B5A4', marginTop: -2 },
  sectionTitle: {
    fontFamily: font.extraBold,
    fontSize: 15.5,
    color: colors.title,
    marginBottom: 7,
  },
  sectionRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
  },
  sectionLink: { fontFamily: font.bold, fontSize: 12.5, color: colors.primary },
  quickRow: { flexDirection: 'row', gap: 10, marginBottom: 8 },
  quickCard: {
    flex: 1,
    backgroundColor: colors.card,
    borderRadius: 15,
    paddingVertical: 9,
    alignItems: 'center',
    gap: 6,
  },
  // 새로 올라온 것이 있다는 점 — 카드 오른쪽 위
  quickDot: { position: 'absolute', top: 8, right: 8 },
  quickChip: {
    width: 38,
    height: 38,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickLabel: { fontFamily: font.medium, fontSize: 12, color: colors.body },

  eventWrap: { borderRadius: 18, marginBottom: 22 },
  eventPlain: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    backgroundColor: colors.card,
    borderRadius: 14,
    padding: 9,
    marginBottom: 8,
  },
  eventDateBox: {
    width: 42,
    height: 42,
    borderRadius: 12,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  eventDateBoxMonth: { fontFamily: font.bold, fontSize: 10.5, color: 'rgba(255,255,255,0.85)' },
  eventDateBoxDay: { fontFamily: font.extraBold, fontSize: 18, color: '#FFFFFF', marginTop: 0 },
  eventPlainCaption: { fontFamily: font.medium, fontSize: 11.5, color: colors.muted },
  eventPlainTitle: { fontFamily: font.extraBold, fontSize: 15, color: colors.title },
  ddayChip: {
    backgroundColor: colors.tagBlueBg,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  ddayChipText: { fontFamily: font.bold, fontSize: 11.5, color: colors.primary },
  eventCard: { borderRadius: 18, minHeight: 100, justifyContent: 'center' },
  eventTextCol: { paddingHorizontal: 18, paddingVertical: 16, gap: 2 },
  eventRow: { marginTop: 7 },
  eventDate: { fontFamily: font.bold, fontSize: 12, color: 'rgba(255,255,255,0.85)', ...textShadow },
  eventTitle: { fontFamily: font.extraBold, fontSize: 16.5, color: '#FFFFFF', ...textShadow },
  eventDetail: { fontFamily: font.medium, fontSize: 12.5, color: 'rgba(255,255,255,0.85)', ...textShadow },
  // 밝은 기본 배경용 — 진한 남색 글씨
  eventDateDark: { color: '#1D5C9E', textShadowColor: 'transparent', textShadowRadius: 0 },
  eventTitleDark: { color: '#122B4F', textShadowColor: 'transparent', textShadowRadius: 0 },
  eventDetailDark: { color: '#17406E', textShadowColor: 'transparent', textShadowRadius: 0 },

  sermonWrap: { borderRadius: 18 },
  sermonCard: { borderRadius: 18, aspectRatio: 2.4, justifyContent: 'flex-end' },
  playBtn: {
    position: 'absolute',
    bottom: 12,
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: 'rgba(255,255,255,0.94)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingLeft: 2,
  },
  // 섬네일이 보일 때는 글씨가 없는 왼쪽(인물 쪽), 제목을 대신 얹을 때는 반대쪽
  playBtnLeft: { left: 12 },
  playBtnRight: { right: 12 },
  sermonBottom: { padding: 16 },
  sermonTitle: { fontFamily: font.extraBold, fontSize: 15.5, color: '#FFFFFF', ...textShadow },
  sermonMeta: {
    marginTop: 4,
    fontFamily: font.medium,
    fontSize: 12.5,
    color: 'rgba(255,255,255,0.85)',
    ...textShadow,
  },
});
