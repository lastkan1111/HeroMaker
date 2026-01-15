/* ui.js (SILENT STABLE)
   - 안정화 목적: 문법 에러로 전체 로딩이 막히는 상황 방지
   - 화면에 어떤 UI도 추가로 띄우지 않습니다. (로그/채팅창 없음)
   - net.js가 발생시키는 net_chat_msg 이벤트는 필요시 외부에서 처리할 수 있게 훅만 유지합니다.
*/
(() => {
  'use strict';

  // Optional hook: you can assign window.__UI.onChat = (msg)=>{} to handle chat messages
  window.__UI = window.__UI || {};
  window.__UI.onChat = window.__UI.onChat || null;

  window.addEventListener('net_chat_msg', (e) => {
    try{
      if (typeof window.__UI.onChat === 'function') window.__UI.onChat(e.detail);
    }catch(_){}
  });

  // No DOM injection. No overlays. Nothing else.
})();
