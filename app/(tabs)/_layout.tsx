import { Tabs } from 'expo-router';
import Bell from 'lucide-react-native/dist/esm/icons/bell.mjs';
import BookOpen from 'lucide-react-native/dist/esm/icons/book-open.mjs';
import Home from 'lucide-react-native/dist/esm/icons/house.mjs';
import MoreHorizontal from 'lucide-react-native/dist/esm/icons/ellipsis.mjs';
import PlayCircle from 'lucide-react-native/dist/esm/icons/circle-play.mjs';
import React from 'react';
import { Text, View, type ColorValue } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { NewDot } from '../../src/components/NewDot';
import { colors, font } from '../../src/theme';
import { useUnread } from '../../src/unread';

/**
 * 아이콘과 글자가 들어가는 높이 — 화면 아래 안전영역은 여기에 더한다.
 *
 * 글자를 아이콘 아래가 아니라 옆에 두면(tabBarLabelPosition:
 * 'beside-icon') 세로로 쌓이지 않아 훨씬 낮아도 된다 — 아이콘(21)과
 * 글자(줄높이 13)가 한 줄에 나란히 있으니 그 둘 중 큰 쪽(21) 기준으로
 * 위아래 여백만 더하면 된다: 위 여백 8 + 아이콘 21 + 아래 여백 8 = 37.
 * 여기가 모자라면 글자가 잘리지는 않고 위아래로 눌린 듯 보이니, 실기기
 * 확인 후 부족하면 이 값을 올린다.
 */
// 50~70대 교인이 가장 자주 누르는 자리다. 권장 44pt보다 낮아 자꾸 빗나갔다.
// 글씨를 아이콘 밑으로 내리면서 두 줄만큼 높인다.
//   위 여백 6 + 아이콘 21 + 사이 2 + 글씨 한 줄 17 + 아래 여백 8 = 54
// 여기에 여유 12를 더해 둔다. 58로 뒀더니 글씨 아랫부분이 잘렸다 —
// 한글은 받침까지 있어 글씨 크기보다 한 줄이 더 높다.
const BAR_H = 60;

/** 하단 5탭 — 홈 · 말씀 · 설교 · 소식 · 더보기 */
export default function TabsLayout() {
  // 높이를 숫자로 못 박으면, 아이폰 홈 화면 앱처럼 아래 안전영역(홈 인디케이터)이
  // 있는 기기에서 그 공간이 탭 높이를 잡아먹어 글자가 잘려 안 보인다.
  // 컴퓨터에서는 안전영역이 0이라 멀쩡해 보여 놓치기 쉽다.
  const insets = useSafeAreaInsets();
  // 새로 올라온 것이 있는 탭에 빨간 점 — 그 탭을 열면 사라진다
  const { groupIsNew } = useUnread();
  /**
   * 한 칸을 통째로 그린다 — 아이콘 위, 글씨 아래.
   *
   * 예전에는 react-navigation 의 글씨칸을 그대로 썼다. 그 칸이 한 줄 높이를
   * 11px 로 눌러 "홈"이 "호"로, "말씀"이 "막쓰"로 받침이 잘려 보였다.
   * 글씨를 아이콘 옆에 두면 칸 너비를 나눠 써서 "더보기"가 "더..."로 잘렸다.
   * 그래서 글씨칸을 끄고(tabBarShowLabel: false) 여기서 직접 쌓는다.
   */
  const tabItem = (
    icon: React.ReactNode,
    label: string,
    color: ColorValue,
    group?: string,
  ) => (
    <View style={{ alignItems: 'center', justifyContent: 'center', width: 72 }}>
      <View>
        {icon}
        {group && groupIsNew(group) && (
          <NewDot style={{ position: 'absolute', top: -2, right: -3 }} />
        )}
      </View>
      <Text
        numberOfLines={1}
        style={{ fontFamily: font.medium, fontSize: 12.5, lineHeight: 18, marginTop: 3, color }}
      >
        {label}
      </Text>
    </View>
  );
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.primary,
        tabBarInactiveTintColor: colors.tabInactive,
        tabBarStyle: {
          backgroundColor: colors.card,
          borderTopWidth: 1,
          borderTopColor: colors.divider,
          height: BAR_H + insets.bottom,
          paddingTop: 6,
          paddingBottom: 8 + insets.bottom,
          paddingHorizontal: 4,
        },
        // 글씨는 tabItem 이 그린다 — 위 주석 참고
        tabBarShowLabel: false,
        tabBarActiveBackgroundColor: 'transparent',
        sceneStyle: { backgroundColor: colors.screenBg },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: '홈',
          tabBarIcon: ({ color }) =>
            tabItem(<Home size={21} color={color} strokeWidth={1.9} />, '홈', color),
        }}
      />
      <Tabs.Screen
        name="word"
        options={{
          title: '말씀',
          tabBarIcon: ({ color }) =>
            tabItem(<BookOpen size={21} color={color} strokeWidth={1.9} />, '말씀', color, 'word'),
        }}
      />
      <Tabs.Screen
        name="sermon"
        options={{
          title: '설교',
          tabBarIcon: ({ color }) =>
            tabItem(<PlayCircle size={21} color={color} strokeWidth={1.9} />, '설교', color, 'sermon'),
        }}
      />
      <Tabs.Screen
        name="news"
        options={{
          title: '소식',
          tabBarIcon: ({ color }) =>
            tabItem(<Bell size={21} color={color} strokeWidth={1.9} />, '소식', color, 'news'),
        }}
      />
      <Tabs.Screen
        name="more"
        options={{
          title: '더보기',
          tabBarIcon: ({ color }) =>
            tabItem(<MoreHorizontal size={21} color={color} strokeWidth={1.9} />, '더보기', color),
        }}
      />
    </Tabs>
  );
}
