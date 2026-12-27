import ChevronDown from 'lucide-react-native/dist/esm/icons/chevron-down.mjs';
import React, { useCallback, useRef, useState } from 'react';
import {
  Animated,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { colors, font, shadows } from '../theme';

/** 끝에 이만큼 가까우면 다 본 것으로 친다(관성 스크롤이 한두 점 모자라게 멈춘다) */
const NEAR_END = 24;

/**
 * 아래에 더 있는지 지켜본다.
 *
 * 긴 화면에서 아래에 내용이 더 있다는 것을 모르고 지나치는 일이 있다.
 * 스크롤 자리와 내용 높이를 재어, 더 있으면 화살표를 띄우고 끝에 닿으면
 * 거둔다. 내용이 한 화면에 다 들어가면 아무것도 띄우지 않는다.
 */
export function useScrollMore() {
  const [more, setMore] = useState(false);
  const view = useRef(0);
  const content = useRef(0);
  const offset = useRef(0);

  const recheck = useCallback(() => {
    const left = content.current - view.current - offset.current;
    setMore(left > NEAR_END);
  }, []);

  const onScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const n = e.nativeEvent;
      offset.current = n.contentOffset.y;
      view.current = n.layoutMeasurement.height;
      content.current = n.contentSize.height;
      recheck();
    },
    [recheck],
  );

  const onLayout = useCallback(
    (e: LayoutChangeEvent) => {
      view.current = e.nativeEvent.layout.height;
      recheck();
    },
    [recheck],
  );

  const onContentSizeChange = useCallback(
    (_w: number, h: number) => {
      content.current = h;
      recheck();
    },
    [recheck],
  );

  /** 한 화면만큼 아래 — 끝까지 건너뛰지 않고 이어 읽게 한다 */
  const nextY = useCallback(() => offset.current + view.current - 48, []);

  return {
    more,
    nextY,
    /** ScrollView 에 그대로 펼쳐 넣는다 */
    props: { onScroll, onLayout, onContentSizeChange, scrollEventThrottle: 16 },
  };
}

/**
 * "아래에 더 있어요" 화살표 — 스크롤 영역 위에 떠 있다.
 * 누르면 한 화면만큼 내려간다. 끝에 닿으면 스르르 사라진다.
 */
export const MoreBelow = React.memo(function MoreBelow({
  visible,
  onPress,
}: {
  visible: boolean;
  onPress?: () => void;
}) {
  const fade = useRef(new Animated.Value(visible ? 1 : 0)).current;
  React.useEffect(() => {
    Animated.timing(fade, {
      toValue: visible ? 1 : 0,
      duration: 180,
      useNativeDriver: true,
    }).start();
  }, [visible, fade]);

  return (
    <Animated.View
      pointerEvents={visible ? 'box-none' : 'none'}
      style={[styles.wrap, { opacity: fade }]}
    >
      <Pressable style={[styles.pill, shadows.card]} onPress={onPress} hitSlop={8}>
        <ChevronDown size={18} color={colors.primary} strokeWidth={2.4} />
      </Pressable>
    </Animated.View>
  );
});

/** 맨 아래 — 더 없다는 표시. 스크롤 내용의 마지막에 둔다. */
export const ListEnd = React.memo(function ListEnd({ label = '여기까지입니다' }: { label?: string }) {
  return (
    <View style={styles.endRow}>
      <View style={styles.endLine} />
      <Text style={styles.endText}>{label}</Text>
      <View style={styles.endLine} />
    </View>
  );
});

const styles = StyleSheet.create({
  wrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 10,
    alignItems: 'center',
  },
  pill: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.card,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.divider,
  },
  endRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 6 },
  endLine: { flex: 1, height: 1, backgroundColor: colors.divider },
  endText: { fontFamily: font.medium, fontSize: 11.5, color: colors.muted },
});
