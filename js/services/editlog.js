// ═══════════════════════════════════════
// EDIT LOG — 누가 · 언제 · 어느 칸을 무엇에서 무엇으로 (edit_log 표)
//   저장할 때 dirty.js가 logEdits()로 쌓고, 여기서 읽어 ① 🕘 서랍(시간순 · 사람별) ② 최근 바뀐 칸 주황 모서리로 보여 줌.
//   조립 도우미도 같은 표에 씀 (via = '조립 도우미').
// ═══════════════════════════════════════
import { getSupabase, SHIP_FIELDS, SHIP_HEADS, PROD_FIELDS, PROD_HEADS } from '../config.js';
import { state } from '../state.js';
import { toast } from './ui.js';

const DAY = 86400000;
const MARK_MS = 3 * DAY;   // 칸 표시: 최근 3일
const COLS = 'id,at,who,via,tbl,row_id,row_label,action,field,before_val,after_val';
const TBL = { shipment: '출하', production: '생산' };
const T2TBL = { s: 'shipment', p: 'production' };
const DOTS = ['#3b6de0', '#16a34a', '#d97706', '#9333ea', '#0891b2', '#be185d'];

const $ = id => document.getElementById(id);
const esc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const pad = n => String(n).padStart(2, '0');
const ymd = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const hm = d => pad(d.getHours()) + ':' + pad(d.getMinutes());
const val = v => (v == null || v === '' ? '(빈칸)' : esc(v));
const headOf = (tbl, f) => {
  const fs = tbl === 'shipment' ? SHIP_FIELDS : PROD_FIELDS, hs = tbl === 'shipment' ? SHIP_HEADS : PROD_HEADS;
  const i = fs.indexOf(f);
  return i < 0 ? f : hs[i].replace(/\n/g, ' ');
};
const whoTag = l => '<b class="el-who"><i style="background:' + DOTS[[...l.who].reduce((a, c) => a + c.charCodeAt(0), 0) % DOTS.length] + '"></i>' + esc(l.who) + '</b>'
  + (l.via && l.via !== '웹' ? ' <span class="el-via">' + esc(l.via) + '</span>' : '');
const chg = l => (l.action === '수정'
  ? '<span class="el-f">' + esc(headOf(l.tbl, l.field)) + '</span> <span class="el-old">' + val(l.before_val) + '</span> → <b>' + val(l.after_val) + '</b>'
  : '<span class="el-bd ' + (l.action === '추가' ? 'add' : 'del') + '">줄 ' + esc(l.action) + '</span>');

// 빈칸을 처음 채운 것은 바꾼 게 아니라 입력 — 서랍 · 칸 표시에서 뺌 (기록 자체는 edit_log에 남음)
const shown = d => d.filter(l => l.action !== '수정' || (l.before_val != null && l.before_val !== ''));

let list = [];            // 최근 7일, 최신순
let byCell = new Map();   // 'tbl:row_id:field' → 최근 3일 기록(최신순)
let loadErr = false;
let rerender = () => {};
let fWho = '', fRow = null, rowList = [];   // 서랍 거르기: 사람 / 한 줄(그 줄은 기간 제한 없이 따로 읽음)

// ── 기록에 남길 이름 (이 PC 브라우저에 기억) ──
export const getWho = () => { try { return (localStorage.getItem('edit_who') || '').trim(); } catch (e) { return ''; } };
export function setWho(n) {
  try { localStorage.setItem('edit_who', n.trim()); } catch (e) { /* 저장 막힌 브라우저면 매번 물음 */ }
  paintWho();
}
function paintWho() { const b = $('emWho'); if (b) b.textContent = getWho() ? '기록 이름: ' + getWho() + ' · 바꾸기' : '기록 이름 넣기'; }

export function askWho() {
  return new Promise(res => {
    const bg = $('editWhoBg'), inp = $('editWhoInput'), ok = $('editWhoOk'), no = $('editWhoCancel');
    if (!bg) { res(getWho()); return; }
    inp.value = getWho(); bg.classList.add('show'); setTimeout(() => inp.select(), 30);
    const done = v => { bg.classList.remove('show'); if (v) setWho(v); res(v); };
    ok.onclick = () => { const v = inp.value.trim(); if (v) done(v); else inp.focus(); };
    no.onclick = () => done('');
    inp.onkeydown = e => { e.stopPropagation(); if (e.key === 'Enter') ok.onclick(); if (e.key === 'Escape') done(''); };
  });
}
export const ensureWho = async () => getWho() || askWho();

// ── 읽기 ──
function setList(d, quiet) {
  const sig = [...byCell.keys()].join();
  list = shown(d); byCell = new Map();
  const cut = Date.now() - MARK_MS;
  list.forEach(l => {
    if (l.action !== '수정' || new Date(l.at) < cut) return;
    const k = l.tbl + ':' + l.row_id + ':' + l.field;
    if (!byCell.has(k)) byCell.set(k, []);
    byCell.get(k).push(l);
  });
  renderDrawer();
  // 칸 표시가 달라졌을 때만 표를 다시 그림 (칸을 고치는 중이면 건드리지 않음 — 다음 그릴 때 반영)
  if (!quiet && !state.editing && sig !== [...byCell.keys()].join()) rerender();
}

async function load() {
  const sb = getSupabase(); if (!sb) return;
  const { data, error } = await sb.from('edit_log').select(COLS)
    .gte('at', new Date(Date.now() - 7 * DAY).toISOString()).order('id', { ascending: false }).limit(1000);
  loadErr = !!error;
  if (error) { renderDrawer(); return; }
  setList(data || []);
}

// cell.js가 칸을 그릴 때 부름 — 최근 바뀐 칸이면 ' elog'
export const elogCls = (t, id, f) => (byCell.size && byCell.has(T2TBL[t] + ':' + id + ':' + f) ? ' elog' : '');

// ── 쓰기 (dirty.js 저장 직후) ──
export async function logEdits(rows) {
  if (!rows.length) return;
  const who = getWho() || '(이름 없음)';
  // 줄마다 칸 구성이 같아야 한 번에 들어감 → 빈 칸도 null로 채움
  const body = rows.map(r => ({ who, via: '웹', tbl: r.tbl, row_id: r.row_id ?? null, row_label: r.row_label ?? null, action: r.action || '수정',
    field: r.field ?? null, before_val: r.before_val ?? null, after_val: r.after_val ?? null }));
  const { data, error } = await getSupabase().from('edit_log').insert(body).select(COLS);
  if (error) { console.error('변경 기록 실패:', error); toast('저장은 됐지만 변경 기록을 남기지 못했어요', 'er'); return; }
  setList([...(data || []).reverse(), ...list], true);   // 표는 저장 쪽에서 곧 다시 그림
}

// ── 서랍 ──
function renderDrawer() {
  const body = $('editLogBody'), chips = $('editLogChips'); if (!body) return;
  if (loadErr) { chips.innerHTML = ''; body.innerHTML = '<p class="rl-note">변경 기록을 불러오지 못했어요 (기록 표 준비 전이거나 연결 실패).</p>'; return; }
  const base = fRow ? rowList : list;
  const names = [...new Set(base.map(l => l.who))];
  if (fWho && !names.includes(fWho)) fWho = '';
  chips.innerHTML = (fRow ? '<button class="on" data-row="x" title="전체 기록으로 돌아가기">' + esc(fRow.label) + ' 줄만 ✕</button>' : '')
    + (names.length > 1 ? ['', ...names].map(n => '<button class="' + (fWho === n ? 'on' : '') + '" data-w="' + esc(n) + '">' + (n ? esc(n) : '전체') + ' ' + base.filter(l => !n || l.who === n).length + '</button>').join('') : '');
  const today = ymd(new Date());
  let day = '', h = '';
  base.filter(l => !fWho || l.who === fWho).forEach(l => {
    const d = new Date(l.at), k = ymd(d);
    if (k !== day) { day = k; h += '<div class="el-day">' + (k === today ? '오늘 · ' : '') + k + '</div>'; }
    h += '<div class="el-it"><span class="el-t">' + hm(d) + '</span><div>' + whoTag(l) + ' <span class="el-tb">' + (TBL[l.tbl] || esc(l.tbl)) + '</span> '
      + '<span class="el-sn" data-tbl="' + esc(l.tbl) + '" data-id="' + esc(l.row_id) + '" title="이 줄 기록만 보기">' + esc(l.row_label || '#' + l.row_id) + '</span>'
      + '<div class="el-ch">' + chg(l) + '</div></div></div>';
  });
  body.innerHTML = h || '<p class="rl-note">' + (fRow ? '이 줄에 남은 변경 기록이 없어요.' : '최근 7일 안에 남은 변경 기록이 없어요.') + '</p>';
}

// 한 줄의 기록 전체 (오른쪽 클릭 「이 줄 변경 기록」 · 서랍에서 번호 누르기)
export async function openRowLog(tbl, id, label) {
  fRow = { tbl, id, label: label || '#' + id }; fWho = ''; rowList = [];
  $('editLogDrawer')?.classList.add('show'); renderDrawer();
  const { data, error } = await getSupabase().from('edit_log').select(COLS).eq('tbl', tbl).eq('row_id', id).order('id', { ascending: false }).limit(300);
  if (!fRow || fRow.tbl !== tbl || String(fRow.id) !== String(id)) return;   // 그 사이 다른 줄을 열었음
  loadErr = !!error; rowList = shown(data || []); renderDrawer();
}

// ── 칸 위 말풍선 ──
function initPop() {
  const pop = $('elogPop'); if (!pop) return;
  document.addEventListener('mouseover', e => {
    const td = e.target.closest ? e.target.closest('td.elog') : null;
    const ls = td && !state.editing ? byCell.get(T2TBL[td.dataset.t] + ':' + td.dataset.id + ':' + td.dataset.f) : null;
    if (!ls) { pop.classList.remove('show'); return; }
    const l = ls[0], d = new Date(l.at);
    pop.innerHTML = whoTag(l) + ' · ' + ymd(d).slice(5) + ' ' + hm(d) + '<br><span class="el-old">' + val(l.before_val) + '</span> → <b>' + val(l.after_val) + '</b>'
      + '<small>' + (ls.length > 1 ? '최근 3일 동안 ' + ls.length + '번 바뀜 · ' : '') + '오른쪽 클릭 → 이 줄 변경 기록</small>';
    pop.classList.add('show');
    const r = td.getBoundingClientRect();
    pop.style.left = Math.max(4, Math.min(r.left, innerWidth - pop.offsetWidth - 8)) + 'px';
    pop.style.top = (r.bottom + pop.offsetHeight + 8 > innerHeight ? r.top - pop.offsetHeight - 4 : r.bottom + 4) + 'px';
  });
}

export function initEditLog(onChange) {
  rerender = onChange || rerender;
  const drawer = $('editLogDrawer');
  $('editLogBtn')?.addEventListener('click', () => { fRow = null; drawer?.classList.add('show'); renderDrawer(); load(); });
  $('editLogClose')?.addEventListener('click', () => drawer?.classList.remove('show'));
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && drawer?.classList.contains('show')) drawer.classList.remove('show'); });
  $('editLogChips')?.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.row) fRow = null; else fWho = b.dataset.w;
    renderDrawer();
  });
  $('editLogBody')?.addEventListener('click', e => { const s = e.target.closest('.el-sn'); if (s && s.dataset.id) openRowLog(s.dataset.tbl, s.dataset.id, s.textContent); });
  $('emWho')?.addEventListener('click', askWho);
  initPop(); paintWho(); load();
}
