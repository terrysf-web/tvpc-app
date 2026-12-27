import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { NewDot } from './NewDot';
import { colors, font } from '../theme';

interface Props<K extends string> {
  /** dot: 그 탭에 새로 올라온 것이 있으면 이름 옆에 빨간 점 */
  tabs: { key: K; label: string; dot?: boolean }[];
  active: K;
  onChange: (key: K) => void;
}

/**
 * 세그먼트 탭 — 활성: 파란 텍스트 + 2.5px 언더라인, 비활성: #8B9099
 *
 * 탭이 많으면 칸을 똑같이 나누던 방식으로는 이름이 두 줄로 꺾이고 옆 탭과
 * 맞붙는다("설교 녹 / 음", "예배시간섬김이 안내"). 네 개까지는 화면을
 * 고르게 나누고, 그보다 많으면 이름 길이대로 두고 옆으로 밀어 보게 한다.
 */
export function SegmentTabs<K extends string>({ tabs, active, onChange }: Props<K>) {
  const scrollable = tabs.length > 4;
  const ref = React.useRef<ScrollView>(null);
  // 탭마다 가로 위치를 적어 두었다가, 고른 탭이 화면 밖이면 끌어온다
  const xs = React.useRef<Record<string, { x: number; w: number }>>({});
  const viewW = React.useRef(0);

  React.useEffect(() => {
    if (!scrollable) return;
    const at = xs.current[active];
    if (!at || !viewW.current) return;
    const pad = 16;
    const target = at.x + at.w / 2 - viewW.current / 2;
    ref.current?.scrollTo({ x: Math.max(0, target - pad), animated: true });
  }, [active, scrollable]);

  const items = tabs.map((t) => {
    const on = t.key === active;
    return (
      <Pressable
        key={t.key}
        style={[styles.tab, scrollable ? styles.tabWide : styles.tabEven]}
        onPress={() => onChange(t.key)}
        onLayout={(e) => {
          xs.current[t.key] = { x: e.nativeEvent.layout.x, w: e.nativeEvent.layout.width };
        }}
        accessibilityRole="tab"
        accessibilityState={{ selected: on }}
      >
        <View style={styles.labelRow}>
          <Text numberOfLines={1} style={[styles.label, on && styles.labelActive]}>
            {t.label}
          </Text>
          {t.dot && <NewDot style={styles.tabDot} />}
        </View>
        <View style={[styles.underline, on && styles.underlineActive]} />
      </Pressable>
    );
  });

  if (!scrollable) return <View style={styles.row}>{items}</View>;

  return (
    <View style={styles.row} onLayout={(e) => { viewW.current = e.nativeEvent.layout.width; }}>
      <ScrollView
        ref={ref}
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.scrollRow}
      >
        {items}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    backgroundColor: colors.card,
    borderBottomWidth: 1,
    borderBottomColor: colors.divider,
  },
  scrollRow: { paddingHorizontal: 4 },
  tab: { alignItems: 'center' },
  tabEven: { flex: 1 },
  // 이름 길이대로 두되, 손가락이 닿을 만큼은 넓힌다
  tabWide: { paddingHorizontal: 13, minWidth: 56 },
  labelRow: { flexDirection: 'row', alignItems: 'center' },
  // 점이 붙어도 이름이 가운데에서 밀리지 않게, 자리를 차지하지 않고 띄운다
  tabDot: { position: 'absolute', right: -11, top: -1 },
  label: {
    fontFamily: font.medium,
    fontSize: 14,
    color: colors.segInactive,
    paddingVertical: 12,
  },
  labelActive: {
    fontFamily: font.bold,
    color: colors.primary,
  },
  underline: {
    height: 2.5,
    alignSelf: 'stretch',
    backgroundColor: 'transparent',
  },
  underlineActive: {
    backgroundColor: colors.primary,
  },
});
