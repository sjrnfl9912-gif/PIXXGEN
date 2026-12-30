// ═══════════════════════════════════════
// TABLE RENDERING (Full rewrite)
// ═══════════════════════════════════════
import { SHIP_FIELDS, SHIP_HEADS, PROD_FIELDS, PROD_HEADS, MERGE_HEADS, MERGE_VC_START, TFTM_FIELDS, TFTM_HEADS } from '../config.js';
import { state, markDupDirty, rebuildTft, rebuildDetTft, invalidateOtherTabs } from '../state.js';
import { dbInsert, dbBulkInsert, dbUpdate, dbFetchAll, dbDelete } from '../db.js';
import { toast } from '../services/ui.js';
import { saveCache } from '../services/storage.js';
import { cellHtml, refreshModelOpts, hlText, qTerms, matchQ } from './cell.js';
import { DATE_FIELDS, normDate, normField } from './date.js';
import { suggestPairs, describeFix } from './fuzzy.js';
import { mountRows } from './lazy.js';
import { requireEdit } from '../services/editmode.js';
import { applyColView, hasColSort, colViewKey, headMark } from './colview.js';
import { getAudit, hasProblem, auditCount, logFixes, renderAuditQueue, isAuditQueueOpen, FLABEL } from './audit-ui.js';
// 출하 대장 엑셀은 해마다 새 폴더 · 새 파일
const shipXlsx = () => { const y = new Date().getFullYear(); return `\\\\SERVER03\\Fab_Sync\\1. 재고\\${y}년 출하이력\\${y}년 통합 출하 이력.xlsx`; };

function colL(n) { let s = ''; while (n >= 0) { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } return s; }
function esc(v) { if (v == null) return ''; return String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

// S/N 셀 클릭 → 클립보드 복사 (파일 탐색기 등 다른 창에 붙여넣기용)
function legacyCopyText(text) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta); ta.focus(); ta.select();
    const r = document.execCommand('copy'); document.body.removeChild(ta); return r;
  } catch (e) { return false; }
}
export function copyCellText(text) {
  text = String(text || '').trim();
  if (!text) return;
  const ok = () => toast('복사됨: ' + text, 'ok');
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(ok).catch(() => { if (legacyCopyText(text)) ok(); });
  } else if (legacyCopyText(text)) { ok(); }
}
function vl(v, key) { if (!key) return '<span style="color:#ccc;font-size:9px">-</span>'; if (!v) return '<span style="color:#d97706;font-size:9px">매칭없음</span>'; return '<input class="c vl" value="' + esc(v) + '" readonly tabindex="-1">'; }

// Duplicate detection
const SHIP_SN_FIELDS = ['detector_sn', 'cbbox_sn'];
const PROD_SN_FIELDS = ['tft_sn', 'cpu_sn', 'main_board_sn', 'aed_sn'];

function findDups(arr, snFields) {
  const result = {};
  snFields.forEach(f => {
    const counts = {};
    arr.forEach(r => { const v = r[f]; if (v && String(v).trim()) counts[String(v).trim()] = (counts[String(v).trim()] || 0) + 1; });
    result[f] = new Set(Object.keys(counts).filter(k => counts[k] > 1));
  });
  return result;
}
function rowHasDup(row, dups, snFields) { return snFields.some(f => row[f] && dups[f] && dups[f].has(String(row[f]).trim())); }
function isDupCell(f, v, dups) { return v && dups[f] && dups[f].has(String(v).trim()); }

// 중복 S/N 행을 같은 S/N끼리 묶어 정렬하고, 각 그룹의 시작 위치를 표시.
//  - sorted     : 같은 S/N끼리 인접하도록 정렬된 행 배열
//  - groupStart : 새 그룹이 시작되는 정렬 인덱스 집합 (그룹 사이 구분선용)
function groupDupRows(rows, snFields, dups) {
  const keyOf = r => {
    for (const f of snFields) {
      const v = r[f];
      if (v && dups[f] && dups[f].has(String(v).trim())) return f + ' ' + String(v).trim();
    }
    return '~~~';
  };
  const sorted = rows.slice().sort((a, b) => {
    const ka = keyOf(a), kb = keyOf(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const groupStart = new Set();
  let i = 0;
  while (i < sorted.length) {
    groupStart.add(i);
    const k = keyOf(sorted[i]);
    let j = i + 1;
    while (j < sorted.length && keyOf(sorted[j]) === k) j++;
    i = j;
  }
  return { sorted, groupStart };
}

export function updateDupCounts() {
  if (!state.dupDirty) return;
  state.dupDirty = false;
  state.shipDups = findDups(state.shipD, SHIP_SN_FIELDS);
  state.prodDups = findDups(state.prodD, PROD_SN_FIELDS);
  const sCnt = state.shipD.filter(r => rowHasDup(r, state.shipDups, SHIP_SN_FIELDS)).length;
  const pCnt = state.prodD.filter(r => rowHasDup(r, state.prodDups, PROD_SN_FIELDS)).length;
  const dc1 = document.getElementById('dupCnt1'), dc2 = document.getElementById('dupCnt2');
  if (dc1) { dc1.textContent = sCnt; dc1.style.display = sCnt ? '' : 'none'; }
  if (dc2) { dc2.textContent = pCnt; dc2.style.display = pCnt ? '' : 'none'; }
}

// Header rendering
const _headCache = {};
function mkHead(thId, tbId, heads, vcStart, fields) {
  const cacheKey = tbId + (vcStart ?? '') + colViewKey(tbId);
  const th = document.getElementById(thId);
  if (_headCache[thId] === cacheKey && th && th.childElementCount) return;
  _headCache[thId] = cacheKey;
  if (!th) return;
  let h1 = '<tr><th class="corner" data-action="select-all" data-tb="' + tbId + '"></th>';
  for (let i = 0; i < heads.length; i++) h1 += '<th class="al" data-col-idx="' + (i + 1) + '" data-tb="' + tbId + '">' + colL(i) + '</th>';
  h1 += '</tr><tr><th style="width:30px;background:#2a3a52">\u3000</th>';
  for (let i = 0; i < heads.length; i++) {
    const vc = vcStart !== undefined && i >= vcStart;
    h1 += '<th' + (vc ? ' class="vc"' : '') + '>' + heads[i].replace(/\n/g, '<br>') + (vc ? '<span class="sub">← 자동</span>' : '')
      + (fields ? headMark(tbId, fields[i]) : '') + '</th>';
  }
  th.innerHTML = h1 + '</tr>';
}

// ═══ RENDER FUNCTIONS ═══
export function renderShipmentTable() {
  updateDupCounts();
  const q = (document.getElementById('q1')?.value || '').toLowerCase();
  let d = state.shipD;
  if (state.shipFilt !== 'all') d = d.filter(r => r.product_name && r.product_name.toUpperCase().includes(state.shipFilt));
  const terms = qTerms(q);
  if (terms.length) d = d.filter(r => Object.values(r).some(v => matchQ(v, terms)));
  notifyMissing('ship', terms, state.shipD);
  let groupInfo = null;
  if (state.dupMode.ship) {
    d = d.filter(r => rowHasDup(r, state.shipDups, SHIP_SN_FIELDS));
    groupInfo = groupDupRows(d, SHIP_SN_FIELDS, state.shipDups);
    d = groupInfo.sorted;
  }
  d = applyColView('b1', d, (r, f) => r[f], !state.dupMode.ship);   // 열 제목 ▾ 정렬·필터 (중복 묶음 보기에선 필터만)
  state.shipFiltered = d;
  const p1 = document.getElementById('p1'), cnt1 = document.getElementById('cnt1');
  if (p1) p1.textContent = d.length + '건';
  if (cnt1) cnt1.textContent = state.shipD.length;
  mkHead('th1', 'b1', SHIP_HEADS, undefined, SHIP_FIELDS);
  const rows = [];
  for (let i = 0; i < d.length; i++) {
    const r = d[i];
    const trCls = (groupInfo && i > 0 && groupInfo.groupStart.has(i)) ? ' class="grp-start"' : '';
    const cells = ['<tr data-id="' + esc(r._id) + '"' + trCls + '><td class="rn" data-row-idx="' + i + '" data-tb="b1">' + (i + 1) + '</td>'];
    for (let j = 0; j < SHIP_FIELDS.length; j++) {
      const f = SHIP_FIELDS[j], dup = isDupCell(f, r[f], state.shipDups);
      cells.push(cellHtml(r._id, 's', f, r[f], dup ? 'dup-cell' : '', q));
    }
    cells.push('</tr>');
    rows.push(cells.join(''));
  }
  mountRows('b1', rows, [state.shipFilt, q, state.dupMode.ship, colViewKey('b1')].join('|'));
  state.tabRendered.ship = true;
}

// 완제품 제작완료일에서 연도(앞 4자리)를 뽑음. "2025", "2025-03-14" 모두 → "2025"
function prodYear(r) {
  const y = String(r.completed_date || '').trim().slice(0, 4);
  return /^\d{4}$/.test(y) ? y : '';
}

// 생산관리대장 연도 필터 칩을 데이터 기준으로 자동 생성 (연도 집합이 바뀔 때만 DOM 갱신)
function refreshProdYearChips() {
  const box = document.getElementById('prodYearChips');
  if (!box) return;
  const years = [...new Set(state.prodD.map(prodYear).filter(Boolean))].sort().reverse();
  const sig = years.join(',');
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  // 선택돼 있던 연도가 더 이상 존재하지 않으면 '전체'로 되돌림
  if (state.prodYearFilt !== 'all' && !years.includes(state.prodYearFilt)) state.prodYearFilt = 'all';
  let h = '<div class="chip' + (state.prodYearFilt === 'all' ? ' on' : '') + '" data-yearfilter="all">전체</div>';
  years.forEach(y => { h += '<div class="chip' + (state.prodYearFilt === y ? ' on' : '') + '" data-yearfilter="' + y + '">' + y + '</div>'; });
  box.innerHTML = h;
}

export function renderProductionTable() {
  updateDupCounts();
  refreshProdYearChips();
  const q = (document.getElementById('q2')?.value || '').toLowerCase();
  let d = state.prodD;
  if (state.workerFilt !== 'all') d = d.filter(r => r.worker === state.workerFilt);
  if (state.prodYearFilt !== 'all') d = d.filter(r => prodYear(r) === state.prodYearFilt);
  const terms = qTerms(q);
  if (terms.length) d = d.filter(r => Object.values(r).some(v => matchQ(v, terms)));
  notifyMissing('prod', terms, state.prodD);
  let groupInfo = null;
  if (state.dupMode.prod) {
    d = d.filter(r => rowHasDup(r, state.prodDups, PROD_SN_FIELDS));
    groupInfo = groupDupRows(d, PROD_SN_FIELDS, state.prodDups);
    d = groupInfo.sorted;
  } else if (!hasColSort('b2')) {
    // 완제품 제작완료일 기준 자동 정렬 (오래된 순, 날짜 없는 행은 맨 뒤) — 열 제목 ▾로 다른 정렬을 고르면 그쪽
    d = d.slice().sort((a, b) => {
      const x = a.completed_date || '', y = b.completed_date || '';
      if (!x && !y) return 0;
      if (!x) return 1;
      if (!y) return -1;
      return x < y ? -1 : x > y ? 1 : 0;
    });
  }
  d = applyColView('b2', d, (r, f) => r[f], !state.dupMode.prod);
  state.prodFiltered = d;
  const p2 = document.getElementById('p2'), cnt2 = document.getElementById('cnt2');
  if (p2) p2.textContent = d.length + '건';
  if (cnt2) cnt2.textContent = state.prodD.length;
  mkHead('th2', 'b2', PROD_HEADS, undefined, PROD_FIELDS);
  const rows = [];
  for (let i = 0; i < d.length; i++) {
    const r = d[i];
    const trCls = (groupInfo && i > 0 && groupInfo.groupStart.has(i)) ? ' class="grp-start"' : '';
    const cells = ['<tr data-id="' + esc(r._id) + '"' + trCls + '><td class="rn" data-row-idx="' + i + '" data-tb="b2">' + (i + 1) + '</td>'];
    for (let j = 0; j < PROD_FIELDS.length; j++) {
      const f = PROD_FIELDS[j], dup = isDupCell(f, r[f], state.prodDups);
      cells.push(cellHtml(r._id, 'p', f, r[f], dup ? 'dup-cell' : '', q));
    }
    cells.push('</tr>');
    rows.push(cells.join(''));
  }
  mountRows('b2', rows, [state.workerFilt, state.prodYearFilt, q, state.dupMode.prod, colViewKey('b2')].join('|'));
  state.tabRendered.prod = true;
}

const PROD_VL_FIELDS = ['model_name', 'tft_sn', 'scintillator', 'cpu_sn', 'main_board_sn', 'main_board_ver', 'panel_type', 'completed_date', 'detector_fw', 'micom_ver', 'bat_micom_ver', 'worker', 'aed_sn', 'note1', 'note2'];
// 통합취합본 열 = 출하 15 + 생산 15 — 출하·생산 둘 다 detector_fw가 있어 생산 쪽은 키를 따로 둠
const MERGE_FIELDS = [...SHIP_FIELDS, ...PROD_VL_FIELDS.map(f => (SHIP_FIELDS.includes(f) ? 'p:' + f : f))];
const MERGE_SHIP_F = new Set(SHIP_FIELDS);

// 가독성 — 긴 텍스트 잘림(툴팁) / 클릭 복사 대상 컬럼
const LONG_COLS = new Set(['product_name', 'company', 'manager_info', 'zview_sw', 'note1', 'note2']);
const COPY_COLS = new Set(['detector_sn', 'tft_sn']);

// 고정 옵션 컬럼 — 입력 폼에서 드롭다운으로 렌더 (오타 방지)
const PANEL_TYPE_OPTS = ['AL(1.5T)', 'MG(1.5T)'];
function fieldInputHtml(f, v, baseAttrs) {
  // baseAttrs 예: 'data-pf="panel_type"' 또는 'data-side="p" data-f="panel_type"'
  const safe = esc(v == null ? '' : v);
  if (f === 'panel_type') {
    // 표준 옵션 + 레거시 값(혹시 남았으면)을 마지막에 추가
    const opts = [...PANEL_TYPE_OPTS];
    if (v && !opts.includes(v)) opts.push(v);
    const optsHtml = opts.map(o => '<option value="' + esc(o) + '"' + (o === v ? ' selected' : '') + '>' + esc(o) + '</option>').join('');
    return '<select ' + baseAttrs + '>' + optsHtml + '</select>';
  }
  if (f === 'model_name') {
    // 쓰던 모델은 목록에서 고르고, 새 모델은 직접 입력
    refreshModelOpts();
    return '<input ' + baseAttrs + ' list="modelOpts" value="' + safe + '" placeholder="목록 선택 또는 입력">';
  }
  return '<input ' + baseAttrs + ' value="' + safe + '">';
}

// 읽기 전용 셀 HTML 빌더
// tip: 이력 점검 결과(중복·형식 이상 이유) — 마우스 올리면 보임
function readCell(field, value, baseClass, q, tip) {
  if (value == null || value === '') {
    return '<td class="' + baseClass + '"></td>';
  }
  const s = esc(value);
  let cls = baseClass;
  let attrs = '';
  if (COPY_COLS.has(field)) {
    cls += ' mono copy';
    attrs = ' data-copy="' + s + '" title="' + (tip ? esc(tip) + ' · ' : '') + '클릭 복사"';
  } else if (LONG_COLS.has(field)) {
    cls += ' long';
    attrs = ' title="' + s + '"';
  } else if (tip) {
    attrs = ' title="' + esc(tip) + '"';
  }
  return '<td class="' + cls + '"' + attrs + '>' + (q ? hlText(value, q) : s) + '</td>';
}

export function renderMergeTable() {
  const q = (document.getElementById('q3')?.value || '').toLowerCase();
  let d = state.mergeD;
  const terms = qTerms(q);
  if (terms.length) {
    // 검사포장 자체 필드 + 조인된 TFT/생산 필드 모두에서 검색
    //  (TFT S/N·작업자·완제품 제작완료일 등 통합취합본 화면에 보이는 칸도 검색 대상)
    d = d.filter(r => {
      for (const v of Object.values(r)) {
        if (matchQ(v, terms)) return true;
      }
      const tftSn = state.detTftMap[r.detector_sn];
      if (matchQ(tftSn, terms)) return true;
      const p = state.tftMap[tftSn];
      if (p) {
        for (let j = 0; j < PROD_VL_FIELDS.length; j++) {
          const v = p[PROD_VL_FIELDS[j]];
          if (matchQ(v, terms)) return true;
        }
      }
      return false;
    });
  }
  // 이력 점검 — 중복 S/N(빨강)·형식 이상(주황)·재입고 연결(초록). ⚠ 칩이 켜져 있으면 문제 행만, 같은 문제끼리 묶어서
  const audit = getAudit();
  const nProb = auditCount(), dc3 = document.getElementById('dupCnt3');
  if (dc3) { dc3.textContent = nProb; dc3.style.display = nProb ? '' : 'none'; }
  const gKey = r => { const xs = audit.get(r._id); return (xs.find(x => x.kind === 'dup') || xs.find(x => x.kind === 'odd') || xs[0]).key; };
  if (state.auditMode) {
    d = d.filter(r => hasProblem(audit.get(r._id)));
    d = d.map(r => [gKey(r), r]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(x => x[1]);
  }
  const issueOf = (xs, f) => {
    const m = xs ? xs.filter(x => x.f === f) : [];
    if (!m.length) return null;
    return { cls: m.some(x => x.kind === 'dup') ? ' dup-cell' : m.some(x => x.kind === 'odd') ? ' odd-cell' : ' ok-cell', tip: m.map(x => x.msg).join(' / ') };
  };
  // 열 제목 ▾ — 앞 15칸은 출하 행, 뒤는 TFT로 이은 생산 행의 값 (⚠ 묶음 보기에선 필터만)
  d = applyColView('b3', d, (r, f) => (MERGE_SHIP_F.has(f) ? r[f] : (state.tftMap[state.detTftMap[r.detector_sn]] || {})[f.replace(/^p:/, '')]), !state.auditMode);
  state.mergeFiltered = d;
  const p3 = document.getElementById('p3'), cnt3 = document.getElementById('cnt3');
  if (p3) p3.textContent = d.length + '건';
  if (cnt3) cnt3.textContent = state.mergeD.length;
  mkHead('th3', 'b3', MERGE_HEADS, MERGE_VC_START, MERGE_FIELDS);
  const rows = [];
  let prevKey = null;
  for (let i = 0; i < d.length; i++) {
    const r = d[i];
    const xs = audit.get(r._id);
    // 통합취합본 조인: 검사포장 디텍터 S/N → tft_match → TFT S/N → 생산
    const tftSn = state.detTftMap[r.detector_sn];
    const p = state.tftMap[tftSn] || {};
    let trCls = '';
    if (state.auditMode) { const k = gKey(r); if (prevKey !== null && k !== prevKey) trCls = ' class="grp-start"'; prevKey = k; }
    // 행 번호 칸 = 편집 트리거 (좌측 고정, 항상 보임)
    const cells = ['<tr' + trCls + '><td class="rn merge-rn-edit" data-id="' + r._id + '" title="클릭하면 유닛 상세 편집">'
      + '<span class="rn-num">' + (i + 1) + '</span><span class="rn-edit-icon">✏</span></td>'];
    // 검사포장 컬럼 — 읽기 전용 텍스트로 렌더 (편집은 모달에서)
    for (let j = 0; j < SHIP_FIELDS.length; j++) {
      const is = issueOf(xs, SHIP_FIELDS[j]);
      cells.push(readCell(SHIP_FIELDS[j], r[SHIP_FIELDS[j]], 'cw' + (is ? is.cls : ''), q, is?.tip));
    }
    // 생산 컬럼 — 매칭 없으면 안내, 있으면 텍스트. 생산기록이 있으면 더블클릭 수정(TFT 제외 — 연결 키라 모달에서)
    const editAt = state.tftMap[tftSn] && ' data-pf="{f}" data-sid="' + r._id + '" ';
    const ed = (html, f) => (editAt && f !== 'tft_sn' ? html.replace('<td ', '<td' + editAt.replace('{f}', f)) : html);
    for (let j = 0; j < PROD_VL_FIELDS.length; j++) {
      const f = PROD_VL_FIELDS[j];
      if (!tftSn) { cells.push('<td class="v"><span class="vl-na">-</span></td>'); continue; }
      if (p[f] == null || p[f] === '') {
        // 모델명은 미입력이 정상(매칭 실패 아님) → 빈칸
        const is0 = issueOf(xs, f);   // Scintillator 미기입은 주황으로
        cells.push(ed(is0 ? '<td class="v' + is0.cls + '" title="' + esc(is0.tip) + '">미기입</td>'
          : f === 'model_name' ? '<td class="v"></td>' : '<td class="v"><span class="vl-miss">매칭없음</span></td>', f)); continue;
      }
      const is = issueOf(xs, f);
      cells.push(ed(readCell(f, p[f], 'v' + (is ? is.cls : ''), q, is?.tip), f));
    }
    cells.push('</tr>');
    rows.push(cells.join(''));
  }
  mountRows('b3', rows, q + '|' + state.auditMode + '|' + colViewKey('b3'));
  state.tabRendered.merge = true;
  if (isAuditQueueOpen()) renderAuditQueue();
}

// ═══ 통합취합본 — 유닛 상세 편집 모달 ═══
//  좌측 행 번호 칸(✏) 클릭 → 검사포장+생산 한 화면에서 편집. dbUpdate로 양쪽 테이블 반영.
let unitEditState = null;   // { shipRow, prodRow, tftSn }

function openUnitEditModal(shipId) {
  const ship = state.shipD.find(s => String(s._id) === String(shipId));
  if (!ship) { toast('출하건을 찾을 수 없습니다', 'er'); return; }
  if (String(ship._id).startsWith('new_')) {
    toast('새로 추가한 출하건은 먼저 저장 후 편집 가능합니다', 'er'); return;
  }
  const tftSn = state.detTftMap[ship.detector_sn] || '';
  const prod = tftSn ? state.tftMap[tftSn] : null;
  unitEditState = { shipRow: ship, prodRow: prod, tftSn };

  // 타이틀·서브
  document.getElementById('unitTitle').textContent = '📦 유닛 상세 편집 — ' + (ship.product_name || '(품명 없음)');
  document.getElementById('unitDesc').textContent =
    '디텍터 ' + (ship.detector_sn || '-') + (tftSn ? ' · TFT ' + tftSn : ' · TFT 매칭 없음');

  // 검사포장 필드 — 매일 16:30 엑셀에서 자동 덮어쓰기되므로 여기 편집은 의미 없음.
  //  → 읽기 전용으로 표시하고, 엑셀 원본 경로 복사 버튼 제공.
  const shipGrid = document.getElementById('unitShipGrid');
  shipGrid.innerHTML = SHIP_FIELDS.map((f, idx) => {
    const head = SHIP_HEADS[idx].replace(/\n/g, ' ');
    const v = ship[f] != null ? ship[f] : '';
    return '<div class="unit-fld"><label>' + esc(head) + '</label>'
      + '<input data-side="s" data-f="' + f + '" value="' + esc(v) + '" readonly></div>';
  }).join('');

  // 생산 필드
  const prodGrid = document.getElementById('unitProdGrid');
  const note = document.getElementById('unitProdNote');
  if (!prod) {
    note.textContent = '— 생산기록 없음. 「이력 필요」 탭에서 생성하거나 검사포장에서 매칭 폴더 확인';
    prodGrid.innerHTML = PROD_FIELDS.map((f, idx) => {
      const head = PROD_HEADS[idx].replace(/\n/g, ' ');
      return '<div class="unit-fld"><label>' + esc(head) + '</label>'
        + '<input data-side="p" data-f="' + f + '" value="" readonly></div>';
    }).join('');
  } else {
    note.textContent = '';
    prodGrid.innerHTML = PROD_FIELDS.map((f, idx) => {
      const head = PROD_HEADS[idx].replace(/\n/g, ' ');
      const v = prod[f] != null ? prod[f] : '';
      return '<div class="unit-fld"><label>' + esc(head) + '</label>'
        + fieldInputHtml(f, v, 'data-side="p" data-f="' + f + '"') + '</div>';
    }).join('');
  }

  // 이력 점검 결과 — 이 유닛의 중복·형식 이상을 맨 위에, 해당 칸은 빨갛게
  const issues = getAudit().get(ship._id) || [];
  unitEditState.issues = issues;
  const LB = { detector_sn: '디텍터', tft_sn: 'TFT', scintillator: 'Scintillator', cpu_sn: 'CPU', main_board_sn: 'BOARD S/N', main_board_ver: 'BOARD VER', aed_sn: 'AED', completed_date: '제작완료일' };
  const uniq = issues.filter((x, i) => issues.findIndex(y => y.key === x.key && y.msg === x.msg) === i);   // 행 복사는 칸마다 같은 문구
  const box = document.getElementById('unitIssues');
  box.hidden = !issues.length;
  box.className = 'unit-issues' + (hasProblem(issues) ? '' : ' ok');
  box.innerHTML = '<b>' + (hasProblem(issues) ? '⚠ 이 유닛의 이력 문제' : '✔ 재입고 연결') + '</b><ul>'
    // 중복·재입고 문구는 이미 「BOARD 중복 — …」처럼 칸 이름으로 시작 → 형식 이상만 칸 이름을 붙임
    + uniq.map(x => '<li>' + (x.kind === 'odd' ? '<b>' + (LB[x.f] || x.f) + '</b> ' : '') + esc(x.msg) + '</li>').join('') + '</ul>'
    + (issues.some(x => x.f === 'tft_sn' && x.kind === 'dup') ? '<p>※ TFT는 출하완료 폴더 이름에서 매일 다시 만들어져 여기서 못 고칩니다 → 실물 TFT 라벨 확인 후 출하 폴더명 수정</p>' : '');
  issues.forEach(x => { if (x.kind !== 'ok') document.querySelector('#unitProdGrid [data-f="' + x.f + '"]')?.parentElement.classList.add('bad'); });
  const reasonInp = document.getElementById('unitReason');
  if (reasonInp) reasonInp.value = '';

  document.getElementById('unitInfo').textContent = '';
  // 변경 추적 — 입력/선택 변하면 .changed 토글
  document.querySelectorAll('#unitBg [data-side]').forEach(inp => {
    const ev = inp.tagName === 'SELECT' ? 'change' : 'input';
    inp.addEventListener(ev, () => {
      const orig = inp.tagName === 'SELECT'
        ? Array.from(inp.options).find(o => o.defaultSelected)?.value || ''
        : inp.defaultValue;
      inp.parentElement.classList.toggle('changed', inp.value !== orig);
    });
  });

  document.getElementById('unitBg').classList.add('show');
  // 첫 입력 포커스 (NO는 readonly이므로 다음)
  setTimeout(() => document.querySelector('#unitBg input:not([readonly])')?.focus(), 30);
}

function closeUnitEditModal() {
  document.getElementById('unitBg').classList.remove('show');
  unitEditState = null;
}

async function saveUnitEditModal() {
  if (!requireEdit()) return;
  if (!unitEditState) return;
  const { shipRow, prodRow } = unitEditState;
  const btn = document.getElementById('unitSave');
  const info = document.getElementById('unitInfo');

  // 변경된 필드만 수집 (input + select 둘 다, readonly 제외)
  const shipChanges = {};
  const prodChanges = {};
  document.querySelectorAll('#unitBg [data-side]').forEach(inp => {
    if (inp.readOnly || inp.disabled) return;
    const newV = normField(inp.dataset.f, inp.value.trim());
    const oldV = (inp.tagName === 'SELECT')
      ? Array.from(inp.options).find(o => o.defaultSelected)?.value || ''
      : inp.defaultValue;
    if (newV === oldV) return;
    const obj = inp.dataset.side === 's' ? shipChanges : prodChanges;
    obj[inp.dataset.f] = newV === '' ? null : newV;
  });

  const nShip = Object.keys(shipChanges).length;
  const nProd = Object.keys(prodChanges).length;
  if (nShip === 0 && nProd === 0) {
    toast('변경된 항목 없음', 'info');
    return;
  }

  // 안전장치 — TFT 변경 시 다른 행과 충돌
  if (prodChanges.tft_sn && state.tftMap[prodChanges.tft_sn] && state.tftMap[prodChanges.tft_sn] !== prodRow) {
    toast('새 TFT S/N(' + prodChanges.tft_sn + ')은 이미 다른 생산기록에 사용 중', 'er');
    return;
  }
  if (shipChanges.detector_sn) {
    const dup = state.shipD.find(s => s.detector_sn === shipChanges.detector_sn && s !== shipRow);
    if (dup) { toast('새 디텍터 S/N(' + shipChanges.detector_sn + ')은 이미 다른 출하건에 있음', 'er'); return; }
  }

  btn.disabled = true; btn.textContent = '저장 중...';
  info.textContent = '저장 중...';
  try {
    if (nShip > 0) {
      const updated = await dbUpdate('shipment', shipRow.id != null ? shipRow.id : shipRow._id, shipChanges);
      if (!updated) throw new Error('출하 정보 저장 실패');
      Object.assign(shipRow, updated, { _id: updated.id });
    }
    let nLog = 0;
    if (nProd > 0 && prodRow) {
      const before = { ...prodRow };
      const updated = await dbUpdate('production', prodRow.id != null ? prodRow.id : prodRow._id, prodChanges);
      if (!updated) throw new Error('생산 정보 저장 실패');
      Object.assign(prodRow, updated, { _id: updated.id });
      // 수정 이력 — 칸마다 한 줄 (이전값·새값·점검 이유·사유)
      nLog = await logFixes(before, shipRow.detector_sn, shipRow.product_name, prodChanges, unitEditState.issues,
        document.getElementById('unitReason')?.value.trim());
    }
    rebuildTft();
    rebuildDetTft();
    markDupDirty();
    invalidateOtherTabs();
    saveCache(state.shipD, state.prodD);
    const parts = [];
    if (nShip) parts.push('출하 ' + nShip + '개 필드');
    if (nProd) parts.push('생산 ' + nProd + '개 필드');
    const logOk = nLog === nProd;
    toast('저장 완료 — ' + parts.join(', ') + (nProd ? (logOk ? ' · 수정 이력에 기록' : ' · ⚠ 수정 이력 일부 저장 실패') : ''), logOk ? 'ok' : 'er');
    closeUnitEditModal();
    renderMergeTable();
  } catch (e) {
    toast('저장 실패: ' + e.message, 'er');
    btn.disabled = false; btn.textContent = '💾 변경 저장';
    info.textContent = '';
  }
}

// 통합취합본 「✏」 클릭 위임 핸들러 (한 번 등록)
// 통합취합본 표 생산 칸 더블클릭 → 그 자리에서 수정 (Enter/칸 밖 클릭 = 저장, Esc = 취소). 수정 이력에 남음
function startMergeInlineEdit(td) {
  const f = td.dataset.pf, ship = state.shipD.find(s => String(s._id) === td.dataset.sid);
  const p = ship && state.tftMap[state.detTftMap[ship.detector_sn]];
  if (!p) return;
  const old = p[f] == null ? '' : String(p[f]);
  td.innerHTML = '<input class="merge-inl" value="' + esc(old) + '">';
  const inp = td.firstChild;
  inp.focus(); inp.select();
  let done = false;
  const finish = async save => {
    if (done) return; done = true;
    const v = normField(f, inp.value.trim());
    if (!save || v === old) { renderMergeTable(); return; }
    const ch = { [f]: v === '' ? null : v }, before = { ...p };
    inp.disabled = true;
    const updated = await dbUpdate('production', p.id != null ? p.id : p._id, ch);
    if (!updated) { toast('저장 실패 — 다시 시도해주세요', 'er'); renderMergeTable(); return; }
    Object.assign(p, updated, { _id: updated.id });
    const nLog = await logFixes(before, ship.detector_sn, ship.product_name, ch, getAudit().get(ship._id), '통합취합본 표에서 직접 수정');
    rebuildTft(); markDupDirty(); invalidateOtherTabs(); saveCache(state.shipD, state.prodD);
    renderMergeTable();
    toast((FLABEL[f] || f) + ' 저장: ' + (old || '(빈칸)') + ' → ' + (v || '(빈칸)') + (nLog ? ' · 수정 이력에 기록' : ' · ⚠ 수정 이력 저장 실패'), nLog ? 'ok' : 'er');
  };
  inp.addEventListener('keydown', e => {
    e.stopPropagation();   // 표 단축키로 새지 않게
    if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') finish(false);
  });
  inp.addEventListener('blur', () => finish(true));
}

export function initMergeEditClicks() {
  document.getElementById('b3')?.addEventListener('click', e => {
    const trigger = e.target.closest('.merge-rn-edit');
    if (!trigger) return;
    e.stopPropagation();
    openUnitEditModal(trigger.dataset.id);
  });
  document.getElementById('b3')?.addEventListener('dblclick', e => {
    const td = e.target.closest('td[data-pf]');
    if (!td || td.querySelector('input') || !requireEdit()) return;
    startMergeInlineEdit(td);
  });
  document.getElementById('unitClose')?.addEventListener('click', closeUnitEditModal);
  document.getElementById('unitCancel')?.addEventListener('click', closeUnitEditModal);
  document.getElementById('unitSave')?.addEventListener('click', saveUnitEditModal);
  // 엑셀 원본 경로 복사
  document.getElementById('unitShipExcelCopy')?.addEventListener('click', () => {
    copyCellText(shipXlsx());
  });
  document.querySelectorAll('[data-path$="통합 출하 이력.xlsx"]').forEach(b => { b.dataset.path = shipXlsx(); if (b.previousElementSibling) b.previousElementSibling.textContent = shipXlsx(); });   // 도움말의 경로도 올해 것으로
  document.getElementById('unitBg')?.addEventListener('click', e => {
    if (e.target.id === 'unitBg') closeUnitEditModal();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && document.getElementById('unitBg')?.classList.contains('show')) {
      closeUnitEditModal();
    }
  });
}

// ═══ TFT 매칭 탭 (읽기 전용) ═══
export function renderTftmTable() {
  const q = (document.getElementById('q4')?.value || '').toLowerCase();
  let d = state.tftmD;
  const terms = qTerms(q);
  if (terms.length) d = d.filter(r => TFTM_FIELDS.some(f => matchQ(r[f], terms)));
  d = applyColView('b4', d, (r, f) => r[f]);
  state.tftmFiltered = d;
  const p4 = document.getElementById('p4'), cnt4 = document.getElementById('cnt4');
  if (p4) p4.textContent = d.length + '건';
  if (cnt4) cnt4.textContent = state.tftmD.length;
  mkHead('th4', 'b4', TFTM_HEADS, undefined, TFTM_FIELDS);
  const rows = [];
  for (let i = 0; i < d.length; i++) {
    const r = d[i];
    const cells = ['<tr><td class="rn">' + (i + 1) + '</td>'];
    // 읽기 전용 텍스트 렌더 (input 제거) + S/N 컬럼 클릭 복사
    for (let j = 0; j < TFTM_FIELDS.length; j++) {
      cells.push(readCell(TFTM_FIELDS[j], r[TFTM_FIELDS[j]], 'cw', q));
    }
    cells.push('</tr>');
    rows.push(cells.join(''));
  }
  mountRows('b4', rows, q + '|' + colViewKey('b4'));
  renderFolderIssues();   // 폴더 오류 섹션도 같이 갱신 (TFT 매칭 탭 안에 있음)
  state.tabRendered.tftm = true;
}

// ═══ 이력 필요 탭 (스캔 큐 방식) ═══
// 무작위로 오는 이력카드를 S/N으로 스캔 → 작업 큐에 쌓고 → 차례로 생산이력 입력.

// 연동 안 된 출하건 목록 계산
//  no-prod : TFT는 찾았으나 생산기록 없음 (작성하면 바로 연동)
//  no-tft  : 디텍터 S/N이 tft_match에 없음 (출하완료 폴더도 확인 필요)
//  thin    : 생산기록은 있으나 CPU/MAINBOARD/작업자 중 하나라도 비어있음 (보강 권장)
//  pending : no-tft 인데 예상출하일이 아직 안 지남 → 미출하, 작업 대상 아님 (따로 분리)

// 생산기록이 "있긴 있지만 비어있는" 케이스 판정 — 사용자 기준: CPU·MAINBOARD·작업자가 핵심
const THIN_FIELDS = ['cpu_sn', 'main_board_sn', 'worker'];
function isThinProd(p) {
  if (!p) return false;
  return THIN_FIELDS.some(f => !p[f]);
}

// 출하 폴더 TFT가 대장에 없을 때, 어느 출하와도 안 묶인 대장 TFT 중 1~2글자 차이로 유일하게 짝이 되는 것 (오기입 추정)
//   대장(tftMap)·TFT 매칭(tftmD)이 바뀔 때만 다시 계산
//   서버 확인: 대장 TFT가 서버(자재 출고 이력·검사대기 등)에 자기 폴더로 있으면 진짜 다른 TFT → 후보에서 제외
let _sugg = { map: new Map(), tftMap: null, tftmD: null, srv: null };
function tftSuggestions() {
  if (_sugg.tftMap === state.tftMap && _sugg.tftmD === state.tftmD && _sugg.srv === state.serverTft) return _sugg.map;
  const folder = new Set();
  state.tftmD.forEach(t => { if (t.tft_sn) folder.add(t.tft_sn); });
  const folderOnly = [...folder].filter(t => !state.tftMap[t]);
  const ledgerOnly = Object.keys(state.tftMap).filter(t => !folder.has(t) && !state.serverTft?.has(t));
  const targets = [...new Set(state.shipD.map(s => state.detTftMap[s.detector_sn]).filter(t => t && !state.tftMap[t]))];
  _sugg = { map: suggestPairs(folderOnly, ledgerOnly, 2, targets), tftMap: state.tftMap, tftmD: state.tftmD, srv: state.serverTft };
  return _sugg.map;
}

function histNeedList() {
  const today = new Date().toISOString().slice(0, 10);   // yyyy-MM-dd
  const sugg = tftSuggestions();
  const out = [];
  for (const s of state.shipD) {
    const det = s.detector_sn;
    if (!det) continue;
    const tft = state.detTftMap[det];
    let status;
    if (!tft) status = 'no-tft';
    else if (!state.tftMap[tft]) status = 'no-prod';
    else if (isThinProd(state.tftMap[tft])) status = 'thin';   // 생산기록 빈약 → 보강 권장
    else continue;                       // 정상 연동 + 데이터 충분 → 목록에서 제외
    const psd = String(s.planned_ship_date || '').trim();
    const pending = (status === 'no-tft') && psd && psd > today;   // 미출하 (예상출하일 미래)
    const guess = status === 'no-prod' ? sugg.get(tft) : null;    // { ledger, dist } 대장 오기입 추정
    const noCard = state.histFlags?.get(det) || null;             // 이력카드 실물 없음 표시 (hist_flags)
    out.push({ ship: s, tft: tft || '', status, pending, guess, noCard });
  }
  return out;
}

// ── 작업 큐 (스캔한 이력카드들) ──
let hnQueue = [];   // [{ det, tft, done }]
let hnSel = -1;     // 선택된 큐 인덱스
function hnQueueLoad() {
  try { hnQueue = JSON.parse(localStorage.getItem('hist_queue') || '[]'); }
  catch { hnQueue = []; }
  if (!Array.isArray(hnQueue)) hnQueue = [];
}
function hnQueueSave() {
  try { localStorage.setItem('hist_queue', JSON.stringify(hnQueue)); } catch (e) {}
}
const hnShipByDet = det => state.shipD.find(s => String(s.detector_sn || '').trim() === det) || {};

// S/N(디텍터 또는 TFT)으로 큐에 추가. 성공 시 그 항목 선택.
function hnAddToQueue(det, tft) {
  det = String(det || '').trim();
  if (!det) return;
  let qi = hnQueue.findIndex(q => q.det === det);
  if (qi < 0) {
    hnQueue.push({ det, tft: tft || '', done: false });
    qi = hnQueue.length - 1;
    hnQueueSave();
  } else if (hnQueue[qi].done) {
    toast('이미 작성 완료된 건입니다', 'info');
  }
  hnSel = qi;
}

// 스캔/입력한 S/N 처리
function hnScan(raw) {
  const sn = String(raw || '').trim();
  if (!sn) return false;
  const up = sn.toUpperCase();
  const hit = histNeedList().find(x =>
    String(x.ship.detector_sn || '').trim().toUpperCase() === up ||
    String(x.tft || '').trim().toUpperCase() === up);
  if (!hit) {
    const inShip = state.shipD.some(s => String(s.detector_sn || '').trim().toUpperCase() === up);
    toast(inShip ? '이미 생산이력이 연동된 출하건입니다' : 'S/N을 출하 목록에서 찾지 못했습니다: ' + sn,
      inShip ? 'info' : 'er');
    return false;
  }
  hnAddToQueue(hit.ship.detector_sn, hit.tft);
  return true;
}

// 작업 큐 칩 렌더링
function renderQueue() {
  const box = document.getElementById('hnQueue');
  const cntEl = document.getElementById('hnQueueCnt');
  const pending = hnQueue.filter(q => !q.done).length;
  const done = hnQueue.length - pending;
  if (cntEl) cntEl.textContent = pending + '건 대기' + (done ? ' · ' + done + '건 완료' : '');
  if (!box) return;
  if (!hnQueue.length) {
    box.innerHTML = '<span class="hn-q-empty">S/N을 입력하면 여기에 쌓입니다</span>';
    return;
  }
  box.innerHTML = hnQueue.map((q, i) => {
    const ship = hnShipByDet(q.det);
    const tip = q.done ? '클릭하면 수정' : '클릭하면 입력 폼 열기';
    const tftPart = q.tft
      ? '<span class="qc-mono qc-tft">' + esc(q.tft) + '</span>'
      : '<span class="qc-tft-na">TFT 없음</span>';
    const pno = (q.tft && state.tftMap[q.tft]?.prod_no) || '';   // 종이에 옮겨 적기 쉽게 맨 앞에 크게
    return '<div class="hn-qchip' + (q.done ? ' done' : '') + (i === hnSel ? ' on' : '') + '" data-qi="' + i + '" title="' + tip + '">'
      + (q.done ? '✓ ' : '')
      + (pno ? '<span class="qc-pno">' + esc(pno) + '</span>' : '<span class="qc-pno none">생산번호 없음</span>')
      + '<b>' + esc(ship.product_name || '?') + '</b>'
      + ' · <span class="qc-mono">' + esc(q.det) + '</span>'
      + ' · ' + tftPart
      + '<span class="hn-qx" data-qx="' + i + '" title="큐에서 제거">×</span></div>';
  }).join('');
}

// 선택된 큐 항목의 생산이력 입력 폼 렌더링
//  ※ 다른 사용자가 저장해서 DB 새로고침이 일어나면 이 함수가 다시 호출되며
//     innerHTML을 통째로 갈아끼우는데, 사용자가 입력 중이던 값이 함께 날아가지
//     않도록 같은 큐 항목(detector 동일)일 때는 입력값·포커스·캐럿을 스냅샷 후 복원.
function renderHnForm() {
  const area = document.getElementById('hnFormArea');
  if (!area) return;
  const q = (hnSel >= 0) ? hnQueue[hnSel] : null;
  if (!q) { area.innerHTML = ''; area.dataset.formDet = ''; return; }
  const ship = hnShipByDet(q.det);

  // 생산기록이 이미 있으면(작성 완료 또는 「보강」 대상) 그 기록을 불러와 수정 모드
  const existingProd = state.tftMap[q.tft] || null;
  const isEdit = !!existingProd;
  const isThin = isEdit && !q.done;
  if (q.done) {
    if (!existingProd) {
      area.innerHTML = '<div class="hn-form hn-form-done">✓ ' + esc(ship.product_name || '')
        + ' / 디텍터 ' + esc(q.det) + ' — 생산이력 작성 완료<br>'
        + '<span style="font-size:11px;color:#666">생산기록을 찾을 수 없어 여기서 수정 불가 — 생산관리대장 탭에서 직접 수정</span></div>';
      area.dataset.formDet = '';
      return;
    }
  }

  // 같은 큐 항목을 다시 그리는 경우 입력 중이던 값/포커스 스냅샷
  // 같은 건이라도 새 입력 ↔ 수정 모드가 바뀌었으면(예: 오기입 연결 직후) 이전 입력값을 덮어쓰지 않고 DB 값을 보여줌
  const formKey = q.det + '|' + (isEdit ? 'edit' : 'new');
  const sameItem = area.dataset.formDet === formKey;
  const snap = {};
  let focusedField = null, caret = null;
  if (sameItem) {
    area.querySelectorAll('[data-pf]').forEach(inp => { snap[inp.dataset.pf] = inp.value; });
    const act = document.activeElement;
    if (act?.dataset?.pf && area.contains(act)) {
      focusedField = act.dataset.pf;
      try { caret = act.selectionStart; } catch (e) {}
    }
  }

  // 프리필: 수정 모드면 저장된 값 그대로, 신규면 기본값(오늘 + 현재 작업자 필터 + 중판 표준)
  let prefill;
  if (isEdit) {
    prefill = {};
    for (const f of PROD_FIELDS) prefill[f] = existingProd[f] != null ? existingProd[f] : '';
  } else {
    const todayStr = new Date().toISOString().slice(0, 10);
    const workerPre = (state.workerFilt && state.workerFilt !== 'all') ? state.workerFilt : '';
    prefill = {
      tft_sn: q.tft,
      detector_fw: ship.detector_fw || '',
      worker: workerPre,
      completed_date: todayStr,
      panel_type: 'AL(1.5T)',   // 표준값(거의 모든 케이스), MG는 선택 시 변경
    };
  }
  // 모델명이 비어 있으면 출하이력 제품명을 기본값으로(다르면 고쳐 쓰면 됨)
  if (!prefill.model_name) prefill.model_name = ship.product_name || '';

  let fields = '';
  for (let j = 0; j < PROD_FIELDS.length; j++) {
    const f = PROD_FIELDS[j], hh = PROD_HEADS[j].replace(/\n/g, ' ');
    const v = (f in snap) ? snap[f] : (prefill[f] || '');
    const need = isThin && THIN_FIELDS.includes(f) && !existingProd[f];   // 보강할 빈 칸 표시
    fields += '<label class="hn-fld' + (need ? ' hn-need' : '') + '"><span>' + esc(hh) + (need ? ' ← 입력' : '') + '</span>'
      + fieldInputHtml(f, v, 'data-pf="' + f + '"') + '</label>';
  }

  const headIcon = isEdit ? '✏' : '📝';
  const headTag  = isThin ? '<span class="hn-form-edit-tag">보강 — 기존 기록에 빈 칸만 채우면 됩니다</span>'
                 : isEdit ? '<span class="hn-form-edit-tag">수정 모드</span>' : '';
  const saveTxt  = isThin ? '💾 보강 저장하고 다음' : isEdit ? '💾 수정 저장' : '💾 저장하고 다음';
  const skipBtn  = q.done ? '' : (state.histFlags ? '<button class="hn-nocard" title="이력카드 실물을 못 찾아 지금 작성할 수 없을 때 — 작업 목록에서 빼서 따로 모아둠">📭 이력카드 없음</button>' : '')
    + '<button class="hn-skip">건너뛰기 ▶</button>';

  // 새로 입력하기 전에: 대장에 1~2글자 다른 기록이 있으면 오기입일 수 있음 → 그 기록을 고쳐 연결하도록 안내
  const guess = !isEdit && q.tft ? tftSuggestions().get(q.tft) : null;
  const gp = guess && state.tftMap[guess.ledger];
  const guessHtml = gp
    ? '<div class="hn-guess-box">⚠ 생산관리대장에 <b>' + guess.dist + '글자 다른</b> 기록이 있어요 — 같은 제품이면 새로 쓰지 말고 연결하세요<br>'
      + '대장 <span class="hn-mono hn-copy" data-copy="' + esc(guess.ledger) + '" title="클릭하면 복사">' + diffMark(guess.ledger, q.tft) + '</span>'
      + ' → 출하 폴더 <span class="hn-mono hn-copy" data-copy="' + esc(q.tft) + '" title="클릭하면 복사">' + esc(q.tft) + '</span>'
      + ' <span class="hn-sub-note">(생산번호 ' + esc(gp.prod_no || '-') + ' · 작업자 ' + esc(gp.worker || '-') + ' · 완료 ' + esc(gp.completed_date || '-')
      + ' · CPU ' + esc(gp.cpu_sn || '-') + ')</span>'
      + '<button class="hn-guess-fix">🔗 대장 TFT를 ' + esc(q.tft) + '로 고쳐 연결</button>'
      + '<div class="hn-srv">' + serverCheckText(guess.ledger, q.tft) + '</div></div>'
    : '';
  // 방금 오기입 수정한 건 — 담당자에게 보낼 문구
  const fixHtml = lastTftFix && lastTftFix.det === q.det
    ? '<div class="hn-fixlog">✓ 대장 TFT를 고치고 비고 1에 수정 기록을 남겼습니다. '
      + '<button class="hn-fixcopy">📋 담당자에게 보낼 문구 복사</button><pre>' + esc(lastTftFix.text) + '</pre></div>'
    : '';

  area.innerHTML = '<div class="hn-form' + (isEdit ? ' hn-form-edit' : '') + '">' + fixHtml
    + '<div class="hn-form-h">' + headIcon + ' ' + esc(ship.product_name || '') + ' / 디텍터 ' + esc(q.det)
    + ' · TFT ' + esc(q.tft || '(없음 — 직접 입력)') + ' ' + headTag
    + '<span class="hn-form-pos">큐 ' + (hnSel + 1) + ' / ' + hnQueue.length + '</span></div>'
    + guessHtml
    + '<div class="hn-form-grid">' + fields + '</div>'
    + '<div class="hn-form-f">' + skipBtn
    + '<button class="hn-save">' + saveTxt + '</button></div>'
    + '</div>';
  area.dataset.formDet = formKey;
  // 포커스/캐럿 복원 — 입력 흐름을 깨지 않음. 첫 진입이면 첫 입력칸에 포커스.
  if (focusedField) {
    const fi = area.querySelector('[data-pf="' + focusedField + '"]');
    if (fi) {
      fi.focus();
      if (caret != null) { try { fi.setSelectionRange(caret, caret); } catch (e) {} }
    }
  } else if (!sameItem) {
    const fi = area.querySelector('[data-pf]');
    if (fi) fi.focus();
  }
}

// 폼 저장 → 신규는 insert, 완료(수정 모드)는 update
async function saveHnForm() {
  const area = document.getElementById('hnFormArea');
  const q = (hnSel >= 0) ? hnQueue[hnSel] : null;
  if (!area || !q) return;
  const obj = {};
  area.querySelectorAll('[data-pf]').forEach(inp => {
    const v = inp.value.trim();
    obj[inp.dataset.pf] = v === '' ? null : normField(inp.dataset.pf, v);
  });
  if (!obj.tft_sn) { toast('TFT S/N은 반드시 입력해야 합니다', 'er'); return; }
  if (!obj.worker) { toast('작업자를 반드시 입력해야 합니다 — 생산관리대장 필터에서 가려지지 않게', 'er'); return; }
  if (!requireEdit()) return;
  const btn = area.querySelector('.hn-save');

  // ── 수정 모드 (완료된 큐 항목 재편집 또는 기존 기록 보강) ──
  const existing = state.tftMap[q.tft];
  if (existing) {
    const wasThin = !q.done;
    // TFT 변경 시 다른 행과 충돌하면 차단
    if (obj.tft_sn !== existing.tft_sn && state.tftMap[obj.tft_sn]) {
      toast('새 TFT S/N(' + obj.tft_sn + ')은 이미 다른 생산기록에 사용 중', 'er'); return;
    }
    if (btn) { btn.disabled = true; btn.textContent = '저장 중...'; }
    const id = existing.id != null ? existing.id : existing._id;
    const updated = await dbUpdate('production', id, obj);
    if (!updated) {
      toast('수정 실패 — 다시 시도해주세요', 'er');
      if (btn) { btn.disabled = false; btn.textContent = wasThin ? '💾 보강 저장하고 다음' : '💾 수정 저장'; }
      return;
    }
    const idx = state.prodD.findIndex(p => (p.id != null ? p.id : p._id) === id);
    if (idx >= 0) state.prodD[idx] = { ...updated, _id: updated.id };
    if (obj.tft_sn !== q.tft) q.tft = obj.tft_sn;
    q.done = true;
    rebuildTft();
    markDupDirty();
    invalidateOtherTabs();
    saveCache(state.shipD, state.prodD);
    hnQueueSave();
    toast((wasThin ? '생산이력 보강 완료 — ' : '생산이력 수정 완료 — ') + obj.tft_sn, 'ok');
    if (wasThin) hnSel = hnQueue.findIndex(x => !x.done);   // 보강은 다음 미완료 큐로
    renderHistNeed();
    return;
  }

  // ── 신규 저장 ──
  // 동시 작업 가드 — 그 사이 다른 사람이 같은 TFT 생산기록을 이미 만들었으면 중복 저장 방지
  if (state.tftMap[obj.tft_sn]) {
    toast('이미 생산기록이 있습니다 — 다른 사람이 먼저 작성한 것 같습니다', 'info');
    q.done = true; hnQueueSave();
    renderHistNeed();
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = '저장 중...'; }
  const row = await dbInsert('production', obj);
  if (!row) {
    toast('저장 실패 — 다시 시도해주세요', 'er');
    if (btn) { btn.disabled = false; btn.textContent = '💾 저장하고 다음'; }
    return;
  }
  state.prodD.push({ ...row, _id: row.id });
  rebuildTft();
  markDupDirty();
  invalidateOtherTabs();
  saveCache(state.shipD, state.prodD);
  q.done = true;
  hnQueueSave();
  toast('생산이력 추가 — ' + obj.tft_sn, 'ok');
  hnSel = hnQueue.findIndex(x => !x.done);   // 다음 미완료 큐로 이동
  renderHistNeed();
}

// 서버 확인 결과 한 줄 (server_tft: 매일 TFT 매칭 때 「0.0 TFT 정보 관리」 폴더 이름에서 수집)
function serverCheckText(ledger, folderTft) {
  if (!state.serverTft) return '⚠ 서버 TFT 목록을 아직 못 받음 — 대장 값이 실제로 다른 유닛인지 서버에서 확인 후 연결하세요';
  const src = state.serverTft.get(folderTft) || '';
  return '✓ 서버 확인: 대장 값 <b>' + esc(ledger) + '</b>은 서버 폴더에 없음'
    + (src.includes('자재') ? ' · 출하 값 ' + esc(folderTft) + '은 <b>자재 출고 이력에 있음</b>' : '');
}

// a에서 b와 다른 글자를 빨간색으로 (대장 값의 틀린 자리 표시)
function diffMark(a, b) {
  let i = 0, j = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const mid = a.slice(i, a.length - j);
  return esc(a.slice(0, i)) + (mid ? '<span class="hn-diff">' + esc(mid) + '</span>' : '<span class="hn-diff-gap">▾</span>') + esc(a.slice(a.length - j));
}

// 오기입 추정 연결 — 대장 기록의 TFT를 출하 폴더 값으로 고침
async function applyTftGuess() {
  const q = (hnSel >= 0) ? hnQueue[hnSel] : null;
  const g = q && tftSuggestions().get(q.tft);
  const p = g && state.tftMap[g.ledger];
  if (!p) return;
  if (!requireEdit()) return;
  if (state.tftMap[q.tft]) { toast('이미 ' + q.tft + ' 생산기록이 있습니다', 'info'); renderHistNeed(); return; }
  const id = p.id != null ? p.id : p._id;
  // 수정 이력: 비고 1 뒤에 이어 붙임 (기존 'ECO완료' 등 보존) — 대장에서 누가 봐도 왜 바뀌었는지 보이게
  const today = new Date().toISOString().slice(0, 10);
  const memo = '[' + today + '] TFT 오기입 수정 ' + g.ledger + '→' + q.tft;
  const note1 = p.note1 ? p.note1 + ' / ' + memo : memo;
  const updated = await dbUpdate('production', id, { tft_sn: q.tft, note1 });
  if (!updated) { toast('수정 실패 — 다시 시도해주세요', 'er'); return; }
  const idx = state.prodD.findIndex(x => (x.id != null ? x.id : x._id) === id);
  if (idx >= 0) state.prodD[idx] = { ...updated, _id: updated.id };
  q.done = true;
  rebuildTft();
  markDupDirty();
  invalidateOtherTabs();
  saveCache(state.shipD, state.prodD);
  hnQueueSave();
  const ship = hnShipByDet(q.det);
  const what = describeFix(g.ledger, q.tft);
  const reason = '출하 폴더 TFT 기준(' + g.dist + '글자 차이)'
    + (state.serverTft ? ', 대장 값은 서버 폴더에 없음' + ((state.serverTft.get(q.tft) || '').includes('자재') ? ', 출하 값은 자재 출고 이력에 있음' : '') : '');
  // 수정 이력 표에 한 줄 (웹에서는 추가만 가능, 지울 수 없음) — 「🧾 수정 이력」에서 모아 봄
  const logged = await dbInsert('fix_log', { kind: 'TFT 오기입', prod_id: id, prod_no: p.prod_no || null, worker: p.worker || null,
    completed_date: p.completed_date || null, product: ship.product_name || null, detector_sn: q.det,
    before_val: g.ledger, after_val: q.tft, what, reason });
  lastTftFix = { det: q.det, text: '[TFT 오기입 수정 안내] ' + new Date().toLocaleDateString('sv-SE') + '\n'
    + fixLine({ worker: p.worker, prod_no: p.prod_no, completed_date: p.completed_date, before_val: g.ledger, after_val: q.tft, what })
    + '\n근거: ' + reason };
  toast('대장 TFT ' + g.ledger + ' → ' + q.tft + ' 수정, 연결됨' + (logged ? ' (수정 이력에 기록)' : ' — ⚠ 수정 이력 저장 실패(비고 1에는 기록됨)'), logged ? 'ok' : 'er');
  renderHistNeed();
}

// 수정 이력 한 줄 (카톡 형식) — 작업자 / 생산번호 / 완료 : 이전 → 새값 (무엇이 틀렸나)
function fixLine(r) {
  return '- ' + [r.worker || '작업자 없음', r.prod_no ? '생산번호 ' + r.prod_no : '', r.completed_date ? '완료 ' + r.completed_date : '']
    .filter(Boolean).join(' / ') + ' : ' + r.before_val + ' → ' + r.after_val + (r.what ? ' (' + r.what + ')' : '');
}

// ── 🧾 수정 이력 — 오기입 수정을 날짜별로 모아 보고, 작업자별 건수 집계 ──
let fixLogRows = [], fixLogWorker = '';
async function openFixLog() {
  document.getElementById('fixLogBg')?.classList.add('show');
  const body = document.getElementById('fixLogBody');
  body.innerHTML = '<p class="fl-note">불러오는 중...</p>';
  try { fixLogRows = await dbFetchAll('fix_log', 'fixed_at'); }
  catch (e) { body.innerHTML = '<p class="fl-note">수정 이력 표가 아직 없습니다 (setup\\sql\\09_수정이력.sql 실행 필요)</p>'; return; }
  fixLogWorker = '';
  renderFixLog();
}
function renderFixLog() {
  const body = document.getElementById('fixLogBody');
  const errs = fixLogRows.filter(r => r.kind !== '되돌림');   // TFT 오기입 + 이력 수정(통합취합본 점검)
  const byWorker = {};
  errs.forEach(r => { const w = r.worker || '작업자 없음'; byWorker[w] = (byWorker[w] || 0) + 1; });
  const rows = fixLogRows.filter(r => !fixLogWorker || (r.worker || '작업자 없음') === fixLogWorker);
  const byDate = {};
  rows.forEach(r => { const d = new Date(r.fixed_at).toLocaleDateString('sv-SE'); (byDate[d] ||= []).push(r); });
  let h = '<div class="fl-sum"><b>오기입 ' + errs.length + '건</b> · 작업자별 '
    + '<span class="chip' + (!fixLogWorker ? ' on' : '') + '" data-flw="">전체</span>'
    + Object.entries(byWorker).sort((a, b) => b[1] - a[1]).map(([w, n]) =>
      '<span class="chip' + (fixLogWorker === w ? ' on' : '') + '" data-flw="' + esc(w) + '">' + esc(w) + ' <b>' + n + '</b></span>').join('')
    + '</div>';
  if (!rows.length) h += '<p class="fl-note">아직 기록이 없습니다.</p>';
  for (const d of Object.keys(byDate).sort().reverse()) {
    const list = byDate[d];
    h += '<div class="fl-day"><div class="fl-dh">' + d + ' · ' + list.length + '건 <button class="fl-copy" data-fld="' + d + '">📋 이 날짜 카톡 문구 복사</button></div><ul>'
      + list.map(r => '<li class="' + (r.kind === '되돌림' ? 'fl-undo' : '') + '">'
        + (r.kind === '되돌림' ? '<span class="fl-tag">되돌림</span> ' : '') + '<b>' + esc(r.worker || (r.kind === '되돌림' ? '' : '작업자 없음')) + '</b>'
        + (r.prod_no ? ' / 생산번호 ' + esc(r.prod_no) : '') + (r.completed_date ? ' / 완료 ' + esc(r.completed_date) : '')
        + ' : <code>' + esc(r.before_val) + '</code> → <code>' + esc(r.after_val) + '</code>'
        + (r.what ? ' <span class="fl-what">(' + esc(r.what) + ')</span>' : '')
        + '<div class="fl-note">' + esc([r.product, r.detector_sn && '디텍터 ' + r.detector_sn, r.reason].filter(Boolean).join(' · ')) + '</div></li>').join('')
      + '</ul></div>';
  }
  body.innerHTML = h;
}
function fixLogKakao(d) {
  const list = fixLogRows.filter(r => new Date(r.fixed_at).toLocaleDateString('sv-SE') === d);
  const errs = list.filter(r => r.kind !== '되돌림'), undo = list.filter(r => r.kind === '되돌림');
  const cnt = {}; errs.forEach(r => { const w = r.worker || '작업자 없음'; cnt[w] = (cnt[w] || 0) + 1; });
  const head = errs.every(r => r.kind === 'TFT 오기입')
    ? '[TFT 오기입 수정 안내] ' + d + '\n생산관리대장 TFT가 출하 폴더 TFT와 달라 아래처럼 수정했습니다.\n'
    : '[생산 이력 수정 안내] ' + d + '\n생산관리대장 값이 다른 기록과 겹치거나 형식이 틀려 아래처럼 수정했습니다.\n';
  return head
    + errs.map(fixLine).join('\n')
    + (undo.length ? '\n\n※ 정정 (잘못 고쳤다가 원래대로)\n' + undo.map(r => '- ' + (r.prod_no ? '생산번호 ' + r.prod_no + ' : ' : '') + r.before_val + ' → ' + r.after_val + ' (' + (r.reason || r.what || '') + ')').join('\n') : '')
    + '\n\n작업자별: ' + Object.entries(cnt).map(([w, n]) => w + ' ' + n + '건').join(' · ');
}
let lastTftFix = null;   // { det, text } — 방금 수정한 건의 담당자 안내 문구

// 저장 없이 다음 미완료 큐로
function hnSkip() {
  let next = -1;
  for (let i = hnSel + 1; i < hnQueue.length; i++) if (!hnQueue[i].done) { next = i; break; }
  if (next < 0) next = hnQueue.findIndex(q => !q.done);
  hnSel = next;
  renderQueue();
  renderHnForm();
}

// 전체 이력 필요 목록 (하단 접이식 참고용) — 미출하(pending) 건은 제외
// 다중 검색(검색 단어 2개 이상)일 때 못 찾은 단어 안내 — 같은 검색어로 다시 그릴 때는 반복하지 않음
const _missKey = {};
function notifyMissing(tab, terms, rows) {
  const key = terms.length > 1 ? terms.join(',') : '';
  if (_missKey[tab] === key) return;
  _missKey[tab] = key;
  if (!key) return;
  const miss = terms.filter(t => !rows.some(r => Object.values(r).some(v => matchQ(v, [t]))));
  toast(terms.length + '개 중 ' + (terms.length - miss.length) + '개 찾음'
    + (miss.length ? ' · 못 찾음: ' + miss.map(m => m.toUpperCase()).join(', ') : ''), miss.length ? 'er' : 'ok');
}

let hnMonth = 'all';   // 이력 필요 목록 월 필터 (예상출하일 yyyy-MM)
export function renderHistNeedTable() {
  // 통합 검색 — 상단 S/N 입력창 하나가 곧 「전체 이력 필요 목록」의 필터.
  const q = (document.getElementById('hnScan')?.value || '').trim().toLowerCase();
  const all = histNeedList();
  const work = all.filter(x => !x.pending && !x.noCard);   // 작업 대상만 (이력카드 없음 표시한 건 제외)
  renderNoCard(all.filter(x => x.noCard));
  let list = work;
  const terms = qTerms(q);
  if (terms.length) list = list.filter(x => [x.ship.product_name, x.ship.detector_sn, x.tft, x.ship.company].some(v => matchQ(v, terms)));
  // 예상출하일 월별 칩 — 검색 결과 기준 건수, 월 순서로 정렬
  const monthOf = x => String(x.ship.planned_ship_date || '').slice(0, 7) || '날짜 없음';
  list = [...list].sort((a, b) => monthOf(a).localeCompare(monthOf(b)) || String(a.ship.planned_ship_date || '').localeCompare(String(b.ship.planned_ship_date || '')));
  const mc = {}; list.forEach(x => { const m = monthOf(x); mc[m] = (mc[m] || 0) + 1; });
  if (hnMonth !== 'all' && !mc[hnMonth]) hnMonth = 'all';
  const mbox = document.getElementById('hnMonthChips');
  if (mbox) mbox.innerHTML = '<div class="chip' + (hnMonth === 'all' ? ' on' : '') + '" data-month="all">전체 ' + list.length + '</div>'
    + Object.keys(mc).sort().map(m => '<div class="chip' + (hnMonth === m ? ' on' : '') + '" data-month="' + esc(m) + '">'
      + esc(m.length === 7 ? m.slice(0, 4) + '년 ' + +m.slice(5) + '월' : m) + ' <b>' + mc[m] + '</b></div>').join('');
  if (hnMonth !== 'all') list = list.filter(x => monthOf(x) === hnMonth);
  state.histNeedList = list;
  const p5 = document.getElementById('p5'), cnt5 = document.getElementById('cnt5');
  if (p5) p5.textContent = list.length + '건';
  const bulk = document.getElementById('hnBulkNoCard');
  if (bulk) { bulk.style.display = state.histFlags && list.length ? '' : 'none'; bulk.textContent = '📭 보이는 ' + list.length + '건 이력카드 없음'; }
  if (cnt5) cnt5.textContent = work.length;   // 탭 배지 = 작업 대상 수 (미출하 제외)

  const th5 = document.getElementById('th5');
  if (th5 && !th5.childElementCount) {
    th5.innerHTML = '<tr><th class="hn-th" style="width:36px">#</th>'
      + '<th class="hn-th">품명</th><th class="hn-th">디텍터 S/N</th><th class="hn-th">TFT S/N</th>'
      + '<th class="hn-th">예상 출하일</th><th class="hn-th">업체 &amp; 병원명</th>'
      + '<th class="hn-th" style="width:104px">상태</th><th class="hn-th" style="width:96px">작업</th></tr>';
  }
  const b5 = document.getElementById('b5');
  if (!b5) return;
  if (!list.length) {
    b5.innerHTML = '<tr><td colspan="8" class="hn-empty">연동 안 된 출하건이 없습니다 👍</td></tr>';
    return;
  }
  const rows = [];
  for (let i = 0; i < list.length; i++) {
    const x = list[i], s = x.ship;
    const badge = x.status === 'thin'
      ? '<span class="hn-badge hn-thin">데이터 보강</span>'
      : x.guess
        ? '<span class="hn-badge hn-guess" title="생산관리대장 TFT가 ' + x.guess.dist + '글자 다름 — 큐에 넣어 확인 후 연결">대장 오기입 의심</span>'
          + '<div class="hn-guess-v">대장: ' + esc(x.guess.ledger) + '</div>'
      : x.status === 'no-prod'
        ? '<span class="hn-badge hn-noprod">생산기록 없음</span>'
        : '<span class="hn-badge hn-notft">TFT매칭 없음</span>';
    rows.push('<tr>'
      + '<td class="hn-rn">' + (i + 1) + '</td>'
      + '<td class="hn-c">' + esc(s.product_name) + '</td>'
      + '<td class="hn-c hn-mono hn-copy" data-copy="' + esc(s.detector_sn) + '" title="클릭하면 S/N 복사">' + esc(s.detector_sn) + '</td>'
      + '<td class="hn-c hn-mono hn-copy" data-copy="' + esc(x.tft) + '" title="클릭하면 S/N 복사">' + esc(x.tft) + '</td>'
      + '<td class="hn-c">' + esc(s.planned_ship_date) + '</td>'
      + '<td class="hn-c">' + esc(s.company) + '</td>'
      + '<td class="hn-c">' + badge + '</td>'
      + '<td class="hn-c"><button class="hn-write" data-det="' + esc(s.detector_sn)
      + '" data-tft="' + esc(x.tft) + '">＋ 큐에</button></td>'
      + '</tr>');
  }
  b5.innerHTML = rows.join('');
}

// 📭 이력카드 없음 — 실물 못 찾아 보류한 건 (표시일 순)
function renderNoCard(list) {
  const p8 = document.getElementById('p8'), b8 = document.getElementById('b8'), th8 = document.getElementById('th8');
  const box = document.getElementById('hnNoCardBox');
  if (box) box.style.display = state.histFlags ? '' : 'none';   // 표(SQL 11)가 없으면 숨김
  if (p8) p8.textContent = list.length + '건';
  if (!b8) return;
  if (th8 && !th8.childElementCount) {
    th8.innerHTML = '<tr><th class="hn-th" style="width:36px">#</th><th class="hn-th">품명</th><th class="hn-th">디텍터 S/N</th>'
      + '<th class="hn-th">TFT S/N</th><th class="hn-th">예상 출하일</th><th class="hn-th">업체 &amp; 병원명</th>'
      + '<th class="hn-th">표시일</th><th class="hn-th">메모</th><th class="hn-th" style="width:120px">작업</th></tr>';
  }
  if (!list.length) { b8.innerHTML = '<tr><td colspan="9" class="hn-empty">없음</td></tr>'; return; }
  list = [...list].sort((a, b) => String(b.noCard.flagged_at).localeCompare(String(a.noCard.flagged_at)));
  b8.innerHTML = list.map((x, i) => '<tr><td class="hn-rn">' + (i + 1) + '</td>'
    + '<td class="hn-c">' + esc(x.ship.product_name) + '</td>'
    + '<td class="hn-c hn-mono hn-copy" data-copy="' + esc(x.ship.detector_sn) + '">' + esc(x.ship.detector_sn) + '</td>'
    + '<td class="hn-c hn-mono hn-copy" data-copy="' + esc(x.tft) + '">' + esc(x.tft) + '</td>'
    + '<td class="hn-c">' + esc(x.ship.planned_ship_date) + '</td><td class="hn-c">' + esc(x.ship.company) + '</td>'
    + '<td class="hn-c">' + esc(new Date(x.noCard.flagged_at).toLocaleDateString('sv-SE')) + '</td>'
    + '<td class="hn-c">' + esc(x.noCard.memo || '') + '</td>'
    + '<td class="hn-c"><button class="hn-unflag" data-fid="' + x.noCard.id + '" data-det="' + esc(x.ship.detector_sn) + '">↩ 다시 작업 대상으로</button></td></tr>').join('');
}

// 입력 폼 「📭 이력카드 없음」 — 표시하고 큐에서 빼고 다음 건으로
async function markNoCard() {
  const q = (hnSel >= 0) ? hnQueue[hnSel] : null;
  if (!q || !state.histFlags) return;
  if (!requireEdit()) return;
  const memo = prompt('이력카드 없음으로 표시합니다.\n메모 (선택) — 예: 1~3월 카드 박스 확인함', '');
  if (memo === null) return;   // 취소
  const row = await dbInsert('hist_flags', { detector_sn: q.det, memo: memo.trim() || null });
  if (!row) { toast('표시 실패 — 다시 시도해주세요', 'er'); return; }
  state.histFlags.set(q.det, row);
  hnQueue.splice(hnSel, 1);
  hnSel = hnQueue.findIndex(x => !x.done);
  hnQueueSave();
  toast('📭 ' + q.det + ' 이력카드 없음으로 표시 — 아래 「이력카드 없음」에 모음', 'ok');
  renderHistNeed();
}

// 지금 보이는 목록(검색·월 칩 결과) 전체를 한 번에 이력카드 없음으로 — 예: 검색 「레메디」 후 일괄
async function bulkNoCard() {
  const list = state.histNeedList || [];
  if (!state.histFlags || !list.length) return;
  if (!requireEdit()) return;
  const dets = list.map(x => x.ship.detector_sn);
  const q = (document.getElementById('hnScan')?.value || '').trim();
  const memo = prompt('📭 지금 보이는 ' + dets.length + '건을 이력카드 없음으로 표시합니다.'
    + (q || hnMonth !== 'all' ? '' : '\n⚠ 검색·월 칩으로 좁히지 않은 「전체」 목록입니다!')
    + '\n대상: ' + dets.slice(0, 5).join(', ') + (dets.length > 5 ? ' 외 ' + (dets.length - 5) + '건' : '')
    + '\n\n메모 (선택, 모든 건에 같이 들어감) — 확인을 누르면 표시', q ? '검색: ' + q : '');
  if (memo === null) return;   // 취소
  const rows = await dbBulkInsert('hist_flags', dets.map(d => ({ detector_sn: d, memo: memo.trim() || null })));
  if (!rows.length) { toast('표시 실패 — 다시 시도해주세요 (이미 표시된 건이 섞였을 수 있음)', 'er'); return; }
  rows.forEach(r => state.histFlags.set(r.detector_sn, r));
  const done = new Set(rows.map(r => r.detector_sn));
  hnQueue = hnQueue.filter(x => !done.has(x.det));
  hnSel = hnQueue.findIndex(x => !x.done);
  hnQueueSave();
  toast('📭 ' + rows.length + '건 이력카드 없음으로 표시 — 아래 「이력카드 없음」에 모음', 'ok');
  renderHistNeed();
}

async function unmarkNoCard(id, det) {
  if (!requireEdit()) return;
  if (!(await dbDelete('hist_flags', [id]))) { toast('해제 실패 — 다시 시도해주세요', 'er'); return; }
  state.histFlags?.delete(det);
  toast(det + ' 다시 작업 대상으로', 'ok');
  renderHistNeed();
}

// 출하 예정 목록 (미출하 — 예상출하일이 아직 안 지난 건, 작업 대상 아님)
function renderHistPending() {
  const list = histNeedList().filter(x => x.pending)
    .sort((a, b) => String(a.ship.planned_ship_date) < String(b.ship.planned_ship_date) ? -1 : 1);
  const p6 = document.getElementById('p6');
  if (p6) p6.textContent = list.length + '건';
  const th6 = document.getElementById('th6');
  if (th6 && !th6.childElementCount) {
    th6.innerHTML = '<tr><th class="hn-th" style="width:36px">#</th>'
      + '<th class="hn-th">품명</th><th class="hn-th">디텍터 S/N</th>'
      + '<th class="hn-th">예상 출하일</th><th class="hn-th">국가</th><th class="hn-th">업체 &amp; 병원명</th></tr>';
  }
  const b6 = document.getElementById('b6');
  if (!b6) return;
  if (!list.length) {
    b6.innerHTML = '<tr><td colspan="6" class="hn-empty">출하 예정 대기 건이 없습니다</td></tr>';
    return;
  }
  b6.innerHTML = list.map((x, i) => {
    const s = x.ship;
    return '<tr>'
      + '<td class="hn-rn">' + (i + 1) + '</td>'
      + '<td class="hn-c">' + esc(s.product_name) + '</td>'
      + '<td class="hn-c hn-mono hn-copy" data-copy="' + esc(s.detector_sn) + '" title="클릭하면 S/N 복사">' + esc(s.detector_sn) + '</td>'
      + '<td class="hn-c">' + esc(s.planned_ship_date) + '</td>'
      + '<td class="hn-c">' + esc(s.country) + '</td>'
      + '<td class="hn-c">' + esc(s.company) + '</td>'
      + '</tr>';
  }).join('');
}

// 검사포장 폴더 오류 — tft-sync가 인식 못한 폴더 목록 (품질팀 검토용)
//  spacing: 띄어쓰기 누락 (TFT+디텍터 붙음) — 폴더명만 수정하면 인식됨
//  review : 그 외 (디텍터 누락 / 오타 / 묶음 외 단독 등) — 수동 검토 필요
//  inner  : 폴더명 TFT ≠ 안쪽 원본 폴더(장비가 만든 이름)의 TFT — 동기화가 원본 값으로 자동 연결 중
//           (tft_match.note 「폴더명 TFT 바깥값」). 담당자가 실물 확인 후 폴더명을 고치면 목록에서 사라짐
function innerTftFixes() {
  return (state.tftmD || []).filter(t => /폴더명 TFT \S/.test(t.note || '')).map(t => ({
    outer: t.note.match(/폴더명 TFT (\S+)/)[1], inner: t.tft_sn, det: t.detector_sn, date: t.ship_date || '',
  })).sort((a, b) => (a.date < b.date ? 1 : -1));
}
function renderFolderIssues() {
  const list = state.folderIssues || [], fx = innerTftFixes();
  const p7 = document.getElementById('p7');
  if (p7) p7.textContent = (list.length + fx.length) + '건';
  const sum = document.getElementById('fiSummary');
  if (sum) {
    const nSp = list.filter(x => x.issue_type === 'spacing').length;
    const nRv = list.length - nSp;
    sum.textContent = list.length + fx.length ? ('띄어쓰기 누락 ' + nSp + ' · 폴더명 TFT 자동 보정 ' + fx.length + ' · 검토 필요 ' + nRv) : '인식 못한 폴더 없음 👍';
  }
  const th7 = document.getElementById('th7');
  if (th7 && !th7.childElementCount) {
    th7.innerHTML = '<tr><th class="hn-th" style="width:36px">#</th>'
      + '<th class="hn-th" style="width:120px">분류</th>'
      + '<th class="hn-th">폴더명</th>'
      + '<th class="hn-th">권장 조치</th></tr>';
  }
  const b7 = document.getElementById('b7');
  if (!b7) return;
  if (!list.length && !fx.length) {
    b7.innerHTML = '<tr><td colspan="4" class="hn-empty">tft-sync가 모든 폴더를 정상 인식했습니다 👍</td></tr>';
    return;
  }
  // spacing 먼저(쉽게 고침), 그 다음 폴더명 TFT 자동 보정, review
  const sorted = [...list].sort((a, b) => (a.issue_type === 'spacing' ? -1 : 1) - (b.issue_type === 'spacing' ? -1 : 1));
  const nSp = sorted.filter(x => x.issue_type === 'spacing').length;
  const fxRows = fx.map((x, k) => '<tr>'
    + '<td class="hn-rn">' + (nSp + k + 1) + '</td>'
    + '<td class="hn-c"><span class="hn-badge" style="background:#e8f0fe;color:#1e3a8a">폴더명 TFT 자동 보정</span></td>'
    + '<td class="hn-c hn-mono hn-copy" data-copy="' + esc(x.det) + '" title="클릭하면 디텍터 S/N 복사 (폴더 찾기용)">' + esc(x.date + ' ' + x.outer + ' ' + x.det) + ' …</td>'
    + '<td class="hn-c" style="color:#666;font-size:11px">폴더명 TFT <b>' + esc(x.outer) + '</b> → 안쪽 원본 <b>' + esc(x.inner) + '</b> · 실물 확인 후 폴더명 수정</td>'
    + '</tr>');
  const rows = sorted.map((x, i) => {
    if (i >= nSp) i += fx.length;   // 자동 보정 줄이 띄어쓰기 누락 바로 뒤에 끼므로 번호를 밀어 줌
    const isSp = x.issue_type === 'spacing';
    const badge = isSp
      ? '<span class="hn-badge" style="background:#fff5e1;color:#7a4a00">띄어쓰기 누락</span>'
      : '<span class="hn-badge" style="background:#fde7e7;color:#8a1f1f">검토 필요</span>';
    const action = isSp
      ? 'TFT와 디텍터 사이에 공백 추가'
      : '디텍터 S/N 추가 또는 폴더 정리';
    return '<tr>'
      + '<td class="hn-rn">' + (i + 1) + '</td>'
      + '<td class="hn-c">' + badge + '</td>'
      + '<td class="hn-c hn-mono hn-copy" data-copy="' + esc(x.folder_name) + '" title="클릭하면 폴더명 복사">' + esc(x.folder_name) + '</td>'
      + '<td class="hn-c" style="color:#666;font-size:11px">' + action + '</td>'
      + '</tr>';
  });
  rows.splice(nSp, 0, ...fxRows);
  b7.innerHTML = rows.join('');
}

// 폴더 오류 전체를 카톡 공유용 텍스트로 클립보드 복사
function copyFolderIssuesText() {
  const list = state.folderIssues || [], fx = innerTftFixes();
  if (!list.length && !fx.length) { toast('공유할 폴더 오류가 없습니다', 'info'); return; }
  const nSp = list.filter(x => x.issue_type === 'spacing').length;
  const nRv = list.length - nSp;
  const lines = ['[검사포장 폴더명 검토 요청]',
    '총 ' + (list.length + fx.length) + '건 (띄어쓰기 누락 ' + nSp + ' · 폴더명 TFT 오기입 ' + fx.length + ' · 검토 필요 ' + nRv + ')',
    ''];
  if (nSp > 0) {
    lines.push('▣ 띄어쓰기 누락 — TFT와 디텍터 사이에 공백만 넣으면 자동 인식됨:');
    list.filter(x => x.issue_type === 'spacing').forEach(x => lines.push('  • ' + x.folder_name));
    lines.push('');
  }
  if (fx.length) {
    lines.push('▣ 폴더명 TFT 오기입 — 폴더 안쪽 원본(장비가 만든 이름)의 TFT와 달라서 시스템은 원본 TFT로 연결해 둠.');
    lines.push('   실물 TFT 라벨 확인 후 폴더명 수정 부탁. 바깥(폴더명) 값이 맞으면 회신:');
    fx.forEach(x => lines.push('  • ' + x.det + ' (' + x.date + ') : 폴더명 ' + x.outer + ' → 원본 ' + x.inner));
    lines.push('');
  }
  if (nRv > 0) {
    lines.push('▣ 검토 필요 — 디텍터 누락/오타/묶음 외 단독 폴더:');
    list.filter(x => x.issue_type !== 'spacing').forEach(x => lines.push('  • ' + x.folder_name));
  }
  const text = lines.join('\n');
  copyCellText(text);  // 기존 클립보드 헬퍼 재사용
}

// 이력 필요 탭 전체 렌더 (목록 + 출하예정 + 큐 + 폼)
// 진단 바 — 입력 S/N의 실제 상태를 4분할 카드로 표시.
//  생산기록 / 출하완료 폴더 / 검사포장 / 종합 — 어느 시스템에 데이터가 있고 어디서 끊겼는지 한눈에.
//  「전체 이력 필요 목록에는 없는데 알고보니 오기입이라 아예 작성 안 됨」 케이스 방지가 목적.
function renderHnDiag() {
  const diag = document.getElementById('hnDiag');
  if (!diag) return;
  const raw = (document.getElementById('hnScan')?.value || '').trim();
  const q = raw.toLowerCase();
  const work = histNeedList().filter(x => !x.pending);

  // 빈 입력·다중 검색(쉼표) — 1줄 컴팩트 (S/N 하나 진단은 단일 검색일 때만)
  if (!q || q.includes(',')) {
    diag.className = 'hn-diag muted';
    diag.innerHTML = '<span class="hnd-ic">📋</span><b>전체 이력 필요 목록 ' + work.length + '건</b>'
      + '<span class="hnd-sep">·</span><span class="hnd-meta">S/N을 입력하면 실시간으로 좁아집니다</span>';
    return;
  }

  // 직접 부분 매칭
  const matches = work.filter(x => [x.ship.product_name, x.ship.detector_sn, x.tft, x.ship.company]
    .some(v => v && String(v).toLowerCase().includes(q)));
  const directProd = state.prodD.filter(p => p.tft_sn && String(p.tft_sn).toLowerCase().includes(q));
  const directTftm = state.tftmD.filter(t =>
    (t.tft_sn && String(t.tft_sn).toLowerCase().includes(q)) ||
    (t.detector_sn && String(t.detector_sn).toLowerCase().includes(q)));
  const directShip = state.shipD.filter(s => s.detector_sn && String(s.detector_sn).toLowerCase().includes(q));

  // S/N이 아닌 검색(품명·업체 등)으로 work만 매칭된 경우 — 1줄 안내로 처리
  if (matches.length > 0 && directProd.length === 0 && directTftm.length === 0 && directShip.length === 0) {
    diag.className = 'hn-diag warn';
    diag.innerHTML = '<span class="hnd-ic">📝</span><b>' + matches.length + '건 매칭 — 이력 작성 대상</b>'
      + '<span class="hnd-sep">·</span><span class="hnd-meta">아래 목록 참고 또는 S/N으로 좁히기</span>';
    return;
  }

  // 대표 TFT/디텍터 결정 — 검색어가 TFT든 디텍터든 시작점으로 사용 가능한 값 선택
  const reprTft = (directProd[0]?.tft_sn) || (directTftm[0]?.tft_sn) || '';
  const reprDet = (directTftm[0]?.detector_sn) || (directShip[0]?.detector_sn) || '';

  // 크로스 참조 — 대표값으로 다른 시스템도 조회 (검색 시작점이 한쪽이어도 다른 시스템 상태가 정확히 잡힘)
  let prodRow = directProd[0] || null;
  if (!prodRow && reprTft) prodRow = state.tftMap[reprTft] || null;
  let tftmRow = directTftm[0] || null;
  if (!tftmRow && reprDet) tftmRow = state.tftmD.find(t => t.detector_sn === reprDet) || null;
  if (!tftmRow && reprTft) tftmRow = state.tftmD.find(t => t.tft_sn === reprTft) || null;
  let shipRow = directShip[0] || null;
  if (!shipRow && reprDet) shipRow = state.shipD.find(s => s.detector_sn === reprDet) || null;

  const prodHas = !!prodRow;
  const tftmHas = !!tftmRow;
  const shipHas = !!shipRow;
  const sampleProd = prodRow;
  const sampleTftm = tftmRow;
  const sampleShip = shipRow;
  const matchedTft = prodRow?.tft_sn || tftmRow?.tft_sn || reprTft || '';
  const matchedDet = tftmRow?.detector_sn || shipRow?.detector_sn || reprDet || '';

  // 생산기록이 비어있는지(thin) 판정 — 종합에 반영
  const thinProd = prodHas && isThinProd(sampleProd);

  // 종합 판정
  let vTxt, vCls, vDetail;
  if (prodHas && tftmHas && shipHas) {
    if (thinProd) {
      vTxt = '📝 데이터 보강 권장'; vCls = 'warn';
      vDetail = 'CPU·MAINBOARD·작업자 중<br>비어있는 칸 채우기 권장';
    } else {
      vTxt = '✓ 완료된 출하건'; vCls = 'ok'; vDetail = '추가 작업 불필요';
    }
  } else if (shipHas && tftmHas && !prodHas) {
    vTxt = '📝 이력 작성 필요'; vCls = 'warn';
    vDetail = '아래 「＋ 큐에」<br>버튼으로 작업 시작';
  } else if (shipHas && !tftmHas && !prodHas) {
    vTxt = '⚠ 폴더 미작성'; vCls = 'warn';
    vDetail = '출하완료 폴더 미작성<br>또는 출하 예정';
  } else if (!shipHas && tftmHas && !prodHas) {
    vTxt = '⚠ 검사포장 누락'; vCls = 'warn';
    vDetail = '폴더엔 있으나<br>검사포장 데이터 없음';
  } else if (prodHas && (!tftmHas || !shipHas)) {
    vTxt = '⚠ 부분 매칭'; vCls = 'warn';
    vDetail = '일부 시스템에만 존재<br>데이터 정합성 확인';
  } else {
    vTxt = '⚠ 오기입 의심'; vCls = 'no';
    vDetail = '이력카드 TFT 재확인<br>또는 디텍터로 검색';
  }

  // 4분할 카드 렌더
  diag.className = 'hn-diag hn-diag-cards';
  diag.innerHTML =
    '<div class="dcard ' + (prodHas ? (thinProd ? 'warn' : 'ok') : 'no') + '">'
      + '<div class="dt"><span class="dot"></span>생산기록</div>'
      + '<div class="dv">' + (prodHas ? (thinProd ? '있음 (빈약)' : '있음 ✓') : '없음 ✗') + '</div>'
      + '<div class="dm">' + (prodHas
        ? '작업자 ' + esc(sampleProd.worker || '-') + '<br>완료 ' + esc(sampleProd.completed_date || '-')
        : 'production에<br>해당 TFT 없음') + '</div>'
    + '</div>'
    + '<div class="dcard ' + (tftmHas ? 'ok' : 'no') + '">'
      + '<div class="dt"><span class="dot"></span>출하완료 폴더</div>'
      + '<div class="dv">' + (tftmHas ? '있음 ✓' : '없음 ✗') + '</div>'
      + '<div class="dm">' + (tftmHas
        ? '디텍터 ' + esc(matchedDet || sampleTftm.detector_sn || '-') + '<br>TFT ' + esc(matchedTft || sampleTftm.tft_sn || '-')
        : 'tft_match에<br>해당 S/N 없음') + '</div>'
    + '</div>'
    + '<div class="dcard ' + (shipHas ? 'ok' : 'no') + '">'
      + '<div class="dt"><span class="dot"></span>검사포장</div>'
      + '<div class="dv">' + (shipHas ? '있음 ✓' : '없음 ✗') + '</div>'
      + '<div class="dm">' + (shipHas
        ? esc(sampleShip.product_name || '-') + '<br>' + esc(sampleShip.company || '-')
        : '출하건에<br>해당 디텍터 없음') + '</div>'
    + '</div>'
    + '<div class="dcard ' + vCls + '">'
      + '<div class="dt"><span class="dot"></span>종합</div>'
      + '<div class="dv">' + vTxt + '</div>'
      + '<div class="dm">' + vDetail
        + (prodHas
            ? '<br><button class="diag-edit-btn" data-det="' + esc(matchedDet) + '" data-tft="' + esc(matchedTft) + '" title="생산이력 폼을 수정 모드로 엽니다">✏ 생산이력 수정</button>'
            : '')
      + '</div>'
    + '</div>';
}

// 진단 카드의 「✏ 생산이력 수정」 → 큐에 done 상태로 추가하고 폼을 수정 모드로 열기
function startDiagEdit(det, tft) {
  det = String(det || '').trim();
  if (!det) return;
  let qi = hnQueue.findIndex(q => q.det === det);
  if (qi < 0) {
    hnQueue.push({ det, tft: (tft || '').trim(), done: true });
    qi = hnQueue.length - 1;
  } else {
    hnQueue[qi].done = true;
    if (tft && !hnQueue[qi].tft) hnQueue[qi].tft = tft.trim();
  }
  hnSel = qi;
  hnQueueSave();
  renderHistNeed();
  setTimeout(() => document.getElementById('hnFormArea')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 100);
}

export function renderHistNeed() {
  renderHistNeedTable();
  renderHnDiag();
  renderHistPending();
  renderQueue();
  renderHnForm();
  state.tabRendered.histneed = true;
}

export function initHistNeed() {
  hnQueueLoad();

  // 검색 박스 — 타이핑/붙여넣기 즉시 하단 목록 + 진단 바 실시간 갱신.
  //  Enter는 큐에 추가하고 입력칸 비우는 「스캔」 동작 유지.
  const scan = document.getElementById('hnScan');
  if (scan) {
    scan.addEventListener('keydown', e => {
      e.stopPropagation();                     // 그리드 키보드 핸들러 간섭 방지
      if (e.key === 'Enter') {
        e.preventDefault();
        const ok = hnScan(scan.value);
        scan.value = '';
        renderHistNeed();                      // Enter 후엔 입력 비워졌으니 전체 목록·진단 리셋
        scan.focus();
      }
    });
    // 입력/붙여넣기 → 즉시 필터 + 진단
    scan.addEventListener('input', () => { renderHistNeedTable(); renderHnDiag(); });
    // 전역 paste 핸들러(그리드용)가 가로채지 못하게 정지 — 네이티브 붙여넣기 보장
    scan.addEventListener('paste', e => e.stopPropagation());
  }

  // 큐 비우기
  document.getElementById('hnQueueClear')?.addEventListener('click', () => {
    if (!hnQueue.length) return;
    hnQueue = []; hnSel = -1; hnQueueSave(); renderHistNeed();
  });

  // 큐 칩 — 클릭 선택 / × 제거
  document.getElementById('hnQueue')?.addEventListener('click', e => {
    const x = e.target.closest('.hn-qx');
    if (x) {
      hnQueue.splice(+x.dataset.qx, 1);
      hnSel = hnQueue.findIndex(q => !q.done);
      hnQueueSave(); renderHistNeed();
      return;
    }
    const chip = e.target.closest('.hn-qchip');
    if (chip) { hnSel = +chip.dataset.qi; renderQueue(); renderHnForm(); }
  });

  // 폼 영역 — 저장 / 건너뛰기, Tab 등 키보드는 그리드 핸들러로 전파 차단
  const area = document.getElementById('hnFormArea');
  if (area) {
    area.addEventListener('keydown', e => e.stopPropagation());
    area.addEventListener('click', e => {
      if (e.target.closest('.hn-save')) saveHnForm();
      else if (e.target.closest('.hn-skip')) hnSkip();
      else if (e.target.closest('.hn-guess-fix')) applyTftGuess();
      else if (e.target.closest('.hn-nocard')) markNoCard();
      else if (e.target.closest('.hn-fixcopy') && lastTftFix) copyCellText(lastTftFix.text);
      else if (e.target.closest('.hn-copy')) copyCellText(e.target.closest('.hn-copy').dataset.copy);
    });
    // 날짜 칸은 입력을 마치면 바로 2026-05-30 형식으로 보여줌 (260530 등으로 입력해도 됨)
    area.addEventListener('focusout', e => {
      const pf = e.target.dataset?.pf;
      if (pf && DATE_FIELDS.has(pf)) e.target.value = normDate(e.target.value);
    });
  }

  document.getElementById('hnBulkNoCard')?.addEventListener('click', bulkNoCard);

  // 📭 이력카드 없음 목록 — S/N 복사 / 다시 작업 대상으로
  document.getElementById('b8')?.addEventListener('click', e => {
    const cp = e.target.closest('.hn-copy');
    if (cp) { copyCellText(cp.dataset.copy); return; }
    const u = e.target.closest('.hn-unflag');
    if (u) unmarkNoCard(+u.dataset.fid, u.dataset.det);
  });

  // 🧾 수정 이력 창
  document.getElementById('fixLogBtn')?.addEventListener('click', openFixLog);
  const flBg = document.getElementById('fixLogBg');
  document.getElementById('fixLogClose')?.addEventListener('click', () => flBg?.classList.remove('show'));
  flBg?.addEventListener('click', e => {
    if (e.target === flBg) { flBg.classList.remove('show'); return; }
    const w = e.target.closest('[data-flw]');
    if (w) { fixLogWorker = w.dataset.flw; renderFixLog(); return; }
    const c = e.target.closest('[data-fld]');
    if (c) copyCellText(fixLogKakao(c.dataset.fld));
  });

  // 월 칩 — 예상출하일 기준 월별로 보기
  document.getElementById('hnMonthChips')?.addEventListener('click', e => {
    const c = e.target.closest('[data-month]');
    if (!c) return;
    hnMonth = c.dataset.month;
    renderHistNeedTable();
  });

  // 하단 목록 — S/N 셀 클릭 복사 / [＋ 큐에] 버튼
  document.getElementById('b5')?.addEventListener('click', e => {
    const cp = e.target.closest('.hn-copy');
    if (cp) { copyCellText(cp.dataset.copy); return; }
    const w = e.target.closest('.hn-write');
    if (!w) return;
    hnAddToQueue(w.dataset.det, w.dataset.tft);
    renderHistNeed();
    document.getElementById('hnFormArea')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });

  // 출하 예정 목록 — S/N 셀 클릭 복사
  document.getElementById('b6')?.addEventListener('click', e => {
    const cp = e.target.closest('.hn-copy');
    if (cp) copyCellText(cp.dataset.copy);
  });

  // 폴더 오류 — 폴더명 셀 클릭 복사 / 전체 복사 버튼
  document.getElementById('b7')?.addEventListener('click', e => {
    const cp = e.target.closest('.hn-copy');
    if (cp) copyCellText(cp.dataset.copy);
  });
  document.getElementById('fiCopyAll')?.addEventListener('click', copyFolderIssuesText);

  // 통합취합본·TFT 매칭 — 읽기 전용 셀에 .copy 클래스로 클릭 복사 (document 위임)
  document.addEventListener('click', e => {
    const cp = e.target.closest('td.copy');
    if (cp && cp.dataset.copy) copyCellText(cp.dataset.copy);
  });

  // 진단 카드의 「✏ 생산이력 수정」 클릭 — 큐에 done 상태로 추가 + 폼을 수정 모드로
  document.getElementById('hnDiag')?.addEventListener('click', e => {
    const b = e.target.closest('.diag-edit-btn');
    if (b) startDiagEdit(b.dataset.det, b.dataset.tft);
  });
}

// 모든 탭의 카운트 배지를 한 번에 갱신 (탭을 클릭하지 않아도 숫자가 보이도록)
export function updateTabCounts() {
  const set = (id, n) => { const e = document.getElementById(id); if (e) e.textContent = n; };
  set('cnt1', state.shipD.length);
  set('cnt2', state.prodD.length);
  set('cnt3', state.shipD.length);   // 통합취합본 = 검사포장 행 수만큼
  set('cnt4', state.tftmD.length);
  set('cnt5', histNeedList().filter(x => !x.pending).length);
}

export function renderAll() {
  if (state.curTab === 'ship') renderShipmentTable();
  else if (state.curTab === 'prod') renderProductionTable();
  else if (state.curTab === 'merge') renderMergeTable();
  else if (state.curTab === 'tftm') renderTftmTable();
  else if (state.curTab === 'histneed') renderHistNeed();
  else if (state.curTab === 'kpi') {
    import('./kpi.js').then(m => m.renderKPI()).catch(() => {});
  }
}

export { SHIP_SN_FIELDS, PROD_SN_FIELDS, rowHasDup };
