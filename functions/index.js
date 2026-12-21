/**
 * 긴급 알림 즉시 발송 — 관리자가 alerts 문서를 등록하는 순간 실행돼
 * 알림을 켠 모든 기기(pushTokens)로 몇 초 안에 푸시를 보낸다.
 * 다른 알림(오늘의 말씀 등)과 달리 선택 해제할 수 없다 — 알림을 켠 기기라면
 * pushTokens.topics 값과 무관하게 무조건 받는다(src/push.ts 참고).
 *
 * GitHub 예비 발송(send-alert.yml, 5분 간격)과 같은 잠금 규약(pending→sending)을
 * 쓰므로 두 경로가 겹쳐도 알림은 한 번만 나간다.
 */
import { initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { getStorage } from 'firebase-admin/storage';
import { setGlobalOptions } from 'firebase-functions/v2';
import { onDocumentCreated, onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import { onObjectFinalized } from 'firebase-functions/v2/storage';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegPath from 'ffmpeg-static';

initializeApp();
setGlobalOptions({ maxInstances: 2 });

export const sendAlert = onDocumentCreated(
  { document: 'alerts/{id}', memory: '256MiB', timeoutSeconds: 300, retry: false },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const db = getFirestore();
    const ref = snap.ref;

    // 잠금 선점 — 예비 발송 경로와 겹쳐도 한 번만 나간다
    const claimed = await db.runTransaction(async (tx) => {
      const cur = (await tx.get(ref)).data();
      if (!cur || cur.status !== 'pending') return false;
      if (Date.now() - Number(cur.createdAt || 0) > 24 * 3600e3) {
        tx.update(ref, { status: 'expired' });
        return false;
      }
      tx.update(ref, { status: 'sending', claimedAt: Date.now() });
      return true;
    });
    if (!claimed) {
      console.log(`${event.params.id}: 이미 처리 중이라 건너뜁니다.`);
      return;
    }

    const alert = snap.data();
    const title = String(alert.title || '긴급 공지').slice(0, 60);
    const body = String(alert.body || '').replace(/\s+/g, ' ').trim().slice(0, 500);

    const tokensSnap = await db.collection('pushTokens').get();
    const tokens = tokensSnap.docs.map((d) => d.id);
    console.log(`${event.params.id} "${title}": 등록 기기 ${tokens.length}대`);

    const messaging = getMessaging();
    let sent = 0;
    let removed = 0;

    for (let i = 0; i < tokens.length; i += 500) {
      const chunk = tokens.slice(i, i + 500);
      const res = await messaging.sendEachForMulticast({
        tokens: chunk,
        notification: { title, body },
        webpush: {
          // requireInteraction: 사용자가 확인할 때까지 알림이 사라지지 않는다
          notification: {
            icon: '/icon-192.png',
            tag: `alert-${event.params.id}`,
            requireInteraction: true,
          },
          // 알림을 누르면 앱의 알림 보관함이 열린다
          fcmOptions: { link: 'https://app.tvpc.church/alerts' },
        },
      });
      for (let j = 0; j < res.responses.length; j++) {
        const r = res.responses[j];
        if (r.success) {
          sent++;
        } else {
          const code = r.error?.code || '';
          if (
            code.includes('registration-token-not-registered') ||
            code.includes('invalid-argument')
          ) {
            await db.doc(`pushTokens/${chunk[j]}`).delete().catch(() => {});
            removed++;
          } else {
            console.log(`  ! 발송 실패(${code})`);
          }
        }
      }
    }

    await ref.update({ status: 'sent', sentAt: Date.now(), sentCount: sent });

    // 알림을 지운 뒤에도 다시 볼 수 있게 소식 탭에 자동 등록 (아래에서 계속)
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    await db.doc(`news/n-${event.params.id}`).set({
      category: 'notice',
      title,
      body,
      date: today,
      imageUrl: null,
      alert: true,
    });

    console.log(`완료: ${sent}대 발송, 무효 토큰 ${removed}개 정리`);
  },
);

/** 새 기도요청 알림 — 목회자로 로그인해 알림을 켠 기기로만 보낸다 */
export const notifyPrayerRequest = onDocumentCreated(
  { document: 'prayerRequests/{id}', memory: '256MiB', timeoutSeconds: 120, retry: false },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const db = getFirestore();
    const req = snap.data();

    // 연말 기도제목은 한 해 치가 며칠 사이에 몰려 들어온다. 한 건마다
    // 울리면 목사님 전화기가 쉬지 않으므로 알림을 보내지 않는다.
    // 대신 앱의 기도요청함에 "2027년 기도제목" 칸으로 쌓여 있다.
    if (req.kind === 'yearly') {
      console.log('연말 기도제목이라 즉시 알림은 건너뜁니다.');
      return;
    }

    const pastorsSnap = await db.collection('admins').where('role', '==', 'pastor').get();
    const emails = pastorsSnap.docs
      .map((d) => String(d.data().email || d.id).toLowerCase())
      .slice(0, 30);
    if (emails.length === 0) {
      console.log('목회자 계정이 없어 알림을 건너뜁니다.');
      return;
    }
    const tokensSnap = await db.collection('pushTokens').where('email', 'in', emails).get();
    const tokens = tokensSnap.docs.map((d) => d.id);
    if (tokens.length === 0) {
      console.log('목회자 로그인 기기에 알림 등록이 없어 건너뜁니다.');
      return;
    }

    const name = String(req.name || '').trim();
    // 사생활 보호 — 잠금화면에는 내용 없이 도착 사실만 알린다
    const res = await getMessaging().sendEachForMulticast({
      tokens,
      notification: {
        title: '🙏 새 기도요청',
        body: name ? `${name}님이 기도요청을 보냈습니다.` : '새 기도요청이 도착했습니다.',
      },
      webpush: {
        notification: { icon: '/icon-192.png', tag: `pray-${event.params.id}` },
        // 알림을 누르면 기도요청함이 바로 열린다
        fcmOptions: { link: 'https://app.tvpc.church/pray-inbox' },
      },
    });
    console.log(`기도요청 알림: 목회자 기기 ${tokens.length}대 중 ${res.successCount}대 발송`);
  },
);

/**
 * 목사님이 '기도 시작했어요'를 누르면 기도를 보낸 그 기기 한 대에만 알린다.
 * (교인 전체 발송이 아니다 — 요청에 적힌 알림 주소 하나로만 보낸다)
 */
export const notifyPrayerStarted = onDocumentUpdated(
  { document: 'prayerRequests/{id}', memory: '256MiB', timeoutSeconds: 60, retry: false },
  async (event) => {
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();
    if (!before || !after) return;
    if (before.status === 'prayed' || after.status !== 'prayed') return;

    // 연말 기도제목은 알리지 않는다. 목사님이 한 해 동안 한 사람씩
    // 짚어 가시며 누르는 표시라, 알림이 가면 받는 분은 왜 몇 달 뒤에
    // 울리는지 알 수 없고 목사님도 누를 때마다 신경 쓰시게 된다.
    // (앱 안 '내가 보낸 기도'에는 '함께 기도 중'으로 그대로 보인다.)
    if (after.kind === 'yearly') {
      console.log('연말 기도제목이라 기도 시작 알림은 건너뜁니다.');
      return;
    }

    const token = String(after.deviceToken || '');
    if (!token) {
      console.log('보낸 기기의 알림 주소가 없어 건너뜁니다(앱 안에서는 상태로 보입니다).');
      return;
    }
    try {
      // 잠금화면에 기도 제목이 뜨지 않게 내용은 담지 않는다
      await getMessaging().send({
        token,
        notification: {
          title: '🙏 함께 기도하고 있습니다',
          body: '목사님이 기도 제목을 읽고 함께 기도하고 계십니다.',
        },
        webpush: {
          notification: { icon: '/icon-192.png', tag: `pray-started-${event.params.id}` },
          fcmOptions: { link: 'https://app.tvpc.church/pray-request' },
        },
      });
      console.log(`기도 시작 알림 발송: ${event.params.id}`);
    } catch (e) {
      // 앱을 지웠거나 알림을 끈 기기 — 조용히 넘어간다
      console.log(`기도 시작 알림 실패(무시): ${e && e.message ? e.message : e}`);
    }
  },
);

/** 응답 나눔이 도착하면 목회자에게 알린다 (교인 전체 발송이 아니다) */
export const notifyPrayerAnswer = onDocumentUpdated(
  { document: 'prayerRequests/{id}', memory: '256MiB', timeoutSeconds: 60, retry: false },
  async (event) => {
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();
    if (!before || !after) return;
    if (before.answer || !after.answer) return;

    const db = getFirestore();
    const pastorsSnap = await db.collection('admins').where('role', '==', 'pastor').get();
    const emails = pastorsSnap.docs
      .map((d) => String(d.data().email || d.id).toLowerCase())
      .slice(0, 30);
    if (emails.length === 0) return;
    const tokensSnap = await db.collection('pushTokens').where('email', 'in', emails).get();
    const tokens = tokensSnap.docs.map((d) => d.id);
    if (tokens.length === 0) return;

    const name = String(after.name || '').trim();
    const res = await getMessaging().sendEachForMulticast({
      tokens,
      notification: {
        title: '🌱 기도 응답 나눔',
        body: name ? `${name}님이 응답 소식을 전해왔습니다.` : '응답 소식이 도착했습니다.',
      },
      webpush: {
        notification: { icon: '/icon-192.png', tag: `pray-answer-${event.params.id}` },
        fcmOptions: { link: 'https://app.tvpc.church/pray-inbox' },
      },
    });
    console.log(`응답 나눔 알림: 목회자 기기 ${tokens.length}대 중 ${res.successCount}대 발송`);
  },
);

/**
 * 정교인이 되시면 본인에게 알린다.
 *
 * 전에는 손님으로 받아 두었다가 교회에 나오기 시작해 정교인으로 올려
 * 드려도, 또 가입 신청이 승인되어도 본인은 모르셨다 — 교우 앨범을 다시
 * 열어 보셔야 열린 걸 아셨다. 그래서 상태가 approved로 바뀌는 순간
 * 그분 기기로만 알림을 보낸다.
 *
 * 내릴 때(손님으로·해제)는 알리지 않는다. 기분 상하실 일을 알림으로
 * 받으실 필요는 없고, 앨범을 열어 보시면 안내가 나온다.
 *
 * 그분 기기를 찾는 길은 pushTokens.email 하나다. 알림을 켤 때 로그인
 * 상태였으면 이메일이 함께 적히고, 나중에 로그인하셔도 교인 정보가
 * 확인되는 순간 채워 넣는다(src/data/member.ts → syncPushTokenIdentity).
 */
export const notifyMemberApproved = onDocumentUpdated(
  { document: 'members/{uid}', memory: '256MiB', timeoutSeconds: 60, retry: false },
  async (event) => {
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();
    if (!before || !after) return;
    // 올라가는 순간에만 — 이미 정교인이던 분의 이름 수정 등에는 반응하지 않는다.
    // (아래에서 문서에 발송 기록을 남기면 이 함수가 한 번 더 돌지만, 그때는
    //  before도 approved이므로 여기서 멈춘다)
    if (before.status === 'approved' || after.status !== 'approved') return;

    const db = getFirestore();
    const email = String(after.email || '').trim().toLowerCase();
    const name = String(after.name || '').trim();
    const uid = event.params.uid;
    if (!email) {
      console.log(`${uid}: 이메일이 없어 승인 알림을 건너뜁니다.`);
      return;
    }

    const tokensSnap = await db.collection('pushTokens').where('email', '==', email).get();
    const tokens = tokensSnap.docs.map((d) => d.id);
    if (tokens.length === 0) {
      // 알림을 아직 안 켜신 분 — 보낼 곳이 없다. 사역자 화면에서 확인할 수
      // 있게 기록은 남긴다(왜 못 갔는지 나중에 알 수 있도록).
      console.log(`${name || uid}: 알림을 켠 기기가 없어 승인 알림을 보내지 못했습니다.`);
      await event.data.after.ref
        .update({ approvedNotifiedAt: Date.now(), approvedNotifiedCount: 0 })
        .catch(() => {});
      return;
    }

    const title =
      before.status === 'guest'
        ? '🎉 등록 교인이 되셨습니다'
        : before.status === 'revoked'
          ? '🎉 다시 이용하실 수 있습니다'
          : '🎉 가입이 승인되었습니다';

    const res = await getMessaging().sendEachForMulticast({
      tokens,
      notification: {
        title,
        body: `${name ? `${name}님, ` : ''}이제 교우 앨범과 기도요청을 쓰실 수 있습니다.`,
      },
      webpush: {
        notification: { icon: '/icon-192.png', tag: `member-approved-${uid}` },
        // 누르면 교우 앨범이 바로 열린다 — 열렸다는 걸 눈으로 보시게
        fcmOptions: { link: 'https://app.tvpc.church/album' },
      },
    });

    // 무효 토큰 정리 — 기기를 바꾸거나 알림을 끈 뒤 남은 등록
    for (let i = 0; i < res.responses.length; i++) {
      const code = res.responses[i].error?.code || '';
      if (
        code.includes('registration-token-not-registered') ||
        code.includes('invalid-argument')
      ) {
        await db.doc(`pushTokens/${tokens[i]}`).delete().catch(() => {});
      }
    }

    await event.data.after.ref
      .update({ approvedNotifiedAt: Date.now(), approvedNotifiedCount: res.successCount })
      .catch(() => {});
    console.log(
      `승인 알림(${before.status}→approved) ${name || uid}: 기기 ${tokens.length}대 중 ${res.successCount}대 발송`,
    );
  },
);

/**
 * "오늘의 말씀" + "감사일기" 예약 발송 — 태평양 시각 08:00/12:30/19:00
 * 정각에 맞춰 보낸다.
 *
 * 원래 깃허브 Actions 예약 실행(scripts/send-scheduled-push.mjs)이
 * 맡았었는데, 깃허브의 예약 실행은 공용 대기열이라 몇 시간씩 밀리는
 * 일이 있다(2026-08-27 실측 — 오전 8시 알림이 오후 3시에야 도착,
 * 12:30 알림은 6시간 가까이 밀림). Cloud Scheduler는 구글이 직접
 * 관리하는 전용 크론이라 정각에 훨씬 안정적으로 실행되므로, 알림
 * 시각의 정확도가 중요한 이 기능만 여기로 옮겼다.
 */
async function sendScheduledPush(targetTime) {
  const db = getFirestore();
  const messaging = getMessaging();
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  // 주일엔 예배에서 말씀을 이미 듣기 때문에 "오늘의 말씀" 알림은 건너뛴다
  // (감사일기는 그대로 보낸다).
  const isSunday =
    new Date().toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short' }) ===
    'Sun';

  async function sendTopic({ topic, defaultTime, timeField, build }) {
    const tokensSnap = await db
      .collection('pushTokens')
      .where('topics', 'array-contains', topic)
      .get();
    const targets = tokensSnap.docs.filter((d) => (d.get(timeField) ?? defaultTime) === targetTime);
    console.log(`[${topic}] ${targetTime} 타임 대상 ${targets.length}대 (전체 ${tokensSnap.size}대 중)`);
    if (targets.length === 0) return;

    const content = await build();
    if (!content) {
      console.log(`[${topic}] 오늘 보낼 내용이 없어 건너뜁니다.`);
      return;
    }
    const { title, body, link, tag } = content;

    const tokens = targets.map((d) => d.id);
    let sent = 0;
    let removed = 0;
    for (let i = 0; i < tokens.length; i += 500) {
      const chunk = tokens.slice(i, i + 500);
      const res = await messaging.sendEachForMulticast({
        tokens: chunk,
        notification: { title, body },
        webpush: {
          notification: { icon: '/icon-192.png', tag },
          fcmOptions: { link },
        },
      });
      for (let j = 0; j < res.responses.length; j++) {
        const r = res.responses[j];
        if (r.success) {
          sent++;
        } else {
          const code = r.error?.code || '';
          if (
            code.includes('registration-token-not-registered') ||
            code.includes('invalid-argument')
          ) {
            await db.doc(`pushTokens/${chunk[j]}`).delete().catch(() => {});
            removed++;
          } else {
            console.log(`  ! [${topic}] 발송 실패(${code})`);
          }
        }
      }
    }
    console.log(`[${topic}] 완료: ${sent}대 발송, 무효 토큰 ${removed}개 정리`);
  }

  await sendTopic({
    topic: 'verse',
    defaultTime: '08:00',
    timeField: 'verseTime',
    build: async () => {
      if (isSunday) return null;
      const snap = await db.doc(`verses/${today}`).get();
      if (!snap.exists) return null;
      const verse = snap.data();
      return {
        title: `오늘의 말씀 · ${verse.reference}`,
        body: String(verse.heroText || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 160),
        link: 'https://app.tvpc.church/word',
        tag: `verse-${today}`,
      };
    },
  });

  await sendTopic({
    topic: 'gratitude',
    defaultTime: '19:00',
    timeField: 'gratitudeTime',
    build: async () => ({
      title: '감사일기',
      body: '오늘도 하나님의 은혜 안에 지내셨나요? 작은 것 하나라도 적어보세요.',
      link: 'https://app.tvpc.church/gratitude',
      tag: `gratitude-${today}`,
    }),
  });
}

const SCHEDULED_PUSH_OPTS = {
  timeZone: 'America/Los_Angeles',
  memory: '256MiB',
  timeoutSeconds: 300,
  retry: false,
};

/**
 * 설교 녹음 보관 정리 — 무료 용량 안에서만 쌓이도록 지킨다.
 *
 * 새벽설교 한 편이 14MB쯤이라 1년에 300MB 정도다. 무료 5GB면 십수 년치가
 * 들어가므로 평소에는 아무것도 지우지 않는다. 다만 언젠가 한도에 닿으면
 * 요금이 붙기 시작하므로, 그 전에 오래된 것부터 덜어낸다.
 *
 * 지울 때는 파일만 지우지 않고 그날 verses 문서의 설교 주소도 함께 비운다 —
 * 안 그러면 "설교 듣기"가 깨진 링크로 남는다(주소가 비면 앱은 다시
 * "준비 중"으로 안내한다).
 */
const SERMON_AUDIO_KEEP_BYTES = 4 * 1024 * 1024 * 1024; // 무료 5GB에 여유를 둔 4GB

export const pruneSermonAudio = onSchedule(
  { schedule: '0 4 * * 1', ...SCHEDULED_PUSH_OPTS },
  async () => {
    const bucket = getStorage().bucket();
    const [files] = await bucket.getFiles({ prefix: 'sermonAudio/' });
    const items = files
      .map((f) => ({
        file: f,
        size: Number(f.metadata?.size ?? 0),
        // 파일 이름이 "sermonAudio/2026-09-10-1757…webm"이라 앞부분이 그날 날짜다
        date: (f.name.match(/sermonAudio\/(\d{4}-\d{2}-\d{2})/) ?? [])[1] ?? '',
        created: f.metadata?.timeCreated ?? '',
      }))
      .sort((a, b) => (a.created < b.created ? -1 : 1)); // 오래된 것부터

    let total = items.reduce((n, it) => n + it.size, 0);
    const mb = (n) => Math.round(n / 1048576);
    console.log(`설교 녹음 ${items.length}개, ${mb(total)}MB (한도 ${mb(SERMON_AUDIO_KEEP_BYTES)}MB)`);
    if (total <= SERMON_AUDIO_KEEP_BYTES) return;

    const db = getFirestore();
    let removed = 0;
    for (const it of items) {
      if (total <= SERMON_AUDIO_KEEP_BYTES) break;
      try {
        await it.file.delete();
        total -= it.size;
        removed++;
        if (it.date) {
          await db
            .doc(`verses/${it.date}`)
            .set({ sermonAudioUrl: null }, { merge: true })
            .catch(() => {});
        }
        console.log(`  - 지움: ${it.file.name} (${mb(it.size)}MB)`);
      } catch (e) {
        console.log(`  ! 못 지움: ${it.file.name} — ${e.message}`);
      }
    }
    console.log(`정리 완료: ${removed}개 지움, 남은 용량 ${mb(total)}MB`);
  },
);

export const pushScheduled0800 = onSchedule(
  { schedule: '0 8 * * *', ...SCHEDULED_PUSH_OPTS },
  () => sendScheduledPush('08:00'),
);

export const pushScheduled1230 = onSchedule(
  { schedule: '30 12 * * *', ...SCHEDULED_PUSH_OPTS },
  () => sendScheduledPush('12:30'),
);

export const pushScheduled1900 = onSchedule(
  { schedule: '0 19 * * *', ...SCHEDULED_PUSH_OPTS },
  () => sendScheduledPush('19:00'),
);

/**
 * 성경(개역개정판) 저작권 사용허가 갱신 알림 — 관리자로 로그인한 기기에
 * 재신청을 알린다.
 *
 * 대한성서공회 사용허가 공문(대성공 : 저2026-042)에 따르면 이번 허가
 * 기간은 2026-08-01~2027-07-31(1년)이고, 만료 한 달 전까지는 재신청서를
 * 내야 한다. 앞으로도 같은 주기(1년, 8월 시작)로 갱신될 걸로 보고 매년
 * 6월 30일에 알리도록 했다 — 다음 허가 기간이 달라지면 이 날짜를
 * 다시 조정하면 된다.
 */
export const remindBibleLicense = onSchedule(
  {
    schedule: '0 9 30 6 *',
    timeZone: 'America/Los_Angeles',
    memory: '256MiB',
    timeoutSeconds: 120,
    retry: false,
  },
  async () => {
    const db = getFirestore();
    const adminsSnap = await db.collection('admins').get();
    const emails = adminsSnap.docs
      .map((d) => String(d.data().email || d.id).toLowerCase())
      .slice(0, 30);
    if (emails.length === 0) {
      console.log('관리자 계정이 없어 건너뜁니다.');
      return;
    }
    const tokensSnap = await db.collection('pushTokens').where('email', 'in', emails).get();
    const tokens = tokensSnap.docs.map((d) => d.id);
    if (tokens.length === 0) {
      console.log('관리자 로그인 기기에 알림 등록이 없어 건너뜁니다.');
      return;
    }
    const res = await getMessaging().sendEachForMulticast({
      tokens,
      notification: {
        title: '📖 성경 저작권 사용허가 갱신',
        body: '대한성서공회 개역개정판 사용허가 만료(7/31)가 한 달 남았습니다. 재신청서를 제출해주세요.',
      },
      webpush: {
        notification: { icon: '/icon-192.png', tag: 'bible-license-reminder' },
        fcmOptions: { link: 'https://app.tvpc.church/admin' },
      },
    });
    console.log(`성경 저작권 갱신 알림: 관리자 기기 ${tokens.length}대 중 ${res.successCount}대 발송`);
  },
);

/**
 * 주보 동기화(sync-bulletin.yml) 예약 실행 트리거 — 실제 동기화 로직
 * (playwright 로그인, poppler PDF 렌더링)은 그대로 깃허브 Actions에
 * 두고, 이 함수는 "지금 실행해" 신호만 깃허브 API로 보낸다.
 *
 * 깃허브 자체 예약 실행(cron)은 공용 대기열이라 통째로 씹히는 날이
 * 있었다(2026-08-30 실측 — 새벽부터 한 번도 안 돎). Cloud Scheduler는
 * 구글이 직접 관리해 훨씬 안정적이므로, "버튼을 눌러주는 역할"만
 * 여기로 옮겼다 — workflow_dispatch는 사람이 수동 실행할 때와 똑같이
 * 항상 잘 작동했기 때문에, 그 경로를 정확한 시각에 대신 눌러주는
 * 것만으로 충분하다.
 *
 * GITHUB_PAT 시크릿 필요 — 저장소 Actions 쓰기 권한이 있는 깃허브
 * personal access token(fine-grained, Actions: Read and write).
 *   firebase functions:secrets:set GITHUB_PAT --project tvpc-40043
 */
const githubPat = defineSecret('GITHUB_PAT');
const BULLETIN_REPO = 'terrysf-web/tvpc-app';
const BULLETIN_BRANCH = 'claude/react-native-firebase-app-e0vg1r';

/**
 * 예약 실행이 살아 있는지 Firestore에 남긴다 — syncStatus/scheduler.
 *
 * 2026-12-13 주일에 주보가 안 올라왔다. 예약 호출이 한 번도 없었는데,
 * 함수가 조용히 실패한 건지 Cloud Scheduler 자체가 안 돈 건지 알 길이
 * 없었다(기록이 구글 클라우드 안에만 남는다). 그 둘을 가릴 수 있게
 * 돌 때마다 흔적을 남긴다 — 관리자 화면에서 바로 보인다.
 */
async function markScheduler(fields) {
  try {
    await getFirestore()
      .doc('syncStatus/scheduler')
      .set({ ...fields, at: FieldValue.serverTimestamp() }, { merge: true });
  } catch (e) {
    console.log(`예약 실행 기록 실패(무해): ${e.message}`);
  }
}

/**
 * 깃허브 토큰이 아직 살아 있는지 본다(한 시간에 한 번).
 * 토큰은 보통 90일이면 만료되는데, 만료되면 예약 호출이 전부 조용히
 * 실패하고 주보가 안 올라온다 — 그때 가서 사람이 찾아내는 대신 미리 안다.
 */
async function checkGithubToken() {
  const db = getFirestore();
  const snap = await db.doc('syncStatus/scheduler').get();
  const last = snap.get('tokenCheckedAt')?.toMillis?.() ?? 0;
  if (Date.now() - last < 60 * 60 * 1000) return;
  let ok = false;
  let why = '';
  try {
    const res = await fetch(`https://api.github.com/repos/${BULLETIN_REPO}`, {
      headers: {
        Authorization: `Bearer ${githubPat.value()}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'tvpc-app-cloud-scheduler',
      },
    });
    ok = res.ok;
    if (!ok) why = `HTTP ${res.status}`;
  } catch (e) {
    why = e.message;
  }
  await db
    .doc('syncStatus/scheduler')
    .set(
      {
        tokenOk: ok,
        tokenError: ok ? null : why,
        tokenCheckedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    )
    .catch(() => {});
  console.log(ok ? '깃허브 토큰 확인: 정상' : `깃허브 토큰 확인: 실패 — ${why}`);
}

/** 깃허브 워크플로 "지금 실행해" 신호 보내기 */
async function dispatchWorkflow(file, label) {
  const res = await fetch(
    `https://api.github.com/repos/${BULLETIN_REPO}/actions/workflows/${file}/dispatches`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${githubPat.value()}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'tvpc-app-cloud-scheduler',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ref: BULLETIN_BRANCH }),
    },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    await markScheduler({ lastError: `${label}: HTTP ${res.status} ${text}`.slice(0, 300) });
    throw new Error(`깃허브 워크플로 트리거 실패(${label}): HTTP ${res.status} ${text}`);
  }
  await markScheduler({ lastDispatch: label, lastError: null });
  console.log(`${label} 워크플로 트리거 성공`);
}

async function triggerBulletinSync() {
  await dispatchWorkflow('sync-bulletin.yml', '주보 동기화');
}

const BULLETIN_TRIGGER_OPTS = {
  timeZone: 'America/Los_Angeles',
  // 128MiB에서는 컨테이너가 제때 못 뜨는 일이 있다 — 2026-12-13 배포에서
  // 같은 설정의 함수 셋 중 둘이 "Container Healthcheck failed"로 넘어갔다.
  // 잠깐 돌고 마는 함수라 조금 올려도 비용 차이가 없다.
  memory: '256MiB',
  timeoutSeconds: 30,
  retry: false,
  secrets: [githubPat],
};

// 토요일 오후 5시 ~ 밤 11시(태평양) — 자정을 넘어가는 구간은 별도 함수로 분리
export const triggerBulletinSyncSat = onSchedule(
  { schedule: '0 17-23 * * 6', ...BULLETIN_TRIGGER_OPTS },
  triggerBulletinSync,
);

// 일요일 밤 12시 ~ 오후 2시(태평양)
export const triggerBulletinSyncSun = onSchedule(
  { schedule: '0 0-14 * * 0', ...BULLETIN_TRIGGER_OPTS },
  triggerBulletinSync,
);

/**
 * 긴급 알림 예비 발송 — 5분마다 "보내지 못하고 남은 알림"이 있는지 보고,
 * 있을 때만 발송 워크플로를 깨운다.
 *
 * 평소에는 관리자가 알림을 등록하는 순간 sendEmergencyAlert(아래)가 바로
 * 보내고, 앱도 워크플로를 깨운다. 이건 그 두 길이 다 막혔을 때를 위한
 * 마지막 그물이다.
 *
 * 예전에는 깃허브 자체 예약(5분 cron)이 이 역할을 했는데, 공용 대기열이라
 * 실제로는 6~10시간에 한 번씩밖에 돌지 않았다(2026-10-12 실측). 예비책이
 * 반나절에 한 번이면 그물 구실을 못 한다. Cloud Scheduler는 구글이 직접
 * 관리해 시각이 정확하다.
 *
 * 남은 알림이 없으면 아무것도 깨우지 않는다 — 5분마다 워크플로를 돌리면
 * 하루 288번 헛돌고, 한 번 실패할 때마다 사역자에게 메일이 간다.
 */
export const triggerSendAlert = onSchedule(
  { schedule: '*/5 * * * *', ...BULLETIN_TRIGGER_OPTS },
  async () => {
    // 5분마다 도는 함수라, 예약 실행이 살아 있는지 여기서 확인해 둔다
    await markScheduler({ heartbeat: 'triggerSendAlert' });
    await checkGithubToken().catch((e) => console.log(`토큰 확인 실패(무해): ${e.message}`));
    const stuck = await getFirestore()
      .collection('alerts')
      .where('status', 'in', ['pending', 'sending'])
      .limit(1)
      .get();
    if (stuck.empty) return; // 보낼 것이 없으면 조용히 끝낸다
    console.log(`보내지 못한 긴급 알림이 남아 있어 예비 발송을 깨웁니다.`);
    await dispatchWorkflow('send-alert.yml', '긴급 알림 예비 발송');
  },
);

// ── 설교 녹음 손보기 + 유튜브에 올릴 영상 만들기 ──────────────────────
/**
 * 녹음이 올라오면 서버가 바로 두 가지를 한다.
 *
 * 하나, 소리를 바로잡는다 — 한 줄(모노)로 맞추고, 크기를 방송 기준
 * (-16 LUFS)에 맞춘다. 브라우저마다 녹음이 제각각이라(한쪽 귀에서만
 * 들리거나, 작게 담기거나) 올라온 뒤에 한 번 손봐야 확실하다. 실제로
 * 왼쪽에서만 들리는 일이 두 번 있었다 — 녹음하는 쪽만 고쳐서는 그 기기에
 * 새 판이 내려가기 전까지 또 같은 일이 생긴다.
 *
 * 둘, 그 소리에 배경 그림을 입혀 영상(mp4)으로 만들어 둔다. 유튜브는 소리만
 * 있는 파일을 받지 않아서, 목사님이 직접 올리실 수 있게 준비해 두는 것이다.
 *
 * 손본 파일은 이름 끝에 "-fix"가 붙는다. 그 파일이 다시 올라오면 소리는
 * 건드리지 않고 영상만 만든다(끝없이 되풀이되지 않게).
 */
const SERMON_AUDIO_OPTS = {
  memory: '1GiB',
  timeoutSeconds: 540,
  retry: false,
};

/** ffmpeg 한 번 돌리기 */
/**
 * 관리자(목회자 제외)에게 알림 — 고치는 건 관리자 몫이다.
 * 보내기가 실패해도 하던 일은 그대로 끝나야 하므로 절대 throw 하지 않는다.
 */
async function notifyAdminsFn({ title, body, tag }) {
  try {
    const db = getFirestore();
    const adminsSnap = await db.collection('admins').get();
    const emails = adminsSnap.docs
      .filter((d) => d.data().role !== 'pastor')
      .map((d) => String(d.data().email || d.id).toLowerCase())
      .slice(0, 30);
    if (emails.length === 0) return;
    const tokensSnap = await db.collection('pushTokens').where('email', 'in', emails).get();
    const tokens = tokensSnap.docs.map((d) => d.id);
    if (tokens.length === 0) return;
    const res = await getMessaging().sendEachForMulticast({
      tokens,
      notification: { title, body },
      webpush: {
        notification: { icon: '/icon-192.png', tag },
        fcmOptions: { link: 'https://app.tvpc.church/admin' },
      },
    });
    console.log(`관리자 알림(${tag}): 기기 ${tokens.length}대 중 ${res.successCount}대 발송`);
  } catch (e) {
    console.log(`관리자 알림 실패(무해): ${e.message}`);
  }
}

/**
 * 음성 길이(초) — 못 재면 null.
 * ffprobe는 따로 안 깔려 있어서, ffmpeg가 찍어 주는 "Duration: 00:36:12.34"를 읽는다.
 */
function mediaSeconds(file) {
  return new Promise((resolve) => {
    const p = spawn(ffmpegPath, ['-i', file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d.toString()));
    p.on('error', () => resolve(null));
    p.on('close', () => {
      const m = err.match(/Duration:\s*(\d+):(\d{2}):(\d{2})(?:\.(\d+))?/);
      if (!m) return resolve(null);
      const secs =
        Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(`0.${m[4] ?? 0}`);
      resolve(secs > 0 ? secs : null);
    });
  });
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => {
      err = (err + d.toString()).slice(-800);
    });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err || `ffmpeg ${code}`))));
  });
}

/** 앱이 쓰는 내려받기 주소(토큰 포함)로 올린다 */
async function uploadWithToken(bucket, localPath, destination, contentType) {
  const token = randomUUID();
  await bucket.upload(localPath, {
    destination,
    metadata: { contentType, metadata: { firebaseStorageDownloadTokens: token } },
  });
  return (
    `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/` +
    `${encodeURIComponent(destination)}?alt=media&token=${token}`
  );
}

/** 파일 이름에서 날짜·기본 이름 꺼내기 */
/**
 * 설교 녹음 손질 — 예배당에서 폰으로 담은 소리를 듣기 좋게 고른다.
 *
 * 왜 이렇게 잡았나(2026-10-07 실제 녹음 네 개를 재어 보고 정했다) —
 * 낮은 음(100~300Hz)은 넉넉한데 말이 또렷하게 들리는 대역(1~4kHz)이
 * 9~10dB 눌려 있었다. 그래서 "웅웅거리고 또렷하지 않다"고 하셨다.
 *
 *  · highpass 80   — 바닥에 깔리는 울림(발소리·에어컨)을 걷어낸다
 *  · 230Hz −3.5dB  — 웅웅거리는 대역을 살짝 덜어낸다
 *  · 2.8kHz +3.5dB — 말이 또렷하게 들리는 대역을 올린다
 *  · loudnorm      — 그러고 나서 전체 크기를 방송 기준(-16 LUFS)으로 맞춘다
 *
 * 재어 본 결과: 웅웅대는 음과 말소리의 차이가 9.9dB → 5.9dB로 좁아졌고
 * 목소리 바탕(300~1k)과 전체 크기는 그대로다(=작아지지 않는다).
 *
 * 같은 값을 scripts/check-sermon-tone.mjs(재어 보는 도구)와
 * scripts/fix-sermon-audio-mono.mjs(지난 녹음 손보기)에도 그대로 둔다.
 */
const SERMON_AUDIO_FIX =
  'highpass=f=80,' +
  'equalizer=f=230:t=q:w=1.0:g=-3.5,' +
  'equalizer=f=2800:t=q:w=1.0:g=3.5,' +
  'loudnorm=I=-16:TP=-1.5:LRA=11';

function sermonBase(name) {
  const file = name.replace(/^sermon(Audio|Cover)\//, '');
  const base = file.replace(/\.\w+$/, '').replace(/(-lvl|-mono|-fix)+$/, '');
  const date = (base.match(/^(\d{4}-\d{2}-\d{2})/) ?? [])[1] ?? '';
  return { base, date };
}

export const makeSermonVideo = onObjectFinalized(SERMON_AUDIO_OPTS, async (event) => {
  let name = event.data.name ?? '';
  const bucket = getStorage().bucket(event.data.bucket);

  // 표지만 새로 올라온 경우 — 지난 설교에 글씨를 넣어 영상을 다시 만들 때다.
  // 그 날짜의 녹음을 찾아 그 파일로 영상을 다시 만든다(소리는 손대지 않는다).
  if (name.startsWith('sermonCover/')) {
    const { base } = sermonBase(name);
    const [found] = await bucket.getFiles({ prefix: `sermonAudio/${base}` });
    const audio = found.find((f) => /\.(m4a|mp3)$/i.test(f.name));
    if (!audio) {
      console.log(`표지만 올라왔는데 그 날짜 녹음이 없습니다: ${name}`);
      return;
    }
    name = audio.name;
    console.log(`표지가 바뀌어 영상을 다시 만듭니다: ${name}`);
  } else if (!name.startsWith('sermonAudio/') || !/\.(m4a|mp3|webm|ogg)$/i.test(name)) {
    // 그 밖의 파일(우리가 만든 영상 등)에는 반응하지 않는다
    return;
  }

  const date = (name.match(/sermonAudio\/(\d{4}-\d{2}-\d{2})/) ?? [])[1];
  if (!date) return;

  const db = getFirestore();
  // 표지 때문에 다시 만드는 경우와 이미 손본 파일은 소리를 건드리지 않는다
  const already = /-fix\.\w+$/.test(name) || (event.data.name ?? '').startsWith('sermonCover/');
  const stamp = Date.now();
  const tmpIn = join(tmpdir(), `in-${stamp}${name.match(/\.\w+$/)?.[0] ?? '.m4a'}`);
  const tmpFixed = join(tmpdir(), `fix-${stamp}.m4a`);
  const tmpOut = join(tmpdir(), `out-${stamp}.mp4`);
  let bg = join(dirname(fileURLToPath(import.meta.url)), 'assets', 'sermon-bg.jpg');
  let audioForVideo = tmpIn;

  try {
    await bucket.file(name).download({ destination: tmpIn });

    // 1) 소리 바로잡기 — 한 줄로, 말소리가 또렷하게, 크기는 방송 기준으로
    if (!already) {
      await runFfmpeg([
        '-y', '-i', tmpIn,
        '-vn',
        '-ac', '1',
        '-af', SERMON_AUDIO_FIX,
        '-ar', '48000',
        '-c:a', 'aac', '-b:a', '128k',
        tmpFixed,
      ]);
      const fixedName = name.replace(/\.\w+$/, '') + '-fix.m4a';
      const url = await uploadWithToken(bucket, tmpFixed, fixedName, 'audio/mp4');
      await db.doc(`verses/${date}`).set({ sermonAudioUrl: url }, { merge: true });
      // 새벽설교는 보통 30~40분이다. 턱없이 짧으면 녹음이 끊긴 것이니 알린다 —
      // 2026-12-04에 6초짜리가 그대로 올라가 교인들에게 나갔다.
      const secs = await mediaSeconds(tmpFixed);
      if (secs !== null && secs < 5 * 60) {
        const mm = Math.floor(secs / 60);
        const ss = Math.round(secs % 60);
        console.log(`설교 녹음이 짧습니다: ${date} ${mm}분 ${ss}초`);
        await notifyAdminsFn({
          title: '설교 녹음이 너무 짧습니다',
          body: `${date} 설교 녹음이 ${mm > 0 ? `${mm}분 ` : ''}${ss}초밖에 안 됩니다. 녹음이 끊겼는지 확인해 주세요.`,
          tag: 'short-sermon-audio',
        });
      }
      // 손본 파일로 옮겨 붙인 뒤에 원본을 지운다 — 중간에 멈춰도 듣던 주소가 산다
      await bucket.file(name).delete().catch(() => {});
      audioForVideo = tmpFixed;
      console.log(`설교 녹음 손봄: ${fixedName}`);
    }

    // 앱이 함께 올려 둔 표지가 있으면 그걸 쓴다 — 본문·날짜·교회 로고가
    // 들어간 그림이다(한글 글씨는 앱에서 그려야 글꼴이 제대로 나온다).
    // 없으면 함께 넣어 둔 기본 그림으로 만든다.
    const { base } = sermonBase(name);
    const coverFile = bucket.file(`sermonCover/${base}.jpg`);
    if ((await coverFile.exists())[0]) {
      const tmpCover = join(tmpdir(), `cover-${stamp}.jpg`);
      await coverFile.download({ destination: tmpCover });
      bg = tmpCover;
      console.log(`표지 사용: sermonCover/${base}.jpg`);
    }

    // 2) 유튜브에 올리실 영상 만들기 — 표지 그림 + 손본 소리
    await runFfmpeg([
      '-y',
      '-loop', '1',
      '-i', bg,
      '-i', audioForVideo,
      '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,format=yuv420p',
      '-r', '2', // 멈춘 그림이라 1초에 2장이면 충분하다(용량이 거의 안 는다)
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-tune', 'stillimage',
      '-shortest',
      '-c:a', 'copy',
      '-movflags', '+faststart',
      tmpOut,
    ]);
    const outName = name
      .replace(/^sermonAudio\//, 'sermonVideo/')
      .replace(/(-fix)?\.\w+$/, '.mp4');
    const videoUrl = await uploadWithToken(bucket, tmpOut, outName, 'video/mp4');
    await db.doc(`verses/${date}`).set({ sermonVideoUrl: videoUrl }, { merge: true });
    console.log(`설교 영상 준비 완료: ${outName}`);
  } catch (e) {
    console.error(`설교 녹음 손보기 실패(${name}): ${e?.message ?? e}`);
  } finally {
    for (const f of [tmpIn, tmpFixed, tmpOut, join(tmpdir(), `cover-${stamp}.jpg`)]) {
      try {
        unlinkSync(f);
      } catch {
        /* 없으면 그만 */
      }
    }
  }
});
