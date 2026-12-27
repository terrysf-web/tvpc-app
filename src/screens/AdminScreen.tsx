import ChevronDown from 'lucide-react-native/dist/esm/icons/chevron-down.mjs';
import LogOut from 'lucide-react-native/dist/esm/icons/log-out.mjs';
import { useLocalSearchParams } from 'expo-router';
// '오류' 탭은 개발 확인용이라 다른 관리자에게는 안 보이고 이 계정에만 보인다
import { OWNER_EMAIL } from '../roles';
import { doc, onSnapshot, type Timestamp } from 'firebase/firestore';
import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { OverlayHeader } from '../components/OverlayHeader';
import { SegmentTabs } from '../components/SegmentTabs';
import {
  addOfferingRecord,
  approveMember,
  guestMember,
  loadVerse,
  parsePassage,
  passageToText,
  reapproveMember,
  promoteMember,
  rejectMember,
  revokeMember,
  saveEvent,
  saveNews,
  saveVerse,
  saveVerseSermonUrl,
  uploadSermonAudio,
  useAdminAuth,
  useApprovedMembers,
  usePendingMembers,
  refreshSermonCover,
  useGuestMembers,
  useRevokedMembers,
  useSermonVideoUrl,
} from '../data/admin';
import { saveUrlToDevice } from '../links';
import { churchInfo } from '../churchInfo';
import { makeSermonCover } from '../sermonCover';
import {
  type AlertDoc,
  createAlert,
  deviceKind,
  getAlert,
  getPushDevices,
  getRecentAlerts,
  type PushDevice,
} from '../data/alerts';
import {
  BulletinPage,
  convertPdfToBulletinPages,
  saveBulletin,
} from '../data/bulletin';
import { deleteAllErrorLogs, type ErrorLogDoc, getRecentErrorLogs } from '../data/errorLog';
import { colors, font, radius, shadows } from '../theme';
import { adminGoogleSignIn, getDb } from '../firebase';
import { clearNewsBanner, saveNewsBanner } from '../newsBanner';
import {
  clearSundayBg,
  regradeSundayBg,
  gradeAndSaveVerseBg,
  getBgCredit,
  regradeVerseBg,
  resetVerseBg,
  saveBgCreditOnly,
  saveSundayBg,
} from '../verseBg';
import { mmss, useSermonRecorder } from '../sermonRecorder';
import { ServiceItem, saveServices, useServices } from '../data/services';
import { SERVE_ROLES, type ServeGuideEntry, saveServeGuide, useServeGuides } from '../data/serveGuides';

type AdminTab =
  | 'verse'
  | 'sermonRec'
  | 'bulletin'
  | 'news'
  | 'event'
  | 'info'
  | 'alert'
  | 'members'
  | 'offering'
  | 'serveGuide'
  | 'errors';

// 알림(긴급 공지)은 더보기의 전용 화면으로 이동. 주보는 토요일마다 홈페이지에서
// 자동 동기화된다. 교인 가입 승인은 교우 앨범이 로그인 전용으로 바뀌며 다시
// 필요해져 탭을 복원했다 — 헌금은 아직 안 씀(코드는 유지, 다시 넣으면 복원).
// 역할 구분: 목회자(pastor)는 말씀만, 관리자(admin)는 소식·일정·교회정보·오류를 관리한다.
// 가입 승인이 관리자가 가장 자주 쓰는 탭이라 맨 앞에 둔다(목회자는 '말씀'
// 하나만 보이므로 이 순서와 무관).
const TABS: { key: AdminTab; label: string }[] = [
  { key: 'verse', label: '말씀' },
  { key: 'sermonRec', label: '설교 녹음' },
  { key: 'members', label: '가입 승인' },
  { key: 'news', label: '소식' },
  { key: 'event', label: '일정' },
  { key: 'info', label: '예배시간' },
  { key: 'serveGuide', label: '섬김이 안내' },
  { key: 'errors', label: '오류' },
];



// 승인 해제 사유 — 가나다순, "직접입력"은 항상 맨 아래
const REVOKE_REASONS = ['교인사망', '교인이사', '다른 교회 이동', '불출석', '직접입력'] as const;

/** 다가오는 주일(오늘이 주일이면 오늘) — 주보 날짜 기본값 */
function upcomingSunday(): string {
  const d = new Date();
  d.setDate(d.getDate() + ((7 - d.getDay()) % 7));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** "2026-09-13"이 주일인지 — 주일 말씀은 주보 성경봉독이 자동으로 채운다 */
function isSundayDate(date: string): boolean {
  const d = new Date(`${date}T00:00:00`);
  return !Number.isNaN(d.getTime()) && d.getDay() === 0;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** "2026-09-27" → "9월 27일 " (경고가 어느 주보 이야기인지 밝힌다) */
function bulletinLabel(date: string | null): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date ?? '');
  return m ? `${Number(m[2])}월 ${Number(m[3])}일 ` : '';
}

function Field({
  label,
  value,
  onChange,
  placeholder,
  multiline,
  lines = 4,
}: {
  label: string;
  value: string;
  onChange: (t: string) => void;
  placeholder?: string;
  multiline?: boolean;
  lines?: number;
}) {
  return (
    <View style={{ marginBottom: 14 }}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput
        style={[styles.input, multiline && { minHeight: lines * 22 + 24, textAlignVertical: 'top' }]}
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={colors.faint}
        multiline={multiline}
      />
    </View>
  );
}

export default function AdminScreen() {
  const insets = useSafeAreaInsets();
  const { email, isAdmin, role, checking, signOut } = useAdminAuth();
  // 더보기의 "가입 승인" 카드처럼 특정 탭을 지정해 들어오는 경우
  const { tab: wantTab } = useLocalSearchParams<{ tab?: string }>();
  const [tab, setTab] = useState<AdminTab>((wantTab as AdminTab) ?? 'verse');
  const visibleTabs = TABS.filter((t) => {
    if (t.key === 'errors') return email === OWNER_EMAIL;
    // 점검 계정은 목회자 화면(말씀)까지 전부 볼 수 있어야 새 기능을 직접
    // 시험해 볼 수 있다 — 역할이 admin이면 말씀 탭이 아예 안 보여서
    // 설교 녹음 같은 걸 확인할 방법이 없었다.
    if (email === OWNER_EMAIL) return true;
    // 말씀·설교 녹음은 목회자 몫, 나머지는 관리자 몫
    const pastorOnly = t.key === 'verse' || t.key === 'sermonRec';
    return role === 'pastor' ? pastorOnly : !pastorOnly;
  });
  // 역할이 정해지면 그 역할에 맞는 첫 탭으로 이동.
  // 점검 계정은 모든 탭이 보이는데, 그 탓에 예전과 달리 말씀 탭에 그대로
  // 머물러 "가입 승인"으로 들어와도 말씀이 열렸다 — 주소로 탭을 지정해
  // 들어온 게 아니면 목회자는 말씀, 그 외는 가입 승인으로 연다.
  useEffect(() => {
    if (!isAdmin || visibleTabs.length === 0) return;
    if (wantTab && visibleTabs.some((t) => t.key === wantTab)) {
      setTab(wantTab as AdminTab);
      return;
    }
    const preferred: AdminTab = role === 'pastor' ? 'verse' : 'members';
    const fallback = visibleTabs.some((t) => t.key === preferred) ? preferred : visibleTabs[0].key;
    if (!visibleTabs.some((t) => t.key === tab) || tab === 'verse') setTab(fallback);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin, role, wantTab]);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // 로그인 (Google 전용)
  const [loginErr, setLoginErr] = useState<string | null>(null);

  // 말씀 폼
  const [vDate, setVDate] = useState(today());
  const [vRef, setVRef] = useState('');
  const [vHero, setVHero] = useState('');
  const [vPassageTitle, setVPassageTitle] = useState('');
  const [vPassage, setVPassage] = useState('');
  const [vMeditation, setVMeditation] = useState('');
  const [vApplication, setVApplication] = useState('');
  const [vPrayer, setVPrayer] = useState('');
  // 그 날짜에 이미 있는 말씀을 불러와 칸을 채운다 — 안 그러면 저장할 때
  // 주보에서 자동 등록된 본문·묵상이 빈 값으로 덮어써진다.
  const [vImageUrl, setVImageUrl] = useState<string | null>(null);
  const [vLoaded, setVLoaded] = useState('');
  // 설교 듣기 주소 — 본문과 따로 등록한다(자동 등록된 말씀에도 주소만 덧붙일 수 있게)
  const [vSermonDate, setVSermonDate] = useState(today());
  const [vSermonUrl, setVSermonUrl] = useState('');
  // 앱에서 바로 녹음해 올리기(웹 전용) — 올리면 그날 말씀에 자동으로 연결된다
  const rec = useSermonRecorder();
  // 올린 녹음으로 만들어 둔 유튜브용 영상 — 다 되면 받기 단추가 나타난다
  // 유튜브 영상 첫 화면(표지) — 목사님이 글씨를 고치고 미리 볼 수 있다
  const [coverTitle, setCoverTitle] = useState('');
  const [coverSub, setCoverSub] = useState('새벽예배');
  const [coverUrl, setCoverUrl] = useState<string | null>(null);
  const coverBlobRef = React.useRef<Blob | null>(null);
  // 영상을 만드는 동안 알려 주기 — 누를 때의 주소를 적어 두고, 주소가
  // 바뀌면 새 영상이 준비된 것이다(1~2분 걸린다)
  const [videoBefore, setVideoBefore] = useState<string | null>(null);
  const sermonVideoUrl = useSermonVideoUrl(vSermonDate);
  const makingVideo = videoBefore !== null && (sermonVideoUrl ?? '') === videoBefore;
  useEffect(() => {
    if (videoBefore === null || (sermonVideoUrl ?? '') === videoBefore) return;
    setVideoBefore(null);
    setMsg('✓ 새 영상이 준비됐습니다. 아래 단추로 받으세요.');
  }, [sermonVideoUrl, videoBefore]);
  // 그 날짜에 이미 올려 둔 녹음이 있는지 — 있으면 첫 화면만 바꿔 영상을
  // 다시 만들 수 있다(표지 기능이 생기기 전에 올린 설교용)
  const [sermonAudioUrlForDate, setSermonAudioUrlForDate] = useState<string | null>(null);

  // 날짜를 고르면 그날 본문을 표지 제목으로 채워 둔다(고치실 수 있다)
  useEffect(() => {
    const d = (vSermonDate || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
    let on = true;
    loadVerse(d)
      .then((v) => {
        if (!on) return;
        setSermonAudioUrlForDate(v?.sermonAudioUrl ?? null);
        if (!v) return;
        setCoverTitle((cur) => cur || v.reference || '');
        setCoverSub(/주일/.test(v.passageTitle ?? '') ? '주일예배' : '새벽예배');
      })
      .catch(() => {});
    return () => {
      on = false;
    };
  }, [vSermonDate]);

  // 글씨가 바뀌면 표지를 다시 그려 보여 준다 — 올릴 때 이 그림이 쓰인다
  useEffect(() => {
    const d = (vSermonDate || today()).trim();
    let on = true;
    const t = setTimeout(() => {
      makeSermonCover({
        date: d,
        title: coverTitle || '오늘의 말씀',
        subtitle: coverSub,
        churchName: churchInfo.nameKo,
      })
        .then((b) => {
          if (!on) return;
          coverBlobRef.current = b;
          setCoverUrl((prev) => {
            if (prev) URL.revokeObjectURL(prev);
            return b ? URL.createObjectURL(b) : null;
          });
        })
        .catch(() => {});
    }, 300);
    return () => {
      on = false;
      clearTimeout(t);
    };
  }, [vSermonDate, coverTitle, coverSub]);
  const [savingVideo, setSavingVideo] = useState(false);
  // 녹음을 MP3로 바꿔 저장하는 동안(긴 설교는 몇십 초) 단추에 알린다
  const [savingFile, setSavingFile] = useState(false);
  const [upPct, setUpPct] = useState(0);
  // 짧은 녹음을 한 번 경고한 뒤 다시 누르면 올린다 — 녹음을 새로 하면 풀린다
  const [shortOk, setShortOk] = useState(false);
  // "녹음 정지"를 눌렀을 때 바로 멈추지 않고 한 번 묻는다 — 실수로 눌러
  // 새벽설교가 6초만 녹음된 적이 있다(2026-12-04).
  const [askStop, setAskStop] = useState(false);
  // 녹음 시작 전 확인 — 방해금지·자동 잠금을 챙기셨는지 한 번 짚는다.
  // 앱은 폰의 방해금지를 켤 수 없어서(아이폰이 막아 둔다) 여쭙는 게 전부다.
  const [askStart, setAskStart] = useState(false);
  const [okDnd, setOkDnd] = useState(false);
  const [okAwake, setOkAwake] = useState(false);
  const [showDndHelp, setShowDndHelp] = useState(false);
  // 매번 물으면 번거로우니 한 번 확인하면 일주일은 묻지 않는다(기기별로 기억).
  const DND_ACK_KEY = 'tvpc.recDndAck';
  const DND_ACK_DAYS = 7;
  const dndAckAt = (): number => {
    try {
      return Number(window.localStorage?.getItem(DND_ACK_KEY) ?? 0) || 0;
    } catch {
      return 0;
    }
  };
  const dndAckFresh = () => Date.now() - dndAckAt() < DND_ACK_DAYS * 86400e3;
  const rememberDndAck = () => {
    try {
      window.localStorage?.setItem(DND_ACK_KEY, String(Date.now()));
    } catch {
      /* 저장 못 해도 다음에 한 번 더 물을 뿐이다 */
    }
  };
  const [showUrlForm, setShowUrlForm] = useState(false);
  // 녹음 안내문 — 평소엔 접어 두어 시작 단추가 첫 화면에 보이게 한다
  const [showRecTips, setShowRecTips] = useState(false);

  // 소식 폼
  const [nTitle, setNTitle] = useState('');
  const [nCategory, setNCategory] = useState<'notice' | 'event'>('notice');

  // 일정 폼
  const [eDateLabel, setEDateLabel] = useState('');
  const [eTitle, setETitle] = useState('');
  const [eDetail, setEDetail] = useState('');

  // 예배 시간 — 현재 값을 불러와 편집하다 저장
  const { services: liveServices, ready: svcReady } = useServices();
  const [svc, setSvc] = useState<ServiceItem[]>([]);
  const [svcLoaded, setSvcLoaded] = useState(false);
  useEffect(() => {
    if (svcReady && !svcLoaded) {
      setSvc(liveServices.map((s) => ({ ...s })));
      setSvcLoaded(true);
    }
  }, [svcReady, svcLoaded, liveServices]);
  const updateSvc = (i: number, key: keyof ServiceItem, v: string) =>
    setSvc((list) => list.map((s, idx) => (idx === i ? { ...s, [key]: v } : s)));
  const removeSvc = (i: number) => setSvc((list) => list.filter((_, idx) => idx !== i));
  const addSvc = () => setSvc((list) => [...list, { name: '', time: '', place: '' }]);

  // 섬김이 안내 — 역할별 안내문 편집. 저장은 한 번에 다 하지 않고 역할별로
  // 따로 저장한다(여러 담당자가 각자 자기 역할만 손보는 경우가 많아서).
  const { guides: liveGuides, ready: guidesReady } = useServeGuides();
  const [guideDrafts, setGuideDrafts] = useState<Record<string, ServeGuideEntry>>({});
  const [guidesLoaded, setGuidesLoaded] = useState(false);
  useEffect(() => {
    if (guidesReady && !guidesLoaded) {
      setGuideDrafts({ ...liveGuides });
      setGuidesLoaded(true);
    }
  }, [guidesReady, guidesLoaded, liveGuides]);
  const updateGuide = (key: string, field: keyof ServeGuideEntry, v: string) =>
    setGuideDrafts((m) => ({ ...m, [key]: { ...m[key], [field]: v } }));
  const [savingGuideKey, setSavingGuideKey] = useState<string | null>(null);
  const saveGuideRow = async (key: string) => {
    setSavingGuideKey(key);
    setMsg(null);
    try {
      await saveServeGuide(key, guideDrafts[key] ?? {});
      setMsg('✓ 저장했습니다.');
    } catch (e) {
      setMsg(`저장 실패: ${e instanceof Error ? e.message : '권한을 확인해 주세요.'}`);
    } finally {
      setSavingGuideKey(null);
    }
  };

  // 주보 업로드
  const [bDate, setBDate] = useState(upcomingSunday());
  const [bPages, setBPages] = useState<BulletinPage[]>([]);
  const [bStatus, setBStatus] = useState<string | null>(null);
  const [bgStatus, setBgStatus] = useState<string | null>(null);

  // 배경 사진 출처 — 그림을 새로 올릴 때 함께 저장, 화면 열릴 때 현재 값을 불러와 보여준다
  const [vBgCredit, setVBgCredit] = useState('');
  const [vSundayCredit, setVSundayCredit] = useState('');
  useEffect(() => {
    getBgCredit('original').then(setVBgCredit).catch(() => {});
    getBgCredit('sunday').then(setVSundayCredit).catch(() => {});
  }, []);

  // 주보 자동 동기화 상태 — 토요일 저녁 자동 확인이 잘 돌았는지 표시
  const [syncInfo, setSyncInfo] = useState<string | null>(null);
  // 주보 오타 등으로 그날 말씀이 등록되지 못한 경우 — 알림과 별개로 화면에도 남긴다
  const [verseFails, setVerseFails] = useState<string[]>([]);
  // 헌금 표를 주보에서 제대로 옮겼는지 스스로 검산한 결과 — 어긋나면 여기 뜬다
  const [offeringWarn, setOfferingWarn] = useState<string | null>(null);
  // 주보를 읽다 깨진 조각들 — 주보 자체는 올라가지만 그 부분이 비어 있다
  const [troubles, setTroubles] = useState<string[]>([]);
  // 경고가 어느 주보 이야기인지
  const [warnDate, setWarnDate] = useState<string | null>(null);
  const [troublesDate, setTroublesDate] = useState<string | null>(null);
  // 이름에 요일이 든 일정이 그 요일에 없을 때 — "성찬주일"이 화요일에 올라간 적이 있다
  const [eventWarns, setEventWarns] = useState<string[]>([]);
  // 한 번만 읽으면, 문제가 고쳐진 뒤에도 화면을 띄워 둔 동안에는 묵은 경고가
  // 그대로 남는다(실제로 이미 지워진 9/27 경고를 계속 보고 계셨다).
  // 지켜보기로 바꿔, 고쳐지는 순간 화면에서도 사라지게 한다.
  useEffect(() => {
    const db = getDb();
    if (!db) return;
    return onSnapshot(
      doc(db, 'syncStatus', 'bulletin'),
      (snap) => {
        if (!snap.exists()) {
          setSyncInfo('아직 자동 확인 기록이 없습니다 (이번 토요일 오후 5:45 첫 실행)');
          return;
        }
        setVerseFails((snap.get('verseFailures') as string[] | null) ?? []);
        setOfferingWarn((snap.get('offeringWarning') as string | null) ?? null);
        setWarnDate((snap.get('offeringWarningDate') as string | null) ?? null);
        setTroubles((snap.get('troubles') as string[] | null) ?? []);
        setTroublesDate((snap.get('troublesDate') as string | null) ?? null);
        const at = (snap.get('at') as Timestamp | null)?.toDate();
        const when = at
          ? at.toLocaleString('ko-KR', {
              month: 'numeric',
              day: 'numeric',
              weekday: 'short',
              hour: 'numeric',
              minute: '2-digit',
            })
          : '';
        setSyncInfo(
          `마지막 자동 확인: ${when} ✓ · ${String(snap.get('bulletinDate') ?? '')} 주보 — ${String(snap.get('note') ?? '')}`,
        );
      },
      () => setSyncInfo(null),
    );
  }, []);

  // 일정(홈페이지 달력·구글 캘린더)에서 요일이 어긋난 건 — 같은 자리에 띄운다
  useEffect(() => {
    const db = getDb();
    if (!db) return;
    return onSnapshot(
      doc(db, 'syncStatus', 'events'),
      (snap) => {
        setEventWarns(
          snap.exists() ? ((snap.get('weekdayWarnings') as string[] | null) ?? []) : [],
        );
      },
      () => {},
    );
  }, []);

  // 긴급 알림 폼
  const [aTitle, setATitle] = useState('긴급 공지');
  const [aBody, setABody] = useState('');
  const [aResult, setAResult] = useState<string | null>(null);
  const [aRecent, setARecent] = useState<AlertDoc[]>([]);
  const [aDevices, setADevices] = useState<PushDevice[] | null>(null);
  // 오류 탭 — 잡히지 않은 예외를 사용자보다 먼저 발견하려고
  const [errorLogs, setErrorLogs] = useState<ErrorLogDoc[] | null>(null);

  useEffect(() => {
    if (isAdmin && tab === 'alert') {
      getRecentAlerts(3).then(setARecent).catch(() => {});
      getPushDevices().then(setADevices).catch(() => setADevices(null));
    }
    if (isAdmin && tab === 'errors') {
      getRecentErrorLogs(30).then(setErrorLogs).catch(() => setErrorLogs([]));
    }
  }, [isAdmin, tab]);

  // 발송 결과 확인 — 서버가 상태를 sent로 바꿀 때까지 지켜본다 (보통 몇 초)
  const watchAlertResult = (id: string) => {
    let tries = 0;
    const check = async () => {
      tries++;
      try {
        const a = await getAlert(id);
        if (a?.status === 'sent') {
          setAResult(`✓ 발송 완료 — ${a.sentCount ?? 0}대 기기에 전송했습니다.`);
          getRecentAlerts(3).then(setARecent).catch(() => {});
          return;
        }
      } catch {}
      if (tries < 90) {
        setTimeout(check, tries < 10 ? 3_000 : 10_000);
      } else {
        setAResult(
          '아직 발송 확인이 안 됩니다. 잠시 후 이 탭을 다시 열어 발송 내역을 확인해 주세요.',
        );
      }
    };
    setTimeout(check, 3_000);
  };

  const sendAlertForm = async () => {
    const title = aTitle.trim();
    const body = aBody.trim();
    if (!title || !body) {
      setMsg('제목과 내용을 모두 입력해 주세요.');
      return;
    }
    const question = '알림을 켠 모든 기기로 긴급 알림을 보낼까요?';
    const ok = await new Promise<boolean>((resolve) => {
      if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
        resolve(window.confirm(question));
      } else {
        Alert.alert('긴급 알림 발송', question, [
          { text: '취소', style: 'cancel', onPress: () => resolve(false) },
          { text: '보내기', style: 'destructive', onPress: () => resolve(true) },
        ]);
      }
    });
    if (!ok) return;

    setMsg(null);
    setAResult(null);
    setBusy(true);
    try {
      const id = await createAlert(title, body);
      setAResult('✓ 발송을 시작했습니다. 잠시 후 아래에 발송 완료가 표시됩니다.');
      setABody('');
      watchAlertResult(id);
    } catch (e) {
      setMsg(`발송 실패: ${e instanceof Error ? e.message : '권한을 확인해 주세요.'}`);
    } finally {
      setBusy(false);
    }
  };

  // 교인 승인 / 헌금 입력
  const pending = usePendingMembers(isAdmin);
  const approved = useApprovedMembers(isAdmin);
  const revoked = useRevokedMembers(isAdmin);
  const guests = useGuestMembers(isAdmin);
  const [oEmail, setOEmail] = useState('');
  const [oItem, setOItem] = useState('');
  const [oDate, setODate] = useState(today());
  const [oAmount, setOAmount] = useState('');

  // 해제/재승인 사유 입력 — audit trail로 기록해 리포트에 남긴다.
  // 해제는 미리 정해둔 사유 중 고르고("직접입력"이면 자유 입력), 재승인은 자유 입력.
  const [reasonPrompt, setReasonPrompt] = useState<
    { uid: string; name: string; action: 'revoke' | 'reapprove' } | null
  >(null);
  const [reasonText, setReasonText] = useState('');
  const [reasonPreset, setReasonPreset] = useState<(typeof REVOKE_REASONS)[number]>(
    REVOKE_REASONS[0],
  );
  const [reasonDropOpen, setReasonDropOpen] = useState(false);
  const confirmReasonPrompt = () => {
    if (!reasonPrompt) return;
    const { uid, name, action } = reasonPrompt;
    const reason =
      action === 'revoke'
        ? reasonPreset === '직접입력'
          ? reasonText.trim()
          : reasonPreset
        : reasonText.trim();
    setReasonPrompt(null);
    setReasonText('');
    setReasonDropOpen(false);
    if (action === 'revoke') {
      submit(() => revokeMember(uid, reason), `${name}님의 승인을 해제했습니다.`);
    } else {
      submit(() => reapproveMember(uid, reason), `${name}님을 다시 승인했습니다.`);
    }
  };

  /** 승인·해제된 교인 명단을 CSV로 내려받는다 — 나중에 리포트로 제출할 때 사용.
   * 해제된 교인도 언제 해제됐는지와 함께 남겨 기록이 되게 한다. */
  const exportApprovedCsv = () => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') {
      setMsg('명단 내려받기는 웹 브라우저에서 해주세요.');
      return;
    }
    const header = [
      '이름',
      '이메일',
      '교인구분',
      '자기소개',
      '가입일',
      '상태',
      '해제일',
      '해제한 사람',
      '해제 사유',
      '재승인일',
      '재승인한 사람',
      '재승인 사유',
    ];
    const escape = (v: string) => `"${v.replace(/"/g, '""')}"`;
    const toRow = (m: (typeof approved)[number]) =>
      [
        m.name,
        m.email,
        m.memberType === 'new' ? '새로 가입' : '기존 교인',
        m.bio ?? '',
        new Date(m.createdAt).toLocaleDateString('ko-KR'),
        m.status === 'revoked' ? '해제됨' : m.status === 'guest' ? '손님' : '승인됨',
        m.revokedAt ? new Date(m.revokedAt).toLocaleDateString('ko-KR') : '',
        m.revokedBy ?? '',
        m.revokeReason ?? '',
        m.reapprovedAt ? new Date(m.reapprovedAt).toLocaleDateString('ko-KR') : '',
        m.reapprovedBy ?? '',
        m.reapproveReason ?? '',
      ]
        .map(escape)
        .join(',');
    // 손님도 리포트에 함께 담는다 — 명단에서 빠지면 누가 왜 앨범을 못 보는지
    // 나중에 확인할 길이 없다
    const rows = [...approved, ...guests, ...revoked].map(toRow);
    // 앞에 BOM을 붙여야 엑셀에서 한글이 안 깨진다
    const csv = '\uFEFF' + [header.map(escape).join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `교우명단_${today()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const doGoogleLogin = async () => {
    setLoginErr(null);
    setBusy(true);
    try {
      await adminGoogleSignIn();
    } catch {
      setLoginErr('Google 로그인에 실패했습니다. 잠시 후 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  };

  const submit = async (fn: () => Promise<void>, done: string) => {
    setMsg(null);
    setBusy(true);
    try {
      await fn();
      setMsg(`✓ ${done}`);
    } catch (e) {
      setMsg(`저장 실패: ${e instanceof Error ? e.message : '권한을 확인해 주세요.'}`);
    } finally {
      setBusy(false);
    }
  };

  // 오류 탭 '전체 지우기' — 확인한 옛 기록을 지워서, 이후 새로 쌓이는
  // 기록만 보면 지금도 나는 문제인지 바로 알 수 있게 한다.
  const clearErrorLogs = async () => {
    const question = `오류 기록 ${errorLogs?.length ?? 0}건을 모두 지울까요?`;
    const ok = await new Promise<boolean>((resolve) => {
      if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
        resolve(window.confirm(question));
      } else {
        Alert.alert('오류 기록 지우기', question, [
          { text: '취소', style: 'cancel', onPress: () => resolve(false) },
          { text: '지우기', style: 'destructive', onPress: () => resolve(true) },
        ]);
      }
    });
    if (!ok) return;
    await submit(async () => {
      await deleteAllErrorLogs();
      setErrorLogs([]);
    }, '오류 기록을 모두 지웠습니다.');
  };

  useEffect(() => {
    const date = vDate.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    let stale = false;
    loadVerse(date)
      .then((v) => {
        if (stale) return;
        if (v) {
          setVRef(v.reference ?? '');
          setVHero(v.heroText ?? '');
          setVPassageTitle(v.passageTitle ?? '');
          setVPassage(passageToText(v.passage));
          setVMeditation(v.meditation ?? '');
          setVApplication((v.application ?? []).join('\n'));
          setVPrayer(v.prayer ?? '');
          setVImageUrl(v.imageUrl ?? null);
          setVLoaded(`${date} 말씀을 불러왔습니다. 고칠 곳만 고치고 저장하세요.`);
        } else {
          setVImageUrl(null);
          setVLoaded(`${date}에 등록된 말씀이 없습니다. 새로 등록합니다.`);
        }
      })
      .catch(() => {
        if (!stale) setVLoaded('');
      });
    return () => {
      stale = true;
    };
  }, [vDate]);

  const saveVerseForm = () =>
    submit(async () => {
      if (!vDate || !vRef || !vHero) throw new Error('날짜·구절·홈 카드 문구는 필수입니다.');
      // 말씀 등록은 새벽예배용이다. 주일은 주보의 성경봉독이 자동으로
      // 채우는 자리라, 여기서 저장하면 주보 내용을 덮어쓸 뿐 아니라
      // 'manual' 표시 때문에 그 뒤로 주보가 그 날짜를 영영 못 채운다.
      if (isSundayDate(vDate.trim())) {
        throw new Error(
          '주일 말씀은 주보 성경봉독에서 자동으로 등록됩니다. 새벽예배 날짜(월~토)로 넣어 주세요.',
        );
      }
      await saveVerse({
        date: vDate.trim(),
        reference: vRef.trim(),
        heroText: vHero.trim(),
        passageTitle: vPassageTitle.trim() || vRef.trim(),
        passage: parsePassage(vPassage),
        meditation: vMeditation.trim(),
        application: vApplication.split('\n').map((l) => l.trim()).filter(Boolean),
        prayer: vPrayer.trim(),
        // 불러온 값을 그대로 돌려준다 — null로 보내면 관리자가 넣어 둔 그림이 지워진다
        imageUrl: vImageUrl,
      });
    }, `${vDate} 말씀이 등록됐습니다. 앱에 바로 반영됩니다.`);

  const saveSermonUrlForm = () =>
    submit(
      async () => {
        if (!vSermonDate) throw new Error('날짜는 필수입니다.');
        await saveVerseSermonUrl(vSermonDate.trim(), vSermonUrl.trim());
      },
      vSermonUrl.trim()
        ? `${vSermonDate} 설교 듣기 주소가 등록됐습니다. 앱에 바로 반영됩니다.`
        : `${vSermonDate} 설교 듣기 주소를 지웠습니다. 다시 "준비 중"으로 안내됩니다.`,
    );

  /** 새벽설교는 보통 30~40분이다. 이보다 턱없이 짧으면 올리기 전에 묻는다 */
  const SHORT_RECORDING_SEC = 5 * 60;

  const uploadRecording = () =>
    submit(async () => {
      const date = (vSermonDate || today()).trim();
      if (!rec.blob) throw new Error('먼저 녹음을 해주세요.');
      // 2026-12-04 새벽설교가 6초짜리로 올라가 그대로 교인들에게 나갔다.
      // 녹음이 중간에 끊겼는데 모르고 올리신 것이라, 올리기 전에 한 번 묻는다.
      if (rec.seconds > 0 && rec.seconds < SHORT_RECORDING_SEC && !shortOk) {
        setShortOk(true);
        throw new Error(
          `녹음이 ${mmss(rec.seconds)}밖에 안 됩니다. 중간에 끊긴 게 아닌지 들어 보시고, ` +
            `그래도 올리시려면 "설교 녹음 올리기"를 한 번 더 눌러 주세요.`,
        );
      }
      setShortOk(false);
      setUpPct(0);
      try {
        await uploadSermonAudio(date, rec.blob, rec.ext, setUpPct, coverBlobRef.current);
      } finally {
        setUpPct(0);
      }
      rec.reset();
      setVSermonDate(date);
      setVideoBefore(sermonVideoUrl ?? '');
    }, `${(vSermonDate || today()).trim()} 설교 녹음이 올라갔습니다. 앱에 바로 반영됩니다.`);

  const pickNewsBannerImage = () => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') {
      setMsg('배너 그림 업로드는 웹 브라우저에서 해주세요.');
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      setBusy(true);
      setMsg(null);
      try {
        await saveNewsBanner(file);
        setMsg('소식 배너가 등록됐습니다. 소식 화면의 교회 소식 카드에 바로 반영됩니다.');
      } catch (e) {
        setMsg(`저장 실패: ${e instanceof Error ? e.message : '알 수 없는 오류'}`);
      } finally {
        setBusy(false);
      }
    };
    input.click();
  };

  const pickSundayBgImage = () => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') {
      setMsg('배경 그림 업로드는 컴퓨터 브라우저에서 해주세요.');
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      setBusy(true);
      setMsg(null);
      try {
        await saveSundayBg(file, vSundayCredit, setMsg);
        setMsg('주일 카드 배경이 등록됐습니다. 시간대(아침·오후·노을·밤)에 따라 바뀝니다.');
      } catch (e) {
        setMsg(`저장 실패: ${e instanceof Error ? e.message : '알 수 없는 오류'}`);
      } finally {
        setBusy(false);
      }
    };
    input.click();
  };

  const pickVerseBgImage = () => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') {
      setMsg('배경 그림 업로드는 컴퓨터 브라우저에서 해주세요.');
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      setBusy(true);
      setMsg(null);
      try {
        await gradeAndSaveVerseBg(file, vBgCredit, setBgStatus);
        setMsg('배경이 등록됐습니다. 시간대에 따라 자동으로 바뀝니다.');
      } catch (e) {
        setBgStatus(null);
        setMsg(`변환 실패: ${e instanceof Error ? e.message : '알 수 없는 오류'}`);
      } finally {
        setBusy(false);
      }
    };
    input.click();
  };

  const pickBulletinPdf = () => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') {
      setMsg('주보 PDF 업로드는 컴퓨터 브라우저에서 해주세요.');
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/pdf';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      setBusy(true);
      setMsg(null);
      setBPages([]);
      setBStatus('PDF 변환 중…');
      try {
        const pages = await convertPdfToBulletinPages(file, (d, t) =>
          setBStatus(`PDF 변환 중… ${d}/${t}장`),
        );
        setBPages(pages);
        setBStatus(`${pages.length}페이지 준비 완료 — 순서를 확인하고 등록을 누르세요.`);
        // 파일명에서 날짜 추측 (예: 20260719.pdf)
        const m = file.name.match(/(20\d{2})[-._]?(\d{2})[-._]?(\d{2})/);
        if (m) setBDate(`${m[1]}-${m[2]}-${m[3]}`);
      } catch (e) {
        setBStatus(null);
        setMsg(`변환 실패: ${e instanceof Error ? e.message : '알 수 없는 오류'}`);
      } finally {
        setBusy(false);
      }
    };
    input.click();
  };

  const saveBulletinForm = () =>
    submit(async () => {
      if (!bPages.length) throw new Error('먼저 PDF 파일을 선택해 주세요.');
      await saveBulletin(bDate.trim(), bPages);
      setBStatus(null);
      setBPages([]);
    }, `${bDate} 주보가 등록됐습니다. 앱 "주보 보기"에 바로 반영됩니다.`);

  const saveNewsForm = () =>
    submit(async () => {
      if (!nTitle.trim()) throw new Error('제목을 입력해 주세요.');
      await saveNews({ category: nCategory, title: nTitle.trim(), date: today(), imageUrl: null });
      setNTitle('');
    }, '소식이 등록됐습니다.');

  const saveEventForm = () =>
    submit(async () => {
      if (!eDateLabel.trim() || !eTitle.trim()) throw new Error('날짜와 제목을 입력해 주세요.');
      await saveEvent({
        dateLabel: eDateLabel.trim(),
        title: eTitle.trim(),
        detail: eDetail.trim(),
        imageUrl: null,
      });
      setEDateLabel('');
      setETitle('');
      setEDetail('');
    }, '일정이 등록됐습니다. 홈 화면에 표시됩니다.');

  if (checking) {
    return (
      <View style={styles.screen}>
        <OverlayHeader title="관리자" />
        <ActivityIndicator style={{ marginTop: 60 }} color={colors.primary} />
      </View>
    );
  }

  // 로그인 전 / 권한 없음
  if (!email || !isAdmin) {
    return (
      <KeyboardAvoidingView
        style={styles.screen}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <OverlayHeader title="관리자" />
        <ScrollView contentContainerStyle={styles.content}>
          <View style={[styles.card, shadows.card]}>
            {email && !isAdmin ? (
              <>
                <Text style={styles.loginTitle}>권한이 없는 계정입니다</Text>
                <Text style={styles.loginSub}>
                  {email} 계정에 관리자 권한이 없습니다. 관리자에게 문의해 주세요.
                </Text>
                <Pressable style={styles.primaryBtn} onPress={signOut}>
                  <Text style={styles.primaryBtnText}>다른 계정으로 로그인</Text>
                </Pressable>
              </>
            ) : (
              <>
                <Text style={styles.loginTitle}>교역자 로그인</Text>
                <Text style={styles.loginSub}>
                  오늘의 말씀·소식·일정을 등록할 수 있는 관리자 전용 화면입니다.
                  등록된 교역자 Google 계정으로만 들어올 수 있습니다.
                </Text>
                <Pressable
                  style={[styles.googleBtn, busy && { opacity: 0.6 }]}
                  onPress={doGoogleLogin}
                  disabled={busy}
                >
                  <Text style={styles.googleG}>G</Text>
                  <Text style={styles.googleBtnText}>
                    {busy ? '로그인 중…' : 'Google 계정으로 로그인'}
                  </Text>
                </Pressable>
                {loginErr ? <Text style={styles.error}>{loginErr}</Text> : null}
              </>
            )}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    );
  }

  // 관리자 화면 — 목회자와 관리자는 할 수 있는 일이 다르다. 머리글도
  // 그 사람의 자리로 적는다(목회자에게 '관리자'라고 적혀 있었다).
  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <OverlayHeader
        title={
          // 점검 계정은 목회자 탭까지 모두 보인다 — 남들에게도 그렇게 보이는
          // 줄 알기 쉬워, 머리글에 '점검'이라고 적어 둔다.
          email === OWNER_EMAIL
            ? '관리자 (점검)'
            : role === 'pastor'
              ? '목회자'
              : '관리자'
        }
        right={
          <Pressable onPress={signOut} hitSlop={8}>
            <LogOut size={20} color={colors.muted} strokeWidth={1.9} />
          </Pressable>
        }
      />
      <SegmentTabs tabs={visibleTabs} active={tab} onChange={(t) => { setTab(t); setMsg(null); }} />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 40 }]}
        keyboardShouldPersistTaps="handled"
      >
        {msg ? (
          <Text style={[styles.msg, msg.startsWith('✓') ? styles.msgOk : styles.error]}>{msg}</Text>
        ) : null}

        {/* 주보에 책 이름이 틀리게 찍히면 그날 말씀이 통째로 안 들어간다. 앱에는
            어제 말씀이 그대로 남을 뿐 표시가 없어 모르고 지나가기 쉽다.
            고치는 건 관리자 몫이라 목회자에게는 안 보이고, 어느 탭을 보고
            있든 눈에 띄도록 탭 내용 위에 둔다(탭 목록에 '주보'가 없어서
            그 안에 두면 아무도 못 본다). */}
        {role !== 'pastor' && verseFails.length > 0 && (
          <View style={styles.failBox}>
            <Text style={styles.failTitle}>말씀이 등록되지 못한 날이 있습니다</Text>
            <Text style={styles.failText}>{verseFails.join('\n')}</Text>
            <Text style={styles.failText}>
              주보의 성경 책 이름 표기가 성경과 다를 때 생깁니다. 확인해 주세요.
            </Text>
          </View>
        )}

        {role !== 'pastor' && troubles.length > 0 && (
          <View style={styles.failBox}>
            <Text style={styles.failTitle}>
              {bulletinLabel(troublesDate)}주보를 읽다 문제가 있었습니다
            </Text>
            <Text style={styles.failText}>{troubles.map((t) => `· ${t}`).join('\n')}</Text>
            <Text style={styles.failText}>
              주보는 올라갔지만 위 부분이 비어 있거나 잘못 들어갔을 수 있습니다. 앱에서 그
              부분을 한 번 봐 주세요.
            </Text>
          </View>
        )}

        {role !== 'pastor' && eventWarns.length > 0 && (
          <View style={styles.failBox}>
            <Text style={styles.failTitle}>일정의 요일이 맞지 않습니다</Text>
            <Text style={styles.failText}>{eventWarns.map((t) => `· ${t}`).join('\n')}</Text>
            <Text style={styles.failText}>
              이름에 요일이 들어 있는데 다른 요일에 올라간 일정입니다. 교회 달력(구글 캘린더)의
              반복 설정이나 날짜를 한 번 봐 주세요.
            </Text>
          </View>
        )}

        {role !== 'pastor' && offeringWarn && (
          <View style={styles.failBox}>
            <Text style={styles.failTitle}>
              {bulletinLabel(warnDate)}헌금 표가 주보와 맞지 않습니다
            </Text>
            <Text style={styles.failText}>{offeringWarn}</Text>
            <Text style={styles.failText}>
              주보의 헌금 표를 앱으로 옮기면서 숫자가 빠졌을 수 있습니다. 주보와 앱의 「지난주일
              헌금」을 한 번 맞춰 봐 주세요.
            </Text>
          </View>
        )}

        {tab === 'verse' && (
          <View style={[styles.card, shadows.card]}>
            <Field label="날짜 (YYYY-MM-DD)" value={vDate} onChange={setVDate} placeholder={today()} />
            <Text style={styles.bgHint}>
              새벽예배 말씀을 넣는 곳입니다(월~토). 주일 말씀은 주보 성경봉독에서 자동으로
              등록되므로 여기서 넣지 않습니다.
            </Text>
            {isSundayDate(vDate.trim()) && (
              <Text style={styles.recWarn}>
                {vDate.trim()}은 주일입니다. 이 날짜로는 등록되지 않습니다.
              </Text>
            )}
            {!!vLoaded && <Text style={styles.bgHint}>{vLoaded}</Text>}
            <Field label="성경 구절" value={vRef} onChange={setVRef} placeholder="예: 시편 23:1" />
            <Field
              label="홈 카드 문구 (큰 글씨, 2–3줄)"
              value={vHero}
              onChange={setVHero}
              placeholder={'여호와는 나의 목자시니\n내게 부족함이 없으리로다'}
              multiline
              lines={3}
            />
            <Field label="본문 제목" value={vPassageTitle} onChange={setVPassageTitle} placeholder="예: 시편 23:1–6" />
            <Field
              label="본문 (한 줄에 한 절, 절 번호로 시작)"
              value={vPassage}
              onChange={setVPassage}
              placeholder={'1 여호와는 나의 목자시니 내가 부족함이 없으리로다\n2 그가 나를 푸른 초장에 누이시며…'}
              multiline
              lines={6}
            />
            <Field label="묵상" value={vMeditation} onChange={setVMeditation} multiline lines={6} />
            <Field
              label="적용 (한 줄에 하나씩)"
              value={vApplication}
              onChange={setVApplication}
              multiline
              lines={3}
            />
            <Field label="기도" value={vPrayer} onChange={setVPrayer} multiline lines={4} />
            <Pressable
              style={[styles.primaryBtn, busy && { opacity: 0.6 }]}
              onPress={saveVerseForm}
              disabled={busy}
            >
              <Text style={styles.primaryBtnText}>{busy ? '저장 중…' : '말씀 등록'}</Text>
            </Pressable>

            {/* 말씀카드 배경 — 그림 한 장으로 시간대별 5종 자동 생성 */}
            <View style={styles.bgDivider} />
            <Text style={styles.blockTitle}>말씀카드 배경 그림</Text>
            <Text style={styles.bgHint}>
              밝은 낮 풍경 그림 한 장을 올리면 새벽(해돋이)·아침·오후·저녁(노을)·밤(달과 별)
              5가지 시간대 버전을 자동으로 만들어 앱 전체에 적용합니다.
            </Text>
            <Field
              label="사진 출처 (예: Canva, Openverse · 작가명)"
              value={vBgCredit}
              onChange={setVBgCredit}
              placeholder="Canva"
            />
            <Pressable
              style={[styles.primaryBtn, busy && { opacity: 0.6 }]}
              onPress={pickVerseBgImage}
              disabled={busy}
            >
              <Text style={styles.primaryBtnText}>배경 그림 선택 (자동 변환)</Text>
            </Pressable>
            <Pressable
              style={[styles.secondaryBtn, busy && { opacity: 0.6 }]}
              onPress={() =>
                submit(async () => {
                  await regradeVerseBg(setBgStatus);
                }, '저장된 원본으로 다시 변환했습니다.')
              }
              disabled={busy}
            >
              <Text style={styles.secondaryBtnText}>저장된 원본으로 다시 변환</Text>
            </Pressable>
            <Pressable
              style={styles.ghostBtn}
              onPress={() =>
                submit(async () => {
                  await saveBgCreditOnly('original', vBgCredit);
                }, '사진 출처를 저장했습니다.')
              }
              disabled={busy}
            >
              <Text style={styles.ghostBtnText}>그림은 그대로, 출처만 저장</Text>
            </Pressable>
            {bgStatus ? <Text style={styles.bgStatus}>{bgStatus}</Text> : null}
            <Pressable
              style={styles.ghostBtn}
              onPress={() =>
                submit(async () => {
                  await resetVerseBg();
                  setBgStatus(null);
                }, '기본 그림으로 되돌렸습니다.')
              }
              disabled={busy}
            >
              <Text style={styles.ghostBtnText}>기본 그림으로 되돌리기</Text>
            </Pressable>

            {/* 주일 전용 배경 (선택) */}
            <View style={styles.bgDivider} />
            <Text style={styles.blockTitle}>주일예배 카드 배경 (선택)</Text>
            <Text style={styles.bgHint}>
              주일·월요일 카드에 쓸 그림을 따로 올릴 수 있습니다. 올린 한 장에서
              시간대 5종(새벽 해돋이·아침·오후 햇살·저녁 노을·밤 달과 별)을 만들어,
              보는 시간에 맞는 그림이 나옵니다. 글씨 색도 그림 밝기에 맞춰 자동으로
              정해집니다. 등록하지 않으면 평일과 같은 시간대 배경을 씁니다.
            </Text>
            <Field
              label="사진 출처 (예: Canva, Openverse · 작가명)"
              value={vSundayCredit}
              onChange={setVSundayCredit}
              placeholder="Canva"
            />
            <Pressable
              style={[styles.secondaryBtn, busy && { opacity: 0.6 }]}
              onPress={pickSundayBgImage}
              disabled={busy}
            >
              <Text style={styles.secondaryBtnText}>주일 배경 그림 선택</Text>
            </Pressable>
            <Pressable
              style={[styles.secondaryBtn, busy && { opacity: 0.6 }]}
              onPress={() =>
                submit(
                  async () => {
                    await regradeSundayBg(setMsg);
                  },
                  '주일 배경을 시간대 5종으로 만들었습니다.',
                )
              }
              disabled={busy}
            >
              <Text style={styles.secondaryBtnText}>올려둔 주일 그림으로 시간대 만들기</Text>
            </Pressable>
            <Pressable
              style={styles.ghostBtn}
              onPress={() =>
                submit(async () => {
                  await saveBgCreditOnly('sunday', vSundayCredit);
                }, '사진 출처를 저장했습니다.')
              }
              disabled={busy}
            >
              <Text style={styles.ghostBtnText}>그림은 그대로, 출처만 저장</Text>
            </Pressable>
            <Pressable
              style={styles.ghostBtn}
              onPress={() =>
                submit(async () => {
                  await clearSundayBg();
                }, '주일 전용 배경을 지웠습니다. 주일에도 시간대 배경을 씁니다.')
              }
              disabled={busy}
            >
              <Text style={styles.ghostBtnText}>주일 배경 지우기</Text>
            </Pressable>
          </View>
        )}

        {tab === 'bulletin' && (
          <View style={[styles.card, shadows.card]}>
            {syncInfo ? (
              <View style={styles.syncBox}>
                <Text style={styles.syncBoxText}>{syncInfo}</Text>
              </View>
            ) : null}
            <Text style={styles.blockTitle}>주보 PDF 업로드</Text>
            <Field
              label="주보 날짜 (YYYY-MM-DD)"
              value={bDate}
              onChange={setBDate}
              placeholder={upcomingSunday()}
            />
            <Pressable
              style={[styles.secondaryBtn, busy && { opacity: 0.6 }]}
              onPress={pickBulletinPdf}
              disabled={busy}
            >
              <Text style={styles.secondaryBtnText}>
                {busy && bStatus ? bStatus : 'PDF 파일 선택'}
              </Text>
            </Pressable>
            {bStatus && !busy ? <Text style={styles.hintText}>{bStatus}</Text> : null}
            {bPages.length > 0 && (
              <View style={styles.bulletinPreviewRow}>
                {bPages.map((p, i) => (
                  <View key={i} style={styles.bulletinThumbWrap}>
                    <Image
                      source={{ uri: p.image }}
                      style={{ width: 92, height: Math.round(92 * (p.h / p.w)), borderRadius: 6 }}
                    />
                    <Text style={styles.bulletinThumbNum}>{i + 1}</Text>
                  </View>
                ))}
              </View>
            )}
            {bPages.length > 0 && (
              <Pressable
                style={[styles.primaryBtn, busy && { opacity: 0.6 }]}
                onPress={saveBulletinForm}
                disabled={busy}
              >
                <Text style={styles.primaryBtnText}>
                  {busy ? '저장 중…' : `주보 등록 (${bPages.length}페이지)`}
                </Text>
              </Pressable>
            )}
            <Text style={styles.hintText}>
              접는 주보(가로 2장)는 자동으로 반쪽 4면이 되고, 읽는 순서(1→2→3→4면)로
              정렬됩니다. 등록하면 누구나 앱 "주보 보기"(app.tvpc.church/bulletin)에서
              볼 수 있습니다 — QR 코드 인쇄용 주소도 이 주소입니다. 업로드는 컴퓨터
              브라우저에서 해주세요.
            </Text>
          </View>
        )}

        {tab === 'news' && (
          <View style={[styles.card, shadows.card]}>
            <Text style={styles.fieldLabel}>분류</Text>
            <View style={styles.chipRow}>
              {(
                [
                  { key: 'notice', label: '공지' },
                  { key: 'event', label: '행사' },
                ] as const
              ).map((c) => (
                <Pressable
                  key={c.key}
                  style={[styles.chip, nCategory === c.key && styles.chipActive]}
                  onPress={() => setNCategory(c.key)}
                >
                  <Text style={[styles.chipText, nCategory === c.key && styles.chipTextActive]}>
                    {c.label}
                  </Text>
                </Pressable>
              ))}
            </View>
            <Field label="제목" value={nTitle} onChange={setNTitle} placeholder="예: 여름 수련회 등록 안내" />
            <Pressable
              style={[styles.primaryBtn, busy && { opacity: 0.6 }]}
              onPress={saveNewsForm}
              disabled={busy}
            >
              <Text style={styles.primaryBtnText}>{busy ? '저장 중…' : '소식 등록'}</Text>
            </Pressable>

            <View style={styles.bgDivider} />
            <Text style={styles.blockTitle}>교회 소식 카드 배너</Text>
            <Text style={styles.bgHint}>
              소식 화면의 '교회 소식' 카드 썸네일로 쓸 그림입니다. 올리면 지난
              소식 카드까지 전부 이 그림으로 보입니다.
            </Text>
            <Pressable
              style={[styles.secondaryBtn, busy && { opacity: 0.6 }]}
              onPress={pickNewsBannerImage}
              disabled={busy}
            >
              <Text style={styles.secondaryBtnText}>배너 그림 올리기</Text>
            </Pressable>
            <Pressable
              style={[styles.ghostBtn, busy && { opacity: 0.6 }]}
              onPress={() =>
                submit(async () => {
                  await clearNewsBanner();
                }, '소식 배너를 지웠습니다. 카드가 기본 아이콘으로 돌아갑니다.')
              }
              disabled={busy}
            >
              <Text style={styles.ghostBtnText}>배너 지우기</Text>
            </Pressable>
          </View>
        )}

        {tab === 'alert' && (
          <View style={[styles.card, shadows.card]}>
            <Text style={styles.blockTitle}>긴급 알림 보내기</Text>
            <Text style={styles.bgHint}>
              더보기 탭에서 알림을 켠 모든 기기로 몇 초 안에 푸시 알림이 전송됩니다.
              앱이 닫혀 있어도 화면에 알림이 뜨고, 확인할 때까지 사라지지 않습니다.
            </Text>
            <Field label="제목" value={aTitle} onChange={setATitle} placeholder="예: 긴급 공지" />
            <Field
              label="내용"
              value={aBody}
              onChange={setABody}
              placeholder="예: 오늘 저녁 예배는 폭우로 온라인으로 전환합니다."
              multiline
              lines={4}
            />
            <Pressable
              style={[styles.primaryBtn, { backgroundColor: colors.heartActive }, busy && { opacity: 0.6 }]}
              onPress={sendAlertForm}
              disabled={busy}
            >
              <Text style={styles.primaryBtnText}>{busy ? '보내는 중…' : '긴급 알림 발송'}</Text>
            </Pressable>
            {aResult ? (
              <View style={{ marginTop: 12 }}>
                <Text style={aResult.startsWith('✓') ? styles.bgStatus : styles.hintText}>
                  {aResult}
                </Text>
              </View>
            ) : null}

            {aRecent.length > 0 && (
              <>
                <View style={styles.bgDivider} />
                <Text style={styles.blockTitle}>최근 발송 내역</Text>
                {aRecent.map((a) => (
                  <View key={a.id} style={styles.alertRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.pendingName} numberOfLines={1}>
                        {a.title}
                      </Text>
                      <Text style={styles.pendingMeta} numberOfLines={2}>
                        {new Date(a.createdAt).toLocaleString('ko-KR', {
                          month: 'numeric',
                          day: 'numeric',
                          hour: 'numeric',
                          minute: '2-digit',
                        })}{' '}
                        · {a.body}
                      </Text>
                    </View>
                    <Text
                      style={[
                        styles.alertStatus,
                        a.status === 'pending' && { color: colors.tagOrangeText },
                      ]}
                    >
                      {a.status === 'sent'
                        ? `${a.sentCount ?? 0}대 발송`
                        : a.status === 'pending' || a.status === 'sending'
                          ? '발송 중'
                          : '만료'}
                    </Text>
                  </View>
                ))}
              </>
            )}

            <View style={styles.bgDivider} />
            <Text style={styles.blockTitle}>
              알림 켠 기기{aDevices ? ` (${aDevices.length}대)` : ''}
            </Text>
            {aDevices && aDevices.length === 0 && (
              <Text style={styles.emptyText}>아직 알림을 켠 기기가 없습니다.</Text>
            )}
            {(aDevices ?? []).map((d) => (
              <View key={d.id} style={styles.alertRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.pendingName} numberOfLines={1}>
                    {d.name || d.email || '미가입 기기'}
                  </Text>
                  <Text style={styles.pendingMeta}>
                    {deviceKind(d.ua)} ·{' '}
                    {new Date(d.createdAt).toLocaleDateString('ko-KR', {
                      month: 'numeric',
                      day: 'numeric',
                    })}{' '}
                    알림 켬
                  </Text>
                </View>
              </View>
            ))}
            <Text style={styles.hintText}>
              긴급 알림은 위 기기들에만 도착합니다. 교인 가입(로그인)이 된 기기는
              이름이 보이고, 가입 없이 알림만 켠 기기는 "미가입 기기"로 표시됩니다.
              긴급할 때만 사용해 주세요.
            </Text>
          </View>
        )}

        {tab === 'errors' && (
          <View style={[styles.card, shadows.card]}>
            <View style={styles.errorHeadRow}>
              <Text style={[styles.blockTitle, { marginBottom: 0 }]}>
                최근 오류{errorLogs ? ` (${errorLogs.length}건)` : ''}
              </Text>
              {!!errorLogs?.length && (
                <Pressable onPress={clearErrorLogs} disabled={busy} hitSlop={8}>
                  <Text style={styles.errorClearBtnText}>전체 지우기</Text>
                </Pressable>
              )}
            </View>
            {errorLogs === null && <ActivityIndicator color={colors.primary} />}
            {errorLogs && errorLogs.length === 0 && (
              <Text style={styles.emptyText}>최근에 기록된 오류가 없습니다.</Text>
            )}
            {(errorLogs ?? []).map((e) => (
              <View key={e.id} style={styles.alertRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.pendingName} numberOfLines={2}>
                    {e.message}
                  </Text>
                  <Text style={styles.pendingMeta} numberOfLines={1}>
                    {e.path ?? '알 수 없는 화면'} · {deviceKind(e.ua ?? '')} ·{' '}
                    {new Date(e.ts).toLocaleString('ko-KR', {
                      month: 'numeric',
                      day: 'numeric',
                      hour: 'numeric',
                      minute: '2-digit',
                    })}
                  </Text>
                </View>
              </View>
            ))}
            <Text style={styles.hintText}>
              앱을 쓰다가 잡히지 않은 오류가 생기면 여기 자동으로 남습니다(같은
              오류가 반복되면 한 기기당 한 번만). 사용자에게 보이는 화면 문구는
              이미 사람이 읽을 수 있게 바뀌어 있으니, 여기 원문은 원인을 찾을
              때만 참고하시면 됩니다.
            </Text>
          </View>
        )}

        {tab === 'sermonRec' && (
          <View style={[styles.card, shadows.card]}>
            {/* 녹음을 마치고 올리면 그날 말씀의 "설교 듣기"에 자동으로 걸린다 —
                목사님이 주소를 알아내 넣을 일이 없어야 한다. 주소를 직접 넣는
                칸은 평소엔 접어 두고, 필요할 때만 펼친다. */}
            <Text style={styles.blockTitle}>설교 녹음</Text>
            <Field
              label="이 녹음을 넣을 날짜 (YYYY-MM-DD)"
              value={vSermonDate}
              onChange={setVSermonDate}
              placeholder={today()}
            />

            {rec.supported ? (
              <>
                {!rec.keepsAwake && (
                  <Text style={styles.recWarn}>
                    이 기기는 녹음 중 화면 꺼짐을 자동으로 막지 못합니다. 설정에서 자동 잠금을
                    잠시 꺼 주세요(아이폰: 설정 → 디스플레이 및 밝기 → 자동 잠금 → 안 함).
                  </Text>
                )}
                <Text style={styles.recTime}>{mmss(rec.seconds)}</Text>
                {/* 전화 등으로 마이크가 끊긴 동안 — 녹음은 무음으로 이어진다 */}
                {rec.interrupted && (
                  <Text style={styles.recInterrupted}>
                    ● 마이크가 끊겼습니다 — 다시 잡는 중입니다{'\n'}
                    통화가 끝나면 저절로 이어집니다. 멈추지 마세요.
                  </Text>
                )}
                {!!rec.error && <Text style={styles.recError}>{rec.error}</Text>}
                {/* 녹음 시작 전 확인 — 아이폰은 앱이 방해금지를 켤 수 없어서
                    (전화가 오면 녹음이 끊긴다) 시작 전에 한 번 짚어 드린다. */}
                {!rec.recording && askStart && (
                  <View style={styles.recConfirm}>
                    <Text style={styles.recConfirmText}>
                      녹음을 시작하기 전에{'\n'}
                      <Text style={styles.recConfirmSub}>(일주일에 한 번만 묻습니다)</Text>
                    </Text>
                    <Pressable style={styles.recCheckRow} onPress={() => setOkDnd(!okDnd)}>
                      <Text style={styles.recCheckBox}>{okDnd ? '☑' : '☐'}</Text>
                      <Text style={styles.recCheckLabel}>
                        방해금지(집중 모드)를 켰습니다 — 전화가 오면 녹음이 끊깁니다
                      </Text>
                    </Pressable>
                    {!rec.keepsAwake && (
                      <Pressable style={styles.recCheckRow} onPress={() => setOkAwake(!okAwake)}>
                        <Text style={styles.recCheckBox}>{okAwake ? '☑' : '☐'}</Text>
                        <Text style={styles.recCheckLabel}>자동 잠금을 꺼 두었습니다</Text>
                      </Pressable>
                    )}
                    <Pressable onPress={() => setShowDndHelp(!showDndHelp)}>
                      <Text style={styles.recHelpLink}>
                        {showDndHelp ? '설정하는 법 접기' : '방해금지 설정하는 법 ›'}
                      </Text>
                    </Pressable>
                    {showDndHelp && (
                      <Text style={styles.recHelpText}>
                        {/* 영어로 된 폰도 그대로 따라오실 수 있게 메뉴 이름을 같이 적는다 */}
                        <Text style={styles.recHelpBold}>아이폰 설정에서</Text>{'\n'}
                        설정 → 집중 모드 → 방해 금지 모드{'\n'}
                        <Text style={styles.recHelpEn}>
                          Settings → Focus → Do Not Disturb
                        </Text>
                        {'\n\n'}
                        <Text style={styles.recHelpBold}>1) 시간 일정 걸기</Text>{'\n'}
                        「일정 추가」 → 시간 → 오전 5:30~7:00, 화~토{'\n'}
                        <Text style={styles.recHelpEn}>
                          Add Schedule → Time → 5:30–7:00 AM, Tue–Sat
                        </Text>
                        {'\n\n'}
                        <Text style={styles.recHelpBold}>2) 반복 전화 허용 끄기 (꼭)</Text>{'\n'}
                        같은 화면의 「사람」 → 맨 아래 「반복 전화 허용」 끄기{'\n'}
                        <Text style={styles.recHelpEn}>
                          People → Allow Repeated Calls → OFF
                        </Text>
                        {'\n'}
                        안 끄면 3분 안에 두 번 걸릴 때 벨이 울려 녹음이 끊깁니다.
                      </Text>
                    )}
                    <View style={styles.recRow}>
                      <Pressable
                        style={[
                          styles.primaryBtn,
                          styles.recBtn,
                          !(okDnd && (rec.keepsAwake || okAwake)) && { opacity: 0.5 },
                        ]}
                        disabled={!(okDnd && (rec.keepsAwake || okAwake))}
                        onPress={() => {
                          rememberDndAck();
                          setAskStart(false);
                          rec.start();
                        }}
                      >
                        <Text style={styles.primaryBtnText}>시작합니다</Text>
                      </Pressable>
                      <Pressable
                        style={[styles.ghostBtn, styles.recBtn]}
                        onPress={() => setAskStart(false)}
                      >
                        <Text style={styles.ghostBtnText}>취소</Text>
                      </Pressable>
                    </View>
                  </View>
                )}

                {/* 일주일 안에 확인했으면 안 묻는다 — 다시 보고 싶을 때를 위해 */}
                {!rec.recording && !askStart && dndAckFresh() && (
                  <Pressable
                    onPress={() => {
                      setOkDnd(false);
                      setOkAwake(false);
                      setAskStart(true);
                    }}
                  >
                    <Text style={styles.recHelpLink}>방해금지 확인 다시 보기 ›</Text>
                  </Pressable>
                )}

                {/* 정지를 누르면 바로 멈추지 않고 한 번 묻는다 */}
                {rec.recording && askStop && (
                  <View style={styles.recConfirm}>
                    <Text style={styles.recConfirmText}>
                      지금까지 {mmss(rec.seconds)} 녹음했습니다. 정말 멈출까요?
                    </Text>
                    <View style={styles.recRow}>
                      <Pressable
                        style={[styles.primaryBtn, styles.recBtn]}
                        onPress={() => {
                          setAskStop(false);
                          rec.stop();
                        }}
                      >
                        <Text style={styles.primaryBtnText}>멈춥니다</Text>
                      </Pressable>
                      <Pressable
                        style={[styles.ghostBtn, styles.recBtn]}
                        onPress={() => setAskStop(false)}
                      >
                        <Text style={styles.ghostBtnText}>계속 녹음</Text>
                      </Pressable>
                    </View>
                  </View>
                )}
                <View style={styles.recRow}>
                  {rec.recording ? (
                    <Pressable
                      style={[styles.primaryBtn, styles.recBtn, askStop && { opacity: 0.5 }]}
                      disabled={askStop}
                      onPress={() => setAskStop(true)}
                    >
                      <Text style={styles.primaryBtnText}>■ 녹음 정지</Text>
                    </Pressable>
                  ) : (
                    <Pressable
                      style={[styles.primaryBtn, styles.recBtn, busy && { opacity: 0.6 }]}
                      onPress={() => {
                        setAskStop(false);
                        setShortOk(false);
                        if (dndAckFresh()) {
                          rec.start();
                          return;
                        }
                        setOkDnd(false);
                        setOkAwake(false);
                        setAskStart(true);
                      }}
                      disabled={busy}
                    >
                      <Text style={styles.primaryBtnText}>● 녹음 시작</Text>
                    </Pressable>
                  )}
                  {!!rec.blob && !rec.recording && (
                    <>
                      <Pressable style={[styles.ghostBtn, styles.recBtn]} onPress={rec.togglePlay}>
                        <Text style={styles.ghostBtnText}>
                          {rec.playing ? '■ 멈춤' : '▶ 들어 보기'}
                        </Text>
                      </Pressable>
                      {/* webm으로 녹음된 경우 MP3로 바꾸느라 조금 걸린다 —
                          누른 뒤 아무 일도 없어 보이지 않게 알려 준다 */}
                      <Pressable
                        style={[styles.ghostBtn, styles.recBtn]}
                        disabled={savingFile}
                        onPress={async () => {
                          setSavingFile(true);
                          try {
                            await rec.saveToDevice(`설교 ${(vSermonDate || today()).trim()}`);
                          } finally {
                            setSavingFile(false);
                          }
                        }}
                      >
                        <Text style={styles.ghostBtnText}>
                          {savingFile ? '저장 준비 중…' : '파일로 저장'}
                        </Text>
                      </Pressable>
                      <Pressable style={[styles.ghostBtn, styles.recBtn]} onPress={rec.reset}>
                        <Text style={styles.ghostBtnText}>다시 녹음</Text>
                      </Pressable>
                    </>
                  )}
                </View>
                {!!rec.blob && !rec.recording && (
                  <Pressable
                    style={[styles.primaryBtn, busy && { opacity: 0.6 }]}
                    onPress={uploadRecording}
                    disabled={busy}
                  >
                    <Text style={styles.primaryBtnText}>
                      {busy
                        ? upPct
                          ? `올리는 중… ${upPct}%`
                          : '올리는 중…'
                        : `${(vSermonDate || today()).trim()} 설교로 올리기 (${
                            Math.round(rec.blob.size / 100000) / 10
                          }MB)`}
                    </Text>
                  </Pressable>
                )}

                {/* 유튜브에 직접 올리실 수 있게, 올린 녹음으로 영상을 만들어 둔다 —
                    유튜브는 소리만 있는 파일을 받지 않는다. 만드는 데 1~2분 걸린다. */}
                {makingVideo && (
                  <Text style={styles.bgHint}>
                    유튜브에 올리실 영상을 만드는 중입니다… 1~2분 걸립니다. 다 되면 여기에
                    알려 드립니다 — 그때 받으셔야 첫 화면 글씨가 들어간 새 영상입니다.
                  </Text>
                )}
                {!!sermonVideoUrl && !makingVideo && (
                  <>
                    <Text style={styles.bgHint}>
                      유튜브에 올리실 영상이 준비됐습니다. 받아서 유튜브에 그대로 올리시면
                      됩니다(제목·설명은 유튜브에서 쓰시면 됩니다).
                    </Text>
                    <Pressable
                      style={[styles.ghostBtn, savingVideo && { opacity: 0.6 }]}
                      disabled={savingVideo}
                      onPress={async () => {
                        setSavingVideo(true);
                        try {
                          await saveUrlToDevice(
                            sermonVideoUrl,
                            `설교영상 ${(vSermonDate || today()).trim()}`,
                          );
                        } finally {
                          setSavingVideo(false);
                        }
                      }}
                    >
                      <Text style={styles.ghostBtnText}>
                        {savingVideo ? '받는 중…' : '유튜브에 올릴 영상 받기 (mp4)'}
                      </Text>
                    </Pressable>
                  </>
                )}
              </>
            ) : (
              <Text style={styles.bgHint}>
                이 기기에서는 녹음이 안 됩니다. 홈 화면에 설치한 교회 앱이나 브라우저(크롬·
                사파리)로 사역자 페이지에 들어오면 녹음할 수 있습니다.
              </Text>
            )}

            {/* 유튜브에 올릴 영상의 첫 화면 — 아래 글씨를 고치면 바로 보인다.
                올리실 때 이 그림이 그대로 영상 화면이 된다. */}
            <Text style={styles.blockTitle}>유튜브 영상 첫 화면</Text>
            <Text style={styles.bgHint}>
              아래 글씨를 고치시면 바로 아래 그림에 반영됩니다. 녹음을 올리시면 이 그림에 설교
              소리를 입혀 영상으로 만들어 드립니다. 날짜와 교회 로고는 자동으로 들어갑니다.
            </Text>
            <Field label="큰 글씨 (보통 본문)" value={coverTitle} onChange={setCoverTitle} placeholder="예레미야 6장" />
            <Field label="작은 글씨 (예배 이름)" value={coverSub} onChange={setCoverSub} placeholder="새벽예배" />
            {!!coverUrl && (
              <Image
                source={{ uri: coverUrl }}
                style={styles.coverPreview}
                resizeMode="contain"
                accessibilityLabel="유튜브 영상 첫 화면 미리보기"
              />
            )}
            {/* 이미 올려 둔 설교에 이 첫 화면을 입혀 영상을 다시 만든다 —
                표지 기능이 생기기 전에 올린 설교는 글씨가 없기 때문이다 */}
            {!!sermonAudioUrlForDate && (
              <Pressable
                style={[styles.ghostBtn, busy && { opacity: 0.6 }]}
                disabled={busy}
                onPress={() =>
                  submit(async () => {
                    if (!coverBlobRef.current) throw new Error('첫 화면을 아직 만들지 못했습니다.');
                    setVideoBefore(sermonVideoUrl ?? '');
                    await refreshSermonCover((vSermonDate || today()).trim(), coverBlobRef.current);
                  }, '첫 화면을 올렸습니다. 영상을 만드는 중입니다.')
                }
              >
                <Text style={styles.ghostBtnText}>이 날짜 영상 다시 만들기</Text>
              </Pressable>
            )}
            {/* 안내문은 길어 시작 단추를 화면 밖으로 밀어낸다 — 접어 두고,
                보고 싶을 때만 편다. */}
            <Pressable style={styles.ghostBtn} onPress={() => setShowRecTips((v) => !v)}>
              <Text style={styles.ghostBtnText}>
                {showRecTips ? '녹음 안내 접기' : '녹음 잘 담는 법 ›'}
              </Text>
            </Pressable>
            {showRecTips && (
              <>
            <Text style={styles.bgHint}>
              녹음을 마치고 올리면 아래 날짜의 홈 말씀 카드 &quot;설교 듣기&quot;에 바로 걸립니다.
              주소를 따로 넣으실 필요가 없습니다. 녹음하는 동안에는 화면이 꺼지지 않게 앱이
              붙잡아 두므로, 화면 잠김으로 녹음이 끊기지 않습니다.
                </Text>
                <Text style={styles.bgHint}>
              또렷하게 담으시려면 — 폰을 강대상 위, 입에서 30cm 안쪽에 마이크 쪽(폰 아래끝)이
              얼굴을 향하게 놓아 주세요. 폰을 가방·옷에 넣거나 손으로 마이크를 가리면 먹먹해집니다.
              녹음을 마치면 &quot;들어 보기&quot;로 한 번 확인하신 뒤 올리시면 좋습니다.
                </Text>
              </>
            )}

            {/* 이미 유튜브 등에 올려 둔 설교를 걸 때만 쓰는 칸 — 평소엔 접어 둔다 */}
            <Pressable style={styles.ghostBtn} onPress={() => setShowUrlForm((v) => !v)}>
              <Text style={styles.ghostBtnText}>
                {showUrlForm ? '주소로 넣기 닫기' : '녹음 대신 유튜브 주소로 넣기'}
              </Text>
            </Pressable>
            {showUrlForm && (
              <>
                <Text style={styles.bgHint}>
                  이미 유튜브에 올려 둔 설교가 있을 때만 쓰세요. 비워 두고 저장하면 그 날짜는
                  다시 &quot;준비 중&quot;으로 돌아갑니다.
                </Text>
                <Field
                  label="설교 주소"
                  value={vSermonUrl}
                  onChange={setVSermonUrl}
                  placeholder="https://youtu.be/..."
                />
                <Pressable
                  style={[styles.primaryBtn, busy && { opacity: 0.6 }]}
                  onPress={saveSermonUrlForm}
                  disabled={busy}
                >
                  <Text style={styles.primaryBtnText}>{busy ? '저장 중…' : '주소로 등록'}</Text>
                </Pressable>
              </>
            )}
          </View>
        )}

        {tab === 'members' && (
          <View style={[styles.card, shadows.card]}>
            <Text style={styles.blockTitle}>가입 승인 대기 ({pending.length})</Text>
            {pending.length === 0 && (
              <Text style={styles.emptyText}>대기 중인 가입 신청이 없습니다.</Text>
            )}
            {pending.map((m) => (
              <View key={m.id} style={styles.pendingRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.pendingName}>{m.name}</Text>
                  <Text style={styles.pendingMeta}>
                    {[m.email, m.memberType === 'new' ? '새로 가입' : '기존 교인']
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                  {m.memberType === 'new' && !!m.bio && (
                    <Text style={styles.pendingBio}>“{m.bio}”</Text>
                  )}
                </View>
                <Pressable
                  style={styles.approveBtn}
                  onPress={() => submit(() => approveMember(m.id), `${m.name}님을 정교인으로 승인했습니다.`)}
                >
                  <Text style={styles.approveBtnText}>정교인</Text>
                </Pressable>
                <Pressable
                  style={styles.guestBtn}
                  onPress={() => submit(() => guestMember(m.id), `${m.name}님을 손님으로 받았습니다.`)}
                >
                  <Text style={styles.guestBtnText}>손님</Text>
                </Pressable>
                <Pressable
                  style={styles.rejectBtn}
                  onPress={() => submit(() => rejectMember(m.id), '신청을 거절했습니다.')}
                >
                  <Text style={styles.rejectBtnText}>거절</Text>
                </Pressable>
              </View>
            ))}
            <Text style={styles.hintText}>
              정교인은 교우 앨범과 기도요청을 이용할 수 있습니다.{'\n'}
              손님은 로그인만 되고 교인 전용 기능은 열리지 않습니다 — 등록 교인이 아닌 분을
              거절하지 않고 받아 두실 때 쓰세요. 나중에 아래에서 정교인으로 올리실 수 있습니다.
            </Text>
          </View>
        )}

        {tab === 'members' && (
          <View style={[styles.card, shadows.card, { marginTop: 14 }]}>
            <Text style={styles.blockTitle}>손님 ({guests.length})</Text>
            {guests.length === 0 && (
              <Text style={styles.emptyText}>
                손님으로 받은 분이 없습니다. 등록 교인이 아닌 분은 가입 승인에서 「손님」을,
                이미 승인한 분은 아래 목록에서 「손님으로」를 눌러 주세요.
              </Text>
            )}
            {guests.map((m) => (
              <View key={m.id} style={styles.pendingRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.pendingName}>{m.name}</Text>
                  <Text style={styles.pendingMeta}>
                    {[m.email, m.memberType === 'new' ? '새로 가입' : '기존 교인']
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                  {m.memberType === 'new' && !!m.bio && (
                    <Text style={styles.pendingBio}>“{m.bio}”</Text>
                  )}
                </View>
                <Pressable
                  style={styles.approveBtn}
                  onPress={() =>
                    submit(() => promoteMember(m.id), `${m.name}님을 정교인으로 올렸습니다.`)
                  }
                >
                  <Text style={styles.approveBtnText}>정교인으로</Text>
                </Pressable>
              </View>
            ))}
            <Text style={styles.hintText}>
              등록 교인이 되시면 「정교인으로」를 눌러 주세요 — 그때부터 교우 앨범과 기도요청이
              열립니다.
            </Text>
          </View>
        )}

        {tab === 'members' && (
          <View style={[styles.card, shadows.card, { marginTop: 14 }]}>
            <View style={styles.approvedHeader}>
              <Text style={styles.blockTitle}>승인된 교인 ({approved.length})</Text>
              <Pressable style={styles.exportBtn} onPress={exportApprovedCsv}>
                <Text style={styles.exportBtnText}>리포트 내보내기(CSV)</Text>
              </Pressable>
            </View>
            {approved.length === 0 && (
              <Text style={styles.emptyText}>승인된 교인이 없습니다.</Text>
            )}
            {approved.map((m) => (
              <View key={m.id} style={styles.pendingRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.pendingName}>{m.name}</Text>
                  <Text style={styles.pendingMeta}>
                    {[m.email, m.memberType === 'new' ? '새로 가입' : '기존 교인']
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                  {m.memberType === 'new' && !!m.bio && (
                    <Text style={styles.pendingBio}>“{m.bio}”</Text>
                  )}
                  {!!m.reapprovedAt && (
                    <Text style={styles.pendingBio}>
                      {new Date(m.reapprovedAt).toLocaleDateString('ko-KR')} 재승인됨
                      {m.reapprovedBy ? ` (${m.reapprovedBy})` : ''}
                      {m.reapproveReason ? ` · 사유: ${m.reapproveReason}` : ''}
                    </Text>
                  )}
                </View>
                <Pressable
                  style={styles.guestBtn}
                  onPress={() => submit(() => guestMember(m.id), `${m.name}님을 손님으로 바꿨습니다.`)}
                >
                  <Text style={styles.guestBtnText}>손님으로</Text>
                </Pressable>
                <Pressable
                  style={styles.revokeBtn}
                  onPress={() => {
                    setReasonText('');
                    setReasonPreset(REVOKE_REASONS[0]);
                    setReasonDropOpen(false);
                    setReasonPrompt({ uid: m.id, name: m.name, action: 'revoke' });
                  }}
                >
                  <Text style={styles.revokeBtnText}>해제</Text>
                </Pressable>
              </View>
            ))}
            <Text style={styles.hintText}>
              「손님으로」는 교우 앨범·기도요청만 닫고 로그인은 그대로 둡니다. 「해제」는 가입
              자체를 푸는 것이라 사유를 남깁니다.{'\n'}
              해제 후 재승인 가능합니다. 웹 브라우저에서 CSV로 내려받아 리포트로 제출할 수
              있습니다.
            </Text>
          </View>
        )}

        {tab === 'members' && revoked.length > 0 && (
          <View style={[styles.card, shadows.card, { marginTop: 14 }]}>
            <Text style={styles.blockTitle}>해제된 교인 ({revoked.length})</Text>
            {revoked.map((m) => (
              <View key={m.id} style={styles.pendingRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.pendingName}>{m.name}</Text>
                  <Text style={styles.pendingMeta}>
                    {[
                      m.email,
                      m.revokedAt ? `${new Date(m.revokedAt).toLocaleDateString('ko-KR')} 해제` : '',
                      m.revokedBy,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                  {!!m.revokeReason && (
                    <Text style={styles.pendingBio}>사유: {m.revokeReason}</Text>
                  )}
                </View>
                <Pressable
                  style={styles.approveBtn}
                  onPress={() => {
                    setReasonText('');
                    setReasonPrompt({ uid: m.id, name: m.name, action: 'reapprove' });
                  }}
                >
                  <Text style={styles.approveBtnText}>재승인</Text>
                </Pressable>
              </View>
            ))}
            <Text style={styles.hintText}>
              해제 시각은 위 CSV 리포트에도 함께 기록됩니다.
            </Text>
          </View>
        )}

        {tab === 'offering' && (
          <View style={[styles.card, shadows.card]}>
            <Text style={styles.blockTitle}>헌금 내역 등록</Text>
            <Field label="교인 이메일" value={oEmail} onChange={setOEmail} placeholder="member@example.com" />
            <Field label="항목" value={oItem} onChange={setOItem} placeholder="예: 십일조" />
            <Field label="날짜 (YYYY-MM-DD)" value={oDate} onChange={setODate} placeholder={today()} />
            <Field label="금액" value={oAmount} onChange={setOAmount} placeholder="예: $200" />
            <Pressable
              style={[styles.primaryBtn, busy && { opacity: 0.6 }]}
              onPress={() =>
                submit(async () => {
                  if (!oEmail.trim() || !oItem.trim() || !oAmount.trim())
                    throw new Error('이메일·항목·금액을 입력해 주세요.');
                  await addOfferingRecord({
                    email: oEmail,
                    item: oItem,
                    date: oDate,
                    amount: oAmount,
                  });
                  setOItem('');
                  setOAmount('');
                }, '헌금 내역이 등록됐습니다. 본인만 볼 수 있습니다.')
              }
              disabled={busy}
            >
              <Text style={styles.primaryBtnText}>{busy ? '저장 중…' : '내역 등록'}</Text>
            </Pressable>
            <Text style={styles.hintText}>
              해당 이메일로 가입·승인된 교인의 "내 헌금 내역"에만 표시됩니다.
            </Text>
          </View>
        )}

        {tab === 'event' && (
          <View style={[styles.card, shadows.card]}>
            <Field label="날짜 표시" value={eDateLabel} onChange={setEDateLabel} placeholder="예: 07.20 주일" />
            <Field label="제목" value={eTitle} onChange={setETitle} placeholder="예: 전교인 야유회" />
            <Field label="시간 · 장소" value={eDetail} onChange={setEDetail} placeholder="예: 오후 1:00 · 잔디마당" />
            <Pressable
              style={[styles.primaryBtn, busy && { opacity: 0.6 }]}
              onPress={saveEventForm}
              disabled={busy}
            >
              <Text style={styles.primaryBtnText}>{busy ? '저장 중…' : '일정 등록'}</Text>
            </Pressable>
          </View>
        )}

        {tab === 'info' && (
          <View style={[styles.card, shadows.card]}>
            <Text style={styles.blockTitle}>예배 시간 안내</Text>
            <Text style={styles.bgHint}>
              더보기 › 예배 시간 안내와 홈 화면(주일)에 바로 반영됩니다. 이름이
              '주일예배'로 시작하는 줄은 홈 화면 주일 카드에도 표시됩니다.
            </Text>
            {svc.map((s, i) => (
              <View key={i} style={styles.svcRow}>
                <TextInput
                  style={[styles.input, styles.svcInputName]}
                  value={s.name}
                  onChangeText={(t) => updateSvc(i, 'name', t)}
                  placeholder="예: 주일예배 1부"
                  placeholderTextColor={colors.faint}
                />
                <TextInput
                  style={[styles.input, styles.svcInputTime]}
                  value={s.time}
                  onChangeText={(t) => updateSvc(i, 'time', t)}
                  placeholder="예: 주일 오전 9:00"
                  placeholderTextColor={colors.faint}
                />
                <TextInput
                  style={[styles.input, styles.svcInputPlace]}
                  value={s.place}
                  onChangeText={(t) => updateSvc(i, 'place', t)}
                  placeholder="예: 본당"
                  placeholderTextColor={colors.faint}
                />
                <Pressable style={styles.svcRemoveBtn} onPress={() => removeSvc(i)} hitSlop={8}>
                  <Text style={styles.svcRemoveText}>✕</Text>
                </Pressable>
              </View>
            ))}
            <Pressable style={styles.ghostBtn} onPress={addSvc}>
              <Text style={styles.ghostBtnText}>+ 줄 추가</Text>
            </Pressable>
            <Pressable
              style={[styles.primaryBtn, busy && { opacity: 0.6 }, { marginTop: 12 }]}
              onPress={() => submit(async () => { await saveServices(svc); }, '예배 시간을 저장했습니다.')}
              disabled={busy}
            >
              <Text style={styles.primaryBtnText}>{busy ? '저장 중…' : '예배 시간 저장'}</Text>
            </Pressable>
          </View>
        )}

        {tab === 'serveGuide' && (
          <View style={[styles.card, shadows.card]}>
            <Text style={styles.blockTitle}>봉사 분야별 안내</Text>
            <Text style={styles.bgHint}>
              더보기 › 섬김이 안내에서 해당 분야를 눌렀을 때 보이는 내용입니다.
              비워두면 "아직 준비되지 않았습니다"로 표시됩니다.
            </Text>
            {SERVE_ROLES.map((role) => (
              <View key={role.key} style={{ marginBottom: 14 }}>
                <Field
                  label={role.label}
                  value={guideDrafts[role.key]?.text ?? ''}
                  onChange={(t) => updateGuide(role.key, 'text', t)}
                  placeholder="이 역할을 맡은 분이 알아야 할 사용법·절차를 적어주세요"
                  multiline
                  lines={3}
                />
                <Field
                  label="PDF 매뉴얼 링크 (선택)"
                  value={guideDrafts[role.key]?.pdfUrl ?? ''}
                  onChange={(t) => updateGuide(role.key, 'pdfUrl', t)}
                  placeholder="구글 드라이브 등 PDF 공유 링크 (https://...)"
                />
                <Pressable
                  style={[styles.ghostBtn, { alignSelf: 'flex-start', marginTop: -2 }]}
                  onPress={() => saveGuideRow(role.key)}
                  disabled={savingGuideKey === role.key}
                >
                  <Text style={styles.ghostBtnText}>
                    {savingGuideKey === role.key ? '저장 중…' : '이 항목 저장'}
                  </Text>
                </Pressable>
              </View>
            ))}
          </View>
        )}
      </ScrollView>

      <Modal
        visible={!!reasonPrompt}
        transparent
        animationType="fade"
        onRequestClose={() => setReasonPrompt(null)}
      >
        <View style={styles.reasonOverlay}>
          <View style={[styles.reasonCard, shadows.card]}>
            <Text style={styles.loginTitle}>
              {reasonPrompt?.action === 'revoke' ? '승인 해제' : '재승인'} 사유
            </Text>
            <Text style={styles.loginSub}>
              {reasonPrompt?.name}님을 {reasonPrompt?.action === 'revoke' ? '해제' : '재승인'}
              하는 이유를 남겨 주세요. 기록에 남아 나중에 리포트로 확인할 수 있습니다.
            </Text>
            {reasonPrompt?.action === 'revoke' ? (
              <>
                <Pressable
                  style={styles.reasonDropBtn}
                  onPress={() => setReasonDropOpen((o) => !o)}
                >
                  <Text style={styles.reasonDropBtnText}>{reasonPreset}</Text>
                  <ChevronDown size={16} color={colors.primary} strokeWidth={2} />
                </Pressable>
                {reasonDropOpen && (
                  <View style={styles.reasonDropList}>
                    {REVOKE_REASONS.map((r) => (
                      <Pressable
                        key={r}
                        style={styles.reasonDropItem}
                        onPress={() => {
                          setReasonPreset(r);
                          setReasonDropOpen(false);
                        }}
                      >
                        <Text
                          style={[
                            styles.reasonDropItemText,
                            r === reasonPreset && styles.reasonDropItemActive,
                          ]}
                        >
                          {r}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                )}
                {reasonPreset === '직접입력' && (
                  <TextInput
                    style={[styles.input, { marginTop: 10, minHeight: 70, textAlignVertical: 'top' }]}
                    value={reasonText}
                    onChangeText={setReasonText}
                    placeholder="사유를 입력해 주세요"
                    placeholderTextColor={colors.faint}
                    multiline
                    autoFocus
                  />
                )}
              </>
            ) : (
              <TextInput
                style={[styles.input, { minHeight: 70, textAlignVertical: 'top' }]}
                value={reasonText}
                onChangeText={setReasonText}
                placeholder="예: 본인 요청, 실수로 해제함 등"
                placeholderTextColor={colors.faint}
                multiline
                autoFocus
              />
            )}
            <View style={styles.reasonBtnRow}>
              <Pressable
                style={styles.rejectBtn}
                onPress={() => {
                  setReasonPrompt(null);
                  setReasonText('');
                }}
              >
                <Text style={styles.rejectBtnText}>취소</Text>
              </Pressable>
              <Pressable
                style={[
                  styles.primaryBtn,
                  { flex: 1 },
                  reasonPrompt?.action === 'revoke' && { backgroundColor: colors.tagOrangeText },
                ]}
                onPress={confirmReasonPrompt}
              >
                <Text style={styles.primaryBtnText}>
                  {reasonPrompt?.action === 'revoke' ? '해제' : '재승인'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.screenBg },
  content: { padding: 16 },
  card: { backgroundColor: colors.card, borderRadius: 16, padding: 18 },

  reasonOverlay: {
    flex: 1,
    backgroundColor: 'rgba(10,16,28,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  reasonCard: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: colors.card,
    borderRadius: 16,
    padding: 20,
  },
  reasonBtnRow: { flexDirection: 'row', gap: 10, marginTop: 14 },
  reasonDropBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.screenBg,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.divider2,
    paddingHorizontal: 13,
    paddingVertical: 12,
  },
  reasonDropBtnText: { fontFamily: font.bold, fontSize: 14, color: colors.title },
  reasonDropList: {
    marginTop: 4,
    backgroundColor: colors.card,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.divider2,
    paddingVertical: 4,
  },
  reasonDropItem: { paddingHorizontal: 14, paddingVertical: 10 },
  reasonDropItemText: { fontFamily: font.medium, fontSize: 13.5, color: colors.body },
  reasonDropItemActive: { color: colors.primary, fontFamily: font.extraBold },

  loginTitle: { fontFamily: font.extraBold, fontSize: 18, color: colors.title },
  googleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 9,
    borderWidth: 1,
    borderColor: colors.divider2,
    borderRadius: 12,
    paddingVertical: 13,
    backgroundColor: '#FFFFFF',
  },
  googleG: { fontFamily: font.extraBold, fontSize: 17, color: '#4285F4' },
  googleBtnText: { fontFamily: font.bold, fontSize: 14.5, color: colors.title },
  loginSub: {
    marginTop: 6,
    marginBottom: 18,
    fontFamily: font.regular,
    fontSize: 13,
    lineHeight: 20,
    color: colors.muted,
  },

  fieldLabel: {
    fontFamily: font.medium,
    fontSize: 12.5,
    color: colors.muted,
    marginBottom: 6,
  },
  input: {
    borderRadius: 12,
    backgroundColor: colors.screenBg,
    paddingHorizontal: 14,
    paddingVertical: 11,
    fontFamily: font.regular,
    fontSize: 14.5,
    lineHeight: 21,
    color: colors.body,
  },

  svcRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 8 },
  svcInputName: { flex: 1.1, paddingHorizontal: 10, fontSize: 13 },
  svcInputTime: { flex: 1.3, paddingHorizontal: 10, fontSize: 13 },
  svcInputPlace: { flex: 0.8, paddingHorizontal: 10, fontSize: 13 },
  svcRemoveBtn: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center' },
  svcRemoveText: { fontFamily: font.bold, fontSize: 15, color: colors.faint2 },

  chipRow: { flexDirection: 'row', gap: 8, marginBottom: 14 },
  chip: {
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: colors.tagGrayBg,
  },
  chipActive: { backgroundColor: colors.primary },
  chipText: { fontFamily: font.medium, fontSize: 13, color: colors.muted },
  chipTextActive: { color: '#FFFFFF', fontFamily: font.bold },

  primaryBtn: {
    marginTop: 8,
    backgroundColor: colors.primary,
    borderRadius: 12,
    alignItems: 'center',
    paddingVertical: 14,
  },
  primaryBtnText: { fontFamily: font.bold, fontSize: 15, color: '#FFFFFF' },
  bgDivider: { height: 1, backgroundColor: colors.divider2, marginVertical: 20 },
  // 설교 녹음 — 흐른 시간은 크게, 단추는 한 줄에 나란히(좁으면 다음 줄로)
  recTime: {
    fontFamily: font.extraBold,
    fontSize: 30,
    color: colors.primary,
    textAlign: 'center',
    marginBottom: 8,
  },
  recConfirmSub: { fontFamily: font.regular, fontSize: 12, color: colors.muted },
  recCheckRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  recCheckBox: { fontFamily: font.bold, fontSize: 16, color: colors.primary, lineHeight: 20 },
  recCheckLabel: { flex: 1, fontFamily: font.regular, fontSize: 13, color: colors.body, lineHeight: 20 },
  recHelpLink: { fontFamily: font.bold, fontSize: 12, color: colors.primary },
  recHelpText: { fontFamily: font.regular, fontSize: 12, color: colors.muted, lineHeight: 19 },
  recHelpBold: { fontFamily: font.bold, color: colors.body },
  // 영어로 된 폰을 쓰시는 분을 위한 메뉴 이름 — 한 줄 아래에 연하게
  recHelpEn: { fontFamily: font.regular, fontSize: 12, color: colors.muted3 },
  recInterrupted: {
    fontFamily: font.bold,
    fontSize: 13,
    color: '#B3261E',
    backgroundColor: '#FDECEA',
    borderRadius: 10,
    padding: 10,
    textAlign: 'center',
    marginBottom: 10,
  },
  recConfirm: {
    backgroundColor: colors.tagBlueBg,
    borderRadius: 12,
    padding: 12,
    gap: 10,
    marginBottom: 10,
  },
  recConfirmText: {
    fontFamily: font.bold,
    fontSize: 14,
    color: colors.primary,
    textAlign: 'center',
  },
  recError: { fontFamily: font.medium, fontSize: 12.5, color: colors.heartActive, marginBottom: 8 },
  failBox: {
    backgroundColor: '#FDECEC',
    borderRadius: 12,
    padding: 12,
    marginBottom: 14,
    gap: 6,
  },
  failTitle: { fontFamily: font.bold, fontSize: 13.5, color: colors.heartActive },
  failText: { fontFamily: font.regular, fontSize: 12.5, lineHeight: 19, color: colors.body },
  recWarn: {
    fontFamily: font.medium,
    fontSize: 12.5,
    lineHeight: 19,
    color: colors.heartActive,
    marginBottom: 10,
  },
  recRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  recBtn: {
    flexGrow: 1,
    flexBasis: 120,
    alignSelf: 'auto',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 0,
    paddingVertical: 12,
  },
  bgHint: {
    fontFamily: font.regular,
    fontSize: 12.5,
    lineHeight: 19,
    color: colors.muted,
    marginBottom: 10,
  },
  bgStatus: {
    marginTop: 10,
    fontFamily: font.medium,
    fontSize: 13,
    color: colors.tagGreenText,
  },
  ghostBtn: { alignSelf: 'center', marginTop: 12, padding: 6 },
  ghostBtnText: { fontFamily: font.medium, fontSize: 12.5, color: colors.muted },
  secondaryBtn: {
    marginTop: 4,
    backgroundColor: colors.tagBlueBg,
    borderRadius: 12,
    alignItems: 'center',
    paddingVertical: 13,
  },
  secondaryBtnText: { fontFamily: font.bold, fontSize: 14, color: colors.primary },
  bulletinPreviewRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginTop: 14,
    marginBottom: 8,
  },
  bulletinThumbWrap: {
    borderWidth: 1,
    borderColor: colors.divider2,
    borderRadius: 7,
    overflow: 'hidden',
  },
  bulletinThumbNum: {
    position: 'absolute',
    left: 4,
    top: 4,
    fontFamily: font.bold,
    fontSize: 11,
    color: '#FFFFFF',
    backgroundColor: 'rgba(20,30,45,0.6)',
    borderRadius: 7,
    paddingHorizontal: 6,
    paddingVertical: 2,
    overflow: 'hidden',
  },

  blockTitle: { fontFamily: font.extraBold, fontSize: 15, color: colors.title, marginBottom: 12 },
  errorHeadRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  errorClearBtnText: { fontFamily: font.bold, fontSize: 12.5, color: colors.heartActive },
  emptyText: { fontFamily: font.regular, fontSize: 13, color: colors.faint, marginBottom: 8 },
  // 유튜브 영상 첫 화면 미리보기 — 16:9
  coverPreview: {
    width: '100%',
    aspectRatio: 16 / 9,
    borderRadius: radius.card,
    marginTop: 10,
    backgroundColor: '#0C1A2C',
  },
  hintText: { marginTop: 12, fontFamily: font.regular, fontSize: 11.5, lineHeight: 17, color: colors.faint },
  syncBox: {
    backgroundColor: colors.tagGreenBg,
    borderRadius: 10,
    paddingVertical: 9,
    paddingHorizontal: 12,
    marginBottom: 14,
  },
  syncBoxText: {
    fontFamily: font.medium,
    fontSize: 12,
    lineHeight: 18,
    color: colors.tagGreenText,
  },
  pendingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.divider2,
  },
  pendingName: { fontFamily: font.bold, fontSize: 14, color: colors.title },
  pendingMeta: { marginTop: 2, fontFamily: font.regular, fontSize: 11.5, color: colors.muted },
  pendingBio: {
    marginTop: 4,
    fontFamily: font.regular,
    fontSize: 12,
    lineHeight: 17,
    color: colors.muted2,
  },
  alertRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 9,
    borderBottomWidth: 1,
    borderBottomColor: colors.divider2,
  },
  alertStatus: { fontFamily: font.bold, fontSize: 12, color: colors.tagGreenText },
  approveBtn: { backgroundColor: colors.primary, borderRadius: 9, paddingHorizontal: 13, paddingVertical: 8 },
  approveBtnText: { fontFamily: font.bold, fontSize: 12.5, color: '#FFFFFF' },
  guestBtn: {
    backgroundColor: colors.tagBlueBg,
    borderRadius: 9,
    paddingHorizontal: 13,
    paddingVertical: 8,
  },
  guestBtnText: { fontFamily: font.bold, fontSize: 12.5, color: colors.primary },
  rejectBtn: { backgroundColor: colors.tagGrayBg, borderRadius: 9, paddingHorizontal: 13, paddingVertical: 8 },
  rejectBtnText: { fontFamily: font.bold, fontSize: 12.5, color: colors.muted },
  revokeBtn: {
    backgroundColor: colors.tagOrangeBg,
    borderRadius: 9,
    paddingHorizontal: 13,
    paddingVertical: 8,
  },
  revokeBtnText: { fontFamily: font.bold, fontSize: 12.5, color: colors.tagOrangeText },
  approvedHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  exportBtn: {
    backgroundColor: colors.tagGreenBg,
    borderRadius: 9,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  exportBtnText: { fontFamily: font.bold, fontSize: 12.5, color: colors.tagGreenText },

  msg: { marginBottom: 12, fontFamily: font.medium, fontSize: 13.5 },
  msgOk: { color: colors.tagGreenText },
  error: { color: colors.heartActive, marginTop: 8, fontFamily: font.medium, fontSize: 13 },
});
