// Local persistence, car-journal/2 schema compatibility, conflict-free merge, JSON/CSV export

const STORAGE_KEY = 'car_journal_duo_state_v2';
const PROFILE_KEY = 'car_journal_duo_profile_v1';

export function genId(prefix = '') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return prefix ? `${prefix}_${crypto.randomUUID()}` : crypto.randomUUID();
  }
  const rnd = Math.random().toString(36).slice(2, 10);
  return `${prefix}${Date.now().toString(36)}_${rnd}`;
}

export function getUserProfile() {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.name === 'string' && parsed.name.trim()) {
        return { id: parsed.id || genId('u'), name: parsed.name.trim() };
      }
    }
  } catch { /* ignore */ }
  const profile = { id: genId('u'), name: '你' };
  saveUserProfile(profile);
  return profile;
}

export function saveUserProfile(profile) {
  const clean = {
    id: profile?.id || genId('u'),
    name: (profile?.name || '你').trim() || '你'
  };
  localStorage.setItem(PROFILE_KEY, JSON.stringify(clean));
  return clean;
}

export function getTodayMYT() {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kuala_Lumpur',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(new Date());
    const y = parts.find(p => p.type === 'year')?.value;
    const m = parts.find(p => p.type === 'month')?.value;
    const d = parts.find(p => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch { /* fallback */ }
  return new Date().toISOString().slice(0, 10);
}

export function formatDateSlash(isoDate) {
  if (!isoDate) return '—';
  return String(isoDate).slice(0, 10).replaceAll('-', '/');
}

export function formatMYT(isoTimestamp) {
  if (!isoTimestamp) return '';
  const dt = new Date(isoTimestamp);
  if (Number.isNaN(dt.getTime())) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kuala_Lumpur',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(dt);
    const get = (t) => parts.find(p => p.type === t)?.value || '';
    return `${get('year')}/${get('month')}/${get('day')} ${get('hour')}:${get('minute')}（馬來西亞時間）`;
  } catch {
    return dt.toLocaleString('zh-TW');
  }
}

export function formatRM(cents, { withPrefix = true } = {}) {
  const n = Number(cents || 0) / 100;
  const formatted = n.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  return withPrefix ? `RM ${formatted}` : formatted;
}

export function formatKm(km) {
  if (km === null || km === undefined || km === '') return '—';
  const num = Number(km);
  if (Number.isNaN(num)) return '—';
  return num.toLocaleString('en-US');
}

export function hasMaintenance(rec) {
  const hasMaintItems = Array.isArray(rec.items) && rec.items.length > 0;
  const hasMaintExtra = Boolean(rec.extra && rec.extra.trim());
  if (rec.maintenance === true) return true;
  if (rec.maintenance === false && !hasMaintItems && !hasMaintExtra) return false;
  if (hasMaintItems || hasMaintExtra) return true;
  return !hasDetailing(rec);
}

export function hasDetailing(rec) {
  const hasDetItems = Array.isArray(rec.detailItems) && rec.detailItems.length > 0;
  const hasDetExtra = Boolean(rec.detailExtra && rec.detailExtra.trim());
  return Boolean(rec.detailing || hasDetItems || hasDetExtra);
}

export function createEmptyState() {
  return {
    version: 1,
    book: {
      schema: 'car-journal/2',
      cars: [],
      records: [],
      active: ''
    },
    trash: []
  };
}

export function createSampleState() {
  const now = new Date().toISOString();
  const today = getTodayMYT();
  const [yr, mo] = today.split('-');
  const earlierDate = `${yr}-${mo}-02`;
  const user = getUserProfile().name;
  return {
    version: 2,
    book: {
      schema: 'car-journal/2',
      cars: [
        {
          id: 'car1',
          name: 'Honda City',
          year: 2024,
          plate: 'WXY 1234',
          image: '',
          dueDate: '',
          dueKm: 40000,
          _sync: { rev: 1, at: now, by: user, creator: user }
        }
      ],
      records: [
        {
          id: genId('rec'),
          car: 'car1',
          date: today,
          km: 35420,
          cents: 32000,
          shop: '原廠服務中心',
          note: '定期更換全合成機油與機油濾芯',
          items: ['更換機油', '更換機油濾芯'],
          extra: '',
          detailing: false,
          detailItems: [],
          detailExtra: '',
          _sync: { rev: 1, at: now, by: user, creator: user }
        },
        {
          id: genId('rec'),
          car: 'car1',
          date: earlierDate,
          km: 34980,
          cents: 4500,
          shop: 'EcoShine',
          note: '外觀泡沫洗車與內裝吸塵',
          items: [],
          extra: '',
          detailing: true,
          detailItems: ['洗車＋吸塵'],
          detailExtra: '',
          _sync: { rev: 1, at: now, by: user, creator: user }
        }
      ],
      active: 'car1'
    },
    trash: []
  };
}

function normalizeCar(raw, fallbackBy = '你') {
  const now = new Date().toISOString();
  return {
    id: String(raw.id || genId('car')),
    name: String(raw.name || '未命名車輛').trim(),
    year: raw.year !== '' && raw.year !== null && raw.year !== undefined ? Number(raw.year) : '',
    plate: String(raw.plate || '').trim(),
    image: typeof raw.image === 'string' ? raw.image : '',
    dueDate: typeof raw.dueDate === 'string' ? raw.dueDate : '',
    dueKm: raw.dueKm !== '' && raw.dueKm !== null && raw.dueKm !== undefined ? Number(raw.dueKm) : null,
    _sync: {
      rev: Number(raw._sync?.rev || 1),
      at: raw._sync?.at || now,
      by: raw._sync?.by || fallbackBy,
      creator: raw._sync?.creator || raw._sync?.by || fallbackBy
    }
  };
}

function normalizeRecord(raw, fallbackBy = '你') {
  const now = new Date().toISOString();
  let cents = 0;
  if (typeof raw.cents === 'number' && !Number.isNaN(raw.cents)) {
    cents = Math.round(raw.cents);
  } else if (raw.cost !== undefined && raw.cost !== null && raw.cost !== '') {
    cents = Math.round(Number(raw.cost) * 100) || 0;
  } else if (raw.amount !== undefined && raw.amount !== null && raw.amount !== '') {
    cents = Math.round(Number(raw.amount) * 100) || 0;
  }

  const items = Array.isArray(raw.items) ? raw.items.map(String).filter(Boolean) : [];
  const detailItems = Array.isArray(raw.detailItems) ? raw.detailItems.map(String).filter(Boolean) : [];
  const extra = typeof raw.extra === 'string' ? raw.extra : '';
  const detailExtra = typeof raw.detailExtra === 'string' ? raw.detailExtra : '';
  const detailing = Boolean(raw.detailing || detailItems.length > 0 || detailExtra.trim());

  return {
    id: String(raw.id || genId('rec')),
    car: String(raw.car || ''),
    date: String(raw.date || getTodayMYT()).slice(0, 10),
    km: raw.km !== '' && raw.km !== null && raw.km !== undefined ? Number(raw.km) : 0,
    cents,
    shop: String(raw.shop || '').trim(),
    note: String(raw.note || '').trim(),
    items,
    extra,
    detailing,
    detailItems,
    detailExtra,
    _sync: {
      rev: Number(raw._sync?.rev || 1),
      at: raw._sync?.at || now,
      by: raw._sync?.by || fallbackBy,
      creator: raw._sync?.creator || raw._sync?.by || fallbackBy
    }
  };
}

function normalizeTrashEntry(raw, fallbackBy = '你') {
  const recordObj = raw.record ? raw.record : raw;
  return {
    id: String(recordObj.id || raw.id || genId('tr')),
    deletedAt: raw.deletedAt || raw.at || new Date().toISOString(),
    deletedBy: raw.deletedBy || raw.by || fallbackBy,
    carName: raw.carName || '',
    record: normalizeRecord(recordObj, fallbackBy)
  };
}

export function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return createEmptyState();
  const bookSrc = raw.book && typeof raw.book === 'object' ? raw.book : raw;
  const fallbackBy = raw.user?.name || getUserProfile().name;

  const cars = Array.isArray(bookSrc.cars) ? bookSrc.cars.map(c => normalizeCar(c, fallbackBy)) : [];
  const records = Array.isArray(bookSrc.records) ? bookSrc.records.map(r => normalizeRecord(r, fallbackBy)) : [];
  const rawTrash = Array.isArray(raw.trash) ? raw.trash : (Array.isArray(bookSrc.trash) ? bookSrc.trash : []);
  const trash = rawTrash.map(t => normalizeTrashEntry(t, fallbackBy));

  let active = typeof bookSrc.active === 'string' ? bookSrc.active : '';
  if (cars.length > 0 && !cars.some(c => c.id === active)) {
    active = cars[0].id;
  }

  return {
    version: Number(raw.version || 1),
    book: {
      schema: 'car-journal/2',
      cars,
      records,
      active
    },
    trash
  };
}

export function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createEmptyState();
    return normalizeState(JSON.parse(raw));
  } catch {
    return createEmptyState();
  }
}

export function saveState(state) {
  const normalized = normalizeState(state);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
  return normalized;
}

function compareSync(a, b) {
  const revA = Number(a?._sync?.rev || 0);
  const revB = Number(b?._sync?.rev || 0);
  if (revA !== revB) return revA - revB;
  const tA = new Date(a?._sync?.at || 0).getTime() || 0;
  const tB = new Date(b?._sync?.at || 0).getTime() || 0;
  return tA - tB;
}

/**
 * Conflict-free merge between local and remote car-journal/2 states.
 * Preserves records added simultaneously by 2 people and respects newer rev / trash tombstones.
 */
export function mergeStates(localRaw, remoteRaw) {
  const local = normalizeState(localRaw);
  const remote = normalizeState(remoteRaw);

  // Merge cars by id
  const carMap = new Map();
  for (const c of remote.book.cars) carMap.set(c.id, c);
  for (const c of local.book.cars) {
    const prev = carMap.get(c.id);
    if (!prev || compareSync(c, prev) >= 0) {
      carMap.set(c.id, c);
    }
  }

  // Merge trash by record.id
  const trashMap = new Map();
  for (const t of [...remote.trash, ...local.trash]) {
    const key = t.record.id;
    const prev = trashMap.get(key);
    const tTime = new Date(t.deletedAt || 0).getTime() || 0;
    const pTime = prev ? (new Date(prev.deletedAt || 0).getTime() || 0) : -1;
    if (!prev || tTime >= pTime) {
      trashMap.set(key, t);
    }
  }

  // Merge active records by id
  const recMap = new Map();
  for (const r of remote.book.records) recMap.set(r.id, r);
  for (const r of local.book.records) {
    const prev = recMap.get(r.id);
    if (!prev || compareSync(r, prev) >= 0) {
      recMap.set(r.id, r);
    }
  }

  // Resolve record vs trash tombstone by timestamp/rev
  for (const [recId, trashEntry] of Array.from(trashMap.entries())) {
    const activeRec = recMap.get(recId);
    if (!activeRec) continue;
    const delTime = new Date(trashEntry.deletedAt || 0).getTime() || 0;
    const recTime = new Date(activeRec._sync?.at || 0).getTime() || 0;
    if (delTime >= recTime) {
      // Deletion is newer -> keep in trash, remove from active
      recMap.delete(recId);
    } else {
      // Record was restored/edited after deletion -> keep active, remove from trash
      trashMap.delete(recId);
    }
  }

  const cars = Array.from(carMap.values());
  const records = Array.from(recMap.values());
  const trash = Array.from(trashMap.values())
    .sort((a, b) => new Date(b.deletedAt).getTime() - new Date(a.deletedAt).getTime());

  let active = local.book.active || remote.book.active;
  if (cars.length > 0 && !cars.some(c => c.id === active)) {
    active = cars[0].id;
  }

  return {
    version: Math.max(local.version, remote.version) + 1,
    book: {
      schema: 'car-journal/2',
      cars,
      records,
      active
    },
    trash
  };
}

export function exportJsonBackup(state) {
  const payload = normalizeState(state);
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
  const dateTag = getTodayMYT().replaceAll('-', '');
  triggerDownload(blob, `car-journal-backup-${dateTag}.json`);
}

function csvCell(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

export function exportCsv(state) {
  const normalized = normalizeState(state);
  const carById = new Map(normalized.book.cars.map(c => [c.id, c]));
  const headers = [
    '日期',
    '車輛',
    '車牌',
    '服務類別',
    '維修保養項目',
    '其他保養項目',
    '汽車美容項目',
    '其他美容項目',
    '商家',
    '里程 (km)',
    '費用 (RM)',
    '備註',
    '登記人',
    '最後更新'
  ];

  const sorted = [...normalized.book.records].sort((a, b) => b.date.localeCompare(a.date));
  const rows = [headers.map(csvCell).join(',')];

  for (const r of sorted) {
    const car = carById.get(r.car);
    const cats = [];
    if (hasMaintenance(r)) cats.push('維修保養');
    if (hasDetailing(r)) cats.push('汽車美容');

    rows.push([
      r.date,
      car?.name || '',
      car?.plate || '',
      cats.join(' / '),
      (r.items || []).join('、'),
      r.extra || '',
      (r.detailItems || []).join('、'),
      r.detailExtra || '',
      r.shop || '',
      r.km ?? '',
      formatRM(r.cents, { withPrefix: false }),
      r.note || '',
      r._sync?.creator || '',
      formatMYT(r._sync?.at)
    ].map(csvCell).join(','));
  }

  // UTF-8 BOM for Excel Traditional Chinese compatibility
  const blob = new Blob(['\uFEFF' + rows.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const dateTag = getTodayMYT().replaceAll('-', '');
  triggerDownload(blob, `car-journal-records-${dateTag}.csv`);
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Resize and compress uploaded vehicle image to stay lightweight for localStorage & Gist sync.
 */
export function compressImageFile(file, maxWidth = 860, quality = 0.8) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('讀取圖片失敗'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('無法解析圖片格式'));
      img.onload = () => {
        const scale = img.width > maxWidth ? maxWidth / img.width : 1;
        const w = Math.round(img.width * scale);
        const h = Math.round(img.height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const out = canvas.toDataURL('image/webp', quality);
        if (out.startsWith('data:image/webp')) {
          resolve(out);
        } else {
          resolve(canvas.toDataURL('image/jpeg', quality));
        }
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}
