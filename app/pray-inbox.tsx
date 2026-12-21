import HeartHandshake from 'lucide-react-native/dist/esm/icons/heart-handshake.mjs';
import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { OverlayHeader } from '../src/components/OverlayHeader';
import { useAdminAuth } from '../src/data/admin';
import {
  getPrayerRequests,
  type PrayerRequest,
  removePrayerRequest,
  setPrayerRequestStatus,
  submitPrayerRequest,
  yearlyPrayerSeason,
} from '../src/data/prayerRequests';
import { colors, font, shadows } from '../src/theme';

function fmtWhen(t: number): string {
  return new Date(t).toLocaleString('ko-KR', {
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** 기도요청함 — 목회자 전용. 교인들이 보낸 기도요청을 읽고 관리한다. */
export default function PrayInboxScreen() {
  const { role, checking } = useAdminAuth();
  const [rows, setRows] = useState<PrayerRequest[] | null>(null);
  // 연말 기도제목은 한 해 치가 한꺼번에 들어와 평소 기도요청을 덮어버린다.
  // 그래서 같은 함 안에서 칸만 나눠 보여준다.
  const [tab, setTab] = useState<'normal' | 'yearly'>('normal');
  const all = rows ?? [];
  const yearly = all.filter((r) => r.kind === 'yearly');
  const normal = all.filter((r) => r.kind !== 'yearly');
  const shown = tab === 'yearly' ? yearly : normal;
  // 올해 받는 기도제목이 몇 년도 것인지 — 칸 이름에 쓴다
  const season = yearlyPrayerSeason();
  const yearlyYear = yearly[0]?.year ?? season.year;

  // 종이 양식으로 내신 분의 기도제목을 목사님이 대신 입력하는 칸.
  // 교인 대부분이 종이로 내시므로, 한곳에 모여 있어야 한 해 동안
  // 기도하실 때 앱과 종이를 오가지 않는다.
  const [entry, setEntry] = useState(false);
  const [eName, setEName] = useState('');
  const [eLines, setELines] = useState<string[]>(['', '', '', '', '']);
  const [eBusy, setEBusy] = useState(false);
  const [eErr, setEErr] = useState<string | null>(null);
  // 종이는 한 번에 여러 장을 넣게 된다. 저장해도 칸을 닫지 않고 비워서
  // 다음 장을 바로 적게 한다 — 스무 장이면 스무 번 여닫지 않아도 된다.
  const [eDone, setEDone] = useState(0);

  const saveEntry = async () => {
    const who = eName.trim();
    const filled = eLines.map((l) => l.trim()).filter(Boolean);
    if (!who) {
      setEErr('이름(가정)을 적어주세요.');
      return;
    }
    if (filled.length === 0) {
      setEErr('기도 제목을 한 가지 이상 적어주세요.');
      return;
    }
    setEErr(null);
    setEBusy(true);
    try {
      await submitPrayerRequest(who, filled.map((l, i) => `${i + 1}. ${l}`).join('\n'), {
        kind: 'yearly',
        year: yearlyYear,
        source: 'paper',
      });
      setEName('');
      setELines(['', '', '', '', '']);
      setEDone((n) => n + 1);
      setTab('yearly');
      reload();
    } catch {
      setEErr('저장하지 못했습니다. 잠시 후 다시 해주세요.');
    } finally {
      setEBusy(false);
    }
  };

  const reload = useCallback(() => {
    // 연말에는 기도제목이 한꺼번에 들어와 평소 기도요청을 100건 밖으로
    // 밀어낼 수 있어 넉넉히 가져온다.
    getPrayerRequests(300).then(setRows).catch(() => setRows([]));
  }, []);
  useEffect(() => {
    if (role === 'pastor') reload();
  }, [role, reload]);

  const togglePrayed = async (r: PrayerRequest) => {
    const status = r.status === 'prayed' ? 'new' : 'prayed';
    setRows((cur) => (cur ?? []).map((x) => (x.id === r.id ? { ...x, status } : x)));
    await setPrayerRequestStatus(r.id, status).catch(() => reload());
  };

  const remove = async (r: PrayerRequest) => {
    const q = '이 기도요청을 삭제할까요?';
    const ok = await new Promise<boolean>((resolve) => {
      if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
        resolve(window.confirm(q));
      } else {
        Alert.alert('삭제', q, [
          { text: '취소', style: 'cancel', onPress: () => resolve(false) },
          { text: '삭제', style: 'destructive', onPress: () => resolve(true) },
        ]);
      }
    });
    if (!ok) return;
    setRows((cur) => (cur ?? []).filter((x) => x.id !== r.id));
    await removePrayerRequest(r.id).catch(() => reload());
  };

  return (
    <View style={styles.screen}>
      <OverlayHeader title="기도요청함" />
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {role === 'pastor' && (yearly.length > 0 || season.open) && (
          <View style={styles.tabRow}>
            {([
              { key: 'normal' as const, label: '함께기도해요', n: normal.length },
              { key: 'yearly' as const, label: `${yearlyYear}년 기도제목`, n: yearly.length },
            ]).map((t) => (
              <Pressable
                key={t.key}
                style={[styles.tab, tab === t.key && styles.tabOn]}
                onPress={() => setTab(t.key)}
              >
                <Text style={[styles.tabText, tab === t.key && styles.tabTextOn]}>
                  {t.label} {t.n}
                </Text>
              </Pressable>
            ))}
          </View>
        )}
        {role === 'pastor' && tab === 'yearly' && (
          <Pressable
            style={styles.addBtn}
            onPress={() => {
              setEDone(0);
              setEErr(null);
              setEntry(true);
            }}
          >
            <Text style={styles.addBtnText}>＋ 종이로 받은 기도제목 입력</Text>
          </Pressable>
        )}
        {checking || (role === 'pastor' && rows === null) ? (
          <ActivityIndicator style={{ marginTop: 50 }} color={colors.primary} />
        ) : role !== 'pastor' ? (
          <View style={[styles.card, shadows.card]}>
            <Text style={styles.emptyText}>목회자 계정으로 로그인해야 볼 수 있습니다.</Text>
          </View>
        ) : shown.length === 0 ? (
          <View style={[styles.card, shadows.card, { alignItems: 'center' }]}>
            <HeartHandshake size={26} color={colors.faint2} strokeWidth={1.7} />
            <Text style={styles.emptyText}>
              {tab === 'yearly'
                ? `아직 도착한 ${yearlyYear}년 기도제목이 없습니다.`
                : '아직 도착한 기도요청이 없습니다.'}
            </Text>
          </View>
        ) : (
          shown.map((r) => (
            <View
              key={r.id}
              style={[
                styles.card,
                shadows.card,
                r.status === 'prayed' && !r.answer && { opacity: 0.65 },
              ]}
            >
              <View style={styles.headRow}>
                <View style={styles.nameWrap}>
                  <Text style={styles.name}>{r.name || '익명'}</Text>
                  {r.source === 'paper' && (
                    <View style={styles.paperTag}>
                      <Text style={styles.paperTagText}>종이</Text>
                    </View>
                  )}
                </View>
                <Text style={styles.when}>{fmtWhen(r.createdAt)}</Text>
              </View>
              <Text style={styles.body}>{r.text}</Text>
              {r.answer ? (
                <View style={styles.answerBox}>
                  <Text style={styles.answerLabel}>🌱 응답 나눔이 도착했습니다</Text>
                  <Text style={styles.answerText}>{r.answer}</Text>
                  {r.answeredAt ? (
                    <Text style={styles.answerWhen}>{fmtWhen(r.answeredAt)}</Text>
                  ) : null}
                </View>
              ) : null}
              <View style={styles.btnRow}>
                <Pressable
                  style={[styles.prayBtn, r.status === 'prayed' && styles.prayBtnDone]}
                  onPress={() => togglePrayed(r)}
                >
                  <Text
                    style={[styles.prayBtnText, r.status === 'prayed' && styles.prayBtnTextDone]}
                  >
                    {r.status === 'prayed' ? '✓ 기도 중' : '🙏 기도 시작했어요'}
                  </Text>
                </Pressable>
                <Pressable style={styles.delBtn} onPress={() => remove(r)}>
                  <Text style={styles.delBtnText}>삭제</Text>
                </Pressable>
              </View>
            </View>
          ))
        )}
        <Text style={styles.hint}>
          {tab === 'yearly'
            ? `교인들이 앱으로 낸 ${yearlyYear}년 기도제목입니다. 종이로 내신 분은 여기에 없습니다. 목회자만 볼 수 있습니다.`
            : '교인들이 "함께기도해요"로 보낸 기도요청입니다. 목회자만 볼 수 있습니다.'}
        </Text>
      </ScrollView>

      {entry && (
        <View style={styles.sheetOverlay}>
          <Pressable style={styles.sheetBackdrop} onPress={() => setEntry(false)} />
          <View style={[styles.sheet, shadows.card]}>
            <ScrollView keyboardShouldPersistTaps="handled">
              <Text style={styles.sheetTitle}>종이로 받은 기도제목</Text>
              <Text style={styles.sheetSub}>
                종이 양식에 적힌 그대로 옮겨 적으시면 됩니다. 저장해도 이 칸은
                닫히지 않으니 다음 장을 이어서 넣으시면 됩니다.
              </Text>
              {eDone > 0 && (
                <View style={styles.doneLine}>
                  <Text style={styles.doneLineText}>
                    ✓ {eDone}장 넣었습니다 · 다음 장을 적어주세요
                  </Text>
                </View>
              )}
              <View style={styles.paper}>
                <Text style={styles.paperLabel}>이름(가정)</Text>
                <TextInput
                  style={styles.paperInput}
                  value={eName}
                  onChangeText={setEName}
                  placeholder="종이에 적힌 이름"
                  placeholderTextColor={colors.faint2}
                />
                {eLines.map((line, i) => (
                  <View key={i} style={styles.paperRow}>
                    <View style={styles.paperNum}>
                      <Text style={styles.paperNumText}>{i + 1}</Text>
                    </View>
                    <TextInput
                      style={[styles.paperInput, styles.paperRowInput]}
                      value={line}
                      onChangeText={(t) =>
                        setELines((prev) => prev.map((v, j) => (j === i ? t : v)))
                      }
                      placeholder=""
                      multiline
                    />
                  </View>
                ))}
              </View>
              {eErr ? <Text style={styles.sheetErr}>{eErr}</Text> : null}
              <Pressable
                style={[styles.saveBtn, eBusy && { opacity: 0.6 }]}
                onPress={saveEntry}
                disabled={eBusy}
              >
                <Text style={styles.saveBtnText}>
                  {eBusy ? '저장 중…' : eDone > 0 ? '이 장도 넣기' : '기도요청함에 넣기'}
                </Text>
              </Pressable>
              <Pressable style={styles.sheetCancel} onPress={() => setEntry(false)} hitSlop={6}>
                <Text style={styles.sheetCancelText}>
                  {eDone > 0 ? `다 넣었습니다 (${eDone}장)` : '닫기'}
                </Text>
              </Pressable>
            </ScrollView>
          </View>
        </View>
      )}
    </View>
  );
}

/** 종이 양식의 색 — 짙은 초록 글씨, 미색 바탕 */
const PAPER_INK = '#38513F';
const PAPER_BG = '#FBFAF4';
const PAPER_LINE = '#D9D6C6';

const styles = StyleSheet.create({
  tabRow: { flexDirection: 'row', gap: 8, marginBottom: 14 },
  tab: {
    flex: 1,
    borderRadius: 999,
    backgroundColor: colors.card,
    paddingVertical: 10,
    alignItems: 'center',
  },
  tabOn: { backgroundColor: '#38513F' },
  tabText: { fontFamily: font.bold, fontSize: 13, color: colors.muted2 },
  tabTextOn: { color: '#FFFFFF' },
  addBtn: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: PAPER_LINE,
    backgroundColor: PAPER_BG,
    paddingVertical: 12,
    alignItems: 'center',
    marginBottom: 14,
  },
  addBtnText: { fontFamily: font.bold, fontSize: 13.5, color: PAPER_INK },
  nameWrap: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  paperTag: {
    backgroundColor: PAPER_BG,
    borderWidth: 1,
    borderColor: PAPER_LINE,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  paperTagText: { fontFamily: font.medium, fontSize: 11, color: PAPER_INK },
  // 종이 입력 시트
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
    paddingBottom: 26,
    maxHeight: '88%',
  },
  sheetTitle: { fontFamily: font.extraBold, fontSize: 17, color: colors.title },
  sheetSub: {
    fontFamily: font.regular,
    fontSize: 13,
    lineHeight: 19,
    color: colors.muted,
    marginTop: 6,
    marginBottom: 14,
  },
  paper: {
    borderWidth: 1,
    borderColor: PAPER_LINE,
    borderRadius: 4,
    backgroundColor: PAPER_BG,
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 16,
  },
  paperLabel: {
    fontFamily: font.medium,
    fontSize: 12.5,
    color: PAPER_INK,
    marginTop: 14,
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
  doneLine: {
    backgroundColor: colors.tagGreenBg,
    borderRadius: 10,
    paddingVertical: 9,
    paddingHorizontal: 12,
    marginBottom: 12,
  },
  doneLineText: { fontFamily: font.bold, fontSize: 12.5, color: colors.tagGreenText },
  sheetErr: {
    marginTop: 12,
    fontFamily: font.medium,
    fontSize: 13,
    color: colors.heartActive,
  },
  saveBtn: {
    marginTop: 16,
    backgroundColor: PAPER_INK,
    borderRadius: 12,
    alignItems: 'center',
    paddingVertical: 14,
  },
  saveBtnText: { fontFamily: font.bold, fontSize: 15, color: '#FFFFFF' },
  sheetCancel: { alignSelf: 'center', marginTop: 12, padding: 6 },
  sheetCancelText: { fontFamily: font.medium, fontSize: 14, color: colors.muted2 },
  answerBox: {
    marginTop: 12,
    borderLeftWidth: 3,
    borderLeftColor: colors.tagGreenText,
    backgroundColor: colors.tagGreenBg,
    borderTopRightRadius: 10,
    borderBottomRightRadius: 10,
    padding: 12,
  },
  answerLabel: { fontFamily: font.bold, fontSize: 12, color: colors.tagGreenText },
  answerText: {
    fontFamily: font.regular,
    fontSize: 14,
    lineHeight: 21,
    color: colors.body,
    marginTop: 6,
  },
  answerWhen: { fontFamily: font.regular, fontSize: 11.5, color: colors.muted2, marginTop: 7 },
  screen: { flex: 1, backgroundColor: colors.screenBg },
  content: { padding: 16, paddingBottom: 40 },
  card: { backgroundColor: colors.card, borderRadius: 16, padding: 16, marginBottom: 12 },
  headRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  name: { fontFamily: font.bold, fontSize: 14.5, color: colors.title },
  when: { fontFamily: font.regular, fontSize: 11.5, color: colors.faint },
  body: {
    marginTop: 8,
    fontFamily: font.regular,
    fontSize: 14,
    lineHeight: 22,
    color: colors.body,
  },
  btnRow: { flexDirection: 'row', gap: 8, marginTop: 12 },
  prayBtn: {
    backgroundColor: colors.tagGreenBg,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  prayBtnDone: { backgroundColor: colors.tagGrayBg },
  prayBtnText: { fontFamily: font.bold, fontSize: 13, color: colors.tagGreenText },
  prayBtnTextDone: { color: colors.muted },
  delBtn: {
    backgroundColor: colors.tagGrayBg,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  delBtnText: { fontFamily: font.medium, fontSize: 13, color: colors.muted },
  emptyText: { marginTop: 6, fontFamily: font.regular, fontSize: 13, color: colors.muted },
  hint: {
    marginTop: 8,
    textAlign: 'center',
    fontFamily: font.regular,
    fontSize: 11.5,
    lineHeight: 17,
    color: colors.faint,
  },
});
