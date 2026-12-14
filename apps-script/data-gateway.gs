/**
 * 델리하임 통합대시보드 — 데이터 게이트웨이 (Google Apps Script 웹 앱)
 *
 * 하는 일
 *  1) 비밀번호 확인을 브라우저가 아니라 이 서버에서 합니다. (비밀번호는 코드가 아니라 '스크립트 속성'에 보관)
 *  2) 구글 시트를 '나(소유자)' 권한으로 읽어 대시보드에 전달합니다.
 *     → 시트 공유를 "제한됨"으로 바꿔도 대시보드는 계속 동작하고, 시트 주소를 알아도 남은 못 봅니다.
 *  3) 판(경영자용/일반용)별로 읽을 수 있는 탭을 서버에서 막습니다. 일반용은 STAFF_ALLOW에 있는 탭만.
 *
 * 설정 (스크립트 편집기 왼쪽 ⚙ 프로젝트 설정 → 스크립트 속성)
 *  PW_ADMIN   경영자용 비밀번호 (8자 이상 권장)
 *  PW_STAFF   일반용 비밀번호 (8자 이상 권장, PW_ADMIN과 다르게)
 *  NOTIFY_TO  (선택) 접속 알림을 받을 메일 주소. 비우면 알림 없음
 *  ※ SECRET(토큰 서명 키)은 처음 실행 때 자동으로 만들어집니다. 모두 강제 로그아웃시키려면 SECRET을 지우세요.
 *
 * 배포: 배포 → 새 배포 → 유형 '웹 앱' → 실행 사용자 '나' / 액세스 권한 '모든 사용자' → 배포
 *       (처음 한 번은 편집기에서 setup 함수를 실행해 권한을 허용하세요)
 */

var MAIN_ID  = '1FWnkrFd_QxzkNh8OTTYY2ow5SU5K2iMiq2c8pZh4dIk';  // 통합 데이터 시트
var SCHED_ID = '1sHPcHRMoTALkVqnFhTQyt01jRILvqH1HPjrh8ge0eLI';  // 공장 일정표 시트

/* 일반용이 읽을 수 있는 통합 데이터 시트의 탭 (이름 → gid). 여기 없는 탭은 일반용에서 거부됩니다.
   자재관리(거래처별입고내역·월별수불·주요원재료단가·원료육단가시계열·외부창고재고 등)는 일부러 뺐습니다. */
var STAFF_ALLOW = {
  '생산실적'     : '1582940459',
  '생산팀'       : '186649280',
  'mb5b'         : '1533661163',
  '원가분석 전월': '2094111708',
  '원가분석 당월': '116124131',
  '월별목표량'   : '2074035032'
};

var TOKEN_HOURS = 12;          // 로그인 유지 시간
var FAIL_LIMIT  = 15;          // 10분 동안 비밀번호 오류가 이만큼 쌓이면
var LOCK_MIN    = 15;          // 이 시간(분) 동안 로그인 잠금

/* ------------------------------------------------------------------ */
function doPost(e) {
  var req;
  try { req = JSON.parse(e.postData.contents); } catch (x) { return out_({ ok: false, err: 'bad', msg: '잘못된 요청' }); }
  try {
    if (req.a === 'login') return out_(login_(req));
    if (req.a === 'get')   return out_(get_(req));
    return out_({ ok: false, err: 'bad', msg: '알 수 없는 요청' });
  } catch (x) {
    return out_({ ok: false, err: 'server', msg: '서버 오류: ' + x.message });
  }
}
function doGet() { return out_({ ok: true, msg: 'DH dashboard gateway' }); }

/* ---------- 로그인 ---------- */
function login_(req) {
  var cache = CacheService.getScriptCache();
  if (cache.get('lock')) return { ok: false, err: 'locked', msg: '비밀번호 오류가 많아 잠시 잠겼습니다. ' + LOCK_MIN + '분 뒤 다시 시도하세요.' };
  var p = PropertiesService.getScriptProperties();
  var pwA = p.getProperty('PW_ADMIN'), pwS = p.getProperty('PW_STAFF');
  if (!pwA || !pwS) return { ok: false, err: 'setup', msg: '게이트웨이 비밀번호가 설정되지 않았습니다.' };
  var pw = String(req.pw || ''), ed = req.ed === 'staff' ? 'staff' : 'admin';
  var role = null;
  if (ed === 'admin' && safeEq_(pw, pwA)) role = 'admin';
  if (ed === 'staff' && (safeEq_(pw, pwS) || safeEq_(pw, pwA))) role = 'staff';   // 일반용 주소는 항상 일반용 권한
  if (!role) {
    var n = +(cache.get('fails') || 0) + 1;
    cache.put('fails', String(n), 600);
    if (n >= FAIL_LIMIT) { cache.put('lock', '1', LOCK_MIN * 60); cache.remove('fails'); }
    Utilities.sleep(800);
    return { ok: false, err: 'pw', msg: '비밀번호가 올바르지 않습니다.' };
  }
  var exp = Date.now() + TOKEN_HOURS * 3600 * 1000;
  var body = role + '.' + exp;
  notify_(role);
  return { ok: true, role: role, exp: exp, token: body + '.' + sign_(body) };
}

/* ---------- 시트 읽기 ---------- */
function get_(req) {
  var role = verify_(req.t);
  if (!role) return { ok: false, err: 'auth', msg: '로그인이 필요합니다.' };

  var m = String(req.u || '').match(/^https:\/\/docs\.google\.com\/spreadsheets\/d\/([\w-]+)\/(gviz\/tq|export)\?(.*)$/);
  if (!m) return { ok: false, err: 'deny', msg: '허용되지 않은 주소' };
  var id = m[1], kind = m[2], q = parseQuery_(m[3]);
  if (id !== MAIN_ID && id !== SCHED_ID) return { ok: false, err: 'deny', msg: '허용되지 않은 시트' };

  // 서버가 주소를 다시 만들어서 필요한 항목만 전달 (임의 질의 차단)
  var url, binary = false;
  if (kind === 'gviz/tq') {
    var sheet = q.sheet || '';
    if (!sheet) return { ok: false, err: 'deny', msg: '탭 이름 없음' };
    if (!allowed_(role, id, sheet, null)) return { ok: false, err: 'deny', msg: '이 판에서는 볼 수 없는 탭입니다.' };
    url = 'https://docs.google.com/spreadsheets/d/' + id + '/gviz/tq?tqx=out:csv&headers=1&sheet=' + encodeURIComponent(sheet);
  } else {
    var fmt = q.format || 'csv';
    if (fmt === 'xlsx') {
      if (id !== SCHED_ID) return { ok: false, err: 'deny', msg: '통째 내려받기는 일정표만 허용' };   // 데이터 시트 전체 유출 방지
      url = 'https://docs.google.com/spreadsheets/d/' + id + '/export?format=xlsx';
      binary = true;
    } else if (fmt === 'csv') {
      var gid = String(q.gid || '');
      if (!/^\d+$/.test(gid)) return { ok: false, err: 'deny', msg: 'gid 없음' };
      if (!allowed_(role, id, null, gid)) return { ok: false, err: 'deny', msg: '이 판에서는 볼 수 없는 탭입니다.' };
      url = 'https://docs.google.com/spreadsheets/d/' + id + '/export?format=csv&gid=' + gid;
    } else return { ok: false, err: 'deny', msg: '허용되지 않은 형식' };
  }

  var res = UrlFetchApp.fetch(url, {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true, followRedirects: true
  });
  if (res.getResponseCode() !== 200) return { ok: false, err: 'fetch', msg: '시트 응답 ' + res.getResponseCode() };
  if (binary) return { ok: true, b64: Utilities.base64Encode(res.getContent()) };
  return { ok: true, text: res.getContentText('UTF-8') };
}

function allowed_(role, id, sheetName, gid) {
  if (role === 'admin') return true;
  if (id === SCHED_ID) return true;                       // 일정표는 모두 공개
  if (sheetName != null) return STAFF_ALLOW.hasOwnProperty(sheetName);
  for (var k in STAFF_ALLOW) if (STAFF_ALLOW[k] === gid) return true;
  return false;
}

/* ---------- 토큰 ---------- */
function secret_() {
  var p = PropertiesService.getScriptProperties();
  var s = p.getProperty('SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); p.setProperty('SECRET', s); }
  return s;
}
function sign_(body) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(body, secret_())).replace(/=+$/, '');
}
function verify_(tok) {
  var parts = String(tok || '').split('.');
  if (parts.length !== 3) return null;
  var body = parts[0] + '.' + parts[1];
  if (!safeEq_(parts[2], sign_(body))) return null;
  if (Date.now() > +parts[1]) return null;
  return (parts[0] === 'admin' || parts[0] === 'staff') ? parts[0] : null;
}

/* ---------- 도우미 ---------- */
function safeEq_(a, b) {
  a = String(a); b = String(b);
  var d = a.length ^ b.length;
  for (var i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
function parseQuery_(s) {
  var o = {};
  String(s || '').split('&').forEach(function (kv) {
    if (!kv) return;
    var i = kv.indexOf('='), k = i < 0 ? kv : kv.slice(0, i), v = i < 0 ? '' : kv.slice(i + 1);
    try { o[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (x) {}
  });
  return o;
}
function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
function notify_(role) {
  try {
    var to = PropertiesService.getScriptProperties().getProperty('NOTIFY_TO');
    if (!to) return;
    var when = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm');
    MailApp.sendEmail(to, '[통합대시보드] ' + (role === 'admin' ? '경영자용' : '일반용') + ' 접속 ' + when,
      when + ' 에 ' + (role === 'admin' ? '경영자용' : '일반용') + ' 대시보드에 로그인했습니다.');
  } catch (x) {}
}

/* 처음 한 번 편집기에서 실행 → 권한 허용 + 두 시트를 읽을 수 있는지 확인 */
function setup() {
  secret_();
  var a = SpreadsheetApp.openById(MAIN_ID).getName();
  var b = SpreadsheetApp.openById(SCHED_ID).getName();
  DriveApp.getFileById(MAIN_ID);   // 내보내기(export)에 필요한 드라이브 읽기 권한 요청용
  var r = UrlFetchApp.fetch('https://docs.google.com/spreadsheets/d/' + MAIN_ID + '/gviz/tq?tqx=out:csv&sheet=' +
    encodeURIComponent('생산실적'), { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
  var p = PropertiesService.getScriptProperties();
  Logger.log('데이터 시트: ' + a + ' / 일정표: ' + b + ' / 시트 읽기 응답: ' + r.getResponseCode() +
    ' / PW_ADMIN ' + (p.getProperty('PW_ADMIN') ? '설정됨' : '없음') + ' / PW_STAFF ' + (p.getProperty('PW_STAFF') ? '설정됨' : '없음'));
}
