// ═══════════════════════════════════════
// CONTEXT MENU (Right-click)
// ═══════════════════════════════════════
import { state } from '../state.js';
import { selCell } from './selection.js';
import { doCopy, pasteGrid, deleteRange } from './clipboard.js';
import { deleteRows } from './dirty.js';

export function init() {
  const ctx = document.getElementById('ctx');
  if (!ctx) return;

  // Show context menu on right-click inside table
  document.addEventListener('contextmenu', e => {
    const td = e.target.closest('td');
    if (!td || !td.closest('table.g tbody')) return;
    e.preventDefault();
    if (!state.sel || state.sel.td !== td) selCell(td);
    // 생산관리대장 + 편집 모드에서만 「이 제품 PCB 불량 등록」 표시
    const pcb = state.curTab === 'prod' && state.editMode;
    ['ctxPcb', 'ctxPcbSep'].forEach(id => { const el = document.getElementById(id); if (el) el.style.display = pcb ? '' : 'none'; });
    // 「이 줄 변경 기록」 — 출하 · 생산 표의 저장된 줄에서만
    const rid = td.closest('tr')?.dataset.id || '';
    const rl = document.getElementById('ctxRowLog');
    if (rl) rl.style.display = (state.curTab === 'ship' || state.curTab === 'prod') && rid && !rid.startsWith('new_') ? '' : 'none';
    ctx.style.left = e.clientX + 'px';
    ctx.style.top = e.clientY + 'px';
    ctx.classList.add('show');
  });

  // Hide on click elsewhere
  document.addEventListener('click', e => {
    if (!e.target.closest('.ctx')) ctx.classList.remove('show');
  });

  // Handle menu item clicks
  ctx.addEventListener('click', e => {
    const item = e.target.closest('[data-action]');
    if (!item) return;
    ctx.classList.remove('show');
    const action = item.dataset.action;
    if (action === 'copy') doCopy();
    else if (action === 'cut') { doCopy(); deleteRange(); }
    else if (action === 'paste') { if (state.internalClip) pasteGrid(state.internalClip); }
    else if (action === 'addrow') {
      if (state.curTab === 'ship' || state.curTab === 'prod') {
        import('../main.js').then(m => { if (m.addRow) m.addRow(state.curTab); }).catch(() => {});
      }
    }
    else if (action === 'delrow') deleteRows();
    else if (action === 'rowlog') {
      const id = state.sel?.td?.closest('tr')?.dataset.id, ship = state.curTab === 'ship';
      const row = (ship ? state.shipD : state.prodD).find(r => String(r._id) === id);
      if (id) import('../services/editlog.js').then(m => m.openRowLog(ship ? 'shipment' : 'production', id, row && (ship ? row.detector_sn || row.mgmt_no : row.prod_no || row.tft_sn)));
    }
    else if (action === 'pcbdefect') {
      const id = state.sel?.td?.closest('tr')?.dataset.id;
      const row = state.prodD.find(r => String(r._id) === id);
      import('./pcb.js').then(m => m.openPcbGuide({ boards: row ? { 메인보드: [row.main_board_ver, row.main_board_sn].filter(Boolean).join(' / '), CPU: row.cpu_sn || '' } : null }));
    }
  });
}
