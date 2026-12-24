// ═══════════════════════════════════════
// PCB 불량 — 등록 안내(라벨 번호 발급) · 검색 · 통계 · 주간보고 메일 미리보기 · 설정
//   등록·상태 변경 = 로그인(보기 계정 포함) / 설정·삭제 = 편집 모드
//   사진은 Google Drive(Apps Script 업로드 창구)에 저장, DB엔 파일 ID만
// ═══════════════════════════════════════
import { getSupabase } from '../config.js';
import { state } from '../state.js';
import { toast, customConfirm } from '../services/ui.js';
import { requireEdit } from '../services/editmode.js';
import { DAYS, ymd, md, toDate, weekStart, nextSends, reportData, lastPlanned, emailSubject, buildReportEmail, actionRows, actionLines, MOVE_T, MOVE_LOC, MOVE_NEXT, isNoHist, movesOf, lastMove, legacyOf, actionLeft, actionNo, actionTitle } from './pcb-report.js';

const TONE = { '등록': 'new', '연구소 확인': 'check', '수리중': 'fix', '수리완료': 'done', '폐기': 'scrap' };
const DEFAULTS = { cats: [], people: [], label: { prefix: '', date: 'YYMMDD', sep: '-', digits: 2 }, drive: { url: '' }, report: { day: '금', time: '17:00', period: 'this', photo: 'thumb', holidayMode: 'skip', to: [], cc: [], holidays: [], repeatWeeks: 3, overdueDays: 7 }, archive: { on: true, dir: '', name: '' } };
const P = { rows: [], set: structuredClone(DEFAULTS), draft: null, token: '', ready: false, missing: false, sub: 'home', q: '', fCat: '', open: null, openSet: 'report',
  sel: new Set(), fMv: '' };   // sel: 체크한 건(딱지 인쇄·이동), fMv: '' 전체 / 지금 위치(reg·qa·out·in·ok·ng·lab·scrap)

const sb = () => getSupabase();
const $ = id => document.getElementById(id);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const thumb = (id, w = 400) => `https://drive.google.com/thumbnail?id=${encodeURIComponent(id)}&sz=w${w}`;
const dstr = d => `${ymd(d).slice(5).replace('-', '/')}(${DAYS[d.getDay()]})`;
// 등록 창 「버전 · S/N」 칸 안내 (듀얼배터리보드는 시리얼 없음)
// 구분마다 적는 칸: 메인보드 · 듀얼배터리보드 = 버전 + S/N, CPU = S/N만. 저장은 예전처럼 part_sn 한 칸에 「버전 / S/N」
const PART_F = { '메인보드': ['ver', 'sn'], '듀얼배터리보드': ['ver', 'sn'], 'CPU': ['sn'] };
const partOf = s => (PART_F[s.cat] || ['ver', 'sn']).map(k => s[k]).filter(Boolean).join(' / ');
function setPart(s, text) {   // 「V4.6/M172611A-0119」 → 버전 · S/N 칸으로 나눔 (나눌 수 없으면 한 칸에 통째로)
  const f = PART_F[s.cat] || ['ver', 'sn'], t = String(text || '').trim(), i = t.indexOf('/');
  s.ver = s.sn = '';
  if (f.length === 1) s[f[0]] = t; else if (i < 0) s[/^v?\d+(\.\d+)*$/i.test(t) ? 'ver' : 'sn'] = t; else { s.ver = t.slice(0, i).trim(); s.sn = t.slice(i + 1).trim(); }
}
// 불량 유형 묶음 — 버튼 목록 자체는 설정(cats.quick), 여기 없는 이름은 「직접 추가」로 묶임
const TYPE_GROUPS = {
  '메인보드': { '영상 · 화면': ['영상 불량', '다크값 불량', 'OLED 화면 출력 불량', 'LED 점등 불량'], '전원 · 부팅': ['부팅 안 됨', '전원 불량', '전원 꺼짐 · 재부팅', '전류값 이상', '발열'], '통신 · 펌웨어': ['통신 불량', '유선 연결 불량', '무선 연결 불량', '센서 인식 불량', '펌웨어 업로드 안 됨'], '외관 · 부품': ['납땜 불량', '외관 파손', '커넥터 · 소켓 파손', '부품 누락 · 들뜸'] },
  '듀얼배터리보드': { '배터리 · 충전': ['충전 안 됨', '배터리 인식 불량', '잔량 표시 이상', '한쪽 배터리만 동작'], '전원': ['전원 불량', '전원 꺼짐 · 재부팅', '전류값 이상', '발열'], '통신 · 펌웨어': ['유선 통신 불량', '네트워크 연결 불량', '펌웨어 업로드 안 됨'], '외관 · 부품': ['커넥터 불량', 'LED 점등 불량', '납땜 불량', '외관 파손'] },
  'CPU': { '부팅 · 인식': ['부팅 안 됨', '인식 불량', '재부팅 반복'], '동작': ['발열', '통신 불량', '전류값 이상'], '외관 · 부품': ['외관 파손', '커넥터 불량', '납땜 불량'] },
};
const actHtml = a => actionLines(a).map(([k, t]) => `<div class="pcb-act"><i>${k}</i><span>${t ? esc(t) : '<em>미입력</em>'}</span></div>`).join('');
const isOpenStatus = r => r.status === '등록' || r.status === '연구소 확인';
// 발송 일정용: 설정의 회사 휴무일 + 자동 공휴일(발송 PC가 구글 '대한민국의 휴일'에서 받아 저장)
const withHolidays = R => ({ ...R, holidays: [...new Set([...(R.holidays || []), ...(P.set.holidays_auto?.dates || [])])] });

// ═══ 데이터 ═══
async function loadAll() {
  const c = sb(); if (!c) return;
  const [d, s, k] = await Promise.all([
    c.from('pcb_defects').select('*').order('found_date', { ascending: false }).order('label', { ascending: false }),
    c.from('pcb_settings').select('key,value'),
    c.from('pcb_secrets').select('value').eq('key', 'drive_token').maybeSingle(),
  ]);
  if (d.error) { P.missing = /pcb_defects/.test(d.error.message || '') || d.error.code === '42P01'; console.error(d.error); return; }
  P.rows = d.data || [];
  (s.data || []).forEach(x => { P.set[x.key] = Array.isArray(x.value) ? x.value : { ...(DEFAULTS[x.key] || {}), ...x.value }; });
  P.token = k.data?.value || '';
  P.ready = true;
  updateCount();
}
function updateCount() {
  const el = $('cntPcb'); if (el) el.textContent = P.rows.filter(r => r.status === '등록' || r.incomplete).length;
}
function upsertRow(rec) {
  const i = P.rows.findIndex(r => r.id === rec.id);
  if (i >= 0) P.rows[i] = rec; else P.rows.unshift(rec);
  updateCount();
}

// ═══ 탭 화면 ═══
export function renderPCB() {
  const wrap = $('pcbWrap'); if (!wrap) return;
  if (P.missing) { wrap.innerHTML = '<div class="pcb-empty">PCB 불량 DB가 아직 준비되지 않았어요 — 관리자가 설정 SQL(06_PCB불량.sql)을 실행해야 합니다.</div>'; return; }
  if (!P.ready) { wrap.innerHTML = '<div class="pcb-empty">불러오는 중…</div>'; loadAll().then(() => P.ready && renderPCB()); return; }
  document.querySelectorAll('#v-pcb .pcb-sub').forEach(b => b.classList.toggle('on', b.dataset.sub === P.sub));
  ({ home: renderHome, stats: renderStats, mail: renderMail, set: renderSet })[P.sub](wrap);
}

function tag(r) {
  return r.incomplete ? '<span class="pcb-st t-inc">내용 미입력</span>' : `<span class="pcb-st t-${TONE[r.status] || 'new'}">${esc(r.status)}</span>`;
}

function search() {
  const q = P.q.trim().toLowerCase();
  return P.rows.filter(r => (!P.fCat || r.cat === P.fCat) && (!P.fMv || lastMove(r).k === P.fMv) &&
    (!q || [r.label, r.part_sn, r.cat, r.note, ...(r.symptoms || [])].some(v => String(v || '').toLowerCase().includes(q))));
}

function renderHome(wrap) {
  if (!wrap.querySelector('.pcb-search')) {
    wrap.innerHTML = `<div class="pcb-card pcb-search">
        <h2>PCB에 붙은 라벨 번호를 입력하세요</h2>
        <div class="pcb-sbox"><input id="pcbQ" placeholder="예: 261020-01" autocomplete="off"></div>
        <div class="pcb-hint">버전 · S/N · 불량 내용으로도 찾을 수 있어요</div>
        <div class="pcb-cats" id="pcbCats"></div></div>
      <div class="pcb-mvbar"><div class="pcb-cats" id="pcbMvChips"></div><div class="pcb-selbar" id="pcbSelBar"></div></div>
      <div class="pcb-card pcb-list"><label class="pcb-lhd"><input type="checkbox" class="pcb-ck" data-selall> 보이는 건 모두 선택</label><div id="pcbFeed"></div></div>`;
    const q = $('pcbQ'); q.value = P.q;
    q.addEventListener('input', () => { P.q = q.value; renderFeed(); });
    q.addEventListener('keydown', e => e.stopPropagation());   // 그리드 단축키로 새지 않게
  }
  $('pcbCats').innerHTML = ['', ...P.set.cats.map(c => c.name)].map(c => `<button class="chip ${P.fCat === c ? 'on' : ''}" data-fcat="${esc(c)}">${esc(c) || '전체'}</button>`).join('');
  renderFeed();
}

// 조치 4칸 — 「증상 동일」은 ✓ 로 줄이고 색으로 구분(초록 함 / 빨강 못 함 / 노랑 미입력·값 안 나옴). 전체 문구는 마우스를 올리면 보임
function actBox(r) {
  const a = r.actions;
  if (!a && isNoHist(r)) return '<div class="pcb-muted">당사 등록 이력 없음 — 업체 수리 후 입고</div>';
  if (!a && ['ok', 'scrap'].includes(lastMove(r).k)) return '<div class="pcb-muted">조치 기록 없음</div>';   // 이미 끝난 옛 건
  const short = { mc: `✓ ${a?.mcN || 1}회`, fw: `✓ ${a?.fwV || '최신 버전'}`, sw: `✓ ${a?.swT || '교체'}` };
  const cells = actionRows(a).map(([name, full], i) => {
    const k = ['mc', 'fw', 'sw', 'cur'][i], v = a?.[k];
    const [cls, text] = !full ? ['mi', '미입력'] : v === 'no' ? ['no', `✕ ${full}`] : v === 'na' ? ['na', full] : v === 'none' ? ['mi', full] : ['ok', v === 'fixed' ? `✓ ${full}` : short[k] || full.replace(' 입력', '')];
    return `<div class="${cls}" title="${esc(full || '미입력')}"><small>${name}</small><b>${esc(text)}</b></div>`;
  }).join('');
  return `<div class="pcb-a4">${cells}</div>${actionNo(a) && a.why ? `<div class="pcb-why">못 한 이유: ${esc(a.why)}</div>` : ''}`;
}

// 이동 단계 줄 + 다음 버튼 + 날짜순 이력. 외주를 다시 다녀오면 재입고 · 테스트 칸은 마지막 발송 뒤 것만 보여 줌(앞 차수는 이력 줄에 남음)
function moveBox(r, ed) {
  const mv = movesOf(r), k = lastMove(r).k, nh = isNoHist(r), md5 = d => (d ? String(d).slice(5) : '날짜 없음');
  const tail = mv.slice(Math.max(0, mv.findLastIndex(m => m.k === 'out'))), any = t => mv.findLast(m => m.k === t), cyc = t => tail.findLast(m => m.k === t);
  const node = (cls, name, sub) => `<div class="${cls}"><i>${/done|ng|ok/.test(cls) ? '✓' : ''}</i>${name}<small>${sub || '&nbsp;'}</small></div>`;
  const step = (m, t, name, pre = '') => (nh && !m ? node('x', name, '기록 없음') : node(`${m ? 'done' : ''}${k === t ? ' cur' : ''}`, name, m && esc(pre + md5(m.d))));
  const rounds = mv.filter(m => m.k === 'out').length, out = any('out'), tst = cyc('ok') || cyc('ng');
  const steps = (nh ? node('x', '발생 · 조립', '기록 없음') : node(`done${k === 'reg' ? ' cur' : ''}`, '발생 · 조립', md5(r.found_date)))
    + step(any('qa'), 'qa', '품질팀') + step(out, 'out', '외주업체', out ? `${out.w || ''} ` : '').replace('</small>', rounds > 1 ? ` · ${rounds}차</small>` : '</small>')
    + node(`${cyc('in') ? 'done' : ''}${k === 'in' ? ' cur' : ''}`, '재입고', cyc('in') && md5(cyc('in').d))
    + (k === 'ng' ? node('ng', '테스트 · 증상 동일', md5(tst.d)) : node(k === 'ok' || (tst && tst.k === 'ok') ? 'ok done' : tst ? 'done' : '', '테스트', tst && md5(tst.d)))
    + (any('lab') ? node(`done${k === 'lab' ? ' cur' : ''}`, '연구소', md5(any('lab').d)) : '')
    + node(k === 'ok' || k === 'scrap' ? 'ok done' : '', k === 'scrap' ? '폐기' : '완료', k === 'scrap' ? md5(any('scrap').d) : '');
  const btns = ed && !r.incomplete ? MOVE_NEXT[k].map(([t, l], i) => `<button class="btn ${i ? '' : 'btn-pr'}" data-mvid="${r.id}" data-mvk="${t}">${l}</button>`).join('')
    + (mv.length > (nh ? 1 : 0) ? `<button class="pcb-lnk" data-mvundo="${r.id}" title="마지막 이동 기록을 지웁니다">이동 취소</button>` : '') : '';
  const trail = [...(nh ? [] : [{ k: 'reg', d: r.found_date }]), ...mv].map(m => `<span class="${m.k === 'ng' ? 'r' : ''}"><em>${md5(m.d)}</em><b>${MOVE_T[m.k]}</b>${m.w || m.nh ? ` (${esc(m.w || '업체')}${m.nh ? ' 수리 후 입고 · 이전 기록 없음' : ''})` : ''}</span>`).join('<span class="ar">→</span>');
  return `<div class="pcb-mvrow"><div class="pcb-steps">${steps}</div><div class="pcb-next">${btns ? '<small>다음</small>' : ''}${btns}</div><div class="pcb-trail">${rounds > 1 ? `<b>외주 수리 ${rounds}차</b> · ` : ''}${trail}</div></div>`;
}

// 결과 띠 — 「테스트 정상」으로 끝난 건의 원인 · 수리 내용 · 재투입 제품 · 결과 사진. 글은 마지막 ok 이동 칸(why · fix · unit)에, 결과 사진은 photos의 r 표시로 둠
const isRes = (r, p) => !!p.r && lastMove(r).k === 'ok';   // 이동을 취소하면 결과 사진도 일반 사진으로 보임
const pics = (r, list) => list.map(p => `<a href="https://drive.google.com/file/d/${encodeURIComponent(p.id)}/view" target="_blank" rel="noopener" data-zoom="${r.id}:${r.photos.indexOf(p)}" title="눌러서 크게 보기"><img src="${thumb(p.id)}" alt="사진" loading="lazy"></a>`).join('');
function resBox(r, ed) {
  const m = lastMove(r); if (m.k !== 'ok' || r.incomplete) return '';
  const ph = (r.photos || []).filter(p => isRes(r, p)), has = m.why || m.fix || m.unit || ph.length;
  const inp = (k, l, ph2) => `<label>${l}<input data-rf="${k}" value="${esc(m[k] || '')}" maxlength="${k === 'unit' ? 20 : 200}" placeholder="${ph2}"></label>`;
  if (ed && P.res === r.id) return `<div class="pcb-res form" data-resform="${r.id}"><b>결과 적기</b>${inp('why', '원인', '예: CN22 커넥터 냉납')}${inp('fix', '수리 내용', '누가 무엇을 했는지')}${inp('unit', '재투입 제품 번호', '예: 26H207')}
    ${P.set.drive?.url && P.token ? '<label>결과 사진<input type="file" accept="image/*" multiple></label>' : ''}<span><button class="btn btn-pr" data-ressave="${r.id}">저장</button><button class="btn" data-res="">나중에</button></span></div>`;
  if (!has) return ed ? `<div class="pcb-res none"><button class="pcb-lnk" data-res="${r.id}">＋ 결과 적기 (원인 · 수리 내용 · 재투입 제품)</button></div>` : '';
  const row = (l, t) => (t ? `<dt>${l}</dt><dd>${esc(t)}</dd>` : '');
  return `<div class="pcb-res">${ph.length ? `<div class="pcb-phs">${pics(r, ph)}</div>` : ''}<dl>${row('원인', m.why)}${row('수리', m.fix)}${row('확인', `${String(m.d || '').slice(5).replace('-', '/')} 테스트 정상`)}</dl>
    ${m.unit ? `<div class="pcb-unit">재투입 제품<b>${esc(m.unit)}</b></div>` : ''}${ed ? `<button class="pcb-lnk" data-res="${r.id}">결과 수정</button>` : ''}</div>`;
}
async function saveRes(id, box) {
  if (!requireEdit()) return;
  const r = P.rows.find(x => x.id === id), mv = movesOf(r), btn = box.querySelector('[data-ressave]');
  if (!r || mv.at(-1)?.k !== 'ok') return;
  const txt = Object.fromEntries(['why', 'fix', 'unit'].map(k => [k, box.querySelector(`[data-rf="${k}"]`).value.trim()]).filter(x => x[1]));
  const photos = [...(r.photos || [])], files = [...(box.querySelector('input[type=file]')?.files || [])];
  btn.disabled = true; let failed = 0;
  for (const f of files) {
    btn.textContent = `사진 ${photos.length - (r.photos || []).length + 1}/${files.length}…`;
    try { photos.push({ ...await uploadPhoto(r.label, photos.length + 1, await shrink(f)), r: 1 }); } catch (e) { failed++; console.error(e); }
  }
  const { k, d } = mv.at(-1);
  if (!await updateRow(id, { moves: [...mv.slice(0, -1), { k, d, ...txt }], photos })) { btn.disabled = false; btn.textContent = '저장'; return; }
  if (failed) toast(`사진 ${failed}장은 올리지 못했어요 — 「결과 수정」에서 다시 올려주세요`, 'er'); else toast(`${r.label} 결과 저장됨`, 'ok');
  P.res = null; renderFeed();
}

function rowHtml(r, ed = state.editMode) {
  const ng = (r.photos || []).filter(p => !isRes(r, p)), sym = (r.symptoms || []).join(', '), key = t => t.replace(/[\s./]/g, '');
  const memo = r.note && key(r.note) !== key(sym) ? `<div class="pcb-memo">${esc(r.note)}</div>` : '';   // 유형과 똑같은 메모는 되풀이하지 않음
  const m = lastMove(r), k = m.k, nh = isNoHist(r), end = k === 'ok' || k === 'scrap', fd = toDate(r.found_date);
  const todo = r.incomplete || (!nh && !end && actionLeft(r.actions));
  const date = nh ? `<span class="pcb-dt un">발생일 모름<small>입고 ${esc(String(r.moves[0].d || '').slice(5).replace('-', '/'))}</small></span>`
    : `<span class="pcb-dt">${fd.getMonth() + 1}/${fd.getDate()} (${DAYS[fd.getDay()]})<small>발생</small></span>${end ? '' : `<span class="pcb-el">${Math.max(0, Math.round((toDate(ymd(new Date())) - fd) / 864e5))}일째</span>`}`;
  return `<div class="pcb-row ${P.sel.has(r.id) ? 'sel' : ''}"><input type="checkbox" class="pcb-ck" data-sel="${r.id}" aria-label="${esc(r.label)} 선택"${P.sel.has(r.id) ? ' checked' : ''}>
    ${ng.length ? `<div class="pcb-phs${ng.length > 2 ? ' many' : ''}">${pics(r, ng)}</div>` : '<div class="pcb-noph">사진 없음</div>'}
    <div class="pcb-main"><div>${date}</div><span class="pcb-lab">${esc(r.label)}</span><b class="pcb-sym">${r.incomplete ? '불량 내용을 아직 안 적었어요' : esc(sym)}</b>${memo}
      <div class="pcb-meta">${esc(r.cat)} · ${esc(r.part_sn || '-')} · 등록 ${esc(r.reporter || '-')}</div></div>
    <div class="pcb-actc">${r.incomplete ? '' : actBox(r)}${r.lab_note ? `<div class="pcb-labn"><b>연구소</b> ${esc(r.lab_note)}</div>` : ''}</div>
    <div class="pcb-end">${r.incomplete ? tag(r) : `<span class="pcb-loc ${{ ok: 'ok', scrap: 'ok', ng: 'ng', out: 'out', lab: 'out' }[k] || ''}">📍 ${MOVE_LOC[k]}</span>`}${ed ? `<div><button class="btn ${todo ? 'btn-pr' : ''}" data-resume="${r.id}">${r.incomplete ? '내용 적기' : todo ? '조치 적기' : '수정'}</button></div>
      <button class="pcb-lnk" data-open="${r.id}" aria-expanded="${P.open === r.id}">연구소 메모 · 삭제 ${P.open === r.id ? '▴' : '▾'}</button>` : ''}</div>
    ${r.incomplete ? '' : moveBox(r, ed)}${resBox(r, ed)}
    ${ed && P.open === r.id ? `<div class="pcb-panel"><textarea rows="2" placeholder="연구소 원인 · 조치" data-labnote="${r.id}">${esc(r.lab_note || '')}</textarea><button class="btn" data-savelab="${r.id}">메모 저장</button><button class="btn" data-del="${r.id}">삭제</button></div>` : ''}</div>`;
}

function renderFeed() {
  const rs = search().slice(0, 300);
  let html = '', wk = '';
  rs.forEach(r => {
    const w = weekStart(toDate(r.found_date)), k = ymd(w);
    if (k !== wk) { wk = k; html += `<div class="pcb-wk">${w.getMonth() + 1}월 ${w.getDate()}일 주 · ${rs.filter(x => ymd(weekStart(toDate(x.found_date))) === k).length}건</div>`; }
    html += rowHtml(r);
  });
  $('pcbFeed').innerHTML = html || '<div class="pcb-empty">결과 없음</div>';
  const all = document.querySelector('#v-pcb [data-selall]');
  if (all) all.checked = rs.length > 0 && rs.every(r => P.sel.has(r.id));
  renderSelBar();
}
// 위치 칩 + 선택 막대 (딱지 인쇄 · 고른 건을 한꺼번에 다음 단계로)
function renderSelBar() {
  const n = k => P.rows.filter(r => !k || lastMove(r).k === k).length;
  const chips = $('pcbMvChips');
  if (chips) chips.innerHTML = [['', '전체'], ...Object.entries(MOVE_LOC)].filter(([k]) => !k || n(k) || P.fMv === k).map(([k, l]) => `<button class="chip ${P.fMv === k ? 'on' : ''}" data-fmv="${k}">${l} ${n(k)}</button>`).join('');
  const bar = $('pcbSelBar'); if (!bar) return;
  const rs = P.rows.filter(r => P.sel.has(r.id)), nx = rs.map(r => (r.incomplete ? [] : MOVE_NEXT[lastMove(r).k]));
  const common = rs.length ? nx[0].filter(([t]) => nx.every(a => a.some(x => x[0] === t))) : [];   // 고른 건 모두에 해당하는 다음 단계만
  bar.innerHTML = rs.length ? `<b>선택 ${rs.length}건</b><button class="btn btn-pr" data-print>🖨 딱지 인쇄</button><button class="btn" data-memo title="자재불출 창고이동 적요 칸에 붙여넣으면 줄마다 한 건씩 들어갑니다">📋 ERP 적요 복사</button><button class="btn" data-snap title="고른 건만 모아 그림 한 장으로 복사합니다 — 톡방에 Ctrl+V">📸 모아 찍기</button>
    ${common.map(([t, l]) => `<button class="btn pcb-mvbtn" data-mvk="${t}" title="오늘 날짜로 기록">${l}</button>`).join('')}<button class="btn" data-mvundo="" title="고른 건의 마지막 이동 기록을 지웁니다">이동 취소</button><button class="btn pcb-clr" data-selclear>선택 해제</button>`
    : `<span class="pcb-muted">왼쪽 체크로 골라서 딱지 인쇄 · 한꺼번에 이동 처리</span>${state.editMode ? '<button class="btn" data-nohist title="업체에서 수리 후 바로 온 보드 — 재입고 단계부터 기록">＋ 이력 없는 수리품 등록</button>' : ''}`;
}

// 고른 건만 모아 그림 한 장으로(톡방 공유용) — 버튼 없는 보기 모양으로 화면 밖에 그려서 찍음. 그림 도구는 누를 때만 받아 옴
async function snapSel() {
  const rs = P.rows.filter(r => P.sel.has(r.id)); if (!rs.length) return;
  toast('그림 만드는 중…', 'info');
  const box = Object.assign(document.createElement('div'), { className: 'pcb-snap', innerHTML: rs.map(r => rowHtml(r, false)).join('') });
  try {
    if (!window.html2canvas) await new Promise((ok, no) => document.head.appendChild(Object.assign(document.createElement('script'), { src: 'https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js', onload: ok, onerror: no })));
    $('pcbWrap').appendChild(box);
    // 드라이브 미리보기 주소는 그림으로 못 옮겨서(CORS) 같은 사진의 직접 주소로 바꿔 다시 받음. 못 받은 사진은 빈칸으로 나옴
    await Promise.all([...box.querySelectorAll('img')].map(img => new Promise(ok => {
      const id = new URL(img.src).searchParams.get('id');
      Object.assign(img, { crossOrigin: 'anonymous', loading: 'eager', onload: ok, onerror: ok, src: `https://lh3.googleusercontent.com/d/${encodeURIComponent(id)}=w800` });
    })));
    // 그림 도구가 「잘라 맞춤」(object-fit)을 몰라 사진이 찌그러짐 → 같은 크기의 배경 그림 칸으로 바꿔서 찍음
    box.querySelectorAll('img').forEach(img => { const c = getComputedStyle(img), d = document.createElement('span'); d.style.cssText = `display:block;width:${c.width};height:${c.height};border-radius:${c.borderRadius};background:url("${img.src}") center/cover`; img.replaceWith(d); });
    const cv =await window.html2canvas(box, { scale: 2, useCORS: true, backgroundColor: '#fff' });
    const blob = await new Promise(ok => cv.toBlob(ok, 'image/png'));
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      toast(`${rs.length}건 그림 복사됨 — 톡방에 Ctrl+V`, 'ok');
    } catch (e) {   // 복사가 막힌 브라우저면 파일로
      Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `PCB불량_${rs.length}건_${ymd(new Date())}.png` }).click();
      toast('복사가 막혀 그림 파일로 내려받았어요', 'info');
    }
  } catch (e) { console.error(e); toast('그림을 만들지 못했어요 — 인터넷 연결 확인', 'er'); }
  box.remove();
}

// ERP 창고이동 적요 — 한 건 한 줄 「라벨 불량 (메모)」, 라벨 순. 자재불출 이동 화면 적요 칸에 붙이면 줄 수만큼 품목 줄이 생김
function copyErpMemo() {
  const lines = P.rows.filter(r => P.sel.has(r.id)).sort((a, b) => (a.label < b.label ? -1 : 1))
    .map(r => [r.label, r.incomplete ? '불량 내용 미입력' : (r.symptoms || []).join(', '), r.note ? `(${r.note.replace(/\s+/g, ' ').trim()})` : ''].filter(Boolean).join(' '));
  const txt = lines.join('\n');
  const done = () => toast(`적요 ${lines.length}줄 복사됨 — 이동 화면 적요 칸에 Ctrl+V`, 'ok');
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(txt).then(done).catch(() => toast('복사 실패 — 브라우저 클립보드 권한 확인', 'er'));
  else toast('이 브라우저는 클립보드 복사를 지원하지 않아요', 'er');
}

// 이동 기록 — 오늘 날짜로 한 칸 추가 / 마지막 칸 지움. 예전 칸(moved_at · restocked_at · status)도 같이 맞춤
const lastVendor = () => { try { return localStorage.getItem('pcb_vendor') || '디엠하이텍'; } catch (e) { return '디엠하이텍'; } };
const saveMoves = (id, moves) => updateRow(id, { moves, ...legacyOf(moves) });
async function doMove(ids, k) {
  if (!requireEdit()) return;
  let w = '';
  if (k === 'out') {
    w = prompt('보낼 외주업체 이름', lastVendor());
    if (w === null) return;
    w = w.trim(); try { localStorage.setItem('pcb_vendor', w); } catch (e) { /* 저장 막힌 브라우저면 매번 입력 */ }
  }
  const d = ymd(new Date()); let n = 0;
  for (const id of ids) {
    const r = P.rows.find(x => x.id === id);
    if (!r || r.incomplete || !MOVE_NEXT[lastMove(r).k].some(x => x[0] === k)) continue;
    if (!await saveMoves(id, [...movesOf(r), { k, d, ...(w ? { w } : {}) }])) break;
    n++;
  }
  if (n) toast(`${n}건 ${MOVE_T[k]} 기록`, 'ok');
  if (n && k === 'ok' && ids.length === 1) P.res = ids[0];
  P.sel.clear(); renderFeed();
}
async function undoMove(ids) {
  if (!requireEdit()) return;
  let n = 0;
  for (const id of ids) {
    const r = P.rows.find(x => x.id === id), mv = r ? movesOf(r) : [];
    if (mv.length <= (r && isNoHist(r) ? 1 : 0)) continue;   // 이력 없는 수리품의 첫 입고 기록은 남김
    if (!await saveMoves(id, mv.slice(0, -1))) break;
    n++;
  }
  toast(n ? `${n}건 마지막 이동 취소` : '취소할 이동 기록이 없어요', n ? 'ok' : 'info');
  P.sel.clear(); renderFeed();
}

// 딱지 인쇄 — A4 한 장에 8개(2×4), 잘라서 PCB·봉투에 붙임. QR = 이 건 PIXXGEN 화면(사진·연구소 메모)
function printLabels(rs) {
  const w = window.open('', '_blank');
  if (!w) return toast('팝업이 막혔어요 — 이 사이트 팝업을 허용한 뒤 다시 눌러 주세요', 'er');
  const base = location.origin + location.pathname;
  const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  // 조치가 있는 건은 조치 칸이 잘리지 않게: 이관 날짜를 등록 줄로 올리고, 자리가 모자라면 맨 뒤 메모부터 잘림
  const noteRow = r => (r.note ? `<div class="r"><b>내용</b>${esc(cut(r.note, 60))}</div>` : '');
  const card = r => `<div class="lb${r.actions ? ' a' : ''}"><div><div class="no">${esc(r.label)}</div><div class="ct">PCB 불량 · ${esc(r.cat)}</div>
    <div class="sym">${r.incomplete ? '(불량 내용 미입력)' : esc((r.symptoms || []).join(', '))}</div>
    <div class="r"><b>버전·S/N</b>${esc(r.part_sn || '-')}</div>${r.actions ? '' : noteRow(r)}
    <div class="r"><b>등록</b>${esc(r.found_date)} · ${esc(r.reporter || '-')}${r.actions ? ` · 이관 ${esc((r.moved_at || ymd(new Date())).slice(5))}</div>${noteRow(r)}` : '</div>'}</div>
    <div class="qr"><div class="q" data-u="${esc(base + '#pcb?q=' + encodeURIComponent(r.label))}"></div>사진·이력<br>PIXXGEN</div>
    ${r.actions ? `<div class="ac"><b>${actionTitle(r.actions)}</b>${actHtml(r.actions)}</div></div>` : `<div class="wh">품질팀 이관 ${esc(r.moved_at || ymd(new Date()))} · 수리 · 확인 내용은 PIXXGEN에 기록</div></div>`}`;
  w.document.write(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>PCB 불량 딱지 ${rs.length}장</title>
<script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"><\/script>
<style>@page{size:A4;margin:8mm 7mm}*{box-sizing:border-box}body{margin:0;font-family:"Malgun Gothic",sans-serif;color:#111}
.sheet{display:grid;grid-template-columns:repeat(2,96mm);grid-auto-rows:66mm;gap:3mm 4mm}
.lb{border:1px dashed #888;padding:3mm;display:grid;grid-template-columns:1fr 23mm;grid-template-rows:1fr auto;gap:2mm;font-size:9pt;line-height:1.35;break-inside:avoid;overflow:hidden}
.no{font:700 17pt Consolas,monospace;border-bottom:1.5px solid #111;margin-bottom:1.5mm}.ct{font-size:8pt;color:#555}
.sym{font-weight:700;font-size:11.5pt;margin:1mm 0}.r b{color:#666;font-weight:400;display:inline-block;width:15mm}
.qr{display:flex;flex-direction:column;align-items:center;gap:1mm;font-size:6.5pt;color:#555;text-align:center}.q img,.q canvas{width:21mm!important;height:21mm!important}
.lb.a{grid-template-columns:minmax(0,1fr) 23mm;grid-template-rows:minmax(0,1fr) auto;gap:1mm 2mm;line-height:1.25}.lb.a>div{overflow:hidden}.lb.a .no{font-size:15pt;margin-bottom:.5mm}.lb.a .sym{font-size:10.5pt;margin:.5mm 0}
.ac{grid-column:1/-1;border:1.2px solid #111;padding:1mm 2mm;font-size:8pt;line-height:1.25}.ac b{display:block}.pcb-act{display:grid;grid-template-columns:17mm 1fr}.pcb-act i,.pcb-act em{font-style:normal;color:#555}
.wh{grid-column:1/-1;border-top:1px solid #bbb;padding-top:1.5mm;font-size:8pt;color:#333}</style></head>
<body><div class="sheet">${rs.map(card).join('')}</div>
<script>document.querySelectorAll('.q').forEach(e=>new QRCode(e,{text:e.dataset.u,width:160,height:160,correctLevel:QRCode.CorrectLevel.M}));setTimeout(()=>print(),500)<\/script></body></html>`);
  w.document.close();
}

async function updateRow(id, patch) {
  const { data, error } = await sb().from('pcb_defects').update(patch).eq('id', id).select().single();
  if (error) { toast('저장 실패: ' + error.message + (/moves/.test(error.message) ? ' — 30번 SQL 실행 필요' : ''), 'er'); return null; }
  upsertRow(data); return data;
}

// ═══ 통계 (주간 보고 메일과 분리) ═══
const defects = () => P.rows.filter(r => !isNoHist(r));   // 이력 없이 들어온 수리품은 새 불량으로 세지 않음
function findRepeats(lastWs, weeksNeed) {
  const g = {};
  defects().forEach(r => (r.symptoms || []).forEach(s => (g[`${r.cat} · ${s}`] ??= []).push(r)));
  return Object.entries(g).map(([text, rs]) => {
    const wks = new Set(rs.map(r => ymd(weekStart(toDate(r.found_date)))));
    let n = 0; for (const s = new Date(lastWs); wks.has(ymd(s)); s.setDate(s.getDate() - 7)) n++;
    return { text, weeks: n, count: rs.length };
  }).filter(x => x.weeks >= weeksNeed).sort((a, b) => b.weeks - a.weeks);
}

function renderStats(wrap) {
  const R = P.set.report, today = new Date(), thisWs = weekStart(today);
  const lastWs = new Date(thisWs); lastWs.setDate(lastWs.getDate() - 7);
  const inWeek = (r, s) => { const d = toDate(r.found_date); return d >= s && d < new Date(s.getTime() + 7 * 864e5); };
  const weeks = [];
  for (let i = 7; i >= 0; i--) { const s = new Date(thisWs); s.setDate(s.getDate() - 7 * i); weeks.push({ label: `${s.getMonth() + 1}/${s.getDate()}주`, count: defects().filter(r => inWeek(r, s)).length }); }
  const recent = defects().filter(r => toDate(r.found_date) >= new Date(thisWs.getTime() - 7 * 7 * 864e5));
  const open = defects().filter(isOpenStatus), overdue = open.filter(r => (today - toDate(r.found_date)) / 864e5 >= (R.overdueDays || 7));
  const repeats = findRepeats(thisWs, R.repeatWeeks || 3).concat(findRepeats(lastWs, R.repeatWeeks || 3)).filter((x, i, a) => a.findIndex(y => y.text === x.text) === i);
  const cnt = {}; recent.forEach(r => (r.symptoms || []).forEach(s => { const k = `${r.cat} · ${s}`; cnt[k] = (cnt[k] || 0) + 1; }));
  const top = Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 8);
  const cats = P.set.cats.map(c => ({ name: c.name, n: recent.filter(r => r.cat === c.name).length }));
  const mx = a => Math.max(1, ...a);
  const wmax = mx(weeks.map(w => w.count)), tmax = mx(top.map(t => t[1])), cmax = mx(cats.map(c => c.n));
  wrap.innerHTML = `<div class="pcb-stat">
    <div class="pcb-kpis">
      <div class="pcb-card pcb-kpi"><small>이번 주</small><b>${weeks[7].count}건</b><em>${md(thisWs)}~</em></div>
      <div class="pcb-card pcb-kpi"><small>지난주</small><b>${weeks[6].count}건</b><em>그 전주 ${weeks[5].count}건</em></div>
      <div class="pcb-card pcb-kpi"><small>최근 8주</small><b>${recent.length}건</b><em>주 평균 ${(recent.length / 8).toFixed(1)}건</em></div>
      <div class="pcb-card pcb-kpi"><small>처리 대기</small><b>${open.length}건</b><em>등록 · 연구소 확인</em></div>
      <div class="pcb-card pcb-kpi"><small>${R.overdueDays || 7}일 넘게 미확인</small><b class="pcb-warnc">${overdue.length}건</b><em>연구소 확인 필요</em></div></div>
    <div class="pcb-g">
      <div class="pcb-card pcb-pn"><h4>주별 불량 건수 (최근 8주)</h4><div class="pcb-vb">${weeks.map((w, i) => `<div class="${i === 7 ? 'cur' : ''}"><span class="tip">${w.label} · ${w.count}건</span><i style="height:${w.count / wmax * 100}%"></i></div>`).join('')}</div>
        <div class="pcb-xl">${weeks.map(w => `<span>${w.label}</span>`).join('')}</div></div>
      <div class="pcb-card pcb-pn"><h4>주의</h4>
        ${repeats.map(r => `<div class="pcb-warn r">⚠ 반복 불량 · ${esc(r.text)} — ${r.weeks}주 연속 (누적 ${r.count}건)</div>`).join('') || '<div class="pcb-warn n">반복 불량 없음</div>'}
        ${overdue.length ? `<div class="pcb-warn y">⏱ ${R.overdueDays || 7}일 넘게 미확인: ${overdue.map(r => `<a data-goto="${esc(r.label)}">${esc(r.label)}</a>`).join(', ')}</div>` : ''}</div></div>
    <div class="pcb-g half">
      <div class="pcb-card pcb-pn"><h4>구분별 (최근 8주)</h4>${cats.map(c => `<div class="pcb-hb"><span>${esc(c.name)}</span><i style="width:${c.n / cmax * 100}%"></i><span>${c.n}</span></div>`).join('')}</div>
      <div class="pcb-card pcb-pn"><h4>많이 나온 불량 (최근 8주)</h4>${top.map(([k, v]) => `<div class="pcb-hb"><span>${esc(k)}</span><i style="width:${v / tmax * 100}%"></i><span>${v}</span></div>`).join('') || '<div class="pcb-muted">없음</div>'}</div></div></div>`;
}

// ═══ 주간보고 메일 미리보기 ═══
function renderMail(wrap) {
  const R = withHolidays(P.set.report), p = reportData(P.rows, R, P.set.cats, lastPlanned(R)), S = P.set.report_state;
  const html = buildReportEmail(p, R, { webUrl: location.origin + location.pathname, photoSrc: (r, ph) => thumb(ph.id, 200) });
  const ppl = a => (a || []).map(x => `${esc(x.name)} &lt;${esc(x.email)}&gt;`).join('<br>') || '<span class="pcb-warnc">아직 없음 — 설정에서 추가</span>';
  const tmr = new Date(); tmr.setDate(tmr.getDate() + 1);
  wrap.innerHTML = `<div class="pcb-mail"><iframe id="pcbMailFrame" title="주간보고 메일 미리보기"></iframe>
    <div class="pcb-card pcb-side">
      <h4>보고 기간</h4><div class="r"><b>${p.week}</b> (${md(p.from)}~${md(p.to)}) · 불량 <b>${p.rows.length}건</b><br><small>미리보기 = ${dstr(p.planned)} ${esc(R.time)} 발송분</small></div>
      <h4>보내는 계정</h4><div class="r">${R.from ? `<b>${esc(R.from)}</b> (다우오피스)` : '<span class="pcb-warnc">아직 없음</span>'}</div>
      <h4>받는 사람</h4><div class="r">${ppl(R.to)}</div><h4>참조</h4><div class="r">${ppl(R.cc)}</div>
      <h4>제목</h4><div class="r"><b>${esc(emailSubject(p, R))}</b></div>
      <h4>마지막 발송</h4><div class="r">${S?.sent_at ? `<b>${esc(S.sent_at.replace('T', ' ').slice(0, 16))}</b> · ${esc(S.week)} ${S.count}건 → ${S.rcpts}명` : '아직 없음'}</div>
      <h4>다음 발송 · 매주 ${esc(R.day)} ${esc(R.time)}</h4>${schedHtml(nextSends(R, tmr, 5), R)}
      <div class="pcb-btns"><button class="btn" id="pcbCopyHtml">〈/〉 HTML 코드 복사</button>
        <button class="btn" data-sub="set">⚙ 받는 사람 · 일정 설정</button></div>
      <div class="pcb-note">발송 PC가 정해진 시간에 다우오피스 메일로 자동 발송하고, 같은 내용을 엑셀(사진 포함)로 공유폴더에 저장합니다.</div></div></div>`;
  $('pcbMailFrame').srcdoc = html;
  $('pcbCopyHtml').onclick = () => { navigator.clipboard?.writeText(html); toast('메일 HTML 코드를 복사했어요', 'ok'); };
}
function schedHtml(list, R) {
  return `<ul class="pcb-sched">${list.map(x => x.send
    ? `<li><span>${dstr(x.send)} ${esc(R.time)}</span>${ymd(x.send) !== ymd(x.planned) ? `<span class="mv">${dstr(x.planned)} 공휴일 → ${x.send < x.planned ? '앞당김' : '미룸'}</span>` : ''}</li>`
    : `<li class="sk"><span>${dstr(x.planned)}</span><span>공휴일 건너뜀</span></li>`).join('')}</ul>`;
}

// ═══ 설정 (편집 모드에서 저장) ═══
const getPath = (o, p) => p.split('.').reduce((a, k) => a?.[k], o);
function setPath(o, p, v) { const ks = p.split('.'), last = ks.pop(); ks.reduce((a, k) => a[k] ??= {}, o)[last] = v; }

function renderSet(wrap) {
  P.draft ??= structuredClone(P.set);
  const D = P.draft, R = withHolidays(D.report), A = D.archive;
  const ro = !state.editMode;
  const sec = (k, t, sum, body) => `<details ${P.openSet === k ? 'open' : ''} data-sec="${k}"><summary><b>${t}</b><small>${esc(sum)}</small></summary><div class="sc">${body}
      <div class="pcb-savebar"><button class="btn btn-pr" data-save="${k}" ${ro ? 'disabled' : ''}>저장</button>${ro ? '<span class="pcb-note">수정하려면 상단 「보기 모드」 스위치를 켜세요</span>' : ''}</div></div></details>`;
  const choice = (path, opts) => `<div class="pcb-tags">${opts.map(([v, n]) => `<button class="chip ${getPath(D, path) === v ? 'on' : ''}" data-set="${path}" data-val='${esc(JSON.stringify(v))}'>${n}</button>`).join('')}</div>`;
  const inp = (path, ph = '', type = 'text', style = '') => `<input type="${type}" data-path="${path}" value="${esc(getPath(D, path) ?? '')}" placeholder="${esc(ph)}" style="${style}">`;
  const area = (path, rows) => `<textarea rows="${rows}" data-path="${path}">${esc(getPath(D, path) ?? '')}</textarea>`;
  const tags = (path, ph = '＋ 입력 후 Enter') => `<div class="pcb-tags">${(getPath(D, path) || []).map((v, i) => `<span class="pcb-tag">${esc(v)}<button data-rm="${path}" data-i="${i}">×</button></span>`).join('')}<input class="pcb-addtag" data-add="${path}" placeholder="${esc(ph)}"></div>`;
  const people = path => (getPath(D, path) || []).map((x, i) => `<div class="pcb-mrow"><input data-path="${path}.${i}.name" value="${esc(x.name)}" placeholder="이름"><input type="email" data-path="${path}.${i}.email" value="${esc(x.email)}" placeholder="메일 주소"><button class="btn" data-rm="${path}" data-i="${i}">×</button></div>`).join('')
    + `<button class="btn" data-addperson="${path}">＋ 추가</button>`;
  const tmr = new Date(); tmr.setDate(tmr.getDate() + 1);
  const pv = reportData(P.rows, R, D.cats, lastPlanned(R));
  wrap.innerHTML = `<div class="pcb-card pcb-sett">
  ${sec('report', '✉ 주간보고 메일', `${R.day} ${R.time} · 받는 사람 ${(R.to || []).length}명 · 참조 ${(R.cc || []).length}명`, `
    <span class="lb">보내는 계정 (다우오피스 메일)</span>${inp('report.from', '예: hongsb@pixxgen.com', 'email')}
    <div class="pcb-secure">🔒 메일 비밀번호는 웹에 저장하지 않습니다 — 발송 PC에만 암호화해 보관</div>
    <span class="lb">받는 사람</span>${people('report.to')}
    <span class="lb">참조 (CC)</span>${people('report.cc')}
    <span class="lb">제목</span>${inp('report.subject')}<div class="pcb-note">{주차} {기간} {건수} {보내는사람} 자동 치환 — 예: ${esc(emailSubject(pv, R))}</div>
    <span class="lb">보내는 사람 이름</span>${inp('report.sender', '', 'text', 'max-width:200px')}
    <span class="lb">인사말</span>${area('report.greeting', 2)}
    <span class="lb">맺음말</span>${area('report.closing', 4)}
    <span class="lb">서명</span>${area('report.signature', 2)}
    <div class="pcb-g2"><div><span class="lb">발송 요일</span>${choice('report.day', ['월', '화', '수', '목', '금'].map(d => [d, d]))}</div>
      <div><span class="lb">발송 시간</span>${inp('report.time', '', 'time', 'max-width:130px')}</div></div>
    <span class="lb">보고 범위</span>${choice('report.period', [['this', '이번 주 (월요일 ~ 발송일)'], ['last', '지난주 (월 ~ 금)']])}
    <div class="pcb-note">금요일 발송이면 '이번 주', 월요일 발송이면 '지난주'가 맞습니다.</div>
    <span class="lb">불량 사진</span>${choice('report.photo', [['thumb', '본문에 작은 사진 (추천)'], ['link', '사진 보기 링크만'], ['attach', '첨부파일로']])}
    <span class="lb">발송일이 공휴일(빨간날)이면</span>${choice('report.holidayMode', [['prev', '전 근무일에 보내기'], ['skip', '그 주는 보내지 않기'], ['next', '다음 근무일에 보내기']])}
    <span class="lb">회사 휴무일 (공휴일 말고 추가로 쉬는 날)</span>${tags('report.holidays', 'YYYY-MM-DD 입력 후 Enter')}
    <div class="pcb-note">공휴일·대체공휴일·선거일은 구글 '대한민국의 휴일' 캘린더에서 자동으로 반영됩니다${P.set.holidays_auto?.fetched_at ? ` (마지막 확인 ${esc(P.set.holidays_auto.fetched_at.slice(0, 10))})` : ' (발송 PC가 처음 실행되면 채워짐)'}. 주말은 자동 제외.</div>
    <span class="lb">앞으로 발송 일정</span>${schedHtml(nextSends(R, tmr, 8), R)}`)}
  ${sec('archive', '📗 엑셀 보관', A.on ? (A.name || '') : '저장 안 함', `
    ${choice('archive.on', [[true, '메일 보낼 때 엑셀도 저장 (사진 포함)'], [false, '저장 안 함']])}
    <span class="lb">저장 위치</span>${inp('archive.dir')}
    <span class="lb">파일 이름</span>${inp('archive.name')}<div class="pcb-note">{연도} {주차} 자동 치환 · 한 주에 한 파일</div>`)}
  ${sec('drive', '📷 사진 저장 (Google Drive)', P.token ? '연결됨' : '토큰 미입력', `
    <div class="pcb-note" style="margin-top:0">사진은 Google Drive 「PCB불량사진」 폴더에 저장되고(파일명 = 라벨 번호), DB에는 파일 ID만 남습니다. 올릴 때 긴 변 1000px로 자동 축소.</div>
    <span class="lb">업로드 창구 주소 (Apps Script 웹 앱)</span>${inp('drive.url', 'https://script.google.com/macros/s/.../exec')}
    <span class="lb">업로드 토큰</span><input type="password" id="pcbToken" placeholder="${P.token ? '● 설정됨 — 바꿀 때만 입력' : 'drive-upload/Token.gs 의 값'}" ${ro ? 'disabled' : ''}>
    <div class="pcb-note">토큰은 로그인한 사람만 읽을 수 있는 곳에 저장됩니다.</div>`)}
  ${sec('cats', '관리 구분 · 자주 쓰는 불량', D.cats.map(c => c.name).join(', '), D.cats.map((c, i) => `<div class="pcb-catbox">
      <div class="pcb-r3"><input data-path="cats.${i}.name" value="${esc(c.name)}"><input data-path="cats.${i}.sub" value="${esc(c.sub || '')}" placeholder="설명 (예: 따로 구매)"><button class="btn" data-rm="cats" data-i="${i}">삭제</button></div>
      <span class="lb">등록 화면 버튼으로 나오는 불량 내용</span>${tags(`cats.${i}.quick`)}</div>`).join('') + '<button class="btn" data-addcat="1">＋ 구분 추가</button>')}
  ${sec('people', '등록자', D.people.join(', '), tags('people'))}
  ${sec('label', '라벨 번호', '', `
    <span class="lb">앞 글자 (영문·숫자, 비우면 없음)</span>${inp('label.prefix', '없음', 'text', 'max-width:200px')}
    <span class="lb">날짜</span>${choice('label.date', [['YYMMDD', 'YYMMDD (매일 순번 새로)'], ['YYYYMMDD', 'YYYYMMDD'], ['YYMM', 'YYMM (매월 순번 새로)']])}
    <span class="lb">순번</span>${choice('label.digits', [[2, '2자리'], [3, '3자리']])}
    <div class="pcb-note">번호는 등록 화면에서 구분을 고르는 순간 DB가 발급합니다 (동시에 등록해도 겹치지 않음).</div>`)}
  ${sec('stats', '📊 통계 경고 기준', `반복 ${R.repeatWeeks}주 · 미확인 ${R.overdueDays}일`, `<div class="pcb-g2">
    <div><span class="lb">반복 불량 (같은 구분·불량 N주 연속)</span>${inp('report.repeatWeeks', '', 'number', 'max-width:90px')}</div>
    <div><span class="lb">연구소 미확인 (등록 후 N일)</span>${inp('report.overdueDays', '', 'number', 'max-width:90px')}</div></div>
    <div class="pcb-note">통계 화면에만 표시 (메일에는 안 들어감).</div>`)}</div>`;
}

const SAVE_KEY = { report: 'report', stats: 'report', archive: 'archive', drive: 'drive', cats: 'cats', people: 'people', label: 'label' };
async function saveSection(sec) {
  if (!requireEdit()) return;
  const key = SAVE_KEY[sec], c = sb();
  const { error } = await c.from('pcb_settings').upsert({ key, value: P.draft[key], updated_at: new Date().toISOString() });
  if (error) { toast('설정 저장 실패: ' + error.message, 'er'); return; }
  P.set[key] = structuredClone(P.draft[key]);
  if (sec === 'drive') {
    const t = $('pcbToken')?.value.trim();
    if (t) {
      const r = await c.from('pcb_secrets').upsert({ key: 'drive_token', value: t });
      if (r.error) { toast('토큰 저장 실패: ' + r.error.message, 'er'); return; }
      P.token = t;
    }
  }
  toast('설정 저장됨', 'ok'); renderPCB();
}

// ═══ 등록 (편집 모드) — 탭 아래 바로 등록 줄에서 구분 선택 → 오른쪽 서랍에서 내용 입력 → 「등록」 때 번호 발급 ═══
//   잘못 눌러도 등록 전에는 아무것도 안 남음. 번호는 등록 순간 DB가 잠금 후 발급(동시에 눌러도 안 겹침).
let G = null;   // { cat, rec, part, by, sym, note, photos(새 dataURL), boards, busy, done }
const lastBy = () => { try { return localStorage.getItem('pcb_by'); } catch (e) { return null; } };

function renderStrip() {
  const el = $('pcbStrip'); if (!el) return;
  const n = P.rows.filter(r => String(r.found_date) === ymd(new Date())).length;
  el.innerHTML = `<span class="t">🔴 PCB 불량 등록</span>${P.set.cats.map((c, i) => `<button class="pcb-sc" data-scat="${i}">${esc(c.name)}</button>`).join('')}
    <span class="sp"></span><span class="recent">${P.lastLabel ? `방금 <b>${esc(P.lastLabel)}</b> 등록 · ` : ''}오늘 ${n}건</span>`;
}

export async function openPcbGuide(opts = {}) {
  if (!requireEdit()) return;
  if (!P.ready) await loadAll();
  if (P.missing) { toast('PCB 불량 DB가 아직 준비되지 않았어요', 'er'); return; }
  G = { cat: null, rec: null, ver: '', sn: '', by: lastBy() || P.set.people[0] || '', sym: [], act: {}, adding: false, nh: !!opts.nohist, nhD: ymd(new Date()), nhW: lastVendor(), nhT: '', note: '', photos: [], boards: opts.boards || null };
  if (opts.resume) {
    const r = P.rows.find(x => x.id === opts.resume);
    Object.assign(G, { rec: r, cat: r.cat, by: r.reporter || G.by, sym: (r.symptoms || []).filter(x => x !== '기타'), act: { ...(r.actions || {}) }, note: r.note || '' });
    setPart(G, r.part_sn);
  } else if (opts.cat) setCat(opts.cat);
  $('pcbGuideBg').classList.add('show'); $('pcbGuide').classList.add('show');
  renderGuide();
}
function setCat(cat) {
  if (G.cat !== cat) { G.sym = []; G.adding = false; }   // 구분마다 불량 버튼 목록이 다름
  const keep = partOf(G); G.cat = cat; setPart(G, G.boards?.[cat] ?? keep);
}
function closeGuide() {
  if (G?.busy) return;
  $('pcbGuideBg').classList.remove('show'); $('pcbGuide').classList.remove('show'); G = null;
  renderStrip(); if (state.curTab === 'pcb') renderPCB();
}
const showErr = m => { const e = $('pgErr'); if (e) { e.textContent = m; e.style.display = 'block'; e.scrollIntoView({ block: 'nearest' }); } };
// 다시 그리기 전에 입력 중인 값 보존
function grab() {
  if (!G) return;
  if ($('pgNote')) G.note = $('pgNote').value;
  for (const k of ['ver', 'sn']) if ($('pg_' + k)) G[k] = $('pg_' + k).value.trim();
  if ($('pgBy')) G.by = $('pgBy').value;
  if ($('pgNhD')) { G.nhD = $('pgNhD').value; G.nhW = $('pgNhW').value.trim(); }
  document.querySelectorAll('#pcbGuide [data-ai]').forEach(i => { G.act[i.dataset.ai] = i.value.trim(); });
}

// 종류별로 묶은 불량 유형 버튼
function typeHtml(cat) {
  const all = [...new Set([...(cat.quick || []), ...G.sym])], rest = new Set(all);
  const groups = Object.entries(TYPE_GROUPS[cat.name] || {}).map(([g, a]) => [g, a.filter(x => rest.delete(x))]);
  groups.push([groups.length ? '직접 추가' : '', [...rest]]);
  return groups.filter(g => g[1].length).map(([g, a]) => `<div class="pd-tg"><small>${esc(g)}</small><div class="pg-chips">${a.map(q => `<button data-gq="${esc(q)}" class="${G.sym.includes(q) ? 'on' : ''}">${esc(q)}</button>`).join('')}</div></div>`).join('')
    + (G.adding ? `<div class="pd-in"><input class="w" id="pgNewType" maxlength="20" placeholder="새 불량 유형" aria-label="새 불량 유형"><button class="btn btn-pr" data-g="typeok">추가</button><button class="btn" data-g="typeno">취소</button></div><div class="pcb-note">${esc(cat.name)} 목록에 저장되어 다음부터 모두가 쓸 수 있습니다.</div>`
      : '<button class="btn" data-g="typenew">＋ 없는 유형 직접 추가</button>');
}
// 새 유형 저장 — 다른 사람이 방금 고친 목록을 덮지 않게 최신 목록을 다시 읽어 한 개만 붙임
async function addType() {
  const t = $('pgNewType').value.trim().replace(/\s+/g, ' '), key = x => x.replace(/\s/g, ''), s = G;
  if (!t) return;
  const { data, error } = await sb().from('pcb_settings').select('value').eq('key', 'cats').single();
  if (error) return showErr('유형 추가 실패: ' + error.message);
  const c = data.value.find(x => x.name === s.cat);
  if (!c) return showErr('유형 추가 실패: 설정에 이 구분이 없어요');
  let name = (c.quick ??= []).find(x => key(x) === key(t));
  if (!name) {
    name = t; c.quick.push(t);
    const r = await sb().from('pcb_settings').upsert({ key: 'cats', value: data.value, updated_at: new Date().toISOString() });
    if (r.error) return showErr('유형 추가 실패: ' + r.error.message);
  }
  P.set.cats = data.value;
  if (G !== s) return;
  grab(); s.adding = false;
  if (!s.sym.includes(name)) s.sym.push(name);
  renderGuide();
}
// 발송 전 조치 4칸
function actForm() {
  const a = G.act;
  const chip = (k, v, t) => `<button data-gact="${k}" data-v="${v}" class="${a[k] === v ? 'on' : ''}">${t}</button>`;
  const inp = (k, ph, cls = '', num = false) => `<input ${num ? 'type="number" min="0" step="any"' : 'maxlength="40"'} class="${cls}" data-ai="${k}" value="${esc(a[k] ?? '')}" placeholder="${ph}" aria-label="${ph}">`;
  const did = k => `<div class="pg-chips">${chip(k, 'same', '했음 · 증상 동일')}${k === 'sw' ? chip(k, 'fixed', '교체하니 양품') : ''}${chip(k, 'no', '못 함')}${chip(k, 'na', '해당 없음')}</div>`;
  return `<div class="pd-act"><h4>발송 전 조치</h4>
    <div class="row"><b>1. 마이컴 초기화 <small>메인보드 플래시메모리 초기화</small></b>${did('mc')}${a.mc === 'same' ? `<div class="pd-in">${inp('mcN', '1', '', true)}회</div>` : ''}</div>
    <div class="row"><b>2. 펌웨어 업로드 <small>초기화한 뒤 최신 버전으로</small></b>${did('fw')}${a.fw === 'same' ? `<div class="pd-in">${inp('fwV', '올린 버전 (선택)', 'w')}</div>` : ''}</div>
    <div class="row"><b>3. 정상 보드로 교체해 확인</b>${did('sw')}${a.sw === 'same' || a.sw === 'fixed' ? `<div class="pd-in">${inp('swT', '무엇을 몇 번 (예: OLED 보드 2회)', 'w')}</div>` : ''}</div>
    <div class="row"><b>4. 전류값</b><div class="pg-chips">${chip('cur', 'done', '측정함')}${chip('cur', 'none', '값이 안 나옴')}${chip('cur', 'no', '못 잼')}</div>
      ${a.cur === 'done' || a.cur === 'none' ? `<div class="pd-in"><span>입력 전압</span>${inp('v', '전압', '', true)} V</div>` : ''}
      ${a.cur === 'done' ? `<div class="pd-in"><span>전류</span>${inp('b1', '최소', '', true)} ~ ${inp('b2', '최대', '', true)} mA</div><div class="pcb-note">값이 흔들리면 가장 낮은 값과 높은 값을 적으세요.</div>` : ''}</div>
    ${actionNo(a) ? `<div class="pd-in">${inp('why', '못 한 이유', 'w')}</div>` : ''}</div>`;
}
// 이력 없는 수리품 — 조치 칸 대신 입고일 · 업체 · 테스트 결과만
function nhForm() {
  const s = G, chip = (v, t) => `<button data-gnh="${v}" class="${s.nhT === v ? 'on' : ''}">${t}</button>`;
  return `<div class="pd-act"><h4>입고 · 테스트</h4>
    <div class="pd-2"><div><label class="pd-l" for="pgNhD">입고일</label><input type="date" id="pgNhD" value="${esc(s.nhD)}" max="${ymd(new Date())}"></div>
      <div><label class="pd-l" for="pgNhW">수리한 업체</label><input id="pgNhW" value="${esc(s.nhW)}" maxlength="30"></div></div>
    <label class="pd-l">테스트 결과</label><div class="pg-chips">${chip('ok', '정상')}${chip('ng', '증상 동일')}${chip('wait', '아직 안 함')}</div></div>`;
}

function renderGuide() {
  const s = G, box = $('pcbGuide'), top = box.querySelector('.pd-body')?.scrollTop || 0;
  box.classList.toggle('wide', !s.done && !!s.cat);   // 내용 적는 단계만 넓은 창 (CSS, 1000px 이상)
  if (s.done) {   // 등록 끝 → 라벨에 쓸 번호를 크게, 확인을 받고 닫음
    box.innerHTML = `<div class="pd-head"><small>${esc(s.rec.cat)} · 등록 완료</small><div class="pd-q">라벨에 이 번호를 쓰세요</div></div>
      <div class="pd-body pd-labelstep">
        <div class="pd-bignum">${esc(s.rec.label)}</div>
        <ol class="pd-do"><li>라벨프린터에 <b>${esc(s.rec.label)}</b> 입력</li><li>출력해서 불량품에 붙이기</li><li>불량품은 불량 보관함에</li></ol>
      </div>
      <div class="pd-foot"><button class="pg-go" data-g="labelok">✓ 라벨 붙였어요 — 확인</button></div>`;
    return;
  }
  if (!s.cat) {   // 구분 고르기 (생산관리대장 우클릭으로 들어온 경우)
    box.innerHTML = `<div class="pd-head"><small>${s.nh ? '이력 없는 수리품 등록' : 'PCB 불량 등록'}</small><div class="pd-q">${s.nh ? '어떤 보드인가요?' : '무엇이 불량인가요?'}</div><div class="pd-tip">고른 뒤 불량 내용을 적고 「등록」을 누르면 라벨 번호가 나옵니다</div></div>
      <div class="pd-body"><div class="pd-cats">${P.set.cats.map((c, i) => `<button data-gcat="${i}">${esc(c.name)}</button>`).join('')}</div>
        ${s.boards ? '<div class="pcb-note">생산관리대장의 버전·S/N을 가져옵니다</div>' : ''}</div>
      <div class="pd-foot"><button class="btn" data-g="close">취소</button></div>`;
    return;
  }
  const cat = P.set.cats.find(c => c.name === s.cat) || { quick: [] };
  const old = s.rec?.photos || [], canPhoto = P.set.drive?.url && P.token;
  const head = s.rec
    ? `<div class="pd-head"><small>${esc(s.rec.cat)} · 라벨 번호</small><div class="pd-num">${esc(s.rec.label)}</div></div>`
    : s.nh ? '<div class="pd-head"><small>이력 없는 수리품 등록</small><div class="pd-q">업체에서 바로 온 보드</div><div class="pd-tip">등록하면 라벨 번호가 나옵니다 · 재입고 단계부터 기록되고 새 불량 건수에는 안 들어갑니다</div></div>'
    : `<div class="pd-head"><small>PCB 불량 등록</small><div class="pd-q">불량 내용을 적고 「등록」</div><div class="pd-tip">등록을 누르면 라벨 번호가 나옵니다 · 취소하면 아무것도 안 남아요</div></div>`;
  box.innerHTML = `${head}
    <div class="pd-body"><div class="pd-c1">
      ${s.rec ? '' : `<label class="pd-l">구분 (잘못 골랐으면 바꾸세요)</label>
        <div class="pd-seg">${P.set.cats.map((c, i) => `<button data-gcat="${i}" class="${c.name === s.cat ? 'on' : ''}" ${s.busy ? 'disabled' : ''}>${esc(c.name)}</button>`).join('')}</div>`}
      <label class="pd-l">${s.nh ? '어떤 불량으로 수리한 보드인가요?' : '어떤 불량인가요? (여러 개)'}</label>
      ${typeHtml(cat)}
      <textarea id="pgNote" rows="2" placeholder="내용 메모 (선택)">${esc(s.note)}</textarea>
      <div class="pd-2">${(PART_F[s.cat] || ['ver', 'sn']).map(k => `<div><label class="pd-l" for="pg_${k}">${k === 'ver' ? '보드 버전' : 'S/N'}${s.nh ? ' (선택)' : ''}</label><input id="pg_${k}" value="${esc(s[k])}" maxlength="40" placeholder="${k === 'ver' ? '예: V4.76' : s.cat === 'CPU' ? '예: CPU30412' : '예: M172611A-0119'}"></div>`).join('')}
        <div><label class="pd-l">등록자</label><select id="pgBy">${P.set.people.map(p => `<option ${p === s.by ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select></div></div>
      </div><div class="pd-c2">
      ${s.nh ? nhForm() : actForm()}
      <label class="pd-l">사진 (선택)</label>
      ${canPhoto ? `<div class="pg-photo">${old.map(p => `<img src="${thumb(p.id, 200)}" alt="등록된 사진">`).join('')}${s.photos.map(p => `<img src="${p}" alt="새 사진">`).join('')}
        <label class="add">📷 사진 추가<input type="file" accept="image/*" capture="environment" id="pgFile" multiple hidden></label></div>`
        : '<div class="pcb-note">사진 업로드가 아직 설정되지 않았어요 (설정 › 사진 저장)</div>'}
      <div class="pg-warn" id="pgErr"></div>
    </div></div>
    <div class="pd-foot"><button class="btn" data-g="close" ${s.busy ? 'disabled' : ''}>${s.rec ? '닫기' : '취소'}</button>
      <button class="pg-go" data-g="save" ${s.busy ? 'disabled' : ''}>${s.busy || (s.rec ? '저장 ✓' : '등록 → 라벨 번호 받기')}</button></div>`;
  box.querySelector('.pd-body').scrollTop = top;   // 칸을 누를 때마다 맨 위로 튀지 않게
  $('pgFile')?.addEventListener('change', e => [...e.target.files].forEach(addPhoto));
}

// 사진은 긴 변 1000px JPEG로 줄여서 올림 (폰 사진 그대로면 수 MB)
const shrink = file => new Promise((ok, no) => {
  const img = new Image();
  img.onload = () => {
    const k = Math.min(1, 1000 / Math.max(img.width, img.height)), c = document.createElement('canvas');
    c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    URL.revokeObjectURL(img.src);
    ok(c.toDataURL('image/jpeg', 0.7));
  };
  img.onerror = no;
  img.src = URL.createObjectURL(file);
});
function addPhoto(file) {
  shrink(file).then(d => { if (!G) return; grab(); G.photos.push(d); renderGuide(); }, () => toast('사진을 읽지 못했어요', 'er'));
}

async function uploadPhoto(label, n, dataUrl) {
  const res = await fetch(P.set.drive.url, { method: 'POST', body: JSON.stringify({ token: P.token, label, n, data: dataUrl.split(',')[1] }) });
  const j = await res.json();
  if (!j.ok) throw new Error(j.error);
  return { id: j.id, name: j.name };
}

async function save() {
  const s = G; grab();
  const isNew = !s.rec, left = actionLeft(s.act) || (s.act.cur === 'done' && !s.act.v ? 1 : 0);   // 새 등록은 전압도 필수, 옛 건은 전류만 있어도 됨
  if (isNew && !s.sym.length) return showErr('불량 유형을 골라주세요 — 없으면 「＋ 없는 유형 직접 추가」');
  if (!s.sym.length && !s.note.trim()) return showErr('불량 내용을 하나 고르거나 적어주세요');
  const miss = (PART_F[s.cat] || []).filter(k => !s[k]).map(k => (k === 'ver' ? '보드 버전' : 'S/N'));
  if (isNew && !s.nh && miss.length) return showErr(`${miss.join(' · ')}을 적어주세요`);
  if (s.nh && (!s.nhD || !s.nhT)) return showErr('입고일과 테스트 결과를 골라주세요');
  if (isNew && !s.nh && left) return showErr(`발송 전 조치가 ${left}개 남았어요 — 못 했으면 「못 함」을 고르세요 (측정함이면 전압 · 전류값까지)`);
  if (isNew) {   // 여기서 처음으로 번호 발급
    try { localStorage.setItem('pcb_by', s.by); } catch (e) { /* 저장 막힌 브라우저면 매번 선택 */ }
    s.busy = '번호 발급 중…'; renderGuide();
    const { data, error } = await sb().rpc('pcb_issue_label', { p_cat: s.cat, p_part: partOf(s), p_reporter: s.by });
    if (error) { s.busy = false; renderGuide(); return showErr('등록 실패: ' + error.message); }
    s.rec = data; upsertRow(data);
  }
  const photos = [...(s.rec.photos || [])];
  let failed = 0;
  for (let i = 0; i < s.photos.length; i++) {
    s.busy = `사진 올리는 중 ${i + 1}/${s.photos.length}…`; renderGuide();
    try { photos.push(await uploadPhoto(s.rec.label, photos.length + 1, s.photos[i])); } catch (e) { failed++; console.error(e); }
  }
  s.busy = '저장 중…'; renderGuide();
  const patch = { symptoms: s.sym.length ? s.sym : ['기타'], note: s.note.trim() || null, photos, part_sn: partOf(s) || null, incomplete: false };
  if (s.rec.actions || Object.values(s.act).some(Boolean)) patch.actions = s.act;
  if (s.nh && !s.rec.moves) {   // 재입고부터 시작하는 이력
    const moves = [{ k: 'in', d: s.nhD, w: s.nhW, nh: true }, ...(s.nhT === 'wait' ? [] : [{ k: s.nhT, d: ymd(new Date()) }])];
    Object.assign(patch, { moves, ...legacyOf(moves) });
  }
  if (s.by && s.by !== s.rec.reporter) patch.reporter = s.by;
  const rec = await updateRow(s.rec.id, patch);
  s.busy = false;
  if (!rec) return renderGuide();   // 번호는 이미 발급됨 → 다시 누르면 내용만 저장
  s.photos = [];
  if (failed) toast(`사진 ${failed}장은 올리지 못했어요 — 목록에서 「내용·사진 수정」으로 다시 올려주세요`, 'er');
  P.lastLabel = rec.label; s.rec = rec;
  if (isNew) { s.done = true; return renderGuide(); }
  toast(`${rec.label} 저장됨`, 'ok'); closeGuide();
}

// ═══ 메일 링크(#pcb?q=라벨)로 들어오면 바로 검색 ═══
function handleHash() {
  const m = location.hash.match(/^#pcb(?:\?q=([^&]+))?/);
  if (!m) return;
  P.sub = 'home'; P.q = m[1] ? decodeURIComponent(m[1]) : '';
  const hit = P.rows.find(r => r.label === P.q); if (hit) P.open = hit.id;
  document.querySelector('.tab[data-tab="pcb"]')?.click();
}

// ═══ 초기화 ═══
// 사진 크게 보기 — 구글 드라이브 새 창은 느려서 이 화면에서 바로 확대. ← → 로 넘기고 Esc · 바깥 클릭으로 닫음
let Z = null;   // { ph, i }
function zoom(ph, i) {
  let bg = $('pcbZoom');
  if (!bg) {
    bg = Object.assign(document.createElement('div'), { id: 'pcbZoom', className: 'pcb-zoom' });
    document.body.appendChild(bg);
    bg.addEventListener('click', e => { const d = e.target.closest('[data-zi]'); if (d) zoom(Z.ph, Z.i + +d.dataset.zi); else if (!e.target.closest('a')) { bg.classList.remove('show'); Z = null; } });
    document.addEventListener('keydown', e => { if (!Z) return; if (e.key === 'Escape') { bg.classList.remove('show'); Z = null; } else if (e.key === 'ArrowRight') zoom(Z.ph, Z.i + 1); else if (e.key === 'ArrowLeft') zoom(Z.ph, Z.i - 1); else return; e.preventDefault(); e.stopPropagation(); }, true);   // capture: 목록(v-pcb)이 keydown을 막아서
  }
  i = (i + ph.length) % ph.length; Z = { ph, i };
  const many = ph.length > 1;
  bg.innerHTML = `${many ? '<button data-zi="-1" aria-label="이전 사진">‹</button>' : ''}<img src="${thumb(ph[i].id, 1600)}" alt="불량 사진 ${i + 1}">${many ? '<button data-zi="1" aria-label="다음 사진">›</button>' : ''}
    <div class="pcb-zbar">${many ? `${i + 1} / ${ph.length} · ` : ''}<a href="https://drive.google.com/file/d/${encodeURIComponent(ph[i].id)}/view" target="_blank" rel="noopener">원본 열기</a> · 닫기 Esc</div>`;
  bg.classList.add('show');
}

export async function initPCB() {
  const v = $('v-pcb'), bg = $('pcbGuideBg');
  if (!v || !bg) return;
  $('pcbStrip')?.addEventListener('click', e => { const b = e.target.closest('[data-scat]'); if (b) openPcbGuide({ cat: P.set.cats[+b.dataset.scat].name }); });

  v.addEventListener('click', e => {   // 사진: 새 창 대신 확대 (Ctrl · 가운데 클릭은 예전처럼 새 창)
    const a = e.target.closest('[data-zoom]'); if (!a || e.ctrlKey || e.metaKey) return;
    const [id, i] = a.dataset.zoom.split(':'), r = P.rows.find(x => String(x.id) === id);
    if (r?.photos?.length) { e.preventDefault(); zoom(r.photos, +i); }
  });
  v.addEventListener('click', async e => {
    if (e.target.classList.contains('pcb-ck')) return;   // 체크박스는 change에서 — 행 펼치기로 새지 않게
    const t = e.target.closest('[data-sub],[data-fcat],[data-fmv],[data-print],[data-memo],[data-snap],[data-mvk],[data-mvundo],[data-nohist],[data-selclear],[data-open],[data-res],[data-ressave],[data-savelab],[data-resume],[data-del],[data-goto],[data-set],[data-rm],[data-addperson],[data-addcat],[data-save]');
    if (!t) return;
    const d = t.dataset;
    if (d.fmv !== undefined) { P.fMv = d.fmv; return renderFeed(); }
    if (d.print !== undefined) { const rs = P.rows.filter(r => P.sel.has(r.id)); return rs.length && printLabels(rs); }
    if (d.ressave) return saveRes(+d.ressave, t.closest('[data-resform]'));
    if (d.res !== undefined) { P.res = +d.res || null; return renderFeed(); }
    if (d.mvk) return doMove(d.mvid ? [+d.mvid] : [...P.sel], d.mvk);
    if (d.mvundo !== undefined) return undoMove(d.mvundo ? [+d.mvundo] : [...P.sel]);
    if (d.nohist !== undefined) return openPcbGuide({ nohist: true });
    if (d.memo !== undefined) return copyErpMemo();
    if (d.snap !== undefined) return snapSel();
    if (d.selclear !== undefined) { P.sel.clear(); return renderFeed(); }
    if (d.sub) { P.sub = d.sub; P.draft = null; return renderPCB(); }
    if (d.fcat !== undefined) { P.fCat = d.fcat; return renderHome($('pcbWrap')); }
    if (d.goto) { P.sub = 'home'; P.q = d.goto; const h = P.rows.find(r => r.label === d.goto); P.open = h?.id ?? null; $('pcbWrap').innerHTML = ''; return renderPCB(); }
    if (d.open) { P.open = P.open === +d.open ? null : +d.open; return renderFeed(); }
    if (d.savelab) { const ta = v.querySelector(`[data-labnote="${d.savelab}"]`); if (await updateRow(+d.savelab, { lab_note: ta.value.trim() || null })) { toast('메모 저장됨', 'ok'); P.open = null; renderFeed(); } return; }
    if (d.resume) return openPcbGuide({ resume: +d.resume });
    if (d.del) {
      if (!requireEdit()) return;
      const r = P.rows.find(x => x.id === +d.del);
      return customConfirm(`${r.label} 기록을 삭제할까요? (사진 파일은 Drive에 남습니다)`, async () => {
        const { error } = await sb().from('pcb_defects').delete().eq('id', r.id);
        if (error) return toast('삭제 실패: ' + error.message, 'er');
        P.rows = P.rows.filter(x => x.id !== r.id); updateCount(); renderFeed(); toast('삭제됨', 'info');
      });
    }
    // 설정 화면
    const D = P.draft; if (!D) return;
    const keepOpen = () => { P.openSet = t.closest('details')?.dataset.sec || P.openSet; renderSet($('pcbWrap')); };
    if (d.set) { setPath(D, d.set, JSON.parse(d.val)); return keepOpen(); }
    if (d.rm) { getPath(D, d.rm).splice(+d.i, 1); return keepOpen(); }
    if (d.addperson) { if (!getPath(D, d.addperson)) setPath(D, d.addperson, []); getPath(D, d.addperson).push({ name: '', email: '' }); return keepOpen(); }
    if (d.addcat) { D.cats.push({ name: '새 구분', sub: '', quick: [] }); return keepOpen(); }
    if (d.save) return saveSection(d.save);
  });
  v.addEventListener('change', async e => {
    const t = e.target;
    if (t.dataset.sel) { t.checked ? P.sel.add(+t.dataset.sel) : P.sel.delete(+t.dataset.sel); return renderFeed(); }
    if (t.dataset.selall !== undefined) { search().slice(0, 300).forEach(r => (t.checked ? P.sel.add(r.id) : P.sel.delete(r.id))); return renderFeed(); }
    if (!P.draft || !t.dataset.path) return;
    setPath(P.draft, t.dataset.path, t.type === 'number' ? +t.value : t.value);
  });
  v.addEventListener('keydown', e => {
    e.stopPropagation();   // 그리드 단축키로 새지 않게
    const t = e.target;
    if (e.key === 'Enter' && t.dataset.add && t.value.trim() && !e.isComposing) {
      e.preventDefault();
      const arr = getPath(P.draft, t.dataset.add); arr.push(t.value.trim());
      P.openSet = t.closest('details')?.dataset.sec || P.openSet; renderSet($('pcbWrap'));
      v.querySelector(`[data-add="${t.dataset.add}"]`)?.focus();
    }
  });
  v.addEventListener('toggle', e => { if (e.target.open) P.openSet = e.target.dataset.sec; }, true);

  // 등록 서랍
  const box = $('pcbGuide');
  box.addEventListener('click', e => {
    if (!G) return;
    const t = e.target.closest('[data-g],[data-gcat],[data-gq],[data-gact],[data-gnh]'); if (!t || G.busy) return;
    if (t.dataset.gnh) { grab(); G.nhT = t.dataset.gnh; return renderGuide(); }
    if (t.dataset.gact) { grab(); const k = t.dataset.gact, v = t.dataset.v; G.act[k] = G.act[k] === v ? '' : v; return renderGuide(); }
    if (t.dataset.g === 'typenew' || t.dataset.g === 'typeno') { grab(); G.adding = t.dataset.g === 'typenew'; renderGuide(); $('pgNewType')?.focus(); return; }
    if (t.dataset.g === 'typeok') return addType();
    if (t.dataset.gcat !== undefined) { grab(); setCat(P.set.cats[+t.dataset.gcat].name); return renderGuide(); }
    if (t.dataset.gq !== undefined) { grab(); const q = t.dataset.gq; G.sym = G.sym.includes(q) ? G.sym.filter(x => x !== q) : [...G.sym, q]; return renderGuide(); }
    if (t.dataset.g === 'close') return closeGuide();
    if (t.dataset.g === 'labelok') { toast(`${G.rec.label} 등록 완료 — 불량품은 불량 보관함에 넣어주세요`, 'ok'); return closeGuide(); }
    if (t.dataset.g === 'save') return save();
  });
  box.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') closeGuide(); if (e.key === 'Enter' && e.target.id === 'pgNewType' && !e.isComposing) addType(); });
  bg.addEventListener('click', closeGuide);

  // 보기 ↔ 편집 모드가 바뀌면 목록 버튼을 다시 그림 (editmode.js가 body.edit-mode 토글, 등록 줄은 CSS로 숨김)
  let mode = state.editMode;
  new MutationObserver(() => {
    if (state.editMode === mode) return;
    mode = state.editMode;
    if (!mode && G) { G.busy = false; closeGuide(); }
    if (state.curTab === 'pcb') renderPCB();
  }).observe(document.body, { attributes: true, attributeFilter: ['class'] });

  await loadAll();
  renderStrip();
  if (state.curTab === 'pcb') renderPCB();
  handleHash();
  window.addEventListener('hashchange', handleHash);
}
