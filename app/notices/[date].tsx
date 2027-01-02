import { Redirect } from 'expo-router';
import React from 'react';

/**
 * 예전에는 그 주 주보에서 뽑은 "교회 소식"을 번호 매긴 목록으로 보여 줬다.
 * 이제 주보는 PDF 그림 그대로만 보여 주고 글자를 읽지 않으므로, 이 화면에는
 * 아무것도 들어오지 않아 늘 "불러올 소식이 없습니다"만 떴다.
 *
 * 교회 소식은 교회 홈페이지 게시판에서 받아 소식 탭에 낸다. 예전 주소로
 * 들어오면 주보로 보낸다(그 주 종이 주보에 소식이 실려 있다).
 */
export default function NoticesScreen() {
  return <Redirect href="/bulletin" />;
}
