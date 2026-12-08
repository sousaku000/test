/*
 * シナリオプレイヤー共通処理
 * IndexedDBの画像保存・復元（PC版／スマホ版共通）
 * 外部ライブラリ・外部通信は使用しません。
 */
(function (global) {
  "use strict";

  const SCENARIO_IMAGE_DB_NAME = "scenario_player_images_v1";
  const SCENARIO_IMAGE_DB_VERSION = 1;
  const SCENARIO_IMAGE_STORE_NAME = "scenarioImages";
  let scenarioImageDBPromise = null;

function openScenarioImageDB() {/*
 * シナリオプレイヤー共通処理
 * IndexedDBの画像保存・復元（PC版／スマホ版共通）
 * 外部ライブラリ・外部通信は使用しません。
 */
(function (global) {
  "use strict";

  const SCENARIO_IMAGE_DB_NAME = "scenario_player_images_v1";
  const SCENARIO_IMAGE_DB_VERSION = 1;
  const SCENARIO_IMAGE_STORE_NAME = "scenarioImages";
  let scenarioImageDBPromise = null;

function openScenarioImageDB() {
  if (!window.indexedDB) return Promise.reject(new Error("このブラウザではIndexedDBを利用できません。"));
  if (scenarioImageDBPromise) return scenarioImageDBPromise;
  scenarioImageDBPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(SCENARIO_IMAGE_DB_NAME, SCENARIO_IMAGE_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SCENARIO_IMAGE_STORE_NAME)) {
        db.createObjectStore(SCENARIO_IMAGE_STORE_NAME, { keyPath: "workspaceId" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { scenarioImageDBPromise = null; reject(request.error || new Error("IndexedDBを開けませんでした。")); };
    request.onblocked = () => { scenarioImageDBPromise = null; reject(new Error("IndexedDBが別の処理によってブロックされています。")); };
  });
  return scenarioImageDBPromise;
}

function collectScenarioImagesForStorage(scenarioObj) {
  const source = JSON.parse(JSON.stringify(scenarioObj || {}));
  const images = {};
  function walk(value, path) {
    if (!value || typeof value !== "object") return;
    Object.keys(value).forEach(key => {
      const child = value[key];
      const childPath = path.concat(String(key));
      if (typeof child === "string" && /^data:image\//i.test(child)) {
        images[JSON.stringify(childPath)] = child;
        value[key] = "";
      } else if (child && typeof child === "object") {
        walk(child, childPath);
      }
    });
  }
  walk(source, []);
  return { scenario: source, images };
}

function restoreScenarioImagesFromMap(scenarioObj, images) {
  const restored = JSON.parse(JSON.stringify(scenarioObj || {}));
  Object.entries(images || {}).forEach(([encodedPath, dataUrl]) => {
    try {
      const path = JSON.parse(encodedPath);
      if (!Array.isArray(path) || !path.length) return;
      let target = restored;
      for (let i = 0; i < path.length - 1; i++) {
        if (!target || typeof target !== "object") return;
        target = target[path[i]];
      }
      if (target && typeof target === "object") target[path[path.length - 1]] = dataUrl;
    } catch (e) {}
  });
  return restored;
}

// 同一ワークスペースの画像レコードは、読み取りから更新までを1つのreadwriteトランザクションで行う。
// シナリオ画像と補助画像の保存が同時に走っても、互いの更新を上書きしない。
async function updateScenarioImageRecord(workspaceId, updateRecord) {
  const id = String(workspaceId || "default");
  const db = await openScenarioImageDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SCENARIO_IMAGE_STORE_NAME, "readwrite");
    const store = tx.objectStore(SCENARIO_IMAGE_STORE_NAME);
    const request = store.get(id);
    let updateError = null;
    request.onsuccess = () => {
      try {
        const existing = request.result || null;
        const nextRecord = updateRecord(existing) || {};
        store.put({ ...nextRecord, workspaceId: id, savedAt: Date.now() });
      } catch (err) {
        updateError = err;
        try { tx.abort(); } catch (abortError) {}
      }
    };
    request.onerror = () => {
      updateError = request.error || new Error("画像データを読み込めませんでした。");
      try { tx.abort(); } catch (abortError) {}
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(updateError || tx.error || new Error("画像データを保存できませんでした。"));
    tx.onabort = () => reject(updateError || tx.error || new Error("画像データの保存が中断されました。"));
  });
}

async function saveScenarioImagesToIndexedDB(scenarioObj) {
  const workspaceId = String((scenarioObj && scenarioObj.workspaceId) || "default");
  const packed = collectScenarioImagesForStorage(scenarioObj);
  const hasNewImages = Object.keys(packed.images).length > 0;
  try {
    await updateScenarioImageRecord(workspaceId, existing => ({
      ...(existing || {}),
      // 画像なしJSON・画像なし下書きでは、同じworkspaceIdの既存画像を消さない。
      images: hasNewImages ? packed.images : ((existing && existing.images) || {}),
      auxiliaryImages: (existing && existing.auxiliaryImages) || {}
    }));
  } catch (err) {
    if (Object.keys(packed.images).length === 0) return packed.scenario;
    throw err;
  }
  return packed.scenario;
}

async function loadScenarioImagesFromIndexedDB(workspaceId) {
  const db = await openScenarioImageDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SCENARIO_IMAGE_STORE_NAME, "readonly");
    const request = tx.objectStore(SCENARIO_IMAGE_STORE_NAME).get(String(workspaceId || "default"));
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error("画像データを読み込めませんでした。"));
  });
}

async function deleteScenarioImagesFromIndexedDB(workspaceId) {
  if (!workspaceId) return;
  const db = await openScenarioImageDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(SCENARIO_IMAGE_STORE_NAME, "readwrite");
    tx.objectStore(SCENARIO_IMAGE_STORE_NAME).delete(String(workspaceId));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("旧画像データを削除できませんでした。"));
    tx.onabort = () => reject(tx.error || new Error("旧画像データの削除が中断されました。"));
  });
}


// キャラクター等の補助画像管理を、PC版・スマホ版で共通利用する。
// 画面固有の状態反映だけは onRestore コールバックで各HTMLに委ねる。
const AUX_IMAGE_STORAGE_KEYS = [
  "async_rp_chara_v1",
  "async_rp_saved_charas_v1",
  "async_rp_other_charas_v1",
  "async_rp_personal_events_v1"
];

function createAuxiliaryImageManager(options) {
  const getWorkspaceId = options.getWorkspaceId;
  const getWorkspaceStorageKey = options.getWorkspaceStorageKey;
  const getWorkspaceStorageKeyForId = options.getWorkspaceStorageKeyForId;
  const safeSetItem = options.safeStorageSetItem;
  const onRestore = options.onRestore;
  let saveQueue = Promise.resolve();

  async function savePayload(workspaceId, storageKey, value) {
    const id = String(workspaceId || "default");
    const packed = collectScenarioImagesForStorage(value);
    await updateScenarioImageRecord(id, existing => {
      const auxiliaryImages = { ...((existing && existing.auxiliaryImages) || {}) };
      auxiliaryImages[storageKey] = packed.images;
      return {
        ...(existing || {}),
        images: (existing && existing.images) || {},
        auxiliaryImages
      };
    });
    // 保存開始時に確定したworkspaceIdを使い、処理中の切替による保存先変更を防ぐ。
    const localKey = getWorkspaceStorageKeyForId(storageKey, id);
    if (!safeSetItem(localKey, JSON.stringify(packed.scenario))) {
      throw new Error("画像を除いたデータを保存できませんでした。");
    }
  }

  function queueSave(storageKey, value) {
    const snapshot = JSON.parse(JSON.stringify(value));
    const workspaceId = String(getWorkspaceId() || "default");
    saveQueue = saveQueue.catch(() => false).then(() =>
      savePayload(workspaceId, storageKey, snapshot)
    ).catch(err => {
      console.warn("キャラクター等の画像保存に失敗しました。元データを保持します。", err);
      // IndexedDB保存に失敗した場合は、画像入りデータをlocalStorageへ残す。
      safeSetItem(getWorkspaceStorageKeyForId(storageKey, workspaceId), JSON.stringify(snapshot));
      return false;
    });
    return true;
  }

  async function migrateAndRestore() {
    const workspaceId = String(getWorkspaceId() || "default");
    // 既存実装との動作互換のため、移行前のレコード確認を維持する。
    const record = await loadScenarioImagesFromIndexedDB(workspaceId).catch(() => null);
    const aux = (record && record.auxiliaryImages) || {};
    for (const storageKey of AUX_IMAGE_STORAGE_KEYS) {
      const scopedKey = getWorkspaceStorageKey(storageKey);
      let raw = localStorage.getItem(scopedKey);
      let fromLegacyGlobal = false;
      if (!raw) {
        raw = localStorage.getItem(storageKey);
        fromLegacyGlobal = !!raw;
      }
      if (!raw) continue;
      let parsed;
      try { parsed = JSON.parse(raw); } catch (e) { continue; }
      const packed = collectScenarioImagesForStorage(parsed);
      const hasLegacyImages = Object.keys(packed.images).length > 0;
      if (hasLegacyImages) {
        // 既存のIndexedDB画像に不足分だけを加え、保存成功後にlocalStorageを整理する。
        await updateScenarioImageRecord(workspaceId, latest => {
          const merged = { ...(((latest && latest.auxiliaryImages) || {})[storageKey] || {}), ...packed.images };
          const nextAux = { ...((latest && latest.auxiliaryImages) || {}), [storageKey]: merged };
          return {
            ...(latest || {}),
            images: (latest && latest.images) || {},
            auxiliaryImages: nextAux
          };
        });
        if (!safeSetItem(scopedKey, JSON.stringify(packed.scenario))) {
          throw new Error("移行後データの保存に失敗しました。");
        }
        if (fromLegacyGlobal) { try { localStorage.removeItem(storageKey); } catch (e) {} }
      }
      const storedMap = ((await loadScenarioImagesFromIndexedDB(workspaceId).catch(() => null)) || {}).auxiliaryImages || {};
      if (storedMap[storageKey]) {
        const restored = restoreScenarioImagesFromMap(parsed, storedMap[storageKey]);
        if (typeof onRestore === "function") onRestore(storageKey, restored);
      }
    }
  }

  return { queueSave, migrateAndRestore };
}

  // 既存HTMLから同じ関数名で呼び出せるよう公開する。
  global.SCENARIO_IMAGE_DB_NAME = SCENARIO_IMAGE_DB_NAME;
  global.SCENARIO_IMAGE_DB_VERSION = SCENARIO_IMAGE_DB_VERSION;
  global.SCENARIO_IMAGE_STORE_NAME = SCENARIO_IMAGE_STORE_NAME;
  global.openScenarioImageDB = openScenarioImageDB;
  global.collectScenarioImagesForStorage = collectScenarioImagesForStorage;
  global.restoreScenarioImagesFromMap = restoreScenarioImagesFromMap;
  global.updateScenarioImageRecord = updateScenarioImageRecord;
  global.saveScenarioImagesToIndexedDB = saveScenarioImagesToIndexedDB;
  global.loadScenarioImagesFromIndexedDB = loadScenarioImagesFromIndexedDB;
  global.deleteScenarioImagesFromIndexedDB = deleteScenarioImagesFromIndexedDB;
  global.createAuxiliaryImageManager = createAuxiliaryImageManager;
})(window);

  if (!window.indexedDB) return Promise.reject(new Error("このブラウザではIndexedDBを利用できません。"));
  if (scenarioImageDBPromise) return scenarioImageDBPromise;
  scenarioImageDBPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(SCENARIO_IMAGE_DB_NAME, SCENARIO_IMAGE_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SCENARIO_IMAGE_STORE_NAME)) {
        db.createObjectStore(SCENARIO_IMAGE_STORE_NAME, { keyPath: "workspaceId" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { scenarioImageDBPromise = null; reject(request.error || new Error("IndexedDBを開けませんでした。")); };
    request.onblocked = () => { scenarioImageDBPromise = null; reject(new Error("IndexedDBが別の処理によってブロックされています。")); };
  });
  return scenarioImageDBPromise;
}

function collectScenarioImagesForStorage(scenarioObj) {
  const source = JSON.parse(JSON.stringify(scenarioObj || {}));
  const images = {};
  function walk(value, path) {
    if (!value || typeof value !== "object") return;
    Object.keys(value).forEach(key => {
      const child = value[key];
      const childPath = path.concat(String(key));
      if (typeof child === "string" && /^data:image\//i.test(child)) {
        images[JSON.stringify(childPath)] = child;
        value[key] = "";
      } else if (child && typeof child === "object") {
        walk(child, childPath);
      }
    });
  }
  walk(source, []);
  return { scenario: source, images };
}

function restoreScenarioImagesFromMap(scenarioObj, images) {
  const restored = JSON.parse(JSON.stringify(scenarioObj || {}));
  Object.entries(images || {}).forEach(([encodedPath, dataUrl]) => {
    try {
      const path = JSON.parse(encodedPath);
      if (!Array.isArray(path) || !path.length) return;
      let target = restored;
      for (let i = 0; i < path.length - 1; i++) {
        if (!target || typeof target !== "object") return;
        target = target[path[i]];
      }
      if (target && typeof target === "object") target[path[path.length - 1]] = dataUrl;
    } catch (e) {}
  });
  return restored;
}

// 同一ワークスペースの画像レコードは、読み取りから更新までを1つのreadwriteトランザクションで行う。
// シナリオ画像と補助画像の保存が同時に走っても、互いの更新を上書きしない。
async function updateScenarioImageRecord(workspaceId, updateRecord) {
  const id = String(workspaceId || "default");
  const db = await openScenarioImageDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SCENARIO_IMAGE_STORE_NAME, "readwrite");
    const store = tx.objectStore(SCENARIO_IMAGE_STORE_NAME);
    const request = store.get(id);
    let updateError = null;
    request.onsuccess = () => {
      try {
        const existing = request.result || null;
        const nextRecord = updateRecord(existing) || {};
        store.put({ ...nextRecord, workspaceId: id, savedAt: Date.now() });
      } catch (err) {
        updateError = err;
        try { tx.abort(); } catch (abortError) {}
      }
    };
    request.onerror = () => {
      updateError = request.error || new Error("画像データを読み込めませんでした。");
      try { tx.abort(); } catch (abortError) {}
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(updateError || tx.error || new Error("画像データを保存できませんでした。"));
    tx.onabort = () => reject(updateError || tx.error || new Error("画像データの保存が中断されました。"));
  });
}

async function saveScenarioImagesToIndexedDB(scenarioObj) {
  const workspaceId = String((scenarioObj && scenarioObj.workspaceId) || "default");
  const packed = collectScenarioImagesForStorage(scenarioObj);
  const hasNewImages = Object.keys(packed.images).length > 0;
  try {
    await updateScenarioImageRecord(workspaceId, existing => ({
      ...(existing || {}),
      // 画像なしJSON・画像なし下書きでは、同じworkspaceIdの既存画像を消さない。
      images: hasNewImages ? packed.images : ((existing && existing.images) || {}),
      auxiliaryImages: (existing && existing.auxiliaryImages) || {}
    }));
  } catch (err) {
    if (Object.keys(packed.images).length === 0) return packed.scenario;
    throw err;
  }
  return packed.scenario;
}

async function loadScenarioImagesFromIndexedDB(workspaceId) {
  const db = await openScenarioImageDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SCENARIO_IMAGE_STORE_NAME, "readonly");
    const request = tx.objectStore(SCENARIO_IMAGE_STORE_NAME).get(String(workspaceId || "default"));
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error("画像データを読み込めませんでした。"));
  });
}

async function deleteScenarioImagesFromIndexedDB(workspaceId) {
  if (!workspaceId) return;
  const db = await openScenarioImageDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(SCENARIO_IMAGE_STORE_NAME, "readwrite");
    tx.objectStore(SCENARIO_IMAGE_STORE_NAME).delete(String(workspaceId));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("旧画像データを削除できませんでした。"));
    tx.onabort = () => reject(tx.error || new Error("旧画像データの削除が中断されました。"));
  });
}


// キャラクター等の補助画像管理を、PC版・スマホ版で共通利用する。
// 画面固有の状態反映だけは onRestore コールバックで各HTMLに委ねる。
const AUX_IMAGE_STORAGE_KEYS = [
  "async_rp_chara_v1",
  "async_rp_saved_charas_v1",
  "async_rp_other_charas_v1",
  "async_rp_personal_events_v1"
];

function createAuxiliaryImageManager(options) {
  const getWorkspaceId = options.getWorkspaceId;
  const getWorkspaceStorageKey = options.getWorkspaceStorageKey;
  const getWorkspaceStorageKeyForId = options.getWorkspaceStorageKeyForId;
  const safeSetItem = options.safeStorageSetItem;
  const onRestore = options.onRestore;
  let saveQueue = Promise.resolve();

  async function savePayload(workspaceId, storageKey, value) {
    const id = String(workspaceId || "default");
    const packed = collectScenarioImagesForStorage(value);
    await updateScenarioImageRecord(id, existing => {
      const auxiliaryImages = { ...((existing && existing.auxiliaryImages) || {}) };
      auxiliaryImages[storageKey] = packed.images;
      return {
        ...(existing || {}),
        images: (existing && existing.images) || {},
        auxiliaryImages
      };
    });
    // 保存開始時に確定したworkspaceIdを使い、処理中の切替による保存先変更を防ぐ。
    const localKey = getWorkspaceStorageKeyForId(storageKey, id);
    if (!safeSetItem(localKey, JSON.stringify(packed.scenario))) {
      throw new Error("画像を除いたデータを保存できませんでした。");
    }
  }

  function queueSave(storageKey, value) {
    const snapshot = JSON.parse(JSON.stringify(value));
    const workspaceId = String(getWorkspaceId() || "default");
    saveQueue = saveQueue.catch(() => false).then(() =>
      savePayload(workspaceId, storageKey, snapshot)
    ).catch(err => {
      console.warn("キャラクター等の画像保存に失敗しました。元データを保持します。", err);
      // IndexedDB保存に失敗した場合は、画像入りデータをlocalStorageへ残す。
      safeSetItem(getWorkspaceStorageKeyForId(storageKey, workspaceId), JSON.stringify(snapshot));
      return false;
    });
    return true;
  }

  async function migrateAndRestore() {
    const workspaceId = String(getWorkspaceId() || "default");
    // 既存実装との動作互換のため、移行前のレコード確認を維持する。
    const record = await loadScenarioImagesFromIndexedDB(workspaceId).catch(() => null);
    const aux = (record && record.auxiliaryImages) || {};
    for (const storageKey of AUX_IMAGE_STORAGE_KEYS) {
      const scopedKey = getWorkspaceStorageKey(storageKey);
      let raw = localStorage.getItem(scopedKey);
      let fromLegacyGlobal = false;
      if (!raw) {
        raw = localStorage.getItem(storageKey);
        fromLegacyGlobal = !!raw;
      }
      if (!raw) continue;
      let parsed;
      try { parsed = JSON.parse(raw); } catch (e) { continue; }
      const packed = collectScenarioImagesForStorage(parsed);
      const hasLegacyImages = Object.keys(packed.images).length > 0;
      if (hasLegacyImages) {
        // 既存のIndexedDB画像に不足分だけを加え、保存成功後にlocalStorageを整理する。
        await updateScenarioImageRecord(workspaceId, latest => {
          const merged = { ...(((latest && latest.auxiliaryImages) || {})[storageKey] || {}), ...packed.images };
          const nextAux = { ...((latest && latest.auxiliaryImages) || {}), [storageKey]: merged };
          return {
            ...(latest || {}),
            images: (latest && latest.images) || {},
            auxiliaryImages: nextAux
          };
        });
        if (!safeSetItem(scopedKey, JSON.stringify(packed.scenario))) {
          throw new Error("移行後データの保存に失敗しました。");
        }
        if (fromLegacyGlobal) { try { localStorage.removeItem(storageKey); } catch (e) {} }
      }
      const storedMap = ((await loadScenarioImagesFromIndexedDB(workspaceId).catch(() => null)) || {}).auxiliaryImages || {};
      if (storedMap[storageKey]) {
        const restored = restoreScenarioImagesFromMap(parsed, storedMap[storageKey]);
        if (typeof onRestore === "function") onRestore(storageKey, restored);
      }
    }
  }

  return { queueSave, migrateAndRestore };
}

  // 既存HTMLから同じ関数名で呼び出せるよう公開する。
  global.SCENARIO_IMAGE_DB_NAME = SCENARIO_IMAGE_DB_NAME;
  global.SCENARIO_IMAGE_DB_VERSION = SCENARIO_IMAGE_DB_VERSION;
  global.SCENARIO_IMAGE_STORE_NAME = SCENARIO_IMAGE_STORE_NAME;
  global.openScenarioImageDB = openScenarioImageDB;
  global.collectScenarioImagesForStorage = collectScenarioImagesForStorage;
  global.restoreScenarioImagesFromMap = restoreScenarioImagesFromMap;
  global.updateScenarioImageRecord = updateScenarioImageRecord;
  global.saveScenarioImagesToIndexedDB = saveScenarioImagesToIndexedDB;
  global.loadScenarioImagesFromIndexedDB = loadScenarioImagesFromIndexedDB;
  global.deleteScenarioImagesFromIndexedDB = deleteScenarioImagesFromIndexedDB;
  global.createAuxiliaryImageManager = createAuxiliaryImageManager;

  // ==================== デフォルトアイコン・サンプル画像SVG ====================

  // SVG内に文字列を安全に埋め込むための処理
  function escapeSVGText(value) {
    return String(value ?? "").replace(/[&<>"']/g, ch => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&apos;"
    })[ch]);
  }

  function makePlaceholderSVG(emoji, bgColor) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 200 200">
      <rect width="200" height="200" fill="${escapeSVGText(bgColor)}"/>
      <text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" font-size="90">${escapeSVGText(emoji)}</text>
    </svg>`;
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }

  function makeLogoSVG(titleText, subText) {
    const safeMain = escapeSVGText(titleText || "TITLE LOGO");
    const safeSub = escapeSVGText(subText || "SCENARIO");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="120" viewBox="0 0 420 120">
      <defs>
        <linearGradient id="lg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#263259"/>
          <stop offset="100%" stop-color="#182038"/>
        </linearGradient>
      </defs>
      <rect width="420" height="120" rx="14" fill="url(#lg)" stroke="#6c8cff" stroke-width="3"/>
      <text x="210" y="52" text-anchor="middle" fill="#eef0f8" font-size="26" font-weight="bold" font-family="sans-serif">${safeMain}</text>
      <text x="210" y="84" text-anchor="middle" fill="#e5b84b" font-size="15" font-weight="bold" font-family="sans-serif">✦ ${safeSub} ✦</text>
    </svg>`;
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }

  function makeSceneArtSVG(label, c1, c2, badge) {
    const safeLabel = escapeSVGText(label || "SCENE");
    const safeBadge = escapeSVGText(badge || "ART");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
      <defs>
        <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${escapeSVGText(c1)}"/>
          <stop offset="100%" stop-color="${escapeSVGText(c2)}"/>
        </linearGradient>
      </defs>
      <rect width="640" height="360" fill="url(#bgGrad)"/>
      <circle cx="520" cy="85" r="46" fill="rgba(255,255,255,0.12)"/>
      <polygon points="0,360 190,180 360,360" fill="rgba(0,0,0,0.25)"/>
      <polygon points="240,360 450,145 640,360" fill="rgba(0,0,0,0.32)"/>
      <rect x="28" y="24" width="120" height="30" rx="6" fill="rgba(22,24,34,0.72)"/>
      <text x="88" y="44" text-anchor="middle" fill="#e5b84b" font-size="14" font-weight="bold" font-family="sans-serif">${safeBadge}</text>
      <text x="320" y="185" text-anchor="middle" fill="#ffffff" font-size="28" font-weight="bold" font-family="sans-serif">${safeLabel}</text>
    </svg>`;
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }

  function makeFullbodySVG(name, accentColor, emoji) {
    const safeName = escapeSVGText(name || "CHARA");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="500" viewBox="0 0 360 500">
      <rect width="360" height="500" fill="#1d2236"/>
      <rect x="14" y="14" width="332" height="472" rx="14" fill="none" stroke="${escapeSVGText(accentColor)}" stroke-width="2.5" stroke-dasharray="7 5"/>
      <circle cx="180" cy="138" r="64" fill="${escapeSVGText(accentColor)}" opacity="0.35"/>
      <text x="180" y="160" text-anchor="middle" font-size="78">${escapeSVGText(emoji)}</text>
      <path d="M88,395 Q180,240 272,395 Z" fill="${escapeSVGText(accentColor)}" opacity="0.55"/>
      <rect x="44" y="418" width="272" height="44" rx="10" fill="#121522"/>
      <text x="180" y="446" text-anchor="middle" fill="#eef0f8" font-size="20" font-weight="bold" font-family="sans-serif">${safeName}（全身）</text>
    </svg>`;
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }

  const DEFAULT_EXPR_DEFS = [
    { key: "normal", label: "通常", img: makePlaceholderSVG("😐", "#2e364f") },
    { key: "smile", label: "笑顔", img: makePlaceholderSVG("😄", "#2e4f3e") },
    { key: "panic", label: "焦り", img: makePlaceholderSVG("💦", "#4f322e") },
    { key: "sad", label: "悲しみ", img: makePlaceholderSVG("😢", "#2d3b4e") },
    { key: "angry", label: "怒り", img: makePlaceholderSVG("😠", "#4e2d35") }
  ];

  const DEFAULT_STAT_ITEMS = [
    { key: "str", label: "筋力", defaultValue: 5, min: 1, max: 10 },
    { key: "int", label: "知力", defaultValue: 5, min: 1, max: 10 },
    { key: "luk", label: "運", defaultValue: 5, min: 1, max: 10 }
  ];

  // PC版・スマホ版から利用できるように公開
  global.escapeSVGText = escapeSVGText;
  global.makePlaceholderSVG = makePlaceholderSVG;
  global.makeLogoSVG = makeLogoSVG;
  global.makeSceneArtSVG = makeSceneArtSVG;
  global.makeFullbodySVG = makeFullbodySVG;
  global.DEFAULT_EXPR_DEFS = DEFAULT_EXPR_DEFS;
  global.DEFAULT_STAT_ITEMS = DEFAULT_STAT_ITEMS;
})(window);
