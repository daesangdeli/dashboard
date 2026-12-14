/**
 * 통합대시보드 — 데이터 게이트웨이 (Google Apps Script 웹 앱)
 *
 * 하는 일
 *  1) 로그인 확인을 브라우저가 아니라 이 서버에서 합니다.
 *     - 경영자용: 구글 계정 로그인 + 허용 계정 목록(ADMIN_EMAILS)  ※ CLIENT_ID가 비어 있으면 PW_ADMIN 비밀번호
 *     - 일반용  : 비밀번호(PW_STAFF)
 *  2) 구글 시트를 '나(소유자)' 권한으로 읽어 대시보드에 전달합니다.
 *     → 시트 공유를 "제한됨"으로 바꿔도 대시보드는 계속 동작하고, 시트 주소를 알아도 남은 못 봅니다.
 *  3) 판(경영자용/일반용)별로 읽을 수 있는 탭을 서버에서 막습니다. 일반용은 STAFF_ALLOW에 있는 탭만.
 *  4) 모든 로그인 시도를 '접속 기록' 시트에 남기고, LOG_VIEWERS 계정만 대시보드에서 볼 수 있습니다.
 *
 * 설정 (⚙ 프로젝트 설정 → 스크립트 속성)
 *  PW_STAFF     일반용 비밀번호
 *  PW_ADMIN     경영자용 비밀번호 (구글 로그인을 켜기 전까지만 사용)
 *  ADMIN_EMAILS 경영자용으로 들어올 수 있는 구글 계정, 쉼표로 구분 (비우면 이 스크립트 소유자만)
 *  LOG_VIEWERS  접속 기록을 볼 수 있는 구글 계정, 쉼표로 구분 (비우면 이 스크립트 소유자만)
 *  NOTIFY_TO    (선택) 로그인할 때마다 알림 메일을 받을 주소
 *  ※ SECRET(토큰 서명 키)·LOG_SHEET_ID(접속 기록 시트)는 자동으로 만들어집니다.
 *    SECRET을 지우면 모든 사람이 강제 로그아웃됩니다.
 */

var MAIN_ID   = '1FWnkrFd_QxzkNh8OTTYY2ow5SU5K2iMiq2c8pZh4dIk';  // 통합 데이터 시트
var SCHED_ID  = '1sHPcHRMoTALkVqnFhTQyt01jRILvqH1HPjrh8ge0eLI';  // 공장 일정표 시트
var CLIENT_ID = '628074578966-dlhaqqcgqo6idcescmtr4kc21u0h8pd6.apps.googleusercontent.com';   // 구글 로그인용 OAuth 클라이언트 ID (…apps.googleusercontent.com). 비어 있으면 경영자용도 비밀번호

/* 일반용이 읽을 수 있는 통합 데이터 시트의 탭 (이름 → gid). 여기 없는 탭은 일반용에서 거부됩니다.
   자재관리(거래처별입고내역·월별수불·주요원재료단가·원료육단가시계열·외부창고재고 등)와
   원가관리(mb5b·원가분석 전월/당월)는 일부러 뺐습니다. */
var STAFF_ALLOW = {
  '생산실적'     : '1582940459',
  '생산팀'       : '186649280',
  '월별목표량'   : '2074035032'
};

var TOKEN_HOURS = 12;          // 로그인 유지 시간
var FAIL_LIMIT  = 15;          // 10분 동안 로그인 실패가 이만큼 쌓이면
var LOCK_MIN    = 15;          // 이 시간(분) 동안 로그인 잠금

/* ------------------------------------------------------------------ */
function doPost(e) {
  var req;
  try { req = JSON.parse(e.postData.contents); } catch (x) { return out_({ ok: false, err: 'bad', msg: '잘못된 요청' }); }
  try {
    if (req.a === 'login') return out_(login_(req));
    if (req.a === 'get')   return out_(get_(req));
    if (req.a === 'log')   return out_(readLog_(req));
    return out_({ ok: false, err: 'bad', msg: '알 수 없는 요청' });
  } catch (x) {
    return out_({ ok: false, err: 'server', msg: '서버 오류: ' + x.message });
  }
}
function doGet() { return out_({ ok: true, msg: 'gateway' }); }

/* ---------- 로그인 ---------- */
function login_(req) {
  var cache = CacheService.getScriptCache();
  var ed = req.ed === 'staff' ? 'staff' : 'admin';
  var dev = String(req.dev || '').slice(0, 80), devId = String(req.did || '').slice(0, 16);
  if (cache.get('lock')) {
    log_(ed, '', '잠김(거부)', dev, devId);
    return { ok: false, err: 'locked', msg: '로그인 실패가 많아 잠시 잠겼습니다. ' + LOCK_MIN + '분 뒤 다시 시도하세요.' };
  }
  var p = PropertiesService.getScriptProperties();
  var role = null, who = '', why = '비밀번호 오류';

  if (ed === 'admin' && CLIENT_ID) {
    // 경영자용: 구글 로그인 토큰 확인 → 허용 계정인지
    var info = checkGoogle_(req.idt);
    if (!info) why = '구글 로그인 확인 실패';
    else {
      who = info.email;
      if (listProp_('ADMIN_EMAILS').indexOf(who) >= 0) role = 'admin';
      else why = '허용되지 않은 계정';
    }
  } else {
    var pwA = p.getProperty('PW_ADMIN'), pwS = p.getProperty('PW_STAFF');
    var pw = String(req.pw || '');
    if (ed === 'admin' && pwA && safeEq_(pw, pwA)) role = 'admin';
    if (ed === 'staff' && ((pwS && safeEq_(pw, pwS)) || (pwA && safeEq_(pw, pwA)))) role = 'staff';   // 일반용 주소는 항상 일반용 권한
  }

  if (!role) {
    var n = +(cache.get('fails') || 0) + 1;
    cache.put('fails', String(n), 600);
    if (n >= FAIL_LIMIT) { cache.put('lock', '1', LOCK_MIN * 60); cache.remove('fails'); }
    log_(ed, who, why, dev, devId);
    Utilities.sleep(800);
    var msg = why === '허용되지 않은 계정' ? '이 구글 계정(' + who + ')은 접속이 허용되지 않았습니다.'
            : why === '구글 로그인 확인 실패' ? '구글 로그인을 확인하지 못했습니다. 다시 시도해 주세요.'
            : '비밀번호가 올바르지 않습니다.';
    return { ok: false, err: 'pw', msg: msg };
  }
  log_(ed, who, '성공', dev, devId);
  notify_(role, who);
  var exp = Date.now() + TOKEN_HOURS * 3600 * 1000;
  var body = role + '.' + exp + '.' + Utilities.base64EncodeWebSafe(who, Utilities.Charset.UTF_8).replace(/=+$/, '');
  var canLog = role === 'admin' && !!who && listProp_('LOG_VIEWERS').indexOf(who) >= 0;
  return { ok: true, role: role, exp: exp, who: who, canLog: canLog, token: body + '.' + sign_(body) };
}

/* 구글 ID 토큰 검증 (Google tokeninfo) → {email} 또는 null */
function checkGoogle_(idt) {
  if (!idt) return null;
  var r = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idt), { muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) return null;
  var t = JSON.parse(r.getContentText());
  if (t.aud !== CLIENT_ID) return null;
  if (!/^(https:\/\/)?accounts\.google\.com$/.test(t.iss)) return null;
  if (String(t.email_verified) !== 'true') return null;
  if (+t.exp * 1000 < Date.now()) return null;
  return { email: String(t.email).toLowerCase() };
}

/* ---------- 시트 읽기 ---------- */
function get_(req) {
  var tk = verify_(req.t);
  if (!tk) return { ok: false, err: 'auth', msg: '로그인이 필요합니다.' };
  var role = tk.role;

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

/* ---------- 접속 기록 ---------- */
var LOG_HEAD = ['시각', '판', '구글 계정', '결과', '기기', '기기 ID'];
function logSheet_() {
  var p = PropertiesService.getScriptProperties();
  var id = p.getProperty('LOG_SHEET_ID'), ss = null;
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (x) { ss = null; } }
  if (!ss) {
    ss = SpreadsheetApp.create('통합대시보드 접속 기록');
    p.setProperty('LOG_SHEET_ID', ss.getId());
    var sh0 = ss.getSheets()[0];
    sh0.setName('기록');
    sh0.appendRow(LOG_HEAD);
    sh0.setFrozenRows(1);
  }
  return ss.getSheets()[0];
}
function log_(ed, who, result, dev, devId) {
  try {
    var when = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
    logSheet_().appendRow([when, ed === 'admin' ? '경영자용' : '일반용', who || '', result, dev || '', devId || '']);
  } catch (x) {}
}
function readLog_(req) {
  var tk = verify_(req.t);
  if (!tk) return { ok: false, err: 'auth', msg: '로그인이 필요합니다.' };
  if (tk.role !== 'admin' || !tk.who || listProp_('LOG_VIEWERS').indexOf(tk.who) < 0)
    return { ok: false, err: 'deny', msg: '접속 기록을 볼 권한이 없습니다.' };
  var sh = logSheet_(), n = sh.getLastRow() - 1;
  if (n <= 0) return { ok: true, rows: [] };
  var take = Math.min(n, Math.max(50, Math.min(+req.n || 1000, 3000)));
  var rows = sh.getRange(sh.getLastRow() - take + 1, 1, take, LOG_HEAD.length).getDisplayValues().reverse();
  return { ok: true, rows: rows, total: n };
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
  if (parts.length !== 4) return null;
  var body = parts[0] + '.' + parts[1] + '.' + parts[2];
  if (!safeEq_(parts[3], sign_(body))) return null;
  if (Date.now() > +parts[1]) return null;
  if (parts[0] !== 'admin' && parts[0] !== 'staff') return null;
  var who = '';
  try { who = parts[2] ? Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[2] + '==='.slice((parts[2].length + 3) % 4))).getDataAsString('UTF-8') : ''; } catch (x) {}
  return { role: parts[0], who: who };
}

/* ---------- 도우미 ---------- */
function owner_() { try { return String(Session.getEffectiveUser().getEmail() || '').toLowerCase(); } catch (x) { return ''; } }
function listProp_(name) {
  var v = PropertiesService.getScriptProperties().getProperty(name);
  var a = String(v || '').split(/[,\s]+/).map(function (s) { return s.trim().toLowerCase(); }).filter(String);
  if (!a.length && owner_()) a = [owner_()];
  return a;
}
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
function notify_(role, who) {
  try {
    var to = PropertiesService.getScriptProperties().getProperty('NOTIFY_TO');
    if (!to) return;
    var when = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm');
    var ed = role === 'admin' ? '경영자용' : '일반용';
    MailApp.sendEmail(to, '[통합대시보드] ' + ed + ' 접속 ' + when, when + ' 에 ' + ed + ' 대시보드에 로그인했습니다.' + (who ? ' (' + who + ')' : ''));
  } catch (x) {}
}

/* 처음 한 번(그리고 코드를 바꾼 뒤) 편집기에서 실행 → 권한 허용 + 시트·기록 시트 확인 */
function setup() {
  secret_();
  var a = SpreadsheetApp.openById(MAIN_ID).getName();
  var b = SpreadsheetApp.openById(SCHED_ID).getName();
  DriveApp.getFileById(MAIN_ID);   // 내보내기(export)에 필요한 드라이브 읽기 권한 요청용
  var r = UrlFetchApp.fetch('https://docs.google.com/spreadsheets/d/' + MAIN_ID + '/gviz/tq?tqx=out:csv&sheet=' +
    encodeURIComponent('생산실적'), { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
  var log = logSheet_().getParent();
  var p = PropertiesService.getScriptProperties();
  Logger.log('데이터 시트: ' + a + ' / 일정표: ' + b + ' / 시트 읽기 응답: ' + r.getResponseCode() +
    ' / PW_STAFF ' + (p.getProperty('PW_STAFF') ? '설정됨' : '없음') +
    ' / 구글 로그인 ' + (CLIENT_ID ? '켜짐' : '꺼짐(PW_ADMIN 사용)') +
    ' / 경영자 계정: ' + listProp_('ADMIN_EMAILS').join(', ') +
    ' / 기록 열람: ' + listProp_('LOG_VIEWERS').join(', ') +
    ' / 접속 기록 시트: ' + log.getUrl());
}
