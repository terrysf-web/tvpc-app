import { LinearGradient } from 'expo-linear-gradient';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Image } from 'expo-image';
import { Animated, Platform, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { churchInfo } from '../churchInfo';
import { useCurrentMotto } from '../data/welcome';
import { isAppReady, onAppReady } from '../appBoot';
import { font } from '../theme';

/** 너무 빨리 사라지면 번쩍임으로 보인다 — 최소 표시 시간 */
const MIN_SHOW_MS = 1800;
/** 신호가 안 와도 이 시간이 지나면 치운다 (다른 화면 딥링크·통신 두절) */
const MAX_SHOW_MS = 4200;
/** 홈 화면 아이콘으로 다시 열 때 — 이만큼 이상 백그라운드에 있었으면 재생 */
const RESUME_AFTER_HIDDEN_MS = 1500;
/** 다시 열 때는 이미 다 준비돼 있으니 이만큼만 짧게 보여준다 */
const RESUME_SHOW_MS = 2000;
const FADE_MS = 260;

/**
 * 해마다 바뀌는 표어 배너 — 표어 배지("2027 교회 표어")에서 해를 읽어
 * 그 해 그림을 쓴다. 표어가 바뀌면 그림도 같이 바뀐다.
 * 그 해 그림이 없으면 마지막으로 올라간 그림을 그대로 쓴다(빈 자리보다 낫다).
 */
const BANNERS: Record<string, string> = {
  '2026': '/wall-banner-2026.jpg',
};
const BANNER_FALLBACK = '/wall-banner-2026.jpg';

function bannerFor(badge: string | undefined): string {
  const y = String(badge ?? '').match(/20\d\d/)?.[0] ?? '';
  return BANNERS[y] ?? BANNER_FALLBACK;
}

/**
 * 브랜드 스플래시 — 로고와 슬로건.
 * 처음 열 때는 앱이 첫 그림(말씀·배경)을 준비하는 동안 보이고,
 * 이미 떠 있는 앱을 홈 화면 아이콘으로 다시 열 때도(한참 뒤였다면) 잠깐 다시 보인다.
 *
 * 로고·이름·슬로건은 마운트 즉시 보인다. 표어(Firestore 조회 필요)는
 * 도착하면 그 자리에서 페이드인만 시킬 뿐, 스플래시를 치우는 시점은
 * 표어를 기다리지 않는다 — 새 표어를 아직 못 본 방문자에게는 어차피
 * WelcomeScreen(웰컴 화면)이 표어를 곧이어 크게 보여주므로 여기서
 * 표어를 기다렸다가 닫을 필요가 없다(첫 방문자에게는 순전히 낭비되는
 * 대기 시간이었다). 이미 본 표어라 웰컴 화면이 안 뜨는 재방문자는
 * useCurrentMotto가 기기 캐시를 먼저 동기로 읽어 오므로 대부분 즉시
 * 표어가 준비돼 있다.
 */
export function BrandSplash() {
  const [gone, setGone] = useState(Platform.OS !== 'web');
  const fade = useRef(new Animated.Value(1)).current;
  const mottoFade = useRef(new Animated.Value(0)).current;
  const born = useRef(Date.now());
  const appReadyRef = useRef(false);
  const hiddenRef = useRef(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const insets = useSafeAreaInsets();
  const motto = useCurrentMotto();

  const doTryHide = useCallback(() => {
    if (hiddenRef.current || !appReadyRef.current) return;
    if (hideTimer.current) clearTimeout(hideTimer.current);
    const wait = Math.max(0, MIN_SHOW_MS - (Date.now() - born.current));
    hideTimer.current = setTimeout(() => {
      hiddenRef.current = true;
      Animated.timing(fade, { toValue: 0, duration: FADE_MS, useNativeDriver: true }).start(() =>
        setGone(true),
      );
    }, wait);
  }, [fade]);

  // 표어는 도착하는 대로 그 자리에서 따로 페이드인 — 닫는 시점과는 무관하다
  useEffect(() => {
    if (Platform.OS !== 'web' || !motto) return;
    Animated.timing(mottoFade, { toValue: 1, duration: 220, useNativeDriver: true }).start();
  }, [motto, mottoFade]);

  useEffect(() => {
    if (gone) return;
    const onReady = () => {
      appReadyRef.current = true;
      doTryHide();
    };
    if (isAppReady()) onReady();
    const off = onAppReady(onReady);
    const cap = setTimeout(() => {
      // 안전판: 무슨 신호도 안 와도 이 시간이 지나면 강제로 치운다
      appReadyRef.current = true;
      doTryHide();
    }, MAX_SHOW_MS);
    return () => {
      off();
      clearTimeout(cap);
      if (hideTimer.current) clearTimeout(hideTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 앱이 뜬 채로 홈 화면 아이콘을 다시 눌러도(=탭이 앞으로 돌아옴) 표시되게
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    let hiddenAt: number | null = null;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        return;
      }
      if (hiddenAt != null && Date.now() - hiddenAt >= RESUME_AFTER_HIDDEN_MS) {
        born.current = Date.now();
        fade.setValue(1);
        setGone(false);
        setTimeout(() => {
          Animated.timing(fade, { toValue: 0, duration: FADE_MS, useNativeDriver: true }).start(() =>
            setGone(true),
          );
        }, RESUME_SHOW_MS);
      }
      hiddenAt = null;
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [fade]);

  if (gone) return null;

  return (
    <Animated.View style={[StyleSheet.absoluteFill, styles.wrap, { opacity: fade }]}>
      <LinearGradient
        colors={['#EFF5FB', '#F7FAFD']}
        style={StyleSheet.absoluteFill}
      />
      <View style={[StyleSheet.absoluteFill, styles.contentWrap]}>
        {/* 표어를 그대로 그림으로 옮긴 사진 배너 — 해마다 바뀐다 */}
        <View style={styles.banner}>
          <Image
            source={{ uri: bannerFor(motto?.badge) }}
            style={StyleSheet.absoluteFill}
            contentFit="cover"
          />
          {/* motto 도착 전에도 자리를 미리 잡아둔다 — 나중에 나타나며 배지가 밀리지 않게 */}
          <Animated.View style={[styles.mottoRow, { opacity: mottoFade }]}>
            {motto ? (
              <>
                <View style={styles.mottoBadge}>
                  <Text style={styles.mottoBadgeText}>{motto.badge}</Text>
                </View>
                <Text style={styles.mottoTitle}>{motto.title}</Text>
                <Text style={styles.mottoSubtitle}>{motto.subtitle}</Text>
              </>
            ) : null}
          </Animated.View>
        </View>
        {motto ? (
          <Animated.View style={[styles.below, { opacity: mottoFade }]}>
            <View style={styles.divider} />
            <Text style={styles.mottoVerse}>{motto.verse}</Text>
            <Text style={styles.mottoReference}>{motto.reference}</Text>
          </Animated.View>
        ) : (
          <View style={styles.below} />
        )}
        <View style={styles.lower}>
          {/* public/ 은 웹 루트로 그대로 나간다 — PC(USA) 공식 인장 */}
          <Image
            source={{ uri: '/pcusa_seal_3color_kor_lg.png' }}
            style={styles.logo}
            contentFit="contain"
          />
          <Text style={styles.name}>트라이밸리 장로교회</Text>
          <Text style={styles.slogan}>{churchInfo.slogan}</Text>
        </View>
        <Text style={[styles.foot, { marginBottom: Math.max(insets.bottom, 12) + 12 }]}>
          © {new Date().getFullYear()} {churchInfo.nameEn}
        </Text>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrap: { zIndex: 100 },
  contentWrap: { alignItems: 'stretch' },
  banner: {
    width: '100%',
    height: '38%',
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'flex-start',
  },
  mottoRow: { alignItems: 'center', paddingHorizontal: 24, paddingTop: 42 },
  mottoBadge: {
    backgroundColor: 'rgba(18,50,91,0.82)',
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 7,
    marginBottom: 14,
  },
  mottoBadgeText: { fontFamily: font.bold, fontSize: 13.5, color: '#FFFFFF' },
  mottoTitle: {
    fontFamily: 'NanumGothic-Bold',
    fontSize: 30,
    letterSpacing: -0.2,
    color: '#16233A',
    textShadowColor: 'rgba(255,255,255,0.85)',
    textShadowRadius: 12,
    textShadowOffset: { width: 0, height: 1 },
  },
  mottoSubtitle: {
    fontFamily: 'NanumGothic-Bold',
    fontSize: 22,
    color: '#1E5AA8',
    marginTop: 5,
    letterSpacing: 0.2,
    textShadowColor: 'rgba(255,255,255,0.85)',
    textShadowRadius: 12,
    textShadowOffset: { width: 0, height: 1 },
  },
  below: { width: '100%', alignItems: 'center', paddingHorizontal: 30, paddingTop: 22, minHeight: 118 },
  divider: { width: 56, height: 2, backgroundColor: '#C9A24B', marginBottom: 15 },
  mottoVerse: {
    fontFamily: font.medium,
    fontSize: 14,
    lineHeight: 22,
    textAlign: 'center',
    color: '#233650',
  },
  mottoReference: {
    fontFamily: font.bold,
    fontSize: 12,
    color: '#3A557E',
    marginTop: 7,
  },
  lower: { flex: 1, width: '100%', alignItems: 'center', justifyContent: 'center', gap: 10 },
  logo: { width: 92, height: 92 },
  name: {
    fontFamily: font.extraBold,
    fontSize: 24,
    letterSpacing: -0.3,
    textAlign: 'center',
    color: '#122B4F',
  },
  slogan: { fontFamily: 'NanumBrushScript', fontSize: 33, color: '#0F3D75' },
  foot: {
    alignSelf: 'center',
    fontFamily: font.regular,
    fontSize: 12,
    color: '#8FA0B5',
  },
});
