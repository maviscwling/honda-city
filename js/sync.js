// Optional GitHub Gist Duo Sync (serverless 2-person cloud sync for GitHub Pages)
import { mergeStates, normalizeState } from './storage.js';

const SYNC_CFG_KEY = 'car_journal_duo_gist_cfg_v1';
const GIST_FILENAME = 'car-journal-data.json';

export function loadSyncConfig() {
  try {
    const raw = localStorage.getItem(SYNC_CFG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.token || !parsed.gistId) return null;
    return {
      token: String(parsed.token).trim(),
      gistId: String(parsed.gistId).trim(),
      lastUpdatedAt: parsed.lastUpdatedAt || '',
      lastSyncedAt: parsed.lastSyncedAt || ''
    };
  } catch {
    return null;
  }
}

export function saveSyncConfig(cfg) {
  const clean = {
    token: String(cfg.token || '').trim(),
    gistId: String(cfg.gistId || '').trim(),
    lastUpdatedAt: cfg.lastUpdatedAt || '',
    lastSyncedAt: cfg.lastSyncedAt || new Date().toISOString()
  };
  localStorage.setItem(SYNC_CFG_KEY, JSON.stringify(clean));
  return clean;
}

export function clearSyncConfig() {
  localStorage.removeItem(SYNC_CFG_KEY);
}

function buildHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json'
  };
}

async function parseGitHubError(res) {
  if (res.status === 401) return 'GitHub Token 無效或已過期，請重新確認。';
  if (res.status === 403) return '權限不足，請確認 Token 已勾選 gist 讀寫權限。';
  if (res.status === 404) return '找不到指定的 Gist ID，請檢查是否貼錯或無權限存取。';
  try {
    const data = await res.json();
    if (data?.message) return `GitHub API 錯誤：${data.message}`;
  } catch { /* ignore */ }
  return `同步請求失敗（HTTP ${res.status}）`;
}

export async function createSecretGist(token, state) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) throw new Error('請先輸入 GitHub Personal Access Token。');

  const payload = normalizeState(state);
  const res = await fetch('https://api.github.com/gists', {
    method: 'POST',
    headers: buildHeaders(cleanToken),
    body: JSON.stringify({
      description: '小白進廠維修紀錄 · 共用帳本資料（car-journal/2）',
      public: false,
      files: {
        [GIST_FILENAME]: {
          content: JSON.stringify(payload, null, 2)
        }
      }
    })
  });

  if (!res.ok) {
    throw new Error(await parseGitHubError(res));
  }

  const data = await res.json();
  return {
    gistId: data.id,
    updatedAt: data.updated_at,
    htmlUrl: data.html_url
  };
}

export async function fetchGist(token, gistId) {
  const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
    method: 'GET',
    headers: buildHeaders(token),
    cache: 'no-store'
  });

  if (!res.ok) {
    throw new Error(await parseGitHubError(res));
  }

  const data = await res.json();
  const fileObj = data.files?.[GIST_FILENAME] || Object.values(data.files || {})[0];
  if (!fileObj) {
    throw new Error('這個 Gist 裡找不到帳本資料檔。');
  }

  let content = fileObj.content || '';
  if (fileObj.truncated && fileObj.raw_url) {
    const rawRes = await fetch(fileObj.raw_url, { cache: 'no-store' });
    if (!rawRes.ok) throw new Error('讀取大型 Gist 檔案失敗。');
    content = await rawRes.text();
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error('雲端 Gist 內的 JSON 格式無法解析。');
  }

  return {
    state: normalizeState(parsed),
    updatedAt: data.updated_at || ''
  };
}

export async function updateGist(token, gistId, state) {
  const payload = normalizeState(state);
  const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
    method: 'PATCH',
    headers: buildHeaders(token),
    body: JSON.stringify({
      files: {
        [GIST_FILENAME]: {
          content: JSON.stringify(payload, null, 2)
        }
      }
    })
  });

  if (!res.ok) {
    throw new Error(await parseGitHubError(res));
  }

  const data = await res.json();
  return {
    updatedAt: data.updated_at || new Date().toISOString()
  };
}

/**
 * Full bidirectional sync:
 * 1. Fetch remote Gist
 * 2. If pushLocal is true or local differs from remote, merge local + remote and push back
 */
export async function syncWithGist(localState, cfg, { pushLocal = false } = {}) {
  const remote = await fetchGist(cfg.token, cfg.gistId);
  const localNorm = normalizeState(localState);

  const localDigest = JSON.stringify({ book: localNorm.book, trash: localNorm.trash });
  const remoteDigest = JSON.stringify({ book: remote.state.book, trash: remote.state.trash });

  if (localDigest === remoteDigest) {
    const updatedCfg = saveSyncConfig({
      ...cfg,
      lastUpdatedAt: remote.updatedAt,
      lastSyncedAt: new Date().toISOString()
    });
    return { state: remote.state, cfg: updatedCfg, changed: false };
  }

  const merged = mergeStates(localNorm, remote.state);
  const mergedDigest = JSON.stringify({ book: merged.book, trash: merged.trash });

  let finalUpdatedAt = remote.updatedAt;
  if (pushLocal || mergedDigest !== remoteDigest) {
    const res = await updateGist(cfg.token, cfg.gistId, merged);
    finalUpdatedAt = res.updatedAt;
  }

  const updatedCfg = saveSyncConfig({
    ...cfg,
    lastUpdatedAt: finalUpdatedAt,
    lastSyncedAt: new Date().toISOString()
  });

  return { state: merged, cfg: updatedCfg, changed: mergedDigest !== localDigest };
}
