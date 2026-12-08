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
})(window);
