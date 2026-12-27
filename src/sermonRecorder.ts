/**
 * 사역자 페이지 설교 녹음 — 웹 브라우저의 MediaRecorder로 마이크 소리를 담는다.
 *
 * 웹 전용이다. 폰 앱(네이티브)에 녹음을 넣으려면 별도 녹음 모듈을 붙이고 앱을
 * 다시 빌드해 스토어에 올려야 하는데, 사역자 페이지의 사진 올리기도 이미 웹
 * 전용이라 같은 방식을 따랐다 — 목사님이 폰 브라우저로 사역자 페이지에
 * 들어가면 그대로 녹음할 수 있다(크롬·사파리 모두 마이크 녹음을 지원한다).
 *
 * 담는 형식은 브라우저가 할 수 있는 것 중에서 고른다. 크롬은 webm(opus),
 * 사파리는 mp4(aac)만 되고 크롬은 둘 다 되므로, 어디서나 열리는 mp4를 먼저 쓴다.
 *
 * 소리가 또렷하게 담기도록 두 가지를 맞춰 두었다.
 *
 * 하나, 브라우저의 통화용 소리 다듬기(반향 제거·잡음 제거)를 끈다. 이것을
 * 켜 두면 폰이 마이크를 "전화 통화" 모드로 잡아서, 설교가 전화 목소리처럼
 * 먹먹하고 말끝이 잘려 들린다. 끄면 폰이 녹음(미디어) 모드로 잡아 훨씬
 * 또렷하다. 다만 목소리 크기를 고르게 맞춰 주는 자동 음량 조절은 켜 둔다 —
 * 폰을 강대상에 놓고 움직이며 말씀하실 때를 생각한 설정이다.
 *
 * 둘, 말소리 한 줄(모노) 128kbps로 담는다 — 30분 설교가 대략 28MB다.
 * 예전 64kbps는 사파리가 쓰는 aac에서 목소리가 뭉개졌다. 무료 저장 용량이
 * 5GB라 이 정도는 넉넉하고, 오래된 녹음은 자동으로 정리된다.
 *
 * 셋, 마이크 소리를 담기 전에 세 단계로 키운다 — 소리 크기를 고르게 하고
 * (컴프레서), 크게 올리고(×6 ≈ +15.5dB), 넘치는 소리는 끝에서 막는다
 * (리미터). 통화용 다듬기를 끈 대신 여기서 크기를 되찾는 셈이다.
 * 이때 같은 소리를 양쪽(왼쪽·오른쪽)에 똑같이 넣는다 — 한 줄짜리 마이크
 * 소리를 두 줄 자리에 그냥 이으면 왼쪽에서만 들리는 브라우저가 있다. 통화용 다듬기를 끄면 폰이
 * 마이크를 녹음 모드로 잡아 또렷해지는 대신 소리가 작아진다("소리는 좋은데
 * 볼륨이 작다"). 큰 소리만 살짝 눌러 주고(컴프레서) 전체를 키워서(게인),
 * 조용한 대목은 잘 들리고 큰 대목은 깨지지 않게 한다.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { saveAudioToDevice } from './saveFile';

// 어디서나 열리는 형식을 먼저 고른다 — webm으로 담으면 받아 놓아도 윈도우
// 미디어 플레이어·아이폰에서 열리지 않아, 저장할 때 MP3로 다시 바꿔야 한다.
const CANDIDATES = [
  { mime: 'audio/mp4', ext: 'm4a' },
  { mime: 'audio/mpeg', ext: 'mp3' },
  { mime: 'audio/webm;codecs=opus', ext: 'webm' },
  { mime: 'audio/webm', ext: 'webm' },
];

function pickFormat(): { mime: string; ext: string } | null {
  if (typeof MediaRecorder === 'undefined') return null;
  for (const c of CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(c.mime)) return c;
    } catch {
      /* 이 브라우저는 확인 자체를 못 함 — 다음 후보로 */
    }
  }
  // 형식을 못 고르면 브라우저 기본값에 맡긴다
  return { mime: '', ext: 'webm' };
}

/**
 * 마이크를 열 때 쓰는 조건 — 통화용 소리 다듬기는 끈다. 켜 두면 폰이
 * 마이크를 전화 통화 모드로 잡아 설교가 먹먹하게 담긴다. 음량만 고르게.
 */
export const MIC_AUDIO = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: true,
  channelCount: 1,
  sampleRate: 48000,
} as const;

/**
 * 눌린 그 자리에서 미리 열어 둔 마이크.
 *
 * 아이폰 사파리는 "사람이 누른 그 순간"에만 마이크를 열어 준다. 홈에서
 * 녹음 단추를 누르고 화면이 바뀐 뒤에 열려고 하면 아무 일도 일어나지
 * 않는다(2026-12-27 실측). 그래서 눌린 자리에서 미리 열어 두고, 녹음
 * 화면이 그것을 그대로 받아 쓴다.
 */
let primed: { stream: MediaStream; at: number } | null = null;
let primedTimer: ReturnType<typeof setTimeout> | null = null;

/** 녹음으로 이어지지 않으면 스스로 닫는다 — 마이크 표시가 켜진 채 남지 않게 */
export function releasePrimedMic(): void {
  if (primedTimer) clearTimeout(primedTimer);
  primedTimer = null;
  primed?.stream.getTracks().forEach((t) => t.stop());
  primed = null;
}

/** 단추를 누른 그 자리에서 부른다. 실패해도 조용히 넘어간다 — 녹음 화면이 다시 연다 */
export async function primeMic(): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return;
  if (primed) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { ...MIC_AUDIO } });
    primed = { stream, at: Date.now() };
    primedTimer = setTimeout(releasePrimedMic, 120_000);
  } catch {
    primed = null;
  }
}

/** 미리 열어 둔 마이크를 가져온다(한 번만). 낡았거나 끊겼으면 버린다 */
function takePrimedMic(): MediaStream | null {
  const p = primed;
  primed = null;
  if (primedTimer) clearTimeout(primedTimer);
  primedTimer = null;
  if (!p) return null;
  const live = p.stream.getAudioTracks().some((t) => t.readyState === 'live');
  if (!live || Date.now() - p.at > 180_000) {
    p.stream.getTracks().forEach((t) => t.stop());
    return null;
  }
  return p.stream;
}

/** 담기 전에 소리를 키우는 처리 — 정지할 때 닫아야 해서 따로 들고 있는다 */
let boostCtx: AudioContext | null = null;
/** 소리 키우기 사슬의 입구 — 전화로 마이크가 끊긴 뒤 새 마이크를 여기에 다시 잇는다 */
let boostEntry: AudioNode | null = null;

function closeBoost() {
  boostCtx?.close().catch(() => {});
  boostCtx = null;
  boostEntry = null;
}

/**
 * 끊겼던 마이크를 소리 사슬에 다시 잇는다.
 *
 * 녹음은 마이크가 아니라 "소리 키우기"가 내보내는 줄을 담고 있어서,
 * 전화가 와서 마이크가 끊겨도 녹음 자체는 계속 돌아간다(그동안은 무음).
 * 전화가 끝나면 새 마이크를 여기에 이어 붙이면 그대로 이어서 녹음된다.
 */
function reattachMic(stream: MediaStream): boolean {
  if (!boostCtx || !boostEntry) return false;
  try {
    boostCtx.createMediaStreamSource(stream).connect(boostEntry);
    void boostCtx.resume?.().catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/**
 * 마이크 소리를 키워서 새 스트림으로 내보낸다.
 *
 * 큰 소리만 부드럽게 눌러 두고(컴프레서) 전체를 올린다(게인) — 조용히
 * 말씀하시는 대목도 잘 들리고, 목소리가 커지는 대목도 깨지지 않는다.
 * 브라우저가 이 처리를 못 하면 마이크 소리를 그대로 돌려준다.
 */
function boostStream(stream: MediaStream): MediaStream {
  try {
    const Ctx =
      (globalThis as unknown as { AudioContext?: typeof AudioContext }).AudioContext ??
      (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return stream;
    closeBoost();
    const ctx = new Ctx();
    boostCtx = ctx;
    const source = ctx.createMediaStreamSource(stream);

    // 1단계 — 소리 크기를 고르게. 기준선을 낮게 잡아 평소 말소리도 걸리게 한다
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -32;
    comp.knee.value = 20; // 부드럽게 넘어가도록
    comp.ratio.value = 4;
    comp.attack.value = 0.005;
    comp.release.value = 0.3;

    // 2단계 — 전체를 크게 (×6 ≈ +15.5dB)
    const gain = ctx.createGain();
    gain.gain.value = 6;

    // 3단계 — 끝에서 한 번 더 잡아 준다. 크게 올린 뒤라 순간적으로 넘치는
    // 소리가 생길 수 있는데, 여기서 막아 찌그러지지 않게 한다.
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.1;

    // 마이크는 한 줄(모노)인데 내보내는 자리는 두 줄(스테레오)이라, 그냥
    // 이으면 왼쪽에만 담기는 브라우저가 있다(실제로 한쪽에서만 들렸다).
    // 같은 소리를 양쪽에 똑같이 넣어 어느 기기에서 들어도 가운데에서 들리게 한다.
    const merger = ctx.createChannelMerger(2);
    const dest = ctx.createMediaStreamDestination();
    source.connect(comp);
    comp.connect(gain);
    gain.connect(limiter);
    limiter.connect(merger, 0, 0);
    limiter.connect(merger, 0, 1);
    merger.connect(dest);
    boostEntry = comp;
    return dest.stream;
  } catch {
    closeBoost();
    return stream;
  }
}

export type SermonRecorder = ReturnType<typeof useSermonRecorder>;

export function useSermonRecorder() {
  const [supported, setSupported] = useState(false);
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [blob, setBlob] = useState<Blob | null>(null);
  const [ext, setExt] = useState('webm');
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  // 화면 잠김 막기가 되는 기기인지 — 안 되면 "자동 잠금을 꺼 달라"고 알려야 한다
  const [keepsAwake, setKeepsAwake] = useState(true);
  /** 전화 등으로 마이크가 끊긴 상태 — 다시 잡으면 저절로 풀린다 */
  const [interrupted, setInterrupted] = useState(false);

  const recRef = useRef<MediaRecorder | null>(null);
  /** 마이크 스트림 — 녹음용 스트림과 따로 멈춰야 한다 */
  const micRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const urlRef = useRef<string | null>(null);
  // 녹음 중 화면이 꺼지지 않게 잡아 두는 잠금(Wake Lock)
  const wakeRef = useRef<{ release?: () => Promise<void> } | null>(null);
  // 사용자가 직접 멈춘 것인지 — 아니면 화면 잠김 등으로 중간에 끊긴 것이다
  const manualStopRef = useRef(false);
  /** 전화 등으로 마이크가 끊겨 다시 잡는 중 — 그동안 녹음은 무음으로 계속된다 */
  const retryRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const stopRetry = useCallback(() => {
    if (retryRef.current) clearInterval(retryRef.current);
    retryRef.current = null;
  }, []);

  useEffect(() => {
    setSupported(
      typeof window !== 'undefined' &&
        typeof MediaRecorder !== 'undefined' &&
        !!navigator?.mediaDevices?.getUserMedia,
    );
  }, []);

  const stopTimer = () => {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
  };

  // 화면을 떠날 때 마이크·재생·미리듣기 주소를 반드시 정리한다
  useEffect(
    () => () => {
      stopTimer();
      recRef.current?.stream?.getTracks().forEach((t) => t.stop());
      micRef.current?.getTracks().forEach((t) => t.stop());
      closeBoost();
      wakeRef.current?.release?.().catch(() => {});
      audioRef.current?.pause();
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    },
    [],
  );

  /**
   * 녹음하는 동안 화면이 꺼지지 않게 붙잡는다. 화면이 잠기면 브라우저가
   * 마이크를 끊어 녹음이 중간에 멈춘다(실제로 겪었다). 크롬·안드로이드와
   * 사파리 16.4 이상에서 동작하고, 안 되는 기기에서는 keepsAwake를 false로
   * 두어 "자동 잠금을 꺼 주세요"라고 안내한다.
   */
  const acquireWakeLock = useCallback(async () => {
    const nav = navigator as unknown as {
      wakeLock?: { request: (t: 'screen') => Promise<{ release?: () => Promise<void> }> };
    };
    if (!nav.wakeLock) {
      setKeepsAwake(false);
      return;
    }
    try {
      wakeRef.current = await nav.wakeLock.request('screen');
      setKeepsAwake(true);
    } catch {
      setKeepsAwake(false);
    }
  }, []);

  const releaseWakeLock = useCallback(() => {
    wakeRef.current?.release?.().catch(() => {});
    wakeRef.current = null;
  }, []);

  // 잠금은 다른 앱으로 갔다 오면 풀린다 — 아직 녹음 중이면 다시 잡는다
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisible = () => {
      if (document.visibilityState === 'visible' && recording && !wakeRef.current) {
        acquireWakeLock();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [recording, acquireWakeLock]);

  const start = useCallback(async () => {
    setError(null);
    try {
      // 홈 단추가 눌린 자리에서 미리 열어 둔 마이크가 있으면 그것을 쓴다 —
      // 아이폰은 화면이 바뀐 뒤에는 마이크를 열어 주지 않는다.
      const stream =
        takePrimedMic() ??
        (await navigator.mediaDevices.getUserMedia({ audio: { ...MIC_AUDIO } }));
      micRef.current = stream;
      /**
       * 전화가 오면 iOS가 마이크를 가져가 트랙이 끝난다. 녹음은 "소리 키우기"가
       * 내보내는 줄을 담고 있어 그동안 무음으로 계속 돌아간다 — 전화가 끝나면
       * 새 마이크를 이어 붙여 그대로 녹음이 이어지게 한다.
       * (2026-12-04 새벽설교가 전화 때문에 6초에서 끊겼다.)
       */
      const watchMic = (ms: MediaStream) => {
        ms.getAudioTracks().forEach((t) => {
          t.onended = () => {
            if (manualStopRef.current || retryRef.current) return;
            setInterrupted(true);
            setError('전화 등으로 마이크가 끊겼습니다 — 다시 잡는 중입니다. 녹음은 이어집니다.');
            retryRef.current = setInterval(async () => {
              try {
                const next = await navigator.mediaDevices.getUserMedia({
                  audio: { echoCancellation: false, noiseSuppression: false, sampleRate: 48000 },
                });
                if (!reattachMic(next)) {
                  next.getTracks().forEach((x) => x.stop());
                  return;
                }
                micRef.current?.getTracks().forEach((x) => x.stop());
                micRef.current = next;
                watchMic(next);
                stopRetry();
                setInterrupted(false);
                setError('마이크가 다시 잡혔습니다 — 녹음이 이어지고 있습니다.');
              } catch {
                /* 아직 전화 중 — 다음 차례에 다시 해 본다 */
              }
            }, 2000);
          };
        });
      };
      watchMic(stream);
      // 담기 전에 소리를 키운다 — 큰 소리는 살짝 눌러 두고(컴프레서) 전체를
      // 올린다(게인). 안 되는 브라우저에서는 마이크 소리를 그대로 담는다.
      const recStream = boostStream(stream);
      const fmt = pickFormat();
      if (!fmt) throw new Error('이 브라우저는 녹음을 지원하지 않습니다.');
      const rec = new MediaRecorder(
        recStream,
        fmt.mime ? { mimeType: fmt.mime, audioBitsPerSecond: 128000 } : undefined,
      );
      chunksRef.current = [];
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      rec.onerror = () => {
        setError('녹음이 중간에 끊겼습니다. 지금까지 녹음된 부분은 남아 있습니다.');
      };
      rec.onstop = () => {
        stopRetry();
        setInterrupted(false);
        // 마이크와 소리 키우기를 모두 정리한다 — 녹음용 스트림만 멈추면
        // 마이크가 켜진 채로 남아 폰 위쪽에 녹음 표시가 계속 뜬다.
        stream.getTracks().forEach((t) => t.stop());
        recStream.getTracks().forEach((t) => t.stop());
        closeBoost();
        releaseWakeLock();
        const out = new Blob(chunksRef.current, { type: fmt.mime || 'audio/webm' });
        if (urlRef.current) URL.revokeObjectURL(urlRef.current);
        urlRef.current = URL.createObjectURL(out);
        setBlob(out);
        setRecording(false);
        stopTimer();
        // 직접 멈춘 게 아니면 화면 잠김·전화 등으로 끊긴 것이다 —
        // 지금까지 녹음된 부분은 그대로 남으니 확인하고 올릴 수 있게 알린다.
        if (!manualStopRef.current) {
          setError('녹음이 중간에 멈췄습니다. 지금까지 녹음된 부분을 들어 보고 올리시거나 다시 녹음해 주세요.');
        }
      };
      setExt(fmt.ext);
      setBlob(null);
      setSeconds(0);
      manualStopRef.current = false;
      await acquireWakeLock();
      rec.start(1000);
      recRef.current = rec;
      setRecording(true);
      timerRef.current = setInterval(() => setSeconds((s) => s + 1), 1000);
    } catch (e) {
      const msg = (e as Error)?.message ?? '';
      setError(
        /denied|NotAllowed/i.test(msg)
          ? '마이크 사용이 거부됐습니다. 브라우저 주소창의 자물쇠에서 마이크를 허용해 주세요.'
          : msg || '녹음을 시작하지 못했습니다.',
      );
      setRecording(false);
      stopTimer();
      releaseWakeLock();
    }
  }, [acquireWakeLock, releaseWakeLock]);

  const stop = useCallback(() => {
    manualStopRef.current = true;
    try {
      recRef.current?.stop();
    } catch {
      /* 이미 멈춘 경우 무시 */
    }
  }, []);

  /** 올리기 전에 한 번 들어 보기 */
  const togglePlay = useCallback(() => {
    if (!urlRef.current) return;
    if (playing) {
      audioRef.current?.pause();
      setPlaying(false);
      return;
    }
    const a = audioRef.current ?? new Audio();
    audioRef.current = a;
    a.src = urlRef.current;
    a.onended = () => setPlaying(false);
    a.play().then(
      () => setPlaying(true),
      () => setPlaying(false),
    );
  }, [playing]);

  /**
   * 녹음한 파일을 기기에 저장한다 — 목사님이 따로 보관하거나 다른 곳에
   * 보내실 때. 아이폰에서는 공유 시트가 떠서 "파일에 저장"을 고르면 된다
   * (아이폰은 그 길밖에 없다 — saveFile.ts 참고).
   */
  // 확장자는 붙이지 않는다 — 저장 창구가 형식(mp3/m4a)을 정하고 맞춰 붙인다
  const saveToDevice = useCallback(
    async (baseName: string) => {
      const b = blob;
      if (b) await saveAudioToDevice(b, baseName);
    },
    [blob],
  );

  const reset = useCallback(() => {
    audioRef.current?.pause();
    setPlaying(false);
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = null;
    setBlob(null);
    setSeconds(0);
    setError(null);
  }, []);

  return {
    interrupted,
    supported,
    recording,
    seconds,
    blob,
    ext,
    error,
    playing,
    keepsAwake,
    start,
    stop,
    togglePlay,
    saveToDevice,
    reset,
  };
}

/** 초 → "12:34" */
export function mmss(total: number): string {
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}
