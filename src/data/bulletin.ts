/**
 * 주보 PDF → 전화기 화면용 페이지 이미지.
 *
 * 관리자(컴퓨터 브라우저)가 주보 PDF를 올리면 브라우저 안에서 각 장을
 * 렌더링해 세로 반쪽으로 자르고(접는 주보), JPEG 데이터 URL로 만들어
 * Firestore `bulletins/{날짜}/pages/{n}` 에 저장한다.
 * 무료(Spark) 요금제라 Storage 대신 Firestore 문서(1MB 한도)에 담는다.
 *
 * 접는 주보의 인쇄면 순서: 첫 장 [4면|1면], 둘째 장 [2면|3면]
 * → 읽는 순서 = 첫 장 오른쪽, 둘째 장 왼쪽, 둘째 장 오른쪽, 첫 장 왼쪽.
 */
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { ensureAnonymousAuth, getDb } from '../firebase';

export interface BulletinPage {
  image: string; // JPEG data URL
  w: number;
  h: number;
}

/** 예배 순서 한 줄 — 1부/2부가 다르면 service1/service2, 같으면 shared만.
 * 2026-09-06부터 생긴 서식은 예배를 "모임·말씀·성찬·파송" 네 흐름으로 크게
 * 나누는데, isHeader가 있으면 그 흐름의 제목 줄(예: "모임")이고 subtitle이
 * 바로 아래 붙는 작은 부제(예: "하나님 앞으로")다 — 이때는 shared를 안 쓴다. */
export interface BulletinOrderItem {
  name: string;
  shared?: string;
  service1?: string;
  service2?: string;
  isHeader?: boolean;
  subtitle?: string;
}

export interface BulletinSermon {
  title: string;
  scripture: string;
  preacher: string;
}

export interface BulletinNotice {
  title: string;
  body: string;
}

export interface BulletinOffering {
  columns: string[];
  rows: { label: string; values: string[] }[];
  total: string;
}

export interface BulletinDutyTable {
  title: string;
  columns: string[];
  rows: { label: string; values: string[] }[];
}

export interface BulletinStaff {
  role: string;
  names: string;
}

/** 새벽예배·금요성령집회 본문 한 줄 — 예: { day: '화(4일)', passage: '이사야 42장' } */
export interface BulletinReading {
  day: string;
  passage: string;
}

/** 찬송가 가사 전체 — 야외예배 등 가사가 통째로 인쇄된 주보에만 있다.
 * 한글/영어 중 그 주보에 실제로 인쇄된 언어만 채워진다. */
export interface BulletinHymn {
  number: string;
  titleKo?: string;
  titleEn?: string;
  lyricsKo?: string;
  lyricsEn?: string;
}

/** 성경 본문 전체 — "성경봉독" 항목의 참조(장·절)와 달리, 주보에 본문 텍스트
 * 자체가 인쇄돼 있을 때만(주로 영어 병기 주간) 채워진다. */
export interface BulletinScripture {
  reference: string; // 예: "창세기 1:31"
  textKo?: string;
  textEn?: string;
}

export interface Bulletin {
  date: string; // YYYY-MM-DD
  /** 'test'면 시연용으로 만든 주보 — 화면에 실제 날짜 대신 "테스트 주보"로 표시 */
  source?: string;
  pages: BulletinPage[];
  /** 설교 노트 괄호 채우기 문장 — "(____)"가 빈칸 자리 */
  noteLines?: string[];
  /** 나눔 질문 — 설교 노트의 [나눔 질문] 항목 */
  shareQuestions?: string[];
  /** 예배 순서 — 주보 PDF에서 자동 추출(면 텍스트 기반, 실패하면 빈 배열) */
  order?: BulletinOrderItem[];
  sermon?: BulletinSermon | null;
  /** "주일 야외예배 (오전 10시)"처럼 그 주 예배 자체를 소개하는 줄 — 1부/2부
   * 없는 단일 예배 주(야외예배 등)에만 있다. 홈 화면이 그 주의 실제 예배
   * 시간·형태를 안내하는 데 쓴다(평소엔 관리자가 등록한 고정 예배 시간표를
   * 그대로 보여준다). */
  serviceHeading?: string | null;
  /** 교회 소식(공지) */
  notices?: BulletinNotice[];
  /** 교우 동정(부고·이사·선교 등) — 교회 소식과 원본에서도 다른 카테고리.
   * 있는 주도 없는 주도 있다. */
  familyNews?: BulletinNotice[];
  /** 지난주일 헌금 표 */
  offering?: BulletinOffering | null;
  /** 예배위원 안내(로테이션 표, 여러 주) */
  duty?: BulletinDutyTable[];
  /** 섬기는 사람들(교역자·장로·안수집사 등) */
  staff?: BulletinStaff[];
  /** 새벽예배 본문(화~토) */
  dawnReadings?: BulletinReading[];
  /** 그 주 새벽예배를 쉴 때 표 아래 한 줄로 보여 주는 안내("안식주간(…)") —
   *  주보도 요일 칸을 그대로 두고 아래 한 칸으로 합쳐 적는다 */
  dawnNote?: string;
  /** 안식 주간 — 그 주 새벽예배와 금요성령집회를 모두 쉰다 */
  restWeek?: boolean;
  /** 금요성령집회 본문 */
  fridayReading?: BulletinReading | null;
  /** 찬송가 가사 전체(있는 주보만) — 예배 순서에서 항목을 누르면 펼쳐 보여준다 */
  hymns?: BulletinHymn[];
  /** 성경 본문 전체(있는 주보만) — 주로 영어 병기 주간 */
  scriptures?: BulletinScripture[];
}

/** Firestore 문서 1MB 한도 아래로 유지 (base64 문자열 기준) */
const MAX_IMAGE_CHARS = 900_000;
/** 반쪽(전화기 한 페이지) 기준 렌더링 폭 */
const TARGET_HALF_WIDTH = 1240;

/** PDF 파일을 페이지 이미지 배열로 변환 — 웹 전용 */
export async function convertPdfToBulletinPages(
  file: File,
  onProgress?: (done: number, total: number) => void,
): Promise<BulletinPage[]> {
  if (Platform.OS !== 'web' || typeof document === 'undefined') {
    throw new Error('PDF 변환은 컴퓨터 브라우저에서만 가능합니다.');
  }
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';

  const data = await file.arrayBuffer();
  const pdf = await pdfjs.getDocument({ data }).promise;

  // 1) 각 PDF 장을 캔버스로 렌더링하고, 가로형이면 세로 반쪽 2장으로 자른다.
  const halves: { canvas: HTMLCanvasElement; sheet: number; side: 'left' | 'right' | 'full' }[] = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const base = page.getViewport({ scale: 1 });
    const landscape = base.width > base.height * 1.15;
    const scale = (landscape ? TARGET_HALF_WIDTH * 2 : TARGET_HALF_WIDTH) / base.width;
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('캔버스를 만들 수 없습니다.');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, canvasContext: ctx, viewport }).promise;

    if (landscape) {
      const half = Math.floor(canvas.width / 2);
      for (const side of ['left', 'right'] as const) {
        const c = document.createElement('canvas');
        c.width = half;
        c.height = canvas.height;
        const cctx = c.getContext('2d');
        if (!cctx) throw new Error('캔버스를 만들 수 없습니다.');
        cctx.drawImage(canvas, side === 'left' ? 0 : canvas.width - half, 0, half, canvas.height, 0, 0, half, canvas.height);
        halves.push({ canvas: c, sheet: p, side });
      }
    } else {
      halves.push({ canvas, sheet: p, side: 'full' });
    }
    onProgress?.(p, pdf.numPages);
  }

  // 2) 접는 주보(가로 2장 = 반쪽 4면: [4|1][2|3])이면 읽는 순서로 재배열.
  let ordered = halves;
  if (pdf.numPages === 2 && halves.length === 4) {
    ordered = [halves[1], halves[2], halves[3], halves[0]];
  }

  // 3) JPEG 인코딩 — 1MB 문서 한도를 넘으면 품질을 낮춰 재시도.
  return ordered.map(({ canvas }) => {
    let image = '';
    for (const q of [0.85, 0.72, 0.6, 0.45]) {
      image = canvas.toDataURL('image/jpeg', q);
      if (image.length <= MAX_IMAGE_CHARS) break;
    }
    if (image.length > MAX_IMAGE_CHARS) {
      throw new Error('페이지 이미지가 너무 큽니다. PDF 해상도를 낮춰 다시 시도해 주세요.');
    }
    return { image, w: canvas.width, h: canvas.height };
  });
}

/** 변환된 페이지들을 Firestore에 저장 (같은 날짜는 덮어쓰기) */
export async function saveBulletin(date: string, pages: BulletinPage[]): Promise<void> {
  const db = getDb();
  if (!db) throw new Error('Firebase가 설정되지 않았습니다.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('날짜는 YYYY-MM-DD 형식으로 입력해 주세요.');

  // 기존 페이지 제거(페이지 수가 줄어도 잔여물이 없도록)
  const old = await getDocs(collection(db, 'bulletins', date, 'pages'));
  await Promise.all(old.docs.map((d) => deleteDoc(d.ref)));

  for (let i = 0; i < pages.length; i++) {
    await setDoc(doc(db, 'bulletins', date, 'pages', String(i).padStart(3, '0')), {
      order: i,
      image: pages[i].image,
      w: pages[i].w,
      h: pages[i].h,
    });
  }
  await setDoc(doc(db, 'bulletins', date), {
    date,
    pageCount: pages.length,
    updatedAt: serverTimestamp(),
  });
}

/**
 * 최신 주보 날짜 하나만 — 화면을 열자마자 "이번 주 주보" 내용을 바로 받기 시작하려고
 * 쓴다. 지난 주보 목록(최대 300건)이 다 내려오기를 기다렸다가 그제서야 이번 주
 * 내용을 받기 시작하면(예전 방식) 그만큼 화면이 늦게 뜬다 — 이 둘은 이제 서로
 * 기다리지 않고 동시에 따로 조회한다.
 */
export function useLatestBulletinDate(enabled: boolean): { date: string | null; loading: boolean } {
  const [date, setDate] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const db = getDb();
    if (!db || !enabled) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        await ensureAnonymousAuth();
        const snap = await getDocs(query(collection(db, 'bulletins'), orderBy('date', 'desc'), limit(1)));
        if (!cancelled) setDate(snap.docs[0]?.id ?? null);
      } catch {
        // 오프라인 등 — 아래 dates 목록 쪽에서 대신 채워질 수 있다
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return { date, loading };
}

const WEEK_INFO_CACHE_KEY = 'tvpc.cache.latestBulletinWeekInfo';

interface LatestBulletinWeekInfo {
  date: string;
  order: BulletinOrderItem[];
  serviceHeading: string | null;
}

function readWeekInfoCacheSync(): LatestBulletinWeekInfo | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(WEEK_INFO_CACHE_KEY);
    return raw ? (JSON.parse(raw) as LatestBulletinWeekInfo) : null;
  } catch {
    return null;
  }
}

/**
 * 홈 화면 히어로가 "이번 주가 1부/2부 있는 보통 주일인지, 야외예배 같은
 * 단일 예배 주인지" 그리는 데 필요한 최소 정보(최신 주보 날짜·예배
 * 순서·예배 안내줄)만 가볍게 조회한다. useLatestBulletinDate+useBulletin을
 * 그대로 쓰면 서버 응답이 오기 전까지는 항상 "보통 주" 상태라, 앱을 열
 * 때마다 보통 히어로가 잠깐 보였다가 오늘(야외예배 등) 히어로로 바뀌는
 * 번쩍임이 있었다 — 기기 캐시를 먼저 그려서(재방문자 기준) 없앤다.
 */
export function useLatestBulletinWeekInfo(enabled: boolean): {
  date: string | null;
  order: BulletinOrderItem[];
  serviceHeading: string | null;
} {
  const [info, setInfo] = useState<LatestBulletinWeekInfo | null>(() => readWeekInfoCacheSync());
  const liveRef = useRef(false);

  // 네이티브(AsyncStorage는 비동기)용 캐시 복원 — 서버 데이터가 먼저 오면 건너뜀
  useEffect(() => {
    let stale = false;
    AsyncStorage.getItem(WEEK_INFO_CACHE_KEY)
      .then((raw) => {
        if (stale || liveRef.current || !raw) return;
        setInfo(JSON.parse(raw) as LatestBulletinWeekInfo);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, []);

  useEffect(() => {
    const db = getDb();
    if (!db || !enabled) return;
    let cancelled = false;
    (async () => {
      try {
        await ensureAnonymousAuth();
        const snap = await getDocs(query(collection(db, 'bulletins'), orderBy('date', 'desc'), limit(1)));
        const docSnap = snap.docs[0];
        if (cancelled || !docSnap) return;
        const next: LatestBulletinWeekInfo = {
          date: docSnap.id,
          order: (docSnap.get('order') as BulletinOrderItem[] | undefined) ?? [],
          serviceHeading: (docSnap.get('serviceHeading') as string | null | undefined) ?? null,
        };
        liveRef.current = true;
        setInfo(next);
        try {
          if (typeof window !== 'undefined' && window.localStorage) {
            window.localStorage.setItem(WEEK_INFO_CACHE_KEY, JSON.stringify(next));
          }
        } catch {
          /* 저장 실패는 무시 */
        }
        AsyncStorage.setItem(WEEK_INFO_CACHE_KEY, JSON.stringify(next)).catch(() => {});
      } catch {
        // 오프라인 등 — 캐시 값(있다면) 그대로 유지
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return { date: info?.date ?? null, order: info?.order ?? [], serviceHeading: info?.serviceHeading ?? null };
}

/** 저장된 주보 날짜 목록(최신순) — 지난 주보 열람용.
 * testDates — source가 'test'로 시작하는(=목업/미리보기용) 주보 날짜. 일반
 * 교인에게는 화면에서 걸러내고, 관리자로 로그인했을 때만 보여준다. */
export function useBulletinDates(
  enabled: boolean,
): { dates: string[]; testDates: Set<string>; loading: boolean } {
  const [dates, setDates] = useState<string[]>([]);
  const [testDates, setTestDates] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const db = getDb();
    if (!db || !enabled) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        await ensureAnonymousAuth();
        const snap = await getDocs(
          // 주보 목록 문서는 한 건에 1KB도 되지 않아(그림은 하위 pages에) 몇 해치를
          // 한꺼번에 읽어도 가볍다. 화면에서는 최근 것만 칩으로 보이고,
          // 나머지는 '지난 주보' 목록에서 월별로 고른다.
          query(collection(db, 'bulletins'), orderBy('date', 'desc'), limit(300)),
        );
        if (!cancelled) {
          setDates(snap.docs.map((d) => d.id));
          setTestDates(
            new Set(
              snap.docs.filter((d) => (d.get('source') as string | undefined)?.startsWith('test')).map((d) => d.id),
            ),
          );
        }
      } catch {
        // 오프라인 등 — 빈 목록이면 화면에서 홈페이지 링크로 안내
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return { dates, testDates, loading };
}

type BulletinMeta = Omit<Bulletin, 'pages'>;

/**
 * 선택한 날짜의 주보 — 날짜가 바뀔 때마다 그 주만 불러온다.
 * 페이지 이미지(면당 최대 900KB)는 무거워서 기본으로는 받지 않는다 — 예배
 * 순서·공지 등 텍스트 내용을 뽑아낸 주보는 카드로 먼저 보여주고, "원본 이미지
 * 보기"를 눌렀을 때(wantPages=true)만 받는다. 텍스트 내용이 없는 옛 주보는
 * 이미지가 유일한 내용이라 자동으로 받는다.
 */
export function useBulletin(
  date: string | null,
  wantPages: boolean,
): { bulletin: Bulletin | null; loading: boolean; pagesLoading: boolean } {
  const [meta, setMeta] = useState<BulletinMeta | null>(null);
  const [pages, setPages] = useState<BulletinPage[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [pagesLoading, setPagesLoading] = useState(false);

  useEffect(() => {
    const db = getDb();
    setMeta(null);
    setPages(null);
    if (!db || !date) return;
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        await ensureAnonymousAuth();
        const docSnap = await getDoc(doc(db, 'bulletins', date));
        if (cancelled) return;
        if (!docSnap.exists() || Number(docSnap.get('pageCount') ?? 0) <= 0) {
          setMeta(null);
          return;
        }
        setMeta({
          date,
          source: (docSnap.get('source') as string | undefined) ?? undefined,
          noteLines: ((docSnap.get('noteLines') as string[] | undefined) ?? []).map(String),
          order: (docSnap.get('order') as BulletinOrderItem[] | undefined) ?? [],
          sermon: (docSnap.get('sermon') as BulletinSermon | null | undefined) ?? null,
          serviceHeading: (docSnap.get('serviceHeading') as string | null | undefined) ?? null,
          notices: (docSnap.get('notices') as BulletinNotice[] | undefined) ?? [],
          familyNews: (docSnap.get('familyNews') as BulletinNotice[] | undefined) ?? [],
          offering: (docSnap.get('offering') as BulletinOffering | null | undefined) ?? null,
          duty: (docSnap.get('duty') as BulletinDutyTable[] | undefined) ?? [],
          staff: (docSnap.get('staff') as BulletinStaff[] | undefined) ?? [],
          dawnReadings: (docSnap.get('dawnReadings') as BulletinReading[] | undefined) ?? [],
          dawnNote: (docSnap.get('dawnNote') as string | undefined) ?? '',
          restWeek: (docSnap.get('restWeek') as boolean | undefined) ?? false,
          fridayReading: (docSnap.get('fridayReading') as BulletinReading | null | undefined) ?? null,
          hymns: (docSnap.get('hymns') as BulletinHymn[] | undefined) ?? [],
          scriptures: (docSnap.get('scriptures') as BulletinScripture[] | undefined) ?? [],
        });
      } catch {
        if (!cancelled) setMeta(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [date]);

  const hasStructured = !!(meta?.order?.length || meta?.notices?.length || meta?.sermon);
  const shouldLoadPages = !!date && !!meta && pages == null && (wantPages || !hasStructured);

  useEffect(() => {
    const db = getDb();
    if (!db || !date || !shouldLoadPages) return;
    let cancelled = false;
    setPagesLoading(true);
    (async () => {
      try {
        await ensureAnonymousAuth();
        const pagesSnap = await getDocs(
          query(collection(db, 'bulletins', date, 'pages'), orderBy('order')),
        );
        if (cancelled) return;
        setPages(
          pagesSnap.docs.map((d) => ({
            image: String(d.get('image') ?? ''),
            w: Number(d.get('w') ?? 3),
            h: Number(d.get('h') ?? 4),
          })),
        );
      } catch {
        if (!cancelled) setPages([]);
      } finally {
        if (!cancelled) setPagesLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [date, shouldLoadPages]);

  const bulletin: Bulletin | null = meta ? { ...meta, pages: pages ?? [] } : null;
  return { bulletin, loading, pagesLoading };
}

/**
 * 최신 주보의 설교 노트 괄호 채우기 문장만 가볍게 조회 — 말씀 탭 메모칸에서
 * 쓰기 위한 용도라, 무거운 페이지 이미지(pages 하위 컬렉션)는 읽지 않는다.
 */
export function useBulletinNoteLines(date: string | null): {
  noteLines: string[];
  loading: boolean;
} {
  const [noteLines, setNoteLines] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const db = getDb();
    if (!db || !date) {
      setNoteLines([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        await ensureAnonymousAuth();
        const docSnap = await getDoc(doc(db, 'bulletins', date));
        if (cancelled) return;
        setNoteLines(((docSnap.get('noteLines') as string[] | undefined) ?? []).map(String));
      } catch {
        if (!cancelled) setNoteLines([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [date]);

  return { noteLines, loading };
}

/**
 * 최신 주보의 나눔 질문만 가볍게 조회 — 말씀 탭 메모칸에서 쓰기 위한
 * 용도라, 무거운 페이지 이미지(pages 하위 컬렉션)는 읽지 않는다.
 */
export function useBulletinShareQuestions(date: string | null): {
  shareQuestions: string[];
  loading: boolean;
} {
  const [shareQuestions, setShareQuestions] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const db = getDb();
    if (!db || !date) {
      setShareQuestions([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        await ensureAnonymousAuth();
        const docSnap = await getDoc(doc(db, 'bulletins', date));
        if (cancelled) return;
        setShareQuestions(((docSnap.get('shareQuestions') as string[] | undefined) ?? []).map(String));
      } catch {
        if (!cancelled) setShareQuestions([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [date]);

  return { shareQuestions, loading };
}

/**
 * 최신 주보의 성경 본문 전체(한글/영문 병기, 있는 주보만)만 가볍게 조회 —
 * "설교 메모" 화면에서 English 탭으로 넘어왔을 때, verses/{날짜}의 한글
 * 본문 대신 실제 인쇄된 영문 본문을 보여주기 위한 용도.
 */
export function useBulletinScriptures(date: string | null): {
  scriptures: BulletinScripture[];
  loading: boolean;
} {
  const [scriptures, setScriptures] = useState<BulletinScripture[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const db = getDb();
    if (!db || !date) {
      setScriptures([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        await ensureAnonymousAuth();
        const docSnap = await getDoc(doc(db, 'bulletins', date));
        if (cancelled) return;
        setScriptures((docSnap.get('scriptures') as BulletinScripture[] | undefined) ?? []);
      } catch {
        if (!cancelled) setScriptures([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [date]);

  return { scriptures, loading };
}
