import {
  ICONS,
  MAINTENANCE_CATALOG,
  DETAILING_CATALOG,
  renderCarIllustration,
  getEnglishSubtitle
} from './catalog.js';
import { PUBLIC_LEDGER } from './config.js';
import {
  genId,
  getUserProfile,
  saveUserProfile,
  getTodayMYT,
  formatDateSlash,
  formatMYT,
  formatRM,
  formatKm,
  hasMaintenance,
  hasDetailing,
  createSampleState,
  normalizeState,
  loadState,
  saveState,
  exportJsonBackup,
  exportCsv,
  compressImageFile
} from './storage.js';
import {
  loadSyncConfig,
  saveSyncConfig,
  clearSyncConfig,
  fetchPublicLedger,
  verifyEditorToken,
  syncWithGist
} from './sync.js?v=2';

// ===== Application Runtime State =====
let state = loadState();
let profile = getUserProfile();
let syncCfg = loadSyncConfig();
let publicLoading = !syncCfg && Boolean(PUBLIC_LEDGER.gistId || PUBLIC_LEDGER.fallbackUrl);
let publicLastUpdated = '';
let syncStatus = syncCfg ? 'synced' : 'public'; // 'public' | 'synced' | 'busy' | 'fail'
let syncErrorMsg = '';
let syncInFlight = false;
let pendingPush = false;
let pendingForceOverwrite = false;
let pollTimer = null;

function isEditable() {
  // When a public ledger is configured, editing requires the owner's GitHub Token
  // so edits are published cleanly for everyone to see.
  if (PUBLIC_LEDGER.gistId) return Boolean(syncCfg);
  return true;
}

const ui = {
  tab: 'records', // 'records' | 'analytics' | 'garage'
  filterCat: 'all', // 'all' | 'maint' | 'detail'
  search: '',
  year: 'all',
  sort: 'date_desc',
  analyticsYear: 'all'
};

// ===== DOM Helpers =====
const mainEl = document.getElementById('app-main');
const modalEl = document.getElementById('app-modal');
const pickerEl = document.getElementById('picker-modal');
const toastHost = document.getElementById('toast-host');

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function icon(name) {
  return ICONS[name] || '';
}

function showToast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  toastHost.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.2s ease';
    setTimeout(() => el.remove(), 220);
  }, 2500);
}

function getActiveCar() {
  if (!state.book.cars.length) return null;
  return state.book.cars.find(c => c.id === state.book.active) || state.book.cars[0];
}

function getCarRecords(carId) {
  return state.book.records.filter(r => r.car === carId);
}

function getCarMetrics(carId) {
  const recs = getCarRecords(carId);
  let maxKm = null;
  let totalCents = 0;
  let lastMaintDate = '';
  for (const r of recs) {
    totalCents += Number(r.cents || 0);
    if (r.km !== null && r.km !== undefined && r.km !== '') {
      const kmNum = Number(r.km);
      if (!Number.isNaN(kmNum) && (maxKm === null || kmNum > maxKm)) {
        maxKm = kmNum;
      }
    }
    if (hasMaintenance(r) && r.date && r.date > lastMaintDate) {
      lastMaintDate = r.date;
    }
  }
  return { count: recs.length, maxKm, totalCents, lastMaintDate };
}

function getReminderStatus(car, maxKm) {
  if (!car || (!car.dueDate && (car.dueKm === null || car.dueKm === undefined || car.dueKm === ''))) {
    return null;
  }
  const today = getTodayMYT();
  const dateDue = Boolean(car.dueDate && today >= car.dueDate);
  const kmDue = Boolean(car.dueKm !== null && car.dueKm !== undefined && maxKm !== null && maxKm >= Number(car.dueKm));
  const parts = [];
  if (car.dueDate) parts.push(`日期 ${formatDateSlash(car.dueDate)}`);
  if (car.dueKm !== null && car.dueKm !== undefined) parts.push(`里程 ${formatKm(car.dueKm)} km`);
  return {
    due: dateDue || kmDue,
    dateDue,
    kmDue,
    summary: parts.join(' 或 ')
  };
}

function getAllShops() {
  const set = new Set();
  for (const r of state.book.records) {
    if (r.shop && r.shop.trim()) set.add(r.shop.trim());
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-Hant'));
}

function getRecordTitleSummary(rec) {
  const parts = [];
  if (hasMaintenance(rec)) {
    parts.push(...(rec.items || []));
    if (rec.extra && rec.extra.trim()) parts.push(rec.extra.trim());
  }
  if (hasDetailing(rec)) {
    parts.push(...(rec.detailItems || []));
    if (rec.detailExtra && rec.detailExtra.trim()) parts.push(rec.detailExtra.trim());
  }
  return parts.length ? parts.join('、') : '未指定服務項目';
}

function formatRecordAuthor(by) {
  if (!by) return '車主';
  return by;
}

// ===== State Mutation & Cloud Sync =====
function commitState(nextState, { pushCloud = true, forceOverwrite = false } = {}) {
  state = saveState({
    ...nextState,
    version: Number(nextState.version || state.version || 1) + 1
  });
  render();
  if (pushCloud && syncCfg) {
    triggerCloudSync({ pushLocal: true, silent: true, forceOverwrite });
  }
}

function updateSyncBadge() {
  const btn = document.getElementById('btn-sync-status');
  const iconEl = document.getElementById('sync-status-icon');
  const labelEl = document.getElementById('sync-status-label');
  if (!btn || !iconEl || !labelEl) return;

  btn.classList.remove('is-synced', 'is-busy', 'is-fail', 'is-local');

  if (!syncCfg) {
    if (syncStatus === 'busy') {
      btn.classList.add('is-busy');
      iconEl.innerHTML = icon('refresh');
      labelEl.textContent = '載入中…';
      btn.title = '正在讀取公開帳本最新資料';
    } else if (syncStatus === 'fail') {
      btn.classList.add('is-fail');
      iconEl.innerHTML = icon('cloudOff');
      labelEl.textContent = '讀取失敗';
      btn.title = syncErrorMsg || '讀取公開資料失敗，點擊重試或登入';
    } else {
      btn.classList.add('is-local');
      iconEl.innerHTML = icon('cloud');
      labelEl.textContent = PUBLIC_LEDGER.gistId ? '公開瀏覽' : '本機儲存';
      btn.title = PUBLIC_LEDGER.gistId
        ? '目前為公開唯讀模式，點擊可登入編輯權限'
        : '目前為本機儲存，點擊可設定雲端同步';
    }
    return;
  }

  if (syncStatus === 'busy') {
    btn.classList.add('is-busy');
    iconEl.innerHTML = icon('refresh');
    labelEl.textContent = '同步中…';
    btn.title = '正在同步至公開帳本';
  } else if (syncStatus === 'fail') {
    btn.classList.add('is-fail');
    iconEl.innerHTML = icon('cloudOff');
    labelEl.textContent = '同步失敗';
    btn.title = syncErrorMsg || '同步失敗，點擊查看詳情';
  } else {
    btn.classList.add('is-synced');
    iconEl.innerHTML = icon('cloudCheck');
    labelEl.textContent = '已同步';
    btn.title = syncCfg.lastSyncedAt
      ? `編輯模式 · 上次同步：${formatMYT(syncCfg.lastSyncedAt)}`
      : '已連線至雲端帳本（可編輯）';
  }
}

async function refreshPublicData({ silent = true } = {}) {
  if (syncCfg || syncInFlight) return false;
  syncInFlight = true;
  syncStatus = 'busy';
  syncErrorMsg = '';
  updateSyncBadge();

  try {
    const res = await fetchPublicLedger();
    const prevActive = state.book.active;
    const nextState = res.state;
    if (prevActive && nextState.book.cars.some(c => c.id === prevActive)) {
      nextState.book.active = prevActive;
    }
    state = saveState(nextState);
    publicLastUpdated = res.updatedAt || '';
    publicLoading = false;
    syncStatus = 'public';
    updateSyncBadge();
    render();
    if (!silent) showToast('已重新載入最新紀錄');
    return true;
  } catch (err) {
    publicLoading = false;
    syncStatus = 'fail';
    syncErrorMsg = err?.message || '載入公開資料失敗';
    updateSyncBadge();
    render();
    if (!silent) showToast(syncErrorMsg);
    return false;
  } finally {
    syncInFlight = false;
  }
}

async function triggerCloudSync({ pushLocal = false, silent = false, forceOverwrite = false } = {}) {
  if (!syncCfg) return false;
  if (syncInFlight) {
    if (pushLocal) {
      pendingPush = true;
      if (forceOverwrite) pendingForceOverwrite = true;
    }
    return false;
  }
  syncInFlight = true;
  syncStatus = 'busy';
  syncErrorMsg = '';
  updateSyncBadge();

  try {
    const res = await syncWithGist(state, syncCfg, { pushLocal, forceOverwrite });
    syncCfg = res.cfg;
    state = saveState(res.state);
    syncStatus = 'synced';
    updateSyncBadge();
    if (res.changed) {
      render();
    }
    if (!silent) {
      showToast('已完成雲端同步，公開頁面已更新');
    }
    return true;
  } catch (err) {
    syncStatus = 'fail';
    syncErrorMsg = err?.message || '網路或權限錯誤';
    updateSyncBadge();
    if (!silent || pushLocal) {
      showToast(`同步失敗：${syncErrorMsg}`);
    }
    return false;
  } finally {
    syncInFlight = false;
    if (pendingPush && syncCfg) {
      const doForce = pendingForceOverwrite;
      pendingPush = false;
      pendingForceOverwrite = false;
      triggerCloudSync({ pushLocal: true, silent: true, forceOverwrite: doForce });
    }
  }
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (document.hidden) return;
    if (modalEl.open || pickerEl.open) return;
    if (syncCfg) {
      triggerCloudSync({ pushLocal: false, silent: true });
    } else if (PUBLIC_LEDGER.gistId) {
      refreshPublicData({ silent: true });
    }
  }, syncCfg ? 15000 : 30000);
}

// ===== Modal Infrastructure =====
function openModal(html, { wide = false } = {}) {
  modalEl.classList.toggle('modal-wide', wide);
  modalEl.innerHTML = html;
  if (!modalEl.open) {
    modalEl.showModal();
  }
}

function closeModal() {
  if (modalEl.open) modalEl.close();
}

function closePicker() {
  if (pickerEl.open) pickerEl.close();
}

modalEl.addEventListener('click', (e) => {
  if (e.target === modalEl) closeModal();
});

pickerEl.addEventListener('click', (e) => {
  if (e.target === pickerEl) closePicker();
});

// ===== Hero Card Renderer =====
function renderHeroCard(car) {
  const canEdit = isEditable();
  const m = getCarMetrics(car.id);
  const subParts = [];
  if (car.year) subParts.push(`<span>${esc(car.year)} 年式</span>`);

  const plateControl = canEdit
    ? `<button type="button" class="plate-edit-btn" data-action="edit-car" data-car-id="${esc(car.id)}" title="編輯車輛資料">
         <span>${car.plate ? esc(car.plate) : '編輯車輛資料'}</span>
         ${icon('pencil')}
       </button>`
    : (car.plate ? `<span class="plate-edit-btn" style="cursor:default;"><span>${esc(car.plate)}</span></span>` : '');

  const visualHtml = car.image
    ? `<div class="hero-car-frame has-photo"><img src="${esc(car.image)}" alt="${esc(car.name)}" /></div>`
    : `<div class="hero-car-frame">${renderCarIllustration(car.name)}</div>`;

  const reminder = getReminderStatus(car, m.maxKm);
  let reminderBanner = '';
  if (reminder?.due) {
    const reasons = [];
    if (reminder.dateDue) reasons.push(`已達預定日期（${formatDateSlash(car.dueDate)}）`);
    if (reminder.kmDue) reasons.push(`里程已達目標（${formatKm(car.dueKm)} km）`);
    reminderBanner = `
      <div class="banner banner-warn" role="status">
        <div class="banner-left">
          ${icon('bell')}
          <div><strong>保養提醒：</strong>${esc(car.name)} ${esc(reasons.join('、'))}，建議安排進廠保養。</div>
        </div>
        ${canEdit ? `
          <div class="banner-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-action="open-reminder" data-car-id="${esc(car.id)}">調整提醒</button>
            <button type="button" class="btn btn-primary btn-sm" data-action="add-record">+ 新增紀錄</button>
          </div>` : ''}
      </div>`;
  }

  return `
    <section class="hero-card" aria-label="車輛概況">
      <div class="hero-left">
        <div class="car-switch-row">
          <button type="button" class="car-switcher-btn" data-action="switch-car" title="切換車輛">
            <h1>${esc(car.name)}</h1>
            <span class="car-switcher-chevron" aria-hidden="true">${icon('chevronDown')}</span>
          </button>
        </div>

        <div class="car-subline">
          ${subParts.join('')}
          ${subParts.length && plateControl ? '<span class="car-subline-sep">|</span>' : ''}
          ${plateControl}
          ${reminder && !reminder.due ? `<span class="car-subline-sep">|</span><span class="plate-edit-btn" ${canEdit ? `data-action="open-reminder" data-car-id="${esc(car.id)}" style="cursor:pointer;"` : 'style="cursor:default;"'}>${icon('bell')}<span>下次保養：${esc(reminder.summary)}</span></span>` : ''}
        </div>

        <div class="metrics-bar">
          <div class="metric-item">
            <div class="metric-label">${icon('gauge')}<span>已記錄里程</span></div>
            <strong class="metric-value num">${m.maxKm !== null ? `${formatKm(m.maxKm)} km` : '尚未記錄'}</strong>
          </div>
          <div class="metric-item">
            <div class="metric-label">${icon('wallet')}<span>累計費用</span></div>
            <strong class="metric-value num">${formatRM(m.totalCents)}</strong>
          </div>
          <div class="metric-item">
            <div class="metric-label">${icon('calendar')}<span>上次維修保養</span></div>
            <strong class="metric-value num">${m.lastMaintDate ? formatDateSlash(m.lastMaintDate) : '尚未記錄'}</strong>
          </div>
        </div>
      </div>

      <div class="hero-visual">
        ${visualHtml}
      </div>
    </section>
    ${reminderBanner}
  `;
}

// ===== Empty Onboarding View =====
function renderOnboarding() {
  if (publicLoading) {
    return `
      <section class="card empty-state" style="padding: 64px 24px;">
        <div class="empty-icon">${icon('refresh')}</div>
        <h3>正在載入公開維修保養紀錄…</h3>
        <p>請稍候片刻，正在讀取最新的車輛資料。</p>
      </section>
    `;
  }

  if (!isEditable()) {
    return `
      <section class="card empty-state" style="padding: 64px 24px;">
        <div class="empty-icon">${icon('car')}</div>
        <h3>目前尚無公開的車輛紀錄</h3>
        <p>若您是車主，請先點擊下方按鈕登入管理員編輯權限，再新增車輛或匯入原站 JSON 備份。</p>
        <div class="empty-actions">
          <button type="button" class="btn btn-primary" data-action="open-sync">
            ${icon('cloud')}<span>管理員登入（解鎖編輯）</span>
          </button>
          <button type="button" class="btn btn-secondary" data-action="refresh-public">
            ${icon('refresh')}<span>重新載入</span>
          </button>
        </div>
      </section>
    `;
  }

  return `
    <section class="card empty-state" style="padding: 64px 24px;">
      <div class="empty-icon">${icon('car')}</div>
      <h3>歡迎使用「小白進廠維修紀錄」</h3>
      <p>
        立即新增您的愛車開始記錄維修保養與汽車美容花費；若您之前已有使用 OpenAI 版本，也可以直接匯入原本下載的 JSON 備份檔。
      </p>
      <div class="empty-actions">
        <button type="button" class="btn btn-primary" data-action="add-car">
          ${icon('plus')}<span>新增我的愛車</span>
        </button>
        <button type="button" class="btn btn-secondary" data-action="import-json-trigger">
          ${icon('upload')}<span>匯入原站 JSON 備份</span>
        </button>
        <button type="button" class="btn btn-soft" data-action="load-sample">
          <span>載入範例資料預覽</span>
        </button>
      </div>
    </section>
  `;
}

// ===== Records Tab =====
function getFilteredRecords(carId) {
  const all = getCarRecords(carId);
  const q = ui.search.trim().toLowerCase();

  const filtered = all.filter((r) => {
    if (ui.filterCat === 'maint' && !hasMaintenance(r)) return false;
    if (ui.filterCat === 'detail' && !hasDetailing(r)) return false;
    if (ui.year !== 'all' && !String(r.date || '').startsWith(ui.year)) return false;
    if (q) {
      const hay = [
        ...(r.items || []),
        r.extra || '',
        ...(r.detailItems || []),
        r.detailExtra || '',
        r.shop || '',
        r.note || '',
        r.date || ''
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    if (ui.sort === 'date_asc') return a.date.localeCompare(b.date) || (a.km - b.km);
    if (ui.sort === 'cost_desc') return (b.cents - a.cents) || b.date.localeCompare(a.date);
    if (ui.sort === 'km_desc') return (b.km - a.km) || b.date.localeCompare(a.date);
    return b.date.localeCompare(a.date) || (b.km - a.km);
  });

  return { all, filtered };
}

function renderRecordRowsMarkup(carId) {
  const { all, filtered } = getFilteredRecords(carId);
  const sumCents = filtered.reduce((acc, r) => acc + Number(r.cents || 0), 0);

  if (all.length === 0) {
    return {
      rowsHtml: `
        <div class="empty-state">
          <div class="empty-icon">${icon('clipboard')}</div>
          <h3>還沒有維修或美容紀錄</h3>
          <p>${isEditable() ? '點擊右上角「新增紀錄」，記錄愛車的每一次保養、維修或洗車打蠟。' : '目前這輛車尚未登錄任何紀錄。'}</p>
          ${isEditable() ? `<div class="empty-actions"><button type="button" class="btn btn-primary" data-action="add-record">${icon('plus')}<span>新增第一筆紀錄</span></button></div>` : ''}
        </div>`,
      footerHtml: `<span>全部紀錄 · <span class="num">0</span> 筆</span><strong>合計 <span class="num">${formatRM(0)}</span></strong>`
    };
  }

  if (filtered.length === 0) {
    return {
      rowsHtml: `
        <div class="empty-state">
          <div class="empty-icon">${icon('search')}</div>
          <h3>找不到符合的紀錄</h3>
          <p>試試其他關鍵字，或清除篩選條件。</p>
          <div class="empty-actions">
            <button type="button" class="btn btn-secondary" data-action="clear-filters">清除篩選</button>
          </div>
        </div>`,
      footerHtml: `<span>篩選結果 · <span class="num">0</span> 筆</span><strong>合計 <span class="num">${formatRM(0)}</span></strong>`
    };
  }

  const rows = filtered.map((r) => {
    const badges = [];
    if (hasMaintenance(r)) badges.push('<span class="chip chip-maint">維修保養</span>');
    if (hasDetailing(r)) badges.push('<span class="chip chip-detail">汽車美容</span>');

    return `
      <button type="button" class="record-row" data-action="view-record" data-record-id="${esc(r.id)}">
        <div class="r-date-col">
          <span class="r-date num">${formatDateSlash(r.date)}</span>
          <span class="r-by">${esc(formatRecordAuthor(r._sync?.creator))}</span>
        </div>
        <div class="r-badges">${badges.join('')}</div>
        <div class="r-text">
          <div class="r-summary">${esc(getRecordTitleSummary(r))}</div>
          ${r.note ? `<div class="r-note">${esc(r.note)}</div>` : ''}
        </div>
        <div class="r-shop">${esc(r.shop || '—')}</div>
        <div class="r-km num align-right">${formatKm(r.km)}</div>
        <div class="r-money num align-right">${formatRM(r.cents, { withPrefix: false })}</div>
        <div class="r-arrow" aria-hidden="true">${icon('chevronRight')}</div>
      </button>
    `;
  }).join('');

  const isFiltered = ui.filterCat !== 'all' || ui.search.trim() !== '' || ui.year !== 'all';
  const label = isFiltered ? '篩選結果' : '全部紀錄';

  return {
    rowsHtml: `
      <div class="records-th" aria-hidden="true">
        <div>日期</div>
        <div>類別</div>
        <div>服務內容</div>
        <div>商家</div>
        <div class="align-right">里程 (km)</div>
        <div class="align-right">費用 (RM)</div>
        <div></div>
      </div>
      <div>${rows}</div>
    `,
    footerHtml: `<span>${label} · <span class="num">${filtered.length}</span> 筆</span><strong>合計 <span class="num">${formatRM(sumCents)}</span></strong>`
  };
}

function renderRecordsView(car) {
  const canEdit = isEditable();
  const allRecs = getCarRecords(car.id);
  const years = Array.from(new Set(allRecs.map(r => String(r.date || '').slice(0, 4)).filter(Boolean)))
    .sort((a, b) => b.localeCompare(a));

  if (ui.year !== 'all' && !years.includes(ui.year)) {
    ui.year = 'all';
  }

  const { rowsHtml, footerHtml } = renderRecordRowsMarkup(car.id);

  return `
    ${renderHeroCard(car)}
    <div class="section-head">
      <div class="section-title-group">
        <h2>維修保養紀錄</h2>
        <span class="count-pill num">${allRecs.length}</span>
      </div>
      ${canEdit
        ? `<button type="button" class="btn btn-primary" data-action="add-record">${icon('plus')}<span>新增紀錄</span></button>`
        : `<button type="button" class="btn btn-secondary btn-sm" data-action="open-sync">${icon('pencil')}<span>管理員登入新增</span></button>`
      }
    </div>

    <section class="card">
      <div class="toolbar">
        <div class="seg-group" role="group" aria-label="服務類別篩選">
          <button type="button" class="seg-btn ${ui.filterCat === 'all' ? 'is-active' : ''}" data-cat="all">全部</button>
          <button type="button" class="seg-btn ${ui.filterCat === 'maint' ? 'is-active' : ''}" data-cat="maint">維修保養</button>
          <button type="button" class="seg-btn ${ui.filterCat === 'detail' ? 'is-active' : ''}" data-cat="detail">汽車美容</button>
        </div>

        <div class="toolbar-controls">
          <div class="search-wrap">
            ${icon('search')}
            <input type="search" id="records-search" class="input" placeholder="搜尋項目、商家或備註" value="${esc(ui.search)}" autocomplete="off" />
          </div>
          <select id="records-year" class="select toolbar-select" aria-label="篩選年份">
            <option value="all" ${ui.year === 'all' ? 'selected' : ''}>全部年份</option>
            ${years.map(y => `<option value="${esc(y)}" ${ui.year === y ? 'selected' : ''}>${esc(y)} 年</option>`).join('')}
          </select>
          <select id="records-sort" class="select toolbar-select" aria-label="排序方式">
            <option value="date_desc" ${ui.sort === 'date_desc' ? 'selected' : ''}>日期由新到舊</option>
            <option value="date_asc" ${ui.sort === 'date_asc' ? 'selected' : ''}>日期由舊到新</option>
            <option value="cost_desc" ${ui.sort === 'cost_desc' ? 'selected' : ''}>費用由高到低</option>
            <option value="km_desc" ${ui.sort === 'km_desc' ? 'selected' : ''}>里程由高到低</option>
          </select>
        </div>
      </div>

      <div id="records-list-body">${rowsHtml}</div>
      <div class="records-footer" id="records-list-footer">${footerHtml}</div>
    </section>
  `;
}

// ===== Analytics Tab =====
function renderBarList(entries, { emptyText = '目前沒有統計資料', fillClass = '' } = {}) {
  if (!entries.length) {
    return `<p style="margin:0;color:var(--muted);font-size:14px;">${esc(emptyText)}</p>`;
  }
  const maxVal = Math.max(...entries.map(e => e.cents), 1);
  return `
    <div class="bar-list">
      ${entries.map((e) => {
        const pct = Math.max(4, Math.round((e.cents / maxVal) * 100));
        return `
          <div class="bar-item">
            <div class="bar-meta">
              <span class="bar-name">${esc(e.label)}${e.sub ? ` <span style="color:var(--muted);font-weight:500;font-size:12.5px;">(${esc(e.sub)})</span>` : ''}</span>
              <span class="bar-val num">${formatRM(e.cents)}</span>
            </div>
            <div class="bar-track">
              <div class="bar-fill ${e.fillClass || fillClass}" style="width:${pct}%"></div>
            </div>
          </div>`;
      }).join('')}
    </div>
  `;
}

function renderAnalyticsView(car) {
  const allRecs = getCarRecords(car.id);
  const years = Array.from(new Set(allRecs.map(r => String(r.date || '').slice(0, 4)).filter(Boolean)))
    .sort((a, b) => b.localeCompare(a));

  if (ui.analyticsYear !== 'all' && !years.includes(ui.analyticsYear)) {
    ui.analyticsYear = 'all';
  }

  const recs = ui.analyticsYear === 'all'
    ? allRecs
    : allRecs.filter(r => String(r.date || '').startsWith(ui.analyticsYear));

  const totalCents = recs.reduce((s, r) => s + Number(r.cents || 0), 0);
  const avgCents = recs.length ? Math.round(totalCents / recs.length) : 0;

  const byMonthMap = new Map();
  const byShopMap = new Map();
  let maintOnlyCents = 0;
  let maintOnlyCount = 0;
  let detailOnlyCents = 0;
  let detailOnlyCount = 0;
  let bothCents = 0;
  let bothCount = 0;

  for (const r of recs) {
    const ym = String(r.date || '').slice(0, 7) || '未填日期';
    byMonthMap.set(ym, (byMonthMap.get(ym) || 0) + Number(r.cents || 0));

    const shopName = (r.shop && r.shop.trim()) ? r.shop.trim() : '未填寫商家';
    const prevShop = byShopMap.get(shopName) || { cents: 0, count: 0 };
    byShopMap.set(shopName, { cents: prevShop.cents + Number(r.cents || 0), count: prevShop.count + 1 });

    const isM = hasMaintenance(r);
    const isD = hasDetailing(r);
    if (isM && isD) {
      bothCents += Number(r.cents || 0);
      bothCount++;
    } else if (isD) {
      detailOnlyCents += Number(r.cents || 0);
      detailOnlyCount++;
    } else {
      maintOnlyCents += Number(r.cents || 0);
      maintOnlyCount++;
    }
  }

  const monthlyEntries = Array.from(byMonthMap.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([label, cents]) => ({ label, cents }));

  const shopEntries = Array.from(byShopMap.entries())
    .sort((a, b) => b[1].cents - a[1].cents)
    .map(([label, info]) => ({ label, cents: info.cents, sub: `${info.count} 次` }));

  const categoryEntries = [
    ...(maintOnlyCount ? [{ label: '維修保養', cents: maintOnlyCents, sub: `${maintOnlyCount} 次`, fillClass: 'is-maint' }] : []),
    ...(detailOnlyCount ? [{ label: '汽車美容', cents: detailOnlyCents, sub: `${detailOnlyCount} 次`, fillClass: 'is-detail' }] : []),
    ...(bothCount ? [{ label: '維修保養＋汽車美容（同張單據）', cents: bothCents, sub: `${bothCount} 次`, fillClass: '' }] : [])
  ].sort((a, b) => b.cents - a.cents);

  return `
    ${renderHeroCard(car)}
    <div class="section-head">
      <div class="section-title-group">
        <h2>費用分析</h2>
      </div>
      <select id="analytics-year" class="select toolbar-select" aria-label="選擇分析年份">
        <option value="all" ${ui.analyticsYear === 'all' ? 'selected' : ''}>全部年份</option>
        ${years.map(y => `<option value="${esc(y)}" ${ui.analyticsYear === y ? 'selected' : ''}>${esc(y)} 年</option>`).join('')}
      </select>
    </div>

    <section class="card totals-card">
      <div class="total-cell">
        <div class="total-label">期間支出</div>
        <div class="total-value num">${formatRM(totalCents)}</div>
      </div>
      <div class="total-cell">
        <div class="total-label">服務次數</div>
        <div class="total-value num">${recs.length} 次</div>
      </div>
      <div class="total-cell">
        <div class="total-label">平均每次</div>
        <div class="total-value num">${formatRM(avgCents)}</div>
      </div>
    </section>

    <div class="grid2" style="margin-bottom:18px;">
      <section class="card chart-card">
        <h3>每月支出</h3>
        ${renderBarList(monthlyEntries, { emptyText: '此期間尚無支出紀錄。' })}
      </section>
      <section class="card chart-card">
        <h3>各商家支出</h3>
        ${renderBarList(shopEntries, { emptyText: '此期間尚無商家紀錄。' })}
      </section>
    </div>

    <section class="card chart-card">
      <h3>服務類別支出比較</h3>
      ${renderBarList(categoryEntries, { emptyText: '此期間尚無類別資料。' })}
    </section>
  `;
}

// ===== Garage Tab =====
function renderGarageView() {
  const canEdit = isEditable();
  const activeCar = getActiveCar();
  const cards = state.book.cars.map((car) => {
    const isActive = activeCar && activeCar.id === car.id;
    const m = getCarMetrics(car.id);
    const rem = getReminderStatus(car, m.maxKm);
    const thumb = car.image
      ? `<img src="${esc(car.image)}" alt="${esc(car.name)}" />`
      : renderCarIllustration(car.name);

    return `
      <article class="card car-card ${isActive ? 'is-active' : ''}">
        <div class="car-card-top">
          <div>
            <h3 class="car-card-title">${esc(car.name)}${car.plate ? ` · ${esc(car.plate)}` : ''}</h3>
            <div class="car-card-sub">${car.year ? `${esc(car.year)} 年式` : '未填寫年式'}</div>
          </div>
          ${canEdit ? `
            <button type="button" class="btn btn-secondary btn-icon" data-action="edit-car" data-car-id="${esc(car.id)}" title="編輯車輛" aria-label="編輯 ${esc(car.name)}">
              ${icon('pencil')}
            </button>` : ''}
        </div>

        <div class="car-card-thumb">${thumb}</div>

        <div class="car-card-stats num">
          ${m.count} 筆紀錄 · ${m.maxKm !== null ? `${formatKm(m.maxKm)} km` : '尚無里程'} · ${formatRM(m.totalCents)}
        </div>

        ${rem ? `
          <div class="car-card-reminder ${rem.due ? 'is-due' : ''}">
            ${icon('bell')}
            <span>${rem.due ? '已達保養提醒：' : '下次保養提醒：'}${esc(rem.summary)}</span>
          </div>` : ''}

        <div class="car-card-actions">
          ${canEdit
            ? `<button type="button" class="btn btn-secondary btn-sm" data-action="open-reminder" data-car-id="${esc(car.id)}">${icon('bell')}<span>保養提醒</span></button>`
            : '<span></span>'
          }
          ${isActive
            ? `<span class="active-pill">${icon('check')}<span>目前車輛</span></span>`
            : `<button type="button" class="btn btn-soft btn-sm" data-action="select-car" data-car-id="${esc(car.id)}">切換至此車</button>`
          }
        </div>
      </article>
    `;
  }).join('');

  return `
    <div class="section-head">
      <div class="section-title-group">
        <h2>我的車庫</h2>
        <span class="count-pill num">${state.book.cars.length}</span>
      </div>
      ${canEdit
        ? `<button type="button" class="btn btn-primary" data-action="add-car">${icon('plus')}<span>新增車輛</span></button>`
        : `<button type="button" class="btn btn-secondary btn-sm" data-action="open-sync">${icon('pencil')}<span>管理員登入管理車庫</span></button>`
      }
    </div>

    ${state.book.cars.length
      ? `<div class="grid2">${cards}</div>`
      : renderOnboarding()
    }
  `;
}

// ===== Main Render =====
function render() {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    if (btn.dataset.tab === ui.tab) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  });

  updateSyncBadge();

  const activeCar = getActiveCar();
  if (ui.tab === 'garage') {
    mainEl.innerHTML = renderGarageView();
  } else if (!activeCar) {
    mainEl.innerHTML = renderOnboarding();
  } else if (ui.tab === 'analytics') {
    mainEl.innerHTML = renderAnalyticsView(activeCar);
  } else {
    mainEl.innerHTML = renderRecordsView(activeCar);
  }
}

function updateRecordsListOnly() {
  const activeCar = getActiveCar();
  if (!activeCar || ui.tab !== 'records') return;
  const bodyEl = document.getElementById('records-list-body');
  const footEl = document.getElementById('records-list-footer');
  if (!bodyEl || !footEl) return;
  const { rowsHtml, footerHtml } = renderRecordRowsMarkup(activeCar.id);
  bodyEl.innerHTML = rowsHtml;
  footEl.innerHTML = footerHtml;
}

// ===== Modal: Switch Car =====
function openSwitchCarModal() {
  const active = getActiveCar();
  const canEdit = isEditable();
  const listHtml = state.book.cars.map((c) => {
    const isCurrent = active && active.id === c.id;
    const sub = [c.year ? `${c.year} 年式` : '', c.plate || ''].filter(Boolean).join(' · ') || '車輛紀錄';
    return `
      <button type="button" class="car-switch-option ${isCurrent ? 'is-current' : ''}" data-pick-car="${esc(c.id)}">
        <div>
          <div style="font-weight:700;font-size:15px;">${esc(c.name)}</div>
          <div style="font-size:12.5px;color:var(--muted);margin-top:2px;">${esc(sub)}</div>
        </div>
        ${isCurrent ? `<span class="active-pill">${icon('check')}<span>目前</span></span>` : `<span style="color:var(--muted);">${icon('chevronRight')}</span>`}
      </button>`;
  }).join('');

  openModal(`
    <div class="modal-shell">
      <div class="modal-head">
        <h3>切換車輛</h3>
        <button type="button" class="modal-close" data-close-modal aria-label="關閉">${icon('close')}</button>
      </div>
      <div class="modal-body">
        ${listHtml}
      </div>
      <div class="modal-foot">
        ${canEdit ? `<button type="button" class="btn btn-soft" id="modal-switch-add-car">${icon('plus')}<span>新增車輛</span></button>` : '<span></span>'}
        <div class="modal-foot-right">
          <button type="button" class="btn btn-secondary" data-close-modal>關閉</button>
        </div>
      </div>
    </div>
  `);

  modalEl.querySelectorAll('[data-pick-car]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const carId = btn.dataset.pickCar;
      state.book.active = carId;
      saveState(state);
      ui.year = 'all';
      ui.analyticsYear = 'all';
      closeModal();
      render();
    });
  });

  modalEl.querySelector('#modal-switch-add-car')?.addEventListener('click', () => {
    openCarFormModal(null);
  });
}

// ===== Modal: Add / Edit Vehicle =====
function openCarFormModal(carId = null) {
  if (!isEditable()) return openSyncModal();
  const existing = carId ? state.book.cars.find(c => c.id === carId) : null;
  let uploadedImageData = existing?.image || '';

  openModal(`
    <div class="modal-shell">
      <div class="modal-head">
        <h3>${existing ? '編輯車輛' : '新增車輛'}</h3>
        <button type="button" class="modal-close" data-close-modal aria-label="關閉">${icon('close')}</button>
      </div>
      <form id="car-form" class="modal-body" novalidate>
        <div id="car-form-err" class="form-error" style="display:none;"></div>
        <div class="field">
          <label class="field-label" for="car-name">品牌與車型 <span class="req">*</span></label>
          <input id="car-name" class="input" type="text" required placeholder="例：Honda City" value="${esc(existing?.name || '')}" />
        </div>
        <div class="form-grid-2">
          <div class="field">
            <label class="field-label" for="car-year">年式</label>
            <input id="car-year" class="input num" type="number" min="1886" max="9999" placeholder="例：2024" value="${esc(existing?.year || '')}" />
          </div>
          <div class="field">
            <label class="field-label" for="car-plate">車牌號碼 <span class="label-hint">公開展示時可留空</span></label>
            <input id="car-plate" class="input" type="text" placeholder="例：ABC 1234" value="${esc(existing?.plate || '')}" />
          </div>
        </div>
        <div class="field">
          <label class="field-label" for="car-photo">車輛照片</label>
          <input id="car-photo" class="input" type="file" accept="image/jpeg,image/png,image/webp" />
          <div class="field-help">可選填 JPG、PNG 或 WebP（將自動壓縮以節省空間）。Honda City 未上傳照片時會顯示示意圖。</div>
          <div id="car-photo-preview" class="photo-preview-box" style="${uploadedImageData ? '' : 'display:none;'}">
            <img id="car-photo-img" src="${esc(uploadedImageData)}" alt="車輛照片預覽" />
            <button type="button" class="btn btn-secondary btn-sm" id="btn-remove-car-photo">移除照片</button>
          </div>
        </div>
      </form>
      <div class="modal-foot">
        ${existing ? `<button type="button" class="btn btn-danger-ghost" id="btn-delete-car">${icon('trash')}<span>刪除車輛</span></button>` : '<span></span>'}
        <div class="modal-foot-right">
          <button type="button" class="btn btn-secondary" data-close-modal>取消</button>
          <button type="submit" form="car-form" class="btn btn-primary">儲存車輛</button>
        </div>
      </div>
    </div>
  `);

  const photoInput = modalEl.querySelector('#car-photo');
  const previewBox = modalEl.querySelector('#car-photo-preview');
  const previewImg = modalEl.querySelector('#car-photo-img');
  const errEl = modalEl.querySelector('#car-form-err');

  photoInput?.addEventListener('change', async () => {
    const file = photoInput.files?.[0];
    if (!file) return;
    try {
      uploadedImageData = await compressImageFile(file);
      previewImg.src = uploadedImageData;
      previewBox.style.display = 'flex';
    } catch (err) {
      errEl.textContent = err.message || '圖片處理失敗';
      errEl.style.display = 'block';
    }
  });

  modalEl.querySelector('#btn-remove-car-photo')?.addEventListener('click', () => {
    uploadedImageData = '';
    photoInput.value = '';
    previewBox.style.display = 'none';
  });

  modalEl.querySelector('#btn-delete-car')?.addEventListener('click', () => {
    const recCount = getCarRecords(existing.id).length;
    const ok = confirm(`確定要刪除「${existing.name}」嗎？這也會一併刪除該車輛的 ${recCount} 筆紀錄。`);
    if (!ok) return;
    const nextCars = state.book.cars.filter(c => c.id !== existing.id);
    const nextRecords = state.book.records.filter(r => r.car !== existing.id);
    const nextActive = state.book.active === existing.id ? (nextCars[0]?.id || '') : state.book.active;
    commitState({
      ...state,
      book: { ...state.book, cars: nextCars, records: nextRecords, active: nextActive }
    });
    closeModal();
    showToast(`已刪除車輛「${existing.name}」`);
  });

  modalEl.querySelector('#car-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = modalEl.querySelector('#car-name').value.trim();
    const yearRaw = modalEl.querySelector('#car-year').value.trim();
    const plate = modalEl.querySelector('#car-plate').value.trim();

    if (!name) {
      errEl.textContent = '請填寫品牌與車型。';
      errEl.style.display = 'block';
      return;
    }

    let year = '';
    if (yearRaw) {
      const yNum = Number(yearRaw);
      if (Number.isNaN(yNum) || yNum < 1886 || yNum > 9999) {
        errEl.textContent = '年式請輸入 1886 至 9999 之間的年份。';
        errEl.style.display = 'block';
        return;
      }
      year = yNum;
    }

    const now = new Date().toISOString();
    if (existing) {
      const nextCars = state.book.cars.map((c) => {
        if (c.id !== existing.id) return c;
        return {
          ...c,
          name,
          year,
          plate,
          image: uploadedImageData,
          _sync: {
            rev: Number(c._sync?.rev || 1) + 1,
            at: now,
            by: profile.name,
            creator: c._sync?.creator || profile.name
          }
        };
      });
      commitState({ ...state, book: { ...state.book, cars: nextCars } });
      showToast('已更新車輛資料並同步公開頁');
    } else {
      const newCar = {
        id: genId('car'),
        name,
        year,
        plate,
        image: uploadedImageData,
        dueDate: '',
        dueKm: null,
        _sync: { rev: 1, at: now, by: profile.name, creator: profile.name }
      };
      commitState({
        ...state,
        book: {
          ...state.book,
          cars: [...state.book.cars, newCar],
          active: newCar.id
        }
      });
      showToast(`已新增車輛「${name}」並同步公開頁`);
    }
    closeModal();
  });
}

// ===== Modal: Maintenance Reminder =====
function openReminderModal(carId) {
  if (!isEditable()) return openSyncModal();
  const car = state.book.cars.find(c => c.id === carId);
  if (!car) return;

  openModal(`
    <div class="modal-shell">
      <div class="modal-head">
        <h3>保養提醒</h3>
        <button type="button" class="modal-close" data-close-modal aria-label="關閉">${icon('close')}</button>
      </div>
      <form id="reminder-form" class="modal-body" novalidate>
        <div class="car-banner">${icon('car')}<span>${esc(car.name)}${car.plate ? ` · ${esc(car.plate)}` : ''}</span></div>
        <p style="margin:0 0 14px;font-size:13.5px;color:var(--sub);">
          依照你的保養計畫填寫一項或兩項。日期或已登錄的最高里程任一達標，就會在這輛車的頁面顯示提醒。
        </p>
        <div class="form-grid-2">
          <div class="field">
            <label class="field-label" for="rem-date">下次保養日期</label>
            <input id="rem-date" class="input num" type="date" min="1900-01-01" max="9999-12-31" value="${esc(car.dueDate || '')}" />
          </div>
          <div class="field">
            <label class="field-label" for="rem-km">下次保養里程 (km)</label>
            <input id="rem-km" class="input num" type="number" min="0" max="9999999" placeholder="例：50000" value="${car.dueKm !== null && car.dueKm !== undefined ? esc(car.dueKm) : ''}" />
          </div>
        </div>
        <div class="field-help">留空兩欄可取消提醒。不會發送背景通知。</div>
      </form>
      <div class="modal-foot">
        <span></span>
        <div class="modal-foot-right">
          <button type="button" class="btn btn-secondary" data-close-modal>取消</button>
          <button type="submit" form="reminder-form" class="btn btn-primary">${icon('check')}<span>儲存提醒</span></button>
        </div>
      </div>
    </div>
  `);

  modalEl.querySelector('#reminder-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const dueDate = modalEl.querySelector('#rem-date').value.trim();
    const kmRaw = modalEl.querySelector('#rem-km').value.trim();
    const dueKm = kmRaw !== '' ? Math.max(0, Math.round(Number(kmRaw))) : null;
    const now = new Date().toISOString();

    const nextCars = state.book.cars.map((c) => {
      if (c.id !== car.id) return c;
      return {
        ...c,
        dueDate,
        dueKm,
        _sync: {
          rev: Number(c._sync?.rev || 1) + 1,
          at: now,
          by: profile.name,
          creator: c._sync?.creator || profile.name
        }
      };
    });

    commitState({ ...state, book: { ...state.book, cars: nextCars } });
    closeModal();
    showToast(dueDate || dueKm !== null ? '已更新保養提醒' : '已取消保養提醒');
  });
}

// ===== Modal: Bilingual Service Item Picker =====
function openItemPickerModal(kind, currentSelection, onConfirm) {
  const isDetail = kind === 'detail';
  const catalog = isDetail ? DETAILING_CATALOG : MAINTENANCE_CATALOG;
  const selected = new Set(currentSelection);
  let searchQ = '';
  let catFilter = 'all';

  const catalogZhSet = new Set();
  for (const grp of catalog) {
    for (const it of grp.items) catalogZhSet.add(it.zh);
  }

  function renderPickerContent() {
    const q = searchQ.trim().toLowerCase();
    const customSelected = Array.from(selected).filter(s => !catalogZhSet.has(s));

    const groups = [];
    if (customSelected.length > 0 && (catFilter === 'all' || catFilter === 'selected')) {
      const matchedCustom = customSelected.filter(zh => !q || zh.toLowerCase().includes(q));
      if (matchedCustom.length) {
        groups.push({
          category: '已選的自訂／舊版項目',
          items: matchedCustom.map(zh => ({ zh, en: 'Custom / Legacy item' }))
        });
      }
    }

    for (const grp of catalog) {
      if (grp.quick && (q || catFilter === 'selected')) continue;
      if (catFilter !== 'all' && catFilter !== 'selected' && grp.category !== catFilter) continue;

      const items = grp.items.filter((it) => {
        if (catFilter === 'selected' && !selected.has(it.zh)) return false;
        if (!q) return true;
        return it.zh.toLowerCase().includes(q) || it.en.toLowerCase().includes(q);
      });

      if (items.length) {
        groups.push({ category: grp.category, items });
      }
    }

    const bodyEl = pickerEl.querySelector('#picker-list-body');
    const confirmBtn = pickerEl.querySelector('#picker-confirm-btn');
    if (confirmBtn) {
      confirmBtn.innerHTML = `${icon('check')}<span>完成選擇（${selected.size}）</span>`;
    }

    if (!groups.length) {
      bodyEl.innerHTML = `
        <div class="empty-state" style="padding:36px 16px;">
          <h3>找不到符合的項目</h3>
          <p>可以試試其他中英文關鍵字，或在表單中的「其他項目」欄位直接填寫。</p>
        </div>`;
      return;
    }

    bodyEl.innerHTML = groups.map((grp) => `
      <div class="picker-cat-head">${esc(grp.category)}</div>
      <div class="picker-grid">
        ${grp.items.map((it) => {
          const isSel = selected.has(it.zh);
          return `
            <button type="button" class="picker-option ${isDetail ? 'is-detail' : ''} ${isSel ? 'is-selected' : ''}" data-pick-item="${esc(it.zh)}">
              <span class="picker-check">${icon('check')}</span>
              <span>
                <div class="picker-zh">${esc(it.zh)}</div>
                ${it.en ? `<div class="picker-en">${esc(it.en)}</div>` : ''}
              </span>
            </button>`;
        }).join('')}
      </div>
    `).join('');

    bodyEl.querySelectorAll('[data-pick-item]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.pickItem;
        if (selected.has(val)) selected.delete(val);
        else selected.add(val);
        renderPickerContent();
      });
    });
  }

  const catOptions = catalog.map(g => `<option value="${esc(g.category)}">${esc(g.category)}</option>`).join('');

  pickerEl.innerHTML = `
    <div class="modal-shell">
      <div class="modal-head">
        <h3>${isDetail ? '選擇汽車美容項目' : '選擇維修保養項目'}</h3>
        <button type="button" class="modal-close" id="picker-close-x" aria-label="關閉">${icon('close')}</button>
      </div>
      <div class="picker-toolbar">
        <div class="search-wrap">
          ${icon('search')}
          <input type="search" id="picker-search" class="input" placeholder="${isDetail ? '搜尋洗車、Wax、Coating、PPF' : '搜尋項目，例如 電池、Brake、CVT'}" autocomplete="off" />
        </div>
        <select id="picker-cat" class="select" aria-label="選擇項目分類">
          <option value="all">全部分類</option>
          <option value="selected">只看已選項目</option>
          ${catOptions}
        </select>
      </div>
      <div class="picker-body" id="picker-list-body"></div>
      <div class="modal-foot">
        <button type="button" class="btn btn-secondary btn-sm" id="picker-clear-btn">清空選擇</button>
        <div class="modal-foot-right">
          <button type="button" class="btn btn-secondary" id="picker-cancel-btn">取消</button>
          <button type="button" class="btn btn-primary" id="picker-confirm-btn">${icon('check')}<span>完成選擇（${selected.size}）</span></button>
        </div>
      </div>
    </div>
  `;

  pickerEl.showModal();
  renderPickerContent();

  pickerEl.querySelector('#picker-search')?.addEventListener('input', (e) => {
    searchQ = e.target.value;
    renderPickerContent();
  });

  pickerEl.querySelector('#picker-cat')?.addEventListener('change', (e) => {
    catFilter = e.target.value;
    renderPickerContent();
  });

  pickerEl.querySelector('#picker-clear-btn')?.addEventListener('click', () => {
    selected.clear();
    renderPickerContent();
  });

  pickerEl.querySelector('#picker-close-x')?.addEventListener('click', closePicker);
  pickerEl.querySelector('#picker-cancel-btn')?.addEventListener('click', closePicker);
  pickerEl.querySelector('#picker-confirm-btn')?.addEventListener('click', () => {
    onConfirm(Array.from(selected));
    closePicker();
  });
}

// ===== Modal: Add / Edit Record =====
function openRecordFormModal(recordId = null) {
  if (!isEditable()) return openSyncModal();
  const car = getActiveCar();
  if (!car) {
    openCarFormModal(null);
    return;
  }
  const existing = recordId ? state.book.records.find(r => r.id === recordId) : null;
  const targetCar = existing
    ? (state.book.cars.find(c => c.id === existing.car) || car)
    : car;

  let isMaint = existing ? hasMaintenance(existing) : true;
  let isDetail = existing ? hasDetailing(existing) : false;
  let maintItems = existing ? [...(existing.items || [])] : [];
  let detailItems = existing ? [...(existing.detailItems || [])] : [];
  const shops = getAllShops();

  openModal(`
    <div class="modal-shell">
      <div class="modal-head">
        <h3>${existing ? '編輯紀錄' : '新增紀錄'}</h3>
        <button type="button" class="modal-close" data-close-modal aria-label="關閉">${icon('close')}</button>
      </div>
      <form id="record-form" class="modal-body" novalidate>
        <div class="car-banner">${icon('car')}<span>${esc(targetCar.name)}${targetCar.plate ? ` · ${esc(targetCar.plate)}` : ''}</span></div>
        <div id="rec-form-err" class="form-error" style="display:none;"></div>

        <div class="form-grid-2">
          <div class="field">
            <label class="field-label" for="rec-date">日期 <span class="req">*</span></label>
            <input id="rec-date" class="input num" type="date" min="1900-01-01" max="2099-12-31" required value="${esc(existing?.date || getTodayMYT())}" />
          </div>
          <div class="field">
            <label class="field-label" for="rec-km">里程數 (km) <span class="req">*</span></label>
            <input id="rec-km" class="input num" type="number" min="0" max="9999999" required placeholder="例：35000" value="${existing ? esc(existing.km) : ''}" />
          </div>
        </div>

        <div class="field">
          <div class="field-label">服務類別 <span class="req">*</span> <span class="label-hint">可複選</span></div>
          <div class="cat-toggle-row">
            <label class="cat-toggle is-maint ${isMaint ? 'is-checked' : ''}" id="toggle-maint-label">
              <input type="checkbox" id="rec-cat-maint" ${isMaint ? 'checked' : ''} />
              <span class="cat-toggle-box">${icon('check')}</span>
              <span>維修保養</span>
            </label>
            <label class="cat-toggle is-detail ${isDetail ? 'is-checked' : ''}" id="toggle-detail-label">
              <input type="checkbox" id="rec-cat-detail" ${isDetail ? 'checked' : ''} />
              <span class="cat-toggle-box">${icon('check')}</span>
              <span>汽車美容</span>
            </label>
          </div>
        </div>

        <div class="picker-section" id="maint-section" style="${isMaint ? '' : 'display:none;'}">
          <div class="field">
            <div class="field-label">維修保養項目 <span class="req">*</span> <span class="label-hint">可複選</span></div>
            <button type="button" class="picker-trigger" id="btn-open-maint-picker">
              <span>選擇項目，如更換機油、輪胎</span>
              ${icon('chevronRight')}
            </button>
            <div class="pill-list" id="maint-pills"></div>
          </div>
          <div class="field">
            <label class="field-label" for="rec-extra">其他項目 <span class="label-hint">選填</span></label>
            <textarea id="rec-extra" class="textarea" rows="2" placeholder="選單沒有的項目，可在這裡補充">${esc(existing?.extra || '')}</textarea>
          </div>
        </div>

        <div class="picker-section is-detail" id="detail-section" style="${isDetail ? '' : 'display:none;'}">
          <div class="field">
            <div class="field-label">汽車美容項目 <span class="req">*</span> <span class="label-hint">可複選</span></div>
            <button type="button" class="picker-trigger" id="btn-open-detail-picker">
              <span>選擇一般洗車、打蠟、整車美容等</span>
              ${icon('chevronRight')}
            </button>
            <div class="pill-list" id="detail-pills"></div>
          </div>
          <div class="field">
            <label class="field-label" for="rec-detail-extra">其他美容項目 <span class="label-hint">選填</span></label>
            <textarea id="rec-detail-extra" class="textarea" rows="2" placeholder="選單沒有的美容項目，可在這裡補充">${esc(existing?.detailExtra || '')}</textarea>
          </div>
        </div>

        <div class="form-grid-2">
          <div class="field">
            <label class="field-label" for="rec-cost">本次總費用 (RM) <span class="req">*</span></label>
            <input id="rec-cost" class="input num" type="number" step="0.01" min="0" max="99999999.99" required placeholder="0.00" value="${existing ? esc((Number(existing.cents || 0) / 100).toFixed(2)) : ''}" />
          </div>
          <div class="field">
            <label class="field-label" for="rec-shop">商家名稱</label>
            <input id="rec-shop" class="input" type="text" list="shops-datalist" placeholder="輸入或選擇商家" value="${esc(existing?.shop || '')}" />
            <datalist id="shops-datalist">
              ${shops.map(s => `<option value="${esc(s)}"></option>`).join('')}
            </datalist>
          </div>
        </div>

        <div class="field">
          <label class="field-label" for="rec-note">備註</label>
          <textarea id="rec-note" class="textarea" rows="2" placeholder="品牌型號、保固期限或下次留意事項">${esc(existing?.note || '')}</textarea>
        </div>
      </form>
      <div class="modal-foot">
        <span></span>
        <div class="modal-foot-right">
          <button type="button" class="btn btn-secondary" data-close-modal>取消</button>
          <button type="submit" form="record-form" class="btn btn-primary">儲存紀錄</button>
        </div>
      </div>
    </div>
  `, { wide: true });

  const maintPillsEl = modalEl.querySelector('#maint-pills');
  const detailPillsEl = modalEl.querySelector('#detail-pills');
  const maintSecEl = modalEl.querySelector('#maint-section');
  const detailSecEl = modalEl.querySelector('#detail-section');
  const maintCheck = modalEl.querySelector('#rec-cat-maint');
  const detailCheck = modalEl.querySelector('#rec-cat-detail');
  const maintLabel = modalEl.querySelector('#toggle-maint-label');
  const detailLabel = modalEl.querySelector('#toggle-detail-label');
  const errEl = modalEl.querySelector('#rec-form-err');

  function renderPills() {
    maintPillsEl.innerHTML = maintItems.map((it) => `
      <span class="item-pill">
        <span>${esc(it)}</span>
        <button type="button" data-rm-maint="${esc(it)}" aria-label="移除 ${esc(it)}">${icon('close')}</button>
      </span>
    `).join('');
    maintPillsEl.style.display = maintItems.length ? 'flex' : 'none';

    detailPillsEl.innerHTML = detailItems.map((it) => `
      <span class="item-pill is-detail">
        <span>${esc(it)}</span>
        <button type="button" data-rm-detail="${esc(it)}" aria-label="移除 ${esc(it)}">${icon('close')}</button>
      </span>
    `).join('');
    detailPillsEl.style.display = detailItems.length ? 'flex' : 'none';

    maintPillsEl.querySelectorAll('[data-rm-maint]').forEach((b) => {
      b.addEventListener('click', () => {
        maintItems = maintItems.filter(x => x !== b.dataset.rmMaint);
        renderPills();
      });
    });

    detailPillsEl.querySelectorAll('[data-rm-detail]').forEach((b) => {
      b.addEventListener('click', () => {
        detailItems = detailItems.filter(x => x !== b.dataset.rmDetail);
        renderPills();
      });
    });
  }

  function syncCategoryVisibility() {
    isMaint = maintCheck.checked;
    isDetail = detailCheck.checked;
    maintLabel.classList.toggle('is-checked', isMaint);
    detailLabel.classList.toggle('is-checked', isDetail);
    maintSecEl.style.display = isMaint ? '' : 'none';
    detailSecEl.style.display = isDetail ? '' : 'none';
  }

  maintCheck.addEventListener('change', syncCategoryVisibility);
  detailCheck.addEventListener('change', syncCategoryVisibility);
  renderPills();

  modalEl.querySelector('#btn-open-maint-picker')?.addEventListener('click', () => {
    openItemPickerModal('maint', maintItems, (picked) => {
      maintItems = picked;
      renderPills();
    });
  });

  modalEl.querySelector('#btn-open-detail-picker')?.addEventListener('click', () => {
    openItemPickerModal('detail', detailItems, (picked) => {
      detailItems = picked;
      renderPills();
    });
  });

  modalEl.querySelector('#record-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const date = modalEl.querySelector('#rec-date').value.trim();
    const kmRaw = modalEl.querySelector('#rec-km').value.trim();
    const costRaw = modalEl.querySelector('#rec-cost').value.trim();
    const shop = modalEl.querySelector('#rec-shop').value.trim();
    const note = modalEl.querySelector('#rec-note').value.trim();
    const extra = isMaint ? modalEl.querySelector('#rec-extra').value.trim() : '';
    const detailExtra = isDetail ? modalEl.querySelector('#rec-detail-extra').value.trim() : '';

    const showErr = (msg) => {
      errEl.textContent = msg;
      errEl.style.display = 'block';
      errEl.scrollIntoView({ block: 'nearest' });
    };

    if (!date) return showErr('請選擇日期。');
    if (kmRaw === '' || Number.isNaN(Number(kmRaw)) || Number(kmRaw) < 0) return showErr('請填寫有效的里程數。');
    if (!isMaint && !isDetail) return showErr('請至少選擇一個服務類別（維修保養或汽車美容）。');
    if (isMaint && maintItems.length === 0 && !extra) return showErr('請至少選擇或填寫一項維修保養項目。');
    if (isDetail && detailItems.length === 0 && !detailExtra) return showErr('請至少選擇或填寫一項汽車美容項目。');
    if (costRaw === '' || Number.isNaN(Number(costRaw)) || Number(costRaw) < 0) return showErr('請填寫有效的本次總費用 (RM)。');

    const now = new Date().toISOString();
    const recordObj = {
      id: existing ? existing.id : genId('rec'),
      car: targetCar.id,
      date,
      km: Math.round(Number(kmRaw)),
      cents: Math.round(Number(costRaw) * 100),
      shop,
      note,
      items: isMaint ? [...maintItems] : [],
      extra,
      detailing: isDetail,
      detailItems: isDetail ? [...detailItems] : [],
      detailExtra,
      _sync: {
        rev: existing ? Number(existing._sync?.rev || 1) + 1 : 1,
        at: now,
        by: profile.name,
        creator: existing?._sync?.creator || profile.name
      }
    };

    const nextRecords = existing
      ? state.book.records.map(r => (r.id === existing.id ? recordObj : r))
      : [recordObj, ...state.book.records];

    commitState({ ...state, book: { ...state.book, records: nextRecords } });
    closeModal();
    showToast(existing ? '已更新紀錄並同步公開頁' : '已新增紀錄並同步公開頁');
  });
}

// ===== Modal: Record Detail =====
function openRecordDetailModal(recordId) {
  const canEdit = isEditable();
  const rec = state.book.records.find(r => r.id === recordId);
  if (!rec) return;
  const car = state.book.cars.find(c => c.id === rec.car);

  const maintList = [...(rec.items || [])];
  if (rec.extra && rec.extra.trim()) maintList.push(rec.extra.trim());

  const detailList = [...(rec.detailItems || [])];
  if (rec.detailExtra && rec.detailExtra.trim()) detailList.push(rec.detailExtra.trim());

  const formatBullet = (zh) => {
    const en = getEnglishSubtitle(zh);
    return `<li>${esc(zh)}${en ? ` <span style="color:var(--muted);font-size:12.5px;">(${esc(en)})</span>` : ''}</li>`;
  };

  openModal(`
    <div class="modal-shell">
      <div class="modal-head">
        <h3>紀錄詳情</h3>
        <button type="button" class="modal-close" data-close-modal aria-label="關閉">${icon('close')}</button>
      </div>
      <div class="modal-body">
        ${car ? `<div class="car-banner">${icon('car')}<span>${esc(car.name)}${car.plate ? ` · ${esc(car.plate)}` : ''}</span></div>` : ''}

        <div class="detail-grid">
          <div class="detail-box">
            <div class="detail-box-label">日期</div>
            <div class="detail-box-val num">${formatDateSlash(rec.date)}</div>
          </div>
          <div class="detail-box">
            <div class="detail-box-label">里程</div>
            <div class="detail-box-val num">${formatKm(rec.km)} km</div>
          </div>
        </div>

        ${hasMaintenance(rec) ? `
          <div class="detail-section">
            <span class="chip chip-maint">維修保養</span>
            <ul class="detail-items-ul">${maintList.map(formatBullet).join('')}</ul>
          </div>` : ''}

        ${hasDetailing(rec) ? `
          <div class="detail-section">
            <span class="chip chip-detail">汽車美容</span>
            <ul class="detail-items-ul">${detailList.map(formatBullet).join('')}</ul>
          </div>` : ''}

        <div class="detail-grid">
          <div class="detail-box">
            <div class="detail-box-label">商家</div>
            <div class="detail-box-val">${esc(rec.shop || '未填寫')}</div>
          </div>
          <div class="detail-box">
            <div class="detail-box-label">總費用</div>
            <div class="detail-box-val num">${formatRM(rec.cents)}</div>
          </div>
        </div>

        ${rec.note ? `
          <div class="detail-box" style="margin-bottom:12px;">
            <div class="detail-box-label">備註</div>
            <div style="white-space:pre-wrap;font-size:14px;color:var(--ink);">${esc(rec.note)}</div>
          </div>` : ''}

        <div class="audit-trail">
          <div>登記人：${esc(formatRecordAuthor(rec._sync?.creator))}</div>
          <div>最後更新：${esc(formatRecordAuthor(rec._sync?.by))}${rec._sync?.at ? ` · ${esc(formatMYT(rec._sync.at))}` : ''}</div>
        </div>
      </div>
      <div class="modal-foot">
        ${canEdit ? `<button type="button" class="btn btn-danger" id="btn-detail-delete">${icon('trash')}<span>刪除</span></button>` : '<span></span>'}
        <div class="modal-foot-right">
          <button type="button" class="btn btn-secondary" data-close-modal>關閉</button>
          ${canEdit ? `<button type="button" class="btn btn-primary" id="btn-detail-edit">${icon('pencil')}<span>編輯紀錄</span></button>` : ''}
        </div>
      </div>
    </div>
  `);

  modalEl.querySelector('#btn-detail-edit')?.addEventListener('click', () => {
    openRecordFormModal(rec.id);
  });

  modalEl.querySelector('#btn-detail-delete')?.addEventListener('click', () => {
    const ok = confirm('要將這筆紀錄移到「最近刪除」嗎？之後仍可從資料管理中復原。');
    if (!ok) return;
    const trashItem = {
      id: rec.id,
      deletedAt: new Date().toISOString(),
      deletedBy: profile.name,
      carName: car?.name || '',
      record: rec
    };
    const nextRecords = state.book.records.filter(r => r.id !== rec.id);
    const nextTrash = [trashItem, ...state.trash.filter(t => t.record.id !== rec.id)];
    commitState({
      ...state,
      book: { ...state.book, records: nextRecords },
      trash: nextTrash
    });
    closeModal();
    showToast('已移至最近刪除（可隨時復原）');
  });
}

// ===== Modal: Trash / Recently Deleted =====
function openTrashModal() {
  if (!isEditable()) return openSyncModal();
  const rows = state.trash.length
    ? state.trash.map((t) => {
        const rec = t.record;
        const carObj = state.book.cars.find(c => c.id === rec.car);
        const carLabel = carObj?.name || t.carName || '已刪除車輛';
        return `
          <div class="trash-row">
            <div style="min-width:0;">
              <div style="font-weight:680;font-size:14.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
                ${esc(getRecordTitleSummary(rec))}
              </div>
              <div style="font-size:12.5px;color:var(--muted);margin-top:2px;">
                ${esc(carLabel)} · <span class="num">${formatDateSlash(rec.date)}</span> · <span class="num">${formatRM(rec.cents)}</span>${rec.shop ? ` · ${esc(rec.shop)}` : ''}
              </div>
              ${rec.note ? `<div style="font-size:12px;color:var(--sub);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">備註：${esc(rec.note)}</div>` : ''}
            </div>
            <div style="display:flex;gap:6px;flex-shrink:0;">
              <button type="button" class="btn btn-soft btn-sm" data-restore-id="${esc(rec.id)}">${icon('restore')}<span>復原</span></button>
              <button type="button" class="btn btn-danger-ghost btn-sm" data-purge-id="${esc(rec.id)}" title="永久刪除">${icon('trash')}</button>
            </div>
          </div>`;
      }).join('')
    : `<div class="empty-state" style="padding:32px 12px;"><p style="margin:0;">沒有已刪除的紀錄。</p></div>`;

  openModal(`
    <div class="modal-shell">
      <div class="modal-head">
        <h3>最近刪除</h3>
        <button type="button" class="modal-close" data-close-modal aria-label="關閉">${icon('close')}</button>
      </div>
      <div class="modal-body">
        <p style="margin:0 0 14px;font-size:13.5px;color:var(--sub);">
          復原後，該筆費用會重新計入原車輛的統計並同步至公開頁面。
        </p>
        ${rows}
      </div>
      <div class="modal-foot">
        <button type="button" class="btn btn-secondary" id="btn-back-data">返回資料管理</button>
        <div class="modal-foot-right">
          <button type="button" class="btn btn-primary" data-close-modal>完成</button>
        </div>
      </div>
    </div>
  `);

  modalEl.querySelector('#btn-back-data')?.addEventListener('click', openDataManageModal);

  modalEl.querySelectorAll('[data-restore-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.restoreId;
      const item = state.trash.find(t => t.record.id === id);
      if (!item) return;
      const now = new Date().toISOString();
      const restored = {
        ...item.record,
        _sync: {
          rev: Number(item.record._sync?.rev || 1) + 1,
          at: now,
          by: profile.name,
          creator: item.record._sync?.creator || profile.name
        }
      };

      let nextCars = state.book.cars;
      if (!nextCars.some(c => c.id === restored.car)) {
        if (nextCars.length > 0) {
          restored.car = nextCars[0].id;
        } else {
          const fallbackCar = {
            id: restored.car || genId('car'),
            name: item.carName || '復原車輛',
            year: '',
            plate: '',
            image: '',
            dueDate: '',
            dueKm: null,
            _sync: { rev: 1, at: now, by: profile.name, creator: profile.name }
          };
          nextCars = [fallbackCar];
          restored.car = fallbackCar.id;
        }
      }

      commitState({
        ...state,
        book: {
          ...state.book,
          cars: nextCars,
          active: state.book.active || nextCars[0]?.id || '',
          records: [restored, ...state.book.records.filter(r => r.id !== restored.id)]
        },
        trash: state.trash.filter(t => t.record.id !== id)
      });
      showToast('已復原紀錄');
      openTrashModal();
    });
  });

  modalEl.querySelectorAll('[data-purge-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.purgeId;
      if (!confirm('要永久刪除這筆紀錄嗎？此動作無法復原。')) return;
      commitState({
        ...state,
        trash: state.trash.filter(t => t.record.id !== id)
      });
      openTrashModal();
    });
  });
}

// ===== Modal: Data Management & JSON/CSV Backup =====
function triggerJsonFileImport() {
  if (!isEditable()) return openSyncModal();
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const imported = normalizeState(parsed);
      const carCount = imported.book.cars.length;
      const recCount = imported.book.records.length;

      if (carCount === 0 && recCount === 0) {
        showToast('這個檔案裡沒有任何車輛或紀錄。');
        return;
      }

      const ok = confirm(
        `偵測到備份檔包含 ${carCount} 輛車、${recCount} 筆紀錄。\n\n按「確定」將以此備份更新公開帳本（建議先確認車牌是否需要公開）。`
      );
      if (!ok) return;

      commitState(imported, { pushCloud: true, forceOverwrite: true });
      closeModal();
      showToast(`已匯入 ${carCount} 輛車、${recCount} 筆紀錄並同步公開`);
    } catch {
      showToast('匯入失敗：請確認這是有效的 JSON 備份檔。');
    }
  };
  input.click();
}

function openDataManageModal() {
  const canEdit = isEditable();
  const recCount = state.book.records.length;
  const trashCount = state.trash.length;

  openModal(`
    <div class="modal-shell">
      <div class="modal-head">
        <h3>資料管理</h3>
        <button type="button" class="modal-close" data-close-modal aria-label="關閉">${icon('close')}</button>
      </div>
      <div class="modal-body">
        <div class="action-list">
          <button type="button" class="action-row" id="dm-sync">
            <div class="action-row-left">
              <div class="action-row-icon">${icon(syncCfg ? 'cloudCheck' : 'cloud')}</div>
              <div>
                <div class="action-row-title">${syncCfg ? '共用帳本（已解鎖編輯）' : '管理員登入（解鎖新增與編輯）'}</div>
                <div class="action-row-sub">${syncCfg ? '已連線公開帳本 · 編輯後即時同步給所有人瀏覽' : '目前為公開唯讀模式 · 車主登入 GitHub Token 後即可更新紀錄'}</div>
              </div>
            </div>
            ${icon('chevronRight')}
          </button>

          <button type="button" class="action-row" id="dm-export-json">
            <div class="action-row-left">
              <div class="action-row-icon">${icon('download')}</div>
              <div>
                <div class="action-row-title">下載完整備份</div>
                <div class="action-row-sub">JSON（car-journal/2）· 全部車輛、現有紀錄、相片與提醒</div>
              </div>
            </div>
            ${icon('chevronRight')}
          </button>

          ${canEdit ? `
            <button type="button" class="action-row" id="dm-import-json">
              <div class="action-row-left">
                <div class="action-row-icon">${icon('upload')}</div>
                <div>
                  <div class="action-row-title">匯入 JSON 備份（相容原站備份檔）</div>
                  <div class="action-row-sub">匯入原 OpenAI 網站下載的 JSON 檔案並同步更新公開頁</div>
                </div>
              </div>
              ${icon('chevronRight')}
            </button>` : ''}

          <button type="button" class="action-row" id="dm-export-csv">
            <div class="action-row-left">
              <div class="action-row-icon">${icon('clipboard')}</div>
              <div>
                <div class="action-row-title">匯出 Excel 可讀的 CSV</div>
                <div class="action-row-sub">全部車輛，共 <span class="num">${recCount}</span> 筆紀錄（UTF-8 BOM 編碼）</div>
              </div>
            </div>
            ${icon('chevronRight')}
          </button>

          ${canEdit ? `
            <button type="button" class="action-row" id="dm-trash">
              <div class="action-row-left">
                <div class="action-row-icon">${icon('trash')}</div>
                <div>
                  <div class="action-row-title">最近刪除</div>
                  <div class="action-row-sub">共 <span class="num">${trashCount}</span> 筆可復原的維修或美容紀錄</div>
                </div>
              </div>
              ${icon('chevronRight')}
            </button>` : ''}
        </div>
      </div>
      <div class="modal-foot">
        <span></span>
        <div class="modal-foot-right">
          <button type="button" class="btn btn-primary" data-close-modal>關閉</button>
        </div>
      </div>
    </div>
  `);

  modalEl.querySelector('#dm-sync')?.addEventListener('click', openSyncModal);
  modalEl.querySelector('#dm-export-json')?.addEventListener('click', () => {
    exportJsonBackup(state);
    showToast('已下載完整 JSON 備份');
  });
  modalEl.querySelector('#dm-import-json')?.addEventListener('click', triggerJsonFileImport);
  modalEl.querySelector('#dm-export-csv')?.addEventListener('click', () => {
    exportCsv(state);
    showToast('已匯出 CSV 檔案');
  });
  modalEl.querySelector('#dm-trash')?.addEventListener('click', openTrashModal);
}

// ===== Modal: Public View / Owner Editor Login =====
function openSyncModal() {
  const initialLetter = (profile.name || '車').slice(0, 1).toUpperCase();

  if (syncCfg) {
    openModal(`
      <div class="modal-shell">
        <div class="modal-head">
          <h3>共用帳本（編輯模式）</h3>
          <button type="button" class="modal-close" data-close-modal aria-label="關閉">${icon('close')}</button>
        </div>
        <div class="modal-body">
          <div class="sync-profile">
            <div class="sync-avatar">${esc(initialLetter)}</div>
            <div style="flex:1;min-width:0;">
              <div style="font-weight:720;font-size:15px;">${esc(profile.name)} · 可查看、新增與修改全部紀錄</div>
              <div style="font-size:12.5px;color:var(--muted);margin-top:2px;">
                ${syncCfg.lastSyncedAt ? `上次同步：${esc(formatMYT(syncCfg.lastSyncedAt))}` : '已連線至公開雲端帳本'}
              </div>
            </div>
          </div>

          <div class="field">
            <label class="field-label" for="sync-display-name">你的顯示名稱（登記人標示）</label>
            <div style="display:flex;gap:8px;">
              <input id="sync-display-name" class="input" type="text" value="${esc(profile.name)}" placeholder="例：車主 / Phoebie" />
              <button type="button" class="btn btn-secondary" id="btn-save-name">儲存名稱</button>
            </div>
          </div>

          <div class="field">
            <label class="field-label">雲端帳本 Gist ID</label>
            <div style="display:flex;gap:8px;">
              <input class="input num" type="text" readonly value="${esc(syncCfg.gistId)}" />
              <button type="button" class="btn btn-soft" id="btn-copy-gist-id">複製 ID</button>
            </div>
            <div class="field-help">你新增或修改的每一筆紀錄都會即時更新至公開頁面，其他人免登入即可直接查看最新資料。</div>
          </div>

          ${syncStatus === 'fail' && syncErrorMsg ? `<div class="form-error">上次同步發生問題：${esc(syncErrorMsg)}</div>` : ''}

          <div class="action-list" style="margin-top:14px;">
            <button type="button" class="action-row" id="btn-sync-now">
              <div class="action-row-left">
                <div class="action-row-icon">${icon('refresh')}</div>
                <div>
                  <div class="action-row-title">立即同步</div>
                  <div class="action-row-sub">重新讀取雲端最新紀錄並同步本機變更</div>
                </div>
              </div>
              ${icon('chevronRight')}
            </button>

            <button type="button" class="action-row" id="btn-sync-trash">
              <div class="action-row-left">
                <div class="action-row-icon">${icon('trash')}</div>
                <div>
                  <div class="action-row-title">最近刪除</div>
                  <div class="action-row-sub">共 <span class="num">${state.trash.length}</span> 筆可復原的維修或美容紀錄</div>
                </div>
              </div>
              ${icon('chevronRight')}
            </button>
          </div>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn btn-danger-ghost" id="btn-disconnect-sync">登出編輯權限</button>
          <div class="modal-foot-right">
            <button type="button" class="btn btn-primary" data-close-modal>知道了</button>
          </div>
        </div>
      </div>
    `);

    modalEl.querySelector('#btn-save-name')?.addEventListener('click', () => {
      const val = modalEl.querySelector('#sync-display-name').value.trim() || '車主';
      profile = saveUserProfile({ ...profile, name: val });
      showToast(`顯示名稱已更新為「${profile.name}」`);
      openSyncModal();
    });

    modalEl.querySelector('#btn-copy-gist-id')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(syncCfg.gistId);
        showToast('已複製 Gist ID');
      } catch {
        showToast('請手動選取並複製 Gist ID');
      }
    });

    modalEl.querySelector('#btn-sync-now')?.addEventListener('click', async () => {
      await triggerCloudSync({ pushLocal: true, silent: false });
      openSyncModal();
    });

    modalEl.querySelector('#btn-sync-trash')?.addEventListener('click', openTrashModal);

    modalEl.querySelector('#btn-disconnect-sync')?.addEventListener('click', () => {
      if (!confirm('要登出編輯權限並切回公開唯讀瀏覽嗎？（雲端紀錄不會受影響）')) return;
      clearSyncConfig();
      syncCfg = null;
      syncStatus = 'public';
      updateSyncBadge();
      render();
      showToast('已切回公開瀏覽模式');
      openSyncModal();
    });
    return;
  }

  // Public read-only viewer -> Owner login modal
  openModal(`
    <div class="modal-shell">
      <div class="modal-head">
        <h3>公開瀏覽 · 管理員登入</h3>
        <button type="button" class="modal-close" data-close-modal aria-label="關閉">${icon('close')}</button>
      </div>
      <div class="modal-body">
        <div class="banner banner-info" style="margin-bottom:14px;">
          <div class="banner-left">
            ${icon('cloudCheck')}
            <div style="font-size:13px;">
              <strong>目前為公開瀏覽模式</strong>：任何人打開此網址都能直接查看最新保養與美容紀錄。
              ${publicLastUpdated ? `<br/>最後更新：${esc(formatMYT(publicLastUpdated))}` : ''}
            </div>
          </div>
        </div>

        <div id="sync-setup-err" class="form-error" style="display:none;"></div>

        <div class="field">
          <label class="field-label" for="setup-name">編輯者顯示名稱</label>
          <input id="setup-name" class="input" type="text" placeholder="例：車主 / Phoebie" value="${esc(profile.name === '你' ? '車主' : profile.name)}" />
        </div>

        <div class="field">
          <label class="field-label" for="setup-token">GitHub Personal Access Token <span class="req">*</span></label>
          <input id="setup-token" class="input" type="password" placeholder="ghp_xxxx（需勾選 gist 權限）" autocomplete="off" />
          <div class="field-help">Token 僅儲存在你自己的瀏覽器裡，絕不會公開給訪客看到。</div>
        </div>

        <details style="margin-bottom:14px;font-size:13px;color:var(--sub);">
          <summary style="cursor:pointer;font-weight:620;color:var(--muted);">進階：帳本 Gist ID（已自動帶入）</summary>
          <div class="field" style="margin-top:8px;">
            <input id="setup-gist-id" class="input num" type="text" value="${esc(PUBLIC_LEDGER.gistId)}" />
          </div>
        </details>

        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button type="button" class="btn btn-primary" id="btn-connect-gist">解鎖編輯權限</button>
          <button type="button" class="btn btn-secondary" id="btn-refresh-public-now">${icon('refresh')}<span>重新載入最新紀錄</span></button>
        </div>

        <details style="margin-top:16px;font-size:13px;color:var(--sub);background:#f8fafd;border:1px solid var(--line-soft);border-radius:10px;padding:10px 12px;">
          <summary style="cursor:pointer;font-weight:680;color:var(--ink);">車主如何 30 秒取得編輯用的 GitHub Token？</summary>
          <ol style="margin:8px 0 0;padding-left:18px;line-height:1.65;">
            <li>登入 GitHub（帳號 <strong>${esc(PUBLIC_LEDGER.owner || 'maviscwling')}</strong>），前往 <strong>Settings → Developer settings → Personal access tokens → Tokens (classic)</strong>。</li>
            <li>點擊 <strong>Generate new token (classic)</strong>，只勾選 <strong>gist</strong> 權限即可。</li>
            <li>複製產生的 Token 貼到上方欄位，點「<strong>解鎖編輯權限</strong>」就能新增、編輯與刪除紀錄，所有訪客重整網頁就會立刻看到更新！</li>
          </ol>
        </details>
      </div>
      <div class="modal-foot">
        <span></span>
        <div class="modal-foot-right">
          <button type="button" class="btn btn-secondary" data-close-modal>關閉</button>
        </div>
      </div>
    </div>
  `);

  const errEl = modalEl.querySelector('#sync-setup-err');
  const showErr = (m) => {
    errEl.textContent = m;
    errEl.style.display = 'block';
  };

  modalEl.querySelector('#btn-refresh-public-now')?.addEventListener('click', async () => {
    await refreshPublicData({ silent: false });
    closeModal();
  });

  modalEl.querySelector('#btn-connect-gist')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const token = modalEl.querySelector('#setup-token').value.trim();
    const gistId = (modalEl.querySelector('#setup-gist-id')?.value || PUBLIC_LEDGER.gistId).trim();
    const name = modalEl.querySelector('#setup-name').value.trim() || '車主';
    if (!token) return showErr('請先輸入 GitHub Personal Access Token。');
    if (!gistId) return showErr('請輸入 Gist ID。');

    btn.disabled = true;
    btn.textContent = '驗證中…';
    errEl.style.display = 'none';
    try {
      profile = saveUserProfile({ ...profile, name });
      await verifyEditorToken(token, gistId);
      const tempCfg = { token, gistId, lastUpdatedAt: '', lastSyncedAt: '' };
      const res = await syncWithGist(state, tempCfg, { pushLocal: false });
      syncCfg = res.cfg;
      state = saveState(res.state);
      syncStatus = 'synced';
      updateSyncBadge();
      startPolling();
      render();
      showToast('已驗證並解鎖編輯權限！之後修改會即時同步公開');
      openSyncModal();
    } catch (err) {
      showErr(err.message || '驗證失敗，請確認 Token 已勾選 gist 權限');
      btn.disabled = false;
      btn.textContent = '解鎖編輯權限';
    }
  });
}

// ===== Modal: Help / FAQ =====
function openHelpModal() {
  const faqs = [
    {
      q: '1. 別人打開網址就能看到車子保養與美容紀錄嗎？',
      a: '是的！網站會自動載入最新的公開帳本資料，任何人點開網址就能直接瀏覽車輛概況、保養／美容明細與費用分析，完全不需要登入。'
    },
    {
      q: '2. 車主該如何新增、編輯或刪除紀錄？',
      a: '點擊右上角「公開瀏覽」開啟管理員登入視窗，輸入一次具有 gist 權限的 GitHub Token 即可解鎖編輯功能。每次儲存後會即時更新，別人重整網頁就能看到最新紀錄。'
    },
    {
      q: '3. 同一張單據同時做了保養與洗車美容怎麼記？',
      a: '在「服務類別」同時勾選「維修保養」與「汽車美容」，分別挑選項目並輸入單據總金額即可，不需要拆成兩筆重複計算。'
    },
    {
      q: '4. 刪除紀錄後可以復原嗎？',
      a: '可以。刪除單筆紀錄時會先移至「資料管理 → 最近刪除」，隨時可以一鍵復原，費用也會重新計入原車輛統計。'
    },
    {
      q: '5. 馬來西亞常見的洗車與美容項目怎麼選？',
      a: '點開「汽車美容項目」選擇器後，支援中英文搜尋（例如輸入 Wash、Wax、Coating、Watermark、PPF、Interior），快速勾選多個項目。'
    },
    {
      q: '6. 兩人可以同時使用編輯權限嗎？',
      a: '可以！只要兩支手機都輸入具有 gist 權限的 Token，系統每 15 秒會自動同步並依照修訂版本智慧合併，同時新增不同紀錄也不會互相覆蓋。'
    },
    {
      q: '7. 如何從原本的 OpenAI 網站搬家資料過來？',
      a: '先登入管理員編輯權限，再點擊「資料管理 → 匯入 JSON 備份」，選擇從原網站下載的備份檔，就能一次完整更新並公開。'
    }
  ];

  openModal(`
    <div class="modal-shell">
      <div class="modal-head">
        <h3>使用說明</h3>
        <button type="button" class="modal-close" data-close-modal aria-label="關閉">${icon('close')}</button>
      </div>
      <div class="modal-body">
        ${faqs.map(f => `<div class="faq-item"><h4>${esc(f.q)}</h4><p>${esc(f.a)}</p></div>`).join('')}
      </div>
      <div class="modal-foot">
        <span></span>
        <div class="modal-foot-right">
          <button type="button" class="btn btn-primary" data-close-modal>知道了</button>
        </div>
      </div>
    </div>
  `, { wide: true });
}

// ===== Global Event Delegation =====
function initIcons() {
  document.querySelectorAll('[data-icon]').forEach((el) => {
    el.innerHTML = icon(el.dataset.icon);
  });
}

function bindEvents() {
  document.getElementById('brand-link')?.addEventListener('click', (e) => {
    e.preventDefault();
    ui.tab = 'records';
    render();
  });

  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      ui.tab = btn.dataset.tab;
      render();
    });
  });

  document.getElementById('btn-sync-status')?.addEventListener('click', openSyncModal);
  document.getElementById('btn-data-manage')?.addEventListener('click', openDataManageModal);
  document.getElementById('btn-help')?.addEventListener('click', openHelpModal);

  modalEl.addEventListener('click', (e) => {
    if (e.target.closest('[data-close-modal]')) closeModal();
  });

  mainEl.addEventListener('click', (e) => {
    const seg = e.target.closest('.seg-btn[data-cat]');
    if (seg) {
      ui.filterCat = seg.dataset.cat;
      mainEl.querySelectorAll('.seg-btn[data-cat]').forEach(b => b.classList.toggle('is-active', b === seg));
      updateRecordsListOnly();
      return;
    }

    const actEl = e.target.closest('[data-action]');
    if (!actEl) return;
    const action = actEl.dataset.action;

    if (action === 'switch-car') openSwitchCarModal();
    else if (action === 'add-car') openCarFormModal(null);
    else if (action === 'edit-car') openCarFormModal(actEl.dataset.carId);
    else if (action === 'open-reminder') openReminderModal(actEl.dataset.carId);
    else if (action === 'open-sync') openSyncModal();
    else if (action === 'refresh-public') refreshPublicData({ silent: false });
    else if (action === 'select-car') {
      state.book.active = actEl.dataset.carId;
      saveState(state);
      ui.year = 'all';
      ui.analyticsYear = 'all';
      ui.tab = 'records';
      render();
      showToast('已切換目前車輛');
    } else if (action === 'add-record') openRecordFormModal(null);
    else if (action === 'view-record') openRecordDetailModal(actEl.dataset.recordId);
    else if (action === 'clear-filters') {
      ui.filterCat = 'all';
      ui.search = '';
      ui.year = 'all';
      render();
    } else if (action === 'import-json-trigger') {
      triggerJsonFileImport();
    } else if (action === 'load-sample') {
      commitState(createSampleState(), { pushCloud: false });
      showToast('已載入範例資料');
    }
  });

  mainEl.addEventListener('input', (e) => {
    if (e.target.id === 'records-search') {
      ui.search = e.target.value;
      updateRecordsListOnly();
    }
  });

  mainEl.addEventListener('change', (e) => {
    if (e.target.id === 'records-year') {
      ui.year = e.target.value;
      updateRecordsListOnly();
    } else if (e.target.id === 'records-sort') {
      ui.sort = e.target.value;
      updateRecordsListOnly();
    } else if (e.target.id === 'analytics-year') {
      ui.analyticsYear = e.target.value;
      render();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !modalEl.open && !pickerEl.open) {
      if (syncCfg) triggerCloudSync({ pushLocal: false, silent: true });
      else if (PUBLIC_LEDGER.gistId) refreshPublicData({ silent: true });
    }
  });
}

// ===== Boot =====
initIcons();
bindEvents();
render();
startPolling();
if (syncCfg) {
  triggerCloudSync({ pushLocal: false, silent: true });
} else if (PUBLIC_LEDGER.gistId || PUBLIC_LEDGER.fallbackUrl) {
  refreshPublicData({ silent: true });
}
