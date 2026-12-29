// Public Gist reader + Authenticated GitHub Gist Duo Sync
import { mergeStates, normalizeState } from './storage.js';
import { PUBLIC_LEDGER } from './config.js';

const SYNC_CFG_KEY = 'car_journal_duo_gist_cfg_v1';
const GIST_FILENAME = PUBLIC_LEDGER.filename || 'car-journal-data.json';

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
    gistId: String(cfg.gistId || PUBLIC_LEDGER.gistId || '').trim(),
    lastUpdatedAt: cfg.lastUpdatedAt || '',
    lastSyncedAt: cfg.lastSyncedAt || new Date().toISOString()
  };
  localStorage.setItem(SYNC_CFG_KEY, JSON.stringify(clean));
  return clean;
}

export function clearSyncConfig() {
  localStorage.removeItem(SYNC_CFG_KEY);
}

function buildHeaders(token, { hasBody = false } = {}) {
  const headers = {
    Accept: 'application/vnd.github+json'
  };
  if (hasBody) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function parseGitHubError(res) {
  let detail = '';
  try {
    const data = await res.json();
    if (data?.message) detail = data.message;
  } catch { /* ignore */ }
  if (res.status === 401) return `GitHub Token 無效或已過期（HTTP 401${detail ? `: ${detail}` : ''}）。`;
  if (res.status === 403) return `權限不足，請確認 Token 為 Classic Token 且已勾選 gist 權限（HTTP 403${detail ? `: ${detail}` : ''}）。`;
  if (res.status === 404) return `找不到該 Gist 或此 Token 無權限修改（請確認是用帳號 ${PUBLIC_LEDGER.owner} 產生且有勾選 gist 權限，HTTP 404）。`;
  return `同步請求失敗（HTTP ${res.status}${detail ? `: ${detail}` : ''}）`;
}

/**
 * Verify that the token is valid, belongs to the Gist owner, and has gist write scope.
 */
export async function verifyEditorToken(token, gistId) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) throw new Error('請先輸入 GitHub Personal Access Token。');

  const userRes = await fetch('https://api.github.com/user', {
    method: 'GET',
    headers: buildHeaders(cleanToken),
    cache: 'no-store'
  });
  if (!userRes.ok) {
    throw new Error(await parseGitHubError(userRes));
  }
  const userData = await userRes.json();
  const login = userData?.login || '';
  const scopesHeader = userRes.headers.get('X-OAuth-Scopes');
  if (scopesHeader !== null) {
    const scopes = scopesHeader.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    if (!scopes.includes('gist')) {
      throw new Error(`此 Token（@${login}）未勾選 gist 權限！請至 GitHub 重新產生 Classic Token 並務必勾選「gist」。`);
    }
  }

  // Verify gist exists and check ownership
  const gistRes = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
    method: 'GET',
    headers: buildHeaders(cleanToken),
    cache: 'no-store'
  });
  if (!gistRes.ok) {
    throw new Error(await parseGitHubError(gistRes));
  }
  const gistData = await gistRes.json();
  const gistOwner = gistData?.owner?.login || '';
  if (gistOwner && login && gistOwner.toLowerCase() !== login.toLowerCase()) {
    throw new Error(`此 Token 屬於 GitHub 帳號 @${login}，但公開帳本屬於 @${gistOwner}，因此無法寫入修改。請使用 @${gistOwner} 帳號產生 Token。`);
  }

  return { login, gistOwner };
}

/**
 * Unauthenticated read for all public visitors.
 * Order:
 *  1) GitHub Gist API (freshest immediately after owner edits)
 *  2) Gist raw URL (no API rate limit)
 *  3) Local bundled ./data.json fallback
 */
export async function fetchPublicLedger() {
  const { owner, gistId, filename, fallbackUrl } = PUBLIC_LEDGER;

  if (gistId) {
    // 1. Fresh GitHub API
    try {
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
        method: 'GET',
        headers: { Accept: 'application/vnd.github+json' },
        cache: 'no-store'
      });
      if (res.ok) {
        const data = await res.json();
        const fileObj = data.files?.[filename] || Object.values(data.files || {})[0];
        if (fileObj) {
          let text = fileObj.content || '';
          if (fileObj.truncated && fileObj.raw_url) {
            const rawRes = await fetch(fileObj.raw_url, { cache: 'no-store' });
            if (rawRes.ok) text = await rawRes.text();
          }
          return {
            state: normalizeState(JSON.parse(text)),
            updatedAt: data.updated_at || '',
            source: 'gist-api'
          };
        }
      }
    } catch { /* fall through */ }

    // 2. Raw Gist URL fallback (no rate limit)
    if (owner) {
      try {
        const rawUrl = `https://gist.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(gistId)}/raw/${encodeURIComponent(filename)}?t=${Date.now()}`;
        const rawRes = await fetch(rawUrl, { cache: 'no-store' });
        if (rawRes.ok) {
          const parsed = await rawRes.json();
          return {
            state: normalizeState(parsed),
            updatedAt: '',
            source: 'gist-raw'
          };
        }
      } catch { /* fall through */ }
    }
  }

  // 3. Static bundled fallback ./data.json
  if (fallbackUrl) {
    const res = await fetch(`${fallbackUrl}?t=${Date.now()}`, { cache: 'no-store' });
    if (res.ok) {
      const parsed = await res.json();
      return {
        state: normalizeState(parsed),
        updatedAt: '',
        source: 'static-fallback'
      };
    }
  }

  throw new Error('無法載入公開帳本資料，請稍後再試。');
}

export async function createSecretGist(token, state, { isPublic = false } = {}) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) throw new Error('請先輸入 GitHub Personal Access Token。');

  const payload = normalizeState(state);
  const res = await fetch('https://api.github.com/gists', {
    method: 'POST',
    headers: buildHeaders(cleanToken, { hasBody: true }),
    body: JSON.stringify({
      description: '小白進廠維修紀錄 · 共用帳本資料（car-journal/2）',
      public: Boolean(isPublic),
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
    headers: buildHeaders(token, { hasBody: true }),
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
 * Full bidirectional sync for authenticated editor:
 * 1. Fetch remote Gist
 * 2. If pushLocal is true or local differs from remote, merge local + remote (or force overwrite on import) and push back
 */
export async function syncWithGist(localState, cfg, { pushLocal = false, forceOverwrite = false } = {}) {
  const remote = await fetchGist(cfg.token, cfg.gistId);
  const localNorm = normalizeState(localState);

  if (forceOverwrite) {
    const res = await updateGist(cfg.token, cfg.gistId, localNorm);
    const updatedCfg = saveSyncConfig({
      ...cfg,
      lastUpdatedAt: res.updatedAt,
      lastSyncedAt: new Date().toISOString()
    });
    return { state: localNorm, cfg: updatedCfg, changed: false };
  }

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
