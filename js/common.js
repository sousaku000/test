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


// PC・スマホ共通のデータ処理・汎用関数
const NEXT_LINE_TARGET_TOKEN = "__NEXT_LINE__";

const DEFAULT_IMAGES = {
  npc: makePlaceholderSVG("🧑", "#344163"),
  object: makePlaceholderSVG("🔍", "#4f4428"),
  fullbody: makeFullbodySVG("探索者", "#6c8cff", "🗡️"),
  logo: makeLogoSVG("霧の遺跡と古びた扉", "SAMPLE SCENARIO")
};

const GROUP_COLOR_PALETTE = [
  { color: "#7aa2ff", bg: "rgba(108, 140, 255, 0.14)", border: "rgba(108, 140, 255, 0.48)" },
  { color: "#58d69c", bg: "rgba(76, 195, 138, 0.14)", border: "rgba(76, 195, 138, 0.48)" },
  { color: "#f0c45a", bg: "rgba(229, 184, 75, 0.14)", border: "rgba(229, 184, 75, 0.48)" },
  { color: "#c28eff", bg: "rgba(181, 126, 255, 0.14)", border: "rgba(181, 126, 255, 0.48)" },
  { color: "#ff85a8", bg: "rgba(244, 114, 152, 0.14)", border: "rgba(244, 114, 152, 0.48)" },
  { color: "#5ce1e6", bg: "rgba(56, 189, 248, 0.14)", border: "rgba(56, 189, 248, 0.48)" }
];

const UNGROUPED_COLOR_STYLE = {
  color: "#a5acc4",
  bg: "rgba(165, 172, 196, 0.08)",
  border: "rgba(165, 172, 196, 0.35)"
};

function safeStorageSetItem(key, valueStr) {
  try {
    localStorage.setItem(key, valueStr);
    return true;
  } catch (err) {
    const isQuota =
      err &&
      (err.name === "QuotaExceededError" ||
        err.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
        err.code === 22 ||
        err.code === 1014);
    console.warn("localStorage 保存エラー:", key, err);
    if (!quotaAlertShownThisSession) {
      quotaAlertShownThisSession = true;
      if (isQuota) {
        alert(
          "ブラウザの保存容量（localStorage）の上限に達したため、一部の変更を自動保存できませんでした。\n" +
          "画像を減らすか、JSON書き出し機能でファイルとして保存してください。"
        );
      } else {
        alert("ブラウザへの自動保存に失敗しました。必要に応じてJSON書き出しで保存してください。");
      }
    }
    return false;
  }
}

function stripImagesFromScenario(scenarioObj) {
  const copy = JSON.parse(JSON.stringify(scenarioObj || {}));
  copy.detailImage = "";
  copy.titleLogo = "";
  if (Array.isArray(copy.npcs)) {
    copy.npcs.forEach(n => {
      n.fullbodyImage = "";
      if (n.images && typeof n.images === "object") {
        Object.keys(n.images).forEach(k => { n.images[k] = ""; });
      }
      if (Array.isArray(n.expressions)) {
        n.expressions.forEach(ex => { ex.img = ""; });
      }
    });
  }
  if (Array.isArray(copy.scenes)) {
    copy.scenes.forEach(s => {
      s.image = "";
      if (Array.isArray(s.lines)) {
        s.lines.forEach(ln => {
          if (ln && typeof ln === "object") {
            ln.image = "";
          }
        });
      }
    });
  }
  if (Array.isArray(copy.mapSpots)) {
    copy.mapSpots.forEach(sp => { sp.image = ""; });
  }
  if (Array.isArray(copy.events)) {
    copy.events.forEach(ev => { ev.image = ""; });
  }
  return copy;
}

function stripImagesFromCharacter(charaObj) {
  const copy = JSON.parse(JSON.stringify(charaObj || {}));
  copy.fullbodyImage = "";
  copy.avatar = "";
  if (copy.images && typeof copy.images === "object") {
    Object.keys(copy.images).forEach(k => { copy.images[k] = ""; });
  }
  if (Array.isArray(copy.expressions)) {
    copy.expressions.forEach(ex => { ex.img = ""; });
  }
  return copy;
}

function stripImagesFromPersonalEvents(list) {
  return (Array.isArray(list) ? list : []).map(ev => ({
    ...ev,
    image: ""
  }));
}

function hashPinSimple(pin) {
  const str = String(pin || "");
  if (!str) return "";
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return "h_" + (h >>> 0).toString(16);
}

function getNextDefaultSceneId(scenesList, extraReservedSet = null) {
  const list = Array.isArray(scenesList) ? scenesList : [];
  const existing = new Set(list.map(s => String((s && s.id) || "")));
  if (extraReservedSet) {
    extraReservedSet.forEach(x => existing.add(String(x)));
  }
  let maxNum = 0;
  existing.forEach(raw => {
    const m = String(raw || "").trim().match(/^[#＃]\s*(\d+)$/);
    if (m) {
      const n = parseInt(m[1], 10);
      if (!isNaN(n) && n > maxNum) maxNum = n;
    }
  });
  let candidateNum = maxNum + 1;
  let candidate = "#" + candidateNum;
  while (existing.has(candidate)) {
    candidateNum++;
    candidate = "#" + candidateNum;
  }
  return candidate;
}

function normalizeRoleRouteRule(rule) {
  const r = rule || {};
  return {
    fieldLabel: String(r.fieldLabel || "役職").trim() || "役職",
    matchMode: ["exact", "includes", "oneOf"].includes(r.matchMode) ? r.matchMode : "exact",
    expected: String(r.expected || "").trim(),
    target: String(r.target || "").trim()
  };
}

function normalizeChoiceItem(ch, firstStatKey = "str") {
  const c = ch || {};
  return {
    label: String(c.label !== undefined ? c.label : "選択肢"),
    nextScene: String(c.nextScene || ""),
    useStatCheck: c.useStatCheck !== undefined ? !!c.useStatCheck : true,
    statKey: String(c.statKey || firstStatKey || "str"),
    statMin: clampNum(c.statMin, 0, 999, 5),
    failScene: String(c.failScene || ""),
    useCustomCheck: !!c.useCustomCheck,
    customFieldLabel: String(c.customFieldLabel || "役職").trim() || "役職",
    customMatchMode: ["exact", "includes", "oneOf"].includes(c.customMatchMode) ? c.customMatchMode : "exact",
    customExpected: String(c.customExpected || "").trim(),
    customFailScene: String(c.customFailScene || "").trim(),
    useRandomCheck: !!c.useRandomCheck,
    randomSuccessRate: clampNum(c.randomSuccessRate, 0, 100, 50),
    randomFailScene: String(c.randomFailScene || "").trim(),
    judgmentMode: ["none", "status", "role", "random"].includes(c.judgmentMode)
      ? c.judgmentMode
      : (c.useCustomCheck ? "role" : (c.useStatCheck ? "status" : (c.useRandomCheck ? "random" : "none"))),
    hpChange: clampNum(c.hpChange, -999999, 999999, 0),
    hpSuccessChange: clampNum(c.hpSuccessChange, -999999, 999999, 0),
    hpFailChange: c.hpFailChange !== undefined
      ? clampNum(c.hpFailChange, -999999, 999999, 0)
      : ((c.useStatCheck || c.useRandomCheck) ? clampNum(c.hpChange, -999999, 999999, 0) : 0)
  };
}

const SAMPLE_SCENARIO = {
  title: "霧の遺跡と古びた扉",
  author: "サンプルGM",
  tags: "#霧の遺跡リアタイ #創作企画",
  description: "深い霧に包まれた森の奥に佇む古代遺跡を巡る短編探索シナリオ。\n役職ルートや力・知恵・運の判定によって到達する結末が変化します。",
  detailImage: makeSceneArtSVG("霧の遺跡と古びた扉・詳細", "#2c3e59", "#182130", "SCENARIO INFO"),
  titleLogo: makeLogoSVG("霧の遺跡と古びた扉", "FOGGY RUINS & ANCIENT DOOR"),
  startScene: "#1",
  lock: { locked: false, viewLocked: false, pinHash: "", pinHintPlain: "" },
  qaLock: { locked: false, pinHash: "", pinHintPlain: "" },
  charaPreset: {
    creatableMemo: "・年齢や性別は自由（人間〜亜人まで参加可）\n・役職はプルダウンから選択できます\n・既存キャラのコンバートも歓迎です",
    useStats: true,
    maxStatTotal: 15,
    statItems: [
      { key: "str", label: "筋力", defaultValue: 5, min: 1, max: 10 },
      { key: "int", label: "知力", defaultValue: 5, min: 1, max: 10 },
      { key: "luk", label: "運", defaultValue: 5, min: 1, max: 10 }
    ],
    stats: { str: 5, int: 5, luk: 5 },
    customFields: [
      {
        label: "役職",
        inputType: "select",
        options: ["見習い探索者", "護衛", "古文書の研究員", "案内人"],
        defaultValue: "見習い探索者",
        hint: "プルダウンから選択",
        randomAssign: false,
        randomPool: ["見習い探索者", "護衛", "古文書の研究員", "案内人"]
      }
    ]
  },
  chapters: [
    { id: "ch_01", title: "第1章：霧の森と石扉" },
    { id: "ch_02", title: "第2章：選択と結末" }
  ],
  npcs: [
    {
      id: "npc_elder",
      roleType: "main",
      name: "道案内の老人",
      profile: "霧の森の入り口を見守る老番人。遺跡の仕組みをよく知っている。",
      fullbodyImage: makeFullbodySVG("道案内の老人", "#e5b84b", "👴"),
      expressions: [
        { key: "normal", label: "通常", img: makePlaceholderSVG("👴", "#344163") },
        { key: "smile", label: "笑顔", img: makePlaceholderSVG("😊", "#2e4f3e") },
        { key: "angry", label: "厳格", img: makePlaceholderSVG("🤨", "#4e2d35") }
      ]
    },
    {
      id: "npc_bard",
      roleType: "sub",
      name: "旅の吟遊詩人",
      profile: "泉のほとりで歌を奏でる旅人。各地の噂や古歌に詳しい。",
      fullbodyImage: makeFullbodySVG("旅の吟遊詩人", "#4cc38a", "🧑‍🎤"),
      expressions: [
        { key: "normal", label: "通常", img: makePlaceholderSVG("🧑‍🎤", "#344163") },
        { key: "smile", label: "笑顔", img: makePlaceholderSVG("🎶", "#2e4f3e") },
        { key: "sad", label: "物思い", img: makePlaceholderSVG("🌙", "#2d3b4e") }
      ]
    }
  ],
  mapSpots: [
    {
      id: "spot_entrance",
      name: "霧深い森の入り口",
      region: "外周エリア",
      description: "遺跡へと続く古道が始まる場所。{custom:役職}である{name}は周囲の様子をうかがっている。",
      image: makeSceneArtSVG("霧深い森の入り口", "#263b47", "#1a2430", "MAP 01"),
      entities: [
        {
          kind: "npc",
          npcId: "npc_elder",
          exprKey: "normal",
          name: "道案内の老人",
          role: "森の番人",
          lines: [
            "「おや、{name}か。{custom:役職}らしい足取りだな。この先の石扉は力押しでも知恵でも開くが、気をつけな。」",
            "「霧が濃くなる夕暮れ時は、足元の根に気をつけるんだぞ。」",
            "「自分の得意な手段を見極めることだ。焦りは禁物さ。」"
          ]
        },
        {
          kind: "object",
          name: "苔むした道標",
          role: "調べられる物",
          text: "古い文字で『星屑の護符を求める者、己の得意とする道を選べ』と刻まれている。"
        }
      ]
    },
    {
      id: "spot_hall",
      name: "遺跡の広間",
      region: "内部エリア",
      description: "重厚な石扉の向こうに広がる広間。古代の紋章や台座が静かに眠っている。",
      image: makeSceneArtSVG("遺跡の広間", "#3b2f54", "#1d1a2e", "MAP 02"),
      entities: [
        {
          kind: "object",
          name: "中央の石台座",
          role: "調べられる物",
          text: "台座の表面には微かな魔力の残滓がある。{firstPerson}の気配に呼応して淡く光った。"
        }
      ]
    },
    {
      id: "spot_spring",
      name: "遺跡の裏手・泉のほとり",
      region: "隠れエリア",
      description: "澄んだ湧き水と小さな祠がある穏やかな場所。一息つくのに向いている。",
      image: makeSceneArtSVG("泉のほとり", "#1f4947", "#142c33", "MAP 03"),
      entities: [
        {
          kind: "npc",
          npcId: "npc_bard",
          exprKey: "smile",
          name: "旅の吟遊詩人",
          role: "休憩中の旅人",
          lines: [
            "「やあ{name}、少し休んでいくかい？ 無理に奥へ進まなくても、こうして泉の音を聞くのも悪くないさ。」",
            "「古の歌ではね、この泉の水は旅人の疲れを洗い流すと言われているんだよ。」",
            "「もし新しい旋律を思いついたら、{secondPerson}にも聴かせてあげるよ。」"
          ]
        }
      ]
    }
  ],
  events: [
    {
      id: "ev_01",
      title: "霧の森の番人イベント",
      content: "遺跡の扉が開かれる前まで開催される特別案内イベント。道案内の老人が古の言い伝えを語ってくれる。",
      image: makeSceneArtSVG("霧の森の番人イベント", "#4a3b22", "#261f16", "EVENT 01"),
      startAfterSceneId: "#1",
      endAfterSceneId: "#2",
      isLimited: false,
      startAt: "",
      endAt: ""
    }
  ],
  glossary: [
    {
      genre: "地名・施設",
      term: "霧の遺跡",
      desc: "森の奥に眠る古代文明の石造遺跡。特定の時間になると深い霧に覆われ、内部の仕掛けが起動する。"
    },
    {
      genre: "遺物・アイテム",
      term: "星屑の護符",
      desc: "遺跡の最奥に安置されているとされる古代の護符。持ち主に微かな魔力の加護をもたらす。"
    }
  ],
  qa: [
    {
      q: "Q. メインストーリーで自分のキャラのセリフや行動はどう書きますか？",
      a: "A. メインストーリー画面の「このシーンでの自分の行動・セリフを記入（ログ化）」欄に自由に記入して記録できます。"
    }
  ],
  scenes: [
    {
      id: "#1",
      group: "導入ルート",
      chapterId: "ch_01",
      location: "霧深い森の入り口",
      image: makeSceneArtSVG("霧の古道と石扉", "#2b4252", "#17222b", "SCENE #1"),
      hasChoices: false,
      roleRoutes: [],
      lines: [
        { type: "narration", text: "深い霧が立ち込める森の奥、{custom:役職}の{name}は苔むした石造りの遺跡を発見した。\n重厚な石扉には古代文字が刻まれており、微かに魔力の気配が漂っている。", image: "" },
        { type: "npc", npcId: "npc_elder", exprKey: "normal", text: "「おや、{name}。{secondPerson}もこの扉の先に用があるのかい？」", image: "" },
        { type: "npc", npcId: "npc_elder", exprKey: "smile", text: "「力押しでも、知恵を絞るでも、あるいは運に任せるでも道はある。自分のやり方を選ぶがいい。」", image: "" },
        {
          type: "choice",
          prompt: "どの手段で遺跡に挑む？",
          text: "どの手段で遺跡に挑む？",
          image: "",
          choices: [
            {
              label: "力任せに扉を押し開ける",
              nextScene: "#2",
              useStatCheck: true,
              statKey: "str",
              statMin: 6,
              failScene: "#3",
              useCustomCheck: false,
              customFieldLabel: "役職",
              customMatchMode: "exact",
              customExpected: "護衛",
              customFailScene: ""
            },
            {
              label: "古代文字を解読して仕掛けを解く",
              nextScene: "#4",
              useStatCheck: true,
              statKey: "int",
              statMin: 6,
              failScene: "#3",
              useCustomCheck: false,
              customFieldLabel: "役職",
              customMatchMode: "exact",
              customExpected: "古文書の研究員",
              customFailScene: ""
            },
            {
              label: "周囲の茂みを調べて回り道を探す",
              nextScene: "#5",
              useStatCheck: false,
              statKey: "luk",
              statMin: 3,
              failScene: "#3",
              useCustomCheck: false,
              customFieldLabel: "役職",
              customMatchMode: "exact",
              customExpected: "案内人",
              customFailScene: ""
            }
          ]
        }
      ],
      isEnding: false,
      endingTitle: "",
      choices: []
    },
    {
      id: "#2",
      group: "結末ルート",
      chapterId: "ch_02",
      location: "遺跡の広間",
      image: makeSceneArtSVG("星屑の護符・広間", "#544324", "#292014", "ENDING #2"),
      hasChoices: false,
      roleRoutes: [],
      lines: [
        { type: "narration", text: "{name}が渾身の力で押し込むと、重い石扉は地響きを立てて開いた！\n奥の台座には、淡く光る『星屑の護符』が眠っていた。", image: "" }
      ],
      isEnding: true,
      endingTitle: "【END 1：剛腕の開拓者】見事に宝を手に入れた！",
      choices: []
    },
    {
      id: "#3",
      group: "結末ルート",
      chapterId: "ch_02",
      location: "遺跡の入り口（罠発動）",
      image: makeSceneArtSVG("煙幕の罠", "#522833", "#26141b", "ENDING #3"),
      hasChoices: false,
      roleRoutes: [],
      lines: [
        { type: "narration", text: "ガチャン！と不吉な音が響き、床から煙幕が噴き出した！\n{firstPerson}は咳き込みながら慌てて森の外へと退散した……。", image: "" }
      ],
      isEnding: true,
      endingTitle: "【END 2：ほろ苦い撤退】命あっての物種！",
      choices: []
    },
    {
      id: "#4",
      group: "結末ルート",
      chapterId: "ch_02",
      location: "遺跡の隠し書庫",
      image: makeSceneArtSVG("古代の魔導書庫", "#2a3f5e", "#162133", "ENDING #4"),
      hasChoices: false,
      roleRoutes: [],
      lines: [
        { type: "narration", text: "古代文字の並びを冷静に読み解いた{name}は、正しい順序で紋章に触れた。\n音もなく扉が開き、中には失われた魔法の書物がずらりと並んでいた！", image: "" }
      ],
      isEnding: true,
      endingTitle: "【END 3：叡智の探求者】古代の知識を持ち帰った！",
      choices: []
    },
    {
      id: "#5",
      group: "結末ルート",
      chapterId: "ch_02",
      location: "遺跡の裏手・泉のほとり",
      image: makeSceneArtSVG("静かな泉のほとり", "#224d4a", "#142b2b", "ENDING #5"),
      hasChoices: false,
      roleRoutes: [],
      lines: [
        { type: "narration", text: "無理に正面から入らず裏手へ回ると、そこには澄んだ泉と小さな祠があった。", image: "" },
        { type: "npc", npcId: "npc_bard", exprKey: "smile", text: "「やあ{name}、泉のせせらぎで疲れを癒やすといいさ。」", image: "" }
      ],
      isEnding: true,
      endingTitle: "【END 4：穏やかな散策】無理をしないのも冒険の知恵。",
      choices: []
    }
  ]
};

const UNGROUPED_KEY = "__UNGROUPED__";

const EDITOR_DRAFT_STORAGE_KEY = "async_rp_editor_draft_v17_2";

const ACTIVE_WORKSPACE_STORAGE_KEY = "async_rp_active_workspace_v1";

function workspaceStorageKeyForId(base, workspaceId) {
  const id = String(workspaceId || "default");
  return `${base}_${encodeURIComponent(id)}`;
}

function workspaceStorageKey(base) {
  return workspaceStorageKeyForId(base, (currentScenario && currentScenario.workspaceId) || "default");
}

function getEditorHistorySnapshot() {
  try { return JSON.stringify(currentScenario); } catch (e) { return null; }
}

function captureEditorHistoryBefore(event) {
  if (!editorHistoryReady || !event.target || !event.target.closest('#editor-scenes-container')) return;
  if (editorHistoryPendingBefore === null) editorHistoryPendingBefore = getEditorHistorySnapshot();
}

function commitEditorHistoryChange() {
  if (!editorHistoryReady || editorHistoryRestoring || editorHistoryPendingBefore === null) return;
  const before = editorHistoryPendingBefore;
  editorHistoryPendingBefore = null;
  const after = getEditorHistorySnapshot();
  if (!before || !after || before === after) return;
  const now = Date.now();
  const last = editorUndoStack[editorUndoStack.length - 1];
  if (editorUndoStack.length === 0) {
    editorUndoStack.push(before);
    editorUndoStack.push(after);
  } else if (now - editorHistoryLastCommitAt > 450 || editorUndoStack.length <= 1) {
    // 履歴には「変更後」の状態を積む。Undo時に現在状態をpopして一つ前へ戻す。
    if (last !== before) editorUndoStack.push(before);
    if (editorUndoStack[editorUndoStack.length - 1] !== after) editorUndoStack.push(after);
  } else if (last === before) {
    // 短時間の連続入力は直近スナップショットを更新して一操作にまとめる。
    editorUndoStack[editorUndoStack.length - 1] = after;
  } else {
    editorUndoStack.push(before);
    editorUndoStack.push(after);
  }
  if (editorUndoStack.length > 60) editorUndoStack.splice(0, editorUndoStack.length - 60);
  editorHistoryLastCommitAt = now;
  editorRedoStack = [];
  updateEditorHistoryButtons();
}

function commitEditorHistoryCheckpoint(beforeSnapshot) {
  if (!editorHistoryReady || editorHistoryRestoring) return;
  const before = beforeSnapshot || editorHistoryPendingBefore;
  const after = getEditorHistorySnapshot();
  editorHistoryPendingBefore = null;
  if (!before || !after || before === after) return;
  const last = editorUndoStack[editorUndoStack.length - 1];
  if (editorUndoStack.length === 0) editorUndoStack.push(before);
  else if (last !== before) editorUndoStack.push(before);
  if (editorUndoStack[editorUndoStack.length - 1] !== after) editorUndoStack.push(after);
  if (editorUndoStack.length > 60) editorUndoStack.splice(0, editorUndoStack.length - 60);
  editorHistoryLastCommitAt = Date.now();
  editorRedoStack = [];
  updateEditorHistoryButtons();
}

function undoEditorChange() {
  if (editorUndoStack.length <= 1) return;
  const current = getEditorHistorySnapshot();
  editorRedoStack.push(current);
  editorUndoStack.pop();
  const target = editorUndoStack[editorUndoStack.length - 1];
  if (!restoreEditorHistorySnapshot(target)) return;
  updateEditorHistoryButtons();
}

function redoEditorChange() {
  if (!editorRedoStack.length) return;
  const target = editorRedoStack.pop();
  const current = getEditorHistorySnapshot();
  if (editorUndoStack[editorUndoStack.length - 1] !== current) editorUndoStack.push(current);
  editorUndoStack.push(target);
  if (!restoreEditorHistorySnapshot(target)) return;
  updateEditorHistoryButtons();
}

function queueAuxiliaryImageSave(storageKey, value) {
  if (typeof testPlaySnapshot !== "undefined" && testPlaySnapshot) return true;
  return auxiliaryImageManager.queueSave(storageKey, value);
}

async function migrateAndRestoreAuxiliaryImagesForWorkspace() {
  return auxiliaryImageManager.migrateAndRestore();
}

async function prepareScenarioImagesForActivation(scenarioObj) {
  const workspaceId = String((scenarioObj && scenarioObj.workspaceId) || "default");
  const packed = collectScenarioImagesForStorage(scenarioObj);
  const hasLegacyImages = Object.keys(packed.images).length > 0;
  if (hasLegacyImages) {
    // 旧JSON・旧下書きのBase64画像を先にIndexedDBへ移行する。
    await saveScenarioImagesToIndexedDB(scenarioObj);
    return normalizeScenario(scenarioObj);
  }
  try {
    const stored = await loadScenarioImagesFromIndexedDB(workspaceId);
    if (!stored || !stored.images) return normalizeScenario(scenarioObj);
    return normalizeScenario(restoreScenarioImagesFromMap(scenarioObj, stored.images));
  } catch (err) {
    console.warn("IndexedDB画像を復元できませんでした。シナリオ本文は読み込みます。", err);
    return normalizeScenario(scenarioObj);
  }
}

function saveEditorDraftNow() {
  if (typeof testPlaySnapshot !== "undefined" && testPlaySnapshot) return true;
  const scenarioSnapshot = JSON.parse(JSON.stringify(currentScenario || {}));
  const workspaceId = String(scenarioSnapshot.workspaceId || "default");
  const saveTask = async () => {
    try {
      const scenarioWithoutImages = await saveScenarioImagesToIndexedDB(scenarioSnapshot);
      const payload = { savedAt: new Date().toISOString(), scenario: scenarioWithoutImages };
      const ok = safeStorageSetItem(ACTIVE_WORKSPACE_STORAGE_KEY, workspaceId) &&
        safeStorageSetItem(`${EDITOR_DRAFT_STORAGE_KEY}_${encodeURIComponent(workspaceId)}`, JSON.stringify(payload));
      if (ok) {
        const now = new Date();
        const hh = String(now.getHours()).padStart(2, "0");
        const mm = String(now.getMinutes()).padStart(2, "0");
        const ss = String(now.getSeconds()).padStart(2, "0");
        showEditorDraftStatus(`自動下書き保存済み（${hh}:${mm}:${ss}）`);
      }
      return ok;
    } catch (e) {
      console.warn("エディタ下書き／画像の保存に失敗しました", e);
      showEditorDraftStatus("画像の保存に失敗しました。元データは保持されています");
      return false;
    }
  };
  scenarioDraftSaveQueue = scenarioDraftSaveQueue.catch(() => false).then(saveTask);
  return scenarioDraftSaveQueue;
}

function scheduleEditorDraftSave() {
  commitEditorHistoryChange();
  if (editorDraftSaveTimer) clearTimeout(editorDraftSaveTimer);
  editorDraftSaveTimer = setTimeout(() => {
    saveEditorDraftNow();
  }, 400);
}

async function loadEditorDraftIfAvailable() {
  try {
    const activeId = localStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY);
    if (activeId) currentScenario.workspaceId = activeId;
    const draftKey = `${EDITOR_DRAFT_STORAGE_KEY}_${encodeURIComponent(currentScenario.workspaceId || "default")}`;
    const workspaceRaw = localStorage.getItem(draftKey);
    const raw = workspaceRaw || localStorage.getItem(EDITOR_DRAFT_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.scenario && Array.isArray(parsed.scenario.scenes)) {
      // 旧形式の画像入り下書きはIndexedDBへ移し、以後localStorageには画像を残さない。
      try {
        currentScenario = await prepareScenarioImagesForActivation(parsed.scenario);
      } catch (migrationError) {
        // 移行に失敗しても旧下書きの画像をメモリ上で使えるようにし、元データは変更しない。
        console.warn("画像の自動移行に失敗しました。旧下書きから読み込みます。", migrationError);
        currentScenario = normalizeScenario(parsed.scenario);
        showEditorDraftStatus("画像の移行に失敗しました。旧データを保持して読み込みました");
      }
      const packed = collectScenarioImagesForStorage(currentScenario);
      if (Object.keys(packed.images).length) {
        const saved = await saveScenarioImagesToIndexedDB(currentScenario);
        parsed.scenario = saved;
        const migratedOk = safeStorageSetItem(draftKey, JSON.stringify(parsed));
        if (migratedOk && !workspaceRaw) {
          try { localStorage.removeItem(EDITOR_DRAFT_STORAGE_KEY); } catch (e) {}
        }
      }
      if (!currentScenario.chapters.some(c => c.id === activeEditorChapterId)) {
        activeEditorChapterId = currentScenario.chapters[0].id;
      }
      showEditorDraftStatus("前回の下書きを復元しました");
      return true;
    }
  } catch (e) {
    console.warn("下書き／画像の復元に失敗しました", e);
  }
  return false;
}

function isNextLineTarget(rawTarget) {
  return String(rawTarget || "").trim() === NEXT_LINE_TARGET_TOKEN;
}

function resolveTargetSceneId(rawTarget) {
  const target = String(rawTarget || "").trim();
  if (!target) return "";
  if (target === NEXT_LINE_TARGET_TOKEN) return NEXT_LINE_TARGET_TOKEN;

  const scenes = currentScenario.scenes || [];
  const exactScene = scenes.find(s => String(s.id || "").trim() === target);
  if (exactScene) return exactScene.id;

  const prefixMatch = target.match(/^(?:group|グループ)\s*[:：]\s*(.+)$/i);
  if (prefixMatch) {
    const gName = prefixMatch[1].trim();
    const firstInGroup = scenes.find(s => String(s.group || "").trim() === gName);
    if (firstInGroup) return firstInGroup.id;
  }

  const firstByGroupName = scenes.find(s => String(s.group || "").trim() === target);
  if (firstByGroupName) return firstByGroupName.id;

  return target;
}

function inspectTargetReference(rawTarget, allowNextLine = false) {
  const target = String(rawTarget || "").trim();
  if (!target) {
    return { ok: false, message: "未指定" };
  }
  if (allowNextLine && target === NEXT_LINE_TARGET_TOKEN) {
    return { ok: true, message: "このシーンの次の行へ進行（末尾到達時は次シーン／章末／結末へ合流）" };
  }
  if (target === NEXT_LINE_TARGET_TOKEN && !allowNextLine) {
    return { ok: false, message: "次行進行（__NEXT_LINE__）は通常遷移先（nextScene）専用です" };
  }
  const scenes = currentScenario.scenes || [];
  if (scenes.some(s => String(s.id || "").trim() === target)) {
    return { ok: true, message: `シーンID「${target}」が存在します` };
  }
  const prefixMatch = target.match(/^(?:group|グループ)\s*[:：]\s*(.+)$/i);
  const gName = prefixMatch ? prefixMatch[1].trim() : target;
  const matchedScenes = scenes.filter(s => String(s.group || "").trim() === gName);
  if (matchedScenes.length > 0) {
    return { ok: true, message: `グループ「${gName}」（先頭：${matchedScenes[0].id}）へ遷移` };
  }
  return { ok: false, message: `遷移先「${target}」が見つかりません` };
}

function buildTargetSelectOptions(currentValue, includeEmptyOption = true, emptyLabel = "-- 遷移先を選択 --", allowNextLine = false) {
  const val = String(currentValue || "").trim();
  const scenes = currentScenario.scenes || [];
  const groups = getAllDefinedGroups();
  const opts = [];

  if (includeEmptyOption) {
    opts.push(`<option value="" ${val === "" ? "selected" : ""}>${escapeHTML(emptyLabel)}</option>`);
  }

  if (allowNextLine) {
    opts.push(
      `<option value="${escapeAttr(NEXT_LINE_TARGET_TOKEN)}" ${val === NEXT_LINE_TARGET_TOKEN ? "selected" : ""}>このシーンの次の行へ進む（${NEXT_LINE_TARGET_TOKEN}）</option>`
    );
  }

  const sceneOpts = scenes.map(sc => {
    const chTitle = getChapterById(sc.chapterId).title || "";
    const label = `${sc.id}：${sc.location || "名称未設定"} [${chTitle}]`;
    return `<option value="${escapeAttr(sc.id)}" ${val === sc.id ? "selected" : ""}>${escapeHTML(label)}</option>`;
  }).join("");
  if (sceneOpts) {
    opts.push(`<optgroup label="シーン">${sceneOpts}</optgroup>`);
  }

  const groupOpts = groups.map(gName => {
    const spec = `group:${gName}`;
    return `<option value="${escapeAttr(spec)}" ${val === spec || val === gName ? "selected" : ""}>グループ：${escapeHTML(gName)}</option>`;
  }).join("");
  if (groupOpts) {
    opts.push(`<optgroup label="シーングループ（先頭シーンへ）">${groupOpts}</optgroup>`);
  }

  const isKnownScene = scenes.some(sc => String(sc.id || "").trim() === val);
  const isKnownGroupSpec = groups.some(gName => `group:${gName}` === val || gName === val);
  const isKnownNextLine = allowNextLine && val === NEXT_LINE_TARGET_TOKEN;
  if (val && !isKnownScene && !isKnownGroupSpec && !isKnownNextLine) {
    opts.push(`<option value="${escapeAttr(val)}" selected>※未登録ID：${escapeHTML(val)}</option>`);
  }

  return opts.join("");
}

function isStatsEnabled() {
  return !!(currentScenario && currentScenario.charaPreset && currentScenario.charaPreset.useStats !== false);
}

function isHPEnabled() {
  return !!(currentScenario && currentScenario.charaPreset && currentScenario.charaPreset.useHP);
}

function getInitialHP() {
  const preset = currentScenario && currentScenario.charaPreset ? currentScenario.charaPreset : {};
  return Math.min(clampNum(preset.initialHP, 0, 999999, 100), getMaxHP());
}

function getMaxHP() {
  return clampNum(currentScenario && currentScenario.charaPreset ? currentScenario.charaPreset.maxHP : 100, 0, 999999, 100);
}

function ensureCharacterHP() {
  if (!charaData || typeof charaData !== "object") return;
  const scenarioKey = String((currentScenario && currentScenario.title) || "default");
  if (charaData.hpScenarioKey !== scenarioKey) {
    charaData.currentHP = getInitialHP();
    charaData.hpAppliedEvents = [];
    charaData.hpScenarioKey = scenarioKey;
  }
  if (!Number.isFinite(Number(charaData.currentHP))) charaData.currentHP = getInitialHP();
  charaData.currentHP = Math.min(getMaxHP(), Math.max(0, Number(charaData.currentHP)));
  if (!Array.isArray(charaData.hpAppliedEvents)) charaData.hpAppliedEvents = [];
}

function persistCurrentCharacterState() {
  if (!charaData || !charaData.id) return;
  upsertSavedCharacterSlot(charaData);
  persistCharaAndSlots();
  saveStoryProgressForChara(charaData.id);
}

function applyStatChange(statKey, rawDelta, sourceLabel, eventKey = "") {
  if (!charaData) return { changed: false, before: 0, after: 0, delta: 0 };
  const key = String(statKey || "");
  const delta = Math.trunc(Number(rawDelta) || 0);
  if (!key || !delta) return { changed: false, before: Number((charaData.stats || {})[key]) || 0, after: Number((charaData.stats || {})[key]) || 0, delta: 0 };
  if (!charaData.stats || typeof charaData.stats !== "object") charaData.stats = {};
  if (!Array.isArray(charaData.statAppliedEvents)) charaData.statAppliedEvents = [];
  if (eventKey && charaData.statAppliedEvents.includes(eventKey)) {
    const current = Number(charaData.stats[key]) || 0;
    return { changed: false, before: current, after: current, delta: 0 };
  }
  const before = Number(charaData.stats[key] ?? getStatValue(charaData.stats, key, 0)) || 0;
  charaData.stats[key] = before + delta;
  if (eventKey) charaData.statAppliedEvents.push(eventKey);
  const after = charaData.stats[key];
  const statItem = getStatItems().find(it => it.key === key);
  const label = statItem ? statItem.label : key;
  playHistory.push(`${sourceLabel || "ステータス変動"}：[${label} ${delta > 0 ? "+" : ""}${delta}] ${before} → ${after}`);
  updateHUD();
  persistCurrentCharacterState();
  return { changed: true, before, after, delta };
}

function applyHPChange(rawDelta, sourceLabel, eventKey = "") {
  if (!isHPEnabled()) return { changed: false, reachedZero: false, before: 0, after: 0, delta: 0 };
  ensureCharacterHP();
  const delta = Math.trunc(Number(rawDelta) || 0);
  if (!delta) return { changed: false, reachedZero: false, before: charaData.currentHP, after: charaData.currentHP, delta: 0 };
  const before = charaData.currentHP;
  charaData.currentHP = Math.min(getMaxHP(), Math.max(0, before + delta));
  if (eventKey) {
    if (!charaData.hpAppliedEvents.includes(eventKey)) charaData.hpAppliedEvents.push(eventKey);
  }
  const after = charaData.currentHP;
  const amountText = `${delta > 0 ? "+" : ""}${delta}`;
  playHistory.push(`${sourceLabel || "HP変動"}：[HP ${amountText}] ${before} → ${after}`);
  updateHUD();
  persistCurrentCharacterState();
  return { changed: true, reachedZero: after <= 0, before, after, delta };
}

function getStatItems() {
  const items = currentScenario && currentScenario.charaPreset && Array.isArray(currentScenario.charaPreset.statItems)
    ? currentScenario.charaPreset.statItems
    : [];
  return items.length > 0 ? items : DEFAULT_STAT_ITEMS;
}

function getStatValue(statsObj, key, fallback = 5) {
  if (statsObj && key in statsObj && statsObj[key] !== undefined && statsObj[key] !== null) {
    return parseInt(statsObj[key], 10);
  }
  const item = getStatItems().find(it => it.key === key);
  return item ? item.defaultValue : fallback;
}

function formatStatsSummary(statsObj) {
  return getStatItems().map(it => {
    const v = getStatValue(statsObj, it.key, it.defaultValue);
    return `${it.label}:${v}`;
  }).join(" / ");
}

function parseRandomPool(raw) {
  if (Array.isArray(raw)) {
    return raw.map(s => String(s || "").trim()).filter(Boolean);
  }
  return String(raw || "")
    .split(/[\n,、]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function parseChoiceCandidates(raw) {
  if (Array.isArray(raw)) {
    return raw.map(s => String(s || "").trim()).filter(Boolean);
  }
  return String(raw || "")
    .split(/[\n,、]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function getCustomFieldDefByLabel(label) {
  const target = String(label || "").trim();
  if (!target) return null;
  const fields = (currentScenario && currentScenario.charaPreset && Array.isArray(currentScenario.charaPreset.customFields))
    ? currentScenario.charaPreset.customFields
    : [];
  return fields.find(f => String(f.label || "").trim() === target) || null;
}

function getAllCustomFieldLabels() {
  const labels = [];
  const fields = (currentScenario && currentScenario.charaPreset && Array.isArray(currentScenario.charaPreset.customFields))
    ? currentScenario.charaPreset.customFields
    : [];
  fields.forEach(f => {
    const lbl = String((f && f.label) || "").trim();
    if (lbl && !labels.includes(lbl)) labels.push(lbl);
  });
  Object.keys((charaData && charaData.customValues) || {}).forEach(k => {
    const lbl = String(k || "").trim();
    if (lbl && !labels.includes(lbl)) labels.push(lbl);
  });
  if (labels.length === 0) labels.push("役職");
  return labels;
}

function getCustomFieldValue(fieldLabel, targetChara = charaData) {
  const lbl = String(fieldLabel || "役職").trim() || "役職";
  if (targetChara && targetChara.customValues && (lbl in targetChara.customValues)) {
    const curVal = String(targetChara.customValues[lbl] ?? "").trim();
    if (curVal !== "") return curVal;
  }
  const def = getCustomFieldDefByLabel(lbl);
  if (def) {
    if (String(def.defaultValue || "").trim() !== "") return String(def.defaultValue).trim();
    const opts = parseChoiceCandidates(def.options);
    if (opts.length > 0) return opts[0];
    const pool = parseRandomPool(def.randomPool);
    if (pool.length > 0) return pool[0];
  }
  return "";
}

function evaluateCustomCondition(fieldLabel, matchMode, expectedRaw, targetChara = charaData) {
  const actual = String(getCustomFieldValue(fieldLabel, targetChara) || "").trim();
  const expRaw = String(expectedRaw || "").trim();
  if (!expRaw) return { matched: true, actual, expectedText: "指定なし" };

  const mode = ["exact", "includes", "oneOf"].includes(matchMode) ? matchMode : "exact";
  if (mode === "includes") {
    return {
      matched: actual.toLowerCase().includes(expRaw.toLowerCase()),
      actual,
      expectedText: `「${expRaw}」を含む`
    };
  }
  if (mode === "oneOf") {
    const candidates = expRaw
      .split(/[\n,、/／]+/)
      .map(s => s.trim())
      .filter(Boolean);
    const matched = candidates.some(cand => cand === actual);
    return {
      matched,
      actual,
      expectedText: `【${candidates.join(" / ")}】のいずれか`
    };
  }
  return {
    matched: actual === expRaw,
    actual,
    expectedText: `「${expRaw}」`
  };
}

function buildCustomValueControlHTML(fieldDefOrLabel, currentVal, attrsAndClass, disabledAttr = "") {
  const def = typeof fieldDefOrLabel === "string"
    ? getCustomFieldDefByLabel(fieldDefOrLabel)
    : fieldDefOrLabel;
  const valStr = String(currentVal ?? "");
  const isSelect = !!(def && def.inputType === "select");
  const candidates = isSelect
    ? Array.from(new Set([...parseChoiceCandidates(def.options), ...(valStr ? [valStr] : [])]))
    : [];

  if (isSelect && candidates.length > 0) {
    const optsHtml = candidates.map(cand =>
      `<option value="${escapeAttr(cand)}" ${valStr === cand ? "selected" : ""}>${escapeHTML(cand)}</option>`
    ).join("");
    return `<select ${attrsAndClass} ${disabledAttr}>${optsHtml}</select>`;
  }

  const placeholder = (def && (def.hint || def.defaultValue)) ? String(def.hint || def.defaultValue) : "";
  return `<input type="text" ${attrsAndClass} value="${escapeAttr(valStr)}" placeholder="${escapeAttr(placeholder)}" ${disabledAttr}>`;
}

function buildExpectedValueInputHTML(fieldLabel, currentExpected, onChangeExpr, onInputExpr) {
  const def = getCustomFieldDefByLabel(fieldLabel);
  const valStr = String(currentExpected || "");
  const isSelect = !!(def && def.inputType === "select");
  const candidates = isSelect
    ? Array.from(new Set([...parseChoiceCandidates(def.options), ...(valStr ? [valStr] : [])]))
    : [];

  if (isSelect && candidates.length > 0) {
    const optsHtml = [
      `<option value="" ${valStr === "" ? "selected" : ""}>-- 役職を選択 --</option>`,
      ...candidates.map(cand =>
        `<option value="${escapeAttr(cand)}" ${valStr === cand ? "selected" : ""}>${escapeHTML(cand)}</option>`
      )
    ].join("");
    return `<select onchange="${escapeAttr(onChangeExpr)}">${optsHtml}</select>`;
  }

  return `<input type="text" value="${escapeAttr(valStr)}" oninput="${escapeAttr(onInputExpr)}" onchange="${escapeAttr(onChangeExpr)}" placeholder="例：護衛 または 探索者、護衛">`;
}

function pickRandomCustomValueForField(field) {
  const pool = parseRandomPool(field.randomPool);
  if (pool.length === 0) return field.defaultValue || "";
  const idx = Math.floor(Math.random() * pool.length);
  return pool[idx];
}

function isCustomFieldLockedForChara(label, targetChara = charaData) {
  const presetFields = (currentScenario && currentScenario.charaPreset && Array.isArray(currentScenario.charaPreset.customFields))
    ? currentScenario.charaPreset.customFields
    : [];
  const matchedPreset = presetFields.find(f => f.label === label);
  if (matchedPreset && matchedPreset.randomAssign) {
    return true;
  }
  return !!(targetChara && targetChara.lockedCustomFields && targetChara.lockedCustomFields[label]);
}

function sanitizeHashtagPart(rawPart) {
  return String(rawPart || "")
    .trim()
    .replace(/^[#＃]+/, "")
    .replace(/[\s\u3000]+/g, "_")
    .replace(/[：／・／、。，．！？!?:;；/\\|｜"'`~^＊*＋+＝=＜＞<>（）()［］\[\]｛｝{}「」『』【】〔〕]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function getFormattedXTags() {
  const raw = String(currentScenario.tags || "").trim();
  if (!raw) return "";
  const tokens = raw.split(/[\s\u3000]+/).map(t => t.trim()).filter(Boolean);
  if (tokens.length === 0) return "";
  return tokens.map(tok => {
    if (tok.startsWith("#") || tok.startsWith("＃")) return tok;
    return "#" + tok;
  }).join(" ");
}

function getCurrentChapterSpoilerTag() {
  const info = getCurrentLocationInfo();
  const titlePart = sanitizeHashtagPart(currentScenario.title || "シナリオ");
  const chapPart = sanitizeHashtagPart(info.chapterTitle || "章");
  if (!titlePart && !chapPart) return "";
  return `#${titlePart}_${chapPart}`;
}

function getActiveLogTags(forceIncludeChapter = null) {
  const useChap = typeof forceIncludeChapter === "boolean" ? forceIncludeChapter : includeSpoilerChapterTag;
  const list = [];
  const baseTags = getFormattedXTags();
  if (baseTags) list.push(baseTags);
  if (useChap) {
    const chapTag = getCurrentChapterSpoilerTag();
    if (chapTag) list.push(chapTag);
  }
  return list.join(" ");
}

function appendTagsToLogText(baseText, forceIncludeChapter = null) {
  const tags = getActiveLogTags(forceIncludeChapter);
  if (!tags) return String(baseText || "");
  return `${String(baseText || "").trimEnd()}\n\n${tags}`;
}

function updateCreatableCharaMemo(val) {
  if (!currentScenario.charaPreset) currentScenario.charaPreset = {};
  currentScenario.charaPreset.creatableMemo = String(val || "");
  scheduleEditorDraftSave();
}

function normalizeLockObj(raw) {
  const l = raw || {};
  return {
    locked: !!l.locked,
    viewLocked: !!l.viewLocked,
    pinHash: String(l.pinHash || ""),
    pinHintPlain: String(l.pinHintPlain || "")
  };
}

function createAppearanceId() {
  return "appearance_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7);
}

function ensureCharacterAppearances(target) {
  if (!target || typeof target !== "object") return;
  if (!Array.isArray(target.appearances) || target.appearances.length === 0) {
    const ep = target.exportProfile || {};
    target.appearances = [{
      id: "appearance_normal", name: "通常形態",
      fullbodyImage: target.fullbodyImage || "",
      expressions: normalizeExpressions(target.expressions, target.images),
      desiredSpots: Array.isArray(ep.desiredSpots) ? [...ep.desiredSpots] : [],
      mapComments: Array.isArray(ep.mapComments) ? JSON.parse(JSON.stringify(ep.mapComments)) : []
    }];
  }
  if (!target.appearances.some(a => a.id === "appearance_normal")) {
    target.appearances.unshift({ id: "appearance_normal", name: "通常形態", fullbodyImage: "", expressions: normalizeExpressions(null), desiredSpots: [], mapComments: [] });
  }
  target.appearances = target.appearances.map((a, i) => ({
    id: String(a.id || (i === 0 ? "appearance_normal" : createAppearanceId())),
    name: String(a.name || (i === 0 ? "通常形態" : `形態${i + 1}`)),
    fullbodyImage: String(a.fullbodyImage || ""),
    expressions: normalizeExpressions(a.expressions),
    desiredSpots: Array.isArray(a.desiredSpots) ? a.desiredSpots.map(String) : [],
    mapComments: Array.isArray(a.mapComments) ? a.mapComments.map(m => ({ spotName:String(m.spotName||""), exprKey:String(m.exprKey||"normal"), text:String(m.text||"") })).filter(m=>m.text) : []
  }));
  if (!target.appearances.some(a => a.id === target.activeAppearanceId)) target.activeAppearanceId = "appearance_normal";
  if (!target.appearances.some(a => a.id === target.mapAppearanceId)) target.mapAppearanceId = "appearance_normal";
}

function getActiveCharacterAppearance(target = charaData) {
  ensureCharacterAppearances(target);
  return target.appearances.find(a => a.id === target.activeAppearanceId) || target.appearances[0];
}

function applyCharacterAppearance(target, appearanceId) {
  ensureCharacterAppearances(target);
  const a = target.appearances.find(x => x.id === appearanceId) || target.appearances[0];
  target.activeAppearanceId = a.id;
  target.fullbodyImage = a.fullbodyImage || "";
  target.expressions = JSON.parse(JSON.stringify(a.expressions || normalizeExpressions(null)));
  target.exportProfile = { desiredSpots: [...(a.desiredSpots || [])], mapComments: JSON.parse(JSON.stringify(a.mapComments || [])) };
}

function normalizeExpressions(rawList, legacyImagesObj) {
  let list = [];
  if (Array.isArray(rawList) && rawList.length > 0) {
    list = rawList.map(item => {
      const def = DEFAULT_EXPR_DEFS.find(d => d.key === item.key);
      return {
        key: item.key || ("expr_" + Math.random().toString(36).slice(2, 7)),
        label: item.label || (def ? def.label : item.key || "表情"),
        img: item.img || (def ? def.img : DEFAULT_EXPR_DEFS[0].img)
      };
    });
  } else {
    list = DEFAULT_EXPR_DEFS.map(d => {
      const customImg = legacyImagesObj && legacyImagesObj[d.key];
      return { ...d, img: customImg || d.img };
    });
  }
  if (!list.some(e => e.key === "normal")) {
    list.unshift({ ...DEFAULT_EXPR_DEFS[0] });
  }
  return list;
}

function normalizeNPC(raw, idx) {
  const n = raw || {};
  return {
    id: String(n.id || ("npc_" + (idx + 1) + "_" + Math.random().toString(36).slice(2, 6))),
    roleType: n.roleType === "sub" ? "sub" : "main",
    name: String(n.name || ("NPC " + (idx + 1))),
    profile: String(n.profile || ""),
    fullbodyImage: String(n.fullbodyImage || ""),
    visualPosX: Math.max(-45, Math.min(45, Number(n.visualPosX) || 0)),
    visualPosY: Math.max(-25, Math.min(35, Number(n.visualPosY) || 0)),
    visualScale: Math.max(50, Math.min(160, Number(n.visualScale) || 100)),
    expressions: normalizeExpressions(n.expressions, n.images)
  };
}

const SCENARIO_UI_THEME_DEFS = [
  { id: "default", label: "デフォルト（現行）" },
  { id: "dark-gothic", label: "ダークゴシック" },
  { id: "cyber", label: "サイバー・SF" },
  { id: "antique", label: "アンティーク" },
  { id: "pop", label: "ポップ" },
  { id: "japanese", label: "和風" },
  { id: "monochrome", label: "モノクロ" },
  { id: "starry", label: "星空" },
  { id: "natural", label: "ナチュラル" }
];
const SCENARIO_UI_THEME_IDS = new Set(SCENARIO_UI_THEME_DEFS.map(theme => theme.id));

function normalizeScenario(raw) {
  const copy = JSON.parse(JSON.stringify(raw || {}));
  copy.workspaceId = String(copy.workspaceId || ("ws_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)));
  copy.title = copy.title || "無題のシナリオ";
  copy.author = copy.author || "不明";
  copy.tags = copy.tags !== undefined ? String(copy.tags) : "";
  copy.description = copy.description !== undefined ? String(copy.description) : "";
  copy.detailImage = String(copy.detailImage || "");
  copy.titleLogo = String(copy.titleLogo || "");
  // シナリオ単位の作業メモ。JSONに含めて読み込み後も保持する。
  copy.editorMemo = String(copy.editorMemo || "");
  copy.editorMemoCollapsed = !!copy.editorMemoCollapsed;
  copy.uiTheme = SCENARIO_UI_THEME_IDS.has(String(copy.uiTheme || "default")) ? String(copy.uiTheme || "default") : "default";

  copy.lock = normalizeLockObj(copy.lock);
  copy.qaLock = normalizeLockObj(copy.qaLock);

  const presetRaw = copy.charaPreset || {};
  let statItems = [];
  if (Array.isArray(presetRaw.statItems) && presetRaw.statItems.length > 0) {
    statItems = presetRaw.statItems.map((it, idx) => {
      const minV = clampNum(it.min, 0, 999, 1);
      const maxV = Math.max(minV, clampNum(it.max, minV, 999, 10));
      const defV = clampNum(it.defaultValue, minV, maxV, Math.min(maxV, Math.max(minV, 5)));
      return {
        key: String(it.key || ("stat_" + (idx + 1))).trim() || ("stat_" + (idx + 1)),
        label: String(it.label || ("能力" + (idx + 1))).trim() || ("能力" + (idx + 1)),
        defaultValue: defV,
        min: minV,
        max: maxV
      };
    });
  } else {
    const legacyStats = presetRaw.stats || {};
    statItems = DEFAULT_STAT_ITEMS.map(d => ({
      ...d,
      defaultValue: clampNum(legacyStats[d.key], d.min, d.max, d.defaultValue)
    }));
  }

  const statsMap = { ...(presetRaw.stats || {}) };
  statItems.forEach(it => {
    statsMap[it.key] = clampNum(statsMap[it.key], it.min, it.max, it.defaultValue);
  });

  const defaultMaxSum = statItems.reduce((acc, it) => acc + it.defaultValue, 0) || 15;
  copy.charaPreset = {
    creatableMemo: String(presetRaw.creatableMemo || ""),
    useStats: presetRaw.useStats !== undefined ? !!presetRaw.useStats : true,
    useHP: !!presetRaw.useHP,
    initialHP: Math.min(clampNum(presetRaw.initialHP, 0, 999999, 100), clampNum(presetRaw.maxHP, 0, 999999, 100)),
    maxHP: clampNum(presetRaw.maxHP, 0, 999999, 100),
    maxStatTotal: clampNum(presetRaw.maxStatTotal, 1, 999, defaultMaxSum),
    statItems,
    stats: statsMap,
    customFields: Array.isArray(presetRaw.customFields)
      ? presetRaw.customFields.map(f => {
          const opts = parseChoiceCandidates(f.options);
          const inputType = (f.inputType === "select" || (!f.inputType && opts.length > 0)) ? "select" : "text";
          return {
            label: String(f.label || "").trim(),
            inputType,
            options: opts,
            defaultValue: String(f.defaultValue || (opts[0] || "")),
            hint: String(f.hint || ""),
            randomAssign: !!f.randomAssign,
            randomPool: parseRandomPool(f.randomPool)
          };
        }).filter(f => f.label)
      : []
  };

  copy.chapters = Array.isArray(copy.chapters) && copy.chapters.length > 0
    ? copy.chapters.map((ch, idx) => ({
        id: String(ch.id || ("ch_" + (idx + 1))),
        title: String(ch.title || ("第" + (idx + 1) + "章"))
      }))
    : [{ id: "ch_01", title: "第1章" }];

  const defaultChapId = copy.chapters[0].id;

  if (Array.isArray(copy.npcs) && copy.npcs.length > 0) {
    copy.npcs = copy.npcs.map((n, i) => normalizeNPC(n, i));
  } else {
    copy.npcs = [normalizeNPC({ id: "npc_01", roleType: "main", name: "案内人", profile: "遺跡の案内人。" }, 0)];
  }

  const firstStatKey = statItems[0] ? statItems[0].key : "str";
  const legacyHPZeroSceneId = String((copy.charaPreset || {}).hpZeroSceneId || "");
  copy.scenes = Array.isArray(copy.scenes) && copy.scenes.length > 0 ? copy.scenes : [];
  copy.scenes.forEach((s, idx) => {
    // 旧バージョンのシナリオ全体設定は、互換性のため各シーンへ引き継ぐ。
    s.hpZeroSceneId = String(s.hpZeroSceneId || legacyHPZeroSceneId || "");
    s.id = String((s.id !== undefined && String(s.id).trim() !== "") ? s.id : ("#" + (idx + 1)));
    s.group = String(s.group || "");
    s.image = s.image || "";
    s.chapterId = s.chapterId && copy.chapters.some(c => c.id === s.chapterId) ? s.chapterId : defaultChapId;
    s.roleRoutes = Array.isArray(s.roleRoutes) ? s.roleRoutes.map(normalizeRoleRouteRule) : [];

    const legacyChoices = Array.isArray(s.choices) ? s.choices.map(ch => normalizeChoiceItem(ch, firstStatKey)) : [];

    if (!Array.isArray(s.lines)) {
      const legacyLines = [];
      if (s.text) legacyLines.push({ type: "narration", text: String(s.text), image: "" });
      s.lines = legacyLines;
    } else {
      s.lines = s.lines
        .filter(ln => ln && ln.type !== "player")
        .map((ln, lineIdx) => {
          const lineImg = String(ln.image || "");
    if (ln.type === "choice") {
            const lineChoices = Array.isArray(ln.choices) && ln.choices.length > 0
              ? ln.choices.map(ch => normalizeChoiceItem(ch, firstStatKey))
              : [normalizeChoiceItem({ label: "次のシーンへ進む", nextScene: "", useStatCheck: false, statKey: firstStatKey, statMin: 5, failScene: "" }, firstStatKey)];
            return {
              type: "choice",
              prompt: String(ln.prompt || ""),
              text: String(ln.text || ""),
              image: lineImg,
              choices: lineChoices
            };
          }
          if (ln.type === "hp") {
            return {
              type: "hp",
              eventId: String(ln.eventId || `${s.id}_hp_${lineIdx}`),
              text: String(ln.text || "HPが変動した。"),
              hpChange: clampNum(ln.hpChange, -999999, 999999, 0),
              image: lineImg
            };
          }
          if (ln.type === "stat") {
            return {
              type: "stat",
              eventId: String(ln.eventId || `${s.id}_stat_${lineIdx}`),
              text: String(ln.text || "ステータスが変動した。"),
              statKey: String(ln.statKey || firstStatKey),
              statChange: clampNum(ln.statChange, -999999, 999999, 0),
              image: lineImg
            };
          }
          return {
            type: ln.type === "npc" ? "npc" : "narration",
            npcId: ln.npcId || (copy.npcs[0] && copy.npcs[0].id) || "",
            exprKey: ln.exprKey || "normal",
            text: String(ln.text || ""),
            image: lineImg
          };
        });
    }

    const hasInlineChoiceLine = s.lines.some(ln => ln.type === "choice");
    s.hasChoices = s.hasChoices !== undefined ? !!s.hasChoices : (!hasInlineChoiceLine && !s.isEnding && legacyChoices.length > 0);
    s.choices = legacyChoices;
  });
  copy.startScene = copy.startScene || (copy.scenes[0] && copy.scenes[0].id) || "";

  copy.mapSpots = Array.isArray(copy.mapSpots) && copy.mapSpots.length > 0 ? copy.mapSpots : [
    {
      id: "spot_default",
      name: copy.scenes[0] ? copy.scenes[0].location : "開始地点",
      region: "探索エリア",
      description: "{name}は新しいエリアを調べている。",
      image: "",
      entities: []
    }
  ];
  copy.mapSpots.forEach(sp => {
    sp.image = sp.image || "";
    delete sp.jumpSceneId;
    sp.entities = Array.isArray(sp.entities) ? sp.entities.map(ent => {
      if (ent.kind === "object") {
        return {
          kind: "object",
          name: ent.name || "名称未設定",
          role: ent.role || "調べられる物",
          text: ent.text || ""
        };
      }
      const matchedNpc = copy.npcs.find(n => n.id === ent.npcId) || copy.npcs.find(n => n.name === ent.name) || copy.npcs[0];
      const baseExprKey = ent.exprKey || "normal";
      let normalizedLines = [];
      if (Array.isArray(ent.lines) && ent.lines.length > 0) {
        normalizedLines = ent.lines.map(item => {
          if (typeof item === "string") {
            return { exprKey: baseExprKey, text: item };
          }
          return {
            exprKey: (item && item.exprKey) || baseExprKey,
            text: String((item && item.text) || "")
          };
        }).filter(x => x.text.trim() !== "");
      }
      if (normalizedLines.length === 0 && String(ent.text || "").trim() !== "") {
        normalizedLines = [{ exprKey: baseExprKey, text: String(ent.text) }];
      }
      return {
        kind: "npc",
        npcId: matchedNpc ? matchedNpc.id : "",
        exprKey: baseExprKey,
        name: matchedNpc ? matchedNpc.name : (ent.name || "NPC"),
        role: ent.role || "NPC",
        text: String(ent.text || (normalizedLines[0] ? normalizedLines[0].text : "")),
        lines: normalizedLines
      };
    }) : [];
  });

  copy.events = Array.isArray(copy.events) ? copy.events.map((ev, idx) => ({
    id: String(ev.id || ("ev_" + (idx + 1))),
    title: String(ev.title || ("イベント " + (idx + 1))),
    content: String(ev.content || ""),
    image: String(ev.image || ""),
    startAfterSceneId: String(ev.startAfterSceneId || ""),
    endAfterSceneId: String(ev.endAfterSceneId || ""),
    isLimited: !!ev.isLimited,
    startAt: String(ev.startAt || ""),
    endAt: String(ev.endAt || ""),
    hashtag: String(ev.hashtag || "")
  })) : [];

  copy.glossary = Array.isArray(copy.glossary) ? copy.glossary.map(item => ({
    genre: String(item.genre || "一般").trim() || "一般",
    term: String(item.term || "用語").trim() || "用語",
    desc: String(item.desc || "")
  })) : [];

  if (Array.isArray(copy.qa) && copy.qa.length > 0) {
    copy.qa = copy.qa.map(item => ({
      q: item.q || "Q. 質問",
      a: item.a || "A. 回答"
    }));
  } else {
    copy.qa = [
      { q: "Q. このシナリオの遊び方は？", a: "A. メインストーリーやマップ・イベントから探索を進めてください。" }
    ];
  }

  return copy;
}

function isDistributionLocked() {
  return !!(currentScenario && currentScenario.distributionLocked);
}

function isMobileStoryLayout() {
  return !!(window.matchMedia && (window.matchMedia("(max-width: 600px)").matches || window.matchMedia("(pointer: coarse)").matches));
}

function openPlayModeFromHome() {
  activePlayStage = "entry";
  switchTab("play");
}

function openNewCharacterCreation() {
  setPlayStage("create-chara");
}

function openSavedCharacterSelect() {
  setPlayStage("select-chara");
}

function upsertSavedCharacterSlot(cData) {
  const slotObj = JSON.parse(JSON.stringify(cData));
  slotObj.id = slotObj.id || ("chara_" + Date.now());
  const idx = savedCharacters.findIndex(s => s.id === slotObj.id);
  if (idx >= 0) {
    savedCharacters[idx] = slotObj;
  } else {
    savedCharacters.unshift(slotObj);
  }
}

function persistCharaAndSlots() {
  queueAuxiliaryImageSave("async_rp_chara_v1", charaData);
  queueAuxiliaryImageSave("async_rp_saved_charas_v1", savedCharacters);
}

function getCharaProgressKey(charaId) {
  return `async_rp_progress_v2_${encodeURIComponent(currentScenario.title || "default")}_${encodeURIComponent(charaId || "default")}`;
}

function saveStoryProgressForChara(charaId) {
  if (typeof testPlaySnapshot !== "undefined" && testPlaySnapshot) return true;
  return safeStorageSetItem(getCharaProgressKey(charaId || charaData.id), JSON.stringify({
    sceneId: currentSceneId,
    history: playHistory,
    actionLogs: playerActionLogs,
    storyTextLogs,
    adventureRecords,
    currentHP: Number.isFinite(Number(charaData.currentHP)) ? Number(charaData.currentHP) : getInitialHP(),
    hpAppliedEvents: Array.isArray(charaData.hpAppliedEvents) ? charaData.hpAppliedEvents : [],
    hpScenarioKey: String(charaData.hpScenarioKey || currentScenario.title || "default")
  }));
}

function loadStoryProgressForChara(charaId) {
  try {
    const raw = localStorage.getItem(getCharaProgressKey(charaId || charaData.id));
    if (!raw) {
      playerActionLogs = {};
      storyTextLogs = [];
      adventureRecords = [];
      return false;
    }
    const parsed = JSON.parse(raw);
    if (parsed && parsed.sceneId && currentScenario.scenes.some(s => s.id === parsed.sceneId)) {
      currentSceneId = parsed.sceneId;
      playHistory = Array.isArray(parsed.history) ? parsed.history : [];
      playerActionLogs = (parsed.actionLogs && typeof parsed.actionLogs === "object") ? parsed.actionLogs : {};
      storyTextLogs = Array.isArray(parsed.storyTextLogs) ? parsed.storyTextLogs : [];
      adventureRecords = Array.isArray(parsed.adventureRecords) ? parsed.adventureRecords : [];
      if (Number.isFinite(Number(parsed.currentHP))) charaData.currentHP = Math.max(0, Number(parsed.currentHP));
      if (Array.isArray(parsed.hpAppliedEvents)) charaData.hpAppliedEvents = parsed.hpAppliedEvents;
      charaData.hpScenarioKey = String((currentScenario && currentScenario.title) || "default");
      storyLineState.hpZeroPending = false;
      ensureCharacterHP();
      return true;
    }
  } catch (e) {}
  playerActionLogs = {};
  storyTextLogs = [];
      adventureRecords = [];
  return false;
}

function selectSavedCharacterAndContinue(idx, appearanceId) {
  const chosen = savedCharacters[idx];
  if (!chosen) return;
  charaData = JSON.parse(JSON.stringify(chosen));
  ensureCharacterAppearances(charaData);
  applyCharacterAppearance(charaData, appearanceId || charaData.activeAppearanceId || "appearance_normal");
  const slot = savedCharacters[idx]; if (slot) slot.activeAppearanceId = charaData.activeAppearanceId;
  if (charaData.statsLocked === undefined) charaData.statsLocked = true;
  if (!Array.isArray(charaData.statAppliedEvents)) charaData.statAppliedEvents = [];
  if (!charaData.statScenarioKey) charaData.statScenarioKey = String(currentScenario.title || "default");
  charaData.expressions = normalizeExpressions(charaData.expressions, charaData.images);
  persistCharaAndSlots();
  syncCharaForm();

  currentSceneId = currentScenario.startScene;
  playHistory = [];
  playerActionLogs = {};
  autoRouteTriggeredInCycle.clear();
  storyLineState.sceneId = currentSceneId;
  storyLineState.lineIndex = 0;
  storyLineState.choicesRevealed = false;
  loadStoryProgressForChara(charaData.id);
  updateHUD();
  updateHomeSummary();
  setPlayStage("game");
  switchPlaySubtab("story");
}

function normalizePersonalEvent(ev, idx) {
  const e = ev || {};
  return {
    id: String(e.id || ("pe_" + Date.now() + "_" + (idx || 0) + "_" + Math.random().toString(36).slice(2, 5))),
    creatorType: e.creatorType === "guest" ? "guest" : "self",
    creatorId: String(e.creatorId || ""),
    creatorName: String(e.creatorName || (charaData && charaData.name) || "探索者"),
    parentEventId: String(e.parentEventId || ""),
    parentEventTitle: String(e.parentEventTitle || ""),
    title: String(e.title || "無題の個人イベント"),
    content: String(e.content || ""),
    image: String(e.image || ""),
    hashtag: String(e.hashtag || ""),
    startAt: String(e.startAt || ""),
    endAt: String(e.endAt || ""),
    createdAt: String(e.createdAt || new Date().toISOString())
  };
}

function savePersonalEventsToStorage() {
  return queueAuxiliaryImageSave("async_rp_personal_events_v1", personalEvents);
}

function loadCharaFromStorage() {
  try {
    const saved = localStorage.getItem(workspaceStorageKey("async_rp_chara_v1")) || localStorage.getItem("async_rp_chara_v1");
    if (saved) {
      const parsed = JSON.parse(saved);
      const exp = parsed.exportProfile || {};
      const comments = Array.isArray(exp.mapComments) && exp.mapComments.length > 0
        ? exp.mapComments.map(m => ({
            spotName: m.spotName || "",
            exprKey: m.exprKey || "smile",
            text: m.text || ""
          }))
        : [{ spotName: "", exprKey: "smile", text: parsed.mapComment || "「一緒に遺跡を調べよう！」" }];
      const desired = Array.isArray(exp.desiredSpots)
        ? exp.desiredSpots
        : (parsed.mapSpotName ? [parsed.mapSpotName] : []);

      charaData = {
        ...charaData,
        ...parsed,
        id: parsed.id || "chara_default_01",
        gender: ["男性", "女性", "その他"].includes(parsed.gender) ? parsed.gender : (charaData.gender || "男性"),
        age: parsed.age !== undefined ? String(parsed.age) : charaData.age,
        height: parsed.height !== undefined ? String(parsed.height) : charaData.height,
        firstPerson: parsed.firstPerson !== undefined ? String(parsed.firstPerson) : charaData.firstPerson,
        secondPerson: parsed.secondPerson !== undefined ? String(parsed.secondPerson) : charaData.secondPerson,
        thirdPerson: parsed.thirdPerson !== undefined ? String(parsed.thirdPerson) : charaData.thirdPerson,
        profile: parsed.profile !== undefined ? String(parsed.profile) : charaData.profile,
        stats: { ...charaData.stats, ...(parsed.stats || {}) },
        statsLocked: parsed.statsLocked !== false,
        statAppliedEvents: Array.isArray(parsed.statAppliedEvents) ? [...parsed.statAppliedEvents] : [],
        statScenarioKey: String(parsed.statScenarioKey || currentScenario.title || "default"),
        customValues: { ...charaData.customValues, ...(parsed.customValues || {}) },
        lockedCustomFields: (parsed.lockedCustomFields && typeof parsed.lockedCustomFields === "object") ? { ...parsed.lockedCustomFields } : {},
        fullbodyImage: parsed.fullbodyImage || charaData.fullbodyImage,
        expressions: normalizeExpressions(parsed.expressions, parsed.images),
        exportProfile: {
          desiredSpots: desired,
          mapComments: comments
        }
      };
    }

    const savedSlotsRaw = localStorage.getItem(workspaceStorageKey("async_rp_saved_charas_v1")) || localStorage.getItem("async_rp_saved_charas_v1");
    if (savedSlotsRaw) {
      const parsedSlots = JSON.parse(savedSlotsRaw);
      if (Array.isArray(parsedSlots) && parsedSlots.length > 0) {
        savedCharacters = parsedSlots.map(c => ({ ...c, statsLocked: c.statsLocked !== false }));
      }
    }
    if (savedCharacters.length === 0 && String(charaData.name || "").trim()) {
      savedCharacters = [JSON.parse(JSON.stringify(charaData))];
    }

    const savedOthers = localStorage.getItem(workspaceStorageKey("async_rp_other_charas_v1")) || localStorage.getItem("async_rp_other_charas_v1");
    if (savedOthers) {
      const parsedOthers = JSON.parse(savedOthers);
      if (Array.isArray(parsedOthers)) {
        otherCharacters = parsedOthers.map(c => normalizeGuestCharacter(c));
      }
    }

    const savedPersonalEv = localStorage.getItem(workspaceStorageKey("async_rp_personal_events_v1")) || localStorage.getItem("async_rp_personal_events_v1");
    if (savedPersonalEv) {
      const parsedPe = JSON.parse(savedPersonalEv);
      if (Array.isArray(parsedPe)) {
        personalEvents = parsedPe.map((ev, idx) => normalizePersonalEvent(ev, idx));
      }
    }
  } catch (e) {
    console.warn("保存データの読み込みをスキップしました", e);
  }
}

function applyScenarioCharaPreset(scenario, keepExistingValues = false) {
  const preset = scenario.charaPreset;
  if (!preset) return;
  const items = Array.isArray(preset.statItems) && preset.statItems.length > 0 ? preset.statItems : DEFAULT_STAT_ITEMS;
  const nextStats = { ...(charaData.stats || {}) };
  items.forEach(it => {
    if (keepExistingValues && it.key in nextStats && nextStats[it.key] !== undefined && nextStats[it.key] !== null) {
      const savedValue = Number(nextStats[it.key]);
      nextStats[it.key] = Number.isFinite(savedValue) ? savedValue : it.defaultValue;
    } else {
      const baseVal = (preset.stats && it.key in preset.stats) ? preset.stats[it.key] : it.defaultValue;
      nextStats[it.key] = clampNum(baseVal, it.min, it.max, it.defaultValue);
    }
  });
  charaData.stats = nextStats;

  const nextLocked = { ...(charaData.lockedCustomFields || {}) };
  if (Array.isArray(preset.customFields)) {
    preset.customFields.forEach(f => {
      if (!f.label) return;
      const opts = parseChoiceCandidates(f.options);
      const fallbackVal = f.defaultValue || (f.inputType === "select" && opts[0] ? opts[0] : "");
      if (f.randomAssign) {
        const alreadyHasValue = keepExistingValues && (f.label in charaData.customValues) && String(charaData.customValues[f.label] || "").trim() !== "";
        if (!alreadyHasValue) {
          const picked = pickRandomCustomValueForField(f);
          if (picked) {
            charaData.customValues[f.label] = picked;
          } else if (!(f.label in charaData.customValues)) {
            charaData.customValues[f.label] = fallbackVal;
          }
        }
        nextLocked[f.label] = true;
      } else {
        delete nextLocked[f.label];
        if (!(f.label in charaData.customValues)) {
          charaData.customValues[f.label] = fallbackVal;
        }
      }
    });
  }
  charaData.lockedCustomFields = nextLocked;

  upsertSavedCharacterSlot(charaData);
  persistCharaAndSlots();
}

function getExprByKey(key, exprList) {
  const list = Array.isArray(exprList) && exprList.length > 0
    ? exprList
    : (charaData.expressions || DEFAULT_EXPR_DEFS);
  return list.find(e => e.key === key) || list[0] || DEFAULT_EXPR_DEFS[0];
}

function getNPCById(npcId) {
  const npcs = currentScenario.npcs || [];
  return npcs.find(n => n.id === npcId) || npcs[0] || null;
}

function getChapterById(chId) {
  const chs = currentScenario.chapters || [];
  return chs.find(c => c.id === chId) || chs[0] || { id: "ch_01", title: "第1章" };
}

function getCurrentLocationInfo() {
  const sc = currentScenario.scenes.find(s => s.id === currentSceneId);
  if (!sc) {
    return { chapterTitle: "不明な章", location: "不明な場所", sceneId: currentSceneId || "" };
  }
  return {
    chapterTitle: getChapterById(sc.chapterId).title || "第1章",
    location: formatText(sc.location || "不明な場所"),
    sceneId: sc.id
  };
}

function normalizeGuestCharacter(c) {
  const comments = Array.isArray(c.mapComments) && c.mapComments.length > 0
    ? c.mapComments.map(m => ({
        spotName: String(m.spotName || "").trim(),
        exprKey: String(m.exprKey || "smile").trim(),
        text: String(m.text || "").trim()
      })).filter(m => m.text)
    : [{ spotName: "", exprKey: "smile", text: String(c.mapComment || "「ここにも探索の痕跡があるね。」").trim() }];

  const desiredSpots = Array.isArray(c.desiredSpots)
    ? c.desiredSpots.map(s => String(s || "").trim()).filter(Boolean)
    : (c.mapSpotName ? [String(c.mapSpotName).trim()] : []);

  const exprs = normalizeExpressions(c.expressions, c.images);
  const normalExprImg = exprs[0] && exprs[0].img;

  return {
    id: c.id || ("guest_" + Date.now() + "_" + Math.floor(Math.random() * 1000)),
    name: String(c.name || "名無しの他キャラ").trim(),
    gender: ["男性", "女性", "その他"].includes(c.gender) ? c.gender : String(c.gender || "不明"),
    age: String(c.age || "不明"),
    height: String(c.height || "不明"),
    firstPerson: String(c.firstPerson || "私").trim(),
    secondPerson: String(c.secondPerson || "あなた").trim(),
    thirdPerson: String(c.thirdPerson || "あの人").trim(),
    profile: String(c.profile || "").trim(),
    stats: (c.stats && typeof c.stats === "object") ? { ...c.stats } : null,
    relationToMain: String(c.relationToMain || "交流した探索者").trim(),
    memo: String(c.memo || "").trim(),
    desiredSpots,
    mapComments: comments.length > 0 ? comments : [{ spotName: "", exprKey: "smile", text: "「ここにも探索の痕跡があるね。」" }],
    expressions: exprs,
    avatar: c.avatar || normalExprImg || DEFAULT_EXPR_DEFS[1].img,
    fullbodyImage: c.fullbodyImage || "",
    appearances: Array.isArray(c.appearances) ? c.appearances.map(a => ({ id:String(a.id||createAppearanceId()), name:String(a.name||"形態"), fullbodyImage:String(a.fullbodyImage||""), expressions:normalizeExpressions(a.expressions), desiredSpots:Array.isArray(a.desiredSpots)?a.desiredSpots.map(String):[], mapComments:Array.isArray(a.mapComments)?a.mapComments:[] })) : null,
    mapAppearanceId: String(c.mapAppearanceId || c.activeAppearanceId || "appearance_normal")
  };
}

function saveOtherCharactersToStorage() {
  return queueAuxiliaryImageSave("async_rp_other_charas_v1", otherCharacters);
}

function updateExportCommentRule(idx, key, val) {
  if (!charaData.exportProfile.mapComments[idx]) return;
  charaData.exportProfile.mapComments[idx][key] = val;
}

function formatText(str) {
  let out = String(str || "");
  out = out.replace(/\{name\}/g, charaData.name);
  out = out.replace(/\{firstPerson\}/g, charaData.firstPerson);
  out = out.replace(/\{secondPerson\}/g, charaData.secondPerson);
  out = out.replace(/\{thirdPerson\}/g, charaData.thirdPerson);
  out = out.replace(/\{custom:([^}]+)\}/g, (_, rawKey) => {
    const key = String(rawKey || "").trim();
    return getCustomFieldValue(key, charaData);
  });
  return out;
}

function unlockScenarioView() {
  unlockScenarioViewFromId("unlock-view-pin-input");
}

function updateScenarioPin(pinVal) {
  if (!currentScenario.lock) currentScenario.lock = { locked: false, viewLocked: false, pinHash: "", pinHintPlain: "" };
  const trimmed = String(pinVal || "").trim();
  currentScenario.lock.pinHintPlain = trimmed;
  currentScenario.lock.pinHash = trimmed ? hashPinSimple(trimmed) : "";
  scheduleEditorDraftSave();
}

function getNextSceneInCurrentChapter(sceneObj) {
  if (!sceneObj) return null;
  const sameChapScenes = currentScenario.scenes.filter(s => s.chapterId === sceneObj.chapterId);
  const idx = sameChapScenes.findIndex(s => s.id === sceneObj.id);
  if (idx >= 0 && idx + 1 < sameChapScenes.length) {
    return sameChapScenes[idx + 1];
  }
  return null;
}

function getFirstSceneOfChapter(chapterId) {
  return currentScenario.scenes.find(s => s.chapterId === chapterId) || null;
}

function getChapterListWithScenes() {
  const chs = currentScenario.chapters || [];
  return chs.filter(ch => currentScenario.scenes.some(s => s.chapterId === ch.id));
}

function recordMainStoryCompletion(sceneObj, endingTitleText = "") {
  if (!sceneObj) return;
  const ch = getChapterById(sceneObj.chapterId);
  const loc = formatText(sceneObj.location || "不明な場所");
  const entryText = endingTitleText
    ? `${ch.title}（${loc}）：${formatText(endingTitleText)}`
    : `${ch.title}（${loc}）を完了`;

  if (!mainStoryLogs.includes(entryText)) {
    mainStoryLogs.push(entryText);
  }
  if (sceneObj.chapterId) {
    completedChapterIds.add(sceneObj.chapterId);
    const chList = getChapterListWithScenes();
    const curIdx = chList.findIndex(c => c.id === sceneObj.chapterId);
    if (curIdx >= 0 && curIdx + 1 < chList.length) {
      recommendedNextChapterId = chList[curIdx + 1].id;
    } else {
      recommendedNextChapterId = null;
    }
  }
}

function formatExplorationLogText() {
  const lines = [];
  const actionKeys = Object.keys(playerActionLogs || {});
  actionKeys.forEach(scId => {
    const items = Array.isArray(playerActionLogs[scId]) ? playerActionLogs[scId] : [];
    const sc = currentScenario.scenes.find(s => s.id === scId);
    const loc = sc ? formatText(sc.location || scId) : scId;
    items.forEach(it => {
      const txt = String((it && it.text) || "").trim();
      if (txt) {
        lines.push(`[${loc}] ${charaData.name}：${txt}`);
      }
    });
  });

  if (lines.length === 0) {
    return "記録された探索行動はまだありません。";
  }
  return lines.join("\n");
}

function getLineImageSrc(lineObj) {
  if (!lineObj || typeof lineObj !== "object") return "";
  return String(lineObj.image || "").trim();
}

function buildLineImageHTML(lineObj, altLabel) {
  // 行画像は本文内に表示せず、ノベルステージ全体の背景として使用する。
  return "";
}

function evaluateSceneRoleAutoRoutes(scene) {
  if (!scene || !Array.isArray(scene.roleRoutes) || scene.roleRoutes.length === 0) {
    return null;
  }
  for (let i = 0; i < scene.roleRoutes.length; i++) {
    const rule = normalizeRoleRouteRule(scene.roleRoutes[i]);
    if (!rule.expected || !rule.target) continue;
    const evalRes = evaluateCustomCondition(rule.fieldLabel, rule.matchMode, rule.expected, charaData);
    if (evalRes.matched) {
      return {
        rule,
        evalRes
      };
    }
  }
  return null;
}

function buildNarrationDialogueHTML(contentHTML) {
  return `
    <div class="chat-msg-row narration-msg-row">
      <div class="chat-bubble-wrap">
        <div class="chat-bubble">${contentHTML}</div>
      </div>
    </div>
  `;
}

function buildNPCDialogueHTML(line, npc, exprObj) {
  const useLineOverride = !!(line && line.visualOverride);
  const x = Math.max(-45, Math.min(45, Number(useLineOverride ? line.visualPosX : npc && npc.visualPosX) || 0));
  const y = Math.max(-25, Math.min(35, Number(useLineOverride ? line.visualPosY : npc && npc.visualPosY) || 0));
  const scale = Math.max(50, Math.min(160, Number(useLineOverride ? line.visualScale : npc && npc.visualScale) || 100));
  const imageStyle = `--npc-scale:${scale / 100};left:calc(50% + ${x}%);bottom:calc(22% + ${y}%);transform:translateX(-50%);object-fit:contain;`;

  const npcName = npc ? npc.name : "NPC";
  const exprLabel = exprObj ? exprObj.label : "通常";
  const image = (exprObj && exprObj.img) || DEFAULT_IMAGES.npc;
  return `
    <div class="chat-msg-row">
      <img class="chat-avatar npc-draggable" draggable="false" style="${imageStyle}" src="${escapeAttr(image)}" alt="${escapeAttr(npcName)}">
      <div class="chat-bubble-wrap">
        <div class="chat-speaker-meta">${escapeHTML(npcName)}</div>
        <div class="chat-bubble">${escapeHTML(formatText(line && line.text))}</div>
        ${buildLineImageHTML(line, `${npcName}（${exprLabel}）`)}
      </div>
    </div>
  `;
}

function getStatLabelByKey(key) {
  const found = getStatItems().find(it => it.key === key);
  return found ? found.label : key;
}

function buildChoiceConditionSummary(ch) {
  const parts = [];
  const mode = ch.judgmentMode || (ch.useCustomCheck ? "role" : (ch.useStatCheck ? "status" : (ch.useRandomCheck ? "random" : "none")));
  if (mode === "role" && String(ch.customExpected || "").trim()) parts.push(`役職：${ch.customExpected}`);
  if (mode === "status" && isStatsEnabled()) parts.push(`${getStatLabelByKey(ch.statKey)} ${ch.statMin}以上`);
  if (mode === "random") parts.push(`ランダム判定：成功率${ch.randomSuccessRate}%`);
  if (isHPEnabled()) {
    if ((mode === "status" || mode === "random") && (Number(ch.hpSuccessChange) || Number(ch.hpFailChange))) {
      if (Number(ch.hpSuccessChange)) parts.push(`成功時HP ${Number(ch.hpSuccessChange) > 0 ? "+" : ""}${Number(ch.hpSuccessChange)}`);
      if (Number(ch.hpFailChange)) parts.push(`失敗時HP ${Number(ch.hpFailChange) > 0 ? "+" : ""}${Number(ch.hpFailChange)}`);
    } else if ((mode === "none" || mode === "role") && Number(ch.hpChange)) parts.push(`HP ${Number(ch.hpChange) > 0 ? "+" : ""}${Number(ch.hpChange)}`);
  }
  return parts.join(" ／ ");
}

function buildEndingLogRawText(scene) {
  const locInfo = getCurrentLocationInfo();
  const titleText = formatText(scene.endingTitle || "冒険完了");
  const historyLines = playHistory.length > 0 ? playHistory.map(h => "・" + h).join("\n") : "・探索を進めた";
  const statsLine = isStatsEnabled() ? `能力値：${formatStatsSummary(charaData.stats)}\n` : "";
  const hpLine = isHPEnabled() ? `現在HP：${Number(charaData.currentHP) || 0}\n` : "";
  return `【${currentScenario.title}】\n探索者：${charaData.name}（${locInfo.chapterTitle} / ${locInfo.location}）\n${statsLine}${hpLine}到達：${titleText}\n\n＜行動履歴＞\n${historyLines}`;
}

function getSceneActionList(sceneId) {
  if (!sceneId) return [];
  const raw = playerActionLogs[sceneId];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    return [{ id: "legacy_" + sceneId, text: raw, updatedAt: "" }];
  }
  return [];
}

function buildFormattedActionLogsText() {
  const locInfo = getCurrentLocationInfo();
  const lines = [];
  (currentScenario.scenes || []).forEach(sc => {
    const list = getSceneActionList(sc.id);
    list.forEach(item => {
      if (String(item.text || "").trim() !== "") {
        lines.push(`【${formatText(sc.location || sc.id)}】${charaData.name}：${item.text.trim()}`);
      }
    });
  });
  const body = lines.length > 0 ? lines.join("\n\n") : `【${locInfo.location}】${charaData.name}：（行動メモなし）`;
  const header = `《${currentScenario.title}｜${charaData.name} 行動ログ》\n現在地：${locInfo.chapterTitle} / ${locInfo.location}\n\n`;
  return appendTagsToLogText(header + body);
}

function getGuestAssignedSpotIndex(guest, desiredSpotsOverride) {
  const spots = currentScenario.mapSpots || [];
  if (spots.length === 0) return -1;
  if (guestAssignedSpotMap.has(guest.id)) {
    const savedIdx = guestAssignedSpotMap.get(guest.id);
    if (savedIdx >= 0 && savedIdx < spots.length) return savedIdx;
  }

  let candidateIndices = [];
  const desiredSpots = Array.isArray(desiredSpotsOverride) ? desiredSpotsOverride : guest.desiredSpots;
  if (Array.isArray(desiredSpots) && desiredSpots.length > 0) {
    spots.forEach((sp, i) => {
      if (desiredSpots.includes(sp.name)) candidateIndices.push(i);
    });
    // 出現希望エリアが設定されている場合、該当エリアがなければ勝手に別エリアへ出さない。
    if (candidateIndices.length === 0) return -1;
  } else {
    candidateIndices = spots.map((_, i) => i);
  }

  const chosenIdx = candidateIndices[Math.floor(Math.random() * candidateIndices.length)];
  guestAssignedSpotMap.set(guest.id, chosenIdx);
  return chosenIdx;
}

function getNPCAssignedSpotIndex(npcId) {
  const spots = currentScenario.mapSpots || [];
  if (!npcId || !spots.length) return -1;
  if (npcAssignedSpotMap.has(npcId)) {
    const savedIdx = npcAssignedSpotMap.get(npcId);
    if (savedIdx >= 0 && savedIdx < spots.length) return savedIdx;
  }
  const candidates = [];
  spots.forEach((spot, idx) => {
    if ((spot.entities || []).some(ent => ent.kind !== "object" && String(ent.npcId || "") === String(npcId))) candidates.push(idx);
  });
  if (!candidates.length) return -1;
  const selected = candidates[Math.floor(Math.random() * candidates.length)];
  npcAssignedSpotMap.set(npcId, selected);
  return selected;
}

function getDrawnLineForTarget(targetKey, rawPool, fallbackExprKey = "normal", fallbackText = "「……」") {
  const pool = Array.isArray(rawPool) && rawPool.length > 0
    ? rawPool.map(item => {
        if (typeof item === "string") return { exprKey: fallbackExprKey, text: item };
        return {
          exprKey: (item && item.exprKey) || fallbackExprKey,
          text: String((item && item.text) || "")
        };
      }).filter(x => x.text.trim() !== "")
    : [{ exprKey: fallbackExprKey, text: fallbackText }];

  if (mapDrawnLineMap.has(targetKey)) {
    const cached = mapDrawnLineMap.get(targetKey);
    if (cached && pool.some(p => p.text === cached.text)) {
      return cached;
    }
  }
  const picked = pool[Math.floor(Math.random() * pool.length)];
  mapDrawnLineMap.set(targetKey, picked);
  return picked;
}

function getSceneOrderIndex(sceneId) {
  if (!sceneId) return -1;
  return currentScenario.scenes.findIndex(s => s.id === sceneId);
}

function getEventAvailability(ev) {
  const curIdx = getSceneOrderIndex(currentSceneId);
  const startIdx = getSceneOrderIndex(ev.startAfterSceneId);
  const endIdx = getSceneOrderIndex(ev.endAfterSceneId);

  if (startIdx >= 0 && curIdx >= 0 && curIdx < startIdx) {
    return { available: false, reason: `未発生（シーン「${ev.startAfterSceneId}」到達後に発生）`, badgeClass: "ended-ev", badgeText: "発生前" };
  }
  if (endIdx >= 0 && curIdx >= 0 && curIdx > endIdx) {
    return { available: false, reason: `終了済み（シーン「${ev.endAfterSceneId}」通過により終了）`, badgeClass: "ended-ev", badgeText: "終了済み" };
  }

  if (ev.isLimited) {
    const now = Date.now();
    const startMs = ev.startAt ? Date.parse(ev.startAt) : NaN;
    const endMs = ev.endAt ? Date.parse(ev.endAt) : NaN;

    if (!isNaN(startMs) && now < startMs) {
      return { available: false, reason: `開催前（開始：${ev.startAt.replace("T", " ")}）`, badgeClass: "period-ev", badgeText: "開催前" };
    }
    if (!isNaN(endMs) && now > endMs) {
      return { available: false, reason: `期間終了（終了：${ev.endAt.replace("T", " ")}）`, badgeClass: "ended-ev", badgeText: "期間終了" };
    }
    return { available: true, reason: "期間限定開催中", badgeClass: "period-ev", badgeText: "期間限定・開催中" };
  }

  return { available: true, reason: "参加可能", badgeClass: "active-ev", badgeText: "開催中" };
}

function getGlossaryGenres() {
  const list = Array.isArray(currentScenario.glossary) ? currentScenario.glossary : [];
  const genres = [];
  list.forEach(item => {
    const g = String((item && item.genre) || "一般").trim() || "一般";
    if (!genres.includes(g)) genres.push(g);
  });
  return genres;
}

function getAllDefinedGroups() {
  const set = new Set();
  (currentScenario.scenes || []).forEach(s => {
    const g = String((s && s.group) || "").trim();
    if (g) set.add(g);
  });
  return Array.from(set);
}

function getGroupColorStyle(groupName) {
  const g = String(groupName || "").trim();
  if (!g) return UNGROUPED_COLOR_STYLE;
  let hash = 0;
  for (let i = 0; i < g.length; i++) {
    hash = ((hash << 5) - hash + g.charCodeAt(i)) | 0;
  }
  const idx = Math.abs(hash) % GROUP_COLOR_PALETTE.length;
  return GROUP_COLOR_PALETTE[idx];
}

function getSceneTargetRefStatusHTML(rawTarget, allowNextLine = false) {
  const info = inspectTargetReference(rawTarget, allowNextLine);
  const cls = info.ok ? "ok" : "warn";
  return `<span class="target-status-badge ${cls}">${escapeHTML(info.message)}</span>`;
}

function analyzeSceneRoutes(scene, allScenes) {
  const badges = [];
  const addedKeys = new Set();
  const pushBadge = (cls, text) => {
    const key = `${cls}::${text}`;
    if (!addedKeys.has(key)) {
      addedKeys.add(key);
      badges.push({ cls, text });
    }
  };

  if (currentScenario.startScene === scene.id) {
    pushBadge("linear", "開始地点");
  }

  // シーン突入時の役職自動ルート分岐バッジ
  if (Array.isArray(scene.roleRoutes) && scene.roleRoutes.length > 0) {
    scene.roleRoutes.forEach(rr => {
      const r = normalizeRoleRouteRule(rr);
      if (r.expected && r.target) {
        pushBadge("role-branch", `自動分岐(${r.fieldLabel}=${r.expected})→${r.target}`);
        const chk = inspectTargetReference(r.target, true);
        if (!chk.ok) pushBadge("warn", `自動分岐先不備:${r.target}`);
      }
    });
  }

  const collectFromChoiceList = (list) => {
    (list || []).forEach(rawCh => {
      const ch = normalizeChoiceItem(rawCh);
      if (ch.useCustomCheck && ch.customExpected) {
        pushBadge("role-branch", `役職条件(${ch.customExpected})→${ch.nextScene || "未設定"}`);
        if (ch.customFailScene) {
          pushBadge("fail-branch", `役職不一致→${ch.customFailScene}`);
          const fChk = inspectTargetReference(ch.customFailScene, false);
          if (!fChk.ok) pushBadge("warn", `不一致遷移先不備:${ch.customFailScene}`);
        }
      }
      if (ch.nextScene) {
        pushBadge("branch", `分岐→${ch.nextScene}`);
        const chk = inspectTargetReference(ch.nextScene, true);
        if (!chk.ok) pushBadge("warn", `遷移先不備:${ch.nextScene}`);
      } else {
        pushBadge("warn", "分岐先未設定");
      }
      if (ch.useStatCheck && ch.failScene) {
        pushBadge("fail-branch", `判定失敗→${ch.failScene}`);
        const fChk = inspectTargetReference(ch.failScene, false);
        if (!fChk.ok) pushBadge("warn", `失敗先不備:${ch.failScene}`);
      }
    });
  };

  if (Array.isArray(scene.lines)) {
    scene.lines.forEach(ln => {
      if (ln && ln.type === "choice") {
        collectFromChoiceList(ln.choices);
      }
    });
  }
  if (!scene.isEnding && scene.hasChoices && Array.isArray(scene.choices) && scene.choices.length > 0) {
    collectFromChoiceList(scene.choices);
  }

  if (scene.isEnding) {
    pushBadge("ending", scene.endingTitle ? `結末：${scene.endingTitle}` : "結末シーン");
  } else {
    const hasExplicitBranch =
      (Array.isArray(scene.lines) && scene.lines.some(l => l && l.type === "choice")) ||
      (scene.hasChoices && Array.isArray(scene.choices) && scene.choices.length > 0);
    if (!hasExplicitBranch) {
      const sameChap = allScenes.filter(s => s.chapterId === scene.chapterId);
      const pos = sameChap.findIndex(s => s.id === scene.id);
      if (pos >= 0 && pos + 1 < sameChap.length) {
        pushBadge("linear", `順次→${sameChap[pos + 1].id}`);
      } else {
        pushBadge("chap-end", "章末／次章へ");
      }
    }
  }

  return badges;
}

function collectBranchMapEdges(scenes) {
  const edges = [];
  const seen = new Set();
  const add = (fromScene, rawTarget, label, kind = "normal", allowNextLine = false) => {
    const raw = String(rawTarget || "").trim();
    if (!raw || (allowNextLine && raw === NEXT_LINE_TARGET_TOKEN)) return;
    const resolved = resolveTargetSceneId(raw);
    if (!resolved || resolved === NEXT_LINE_TARGET_TOKEN) return;
    const target = scenes.find(x => String(x.id) === String(resolved));
    if (!target) return;
    const text = String(label || "遷移").trim();
    const key = `${fromScene.id}::${target.id}::${text}::${kind}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ from: String(fromScene.id), to: String(target.id), label: text, kind });
  };

  scenes.forEach(scene => {
    (Array.isArray(scene.roleRoutes) ? scene.roleRoutes : []).forEach(rawRule => {
      const rule = normalizeRoleRouteRule(rawRule);
      if (rule.expected && rule.target) {
        add(scene, rule.target, `自動：${rule.fieldLabel}=${rule.expected}`, "role", true);
      }
    });

    const collectChoices = (list) => (Array.isArray(list) ? list : []).forEach(rawChoice => {
      const choice = normalizeChoiceItem(rawChoice);
      const choiceLabel = String(choice.label || "選択肢").trim();
      if (choice.useCustomCheck && choice.customExpected && choice.customFailScene) {
        add(scene, choice.customFailScene, `${choiceLabel}／条件不一致`, "fail", false);
      }
      if (choice.nextScene) {
        add(scene, choice.nextScene, choice.useCustomCheck && choice.customExpected
          ? `${choiceLabel}／条件一致` : choiceLabel, "normal", true);
      }
      if (choice.useStatCheck && choice.failScene) {
        add(scene, choice.failScene, `${choiceLabel}／判定失敗`, "fail", false);
      }
    });

    const choiceLines = (Array.isArray(scene.lines) ? scene.lines : []).filter(line => line && line.type === "choice");
    if (choiceLines.length) choiceLines.forEach(line => collectChoices(line.choices));
    else if (!scene.isEnding && scene.hasChoices && Array.isArray(scene.choices)) collectChoices(scene.choices);
  });

  // 明示的な選択肢がないシーンは、同じ章の次のシーンへ順次進行する。
  scenes.forEach(scene => {
    const hasChoiceLine = (Array.isArray(scene.lines) ? scene.lines : []).some(line => line && line.type === "choice");
    const hasLegacyChoices = !!(scene.hasChoices && Array.isArray(scene.choices) && scene.choices.length);
    if (scene.isEnding || hasChoiceLine || hasLegacyChoices) return;
    const sameChapter = scenes.filter(item => item.chapterId === scene.chapterId);
    const at = sameChapter.findIndex(item => item.id === scene.id);
    if (at >= 0 && at + 1 < sameChapter.length) {
      add(scene, sameChapter[at + 1].id, "次のシーン", "normal", false);
    }
  });
  return edges;
}

function changeBranchMapZoom(delta) {
  branchMapZoom = Math.max(0.35, Math.min(2.2, branchMapZoom + Number(delta || 0)));
  updateBranchMapScale();
}

function updateScenarioEditorMemo(value) {
  currentScenario.editorMemo = String(value || "");
  scheduleEditorDraftSave();
}

function buildChoiceEditorRowHTML(sceneIdx, choiceIdx, ch, isInline, lineIdx) {
  const statItems = getStatItems();
  const statOpts = statItems.map(it =>
    `<option value="${escapeAttr(it.key)}" ${ch.statKey === it.key ? "selected" : ""}>${escapeHTML(it.label)}</option>`
  ).join("");
  const roleCandidates = parseChoiceCandidates(((getCustomFieldDefByLabel("役職") || {}).options) || []);
  const roleControl = roleCandidates.length
    ? `<select onchange="${escapeAttr(isInline ? `updateLineChoiceField(${sceneIdx}, ${lineIdx}, ${choiceIdx}, 'customExpected', this.value)` : `updateEditorChoice(${sceneIdx}, ${choiceIdx}, 'customExpected', this.value)`)}"><option value="">-- 役職を選択 --</option>${roleCandidates.map(v => `<option value="${escapeAttr(v)}" ${ch.customExpected === v ? "selected" : ""}>${escapeHTML(v)}</option>`).join("")}</select>`
    : `<input type="text" value="${escapeAttr(ch.customExpected || "")}" oninput="${escapeAttr(isInline ? `updateLineChoiceField(${sceneIdx}, ${lineIdx}, ${choiceIdx}, 'customExpected', this.value, false)` : `updateEditorChoice(${sceneIdx}, ${choiceIdx}, 'customExpected', this.value, false)`)}" placeholder="役職名">`;
  const upd = (prop, noRender=false) => isInline
    ? `updateLineChoiceField(${sceneIdx}, ${lineIdx}, ${choiceIdx}, '${prop}', this.value${noRender ? ', false' : ''})`
    : `updateEditorChoice(${sceneIdx}, ${choiceIdx}, '${prop}', this.value${noRender ? ', false' : ''})`;
  const rmChoice = isInline ? `removeLineChoice(${sceneIdx}, ${lineIdx}, ${choiceIdx})` : `removeEditorChoice(${sceneIdx}, ${choiceIdx})`;
  const mode = ch.judgmentMode || "none";
  let judgmentSettings = "";
  if (mode === "status" && isStatsEnabled()) {
    judgmentSettings = `<div class="row" style="margin-top:6px;align-items:flex-end;">
      <div class="col"><label style="margin-top:0;">判定ステータス</label><select onchange="${escapeAttr(upd('statKey'))}">${statOpts}</select></div>
      <div class="col"><label style="margin-top:0;">成功条件（この値以上）</label><input type="number" value="${ch.statMin}" onchange="${escapeAttr(upd('statMin'))}"></div>
      <div class="col"><label style="margin-top:0;">失敗時の移動先</label><select onchange="${escapeAttr(upd('failScene'))}">${buildTargetSelectOptions(ch.failScene, true, "-- 通常の移動先 --", false)}</select></div>
    </div>`;
  } else if (mode === "role") {
    judgmentSettings = `<div class="row" style="margin-top:6px;align-items:flex-end;">
      <div class="col"><label style="margin-top:0;">対象役職</label>${roleControl}</div>
      <div class="col"><label style="margin-top:0;">役職が一致しない場合の移動先</label><select onchange="${escapeAttr(upd('customFailScene'))}">${buildTargetSelectOptions(ch.customFailScene, true, "-- 通常の移動先 --", false)}</select></div>
    </div><div class="hint">役職が一致した場合は、上の通常の遷移先へ進みます。</div>`;
  } else if (mode === "random") {
    judgmentSettings = `<div class="row" style="margin-top:6px;align-items:flex-end;">
      <div class="col" style="max-width:160px;"><label style="margin-top:0;">成功確率（%）</label><input type="number" min="0" max="100" value="${ch.randomSuccessRate}" onchange="${escapeAttr(upd('randomSuccessRate'))}"></div>
      <div class="col"><label style="margin-top:0;">失敗時の移動先</label><select onchange="${escapeAttr(upd('randomFailScene'))}">${buildTargetSelectOptions(ch.randomFailScene, true, "-- 通常の移動先 --", false)}</select></div>
    </div><div class="hint">1D100相当の抽選を行い、設定した成功確率以下の割合で成功します。</div>`;
  }
  const hpSettings = isHPEnabled() ? (mode === "status" || mode === "random"
    ? `<div style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--border);"><strong>判定結果によるHP変動</strong><div class="row" style="margin-top:5px;"><div class="col"><label style="margin-top:0;">成功時（減少はマイナス／回復はプラス）</label><input type="number" value="${Number(ch.hpSuccessChange) || 0}" oninput="${escapeAttr(upd('hpSuccessChange', true))}"></div><div class="col"><label style="margin-top:0;">失敗時（減少はマイナス／回復はプラス）</label><input type="number" value="${Number(ch.hpFailChange) || 0}" oninput="${escapeAttr(upd('hpFailChange', true))}"></div></div></div>`
    : `<div style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--border);"><label style="margin-top:0;">この選択肢を選んだときのHP変動（減少はマイナス／回復はプラス）</label><input type="number" step="1" value="${Number(ch.hpChange) || 0}" oninput="${escapeAttr(upd('hpChange', true))}" placeholder="例：-20 または 15"></div>`
  ) : "";
  return `<div class="choice-editor-row">
    <div class="row"><div class="col"><label style="margin-top:0;">選択肢テキスト</label><input type="text" value="${escapeAttr(ch.label)}" oninput="${escapeAttr(upd('label', true))}"></div>
    <div class="col"><label style="margin-top:0;">通常／判定成功時の遷移先</label><select onchange="${escapeAttr(upd('nextScene'))}">${buildTargetSelectOptions(ch.nextScene, true, "-- 遷移先を選択 --", isInline)}</select>${getSceneTargetRefStatusHTML(ch.nextScene, isInline)}</div>
    <button type="button" class="btn btn-danger" style="padding:4px 8px;font-size:0.75rem;align-self:flex-end;" onclick="${escapeAttr(rmChoice)}">削除</button></div>
    <div class="cond-sub-box"><label style="margin-top:0;">判定方式</label><select style="max-width:320px;" onchange="${escapeAttr(upd('judgmentMode'))}">
      <option value="none" ${mode === "none" ? "selected" : ""}>判定方式を選択しない</option>
      <option value="status" ${mode === "status" ? "selected" : ""} ${!isStatsEnabled() ? "disabled" : ""}>ステータス判定</option>
      <option value="role" ${mode === "role" ? "selected" : ""}>役職判定</option>
      <option value="random" ${mode === "random" ? "selected" : ""}>ランダム判定（1D100）</option>
    </select>${judgmentSettings}</div>${hpSettings}</div>`;
}

function updateSceneHPZeroScene(sceneIdx, value) {
  const scene = currentScenario.scenes[sceneIdx];
  if (!scene) return;
  scene.hpZeroSceneId = String(value || "");
  scheduleEditorDraftSave();
}

function autoResizeLineTextarea(el) {
  if (!el) return;
  // セリフ・地文とも共通：1行38px、2行相当まで最大54px。スクロール・手動リサイズなし。
  el.style.boxSizing = "border-box";
  el.style.resize = "none";
  el.style.overflow = "hidden";
  el.style.height = "38px";
  el.style.height = Math.min(Math.max(38, el.scrollHeight), 54) + "px";
}

function removeLegacyAudioFields(value) {
  if (Array.isArray(value)) return value.map(removeLegacyAudioFields);
  if (!value || typeof value !== "object") return value;

  const cleaned = {};
  for (const [key, child] of Object.entries(value)) {
    const normalizedKey = String(key).replace(/[\s_\-]/g, "").toLowerCase();
    const isLegacyAudioField =
      /^(?:audio|sound|bgm|sfx|se|voice|voiceaudio|effectsound|soundeffect|効果音|音声|音源|bgm設定|効果音設定)$/.test(normalizedKey) ||
      /^(?:audio|sound|bgm|sfx|voice|effectsound|soundeffect)/.test(normalizedKey) ||
      /^se(?:$|[_-]|[A-Z])/.test(String(key)) ||
      /(?:効果音|音声|音源)$/.test(normalizedKey);
    if (isLegacyAudioField) continue;
    cleaned[key] = removeLegacyAudioFields(child);
  }
  return cleaned;
}

function clampNum(val, min, max, fallback) {
  const n = parseInt(val, 10);
  if (isNaN(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function escapeHTML(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function exchangeStorageKey(){ return workspaceStorageKey("async_rp_exchanges_v1"); }

function loadExchangeRecords(){
  try{ const raw=localStorage.getItem(exchangeStorageKey()); exchangeRecords=raw?JSON.parse(raw):[]; if(!Array.isArray(exchangeRecords)) exchangeRecords=[]; }
  catch(e){ exchangeRecords=[]; console.warn("交流データを読み込めませんでした",e); }
}

function saveExchangeRecords(){ return safeStorageSetItem(exchangeStorageKey(),JSON.stringify(exchangeRecords)); }

function exchangeId(){ return "ex_"+Date.now().toString(36)+"_"+Math.random().toString(36).slice(2,8); }

function exchangeCurrent(){ return exchangeRecords.find(x=>x.id===activeExchangeId)||null; }

function exchangeAllCharacters(){
  const list=[];
  if(charaData && charaData.id) list.push({id:String(charaData.id),name:String(charaData.name||"自分のキャラクター"),mine:true,data:charaData});
  (Array.isArray(otherCharacters)?otherCharacters:[]).forEach(c=>{if(c&&c.id)list.push({id:String(c.id),name:String(c.name||"名無し"),mine:false,data:c});});
  return list;
}

function exchangeCharacter(id, fallback){
  const found=exchangeAllCharacters().find(c=>c.id===String(id));
  return found||{id:String(id||""),name:String(fallback||"未登録キャラクター"),mine:false,data:null};
}

function exchangeAvatar(ch, exprKey, appearanceId){
  const d=ch.data; if(!d)return "";
  const appearance=Array.isArray(d.appearances)?d.appearances.find(a=>String(a.id)===String(appearanceId||"")):null;
  const ex=appearance&&Array.isArray(appearance.expressions)?appearance.expressions:(Array.isArray(d.expressions)?d.expressions:[]);
  const hit=ex.find(x=>String(x.key||x.id||"")===String(exprKey||"normal"))||ex.find(x=>String(x.key||"")==="normal")||ex[0];
  return String((hit&&hit.img)||(appearance&&appearance.fullbodyImage)||d.avatar||(d.images&&d.images[0]&&d.images[0].img)||"");
}

function exchangeColor(id){let h=0;for(let i=0;i<String(id).length;i++)h=(h*31+String(id).charCodeAt(i))%360;return `hsl(${h} 38% 34%)`;}

function exchangeSceneName(id){ const sc=(currentScenario.scenes||[]).find(x=>String(x.id)===String(id)); return sc?String(sc.location||sc.name||sc.title||"名称未設定"):""; }

function exchangeSorted(){
  const order=new Map((currentScenario.scenes||[]).map((x,i)=>[String(x.id),i]));
  return [...exchangeRecords].sort((a,b)=>{
    const aid=(Array.isArray(a.sceneIds)&&a.sceneIds.length?a.sceneIds[0]:a.sceneId)||"";
    const bid=(Array.isArray(b.sceneIds)&&b.sceneIds.length?b.sceneIds[0]:b.sceneId)||"";
    const ai=order.has(String(aid))?order.get(String(aid)):999999;
    const bi=order.has(String(bid))?order.get(String(bid)):999999;
    return ai-bi || Number(a.order||0)-Number(b.order||0) || String(a.name).localeCompare(String(b.name),"ja");
  });
}

function exchangeSelectOptions(items, value, labelFn){
 return items.map((item)=>`<option value="${escapeAttr(item.value)}" ${String(item.value)===String(value)?"selected":""}>${escapeHTML(labelFn(item))}</option>`).join("");
}

function exchangeAppearanceOptions(ch, selected){
 const apps=ch&&ch.data&&Array.isArray(ch.data.appearances)?ch.data.appearances:[];
 return `<option value="">通常</option>`+apps.map(a=>`<option value="${escapeAttr(a.id)}" ${String(a.id)===String(selected||"")?"selected":""}>${escapeHTML(a.name||"形態")}</option>`).join("");
}

function exchangeExpressionOptions(ch, appearanceId, selected){
 if(!ch||!ch.data)return `<option value="normal">通常</option>`;
 const apps=Array.isArray(ch.data.appearances)?ch.data.appearances:[];
 const app=apps.find(a=>String(a.id)===String(appearanceId||""));
 const ex=(app&&Array.isArray(app.expressions)?app.expressions:ch.data.expressions)||[];
 if(!ex.length)return `<option value="normal">通常</option>`;
 return ex.map(e=>{const key=String(e.key||e.id||"normal");return `<option value="${escapeAttr(key)}" ${key===String(selected||"normal")?"selected":""}>${escapeHTML(e.name||e.label||key)}</option>`;}).join("");
}

function updateExchangeMessage(id,field,value){const r=exchangeCurrent();if(!r)return;const m=(r.messages||[]).find(x=>x.id===id);if(!m)return;m[field]=value;r.updatedAt=new Date().toISOString();saveExchangeRecords();}

function exchangeLookPickerHTML(m,ch){
 if(!ch||!ch.data)return "";
 const apps=Array.isArray(ch.data.appearances)?ch.data.appearances:[];
 const currentApp=String(m.appearanceId||"");
 const appOptions=`<option value="">通常</option>`+apps.map(a=>`<option value="${escapeAttr(a.id)}" ${String(a.id)===currentApp?'selected':''}>${escapeHTML(a.name||"形態")}</option>`).join("");
 const app=apps.find(a=>String(a.id)===currentApp);
 const expressions=(app&&Array.isArray(app.expressions)?app.expressions:ch.data.expressions)||[];
 const exprOptions=(expressions.length?expressions:[{key:"normal",name:"通常"}]).map(e=>{const key=String(e.key||e.id||"normal");return `<option value="${escapeAttr(key)}" ${key===String(m.expression||"normal")?'selected':''}>${escapeHTML(e.name||e.label||key)}</option>`;}).join("");
 return `<div class="exchange-look-picker"><label class="exchange-look-picker-title" for="exchange-look-${escapeAttr(m.id)}">形態</label><select id="exchange-look-${escapeAttr(m.id)}" class="exchange-select" onchange="exchangeUpdateLook('${escapeAttr(m.id)}','appearanceId',this.value)">${appOptions}</select><label class="exchange-look-picker-title" for="exchange-expression-${escapeAttr(m.id)}">表情</label><select id="exchange-expression-${escapeAttr(m.id)}" class="exchange-select" onchange="exchangeUpdateLook('${escapeAttr(m.id)}','expression',this.value)">${exprOptions}</select></div>`;
}

function updateExchangeMeta(field,value){const r=exchangeCurrent();if(!r)return;r[field]=value;if(field==="sceneIds")r.sceneId=(value&&value[0])||"";if(field==="areas")r.area=(value&&value[0])||"";r.updatedAt=new Date().toISOString();saveExchangeRecords();}

function exportActiveExchange(){const r=exchangeCurrent();if(!r)return;const payload={format:"small_garden_exchange",version:1,exchange:JSON.parse(JSON.stringify(r))};downloadExchangeFile(payload,`${r.name||'交流'}.json`);}

function initExchangeFeature(){
 loadExchangeRecords();
 const sampleMarker=exchangeStorageKey()+"_sample_seeded";
 if(localStorage.getItem(sampleMarker)!=="1"){
  const now=new Date().toISOString();
  exchangeRecords.push({id:exchangeId(),isSampleExchange:true,name:"サンプル交流：雨の日の約束",sceneId:"",sceneIds:[],area:"中央広場",areas:["中央広場"],participants:[{id:"sample_character_a",name:"キャラA",mine:true},{id:"sample_character_b",name:"キャラB",mine:false}],messages:[{id:exchangeId(),type:"narration",text:"雨が降り始めた午後。中央広場の屋根の下で、二人は偶然顔を合わせた。",createdAt:now},{id:exchangeId(),type:"speech",characterId:"sample_character_a",characterName:"キャラA",text:"雨、なかなか止まないね。",expression:"normal",appearanceId:"",createdAt:now},{id:exchangeId(),type:"speech",characterId:"sample_character_b",characterName:"キャラB",text:"うん。でも、ここで会えたから悪くないかも。",expression:"normal",appearanceId:"",createdAt:now},{id:exchangeId(),type:"narration",text:"二人は雨音を聞きながら、しばらく並んで空を眺めていた。",createdAt:now}],memo:"これは操作確認用のサンプル交流です。自由に編集・削除できます。",relations:"キャラAとキャラBは、雨の日に偶然出会った知り合い。",order:Date.now(),createdAt:now,updatedAt:now});
  saveExchangeRecords();
  safeStorageSetItem(sampleMarker,"1");
 }
}


// 章の挿入位置選択（PC・スマホ共通）。確定するまでデータを変更しない。
function chooseChapterInsertionPosition(chapters, sourceId = null) {
  return new Promise(resolve => {
    const dialog = document.createElement("dialog");
    dialog.style.cssText = "width:min(420px,92vw);max-height:85vh;overflow:auto;background:var(--panel);color:var(--text);border:1px solid var(--border);border-radius:12px;padding:18px;";
    const heading = document.createElement("h3");
    heading.textContent = "章の挿入位置";
    heading.style.marginTop = "0";
    dialog.append(heading);
    const mode = document.createElement("select");
    const target = document.createElement("select");
    mode.setAttribute("aria-label", "挿入位置");
    target.setAttribute("aria-label", "基準となる章");
    for (const [value, label] of [["first","一番最初"],["before","指定した章の直前"],["after","指定した章の直後"],["last","一番最後"]]) {
      mode.add(new Option(label, value));
    }
    for (const chapter of chapters) target.add(new Option(chapter.title, chapter.id));
    mode.value = sourceId ? "after" : "last";
    if (sourceId) target.value = sourceId;
    target.style.marginTop = "8px";
    const refresh = () => { target.hidden = !["before","after"].includes(mode.value); target.style.display = target.hidden ? "none" : ""; };
    mode.addEventListener("change", refresh);
    refresh();
    dialog.append(mode, target);
    const actions = document.createElement("div");
    actions.className = "row";
    actions.style.cssText = "justify-content:flex-end;margin-top:16px;";
    const cancel = document.createElement("button");
    cancel.type = "button"; cancel.className = "btn btn-sub"; cancel.textContent = "キャンセル";
    const ok = document.createElement("button");
    ok.type = "button"; ok.className = "btn btn-plaza"; ok.textContent = sourceId ? "複製する" : "作成する";
    actions.append(cancel, ok); dialog.append(actions);
    let result = null;
    cancel.addEventListener("click", () => dialog.close());
    ok.addEventListener("click", () => {
      result = { mode: mode.value, targetId: target.value };
      dialog.close();
    });
    dialog.addEventListener("close", () => { dialog.remove(); resolve(result); }, { once: true });
    document.body.append(dialog);
    try { dialog.showModal(); } catch (err) { dialog.remove(); resolve(null); }
  });
}

function getChapterInsertionIndex(chapters, position) {
  if (!position) return -1;
  if (position.mode === "first") return 0;
  if (position.mode === "last") return chapters.length;
  const index = chapters.findIndex(ch => ch.id === position.targetId);
  if (index < 0) return -1;
  return position.mode === "after" ? index + 1 : index;
}

// 既存シーンの相対順序を変えず、挿入先以降の最初の章の手前にコピーを置く。
function getChapterSceneInsertionIndex(chapters, scenes, chapterIndex) {
  for (const chapter of chapters.slice(chapterIndex)) {
    const index = scenes.findIndex(scene => scene.chapterId === chapter.id);
    if (index >= 0) return index;
  }
  return scenes.length;
}
