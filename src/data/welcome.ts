import { doc, getDoc } from 'firebase/firestore';
import { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { getDb } from '../firebase';
import { churchDate } from '../churchTime';

/**
 * 웰컴(교회 표어) 화면 자료 — 처음 실행과 표어가 바뀔 때 한 번 보여준다.
 *
 * 문서를 둘로 나눈다:
 *  - welcome/motto : 표어 번호·문구 (몇 글자짜리 — 평소에도 이것만 확인)
 *  - welcome/image : 배경 그림 (약 200KB — 보여줄 때만 내려받는다)
 * 그래서 매일 여는 속도에는 얹히는 비용이 없다.
 */
export interface WelcomeMotto {
  /** 이 값이 바뀌면 다시 한 번 보여준다 (예: '2026') */
  version: string;
  badge: string;
  title: string;
  subtitle: string;
  verse: string;
  reference: string;
}

/**
 * 해가 바뀌면 저절로 걸리는 표어.
 *
 * 새 표어는 1월 1일 새벽 0시(교회 현지 시각)부터 보여야 하는데, 그 시각에
 * 누군가 깨어 관리자 화면에서 바꿀 수는 없다. 그래서 다음 해 표어를 미리
 * 여기 적어 두고, 날짜가 되면 앱이 스스로 바꾼다. 통신도 필요 없다.
 *
 * Firestore(welcome/motto)에 더 나중 해의 표어가 들어오면 그쪽이 이긴다 —
 * 관리자 화면에서 고친 것이 늘 우선이다.
 */
export interface ScheduledMotto extends WelcomeMotto {
  /** 이 날(교회 현지 날짜)부터 보여준다 */
  startsOn: string;
}

const SCHEDULED: ScheduledMotto[] = [
  {
    startsOn: '2027-01-01',
    version: '2027',
    badge: '2027 교회 표어',
    title: '뿌리 깊은 교회',
    subtitle: 'Deep-Rooted Church',
    verse: '그 안에 뿌리를 박으며 세움을 받아\n교훈을 받은 대로 믿음에 굳게 서서',
    reference: '(골로새서 2장 7절)',
  },
];

/** 표어 번호에서 해를 뽑는다 — '2027' · '2027 교회 표어' 모두 2027 */
function yearOf(s: string): number {
  return Number(String(s).match(/20\d\d/)?.[0] ?? 0);
}

/** 오늘 걸려 있어야 할 예약 표어 (없으면 null) */
function activeScheduled(today: string = churchDate()): ScheduledMotto | null {
  const due = SCHEDULED.filter((m) => m.startsOn <= today);
  return due.length ? due[due.length - 1] : null;
}

/**
 * 오늘 걸려 있어야 할 예약 표어의 배지 — 날짜만 보면 되므로 통신이 필요 없다.
 * 스플래시가 Firestore 응답을 기다리지 않고 그 해 그림을 고르는 데 쓴다.
 */
export function scheduledBadgeNow(): string | null {
  return activeScheduled()?.badge ?? null;
}

/**
 * Firestore 표어와 예약 표어 중 지금 보여줄 것.
 * 예약 표어는 더 나중 해일 때만 이긴다 — 같은 해면 관리자가 고친 쪽을 쓴다.
 */
export function pickMotto(fromDb: WelcomeMotto | null): WelcomeMotto | null {
  const sch = activeScheduled();
  if (!sch) return fromDb;
  if (!fromDb) return sch;
  return yearOf(sch.version) > yearOf(fromDb.version) ? sch : fromDb;
}

const SEEN_KEY = 'tvpc.welcomeSeen';

function seenVersion(): string {
  try {
    return localStorage?.getItem(SEEN_KEY) ?? '';
  } catch {
    return '';
  }
}

export function markWelcomeSeen(version: string) {
  try {
    localStorage?.setItem(SEEN_KEY, version);
  } catch {
    /* 무시 */
  }
}

async function fetchMottoDoc(): Promise<WelcomeMotto | null> {
  const db = getDb();
  if (!db) return null;
  // welcome/*는 규칙상 로그인 없이도 읽기 허용 — 익명 로그인 왕복을 기다리지 않고 바로 읽는다
  // (느린 통신에서 로그인 핸드셰이크가 병목이 되어 표어가 안 뜨는 문제 방지)
  const snap = await getDoc(doc(db, 'welcome', 'motto'));
  if (!snap.exists()) return null;
  const m: WelcomeMotto = {
    version: String(snap.get('version') ?? ''),
    badge: String(snap.get('badge') ?? ''),
    title: String(snap.get('title') ?? ''),
    subtitle: String(snap.get('subtitle') ?? ''),
    verse: String(snap.get('verse') ?? ''),
    reference: String(snap.get('reference') ?? ''),
  };
  return m.version && m.title ? m : null;
}

export function useWelcome(): {
  show: boolean;
  motto: WelcomeMotto | null;
  image: string | null;
  dismiss: () => void;
} {
  const [motto, setMotto] = useState<WelcomeMotto | null>(null);
  const [image, setImage] = useState<string | null>(null);
  const [show, setShow] = useState(false);

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    let on = true;
    (async () => {
      try {
        if (localStorage.getItem('welcomeStub') === '1') { // STUB
          setMotto({ version: 'test', badge: '2026 교회 표어', title: '담장을 넘어', subtitle: 'Over the Wall', verse: '요셉은 무성한 가지 곧 샘 곁의 무성한 가지라\n그 가지가 담을 넘었도다', reference: '(창세기 49장 22절)' });
          setImage('/welcome-test.jpg');
          setShow(true);
          return;
        }
        const m = pickMotto(await fetchMottoDoc());
        if (!m || seenVersion() === m.version) return;
        const db = getDb();
        if (!db) return;
        // 아직 안 본 표어 — 그림까지 받아서 함께 보여준다
        const img = await getDoc(doc(db, 'welcome', 'image'));
        const url = img.exists() ? String(img.get('image') ?? '') : '';
        if (!on) return;
        setMotto(m);
        setImage(url || null);
        setShow(true);
      } catch {
        /* 통신 실패면 다음 실행에 다시 시도 */
      }
    })();
    return () => {
      on = false;
    };
  }, []);

  return {
    show,
    motto,
    image,
    dismiss: () => {
      if (motto) markWelcomeSeen(motto.version);
      setShow(false);
    },
  };
}

export type CurrentMotto = Pick<WelcomeMotto, 'badge' | 'title' | 'subtitle' | 'verse' | 'reference'>;

const MOTTO_CACHE_KEY = 'tvpc.cache.motto';

/** 기기에 저장해 둔 마지막 표어 — 있으면 네트워크 응답을 기다리지 않고 첫 렌더부터 즉시 보여준다 */
function readCachedMotto(): CurrentMotto | null {
  try {
    const raw = localStorage?.getItem(MOTTO_CACHE_KEY);
    return raw ? (JSON.parse(raw) as CurrentMotto) : null;
  } catch {
    return null;
  }
}

function writeCachedMotto(m: CurrentMotto) {
  try {
    localStorage?.setItem(MOTTO_CACHE_KEY, JSON.stringify(m));
  } catch {
    /* 무시 */
  }
}

/**
 * 기기에 저장된 표어가 지난해 것이면 예약 표어로 바꿔 끼운다 — 1월 1일에
 * 앱을 열었을 때 지난해 표어가 잠깐 비쳤다가 바뀌는 일이 없도록.
 */
function scheduledOver(cached: CurrentMotto | null): CurrentMotto | null {
  const sch = activeScheduled();
  if (!sch) return cached;
  if (!cached) return { ...sch };
  return yearOf(sch.badge) > yearOf(cached.badge) ? { ...sch } : cached;
}

/**
 * 스플래시에 늘 띄우는 표어 — 웰컴 화면과 달리 '본 적 있는지'와
 * 무관하게 열 때마다 가져온다. 평소에는 이것만이 표어를 보여주는 자리다.
 *
 * 기기 캐시를 먼저 동기로 읽어 초기값으로 쓴다 — 두 번째 실행부터는
 * 네트워크 응답을 기다릴 필요 없이 로고와 함께 바로 뜬다. 맨 처음 한
 * 번(캐시가 없을 때)만 실제 조회를 기다린다.
 */
export function useCurrentMotto(): CurrentMotto | null {
  const [motto, setMotto] = useState<CurrentMotto | null>(() =>
    Platform.OS === 'web' ? scheduledOver(readCachedMotto()) : null,
  );

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    let on = true;
    (async () => {
      try {
        if (localStorage.getItem('welcomeStub') === '1') { // STUB
          setMotto({
            badge: '2026 교회 표어',
            title: '담장을 넘어',
            subtitle: 'Over the Wall',
            verse: '요셉은 무성한 가지 곧 샘 곁의 무성한 가지라\n그 가지가 담을 넘었도다',
            reference: '(창세기 49장 22절)',
          });
          return;
        }
        const m = pickMotto(await fetchMottoDoc());
        if (on && m) {
          const current: CurrentMotto = {
            badge: m.badge,
            title: m.title,
            subtitle: m.subtitle,
            verse: m.verse,
            reference: m.reference,
          };
          setMotto(current);
          writeCachedMotto(current);
        }
      } catch {
        /* 무시 — 캐시가 있었으면 그게 이미 화면에 떠 있고, 없었으면 로고만 보여준다 */
      }
    })();
    return () => {
      on = false;
    };
  }, []);

  return motto;
}
