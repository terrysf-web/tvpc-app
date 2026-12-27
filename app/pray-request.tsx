import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useEffect, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { ListEnd, MoreBelow, useScrollMore } from '../src/components/ScrollMore';
import { OverlayHeader } from '../src/components/OverlayHeader';
import { useAdminAuth } from '../src/data/admin';
import { useMember } from '../src/data/member';
import {
  type MyPrayer,
  getMyPrayers,
  refreshMyPrayers,
  submitPrayerAnswer,
  submitPrayerRequest,
  yearlyPrayerSeason,
} from '../src/data/prayerRequests';
import { colors, font, shadows } from '../src/theme';

/** 이름 칸에 이름이 아닌 글자(숫자·기호·이모지 등)가 섞여 들어가지 않게 —
 * 목사님이 기도 대상을 부르며 기도하실 때 이름만 깔끔하게 남아야 해서,
 * 글자(한글 이름은 물론, José·François처럼 한글·영문 알파벳이 아닌 외국
 * 이름도 다 포함해서 — \p{L}이 언어 구분 없이 모든 문자를 잡는다)·
 * 띄어쓰기·가운뎃점(복수 이름 "김성도·이믿음")·붙임표·어퍼스트로피
 * (Mary-Jane, O'Brien)만 남기고 나머지는 입력하는 순간 걸러낸다. */
function sanitizeName(s: string): string {
  return s.replace(/[^\p{L}\p{M}\s·'-]/gu, '');
}

/** "7월 27일" 처럼 짧게 */
function fmtWhen(ms: number): string {
  const d = new Date(ms);
  return `${d.getMonth() + 1}월 ${d.getDate()}일`;
}

/** 주소의 ?kind= 를 그대로 읽는다 — 라우터가 아직 알려주기 전에 쓴다 */
function kindFromUrl(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return new URL(window.location.href).searchParams.get('kind') ?? undefined;
  } catch {
    return undefined;
  }
}

/** 함께기도해요 — 목사님께 보내는 비공개 기도요청 작성 */
export default function PrayRequestScreen() {
  const router = useRouter();
  // 기도요청은 목사님께 바로 가는 글이라 등록 교인(정교인)만 보낸다.
  // 보안 규칙도 같이 막지만, 다 쓰고 나서 거절당하면 허탈하니 화면에서 먼저 알린다.
  const { state: memberState, member } = useMember();
  const { isAdmin, checking: adminChecking } = useAdminAuth();
  const canSend = memberState === 'approved' || isAdmin;
  const memberChecking = memberState === 'loading' || adminChecking;
  /**
   * 화면을 열면 앱이 먼저 익명으로 붙고, 구글 로그인은 그 뒤에 되살아난다.
   * 그 짧은 사이 "아직 교인이 아니다"로 읽혀, 큰 안내 칸이 번쩍 떴다가
   * 글 쓰는 칸으로 바뀌었다 — 누른 사람은 뭔가 잘못된 줄 안다.
   *
   * 그래서 보낼 수 없다고 판단되어도 1초는 기다려 본다. 그 안에 로그인이
   * 되살아나면 안내 칸은 아예 뜨지 않는다. 정말 교인이 아니면 그때 알린다.
   */
  // 아래에 더 있다는 표시 — 종이 양식은 길어 한 화면에 다 들어오지 않는다
  const scrollRef = React.useRef<ScrollView>(null);
  const scroll = useScrollMore();
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (canSend) {
      setSettled(true);
      return;
    }
    const t = setTimeout(() => setSettled(true), 1000);
    return () => clearTimeout(t);
  }, [canSend]);
  const resolving = memberChecking || (!canSend && !settled);

  /** 0.4초가 넘게 걸릴 때만 "확인 중…"을 보인다 — 그보다 빠르면 그냥 지나간다 */
  const [slowCheck, setSlowCheck] = useState(false);
  useEffect(() => {
    if (!resolving) {
      setSlowCheck(false);
      return;
    }
    const t = setTimeout(() => setSlowCheck(true), 400);
    return () => clearTimeout(t);
  }, [resolving]);
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  // 연말 기도제목은 종이 양식 그대로 1~5번 줄로 받는다
  const [lines, setLines] = useState<string[]>(['', '', '', '', '']);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  // 이 기기에서 보낸 기도 — 목사님이 기도를 시작하셨는지 여기서 확인한다
  const [mine, setMine] = useState<MyPrayer[]>(() => getMyPrayers());
  useEffect(() => {
    refreshMyPrayers().then(setMine);
  }, []);
  // 응답 나눔 적기 — 어떤 기도의 응답인지 들고 연다
  const [answering, setAnswering] = useState<MyPrayer | null>(null);
  const [answerText, setAnswerText] = useState('');
  const [answerBusy, setAnswerBusy] = useState(false);
  const [answerErr, setAnswerErr] = useState<string | null>(null);

  const sendAnswer = async () => {
    if (!answering) return;
    if (!answerText.trim()) {
      setAnswerErr('어떻게 응답받으셨는지 한 줄만 적어주세요.');
      return;
    }
    setAnswerErr(null);
    setAnswerBusy(true);
    try {
      await submitPrayerAnswer(answering.id, answerText);
      setMine(getMyPrayers());
      setAnswering(null);
      setAnswerText('');
    } catch {
      setAnswerErr('전송에 실패했습니다. 잠시 후 다시 시도해 주세요.');
    } finally {
      setAnswerBusy(false);
    }
  };

  // 정교인은 이름이 이미 있으니 적어 두지 않으셔도 되게 미리 채운다
  useEffect(() => {
    if (member?.name && !name) setName(sanitizeName(member.name));
    // 이름을 지우고 다시 쓰실 수 있게 처음 한 번만
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [member?.name]);

  // 연말 기도제목으로 들어왔는지 — 더보기·홈의 "내년 기도제목" 카드가
  // ?kind=yearly 로 보낸다. 같은 화면을 쓰되 안내 글과 저장 분류만 달라진다.
  const params = useLocalSearchParams<{ kind?: string }>();
  // 웹에서는 화면이 처음 그려질 때 위 값이 아직 비어 있을 수 있다. 그러면
  // 일반 기도요청 칸이 한 번 그려졌다가 종이 양식으로 바뀌어 번쩍인다 —
  // 주소창에서 바로 읽어 첫 그림부터 제 모습으로 그린다.
  const isYearly = (params.kind ?? kindFromUrl()) === 'yearly';
  const season = yearlyPrayerSeason();

  const send = async () => {
    // 목사님이 기도 대상을 부르며 기도하시길 원해 이름을 꼭 받는다 —
    // 이전엔 비워두면 익명으로 보냈지만, 이제 이름은 필수다.
    if (!name.trim()) {
      setErr('이름을 적어주세요.');
      return;
    }
    // 연말 양식은 1~5번 중 적으신 줄만 모아 번호를 다시 매긴다.
    // 2·4번만 적으셔도 목사님께는 1·2번으로 가지런히 보인다.
    const filled = lines.map((l) => l.trim()).filter(Boolean);
    const body = isYearly
      ? filled.map((l, i) => `${i + 1}. ${l}`).join('\n')
      : text.trim();
    if (!body) {
      setErr(isYearly ? '기도 제목을 한 가지 이상 적어주세요.' : '기도 제목을 적어주세요.');
      return;
    }
    setErr(null);
    setBusy(true);
    try {
      await submitPrayerRequest(
        name,
        body,
        isYearly ? { kind: 'yearly', year: season.year } : {},
      );
      setMine(getMyPrayers());
      setDone(true);
    } catch {
      setErr('전송에 실패했습니다. 잠시 후 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <OverlayHeader title={isYearly ? `${season.year}년 기도제목` : '함께기도해요'} />
      <ScrollView
        ref={scrollRef}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        {...scroll.props}
      >
        {resolving ? (
          slowCheck ? (
            <View style={[styles.card, shadows.card]}>
              <Text style={styles.hint}>확인 중…</Text>
            </View>
          ) : null
        ) : !canSend ? (
          <View style={[styles.card, shadows.card, { alignItems: 'center' }]}>
            <Text style={styles.doneEmoji}>🙏</Text>
            <Text style={styles.doneTitle}>
              {memberState === 'none' || memberState === 'noProfile'
                ? '교인 로그인이 필요합니다'
                : '아직 보내실 수 없습니다'}
            </Text>
            <Text style={styles.hint}>
              기도 제목은 목사님께 바로 전해지는 글이라 등록 교인만 보내실 수 있습니다.{'\n'}
              {memberState === 'guest'
                ? '등록 교인에게만 사용 하도록 열려 있음을 양해 바랍니다.'
                : memberState === 'pending'
                  ? '가입 승인을 기다리는 중입니다. 승인되면 보내실 수 있습니다.'
                  : 'Google 계정으로 로그인하고 가입 승인을 받으시면 보내실 수 있습니다.'}
            </Text>
            <Pressable style={styles.sendBtn} onPress={() => router.push('/member-login')}>
              <Text style={styles.sendBtnText}>
                {memberState === 'none' || memberState === 'noProfile' ? '교인 로그인' : '내 가입 상태 보기'}
              </Text>
            </Pressable>
          </View>
        ) : done ? (
          <View style={[styles.card, shadows.card, { alignItems: 'center' }]}>
            <Text style={styles.doneEmoji}>🙏</Text>
            <Text style={styles.doneTitle}>
              {isYearly ? `${season.year}년 기도제목이 제출되었습니다` : '목사님께 전달되었습니다'}
            </Text>
            <Text style={styles.hint}>
              소중한 기도 제목을 나눠주셔서 감사합니다.{'\n'}
              {isYearly
                ? `목사님이 ${season.year}년 한 해 동안 틈나는 대로 함께 기도합니다.`
                : '목사님이 함께 기도합니다.'}
            </Text>
            <Pressable style={styles.sendBtn} onPress={() => router.back()}>
              <Text style={styles.sendBtnText}>닫기</Text>
            </Pressable>
          </View>
        ) : (
          <View style={[styles.card, shadows.card]}>
            {isYearly ? (
              // 종이 주보에 끼워 나눠드린 양식 그대로 — 머리글, 이름(가정),
              // 1~5번 줄, 그리고 맨 아래 말씀. 교인이 종이와 같은 것임을
              // 한눈에 알아보시게 생김새를 맞췄다.
              <View style={styles.paper}>
                <Text style={styles.paperYear}>{season.year}</Text>
                <Text style={styles.paperTitle}>기 도 제 목</Text>
                <View style={styles.paperRule}>
                  <View style={styles.paperRuleLine} />
                  <View style={styles.paperRuleDot} />
                  <View style={styles.paperRuleLine} />
                </View>
                <Text style={styles.paperChurch}>뿌리 깊은 교회</Text>

                <Text style={styles.paperLabel}>이름(가정)</Text>
                <TextInput
                  style={styles.paperInput}
                  value={name}
                  onChangeText={(t) => setName(sanitizeName(t))}
                  placeholder="예: 김성도 집사 가정"
                  placeholderTextColor={colors.faint2}
                />

                {lines.map((line, i) => (
                  <View key={i} style={styles.paperRow}>
                    <View style={styles.paperNum}>
                      <Text style={styles.paperNumText}>{i + 1}</Text>
                    </View>
                    <TextInput
                      style={[styles.paperInput, styles.paperRowInput]}
                      value={line}
                      onChangeText={(t) =>
                        setLines((prev) => prev.map((v, j) => (j === i ? t : v)))
                      }
                      placeholder={i === 0 ? '예: 가정에 믿음의 뿌리가 깊어지도록' : ''}
                      placeholderTextColor={colors.faint2}
                      multiline
                    />
                  </View>
                ))}

                <Text style={styles.paperVerse}>
                  그 안에 뿌리를 박으며 세움을 받아 · 골 2:7
                </Text>
              </View>
            ) : (
              <>
                <Text style={styles.hint}>
                  목사님께 나누고 싶은 기도 제목이나 마음의 짐이 있다면 편하게
                  적어주세요. 목사님만 볼 수 있습니다.
                </Text>
                <Text style={styles.fieldLabel}>이름</Text>
                <TextInput
                  style={styles.input}
                  value={name}
                  onChangeText={(t) => setName(sanitizeName(t))}
                  placeholder="예: 김성도"
                  placeholderTextColor={colors.faint}
                />
                <Text style={styles.fieldLabel}>기도 제목</Text>
                <TextInput
                  style={[styles.input, styles.inputMulti]}
                  value={text}
                  onChangeText={setText}
                  placeholder="편하게 적어주세요."
                  placeholderTextColor={colors.faint}
                  multiline
                />
              </>
            )}
            {isYearly ? (
              <Text style={styles.paperNote}>
                {season.deadline}까지 내시면 목사님이 {season.year}년 한 해 동안
                틈나는 대로 이름을 부르며 함께 기도해 주십니다. 다섯 가지를 다
                채우지 않으셔도 됩니다. 목사님만 볼 수 있습니다.
              </Text>
            ) : null}
            {err ? <Text style={styles.error}>{err}</Text> : null}
            <Pressable
              style={[styles.sendBtn, busy && { opacity: 0.6 }]}
              onPress={send}
              disabled={busy}
            >
              <Text style={styles.sendBtnText}>
                {busy ? '보내는 중…' : isYearly ? '목사님께 제출하기' : '목사님께 보내기'}
              </Text>
            </Pressable>
          </View>
        )}

        {/* 교인 확인이 끝나기 전에는 띄우지 않는다. 위쪽 양식이 아직 없어
            이 목록만 화면에 덜렁 떴다가 양식이 생기며 아래로 밀려났다. */}
        {!resolving && mine.length > 0 && (
          <View style={styles.mineWrap}>
            <Text style={styles.mineTitle}>내가 보낸 기도</Text>
            {mine.map((m) => (
              <View key={m.id} style={[styles.mineCard, shadows.card]}>
                <View style={styles.mineHead}>
                  <Text style={styles.mineWhen}>{fmtWhen(m.createdAt)} 보냄</Text>
                  {/* 세 단계로 보여준다: 전달됨 → 함께 기도 중 → 기도 응답 받음 */}
                  <View
                    style={[
                      styles.chip,
                      m.status === 'prayed' && styles.chipPraying,
                      m.answer != null && styles.chipAnswered,
                    ]}
                  >
                    <Text
                      style={[
                        styles.chipText,
                        m.status === 'prayed' && styles.chipTextPraying,
                        m.answer != null && styles.chipTextAnswered,
                      ]}
                    >
                      {m.answer != null
                        ? '기도 응답 받음'
                        : m.status === 'prayed'
                          ? '함께 기도 중'
                          : '전달됨'}
                    </Text>
                  </View>
                </View>
                <Text style={styles.mineText}>{m.text}</Text>
                {m.status === 'prayed' && (
                  <Text style={styles.minePrayed}>
                    목사님이 기도 제목을 읽고 함께 기도하고 계십니다
                    {m.prayedAt ? ` · ${fmtWhen(m.prayedAt)}` : ''}
                  </Text>
                )}
                {m.answer ? (
                  <View style={styles.answerBox}>
                    <Text style={styles.answerLabel}>내가 전한 응답</Text>
                    <Text style={styles.answerText}>{m.answer}</Text>
                    <Text style={styles.answerWhen}>
                      {m.answeredAt ? `${fmtWhen(m.answeredAt)} · 목사님께 전해졌습니다` : ''}
                    </Text>
                  </View>
                ) : (
                  <Pressable
                    style={styles.answerBtn}
                    onPress={() => {
                      setAnswering(m);
                      setAnswerText('');
                      setAnswerErr(null);
                    }}
                  >
                    <Text style={styles.answerBtnText}>기도 응답 받았어요</Text>
                  </Pressable>
                )}
              </View>
            ))}
            <Text style={styles.mineFoot}>
              보낸 기도는 이 기기에만 기록됩니다. 다른 분께는 보이지 않습니다.
            </Text>
          </View>
        )}
        <ListEnd />
      </ScrollView>
      <MoreBelow
        visible={scroll.more}
        onPress={() => scrollRef.current?.scrollTo({ y: scroll.nextY(), animated: true })}
      />

      {answering && (
        <View style={styles.sheetOverlay}>
          <Pressable style={styles.sheetBackdrop} onPress={() => setAnswering(null)} />
          <View style={[styles.sheet, shadows.card]}>
            <Text style={styles.sheetTitle}>어떻게 응답되었나요?</Text>
            <Text style={styles.sheetSub}>
              짧게 적으셔도 좋습니다. 목사님께만 전해집니다.
            </Text>
            <View style={styles.quoteBox}>
              <Text style={styles.quoteWhen}>{fmtWhen(answering.createdAt)}에 보내신 기도</Text>
              <Text style={styles.quoteText}>{answering.text}</Text>
            </View>
            <TextInput
              style={[styles.input, styles.inputMulti]}
              value={answerText}
              onChangeText={setAnswerText}
              placeholder="예: 수술이 잘 끝났고 어제 퇴원하셨습니다."
              placeholderTextColor={colors.faint}
              multiline
            />
            {answerErr ? <Text style={styles.error}>{answerErr}</Text> : null}
            <Pressable
              style={[styles.sendBtn, answerBusy && { opacity: 0.6 }]}
              onPress={sendAnswer}
              disabled={answerBusy}
            >
              <Text style={styles.sendBtnText}>
                {answerBusy ? '보내는 중…' : '응답 나눔 보내기'}
              </Text>
            </Pressable>
            <Pressable style={styles.sheetCancel} onPress={() => setAnswering(null)} hitSlop={6}>
              <Text style={styles.sheetCancelText}>나중에</Text>
            </Pressable>
          </View>
        </View>
      )}
    </KeyboardAvoidingView>
  );
}

/** 종이 양식의 색 — 짙은 초록 글씨, 금빛 구분점, 미색 바탕 */
const PAPER_INK = '#38513F';
const PAPER_GOLD = '#B08D4F';
const PAPER_BG = '#FBFAF4';
const PAPER_LINE = '#D9D6C6';

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.screenBg },
  mineWrap: { marginTop: 22 },
  mineTitle: {
    fontFamily: font.bold,
    fontSize: 15,
    color: colors.title,
    marginBottom: 10,
    marginLeft: 2,
  },
  mineCard: { backgroundColor: colors.card, borderRadius: 14, padding: 14, marginBottom: 10 },
  mineHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  mineWhen: { fontFamily: font.medium, fontSize: 12, color: colors.faint },
  chip: { backgroundColor: colors.tagGrayBg, borderRadius: 999, paddingVertical: 4, paddingHorizontal: 10 },
  chipPraying: { backgroundColor: colors.tagBlueBg },
  chipAnswered: { backgroundColor: colors.tagGreenBg },
  chipText: { fontFamily: font.bold, fontSize: 11.5, color: colors.tagGrayText },
  chipTextPraying: { color: colors.tagBlueText },
  chipTextAnswered: { color: colors.tagGreenText },
  mineText: {
    fontFamily: font.regular,
    fontSize: 14,
    lineHeight: 21,
    color: colors.body,
    marginTop: 8,
  },
  minePrayed: {
    fontFamily: font.medium,
    fontSize: 12.5,
    lineHeight: 18,
    color: colors.tagGreenText,
    marginTop: 9,
    paddingTop: 9,
    borderTopWidth: 1,
    borderTopColor: colors.divider,
  },
  answerBtn: {
    marginTop: 11,
    borderRadius: 11,
    backgroundColor: colors.tagBlueBg,
    paddingVertical: 11,
    alignItems: 'center',
  },
  answerBtnText: { fontFamily: font.bold, fontSize: 14, color: colors.primary },
  answerBox: {
    marginTop: 11,
    borderLeftWidth: 3,
    borderLeftColor: colors.tagGreenText,
    backgroundColor: colors.tagGreenBg,
    borderTopRightRadius: 10,
    borderBottomRightRadius: 10,
    padding: 11,
  },
  answerLabel: { fontFamily: font.bold, fontSize: 11.5, color: colors.tagGreenText },
  answerText: {
    fontFamily: font.regular,
    fontSize: 13.5,
    lineHeight: 20,
    color: colors.body,
    marginTop: 5,
  },
  answerWhen: { fontFamily: font.regular, fontSize: 11.5, color: colors.muted2, marginTop: 6 },
  sheetOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'flex-end',
    zIndex: 40,
  },
  sheetBackdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(12, 26, 46, 0.42)',
  },
  sheet: {
    backgroundColor: colors.card,
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    padding: 20,
    paddingBottom: 28,
  },
  sheetTitle: { fontFamily: font.extraBold, fontSize: 17, color: colors.title },
  sheetSub: {
    fontFamily: font.regular,
    fontSize: 13,
    color: colors.muted,
    marginTop: 6,
    marginBottom: 12,
  },
  quoteBox: { backgroundColor: colors.screenBg, borderRadius: 12, padding: 12, marginBottom: 12 },
  quoteWhen: { fontFamily: font.medium, fontSize: 11.5, color: colors.faint, marginBottom: 4 },
  quoteText: { fontFamily: font.regular, fontSize: 13.5, lineHeight: 20, color: colors.body },
  sheetCancel: { alignSelf: 'center', marginTop: 12, padding: 6 },
  sheetCancelText: { fontFamily: font.medium, fontSize: 14, color: colors.muted2 },
  mineFoot: {
    fontFamily: font.regular,
    fontSize: 11.5,
    color: colors.faint,
    marginTop: 2,
    marginLeft: 2,
  },
  content: { padding: 16, paddingBottom: 40 },
  card: { backgroundColor: colors.card, borderRadius: 16, padding: 18 },
  hint: {
    fontFamily: font.regular,
    fontSize: 13,
    lineHeight: 20,
    color: colors.muted,
    marginBottom: 16,
    textAlign: 'left',
  },
  fieldLabel: { fontFamily: font.medium, fontSize: 12.5, color: colors.muted, marginBottom: 6 },
  input: {
    borderRadius: 12,
    backgroundColor: colors.screenBg,
    paddingHorizontal: 14,
    paddingVertical: 11,
    fontFamily: font.regular,
    fontSize: 14.5,
    lineHeight: 21,
    color: colors.body,
    marginBottom: 14,
  },
  inputMulti: { minHeight: 140, textAlignVertical: 'top' },
  sendBtn: {
    marginTop: 2,
    backgroundColor: colors.primary,
    borderRadius: 12,
    alignItems: 'center',
    paddingVertical: 14,
    alignSelf: 'stretch',
  },
  sendBtnText: { fontFamily: font.bold, fontSize: 15, color: '#FFFFFF' },
  error: { marginBottom: 10, fontFamily: font.medium, fontSize: 13, color: colors.heartActive },
  // ── 연말 기도제목 양식 (종이 주보에 끼워 나눠드린 것과 같은 생김새)
  paper: {
    borderWidth: 1,
    borderColor: PAPER_LINE,
    borderRadius: 4,
    backgroundColor: PAPER_BG,
    paddingHorizontal: 16,
    paddingTop: 18,
    paddingBottom: 14,
    marginBottom: 16,
  },
  paperYear: {
    fontFamily: font.bold,
    fontSize: 30,
    letterSpacing: 7,
    color: PAPER_INK,
    textAlign: 'center',
    marginLeft: 7, // 자간이 끝 글자 뒤에도 붙어서 가운데가 왼쪽으로 밀린 만큼
  },
  paperTitle: {
    fontFamily: font.bold,
    fontSize: 19,
    letterSpacing: 2,
    color: PAPER_INK,
    textAlign: 'center',
    marginTop: 6,
    marginLeft: 2,
  },
  paperRule: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', marginTop: 10 },
  paperRuleLine: { width: 46, height: 1, backgroundColor: PAPER_GOLD },
  paperRuleDot: {
    width: 5,
    height: 5,
    borderRadius: 3,
    backgroundColor: PAPER_GOLD,
    marginHorizontal: 7,
  },
  paperChurch: {
    fontFamily: font.medium,
    fontSize: 13,
    letterSpacing: 2,
    color: PAPER_INK,
    textAlign: 'center',
    marginTop: 9,
    marginLeft: 2,
  },
  paperLabel: {
    fontFamily: font.medium,
    fontSize: 12.5,
    color: PAPER_INK,
    marginTop: 20,
    marginBottom: 6,
  },
  paperInput: {
    borderBottomWidth: 1,
    borderBottomColor: PAPER_LINE,
    paddingHorizontal: 2,
    paddingTop: 6,
    paddingBottom: 7,
    fontFamily: font.regular,
    fontSize: 14.5,
    lineHeight: 21,
    color: colors.body,
  },
  paperRow: { flexDirection: 'row', alignItems: 'flex-start', marginTop: 14 },
  paperNum: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: PAPER_INK,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 5,
    marginRight: 10,
  },
  paperNumText: { fontFamily: font.bold, fontSize: 12, color: '#FFFFFF' },
  paperRowInput: { flex: 1, minHeight: 36, textAlignVertical: 'top' },
  paperVerse: {
    fontFamily: font.regular,
    fontSize: 12,
    color: PAPER_INK,
    textAlign: 'center',
    marginTop: 22,
  },
  paperNote: {
    fontFamily: font.regular,
    fontSize: 12.5,
    lineHeight: 19,
    color: colors.muted,
    marginBottom: 14,
  },
  doneEmoji: { fontSize: 40, marginBottom: 10 },
  doneTitle: { fontFamily: font.extraBold, fontSize: 17, color: colors.title, marginBottom: 8 },
});
