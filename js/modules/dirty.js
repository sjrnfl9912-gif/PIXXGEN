// ═══════════════════════════════════════
// DIRTY TRACKING + BATCH SAVE
// ═══════════════════════════════════════
import { getSupabase } from '../config.js';
import { state, rebuildTft, rebuildDetTft, markDupDirty, invalidateAllTabs, invalidateOtherTabs } from '../state.js';
import { renderAll } from './table.js';
import { saveCache } from '../services/storage.js';
import { toast } from '../services/ui.js';
import { requireEdit } from '../services/editmode.js';
import { ensureWho, logEdits } from '../services/editlog.js';

let isSaving = false;

// ── 변경 기록용 ──
const txt = v => (v == null || v === '' ? null : String(v));
const labelOf = (table, r) => (r ? (table === 'shipment' ? r.detector_sn || r.mgmt_no : r.prod_no || r.tft_sn) || null : null);
const filled = r => JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k, v]) => v != null && v !== '' && k !== 'created_at')));
// 저장 직전 DB 값 = 기록의 「이전값」 (화면 값이 아니라 실제로 덮어쓰는 값). cols 없으면 줄 전체.
async function readBefore(sb, table, ids, cols) {
  const m = {};
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await sb.from(table).select(cols ? ['id', ...cols].join(',') : '*').in('id', ids.slice(i, i + 200));
    (data || []).forEach(r => { m[r.id] = r; });
  }
  return m;
}

export async function saveAll() {
  // 중복 저장 방지
  if (isSaving) { toast('저장 진행 중...', 'info'); return; }
  if (!requireEdit()) return;
  const { endEdit } = await import('./editing.js');
  endEdit();
  if (!state.hasChanges) { toast('변경사항 없음', 'info'); return; }
  const sb = getSupabase(); if (!sb) { toast('DB 연결 실패', 'er'); return; }
  if (!await ensureWho()) { toast('이름을 넣어야 저장돼요 — 누가 고쳤는지 변경 기록에 남아요', 'info'); return; }
  isSaving = true;
  const btn = document.getElementById('saveBtn');
  const status = document.getElementById('saveStatus');
  if (btn) { btn.disabled = true; btn.textContent = '💾 저장 중...'; }

  try {
    const errors = []; let updCnt = 0;
    const log = [];   // 변경 기록 — 실제로 반영된 것만 모아 끝에 한 번에 남김

    // 1. Updates — 테이블별로 한 번에 upsert (행별 요청 X)
    const updates = Object.values(state.dirty.updates);
    if (updates.length) {
      const failed = {};
      const byTable = {};
      updates.forEach(u => { (byTable[u.table] = byTable[u.table] || []).push(u); });
      for (const [table, us] of Object.entries(byTable)) {
        const arr = table === 'shipment' ? state.shipD : state.prodD;
        // 바꾼 칸만 보냄 — 줄 전체를 보내면 그 사이 다른 사람·조립 도우미가 채운 칸을 옛 값으로 덮어씀.
        // 같은 칸 묶음끼리 모아 한 번에 upsert (붙여넣기 수백 줄도 요청 몇 번).
        const groups = {};
        us.forEach(u => {
          const row = arr.find(r => String(r._id) === String(u.id));
          if (!row) { failed[table + ':' + u.id] = u; errors.push('수정 실패: ' + u.id + ' (행 없음)'); return; }
          const keys = Object.keys(u.fields || {}).sort();
          if (!keys.length) return;
          const o = { id: u.id }; keys.forEach(k => { o[k] = row[k] === undefined ? null : row[k]; });
          const sig = keys.join(',');
          (groups[sig] = groups[sig] || { rows: [], valid: [] }).rows.push(o); groups[sig].valid.push(u);
        });
        for (const g of Object.values(groups)) {
          const keys = Object.keys(g.rows[0]).filter(k => k !== 'id');
          const before = await readBefore(sb, table, g.rows.map(o => o.id), keys);
          const { error } = await sb.from(table).upsert(g.rows, { onConflict: 'id' });
          if (error) {
            console.error('수정 실패:', error);
            g.valid.forEach(u => { failed[table + ':' + u.id] = u; });
            errors.push((table === 'shipment' ? '출하' : '생산') + ' 수정 실패');
          } else {
            updCnt += g.rows.length;
            g.rows.forEach(o => {
              const b = before[o.id], label = labelOf(table, arr.find(r => String(r._id) === String(o.id)));
              keys.forEach(k => {
                if (b && txt(b[k]) === txt(o[k])) return;   // 고쳤다가 되돌린 칸
                log.push({ tbl: table, row_id: o.id, row_label: label, field: k, before_val: b ? txt(b[k]) : null, after_val: txt(o[k]) });
              });
            });
          }
        }
      }
      state.dirty.updates = failed;
    } else state.dirty.updates = {};

    // 2. Deletes
    // 지우기 전에 줄 전체를 읽어 기록에 남김 (무엇이 지워졌는지 나중에 확인)
    const delLog = async (table, ids) => Object.values(await readBefore(sb, table, ids))
      .map(r => ({ tbl: table, row_id: r.id, row_label: labelOf(table, r), action: '삭제', before_val: filled(r) }));
    if (state.dirty.deletes.ship.length) {
      const gone = await delLog('shipment', state.dirty.deletes.ship);
      const { error } = await sb.from('shipment').delete().in('id', state.dirty.deletes.ship);
      if (error) errors.push('출하 삭제 실패'); else { state.dirty.deletes.ship = []; log.push(...gone); }
    }
    if (state.dirty.deletes.prod.length) {
      const gone = await delLog('production', state.dirty.deletes.prod);
      const { error } = await sb.from('production').delete().in('id', state.dirty.deletes.prod);
      if (error) errors.push('생산 삭제 실패'); else { state.dirty.deletes.prod = []; log.push(...gone); }
    }

    // 3. Inserts
    if (state.dirty.inserts.ship.length) {
      const localCopy = [...state.dirty.inserts.ship];
      const rows = localCopy.map(r => { const o = { ...r }; delete o._id; delete o._new; return o; });
      const { data, error } = await sb.from('shipment').insert(rows).select();
      if (error) { console.error('출하 추가 실패:', error); errors.push('출하 추가 실패: ' + (error.message || error.code || '')); }
      else {
        if (data) data.forEach((dbRow, i) => {
          log.push({ tbl: 'shipment', row_id: dbRow.id, row_label: labelOf('shipment', dbRow), action: '추가', after_val: filled(dbRow) });
          const local = localCopy[i];
          if (local) {
            const idx = state.shipD.findIndex(r => r._id === local._id);
            if (idx >= 0) { state.shipD[idx] = { ...dbRow, _id: dbRow.id }; }
          }
        });
        state.dirty.inserts.ship = state.dirty.inserts.ship.filter(r => !localCopy.includes(r));
      }
    }
    if (state.dirty.inserts.prod.length) {
      const localCopy = [...state.dirty.inserts.prod];
      const rows = localCopy.map(r => { const o = { ...r }; delete o._id; delete o._new; return o; });
      const { data, error } = await sb.from('production').insert(rows).select();
      if (error) { console.error('생산 추가 실패:', error); errors.push('생산 추가 실패: ' + (error.message || error.code || '')); }
      else {
        if (data) data.forEach((dbRow, i) => {
          log.push({ tbl: 'production', row_id: dbRow.id, row_label: labelOf('production', dbRow), action: '추가', after_val: filled(dbRow) });
          const local = localCopy[i];
          if (local) {
            const idx = state.prodD.findIndex(r => r._id === local._id);
            if (idx >= 0) { state.prodD[idx] = { ...dbRow, _id: dbRow.id }; }
          }
        });
        state.dirty.inserts.prod = state.dirty.inserts.prod.filter(r => !localCopy.includes(r));
      }
    }

    await logEdits(log);

    const stillDirty = Object.keys(state.dirty.updates).length || state.dirty.inserts.ship.length || state.dirty.inserts.prod.length || state.dirty.deletes.ship.length || state.dirty.deletes.prod.length;
    if (!stillDirty) {
      state.hasChanges = false;
      if (btn) btn.classList.remove('dirty');
      if (status) { status.textContent = '저장 완료'; status.style.color = 'var(--ok)'; }
    } else if (status) { status.textContent = '일부 실패 (' + errors.length + '건)'; status.style.color = 'var(--er)'; }

    // 로컬 state가 이미 정확함(insert는 DB 반환 id로 교체, update/delete는 반영 완료).
    // 전체 재로드 없이 로컬 상태를 신뢰 — realtime 구독이 외부 변경을 따라잡음.
    rebuildTft(); rebuildDetTft(); markDupDirty(); invalidateAllTabs(); saveCache(state.shipD, state.prodD); renderAll();
    if (errors.length) {
      toast('일부 저장 실패: ' + errors.join(', '), 'er');
    } else {
      toast('저장 완료 (' + updCnt + '건 반영)', 'ok');
    }
  } catch (e) {
    console.error(e); toast('저장 실패: ' + e.message, 'er');
  } finally {
    isSaving = false;
    if (btn) { btn.disabled = false; btn.textContent = '💾 저장'; }
  }
}

export function deleteRows() {
  if (!state.sel || !state.range || !requireEdit()) return;
  const { tb } = state.sel;
  const r1 = Math.min(state.range.r1, state.range.r2), r2 = Math.max(state.range.r1, state.range.r2);
  const cnt = r2 - r1 + 1;
  import('../services/ui.js').then(ui => {
    ui.customConfirm(cnt + '행을 삭제하시겠습니까?', () => {
      const tblKey = tb.id === 'b1' ? 's' : tb.id === 'b2' ? 'p' : 'm';
      const arr = tblKey === 's' ? state.shipD : tblKey === 'p' ? state.prodD : state.mergeD;
      const delKey = tblKey === 's' ? 'ship' : 'prod';
      for (let r = r1; r <= r2; r++) {
        const tr = tb.children[r]; if (!tr) continue;
        const id = tr.dataset.id || (tr.children[1] || tr.children[0])?.dataset.id; if (!id) continue;
        const isNew = String(id).startsWith('new_');
        if (isNew) { const idx = state.dirty.inserts[delKey].findIndex(r => r._id === id); if (idx >= 0) state.dirty.inserts[delKey].splice(idx, 1); }
        else { state.dirty.deletes[delKey].push(+id); const tbl = delKey === 'ship' ? 'shipment' : 'production'; delete state.dirty.updates[tbl + ':' + id]; }
        const i = arr.findIndex(r => String(r._id) === String(id)); if (i >= 0) arr.splice(i, 1);
      }
      import('./selection.js').then(sel => { sel.clearSelection(); });
      state.sel = null; state.range = null;
      import('../state.js').then(s => s.markDirty());
      rebuildTft(); markDupDirty(); invalidateOtherTabs(); renderAll(); saveCache(state.shipD, state.prodD);
      toast(cnt + '행 삭제 (저장 시 DB 반영)', 'info');
    });
  });
}
