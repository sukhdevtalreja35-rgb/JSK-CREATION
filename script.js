window.firebaseReady = (async function () {
  try {
    var appMod =
      await import("https://www.gstatic.com/firebasejs/10.13.0/firebase-app.js");
    var fsMod =
      await import("https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js");
    var firebaseConfig = {
      apiKey: "AIzaSyAP1W9aEd6alEs-3Ac2s36ecRT6sIkzkFs",
      authDomain: "jsk-creation.firebaseapp.com",
      projectId: "jsk-creation",
      storageBucket: "jsk-creation.firebasestorage.app",
      messagingSenderId: "682729907422",
      appId: "1:682729907422:web:7a2b9a127ef70a4e0e8e4f",
      measurementId: "G-1QGH1N1EMR",
    };
    var app = appMod.initializeApp(firebaseConfig);
    var db;
    try {
      // a stray `undefined` inside an invoice used to make Firestore reject
      // the WHOLE save; ignore such fields instead
      db = fsMod.initializeFirestore(app, { ignoreUndefinedProperties: true });
    } catch (e) {
      db = fsMod.getFirestore(app);
    }
    return {
      db: db,
      doc: fsMod.doc,
      getDoc: fsMod.getDoc,
      setDoc: fsMod.setDoc,
      collection: fsMod.collection,
      query: fsMod.query,
      orderBy: fsMod.orderBy,
      onSnapshot: fsMod.onSnapshot,
      updateDoc: fsMod.updateDoc,
      deleteDoc: fsMod.deleteDoc,
      getDocs: fsMod.getDocs,
      where: fsMod.where,
      documentId: fsMod.documentId,
      ok: true,
    };
  } catch (e) {
    console.error(
      "Firebase init failed, falling back to local storage only.",
      e,
    );
    return { ok: false };
  }
})();

(function () {
  "use strict";

  /* ================= persistence layer =================
     Order of preference: window.storage (claude.ai artifact
     sandbox) -> Firebase Firestore (cross-device cloud sync)
     -> localStorage (offline cache / standalone fallback)
     -> in-memory object (last resort, e.g. private/blocked storage) */
  var memoryFallback = {};
  var LS_PREFIX = "jsk-creation:";
  var FIRESTORE_COLLECTION = "jsk-creation";

  function lsGet(key) {
    try {
      var raw = window.localStorage.getItem(LS_PREFIX + key);
      return raw == null ? undefined : JSON.parse(raw);
    } catch (e) {
      return undefined;
    }
  }
  function lsSet(key, value) {
    try {
      window.localStorage.setItem(LS_PREFIX + key, JSON.stringify(value));
      return true;
    } catch (e) {
      return false;
    }
  }

  /* Keys whose cloud write failed. Until they succeed, the LOCAL copy is
     newer than the cloud copy, so it must win on read - otherwise an old
     cloud document silently overwrites fresh work on refresh. */
  var PENDING_KEY = LS_PREFIX + "__pendingWrites";
  function pendingMap() {
    try {
      return JSON.parse(window.localStorage.getItem(PENDING_KEY) || "{}") || {};
    } catch (e) {
      return {};
    }
  }
  function markPending(key, isPending) {
    try {
      var m = pendingMap();
      if (isPending) m[key] = 1;
      else delete m[key];
      window.localStorage.setItem(PENDING_KEY, JSON.stringify(m));
    } catch (e) {
      /* ignore */
    }
  }

  async function storeGet(key, fallback) {
    if (pendingMap()[key]) {
      var local = lsGet(key);
      if (local !== undefined) {
        console.warn("Using local copy of", key, "- cloud save is still pending.");
        return local;
      }
    }
    try {
      if (window.storage) {
        var res = await window.storage.get(key, false);
        if (res) return JSON.parse(res.value);
      }
    } catch (e) {
      /* key not found in window.storage, keep looking */
    }
    try {
      var fb = await window.firebaseReady;
      if (fb && fb.ok) {
        var ref = fb.doc(fb.db, FIRESTORE_COLLECTION, key);
        var snap = await fb.getDoc(ref);
        if (snap.exists()) {
          var val = snap.data().value;
          lsSet(key, val); // keep a local cache too
          return val;
        }
      }
    } catch (e) {
      console.warn("Firestore read failed for", key, e);
    }
    var ls = lsGet(key);
    if (ls !== undefined) return ls;
    return memoryFallback.hasOwnProperty(key) ? memoryFallback[key] : fallback;
  }
  async function storeSet(key, value, opts) {
    opts = opts || {};
    memoryFallback[key] = value;
    var localOk = opts.skipLocal ? true : lsSet(key, value);
    try {
      if (window.storage) {
        await window.storage.set(key, JSON.stringify(value), false);
      }
    } catch (e) {
      /* localStorage already has it as a safety net */
    }
    var cloudOk = false;
    var cloudErr = null;
    try {
      var fb = await window.firebaseReady;
      if (fb && fb.ok) {
        var ref = fb.doc(fb.db, FIRESTORE_COLLECTION, key);
        await fb.setDoc(ref, { value: value });
        cloudOk = true;
      }
    } catch (e) {
      cloudErr = e;
      console.warn("Firestore write failed for", key, e);
    }
    markPending(key, !cloudOk);
    return { ok: cloudOk, localOk: localOk, error: cloudErr };
  }

  /* ================= photo storage =================
     Firestore caps ONE document at 1 MB. Photos are stored as base64
     JPEG strings, so keeping them inside the single "items" document
     meant 2-3 photographed items already blew past that cap. The write
     was rejected, the old cloud copy survived, and on the next refresh
     that old copy overwrote the good local one -> photos "disappeared".
     Fix: each item's photos live in their own document, and the "items"
     document only carries a hasPhoto flag. */
  var THUMB_PREFIX = "itemthumb_";
  function thumbKey(id) {
    return THUMB_PREFIX + id;
  }
  /* small card thumbnail (~40-60 KB) of an item's first photo, so the website
     catalog loads fast without downloading every full-size photo */
  function makeThumb(dataUrl) {
    return new Promise(function (resolve) {
      try {
        var im = new Image();
        im.onload = function () {
          try {
            var max = 640;
            var c = resizeToCanvas(im, im.width, im.height, max);
            resolve(canvasToData(c, 0.82));
          } catch (e) {
            resolve("");
          }
        };
        im.onerror = function () {
          resolve("");
        };
        im.src = dataUrl;
      } catch (e) {
        resolve("");
      }
    });
  }
  /* All card thumbnails are also packed into a few big documents
     ("thumbpack_<n>", each under ~800 KB) with an index ("thumbpack_index").
     The website reads a handful of packs instead of one document per item,
     which is much faster on slow connections. */
  var PACK_PREFIX = "thumbpack_";
  var PACK_INDEX = "thumbpack_index";
  var PACK_MAX_CHARS = 800 * 1024;
  var thumbCache = {}; // item id -> thumbnails array
  var savedPackJson = {};
  async function savePacks() {
    var entries = [];
    state.items.forEach(function (it) {
      var t = thumbCache[it.id];
      if (t && t.length && t[0]) entries.push({ id: String(it.id), t: t });
    });
    var packs = [];
    var cur = {};
    var curLen = 0;
    entries.forEach(function (e) {
      var len = JSON.stringify(e.t).length + e.id.length + 16;
      if (curLen + len > PACK_MAX_CHARS && Object.keys(cur).length) {
        packs.push(cur);
        cur = {};
        curLen = 0;
      }
      cur[e.id] = e.t;
      curLen += len;
    });
    if (Object.keys(cur).length) packs.push(cur);
    for (var i = 0; i < packs.length; i++) {
      var key = PACK_PREFIX + (i + 1);
      var json = JSON.stringify(packs[i]);
      if (savedPackJson[key] === json) continue;
      var r = await storeSet(key, packs[i], { skipLocal: true });
      if (r && r.ok) savedPackJson[key] = json;
    }
    var idx = { count: packs.length };
    var idxJson = JSON.stringify(idx);
    if (savedPackJson[PACK_INDEX] !== idxJson) {
      var ri = await storeSet(PACK_INDEX, idx, { skipLocal: true });
      if (ri && ri.ok) savedPackJson[PACK_INDEX] = idxJson;
    }
  }
  async function saveThumbFor(it) {
    var imgs = (it.images || []).filter(Boolean);
    if (!imgs.length) {
      it.hasThumb = false;
      return;
    }
    // one small thumbnail per photo, so a colour's photo can show on a card too
    var thumbs = [];
    for (var i = 0; i < imgs.length; i++) {
      var t = await makeThumb(imgs[i]);
      thumbs.push(t || thumbs[0] || "");
    }
    if (!thumbs[0]) {
      it.hasThumb = false;
      return;
    }
    thumbCache[it.id] = thumbs;
    var r = await storeSet(thumbKey(it.id), thumbs, { skipLocal: true });
    it.hasThumb = !!(r && r.ok);
    if (it.hasThumb) it.thumbV = 3;
  }
  /* older items have photos but no thumbnail yet: create them once */
  async function backfillThumbs() {
    try {
      var todo = state.items.filter(function (it) {
        return (!it.hasThumb || it.thumbV !== 3) && (it.images || []).filter(Boolean).length > 0;
      });
      if (!todo.length) return;
      for (var i = 0; i < todo.length; i++) await saveThumbFor(todo[i]);
      await saveItems();
    } catch (e) {
      console.warn("Thumbnail backfill failed:", e);
    }
  }
  var IMG_PREFIX = "itemimg_";
  var savedImagesCache = {};
  function imgKey(id) {
    return IMG_PREFIX + id;
  }
  /* One Firestore document holds at most ~1 MB, so an item's photos are
     saved in parts of 3 once it has more than 3 (the main document then
     only says how many parts there are). Any number of photos works. */
  var PHOTO_PART_SIZE = 3;
  async function savePhotoSet(id, imgs) {
    if (imgs.length <= PHOTO_PART_SIZE) return storeSet(imgKey(id), imgs);
    var parts = [];
    for (var i = 0; i < imgs.length; i += PHOTO_PART_SIZE) {
      parts.push(imgs.slice(i, i + PHOTO_PART_SIZE));
    }
    var results = await Promise.all(
      parts.map(function (p, j) {
        return storeSet(imgKey(id) + "_part" + (j + 1), p);
      }),
    );
    var head = await storeSet(imgKey(id), { chunks: parts.length });
    return { ok: head.ok && results.every(function (r) { return r && r.ok; }) };
  }
  async function loadPhotoSet(id) {
    var v = await storeGet(imgKey(id), null);
    if (v && !Array.isArray(v) && v.chunks) {
      /* all parts fetched at the same time (in order), not one by one */
      var jobs = [];
      for (var j = 1; j <= v.chunks; j++) {
        jobs.push(storeGet(imgKey(id) + "_part" + j, []));
      }
      var parts = await Promise.all(jobs);
      var out = [];
      parts.forEach(function (part) {
        if (Array.isArray(part)) out = out.concat(part);
      });
      return out;
    }
    return v;
  }

  /* A small banner so a failed cloud save is never silent again. */
  function saveWarning(msg) {
    var el = document.getElementById("saveWarningBar");
    if (!el) {
      el = document.createElement("div");
      el.id = "saveWarningBar";
      el.setAttribute(
        "style",
        "position:fixed;left:50%;transform:translateX(-50%);bottom:18px;z-index:99999;" +
          "max-width:min(560px,92vw);background:#8A2A1F;color:#fff;padding:12px 16px;" +
          "border-radius:10px;font:500 14px/1.45 system-ui,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.28);",
      );
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(saveWarning._t);
    saveWarning._t = setTimeout(function () {
      if (el) el.hidden = true;
    }, 7000);
  }

  /* Pull each item's photos out of its own document. */
  /* reads the packed thumbnails (see savePacks): a few documents instead of
     one read per item, so the Inventory opens fast even on a slow connection */
  async function loadPacksMap() {
    try {
      var idx = await storeGet(PACK_INDEX, null);
      var count = (idx && Number(idx.count)) || 0;
      var parts = await Promise.all(
        Array.from({ length: count }, function (_, i) {
          return storeGet(PACK_PREFIX + (i + 1), null);
        }),
      );
      var map = {};
      parts.forEach(function (p) {
        if (p && typeof p === "object") {
          Object.keys(p).forEach(function (id) {
            map[id] = p[id];
          });
        }
      });
      return map;
    } catch (e) {
      return {};
    }
  }
  async function hydrateItemImages(items) {
    if (!Array.isArray(items)) return items;
    var packMap = await loadPacksMap();
    await Promise.all(
      items.map(async function (it) {
        if (Array.isArray(it.images) && it.images.length) {
          /* legacy item that still has photos inline - leave as is,
             saveItems() below will migrate it out on the next save */
          savedImagesCache[it.id] = "";
          return;
        }
        if (it.hasPhoto === false) {
          it.images = [];
          it.img = "";
          savedImagesCache[it.id] = JSON.stringify([]);
          return;
        }
        /* FAST PATH: only the small thumbnail (one small document per item)
           is loaded now, so the list appears at once. The full-size photos
           are loaded later, only when the item is opened for editing
           (see openItemModal). Until then the item is "lazy": it has no
           images array, and saveItems() leaves its photo documents alone. */
        var packed = packMap[String(it.id)];
        var thumbs = Array.isArray(packed) && packed.length ? packed : await storeGet(thumbKey(it.id), null);
        var thumbList = Array.isArray(thumbs) ? thumbs.filter(Boolean) : [];
        if (thumbList.length) {
          thumbCache[it.id] = thumbList;
          it.images = [];
          it.img = thumbList[0];
          it.thumbOnly = true;
          it.photosLazy = true;
          savedImagesCache[it.id] = JSON.stringify([]);
          return;
        }
        /* no thumbnail saved for this item (rare): load its photos as before */
        var imgs = await loadPhotoSet(it.id);
        if (Array.isArray(imgs) && imgs.length) {
          it.images = imgs;
          it.img = imgs[0];
          it.thumbOnly = false;
          savedImagesCache[it.id] = JSON.stringify(imgs);
        } else {
          it.images = [];
          it.img = "";
          it.thumbOnly = false;
          savedImagesCache[it.id] = JSON.stringify([]);
        }
      }),
    );
    return items;
  }

  /* ================= warehouse login gate =================
     Password itself is never stored in the code. Only its SHA-256
     hash is saved (in Firestore/localStorage via storeGet/storeSet),
     and it's chosen by whoever sets it up on first visit. This blocks
     casual access to the dashboard; it is not bank-grade security
     since everything here runs in the browser. */
  var AUTH_KEY = "warehouseAuth";
  var AUTH_LOCAL_FLAG = LS_PREFIX + "warehouseAuthed";
  var WAREHOUSE_USERNAME = "jskcreation";
  var gate = { mode: "login", error: "", busy: false };

  function isAuthedOnThisDevice() {
    try {
      return window.localStorage.getItem(AUTH_LOCAL_FLAG) === "1";
    } catch (e) {
      return false;
    }
  }
  function setAuthedOnThisDevice(flag) {
    try {
      if (flag) window.localStorage.setItem(AUTH_LOCAL_FLAG, "1");
      else window.localStorage.removeItem(AUTH_LOCAL_FLAG);
    } catch (e) {
      /* ignore */
    }
  }
  /* Plain-JS fallback hash (FNV-1a based, stretched) used only when
     crypto.subtle is unavailable — e.g. the site is being served over
     plain HTTP instead of HTTPS, where browsers disable the Web Crypto
     API. Without this fallback, login/setup would silently hang forever
     since crypto.subtle.digest() would throw on an undefined object. */
  function fallbackHashHex(text) {
    var str = "jsk-salt-" + text;
    var h1 = 0x811c9dc5,
      h2 = 0x811c9dc5;
    for (var round = 0; round < 5000; round++) {
      for (var i = 0; i < str.length; i++) {
        var c = str.charCodeAt(i);
        h1 ^= c;
        h1 = (h1 * 16777619) >>> 0;
        h2 ^= c + round;
        h2 = (h2 * 2166136261) >>> 0;
      }
      str = h1.toString(16) + h2.toString(16);
    }
    return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0"));
  }

  async function sha256Hex(text) {
    try {
      if (!window.crypto || !window.crypto.subtle) {
        throw new Error("crypto.subtle unavailable (page not on HTTPS)");
      }
      var data = new TextEncoder().encode(text);
      var hashBuf = await crypto.subtle.digest("SHA-256", data);
      var bytes = Array.from(new Uint8Array(hashBuf));
      return bytes
        .map(function (b) {
          return b.toString(16).padStart(2, "0");
        })
        .join("");
    } catch (e) {
      console.warn(
        "sha256 via crypto.subtle failed, using fallback hash. " +
          "This usually means the page isn't served over HTTPS.",
        e,
      );
      return "fb:" + fallbackHashHex(text);
    }
  }

  function renderGate() {
    var isSetup = gate.mode === "setup";
    var title = isSetup ? "Set Up Warehouse Password" : "Warehouse Login";
    var sub = isSetup
      ? "One-time setup — choose a password to protect this dashboard. Only people who know it will be able to log in."
      : "Enter your username and password to continue.";
    var fields = isSetup
      ? '<div class="field"><label>Username</label><input type="text" value="' +
        esc(WAREHOUSE_USERNAME) +
        '" readonly></div>' +
        '<div class="field"><label>Choose Password</label><input type="password" id="gatePass" autocomplete="new-password" required minlength="4"></div>' +
        '<div class="field"><label>Confirm Password</label><input type="password" id="gateConfirmPass" autocomplete="new-password" required minlength="4"></div>'
      : '<div class="field"><label>Username</label><input type="text" id="gateUser" autocomplete="username" required></div>' +
        '<div class="field"><label>Password</label><input type="password" id="gatePass" autocomplete="current-password" required></div>';

    return (
      '<div class="gate-wrap">' +
      '<form id="gate-form" class="gate-card">' +
      '<div style="display:flex;align-items:center;gap:10px;"><img src="logo-mark.png" alt="JSK Creation" class="brand-mark"><small style="color:var(--gold-soft);background:var(--maroon);display:inline-block;padding:2px 8px;border-radius:4px;">Warehouse Access</small></div>' +
      '<h2 class="display" style="margin:18px 0 4px;">' +
      title +
      "</h2>" +
      '<p class="muted" style="margin:0 0 18px;">' +
      sub +
      "</p>" +
      fields +
      (gate.error
        ? '<p class="gate-error">' + esc(gate.error) + "</p>"
        : "") +
      '<button type="submit" class="btn btn-primary" id="gateSubmitBtn" style="width:100%;justify-content:center;margin-top:6px;">' +
      (isSetup ? "Set Password &amp; Continue" : "Login") +
      "</button>" +
      '<a href="index.html" class="back-to-store" style="display:block;text-align:center;margin-top:16px;position:static;">&larr; Back to Store</a>' +
      "</form>" +
      "</div>"
    );
  }

  function showGate() {
    document.getElementById("app").innerHTML = renderGate();
    bindGateEvents();
  }

  function bindGateEvents() {
    var form = document.getElementById("gate-form");
    if (!form) return;
    function submitGate() {
      if (gate.busy) return;
      var btn = document.getElementById("gateSubmitBtn");
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Please wait…";
      }
      if (gate.mode === "setup") handleSetupSubmit();
      else handleLoginSubmit();
    }
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      submitGate();
    });
    /* make Enter work in every field, even if the browser's autofill or
       password manager swallows the normal form submit */
    form.querySelectorAll("input").forEach(function (inp) {
      inp.addEventListener("keydown", function (e) {
        if (e.key === "Enter" && !e.isComposing) {
          e.preventDefault();
          submitGate();
        }
      });
    });
    var first = form.querySelector("input:not([readonly])");
    if (first) first.focus();
  }

  async function handleSetupSubmit() {
    var pass = document.getElementById("gatePass").value;
    var confirm = document.getElementById("gateConfirmPass").value;
    if (!pass || pass.length < 4) {
      gate.error = "Password kam se kam 4 characters ka hona chahiye.";
      showGate();
      return;
    }
    if (pass !== confirm) {
      gate.error = "Dono password match nahi ho rahe.";
      showGate();
      return;
    }
    gate.busy = true;
    try {
      var hash = await sha256Hex(pass);
      await storeSet(AUTH_KEY, { passwordHash: hash });
      setAuthedOnThisDevice(true);
      gate.busy = false;
      init();
    } catch (e) {
      console.error("Setup failed:", e);
      gate.busy = false;
      gate.error = "Kuch ghalat ho gaya, dobara koshish karein.";
      showGate();
    }
  }

  async function handleLoginSubmit() {
    var user = document.getElementById("gateUser").value.trim().toLowerCase();
    var pass = document.getElementById("gatePass").value;
    gate.busy = true;
    try {
      /* kick off the app-data fetch at the same time as the password
         check, instead of waiting for login to finish first — the two
         network round-trips happen together instead of back-to-back */
      var dataPromise = fetchAppData();
      var auth = await storeGet(AUTH_KEY, null);
      var hash = await sha256Hex(pass || "");
      gate.busy = false;
      if (
        !auth ||
        user !== WAREHOUSE_USERNAME ||
        hash !== auth.passwordHash
      ) {
        gate.error = "Galat username ya password.";
        showGate();
        return;
      }
      gate.error = "";
      setAuthedOnThisDevice(true);
      init(dataPromise);
    } catch (e) {
      console.error("Login failed:", e);
      gate.busy = false;
      gate.error = "Kuch ghalat ho gaya, dobara koshish karein.";
      showGate();
    }
  }

  async function boot() {
    var auth = await storeGet(AUTH_KEY, null);
    if (!auth || !auth.passwordHash) {
      gate.mode = "setup";
      showGate();
      return;
    }
    /* Always ask for the password on every fresh visit to the warehouse
       page (including coming back via "Back to Store"), even if this
       device logged in successfully before. */
    gate.mode = "login";
    showGate();
  }

  async function submitChangePassword() {
    var current = document.getElementById("cpCurrent").value;
    var next = document.getElementById("cpNew").value;
    var confirm = document.getElementById("cpConfirm").value;
    var auth = await storeGet(AUTH_KEY, null);
    var currentHash = await sha256Hex(current || "");
    if (!auth || currentHash !== auth.passwordHash) {
      state.modal = {
        type: "changePassword",
        payload: { error: "Current password galat hai." },
      };
      render();
      return;
    }
    if (!next || next.length < 4) {
      state.modal = {
        type: "changePassword",
        payload: { error: "New password kam se kam 4 characters ka ho." },
      };
      render();
      return;
    }
    if (next !== confirm) {
      state.modal = {
        type: "changePassword",
        payload: { error: "Naye password match nahi ho rahe." },
      };
      render();
      return;
    }
    var newHash = await sha256Hex(next);
    await storeSet(AUTH_KEY, { passwordHash: newHash });
    state.modal = null;
    render();
  }

  function logout() {
    setAuthedOnThisDevice(false);
    gate.mode = "login";
    gate.error = "";
    showGate();
  }

  /* ================= state ================= */
  var state = {
    view: "dashboard",
    preBookingOn: true,
    items: [],
    invoices: [],
    orders: [],
    ordersSubscribed: false,
    invoiceCounter: 1000,
    modal: null,
    draft: null,
    activeInvoiceId: null,
    activeItemId: null,
    clientFilter: null,
    monthFilter: null,
    rangeFilter: null,
    formErrors: null,
    editingInvoiceId: null,
    editingSnapshot: null,
    activeComboLine: null,
    pendingLineForNewItem: null,
    itemSearchQuery: "",
    clientSearchQuery: "",
    bulkDraft: null,
    editingBatchId: null,
    editingBatchSnapshot: null,
    activeBatchId: null,
    earningsRangeFrom: "",
    earningsRangeTo: "",
  };

  var PALETTE = [
    "#6C1E3C",
    "#0F6E6E",
    "#C9973B",
    "#3E5C76",
    "#7A4A9E",
    "#1F6E43",
    "#A23B2E",
    "#2E4A6B",
  ];
  function colorFor(name) {
    var str = name || "?";
    var hash = 0;
    for (var i = 0; i < str.length; i++) {
      hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
    }
    return PALETTE[hash % PALETTE.length];
  }
  function initials(name) {
    var parts = (name || "?").trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return "?";
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }

  var UNIT_LABELS = {
    pc: "pc",
    pair: "pair",
    packet: "packet",
    yard: "yard",
    gram: "gram",
    set: "set",
  };
  function unitLabel(unit) {
    return UNIT_LABELS[unit] || "pc";
  }
  var CATEGORY_LABELS = {
    tulip: "Tulip",
    moon: "Moon",
    lotus: "Lotus",
    kundan: "Kundan",
    "ghanthan-mala": "Ghanthan Mala",
    connectors: "Connectors",
    minakari: "Minakari",
    chains: "Chains",
    stones: "Stones",
  };
  function categoryLabel(cat) {
    var found =
      state.categories &&
      state.categories.find(function (c) {
        return c.id === cat;
      });
    if (found) return found.label;
    return CATEGORY_LABELS[cat] || "Tulip";
  }
  function slugify(str) {
    var base = String(str || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return base || "category";
  }
  function fmtMoney(n) {
    n = Number(n) || 0;
    return "Rs. " + n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }
  function fmtDate(iso) {
    if (!iso) return "";
    var d = new Date(iso + "T00:00:00");
    return d.toLocaleDateString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
  }
  function uid() {
    return (
      "id" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7)
    );
  }

  /* filters items for the item combobox: matches whose NAME or any WORD in the
     name starts with the query are ranked first, plain substring matches after */
  function comboFilter(items, query) {
    var q = (query || "").trim().toLowerCase();
    if (!q) return items;
    var starts = [],
      contains = [];
    items.forEach(function (i) {
      var nameLower = i.name.toLowerCase();
      var words = nameLower.split(/\s+/);
      if (
        words.some(function (w) {
          return w.indexOf(q) === 0;
        })
      ) {
        starts.push(i);
      } else if (nameLower.indexOf(q) > -1) {
        contains.push(i);
      }
    });
    return starts.concat(contains);
  }

  /* re-renders the whole app while keeping the currently focused search/combo
     input focused (and its cursor position), since render() replaces all HTML */
  function withPreservedFocus(renderFn) {
    var active = document.activeElement;
    var selector = null,
      selStart = null,
      selEnd = null;
    var trackAttrs = ["data-combo-input", "data-item-search", "data-client-search"];
    if (active) {
      for (var i = 0; i < trackAttrs.length; i++) {
        if (active.hasAttribute(trackAttrs[i])) {
          var val = active.getAttribute(trackAttrs[i]);
          selector = val
            ? "[" + trackAttrs[i] + '="' + val.replace(/"/g, '\\"') + '"]'
            : "[" + trackAttrs[i] + "]";
          break;
        }
      }
      try {
        selStart = active.selectionStart;
        selEnd = active.selectionEnd;
      } catch (e) {}
    }
    renderFn();
    if (selector) {
      var el = document.querySelector(selector);
      if (el) {
        el.focus();
        if (selStart != null) {
          try {
            el.setSelectionRange(selStart, selEnd);
          } catch (e) {}
        }
      }
    }
  }

  /* thumbnail markup for an item/line: real picture if provided, else a monogram badge */
/* Photos are saved as very long "data:" text. Putting that text into the page
   again and again is slow, so each photo is turned into a short blob: link
   once and the same link is reused. */
var fastSrcCache = new Map();
function fastSrc(src) {
  if (typeof src !== "string" || src.indexOf("data:image/") !== 0) return src;
  var url = fastSrcCache.get(src);
  if (!url) {
    try {
      var comma = src.indexOf(",");
      var type = src.slice(5, src.indexOf(";"));
      var bin = atob(src.slice(comma + 1));
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      url = URL.createObjectURL(new Blob([bytes], { type: type }));
    } catch (e) {
      url = src;
    }
    fastSrcCache.set(src, url);
  }
  return url;
}

  function thumbHTML(entity, size) {
    size = size || 36;
    var style = "width:" + size + "px;height:" + size + "px;";
    if (!entity.img && entity.itemId) {
      var srcItem = (state.items || []).find(function (i) {
        return i.id === entity.itemId;
      });
      // a line that picked a colour shows THAT colour's photo
      var colourPic = srcItem ? colorPhotoSrc(srcItem, lineColour(srcItem, entity)) : "";
      var pic = colourPic || (srcItem && srcItem.img);
      if (pic) entity = Object.assign({}, entity, { img: pic });
    }
    if (entity.img) {
      return (
        '<div class="thumb" style="' +
        style +
        '"><img src="' +
        esc(fastSrc(entity.img)) +
        '" alt=""' +
        (size <= 24 ? ' loading="lazy"' : "") +
        ' decoding="async" onerror="this.parentElement.innerHTML=\'' +
        initials(entity.name) +
        "';this.parentElement.style.background='" +
        colorFor(entity.name) +
        "';\"></div>"
      );
    }
    var bg = entity.color || colorFor(entity.name);
    return (
      '<div class="thumb" style="' +
      style +
      ";background:" +
      bg +
      ';">' +
      initials(entity.name) +
      "</div>"
    );
  }

  /* Shrinks an image in several halving steps instead of one big jump.
     One huge jump (e.g. 4000px -> 1000px) makes browsers skip pixels and
     the photo comes out soft; halving keeps it crisp. */
  function resizeToCanvas(img, ow, oh, side) {
    var scale = Math.min(1, side / Math.max(ow, oh));
    var tw = Math.max(1, Math.round(ow * scale));
    var th = Math.max(1, Math.round(oh * scale));
    var src = img;
    var cw = ow;
    var ch = oh;
    while (cw / 2 >= tw && ch / 2 >= th) {
      var nw = Math.max(1, Math.round(cw / 2));
      var nh = Math.max(1, Math.round(ch / 2));
      var tmp = document.createElement("canvas");
      tmp.width = nw;
      tmp.height = nh;
      var tctx = tmp.getContext("2d");
      tctx.imageSmoothingEnabled = true;
      tctx.imageSmoothingQuality = "high";
      tctx.drawImage(src, 0, 0, nw, nh);
      src = tmp;
      cw = nw;
      ch = nh;
    }
    var canvas = document.createElement("canvas");
    canvas.width = tw;
    canvas.height = th;
    var ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, tw, th);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(src, 0, 0, tw, th);
    return canvas;
  }
  /* WebP gives the same look in ~30% fewer bytes, so photos can stay
     bigger/sharper under the size limit. Browsers that can't make WebP
     (older Safari) silently get JPEG instead. */
  var CAN_WEBP = (function () {
    try {
      var c = document.createElement("canvas");
      c.width = c.height = 1;
      return c.toDataURL("image/webp").indexOf("data:image/webp") === 0;
    } catch (e) {
      return false;
    }
  })();
  function canvasToData(canvas, q) {
    return CAN_WEBP ? canvas.toDataURL("image/webp", q) : canvas.toDataURL("image/jpeg", q);
  }

  /* Resize + compress a picked image file to a JPEG data URL so it can
     sync through Firestore without blowing the document size limit. */
  function compressImageFile(file, maxSide, quality) {
    maxSide = maxSide || 800;
    quality = quality == null ? 0.72 : quality;
    return new Promise(function (resolve, reject) {
      if (!file || !/^image\//.test(file.type || "")) {
        reject(new Error("Please choose an image file (JPG, PNG, or WebP)."));
        return;
      }
      if (file.size > 12 * 1024 * 1024) {
        reject(new Error("Image is too large. Please use a file under 12 MB."));
        return;
      }
      var reader = new FileReader();
      reader.onerror = function () {
        reject(new Error("Could not read that file."));
      };
      reader.onload = function () {
        var img = new Image();
        img.onerror = function () {
          reject(new Error("Could not open that image."));
        };
        img.onload = function () {
          var ow = img.naturalWidth || img.width;
          var oh = img.naturalHeight || img.height;
          /* Hard ceiling per photo. 4 photos x 200 KB stays comfortably
             under Firestore's 1 MB per-document limit. */
          var MAX_CHARS = 225 * 1024;
          /* Sharpness comes mostly from resolution, so keep the photo
             large (card photos show at ~230-450px on phones/retina) and
             lower the JPEG quality first. Only shrink the size as a last
             resort — the old order shrank to 400px quickly, which is
             what made photos look blurry on the website. */
          var steps = [
            [1600, 0.85],
            [1600, 0.78],
            [1400, 0.78],
            [1400, 0.7],
            [1200, 0.7],
            [1200, 0.62],
            [1000, 0.62],
            [1000, 0.55],
            [900, 0.5],
            [800, 0.5],
            [700, 0.45],
          ];
          function renderAt(side, q) {
            return canvasToData(resizeToCanvas(img, ow, oh, side), q);
          }
          try {
            var out = "";
            for (var i = 0; i < steps.length; i++) {
              out = renderAt(steps[i][0], steps[i][1]);
              if (out.length <= MAX_CHARS) break;
            }
            if (out.length > MAX_CHARS) {
              reject(
                new Error(
                  "That photo stays too heavy even after compressing. Please crop it or use a smaller one.",
                ),
              );
              return;
            }
            resolve(out);
          } catch (e) {
            reject(new Error("Could not process that image."));
          }
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  /* ===== per-colour / per-size stock =====
     A colour or size option can carry its own "qty" (pcs in stock). When a
     colour/size is picked on an invoice line, that option's stock is checked
     and reduced together with the item's total stock. Options with no qty
     are simply not counted separately. */
  function optKey(v) {
    return String(v || "").trim().toLowerCase();
  }
  function findOpt(list, key, field) {
    if (!key || !list) return null;
    var k = optKey(key);
    for (var i = 0; i < list.length; i++) {
      if (optKey(list[i][field]) === k) return list[i];
    }
    return null;
  }
  function optHasQty(o) {
    return !!o && o.qty != null && o.qty !== "" && isFinite(Number(o.qty));
  }
  function colorOptOf(item, name) {
    return item ? findOpt(item.colorOptions, name, "name") : null;
  }
  // photo of a colour: "photo" is a position in item.images (1-4), 0 = none
  function colorPhotoSrc(item, colorName) {
    var o = colorOptOf(item, colorName);
    var n = o ? Number(o.photo) || 0 : 0;
    if (!n) return "";
    return (item.images || [])[n - 1] || (thumbCache[item.id] || [])[n - 1] || (lineShots[item.id] || [])[n - 1] || "";
  }
  /* The warehouse opens with small thumbnails only. Fetch every photo's
     thumbnail for items on a bill, so the picked colour can be shown. */
  var lineShots = {};
  var lineShotsAsked = {};
  function ensureLineShots(lines) {
    (lines || []).forEach(function (l) {
      var it = l.itemId && resolveLineItem(l);
      if (!it) return;
      var c = colorOptOf(it, lineColour(it, l));
      var n = c ? Number(c.photo) || 0 : 0;
      var key = it.id + ":" + n;
      if (!n || colorPhotoSrc(it, c.name) || lineShotsAsked[key]) return;
      lineShotsAsked[key] = true;
      storeGet(thumbKey(it.id), null)
        .then(function (t) {
          return Array.isArray(t) && t[n - 1] ? t : loadPhotoSet(it.id);
        })
        .then(function (list) {
          if (!Array.isArray(list) || !list[n - 1]) return;
          lineShots[it.id] = list;
          render();
        })
        .catch(function () {});
    });
  }
  function lineColour(item, l) {
    if (l.colorPick) return l.colorPick;
    return variantParts(l.variant).filter(function (p) { return colorOptOf(item, p); })[0] || "";
  }
  function sizeOptOf(item, label) {
    return item ? findOpt(item.sizeOptions, label, "label") : null;
  }
  // sign +1 puts a line's pieces back into stock, -1 takes them out
  function adjustStock(item, l, sign) {
    var q = Number(l.qty) || 0;
    item.qty = Math.max(0, item.qty + sign * q);
    [colorOptOf(item, l.colorPick), sizeOptOf(item, l.sizePick)].forEach(function (o) {
      if (optHasQty(o)) o.qty = Math.max(0, Number(o.qty) + sign * q);
    });
  }
  // the pack part of a label ("3 Pc"), without the colour/size that were picked
  function linePackLabel(l) {
    return l.variantBase !== undefined ? l.variantBase : l.variant || "";
  }
  function lineVariantLabel(l, item) {
    if (l.variantBase === undefined && !l.colorPick && !l.sizePick) return l.variant || "";
    var base = l.variantBase;
    if (base === undefined) {
      base = variantParts(l.variant)
        .filter(function (p) {
          return !colorOptOf(item, p) && !sizeOptOf(item, p);
        })
        .join(" · ");
    }
    return [base, l.sizePick, l.colorPick].filter(Boolean).join(" · ");
  }
  // website orders arrive as "3 Pc · 6mm · Green": work out the colour/size
  function hydratePicksFromVariant(item, line) {
    if (!item || !line.variant) return;
    // drop placeholder pack labels ("1 pc", "Standard") from the saved label
    var parts = variantParts(line.variant);
    line.variant = parts.join(" · ");
    parts.forEach(function (p) {
      var c = colorOptOf(item, p);
      var z = sizeOptOf(item, p);
      if (c && !line.colorPick) line.colorPick = c.name;
      else if (z && !line.sizePick) line.sizePick = z.label;
    });
    if (line.colorPick || line.sizePick) {
      line.variantBase = variantParts(line.variant)
        .filter(function (p) {
          return !colorOptOf(item, p) && !sizeOptOf(item, p);
        })
        .join(" · ");
    }
  }
  function hydratePicks(line) {
    var item = state.items.find(function (i) {
      return i.id === line.itemId;
    });
    hydratePicksFromVariant(item, line);
    return line;
  }
  function optStockText(o) {
    return optHasQty(o) ? " — " + Number(o.qty) + " pcs left" : "";
  }
  function lineOptionsHtml(l, item) {
    if (!item) return "";
    var hasC = item.colorOptions && item.colorOptions.length;
    var hasS = item.sizeOptions && item.sizeOptions.length;
    if (!hasC && !hasS) return "";
    var html = '<div class="line-opts">';
    if (hasS) {
      html += '<select data-line="' + l.id + '" data-field="sizePick" title="Size"><option value="">Select size</option>';
      item.sizeOptions.forEach(function (o) {
        var out = optHasQty(o) && Number(o.qty) <= 0 && optKey(o.label) !== optKey(l.sizePick);
        html +=
          '<option value="' + esc(o.label) + '"' +
          (optKey(o.label) === optKey(l.sizePick) ? " selected" : "") +
          (out ? " disabled" : "") + ">" +
          esc(o.label) + (out ? " — out of stock" : optStockText(o)) + "</option>";
      });
      html += "</select>";
    }
    if (hasC) {
      html += '<select data-line="' + l.id + '" data-field="colorPick" title="Colour"><option value="">Select colour</option>';
      item.colorOptions.forEach(function (o) {
        var out = optHasQty(o) && Number(o.qty) <= 0 && optKey(o.name) !== optKey(l.colorPick);
        html +=
          '<option value="' + esc(o.name) + '"' +
          (optKey(o.name) === optKey(l.colorPick) ? " selected" : "") +
          (out ? " disabled" : "") + ">" +
          esc(o.name) + (out ? " — out of stock" : optStockText(o)) + "</option>";
      });
      html += "</select>";
    }
    return html + "</div>";
  }

  function optionRowsHtml(rows, prefix, placeholder) {
    rows = rows && rows.length ? rows : [];
    return rows
      .map(function (o) {
        return (
          '<div class="opt-row" data-opt-row>' +
          '<input type="text" name="' + prefix + 'Label[]" value="' +
          esc(o.label || "") +
          '" placeholder="' + esc(placeholder || "Label") + '" class="opt-label-input">' +
          '<div class="prefix-input opt-price-input"><span class="prefix-tag">Rs.</span><input type="number" min="0" step="1" name="' +
          prefix + 'Price[]" value="' +
          (o.price != null && o.price !== "" ? o.price : "") +
          '" placeholder="Price"></div>' +
          (prefix === "size"
            ? '<input type="number" min="0" step="1" name="sizeQty[]" class="opt-qty-input" value="' +
              (optHasQty(o) ? Number(o.qty) : "") +
              '" placeholder="Pcs" title="Pieces in stock of this size">'
            : "") +
          '<button type="button" class="btn btn-ghost opt-row-remove" data-remove-opt-row aria-label="Remove">&times;</button>' +
          "</div>"
        );
      })
      .join("");
  }
  /* Colours are typed as plain names ("Green", "Rani pink"...). The swatch is
     worked out from the name automatically, so nobody has to pick a colour
     from a colour wheel. */
  var COLOR_WORDS = {
    red: "#D32F2F", maroon: "#800000", burgundy: "#800020", wine: "#722F37", crimson: "#C2132F",
    pink: "#F06292", "hot pink": "#FF4F9A", "baby pink": "#F6C6D3", "light pink": "#F8BBD0",
    "rani pink": "#E0218A", rani: "#E0218A", gulabi: "#F06292", magenta: "#C2185B", fuchsia: "#D81B8C",
    "rose pink": "#E88AA5", rose: "#E0587A", peach: "#FFCBA4", coral: "#FF7F50", salmon: "#FA8072",
    orange: "#F57C00", narangi: "#F57C00", "dark orange": "#E65100",
    yellow: "#F9C80E", lemon: "#F7E04B", mustard: "#D8A31A", peela: "#F9C80E", zard: "#F9C80E",
    gold: "#D4AF37", golden: "#D4AF37", sunehri: "#D4AF37", "antique gold": "#B8842E", "light gold": "#E6CF7A",
    "rose gold": "#B76E79", copper: "#B87333", bronze: "#9C6B30", brass: "#B5A642",
    silver: "#C7C9CF", chandi: "#C7C9CF", grey: "#8E8E93", gray: "#8E8E93", "dark grey": "#555559", "light grey": "#C9C9CE",
    black: "#1A1A1A", kala: "#1A1A1A", white: "#FFFFFF", safed: "#FFFFFF", "off white": "#F5F1E6",
    ivory: "#F6F0DC", cream: "#F4EAD0", pearl: "#F2EDE4", "pearl white": "#F4F0E8", beige: "#D9C7A3", skin: "#E3BE9E", tan: "#D2B48C",
    brown: "#6D4C41", coffee: "#5A3A2A", chocolate: "#4E2A1A",
    green: "#2E7D32", hara: "#2E7D32", sabz: "#2E7D32", "light green": "#8BC34A", "dark green": "#1B5E20",
    "parrot green": "#43B02A", "bottle green": "#006A4E", "emerald green": "#0B7A4B", mehndi: "#8A9A5B", "mehndi green": "#8A9A5B",
    olive: "#808000", mint: "#98E3C0", "sea green": "#2E8B6E", lime: "#9CCC2A",
    blue: "#1E66D0", neela: "#1E66D0", "royal blue": "#274BDB", navy: "#1F2A5A", "navy blue": "#1F2A5A",
    "sky blue": "#6EC1F0", "baby blue": "#BFE3F5", "light blue": "#90CAF9", "dark blue": "#0D2C6B",
    firozi: "#19B5C9", turquoise: "#1BB6B0", teal: "#0F8B8D", aqua: "#4DD0E1", "ice blue": "#CDEFF7",
    purple: "#7B1FA2", jamni: "#7B1FA2", violet: "#6A3FC7", lavender: "#B39DDB", lilac: "#C8A2D6", mauve: "#B58CA8", onion: "#B45A7A", "onion pink": "#B45A7A"
  };
  var COLOR_MULTI = "linear-gradient(135deg,#E53935,#FDD835,#43A047,#1E88E5)";
  function colorHexFor(name) {
    var n = String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
    if (!n) return "#E5DED2";
    if (/^(multi|mix|mixed|rainbow|assorted)/.test(n)) return COLOR_MULTI;
    if (COLOR_WORDS[n]) return COLOR_WORDS[n];
    var words = n.split(" ");
    // "Light Green" style combinations not listed: try the last, then first word
    for (var i = words.length - 1; i >= 0; i--) {
      if (COLOR_WORDS[words[i]]) return COLOR_WORDS[words[i]];
    }
    // any standard web colour name (e.g. "tomato", "orchid")
    try {
      var cv = document.createElement("canvas").getContext("2d");
      for (var j = words.length - 1; j >= -1; j--) {
        var w = j === -1 ? n.replace(/ /g, "") : words[j];
        cv.fillStyle = "#010203";
        cv.fillStyle = w;
        if (cv.fillStyle !== "#010203") return cv.fillStyle;
      }
    } catch (e) {}
    // unknown word: a stable colour made from the text, so it still shows something
    var h = 0;
    for (var k = 0; k < n.length; k++) h = (h * 31 + n.charCodeAt(k)) % 360;
    return "hsl(" + h + ",45%,55%)";
  }
  /* photo slot numbers shown in the item form (grows with "Add another photo") */
  function photoSlotNums() {
    var n = (state.itemForm && state.itemForm.photoSlots) || 4;
    var out = [];
    for (var i = 1; i <= n; i++) out.push(i);
    return out;
  }
  function photoSlotHtml(n, val) {
    return (
      '<div class="img-upload-slot">' +
      '<label class="img-upload-preview' + (val ? " has-img" : "") + '" id="imgPreview' + n + '" for="imgFileInput' + n + '">' +
      (val
        ? '<img src="' + esc(val) + '" alt="Preview ' + n + '">'
        : '<span class="img-upload-placeholder">Photo ' + n + "</span>") +
      "</label>" +
      '<div class="img-upload-actions">' +
      '<label class="btn btn-ghost img-browse-btn" for="imgFileInput' + n + '">' + (val ? "Change" : "Choose photo") + "</label>" +
      '<input type="file" id="imgFileInput' + n + '" accept="image/*" hidden>' +
      '<button type="button" class="btn btn-ghost" id="imgClearBtn' + n + '"' + (val ? "" : " hidden") + ">Remove</button>" +
      "</div>" +
      '<input type="hidden" name="img' + n + '" id="imgHidden' + n + '" value="' + esc(val) + '">' +
      "</div>"
    );
  }
  function colorRowsHtml(rows) {
    rows = rows && rows.length ? rows : [];
    return rows
      .map(function (c) {
        var hex = c.name ? colorHexFor(c.name) : c.hex || "#E5DED2";
        var photo = Number(c.photo) || 0;
        return (
          '<div class="opt-row opt-row-color" data-opt-row>' +
          '<input type="text" name="colorName[]" value="' +
          esc(c.name || "") +
          '" placeholder="Type a colour, e.g. Green" class="opt-label-input" autocomplete="off">' +
          '<input type="hidden" name="colorHex[]" value="' + esc(hex) + '">' +
          '<div class="prefix-input opt-price-input"><span class="prefix-tag">Rs.</span><input type="number" min="0" step="1" name="colorPrice[]" value="' +
          (Number(c.price) > 0 ? Number(c.price) : "") +
          '" placeholder="Price" title="Price of this colour (empty = item price)"></div>' +
          '<input type="number" min="0" step="1" name="colorQty[]" class="opt-qty-input" value="' +
          (optHasQty(c) ? Number(c.qty) : "") +
          '" placeholder="Pcs" title="Pieces in stock of this colour">' +
          '<select name="colorPhoto[]" class="color-photo-select" title="Which photo shows this colour">' +
          '<option value="0">No photo</option>' +
          photoSlotNums()
            .map(function (n) {
              return '<option value="' + n + '"' + (photo === n ? " selected" : "") + ">Photo " + n + "</option>";
            })
            .join("") +
          "</select>" +
          '<span class="color-photo-prev" data-color-photo-prev></span>' +
          '<button type="button" class="btn btn-ghost opt-row-remove" data-remove-opt-row aria-label="Remove">&times;</button>' +
          "</div>"
        );
      })
      .join("");
  }
  /* small preview of the photo chosen for each colour */
  function refreshColorPhotoPreviews() {
    document.querySelectorAll("#colorOptRows .opt-row").forEach(function (row) {
      var sel = row.querySelector(".color-photo-select");
      var box = row.querySelector("[data-color-photo-prev]");
      if (!sel || !box) return;
      var hid = document.getElementById("imgHidden" + sel.value);
      box.innerHTML = hid && hid.value ? '<img src="' + esc(hid.value) + '" alt="">' : "";
    });
  }

  function setImgPreview(n, src) {
    var preview = document.getElementById("imgPreview" + n);
    var hidden = document.getElementById("imgHidden" + n);
    var clearBtn = document.getElementById("imgClearBtn" + n);
    var browseBtn = document.querySelector(
      'label.img-browse-btn[for="imgFileInput' + n + '"]',
    );
    if (hidden) hidden.value = src || "";
    refreshColorPhotoPreviews();
    if (clearBtn) clearBtn.hidden = !src;
    if (browseBtn) browseBtn.textContent = src ? "Change" : "Choose photo";
    if (!preview) return;
    if (src) {
      preview.innerHTML = '<img src="' + esc(src) + '" alt="Preview ' + n + '">';
      preview.classList.add("has-img");
    } else {
      preview.innerHTML =
        '<span class="img-upload-placeholder">Photo ' + n + "</span>";
      preview.classList.remove("has-img");
    }
  }

  /* ================= init ================= */
  var DEFAULT_CATEGORIES = [
    { id: "tulip", label: "Tulip", parentId: null },
    { id: "moon", label: "Moon", parentId: null },
    { id: "lotus", label: "Lotus", parentId: null },
    { id: "kundan", label: "Kundan", parentId: null },
    { id: "ghanthan-mala", label: "Ghanthan Mala", parentId: null },
    { id: "connectors", label: "Connectors", parentId: null },
    { id: "minakari", label: "Minakari", parentId: null },
    { id: "chains", label: "Chains", parentId: null },
    { id: "stones", label: "Stones", parentId: null },
  ];
  async function fetchAppData() {
    var results = await Promise.all([
      storeGet("items", null),
      loadInvoices(),
      storeGet("invoiceCounter", 1000),
      storeGet("categories", null),
      storeGet("preBookingOn", true),
    ]);
    var items = results[0];
    var invoices = results[1];
    var counter = results[2];
    var categories = results[3];
    if (!items) {
      items = [
        {
          id: uid(),
          name: "Kundan",
          img: "",
          color: colorFor("Kundan"),
          qty: 12,
          price: 100,
          unit: "pc",
          cat: "kundan",
          desc: "",
          sku: "",
          unitLabel: "",
        },
        {
          id: uid(),
          name: "Chain",
          img: "",
          color: colorFor("Chain"),
          qty: 34,
          price: 100,
          unit: "pc",
          cat: "chains",
          desc: "",
          sku: "",
          unitLabel: "",
        },
        {
          id: uid(),
          name: "Beads",
          img: "",
          color: colorFor("Beads"),
          qty: 56,
          price: 100,
          unit: "packet",
          cat: "tulip",
          desc: "",
          sku: "",
          unitLabel: "",
        },
      ];
      storeSet("items", items);
    }
    if (!categories) {
      categories = DEFAULT_CATEGORIES.slice();
      storeSet("categories", categories);
    }
    /* photos are NOT loaded here any more: the list shows right away and
       init() fills the photos in afterwards (see window.photosReady) */
    return { items: items, invoices: invoices, counter: counter, categories: categories, preBookingOn: results[4] !== false };
  }

  /* One-time write test so a blocked database is reported loudly instead
     of silently eating every save. */
  async function cloudSelfTest() {
    try {
      var fb = await window.firebaseReady;
      if (!fb || !fb.ok) {
        saveWarning(
          "Could not reach the cloud database at all — data is only being kept on this device.",
        );
        return;
      }
      var res = await storeSet("__writeTest", { t: Date.now() });
      if (!res.ok) {
        saveWarning(
          "Cloud database is refusing writes (see console for the exact error). " +
            "Nothing you save will survive on other devices until this is fixed.",
        );
      }
    } catch (e) {
      console.error("Cloud self-test failed:", e);
    }
  }

  async function init(dataPromise) {
    cloudSelfTest();
    var data = await (dataPromise || fetchAppData());
    state.items = data.items;
    state.invoices = slimInvoices(data.invoices);
    state.invoiceCounter = data.counter;
    state.categories = data.categories;
    state.preBookingOn = data.preBookingOn !== false;
    render();
    subscribeOrders();
    syncInvoicesAfterLoad();
    /* photos load in the background; saveItems() waits for this so an
       item can never be saved while its photos are still missing */
    window.photosReady = hydrateItemImages(state.items)
      .catch(function (e) {
        console.warn("Photo load failed:", e);
      })
      .then(function () {
        render();
        setTimeout(backfillThumbs, 4000);
      });
  }

  /* ================= incoming orders (from the website) =================
     Customers placing an order on index.html write a document straight
     into the "orders" Firestore collection. We listen live here so a new
     order shows up on this dashboard (and its badge count) the instant
     it comes in, with no refresh needed. Nothing is billed and no stock
     is touched until a staff member reviews it and clicks "Bill Banayen". */
  async function subscribeOrders() {
    if (state.ordersSubscribed) return;
    try {
      var fb = await window.firebaseReady;
      if (!fb || !fb.ok) {
        console.warn(
          "Orders sync skipped: Firebase did not initialise (offline or blocked).",
        );
        return;
      }
      state.ordersSubscribed = true;
      // no server-side orderBy here on purpose — if a doc from the website
      // is ever missing/mistyped createdAt, Firestore silently excludes it
      // from an orderBy query, which looks exactly like "orders aren't
      // coming in". Sorting client-side after the fact avoids that trap.
      fb.onSnapshot(
        fb.collection(fb.db, "orders"),
        function (snap) {
          state.orders = snap.docs
            .map(function (d) {
              var data = d.data();
              data.id = d.id;
              return data;
            })
            .sort(function (a, b) {
              var ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
              var tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
              return tb - ta;
            });
          // a new order arriving must not wipe a half-filled item form
          if (state.view !== "item-form") render();
        },
        function (err) {
          console.error(
            "Orders live sync failed — this is almost always a Firestore " +
              "Security Rules problem (the 'orders' collection needs to " +
              "allow read/list, not just create, or the Warehouse can " +
              "never see what customers submit):",
            err && err.code,
            err,
          );
        },
      );
    } catch (e) {
      console.error("Could not subscribe to orders:", e);
    }
  }

  function pendingOrders() {
    return state.orders.filter(function (o) {
      return o.status === "pending";
    });
  }

  async function setOrderStatus(orderId, status, extra) {
    var order = state.orders.find(function (o) {
      return o.id === orderId;
    });
    if (order) order.status = status;
    try {
      var fb = await window.firebaseReady;
      if (fb && fb.ok) {
        var ref = fb.doc(fb.db, "orders", orderId);
        await fb.updateDoc(
          ref,
          Object.assign({ status: status }, extra || {}),
        );
      }
    } catch (e) {
      console.warn("Could not update order status:", e);
    }
  }

  function dismissOrder(orderId) {
    setOrderStatus(orderId, "dismissed");
    render();
  }

  /* The item a draft or invoice line refers to. Item ids can go stale (an
     item deleted and added again gets a new id, and an old website order
     still carries the old one), so fall back to the item's name. */
  function resolveLineItem(l) {
    var byId = state.items.find(function (i) {
      return i.id === l.itemId;
    });
    if (byId) return byId;
    var want = String(l.query || l.name || "").trim().toLowerCase();
    if (!want) return null;
    return (
      state.items.find(function (i) {
        return String(i.name || "").trim().toLowerCase() === want;
      }) || null
    );
  }
  function billOrder(orderId) {
    var order = state.orders.find(function (o) {
      return o.id === orderId;
    });
    if (!order) return;
    state.invoiceCounter += 1;
    var cust = order.customer || {};
    var addressBits = [cust.address, cust.city].filter(Boolean).join(", ");
    state.draft = {
      invoiceNo: "JSK-" + state.invoiceCounter,
      deliveryCharges: 0,
      date: new Date().toISOString().slice(0, 10),
      clientName: cust.name || "",
      phone: cust.phone || "",
      address: addressBits,
      lines: (order.lines || []).map(function (l) {
        var found = resolveLineItem({ itemId: l.itemId, name: l.name });
        return hydratePicks({
          id: uid(),
          itemId: found ? found.id : l.itemId,
          qty: l.qty,
          query: l.name || "",
          // keep the pack price the customer actually saw/selected on the
          // website, so billing this order doesn't fall back to the item's
          // single-piece price when it was really a multi-piece pack.
          price: typeof l.price === "number" ? l.price : undefined,
          variant: l.variant || "",
        });
      }),
      sourceOrderId: order.id,
    };
    state.editingInvoiceId = null;
    state.editingSnapshot = null;
    state.view = "new-invoice";
    render();
  }

  async function saveItems() {
    /* never save before the photos are loaded, or they would be wiped */
    if (window.photosReady) await window.photosReady;
    /* photos first, one document per item, and only the ones that changed */
    var failed = 0;
    var tasks = [];
    state.items.forEach(function (it) {
      var imgs = (it.images || []).filter(Boolean);
      var json = JSON.stringify(imgs);
      if (savedImagesCache[it.id] === json) return;
      // stamp a version so the website knows when to re-download this
      // item's photos (it keeps a copy on the visitor's device otherwise)
      var h = 2166136261;
      for (var ci = 0; ci < json.length; ci++) {
        h ^= json.charCodeAt(ci);
        h = Math.imul(h, 16777619) >>> 0;
      }
      it.photoVer = imgs.length ? h.toString(36) + "-" + json.length : "";
      tasks.push(saveThumbFor(it));
      tasks.push(
        savePhotoSet(it.id, imgs).then(function (r) {
          if (r && r.ok) savedImagesCache[it.id] = json;
          else failed++;
        }),
      );
    });
    await Promise.all(tasks);

    /* then the item list itself, without any base64 in it */
    var stripped = state.items.map(function (it) {
      var copy = {};
      for (var k in it) {
        if (Object.prototype.hasOwnProperty.call(it, k)) copy[k] = it[k];
      }
      copy.images = [];
      copy.img = "";
      /* keep hasPhoto true while the item only has its saved thumbnail on
         screen, so a save never marks a photographed item as photo-less */
      copy.hasPhoto =
        (it.images || []).filter(Boolean).length > 0 || it.thumbOnly === true;
      /* display-only flags, never stored */
      delete copy.photosLazy;
      delete copy.thumbOnly;
      return copy;
    });
    await savePacks();
    var res = await storeSet("items", stripped);
    if (failed || (res && !res.ok)) {
      saveWarning(
        "Photos saved on this device only — the cloud save was rejected. " +
          "Open the browser console (F12) and check the Firestore error, " +
          "usually it is the database security rules blocking writes.",
      );
    }
  }
  async function saveCategories() {
    await storeSet("categories", state.categories);
  }
  /* Invoices used to carry a copy of each item's photo (base64) on every
     line. All invoices live in ONE cloud document (1 MB limit), so after a
     handful of invoices the save was rejected and the invoices stayed on
     that one phone only — other devices never saw them. Lines now keep only
     the item id; the photo is looked up from the item when displayed. */
  function slimInvoices(list) {
    (list || []).forEach(function (inv) {
      (inv.lines || []).forEach(function (l) {
        if (l.img && String(l.img).indexOf("data:") === 0) l.img = "";
      });
    });
    return list;
  }
  /* ----- invoice storage -----
     Each invoice is its own cloud document ("inv_<id>"). Before, ALL
     invoices shared one document, so (1) it hit Firestore's 1 MB limit and
     (2) two devices saving at different times overwrote each other's
     invoices — whichever device saved last "won". Separate documents can't
     overwrite each other, so every device ends up with every invoice. */
  var INV_PREFIX = "inv_";
  var savedInvJson = {}; // invoice id -> JSON last known to be in the cloud
  var invoicesPerDoc = false;
  var legacyInvoiceDocExists = false;

  function invNumber(inv) {
    var m = /(\d+)\s*$/.exec((inv && inv.invoiceNo) || "");
    return m ? Number(m[1]) : 0;
  }
  function sortInvoices(list) {
    return list.sort(function (a, b) {
      return invNumber(b) - invNumber(a) || String(b.date || "").localeCompare(String(a.date || ""));
    });
  }
  function invDocRef(fb, id) {
    return fb.doc(fb.db, FIRESTORE_COLLECTION, INV_PREFIX + id);
  }
  async function listCloudInvoices(fb) {
    var q = fb.query(
      fb.collection(fb.db, FIRESTORE_COLLECTION),
      fb.where(fb.documentId(), ">=", INV_PREFIX),
      fb.where(fb.documentId(), "<", "inv`"),
    );
    var snap = await fb.getDocs(q);
    var list = [];
    snap.docs.forEach(function (d) {
      var v = d.data().value;
      if (v && v.id) list.push(v);
    });
    return list;
  }

  async function loadInvoices() {
    var fb = await window.firebaseReady;
    if (fb && fb.ok && fb.where && fb.documentId) {
      try {
        var cloud = await listCloudInvoices(fb);
        var byId = {};
        var list = [];
        cloud.forEach(function (v) {
          byId[v.id] = 1;
          savedInvJson[v.id] = JSON.stringify(v);
          list.push(v);
        });
        invoicesPerDoc = true;
        // old single-document copy: fold its invoices in (once)
        try {
          var old = await fb.getDoc(fb.doc(fb.db, FIRESTORE_COLLECTION, "invoices"));
          legacyInvoiceDocExists = old.exists();
          if (old.exists()) {
            (old.data().value || []).forEach(function (v) {
              if (v && v.id && !byId[v.id]) {
                byId[v.id] = 1;
                list.push(v);
              }
            });
          }
        } catch (e) {}
        // invoices made on this device that never reached the cloud
        if (pendingMap().invoices) {
          var local = lsGet("invoices");
          (Array.isArray(local) ? local : []).forEach(function (v) {
            if (v && v.id && !byId[v.id]) {
              byId[v.id] = 1;
              list.push(v);
            }
          });
        }
        return sortInvoices(slimInvoices(list));
      } catch (e) {
        console.warn("Could not list invoices as separate documents, using the old way:", e);
      }
    }
    invoicesPerDoc = false;
    return storeGet("invoices", []);
  }

  async function saveInvoiceDocs(opts) {
    var fb = await window.firebaseReady;
    if (!fb || !fb.ok) {
      lsSet("invoices", state.invoices);
      markPending("invoices", true);
      return { ok: false, error: new Error("Cloud database not reachable") };
    }
    var cur = {};
    var tasks = [];
    var ok = true;
    var firstErr = null;
    function fail(e) {
      ok = false;
      firstErr = firstErr || e;
      console.warn("Invoice cloud save failed:", e);
    }
    state.invoices.forEach(function (inv) {
      cur[inv.id] = 1;
      var j = JSON.stringify(inv);
      if (!(opts && opts.force) && savedInvJson[inv.id] === j) return;
      tasks.push(
        fb
          .setDoc(invDocRef(fb, inv.id), { value: JSON.parse(j) })
          .then(function () {
            savedInvJson[inv.id] = j;
          })
          .catch(fail),
      );
    });
    Object.keys(savedInvJson).forEach(function (id) {
      if (cur[id]) return;
      tasks.push(
        fb
          .deleteDoc(invDocRef(fb, id))
          .then(function () {
            delete savedInvJson[id];
          })
          .catch(fail),
      );
    });
    await Promise.all(tasks);
    if (ok && legacyInvoiceDocExists) {
      try {
        await fb.deleteDoc(fb.doc(fb.db, FIRESTORE_COLLECTION, "invoices"));
        legacyInvoiceDocExists = false;
      } catch (e) {
        /* harmless: it is only folded in again next time */
      }
    }
    lsSet("invoices", state.invoices); // offline copy, used only while a save is pending
    markPending("invoices", !ok);
    return { ok: ok, error: firstErr };
  }

  async function saveInvoices(opts) {
    slimInvoices(state.invoices);
    var res = invoicesPerDoc
      ? await saveInvoiceDocs(opts)
      : await storeSet("invoices", state.invoices);
    if (res && !res.ok) {
      saveWarning(
        "Invoices could not be saved to the cloud, so other devices won't see them yet. " +
          "Check your internet connection and try again." +
          (res.error ? " (" + (res.error.code || res.error.message || res.error) + ")" : ""),
      );
    }
    return res;
  }
  /* After loading: push anything that only exists on this device, and keep
     the invoice counter ahead of every invoice number seen on any device. */
  async function syncInvoicesAfterLoad() {
    try {
      var bumped = false;
      state.invoices.forEach(function (i) {
        var n = invNumber(i);
        if (n > state.invoiceCounter) {
          state.invoiceCounter = n;
          bumped = true;
        }
      });
      if (invoicesPerDoc) {
        var needs =
          legacyInvoiceDocExists ||
          state.invoices.some(function (i) {
            return !savedInvJson[i.id];
          });
        if (needs) await saveInvoices();
      }
      if (bumped) await saveCounter();
      render();
    } catch (e) {
      console.warn("Invoice sync after load failed:", e);
    }
  }
  async function saveCounter() {
    await storeSet("invoiceCounter", state.invoiceCounter);
  }


  /* ================= data cleanup =================
     Lets staff wipe data: everything at once, or one section at a time
     (inventory, categories, invoices, clients, multi-client orders,
     website orders). The password is never touched. Every wipe needs the
     word DELETE typed in to confirm. */
  var WIPE_INFO = {
    all: {
      title: "Delete ALL data",
      text: "Removes inventory (with photos), categories, every invoice, clients, multi-client orders and website orders, and resets the invoice counter. Your login password is kept.",
    },
    items: {
      title: "Delete all inventory",
      text: "Removes every item and its photos from the warehouse and the website. Past invoices are not affected.",
    },
    categories: {
      title: "Delete all categories",
      text: "Removes every category. Items stay but become uncategorised.",
    },
    invoices: {
      title: "Delete all invoices",
      text: "Removes the full invoice history (clients and monthly earnings will be empty too) and returns the billed stock to inventory.",
    },
    clients: {
      title: "Delete all clients",
      text: "Clients come from invoices, so this removes every client together with all of their invoices, and returns the billed stock to inventory.",
    },
    bulk: {
      title: "Delete all multi-client orders",
      text: "Removes every combined multi-client order and its invoices, and returns the stock.",
    },
    orders: {
      title: "Delete all website orders",
      text: "Removes every order customers placed from the website (pending and past) from the cloud database.",
    },
    client: {
      title: "Delete this client",
      text: "Removes this client and all of their invoices, and returns the billed stock to inventory.",
    },
  };

  function confirmWipe(scope, name) {
    state.modal = { type: "confirmWipe", payload: { scope: scope, name: name || "" } };
    render();
  }

  function restoreStockFor(invs) {
    invs.forEach(function (inv) {
      (inv.lines || []).forEach(function (l) {
        var item = state.items.find(function (i) {
          return i.id === l.itemId;
        });
        if (item) adjustStock(item, l, 1);
      });
    });
  }

  async function wipeOrders() {
    var failed = 0;
    var fb = await window.firebaseReady;
    if (!fb || !fb.ok) return -1;
    var ids = state.orders.map(function (o) {
      return o.id;
    });
    await Promise.all(
      ids.map(function (id) {
        return fb.deleteDoc(fb.doc(fb.db, "orders", id)).catch(function (e) {
          failed++;
          console.warn("Could not delete order", id, e);
        });
      }),
    );
    return failed;
  }

  async function wipeData(scope, name) {
    var wipeAll = scope === "all";
    var tasks = [];
    var msg = "";
    var ordersToDelete = [];
    if (wipeAll || scope === "items") {
      var oldItems = state.items.slice();
      state.items = [];
      tasks.push(saveItems());
      /* only items that actually had photos own a photo document */
      oldItems.forEach(function (it) {
        delete savedImagesCache[it.id];
        if (it.hasPhoto !== false) tasks.push(storeSet(imgKey(it.id), []));
      });
    }
    if (wipeAll || scope === "categories") {
      state.categories = [];
      tasks.push(saveCategories());
    }
    if (wipeAll) {
      state.invoices = [];
      state.invoiceCounter = 1000;
      tasks.push(saveInvoices(), saveCounter());
    } else if (scope === "invoices" || scope === "clients") {
      restoreStockFor(state.invoices);
      state.invoices = [];
      tasks.push(saveItems(), saveInvoices());
    } else if (scope === "bulk") {
      var bulk = state.invoices.filter(function (i) {
        return i.batchId;
      });
      restoreStockFor(bulk);
      state.invoices = state.invoices.filter(function (i) {
        return !i.batchId;
      });
      tasks.push(saveItems(), saveInvoices());
    } else if (scope === "client") {
      var key = (name || "").trim().toLowerCase();
      var mine = state.invoices.filter(function (i) {
        return i.clientName.trim().toLowerCase() === key;
      });
      restoreStockFor(mine);
      state.invoices = state.invoices.filter(function (i) {
        return i.clientName.trim().toLowerCase() !== key;
      });
      tasks.push(saveItems(), saveInvoices());
    }
    if (wipeAll || scope === "orders") {
      tasks.push(
        wipeOrders().then(function (f) {
          if (f !== 0) {
            msg =
              "Website orders could not be fully deleted from the cloud (check Firestore rules allow delete on the 'orders' collection).";
          }
        }),
      );
    }
    state.draft = null;
    state.bulkDraft = null;
    state.clientFilter = null;
    state.activeInvoiceId = null;
    state.activeBatchId = null;
    state.modal = null;
    state.view = scope === "client" ? "clients" : "cleanup";
    /* show the result straight away; the cloud saves keep running in
       parallel and we confirm once they have all finished */
    render();
    saveWarning("Deleting… please keep this page open.");
    try {
      await Promise.all(tasks);
    } catch (e) {
      console.warn("Cleanup save error", e);
      msg = msg || "Some data could not be saved to the cloud.";
    }
    saveWarning(msg || "Done — data deleted.");
  }

  /* ================= cloud sync check =================
     Shows, on screen (no browser console needed on a phone), whether this
     device's invoices are in the cloud, and the exact error if not. */
  function findUndefinedPaths(v, path, out) {
    if (v === undefined) out.push(path);
    else if (Array.isArray(v))
      v.forEach(function (x, i) {
        findUndefinedPaths(x, path + "[" + i + "]", out);
      });
    else if (v && typeof v === "object")
      Object.keys(v).forEach(function (k) {
        findUndefinedPaths(v[k], path + "." + k, out);
      });
    return out;
  }
  async function runSyncCheck(upload) {
    var box = document.getElementById("syncCheckOut");
    if (!box) return;
    var lines = [];
    function add(t) {
      lines.push(t);
      box.textContent = lines.join("\n");
    }
    function errText(e) {
      return (e && (e.code || e.name) ? (e.code || e.name) + ": " : "") + (e && e.message ? e.message : String(e));
    }
    try {
      var fb = await window.firebaseReady;
      if (!fb || !fb.ok) {
        add("X Cloud database could not be reached at all (no internet, or Firebase is blocked).");
        return;
      }
      add("OK Cloud database reachable.");
      add("This device has: " + state.invoices.length + " invoices.");
      add("Waiting to upload from this device: " + (pendingMap().invoices ? "YES" : "no"));
      var cloudList = null;
      try {
        cloudList = await listCloudInvoices(fb);
        add("OK Cloud has: " + cloudList.length + " invoices (saved one by one).");
      } catch (e) {
        add("X Could not list invoices in the cloud: " + errText(e));
        add("(This usually means the database security rules block it.)");
      }
      if (upload) {
        add("Uploading...");
        if (cloudList) {
          var have = {};
          state.invoices.forEach(function (i) {
            have[i.id] = 1;
          });
          cloudList.forEach(function (i) {
            if (!have[i.id]) state.invoices.push(i);
          });
          sortInvoices(state.invoices);
          invoicesPerDoc = true;
        }
        state.invoices.forEach(function (i) {
          if (invNumber(i) > state.invoiceCounter) state.invoiceCounter = invNumber(i);
        });
        var res = await saveInvoices({ force: true });
        if (res && res.ok) {
          await saveCounter();
          add("OK Uploaded. Cloud now has " + state.invoices.length + " invoices. Refresh the other devices to see them.");
        } else {
          add("X Upload FAILED: " + errText(res && res.error));
          add("Send a screenshot of this message to your developer.");
        }
      }
    } catch (e) {
      add("X Check failed: " + errText(e));
    }
  }

  /* ================= data export =================
     Export any one section (or everything) as an Excel file, or the whole
     warehouse - including photos - as one backup (.json) file. Also offered
     right inside the delete dialog, so data can be saved before it's wiped. */
  function todayStamp() {
    return new Date().toISOString().slice(0, 10);
  }
  function catLabel(id) {
    var c = (state.categories || []).find(function (x) {
      return x.id === id;
    });
    return c ? c.label : id || "";
  }
  function clientRows(invs) {
    var map = {};
    invs.forEach(function (i) {
      var k = (i.clientName || "").trim().toLowerCase();
      if (!map[k])
        map[k] = { Client: i.clientName, Phone: i.phone || "", Address: i.address || "", Invoices: 0, "Total billed (PKR)": 0, "Last invoice date": "" };
      var c = map[k];
      c.Invoices += 1;
      c["Total billed (PKR)"] += Number(i.total) || 0;
      if (String(i.date || "") > c["Last invoice date"]) c["Last invoice date"] = i.date || "";
      if (i.phone) c.Phone = i.phone;
      if (i.address) c.Address = i.address;
    });
    return Object.keys(map).map(function (k) {
      return map[k];
    });
  }
  function invoiceSheets(invs) {
    var head = [];
    var lines = [];
    invs.forEach(function (i) {
      head.push({
        "Invoice No": i.invoiceNo,
        Date: i.date,
        Client: i.clientName,
        Phone: i.phone || "",
        Address: i.address || "",
        "Multi-client order": i.batchId || "",
        Items: (i.lines || [])
          .map(function (l) {
            return nameWithoutVariant(l.name, l.variant) + (l.variant ? " [" + l.variant + "]" : "") + " x " + l.qty;
          })
          .join("; "),
        "Delivery (PKR)": Number(i.deliveryCharges) || 0,
        "Subtotal (PKR)": Number(i.subtotal) || 0,
        "Total (PKR)": Number(i.total) || 0,
        "Discount (PKR)": i.adjustType === "discount" ? i.adjustAmount : 0,
        "Paid (PKR)": i.adjustType === "paid" ? i.adjustAmount : 0,
      });
      (i.lines || []).forEach(function (l) {
        lines.push({
          "Invoice No": i.invoiceNo,
          Date: i.date,
          Client: i.clientName,
          Item: nameWithoutVariant(l.name, l.variant),
          "Pack / colour / size": l.variant || "",
          Qty: l.qty,
          "Unit price (PKR)": l.price,
          "Amount (PKR)": l.amount,
        });
      });
    });
    return [
      { name: "Invoices", rows: head },
      { name: "Invoice lines", rows: lines },
    ];
  }
  function orderSheets() {
    var head = [];
    var lines = [];
    (state.orders || []).forEach(function (o) {
      var c = o.customer || {};
      head.push({
        "Order ID": o.id,
        Placed: o.createdAt || "",
        Status: o.status || "",
        Customer: c.name || "",
        Phone: c.phone || "",
        Address: [c.address, c.city].filter(Boolean).join(", "),
        "Total (PKR)": Number(o.total) || 0,
      });
      (o.lines || []).forEach(function (l) {
        lines.push({
          "Order ID": o.id,
          Customer: c.name || "",
          Item: l.name || "",
          "Pack / colour / size": l.variant || "",
          Qty: l.qty,
          "Unit price (PKR)": l.price,
        });
      });
    });
    return [
      { name: "Website orders", rows: head },
      { name: "Website order lines", rows: lines },
    ];
  }
  function exportSheets(scope, name) {
    var inv = state.invoices;
    var itemsSheet = {
      name: "Items",
      rows: state.items.map(function (i) {
        return {
          Name: i.name,
          Category: catLabel(i.cat),
          "In stock": i.qty,
          "Price (PKR)": i.price,
          Unit: i.unit || "",
          SKU: i.sku || "",
          Description: i.desc || "",
          "Has photo": (i.images || []).filter(Boolean).length ? "Yes" : "No",
        };
      }),
    };
    var catSheet = {
      name: "Categories",
      rows: state.categories.map(function (c) {
        return { Name: c.label, "Parent category": c.parentId ? catLabel(c.parentId) : "" };
      }),
    };
    if (scope === "items") return [itemsSheet];
    if (scope === "categories") return [catSheet];
    if (scope === "invoices") return invoiceSheets(inv);
    if (scope === "bulk")
      return invoiceSheets(
        inv.filter(function (i) {
          return i.batchId;
        }),
      );
    if (scope === "clients") return [{ name: "Clients", rows: clientRows(inv) }].concat(invoiceSheets(inv));
    if (scope === "client") {
      var key = (name || "").trim().toLowerCase();
      var mine = inv.filter(function (i) {
        return (i.clientName || "").trim().toLowerCase() === key;
      });
      return [{ name: "Client", rows: clientRows(mine) }].concat(invoiceSheets(mine));
    }
    if (scope === "orders") return orderSheets();
    return [itemsSheet, catSheet, { name: "Clients", rows: clientRows(inv) }].concat(invoiceSheets(inv), orderSheets());
  }
  function downloadBlob(filename, blob) {
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 4000);
  }
  function loadXlsxLib() {
    if (window.XLSX) return Promise.resolve(window.XLSX);
    return new Promise(function (resolve) {
      var t = setTimeout(function () {
        resolve(null);
      }, 8000);
      var sc = document.createElement("script");
      sc.src = "https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js";
      sc.onload = function () {
        clearTimeout(t);
        resolve(window.XLSX || null);
      };
      sc.onerror = function () {
        clearTimeout(t);
        resolve(null);
      };
      document.head.appendChild(sc);
    });
  }
  function csvCell(v) {
    var t = v == null ? "" : String(v);
    return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
  }
  function sheetsToCsv(sheets) {
    return sheets
      .map(function (sh) {
        var cols = [];
        sh.rows.forEach(function (r) {
          Object.keys(r).forEach(function (k) {
            if (cols.indexOf(k) < 0) cols.push(k);
          });
        });
        var out = [csvCell(sh.name)];
        out.push(cols.map(csvCell).join(","));
        sh.rows.forEach(function (r) {
          out.push(
            cols
              .map(function (k) {
                return csvCell(r[k]);
              })
              .join(","),
          );
        });
        return out.join("\n");
      })
      .join("\n\n");
  }
  function exportLabel(scope, name) {
    return scope === "client" ? "client-" + (name || "").replace(/[^a-z0-9]+/gi, "-").toLowerCase() : scope === "all" ? "everything" : scope;
  }
  /* kind: "excel" or "json" (full backup incl. photos) */
  async function exportData(scope, kind, name) {
    var base = "jsk-" + exportLabel(scope, name) + "-" + todayStamp();
    if (kind === "json") {
      var data = { app: "JSK warehouse backup", exportedAt: new Date().toISOString() };
      if (scope === "all" || scope === "items") {
        data.items = state.items;
        data.categories = state.categories;
      }
      if (scope === "all") {
        data.invoices = state.invoices;
        data.invoiceCounter = state.invoiceCounter;
        data.websiteOrders = state.orders;
      }
      downloadBlob(base + ".json", new Blob([JSON.stringify(data)], { type: "application/json" }));
      return;
    }
    var sheets = exportSheets(scope, name);
    var X = await loadXlsxLib();
    if (X) {
      var wb = X.utils.book_new();
      sheets.forEach(function (sh) {
        var ws = X.utils.json_to_sheet(sh.rows.length ? sh.rows : [{ "(empty)": "" }]);
        X.utils.book_append_sheet(wb, ws, sh.name.slice(0, 31));
      });
      var arr = X.write(wb, { bookType: "xlsx", type: "array" });
      downloadBlob(
        base + ".xlsx",
        new Blob([arr], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
      );
    } else {
      // offline / library blocked: plain CSV still opens in Excel
      downloadBlob(base + ".csv", new Blob(["﻿" + sheetsToCsv(sheets)], { type: "text/csv;charset=utf-8" }));
    }
  }
  // what the delete dialog backs up: a full photo backup for inventory/all, Excel otherwise
  function backupKindFor(scope) {
    return scope === "all" || scope === "items" ? "json" : "excel";
  }

  function renderCleanup() {
    var bulkCount = {};
    var clientSet = {};
    state.invoices.forEach(function (i) {
      if (i.batchId) bulkCount[i.batchId] = 1;
      clientSet[i.clientName.trim().toLowerCase()] = 1;
    });
    var rows = [
      ["items", "Inventory", state.items.length + " items"],
      ["categories", "Categories", state.categories.length + " categories"],
      ["invoices", "Invoices", state.invoices.length + " invoices"],
      ["clients", "Clients", Object.keys(clientSet).length + " clients"],
      ["bulk", "Multi-Client Orders", Object.keys(bulkCount).length + " orders"],
      ["orders", "Website Orders", state.orders.length + " orders"],
    ]
      .map(function (r) {
        return (
          '<div class="card" style="margin-top:14px;display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;">' +
          "<div><strong>" +
          r[1] +
          '</strong><div class="muted">' +
          r[2] +
          "</div></div>" +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;"><button class="btn btn-ghost" data-export="' +
          r[0] +
          '" data-export-kind="excel">Export</button>' +
          '<button class="btn btn-ghost" style="color:var(--danger);" data-wipe="' +
          r[0] +
          '">Delete all ' +
          r[1].toLowerCase() +
          "</button></div></div>"
        );
      })
      .join("");
    return (
      '<div class="page-head"><div><h1>Data Cleanup</h1><p>Permanently delete warehouse data. This cannot be undone.</p></div></div>' +
      beadsDivider() +
      '<div class="card" style="margin-bottom:18px;"><strong>Export / Backup</strong>' +
      '<div class="muted">Download your data any time — whether you delete it or not. Each section below also has its own Export button.</div>' +
      '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:10px;">' +
      '<button class="btn" data-export="all" data-export-kind="excel">Export everything (Excel)</button>' +
      '<button class="btn btn-ghost" data-export="all" data-export-kind="json">Full backup with photos (.json)</button></div></div>' +
      '<div class="card" style="margin-bottom:18px;"><strong>Cloud Sync Check</strong>' +
      '<div class="muted">Invoices and clients appear on other devices only after they reach the cloud. Check this device, or upload its invoices now.</div>' +
      '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:10px;">' +
      '<button class="btn btn-ghost" data-sync-check="check">Check sync</button>' +
      '<button class="btn" data-sync-check="upload">Upload invoices to cloud now</button></div>' +
      '<pre id="syncCheckOut" style="white-space:pre-wrap;margin:12px 0 0;font:13px/1.5 system-ui,sans-serif;"></pre></div>' +
      '<div class="card" style="border:1px solid var(--danger);display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;">' +
      "<div><strong>Delete everything</strong>" +
      '<div class="muted">Start fresh: inventory, categories, invoices, clients, multi-client orders and website orders. Password is kept.</div></div>' +
      '<button class="btn btn-danger" style="background:var(--danger);color:#fff;border:none;" data-wipe="all">Delete ALL data</button></div>' +
      '<h3 style="margin:26px 0 0;">Delete by section</h3>' +
      rows +
      '<p class="muted" style="margin-top:14px;">Tip: single clients can be deleted from the Clients page, single invoices from Invoice History, single items from Inventory.</p>'
    );
  }

  function renderWipeModal() {
    var pl = state.modal.payload;
    var info = WIPE_INFO[pl.scope] || WIPE_INFO.all;
    return (
      '<div class="modal-backdrop" data-close-modal>' +
      '<div class="modal" onclick="event.stopPropagation()">' +
      "<h2>" +
      info.title +
      (pl.name ? ": " + esc(pl.name) : "") +
      "?</h2>" +
      '<p class="muted">' +
      info.text +
      " This cannot be undone.</p>" +
      '<label style="display:flex;gap:8px;align-items:flex-start;margin:12px 0;cursor:pointer;"><input type="checkbox" id="wipeBackupCheck" checked style="margin-top:3px;"> <span>Download a backup first (' +
      (backupKindFor(pl.scope) === "json" ? "backup file incl. photos" : "Excel file") +
      ")</span></label>" +
      '<div class="field"><label>Type DELETE to confirm</label><input type="text" id="wipeConfirmInput" autocomplete="off"></div>' +
      '<div class="modal-actions">' +
      '<button class="btn btn-ghost" data-close-modal>Cancel</button>' +
      '<button class="btn btn-danger" id="wipeConfirmBtn" disabled style="background:var(--danger);color:#fff;border:none;opacity:.5;" data-confirm-wipe="' +
      pl.scope +
      '" data-wipe-name="' +
      esc(pl.name) +
      '">Delete</button>' +
      "</div></div></div>"
    );
  }

  /* ================= navigation ================= */
  function abandonEditIfAny() {
    if (state.editingInvoiceId && state.editingSnapshot) {
      state.editingSnapshot.forEach(function (l) {
        var item = state.items.find(function (i) {
          return i.id === l.itemId;
        });
        if (item) adjustStock(item, l, -1);
      });
      saveItems();
    }
    state.editingInvoiceId = null;
    state.editingSnapshot = null;
  }

  function goTo(view) {
    if (state.view === "item-form") {
      state.itemForm = null;
      state.pendingLineForNewItem = null;
    }
    if (
      state.view === "new-invoice" &&
      view !== "new-invoice" &&
      state.editingInvoiceId
    ) {
      abandonEditIfAny();
      state.draft = null;
      state.formErrors = null;
    }
    state.view = view;
    if (view === "new-invoice" && !state.draft) {
      startDraft();
    }
    if (view !== "invoices") {
      state.clientFilter = null;
      state.monthFilter = null;
      state.rangeFilter = null;
    }
    render();
  }

  function startDraft() {
    state.invoiceCounter += 1;
    state.draft = {
      invoiceNo: "JSK-" + state.invoiceCounter,
      deliveryCharges: 0,
      date: new Date().toISOString().slice(0, 10),
      clientName: "",
      phone: "",
      address: "",
      lines: [{ id: uid(), itemId: "", qty: 1, query: "" }],
    };
  }

  function startDraftForItem(itemId) {
    state.invoiceCounter += 1;
    state.draft = {
      invoiceNo: "JSK-" + state.invoiceCounter,
      deliveryCharges: 0,
      date: new Date().toISOString().slice(0, 10),
      clientName: "",
      phone: "",
      address: "",
      lines: [{ id: uid(), itemId: itemId, qty: 1, query: "" }],
    };
    state.editingInvoiceId = null;
    state.editingSnapshot = null;
    state.view = "new-invoice";
    render();
  }

  /* ================= bulk (one item, many clients) invoice ================= */
  function startBulkInvoice(itemId) {
    state.bulkDraft = {
      itemId: itemId || "",
      date: new Date().toISOString().slice(0, 10),
      rows: [{ id: uid(), name: "", qty: 1 }],
    };
    state.editingBatchId = null;
    state.editingBatchSnapshot = null;
    state.formErrors = null;
    state.view = "bulk-invoice";
    render();
  }

  /* reopen a previously saved multi-client order for editing. All the
     invoices that make up this batch get their stock returned first
     (same idea as editInvoice) so quantities can be freely adjusted;
     if the edit is cancelled, editingBatchSnapshot is used to put that
     stock straight back. */
  function editBulkBatch(batchId) {
    var invs = state.invoices.filter(function (i) {
      return i.batchId === batchId;
    });
    if (!invs.length) return;
    var snapshot = [];
    invs.forEach(function (inv) {
      inv.lines.forEach(function (l) {
        var item = state.items.find(function (i) {
          return i.id === l.itemId;
        });
        if (item) adjustStock(item, l, 1);
        snapshot.push({ itemId: l.itemId, qty: l.qty, colorPick: l.colorPick || "", sizePick: l.sizePick || "" });
      });
    });
    saveItems();
    var firstLine = invs[0].lines[0];
    state.bulkDraft = {
      itemId: firstLine.itemId,
      date: invs[0].date,
      rows: invs.map(function (inv) {
        return {
          id: inv.id,
          name: inv.clientName,
          qty: inv.lines[0].qty,
          _existing: true,
        };
      }),
    };
    state.editingBatchId = batchId;
    state.editingBatchSnapshot = snapshot;
    state.formErrors = null;
    state.view = "bulk-invoice";
    render();
  }

  /* groups saved invoices that share a batchId back into one
     "multi-client order" so it can be viewed/edited as a whole again. */
  function getBulkBatches() {
    var map = {};
    var order = [];
    state.invoices.forEach(function (inv) {
      if (!inv.batchId) return;
      if (!map[inv.batchId]) {
        map[inv.batchId] = [];
        order.push(inv.batchId);
      }
      map[inv.batchId].push(inv);
    });
    return order
      .map(function (bid) {
        var invs = map[bid];
        var first = invs[0];
        var line0 = first.lines[0];
        var item = state.items.find(function (i) {
          return i.id === line0.itemId;
        });
        var totalQty = invs.reduce(function (s, inv) {
          return s + (inv.lines[0] ? inv.lines[0].qty : 0);
        }, 0);
        var totalAmount = invs.reduce(function (s, inv) {
          return s + inv.total;
        }, 0);
        return {
          id: bid,
          date: first.date,
          itemId: line0.itemId,
          itemName: item ? item.name : line0.name || "Deleted item",
          clients: invs.length,
          totalQty: totalQty,
          totalAmount: totalAmount,
          invoices: invs,
        };
      })
      .sort(function (a, b) {
        return (b.date || "").localeCompare(a.date || "");
      });
  }

  function viewBulkBatch(batchId) {
    state.activeBatchId = batchId;
    state.view = "bulk-order-view";
    render();
  }

  function confirmDeleteBulkBatch(batchId) {
    state.modal = { type: "confirmDeleteBulkBatch", payload: { id: batchId } };
    render();
  }

  async function deleteBulkBatch(batchId) {
    var invs = state.invoices.filter(function (i) {
      return i.batchId === batchId;
    });
    invs.forEach(function (inv) {
      inv.lines.forEach(function (l) {
        var item = state.items.find(function (i) {
          return i.id === l.itemId;
        });
        if (item) adjustStock(item, l, 1);
      });
    });
    saveItems();
    state.invoices = state.invoices.filter(function (i) {
      return i.batchId !== batchId;
    });
    saveInvoices();
    state.modal = null;
    if (state.activeBatchId === batchId) state.activeBatchId = null;
    state.view = "bulk-orders";
    render();
  }
  function bulkItem() {
    if (!state.bulkDraft) return null;
    return state.items.find(function (i) {
      return i.id === state.bulkDraft.itemId;
    });
  }
  function updateBulkItem(itemId) {
    state.bulkDraft.itemId = itemId;
    render();
  }
  function addBulkRow() {
    state.bulkDraft.rows.push({ id: uid(), name: "", qty: 1 });
    render();
  }
  function removeBulkRow(rowId) {
    if (state.bulkDraft.rows.length === 1) return;
    state.bulkDraft.rows = state.bulkDraft.rows.filter(function (r) {
      return r.id !== rowId;
    });
    render();
  }
  function updateBulkRow(rowId, field, value) {
    var row = state.bulkDraft.rows.find(function (r) {
      return r.id === rowId;
    });
    if (!row) return;
    if (field === "qty") row.qty = Math.max(0, Number(value) || 0);
    else row.name = value;
  }
  function bulkRowAmount(row) {
    var item = bulkItem();
    return item ? item.price * (Number(row.qty) || 0) : 0;
  }
  function bulkGrandQty() {
    return state.bulkDraft.rows.reduce(function (s, r) {
      return s + (Number(r.qty) || 0);
    }, 0);
  }
  function bulkGrandTotal() {
    var item = bulkItem();
    if (!item) return 0;
    return state.bulkDraft.rows.reduce(function (s, r) {
      return s + item.price * (Number(r.qty) || 0);
    }, 0);
  }
  function bulkErrors() {
    var errs = [];
    var item = bulkItem();
    if (!item) {
      errs.push("Select an item first.");
      return errs;
    }
    var validRows = state.bulkDraft.rows.filter(function (r) {
      return r.name.trim() && Number(r.qty) > 0;
    });
    if (validRows.length === 0) {
      errs.push("Add at least one client with a name and quantity.");
    }
    var totalQty = validRows.reduce(function (s, r) {
      return s + Number(r.qty);
    }, 0);
    if (totalQty > item.qty) {
      errs.push(
        "Only " +
          item.qty +
          " " +
          unitLabel(item.unit) +
          " of " +
          item.name +
          " in stock — this order needs " +
          totalQty +
          ".",
      );
    }
    return errs;
  }
  async function saveBulkInvoice() {
    var errs = bulkErrors();
    if (errs.length) {
      state.formErrors = errs;
      render();
      return;
    }
    var item = bulkItem();
    var validRows = state.bulkDraft.rows.filter(function (r) {
      return r.name.trim() && Number(r.qty) > 0;
    });
    var date = state.bulkDraft.date;
    var isEdit = !!state.editingBatchId;
    var batchId = isEdit ? state.editingBatchId : uid();

    if (isEdit) {
      // any existing rows the user removed while editing need their
      // invoice deleted outright (their stock was already returned
      // when the batch was opened for editing)
      var keptIds = validRows
        .filter(function (r) {
          return r._existing;
        })
        .map(function (r) {
          return r.id;
        });
      state.invoices = state.invoices.filter(function (inv) {
        if (inv.batchId !== batchId) return true;
        return keptIds.indexOf(inv.id) !== -1;
      });
    }

    validRows.forEach(function (r) {
      var qty = Number(r.qty);
      var amount = item.price * qty;
      if (r._existing) {
        var existing = state.invoices.find(function (i) {
          return i.id === r.id;
        });
        if (existing) {
          existing.date = date;
          existing.clientName = r.name.trim();
          existing.batchId = batchId;
          existing.lines = [
            {
              itemId: item.id,
              name: item.name,
              img: "", // photo is looked up from the item when shown; never stored in the invoice
              color: item.color,
              unit: item.unit,
              qty: qty,
              price: item.price,
              amount: amount,
            },
          ];
          existing.subtotal = amount;
          existing.total = amount + (Number(existing.deliveryCharges) || 0) - (existing.adjustType === "discount" ? existing.adjustAmount : 0);
        }
      } else {
        state.invoiceCounter += 1;
        var invoice = {
          id: uid(),
          invoiceNo: "JSK-" + state.invoiceCounter,
          batchId: batchId,
          deliveryCharges: 0,
          date: date,
          clientName: r.name.trim(),
          phone: "",
          address: "",
          lines: [
            {
              itemId: item.id,
              name: item.name,
              img: "", // photo is looked up from the item when shown; never stored in the invoice
              color: item.color,
              unit: item.unit,
              qty: qty,
              price: item.price,
              amount: amount,
            },
          ],
          subtotal: amount,
          total: amount,
        };
        state.invoices.unshift(invoice);
      }
      item.qty = Math.max(0, item.qty - qty);
    });
    saveItems();
    saveInvoices();
    saveCounter();
    state.bulkDraft = null;
    state.formErrors = null;
    state.editingBatchId = null;
    state.editingBatchSnapshot = null;
    viewBulkBatch(batchId);
  }
  function cancelBulkInvoice() {
    if (state.editingBatchId && state.editingBatchSnapshot) {
      // put back the stock that was returned when editing started,
      // since none of the edits are being kept
      var backTo = state.editingBatchId;
      state.editingBatchSnapshot.forEach(function (l) {
        var item = state.items.find(function (i) {
          return i.id === l.itemId;
        });
        if (item) adjustStock(item, l, -1);
      });
      saveItems();
      state.bulkDraft = null;
      state.editingBatchId = null;
      state.editingBatchSnapshot = null;
      state.formErrors = null;
      viewBulkBatch(backTo);
      return;
    }
    state.bulkDraft = null;
    state.formErrors = null;
    goTo("items");
  }

  /* ================= item CRUD ================= */
  /* Adding / editing an item is a full page (not a pop-up) so there is room
     to do it properly. It returns to wherever it was opened from — the
     Inventory list, or the invoice that is being made. */
  function openItemModal(item) {
    /* an item whose full photos were not loaded yet (fast list load):
       fetch them first, so editing can never drop them */
    if (item && item.photosLazy) {
      loadPhotoSet(item.id).then(function (imgs) {
        var live = state.items.find(function (i) {
          return i.id === item.id;
        }) || item;
        imgs = Array.isArray(imgs) ? imgs.filter(Boolean) : [];
        live.images = imgs;
        live.img = imgs[0] || live.img || "";
        live.thumbOnly = false;
        live.photosLazy = false;
        savedImagesCache[live.id] = JSON.stringify(imgs);
        openItemModal(live);
      });
      return;
    }
    state.itemForm = {
      returnView: state.view === "item-form" ? "items" : state.view,
      payload: item
        ? Object.assign({}, item)
        : {
            id: null,
            name: "",
            img: "",
            qty: 0,
            price: 0,
            unit: "pc",
            cat: "",
            desc: "",
            sku: "",
            unitLabel: "",
            listing: "catalog",
          },
    };
    state.view = "item-form";
    render();
    window.scrollTo(0, 0);
  }
  function leaveItemForm() {
    var back = (state.itemForm && state.itemForm.returnView) || "items";
    state.itemForm = null;
    state.pendingLineForNewItem = null;
    state.view = back;
    render();
    window.scrollTo(0, 0);
  }
  async function submitItemModal(formEl) {
    var fd = new FormData(formEl);
    var name = (fd.get("name") || "").toString().trim();
    var qty = Number(fd.get("qty")) || 0;
    var price = Number(fd.get("price")) || 0;
    /* photo slots: any number, in slot order; empty slots are skipped.
       slotPos maps a slot number to its position in the saved photo list. */
    var photoInputs = Array.prototype.slice
      .call(formEl.querySelectorAll('input[type="hidden"][name]'))
      .filter(function (inp) {
        return /^img\d+$/.test(inp.name);
      })
      .sort(function (a, b) {
        return Number(a.name.slice(3)) - Number(b.name.slice(3));
      });
    var images = [];
    var slotPos = {};
    photoInputs.forEach(function (inp) {
      var v = (inp.value || "").toString().trim();
      if (!v) return;
      images.push(v);
      slotPos[Number(inp.name.slice(3))] = images.length;
    });
    var img = images[0] || "";
    var unit = (fd.get("unit") || "pc").toString();
    var cat = (fd.get("cat") || "tulip").toString();
    var desc = (fd.get("desc") || "").toString().trim();
    var listing = (fd.get("listing") || "catalog").toString();
    var trending = fd.get("trending") === "1";
    // unticked checkboxes are missing from FormData, so this is false then
    var showWeb = fd.get("showWeb") === "1";
    var productTag = (fd.get("productTag") || "").toString().trim().slice(0, 20);
    var newTag = fd.get("newTag") === "1";
    var salePct = Math.min(90, Math.max(0, Math.floor(Number(fd.get("salePercent")) || 0)));
    var saleDays = Math.max(0, Math.floor(Number(fd.get("saleDays")) || 0));
    var saleOn = fd.get("saleOn") === "1" && salePct > 0 && saleDays > 0;

    function pairedOptions(labelKey, priceKey, qtyKey) {
      var labels = fd.getAll(labelKey);
      var prices = fd.getAll(priceKey);
      var qtys = qtyKey ? fd.getAll(qtyKey) : [];
      var out = [];
      for (var i = 0; i < labels.length; i++) {
        var label = (labels[i] || "").toString().trim();
        if (!label) continue;
        var o = { label: label, price: Number(prices[i]) || 0 };
        var qv = (qtys[i] == null ? "" : qtys[i]).toString().trim();
        if (qv !== "" && isFinite(Number(qv))) o.qty = Math.max(0, Math.floor(Number(qv)));
        out.push(o);
      }
      return out;
    }
    var packOptions = pairedOptions("packLabel[]", "packPrice[]");
    var sizeOptions = pairedOptions("sizeLabel[]", "sizePrice[]", "sizeQty[]");
    var colorNames = fd.getAll("colorName[]");
    var colorPhotos = fd.getAll("colorPhoto[]");
    var colorQtys = fd.getAll("colorQty[]");
    var colorPrices = fd.getAll("colorPrice[]");
    /* a colour points at one of the 4 photo slots; the saved photo list
       skips empty slots, so convert the slot number to a position in it */
    var colorOptions = [];
    for (var ci = 0; ci < colorNames.length; ci++) {
      var cname = (colorNames[ci] || "").toString().trim();
      if (!cname) continue;
      var cOpt = {
        name: cname,
        hex: colorHexFor(cname),
        photo: slotPos[Number(colorPhotos[ci])] || 0,
      };
      var cqv = (colorQtys[ci] == null ? "" : colorQtys[ci]).toString().trim();
      if (cqv !== "" && isFinite(Number(cqv))) cOpt.qty = Math.max(0, Math.floor(Number(cqv)));
      // own price for this colour (0 / empty = the item's normal price)
      var cPrice = Number(colorPrices[ci]) || 0;
      if (cPrice > 0) cOpt.price = cPrice;
      colorOptions.push(cOpt);
    }

    if (!name) {
      return;
    }
    var payload = state.itemForm.payload;
    var newlyCreatedItem = null;
    var prevItem = payload.id
      ? state.items.find(function (i) {
          return i.id === payload.id;
        })
      : null;
    /* A sale starts when it is saved and runs for the chosen number of days.
       Re-saving with the same % and days keeps the original start; changing
       them, or ticking the sale on again after it was off, starts a new one. */
    var sale = null;
    if (saleOn) {
      var sameSale =
        prevItem && prevItem.sale && prevItem.sale.percent === salePct && prevItem.sale.days === saleDays;
      var saleStart = sameSale ? prevItem.sale.start : Date.now();
      sale = { percent: salePct, days: saleDays, start: saleStart, end: saleStart + saleDays * 86400000 };
    }
    if (payload.id) {
      var it = state.items.find(function (i) {
        return i.id === payload.id;
      });
      if (it) {
        it.name = name;
        it.qty = qty;
        it.price = price;
        it.img = img;
        it.images = images;
        it.unit = unit;
        it.cat = cat;
        it.desc = desc;
        it.listing = listing;
        it.trending = trending;
        it.showWeb = showWeb;
        it.packOptions = packOptions;
        it.sizeOptions = sizeOptions;
        it.colorOptions = colorOptions;
        it.color = colorFor(name);
        it.productTag = productTag;
        it.sale = sale;
        it.newTag = newTag;
      }
    } else {
      newlyCreatedItem = {
        id: uid(),
        name: name,
        img: img,
        images: images,
        color: colorFor(name),
        qty: qty,
        price: price,
        unit: unit,
        cat: cat,
        desc: desc,
        sku: "",
        unitLabel: "",
        listing: listing,
        trending: trending,
        showWeb: showWeb,
        packOptions: packOptions,
        sizeOptions: sizeOptions,
        colorOptions: colorOptions,
        productTag: productTag,
        sale: sale,
        newTag: newTag,
      };
      state.items.push(newlyCreatedItem);
    }
    saveItems();
    if (newlyCreatedItem && state.pendingLineForNewItem && state.draft) {
      var line = state.draft.lines.find(function (l) {
        return l.id === state.pendingLineForNewItem;
      });
      if (line) {
        line.itemId = newlyCreatedItem.id;
        line.query = newlyCreatedItem.name;
      }
    }
    leaveItemForm();
  }
  function confirmDeleteItem(id) {
    state.modal = { type: "confirmDeleteItem", payload: { id: id } };
    render();
  }
  async function deleteItem(id) {
    state.items = state.items.filter(function (i) {
      return i.id !== id;
    });
    saveItems();
    state.modal = null;
    render();
  }

  /* ================= category helpers ================= */
  function topLevelCategories() {
    return state.categories.filter(function (c) {
      return !c.parentId;
    });
  }
  function subCategoriesOf(parentId) {
    return state.categories.filter(function (c) {
      return c.parentId === parentId;
    });
  }
  // top-level categories first, each immediately followed by its own
  // sub-categories — used to render the Categories page and the item
  // form's category dropdown in a readable, grouped order.
  function orderedCategories() {
    var out = [];
    var seen = {};
    topLevelCategories().forEach(function (top) {
      out.push({ cat: top, depth: 0 });
      seen[top.id] = true;
      subCategoriesOf(top.id).forEach(function (sub) {
        out.push({ cat: sub, depth: 1 });
        seen[sub.id] = true;
      });
    });
    // safety net: a sub-category whose parent no longer exists shows up
    // as a plain top-level entry instead of silently disappearing
    state.categories.forEach(function (c) {
      if (!seen[c.id]) out.push({ cat: c, depth: 0 });
    });
    return out;
  }

  /* ================= category CRUD ================= */
  function openCategoryModal(cat, presetParentId) {
    state.modal = {
      type: "category",
      payload: cat
        ? Object.assign({}, cat)
        : { id: null, label: "", parentId: presetParentId || null },
    };
    render();
  }
  async function submitCategoryModal(formEl) {
    var fd = new FormData(formEl);
    var label = (fd.get("label") || "").toString().trim();
    if (!label) return;
    var parentRaw = fd.get("parentId");
    var parentId =
      parentRaw !== null && parentRaw !== "" ? parentRaw.toString() : null;
    var payload = state.modal.payload;
    if (payload.id) {
      var existing = state.categories.find(function (c) {
        return c.id === payload.id;
      });
      if (existing) {
        existing.label = label;
        // only apply a parent change if the form actually offered the
        // field (it's hidden for categories that already have children)
        if (parentRaw !== null) existing.parentId = parentId;
      }
    } else {
      var base = slugify(label);
      var id = base;
      var n = 2;
      while (
        state.categories.some(function (c) {
          return c.id === id;
        })
      ) {
        id = base + "-" + n++;
      }
      state.categories.push({ id: id, label: label, parentId: parentId });
    }
    saveCategories();
    state.modal = null;
    render();
  }
  function confirmDeleteCategory(id) {
    var itemCount = state.items.filter(function (i) {
      return i.cat === id;
    }).length;
    var childCount = subCategoriesOf(id).length;
    state.modal = {
      type: "confirmDeleteCategory",
      payload: { id: id, itemCount: itemCount, childCount: childCount },
    };
    render();
  }
  async function deleteCategory(id, reassignTo) {
    if (state.categories.length <= 1) {
      state.modal = null;
      render();
      return;
    }
    if (subCategoriesOf(id).length) {
      state.modal = null;
      render();
      return;
    }
    if (reassignTo) {
      var changed = false;
      state.items.forEach(function (i) {
        if (i.cat === id) {
          i.cat = reassignTo;
          changed = true;
        }
      });
      if (changed) saveItems();
    }
    state.categories = state.categories.filter(function (c) {
      return c.id !== id;
    });
    saveCategories();
    state.modal = null;
    render();
  }

  /* ================= invoice draft editing ================= */
  function addDraftLine() {
    var line = { id: uid(), itemId: "", qty: 1, query: "" };
    state.draft.lines.push(line);
    /* add only the new row; redrawing the whole page reloaded every photo */
    var addBtn = document.querySelector("[data-add-line]");
    if (!addBtn) {
      render();
      return;
    }
    var wrap = document.createElement("div");
    wrap.innerHTML = buildLineRowHTML(line);
    var row = wrap.firstElementChild;
    addBtn.parentNode.insertBefore(row, addBtn);
    bindLineRowEvents(row);
    refreshDraftTotals();
  }
  function removeDraftLine(lineId) {
    if (state.draft.lines.length === 1) return;
    state.draft.lines = state.draft.lines.filter(function (l) {
      return l.id !== lineId;
    });
    render();
  }
  function updateDraftLine(lineId, field, value) {
    var line = state.draft.lines.find(function (l) {
      return l.id === lineId;
    });
    if (!line) return;
    if (field === "itemId") {
      line.itemId = value;
      var item = state.items.find(function (i) {
        return i.id === value;
      });
      line.query = item ? item.name : "";
      // manually re-picking the item means any pack price carried over
      // from a website order no longer applies — fall back to the item's
      // normal price.
      delete line.price;
      delete line.variant;
      delete line.variantBase;
      line.colorPick = "";
      line.sizePick = "";
      delete line.priceFromColor;
    }
    if (field === "colorPick" || field === "sizePick") {
      var pItem = state.items.find(function (i) {
        return i.id === line.itemId;
      });
      if (line.variantBase === undefined) {
        line.variantBase = variantParts(line.variant)
          .filter(function (p) {
            return !colorOptOf(pItem, p) && !sizeOptOf(pItem, p);
          })
          .join(" · ");
      }
      line[field] = value;
      line.variant = lineVariantLabel(line, pItem);
      // a colour with its own price bills at that price; switching to a
      // colour without one goes back to the item price
      if (field === "colorPick") {
        var pickedColour = colorOptOf(pItem, value);
        if (pickedColour && Number(pickedColour.price) > 0) {
          line.price = Number(pickedColour.price);
          line.priceFromColor = true;
        } else if (line.priceFromColor) {
          delete line.price;
          delete line.priceFromColor;
        }
      }
    }
    if (field === "qty") line.qty = Math.max(0, Number(value) || 0);
    render();
  }
  function updateDraftField(field, value) {
    state.draft[field] = value;
  }

  function selectComboItem(lineId, itemId) {
    state.activeComboLine = null;
    updateDraftLine(lineId, "itemId", itemId);
  }

  /* re-renders just the totals numbers (used instead of a full render()
     while typing, so the subtotal/total stay correct without redrawing
     the whole page) */
  function refreshDraftTotals() {
    var subEl = document.getElementById("draft-subtotal");
    if (subEl) subEl.textContent = fmtMoney(draftSubtotal());
    var delEl = document.getElementById("draft-delivery");
    if (delEl) delEl.textContent = fmtMoney(draftDeliveryCharges());
    var endEl = document.getElementById("draft-end");
    if (endEl) endEl.innerHTML = totalsEndHtml(draftTotal(), state.draft.adjustType, draftAdjust());
  }

  /* re-renders a single invoice line row in place (instead of the whole
     app) whenever the item combobox is typed into, focused, or blurred.
     This is the fix for the flicker/"refresh" bug: previously every
     keystroke replaced the entire page's HTML via render(), which caused
     the whole screen (sidebar, images, other rows) to flash on each key
     press. Now only the affected row's markup is swapped out. */
  function updateLineRow(lineId) {
    var rowEl = document.getElementById("line-row-" + lineId);
    var line = state.draft && state.draft.lines.find(function (l) {
      return l.id === lineId;
    });
    if (!rowEl || !line) {
      render();
      return;
    }
    var active = document.activeElement;
    var wasFocused =
      !!active &&
      !!active.getAttribute &&
      active.getAttribute("data-combo-input") === lineId;
    var selStart = null,
      selEnd = null;
    if (wasFocused) {
      try {
        selStart = active.selectionStart;
        selEnd = active.selectionEnd;
      } catch (e) {}
    }
    var wrap = document.createElement("div");
    wrap.innerHTML = buildLineRowHTML(line);
    var newRow = wrap.firstElementChild;
    rowEl.replaceWith(newRow);
    bindLineRowEvents(newRow);
    refreshDraftTotals();
    if (wasFocused) {
      var input = newRow.querySelector("[data-combo-input]");
      if (input) {
        input.focus();
        if (selStart != null) {
          try {
            input.setSelectionRange(selStart, selEnd);
          } catch (e) {}
        }
      }
    }
  }

  function triggerQuickAddItem(lineId, name) {
    state.activeComboLine = null;
    state.pendingLineForNewItem = lineId;
    openItemModal({
      id: null,
      name: name,
      img: "",
      qty: 0,
      price: 0,
      unit: "pc",
      cat: "tulip",
      desc: "",
      sku: "",
      unitLabel: "",
    });
  }

  function draftSubtotal() {
    var total = 0;
    state.draft.lines.forEach(function (l) {
      var item = state.items.find(function (i) {
        return i.id === l.itemId;
      });
      if (item) {
        var unitPrice = typeof l.price === "number" ? l.price : item.price;
        total += unitPrice * l.qty;
      }
    });
    return total;
  }

  function draftDeliveryCharges() {
    return Number(state.draft.deliveryCharges) || 0;
  }

  function draftAdjust() {
    var t = state.draft.adjustType;
    return t === "discount" || t === "paid" ? Math.max(0, Number(state.draft.adjustAmount) || 0) : 0;
  }
  function draftDiscount() {
    return state.draft.adjustType === "discount" ? draftAdjust() : 0;
  }
  function draftTotal() {
    return draftSubtotal() + draftDeliveryCharges() - draftDiscount();
  }
  // the rows under Subtotal / Delivery, shared by the form and the printed bill
  function totalsEndHtml(total, type, amount) {
    var row = function (label, value, big) {
      return '<div class="t-row"><span class="lbl">' + label + '</span><span class="' + (big ? "amt" : "muted num") + '">' + value + "</span></div>";
    };
    if (type === "discount" && amount) return row("Discount", "- " + fmtMoney(amount)) + row("Total Price", fmtMoney(total), true);
    if (type === "paid" && amount) return row("Total Price", fmtMoney(total)) + row("Paid", "- " + fmtMoney(amount)) + row("Balance Due", fmtMoney(total - amount), true);
    return row("Total Price", fmtMoney(total), true);
  }

  function draftErrors() {
    var errs = [];
    if (!state.draft.clientName.trim()) errs.push("Client name is required.");
    var validLines = state.draft.lines.filter(function (l) {
      return l.itemId;
    });
    if (validLines.length === 0) errs.push("Add at least one item.");
    if (draftAdjust() > draftSubtotal() + draftDeliveryCharges()) errs.push("Discount / paid amount is more than the bill.");
    validLines.forEach(function (l) {
      var item = resolveLineItem(l);
      if (!item) {
        errs.push(
          "\"" + (l.query || "An item") + "\" is not in your inventory list any more. Pick it again from the list.",
        );
        return;
      }
      if (item && l.qty > item.qty) {
        errs.push(
          "Only " +
            item.qty +
            " " +
            unitLabel(item.unit) +
            " of " +
            item.name +
            " in stock.",
        );
      }
      if (item && l.qty <= 0) {
        errs.push("Quantity for " + item.name + " must be greater than 0.");
      }
      if (item) {
        var cO = colorOptOf(item, l.colorPick);
        if (optHasQty(cO) && l.qty > Number(cO.qty)) {
          errs.push("Only " + Number(cO.qty) + " pcs of " + item.name + " in " + cO.name + " colour in stock.");
        }
        var sO = sizeOptOf(item, l.sizePick);
        if (optHasQty(sO) && l.qty > Number(sO.qty)) {
          errs.push("Only " + Number(sO.qty) + " pcs of " + item.name + " in size " + sO.label + " in stock.");
        }
      }
    });
    return errs;
  }

  async function saveDraftInvoice() {
    var errs = draftErrors();
    if (errs.length) {
      state.formErrors = errs;
      render();
      return;
    }
    var lines = state.draft.lines
      .filter(function (l) {
        return l.itemId;
      })
      .map(function (l) {
        var item = resolveLineItem(l);
        l.itemId = item.id;
        var unitPrice = typeof l.price === "number" ? l.price : item.price;
        var finalVariant = lineVariantLabel(l, item);
        var outLine = {
          itemId: item.id,
          name: item.name + (finalVariant ? " (" + finalVariant + ")" : ""),
          img: "", // photo is looked up from the item when shown; never stored in the invoice
          color: item.color,
          unit: item.unit,
          variant: finalVariant,
          colorPick: l.colorPick || "",
          sizePick: l.sizePick || "",
          qty: l.qty,
          price: unitPrice,
          amount: unitPrice * l.qty,
        };
        if (l.colorPick || l.sizePick) {
          outLine.variantBase =
            l.variantBase !== undefined
              ? l.variantBase
              : variantParts(l.variant)
                  .filter(function (p) {
                    return !colorOptOf(item, p) && !sizeOptOf(item, p);
                  })
                  .join(" · ");
        }
        return outLine;
      });
    var subtotal = lines.reduce(function (s, l) {
      return s + l.amount;
    }, 0);
    var deliveryCharges = Number(state.draft.deliveryCharges) || 0;
    var adjustAmount = draftAdjust();
    var adjustType = adjustAmount ? state.draft.adjustType : "";
    var total = subtotal + deliveryCharges - draftDiscount();

    lines.forEach(function (l) {
      var item = state.items.find(function (i) {
        return i.id === l.itemId;
      });
      if (item) adjustStock(item, l, -1);
    });

    var savedId;
    if (state.editingInvoiceId) {
      var existing = state.invoices.find(function (i) {
        return i.id === state.editingInvoiceId;
      });
      if (existing) {
        existing.date = state.draft.date;
        existing.deliveryCharges = deliveryCharges;
        existing.clientName = state.draft.clientName.trim();
        existing.phone = state.draft.phone.trim();
        existing.address = state.draft.address.trim();
        existing.lines = lines;
        existing.subtotal = subtotal;
        existing.total = total;
        existing.adjustType = adjustType;
        existing.adjustAmount = adjustAmount;
        savedId = existing.id;
      }
      state.editingInvoiceId = null;
      state.editingSnapshot = null;
    } else {
      var invoice = {
        id: uid(),
        invoiceNo: state.draft.invoiceNo,
        deliveryCharges: deliveryCharges,
        date: state.draft.date,
        clientName: state.draft.clientName.trim(),
        phone: state.draft.phone.trim(),
        address: state.draft.address.trim(),
        lines: lines,
        subtotal: subtotal,
        total: total,
        adjustType: adjustType,
        adjustAmount: adjustAmount,
      };
      state.invoices.unshift(invoice);
      savedId = invoice.id;
    }

    saveItems();
    saveInvoices();
    saveCounter();
    if (state.draft.sourceOrderId) {
      setOrderStatus(state.draft.sourceOrderId, "billed", {
        invoiceId: savedId,
      });
    }
    state.draft = null;
    state.formErrors = null;
    state.activeInvoiceId = savedId;
    state.view = "invoice-view";
    render();
  }

  function cancelDraft() {
    if (state.editingInvoiceId) {
      var backToId = state.editingInvoiceId;
      abandonEditIfAny();
      state.draft = null;
      state.formErrors = null;
      state.activeInvoiceId = backToId;
      state.view = "invoice-view";
      render();
      return;
    }
    state.draft = null;
    state.formErrors = null;
    goTo("dashboard");
  }

  function editInvoice(id) {
    var inv = state.invoices.find(function (i) {
      return i.id === id;
    });
    if (!inv) return;
    // put this invoice's quantities back into stock so they can be re-allocated / adjusted
    inv.lines.forEach(function (l) {
      var item = resolveLineItem({ itemId: l.itemId, name: nameWithoutVariant(l.name || "", l.variant || "") });
      if (item) adjustStock(item, l, 1);
    });
    saveItems();
    state.editingInvoiceId = inv.id;
    state.editingSnapshot = inv.lines.map(function (l) {
      return { itemId: l.itemId, qty: l.qty, colorPick: l.colorPick || "", sizePick: l.sizePick || "" };
    });
    state.draft = {
      invoiceNo: inv.invoiceNo,
      deliveryCharges: inv.deliveryCharges || 0,
      adjustType: inv.adjustType || "",
      adjustAmount: inv.adjustAmount || "",
      date: inv.date,
      clientName: inv.clientName,
      phone: inv.phone || "",
      address: inv.address || "",
      lines: inv.lines.map(function (l) {
        var item = resolveLineItem({ itemId: l.itemId, name: nameWithoutVariant(l.name || "", l.variant || "") });
        // preserve the price this line was actually billed at, so editing
        // an invoice that had a pack price on it doesn't quietly reset
        // back to the item's normal single-piece price.
        var carriedPrice =
          item && typeof l.price === "number" && l.price !== item.price
            ? l.price
            : undefined;
        return {
          id: uid(),
          itemId: item ? item.id : l.itemId,
          qty: l.qty,
          query: item ? item.name : l.name || "",
          price: carriedPrice,
          // carry the pack/variant label forward too, otherwise editing a
          // pack order and saving again silently drops the "(3 Pc)" style
          // label from the name and the bill's quantity column.
          variant: l.variant || "",
          colorPick: l.colorPick || "",
          sizePick: l.sizePick || "",
          variantBase: l.variantBase,
        };
      }),
    };
    state.formErrors = null;
    state.view = "new-invoice";
    render();
  }

  function viewInvoice(id) {
    state.activeInvoiceId = id;
    state.view = "invoice-view";
    render();
  }
  function confirmDeleteInvoice(id) {
    state.modal = { type: "confirmDeleteInvoice", payload: { id: id } };
    render();
  }
  async function deleteInvoice(id) {
    var inv = state.invoices.find(function (i) {
      return i.id === id;
    });
    if (inv) {
      // restore stock for the deleted invoice's lines
      inv.lines.forEach(function (l) {
        var item = state.items.find(function (i) {
          return i.id === l.itemId;
        });
        if (item) adjustStock(item, l, 1);
      });
      saveItems();
    }
    state.invoices = state.invoices.filter(function (i) {
      return i.id !== id;
    });
    saveInvoices();
    state.modal = null;
    if (state.activeInvoiceId === id) {
      state.activeInvoiceId = null;
      state.view = "invoices";
    }
    render();
  }

  function viewClientInvoices(clientName) {
    state.clientFilter = clientName;
    state.monthFilter = null;
    state.rangeFilter = null;
    state.view = "invoices";
    render();
  }

  function viewMonthInvoices(monthKey) {
    state.monthFilter = monthKey;
    state.clientFilter = null;
    state.rangeFilter = null;
    state.view = "invoices";
    render();
  }

  function viewRangeInvoices(from, to) {
    state.rangeFilter = { from: from || "", to: to || "" };
    state.clientFilter = null;
    state.monthFilter = null;
    state.view = "invoices";
    render();
  }

  function viewItemOrders(itemId) {
    state.activeItemId = itemId;
    state.view = "item-orders";
    render();
  }

  /* ================= render helpers ================= */
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      }[c];
    });
  }

  /* What the customer picked (pack size, size, colour) is stored as one
     label like "3 Pc · White". These helpers split it into separate tags
     so staff can see at a glance exactly what was ordered — on the order
     card, in the bill editor, and on the printed bill. */
  function isPlaceholderPack(part) {
    return /^(standard|1\s*(pc|pcs|pair|packet|yard|gram))$/i.test(
      String(part || "").trim(),
    );
  }
  function variantParts(variant) {
    var parts = String(variant || "")
      .split("·")
      .map(function (p) {
        return p.trim();
      })
      .filter(Boolean);
    // "Standard" / "1 pc" / "1 pair" are placeholder pack labels (an item
    // with no pack sizes set in the Warehouse). They aren't a real pack
    // choice, so they're dropped and the quantity is read as pieces.
    parts = parts.filter(function (p) {
      return !isPlaceholderPack(p);
    });
    return parts;
  }
  function variantTagsHtml(variant) {
    var parts = variantParts(variant);
    if (!parts.length) return "";
    return (
      '<div class="var-tags">' +
      parts
        .map(function (p) {
          return '<span class="var-tag">' + esc(p) + "</span>";
        })
        .join("") +
      "</div>"
    );
  }
  // older saved bills had the label glued onto the item name as
  // "Name (3 Pc · White)"; drop it there since it now has its own line.
  function nameWithoutVariant(name, variant) {
    var n = String(name || "");
    if (!variant) return n;
    var suffix = " (" + variant + ")";
    return n.slice(-suffix.length) === suffix
      ? n.slice(0, n.length - suffix.length)
      : n;
  }

  function beadsDivider() {
    var colors = ["var(--gold)", "var(--teal)", "var(--gold)", "var(--maroon)"];
    var dots = "";
    for (var i = 0; i < 28; i++) {
      dots +=
        '<span style="background:' + colors[i % colors.length] + '"></span>';
    }
    return '<div class="beads">' + dots + "</div>";
  }

  function invoiceFooterHTML() {
    return '<div class="inv-footer">JSK CREATION<span class="dot-sep"></span>Beads &amp; Jewellery Supply</div>';
  }

  function renderSidebar() {
    var pendingCount = pendingOrders().length;
    var navItems = [
      { id: "dashboard", label: "Dashboard" },
      { id: "orders", label: "Naya Order", badge: pendingCount },
      { id: "items", label: "Inventory" },
      { id: "categories", label: "Categories" },
      { id: "new-invoice", label: "New Invoice" },
      { id: "invoices", label: "Invoice History" },
      { id: "earnings", label: "Monthly Earnings" },
      { id: "bulk-orders", label: "Multi-Client Orders" },
      { id: "clients", label: "Clients" },
      { id: "cleanup", label: "Data Cleanup" },
    ];
    var buttons = navItems
      .map(function (n) {
        var active =
          state.view === n.id ||
          (state.view === "invoice-view" && n.id === "invoices") ||
          (state.view === "item-orders" && n.id === "items") ||
          (state.view === "bulk-invoice" && n.id === "bulk-orders") ||
          (state.view === "bulk-order-view" && n.id === "bulk-orders");
        return (
          '<button class="' +
          (active ? "active" : "") +
          '" data-nav="' +
          n.id +
          '"><span class="dot"></span>' +
          n.label +
          (n.badge
            ? '<span class="pill low" style="margin-left:8px;">' +
              n.badge +
              "</span>"
            : "") +
          "</button>"
        );
      })
      .join("");
    return (
      '<div class="sidebar no-print">' +
      '<div style="display:flex;align-items:center;gap:10px;"><img src="logo-mark.png" alt="JSK Creation" class="brand-mark"></div>' +
      '<div class="nav">' +
      buttons +
      "</div>" +
      '<a href="index.html" class="back-to-store">&larr; Back to Store</a>' +
      '<div class="sidebar-foot">' +
      state.invoices.length +
      " invoices billed<br>" +
      state.items.length +
      " items tracked</div>" +
      '<div class="sidebar-auth-row">' +
      '<button type="button" class="btn-link" data-change-password>Change Password</button>' +
      '<button type="button" class="btn-link" data-logout>Logout</button>' +
      "</div>" +
      "</div>"
    );
  }

  function fmtDateTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleString("en-IN", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function renderOrders() {
    var pending = pendingOrders();
    var recentOther = state.orders
      .filter(function (o) {
        return o.status !== "pending";
      })
      .slice(0, 15);

    function orderCard(o, showActions) {
      var cust = o.customer || {};
      var lines = o.lines || [];
      var itemsHtml = lines
        .map(function (l) {
          return (
            "<tr><td>" +
            esc(l.name || "Item") +
            // show which pack/variant was ordered right here too, so a
            // pack order (e.g. "3 Pc") is clear before it's even billed —
            // not just after, on the generated invoice.
            variantTagsHtml(l.variant) +
            (l.preorder
              ? ' <span class="pill" style="background:#f3ece1;color:#8a6a3e;">pre-book · 2–4 wks</span>'
              : "") +
            "</td><td>" +
            l.qty +
            '</td><td class="num">' +
            fmtMoney((l.price || 0) * (l.qty || 0)) +
            "</td></tr>"
          );
        })
        .join("");
      var statusPill =
        o.status === "billed"
          ? '<span class="pill" style="background:#e6f4ea;color:#1f6e43;">billed</span>'
          : o.status === "dismissed"
            ? '<span class="pill low">dismissed</span>'
            : '<span class="pill low">pending</span>';
      var preorderPill = o.hasPreorder
        ? ' <span class="pill" style="background:#f3ece1;color:#8a6a3e;">pre-booking</span>'
        : "";
      return (
        '<div class="card" style="margin-bottom:16px;">' +
        '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;">' +
        "<div>" +
        '<h3 class="display" style="margin:0 0 4px;font-size:17px;">' +
        esc(cust.name || "Unknown customer") +
        " " +
        statusPill +
        preorderPill +
        "</h3>" +
        '<div class="muted">' +
        esc(cust.phone || "") +
        (cust.address || cust.city
          ? " &middot; " + esc([cust.address, cust.city].filter(Boolean).join(", "))
          : "") +
        "</div>" +
        (cust.notes
          ? '<div class="muted" style="margin-top:4px;">Note: ' + esc(cust.notes) + "</div>"
          : "") +
        "</div>" +
        '<div style="text-align:right;">' +
        '<div class="muted">' +
        fmtDateTime(o.createdAt) +
        "</div>" +
        '<div class="value teal" style="font-size:18px;">' +
        fmtMoney(o.total) +
        "</div>" +
        "</div>" +
        "</div>" +
        '<div class="table-wrap" style="margin-top:10px;"><table><thead><tr><th>Item</th><th>Qty</th><th>Amount</th></tr></thead><tbody>' +
        itemsHtml +
        "</tbody></table></div>" +
        (showActions
          ? '<div class="btn-row" style="margin-top:12px;">' +
            '<button class="btn btn-primary" data-bill-order="' +
            o.id +
            '">Bill Banayen</button>' +
            '<button class="btn btn-ghost" data-dismiss-order="' +
            o.id +
            '">Dismiss</button>' +
            "</div>"
          : "") +
        "</div>"
      );
    }

    return (
      '<div class="page-head">' +
      "<div><h1>Naya Order</h1><p>Website se aane wale orders yahan live aate hain. Har order check karke bill banayein.</p></div>" +
      "</div>" +
      beadsDivider() +
      (pending.length
        ? pending.map(function (o) { return orderCard(o, true); }).join("")
        : '<div class="empty"><div class="glyph">🧾</div><h3>Koi naya order nahi</h3><p>Jab customer website se order karega, wo yahan turant aa jayega.</p></div>') +
      (recentOther.length
        ? '<h3 class="display" style="margin:24px 0 12px;font-size:16px;">Purane Orders</h3>' +
          recentOther.map(function (o) { return orderCard(o, false); }).join("")
        : "")
    );
  }

  function renderDashboard() {
    var stockValue = state.items.reduce(function (s, i) {
      return s + i.qty * i.price;
    }, 0);
    var revenue = state.invoices.reduce(function (s, i) {
      return s + i.total;
    }, 0);
    var lowStock = state.items.filter(function (i) {
      return i.qty <= 5;
    });
    var recent = state.invoices.slice(0, 5);
    var pendingCount = pendingOrders().length;

    var months = monthlyEarnings();
    var thisKey = new Date().toISOString().slice(0, 7);
    var thisMonthObj = months.find(function (m) {
      return m.key === thisKey;
    });

    var recentRows = recent
      .map(function (inv) {
        return (
          "<tr>" +
          '<td><div style="display:flex;align-items:center;gap:10px;">' +
          '<div class="avatar-circle" style="background:' +
          colorFor(inv.clientName) +
          ';">' +
          initials(inv.clientName) +
          "</div>" +
          '<div><div class="item-name">' +
          esc(inv.clientName) +
          '</div><div class="muted">' +
          esc(inv.invoiceNo) +
          "</div></div>" +
          "</div></td>" +
          "<td>" +
          fmtDate(inv.date) +
          "</td>" +
          '<td><span class="pill ok">Billed</span></td>' +
          '<td class="num">' +
          fmtMoney(inv.total) +
          "</td>" +
          '<td><button class="btn btn-ghost" data-view-invoice="' +
          inv.id +
          '" style="padding:6px 12px;font-size:12px;">View</button></td>' +
          "</tr>"
        );
      })
      .join("");

    var lowStockHtml = lowStock.length
      ? lowStock
          .map(function (i) {
            return (
              '<tr><td class="item-name" style="display:flex;align-items:center;gap:10px;">' +
              thumbHTML(i, 28) +
              " " +
              esc(i.name) +
              '</td><td><span class="pill low">' +
              i.qty +
              " " +
              unitLabel(i.unit) +
              " left</span></td></tr>"
            );
          })
          .join("")
      : '<tr><td class="muted" style="padding:14px 10px;">All items are well stocked.</td></tr>';

    return (
      '<div class="page-head">' +
      "<div><h1>Dashboard</h1><p>Overview of stock and billing for JSK Creation.</p></div>" +
      '<button class="btn btn-primary" data-nav="new-invoice">+ New Invoice</button>' +
      "</div>" +
      beadsDivider() +
      '<div class="card dash-hero" data-nav="earnings" style="cursor:pointer;">' +
      '<div class="dash-hero-row">' +
      "<div>" +
      '<div class="label">Total Revenue</div>' +
      '<div class="dash-hero-value">' +
      fmtMoney(revenue) +
      "</div>" +
      '<div style="margin-top:10px;display:flex;align-items:center;gap:8px;">' +
      changePillHtml(thisMonthObj) +
      '<span class="muted">vs last month</span>' +
      "</div>" +
      "</div>" +
      '<div class="dash-hero-link muted">See Monthly Earnings →</div>' +
      "</div>" +
      "</div>" +
      '<div class="grid stat-grid" style="margin-top:20px;">' +
      '<div class="stat" style="cursor:pointer;" data-nav="orders"><div class="label">Naya Order</div><div class="value' +
      (pendingCount ? " teal" : "") +
      '">' +
      pendingCount +
      "</div></div>" +
      '<div class="stat"><div class="label">Items Tracked</div><div class="value">' +
      state.items.length +
      "</div></div>" +
      '<div class="stat"><div class="label">Stock Value</div><div class="value teal">' +
      fmtMoney(stockValue) +
      "</div></div>" +
      '<div class="stat" style="cursor:pointer;" data-nav="invoices"><div class="label">Invoices Billed</div><div class="value">' +
      state.invoices.length +
      "</div></div>" +
      "</div>" +
      '<div class="grid" style="grid-template-columns:1.4fr 1fr; margin-top:28px; align-items:start;">' +
      '<div class="card">' +
      '<h3 class="display" style="margin:0 0 12px;font-size:17px;">Recent Invoices</h3>' +
      (recent.length
        ? '<div class="table-wrap"><table><tbody>' +
          recentRows +
          "</tbody></table></div>"
        : '<div class="empty"><div class="glyph">🧾</div><h3>No invoices yet</h3><p>Create your first invoice to see it here.</p></div>') +
      "</div>" +
      '<div class="card">' +
      '<h3 class="display" style="margin:0 0 12px;font-size:17px;">Low Stock</h3>' +
      '<div class="table-wrap"><table><tbody>' +
      lowStockHtml +
      "</tbody></table></div>" +
      "</div>" +
      "</div>"
    );
  }

  function renderItems() {
    var query = (state.itemSearchQuery || "").trim().toLowerCase();
    var filteredItems = query
      ? state.items.filter(function (i) {
          var words = i.name.toLowerCase().split(/\s+/);
          return (
            i.name.toLowerCase().indexOf(query) > -1 ||
            words.some(function (w) {
              return w.indexOf(query) === 0;
            })
          );
        })
      : state.items;

    var rows = filteredItems
      .map(function (i) {
        var low = i.qty <= 5;
        var out = i.qty <= 0;
        var onWeb = i.showWeb !== false;
        return (
          "<tr>" +
          '<td class="web-cell"><button type="button" class="web-switch" role="switch" aria-checked="' +
          onWeb +
          '" data-toggle-web="' +
          i.id +
          '" aria-label="Show ' +
          esc(i.name) +
          ' on the website" title="' +
          (onWeb ? "Shown on the website. Click to hide." : "Hidden from the website. Click to show.") +
          '"><span class="web-track"></span><span class="web-state">' +
          (onWeb ? "Shown" : "Hidden") +
          "</span></button></td>" +
          '<td style="width:44px;">' +
          thumbHTML(i, 40) +
          "</td>" +
          '<td class="item-name">' +
          esc(i.name) +
          (i.listing === "prebook"
            ? ' <span class="pill" style="background:#f3ece1;color:#8a6a3e;">pre-booking</span>'
            : "") +
          (i.trending
            ? ' <span class="pill" style="background:#fbeecb;color:#8a5a10;">⭐ trending</span>'
            : "") +
          '<div class="muted">' +
          categoryLabel(i.cat) +
          (i.sku ? " &middot; " + esc(i.sku) : "") +
          "</div></td>" +
          "<td>" +
          i.qty +
          " " +
          unitLabel(i.unit) +
          " " +
          (out
            ? '<span class="pill low" style="margin-left:8px;">out of stock</span>'
            : low
              ? '<span class="pill low" style="margin-left:8px;">low</span>'
              : "") +
          "</td>" +
          '<td class="num">' +
          fmtMoney(i.price) +
          " / " +
          unitLabel(i.unit) +
          "</td>" +
          '<td class="num">' +
          fmtMoney(i.qty * i.price) +
          "</td>" +
          '<td style="text-align:right; white-space:nowrap;">' +
          '<button class="btn btn-ghost" data-view-orders="' +
          i.id +
          '" style="padding:6px 12px;font-size:12px;">View Orders</button> ' +
          '<button class="btn btn-ghost" data-edit-item="' +
          i.id +
          '" style="padding:6px 12px;font-size:12px;">Edit</button> ' +
          '<button class="btn btn-danger" data-del-item="' +
          i.id +
          '" style="padding:6px 12px;font-size:12px;">Delete</button>' +
          "</td>" +
          "</tr>"
        );
      })
      .join("");

    var emptyState = state.items.length
      ? '<div class="empty"><div class="glyph">🔎</div><h3>No matches</h3><p>No items match "' +
        esc(state.itemSearchQuery) +
        '".</p></div>'
      : '<div class="empty"><div class="glyph">📦</div><h3>No items yet</h3><p>Add your first item to start building invoices.</p></div>';

    return (
      '<div class="page-head">' +
      "<div><h1>Inventory</h1><p>Items you stock. These are the exact same items shown live on the website — edit stock, price or details here and the site updates automatically.</p></div>" +
      '<div class="btn-row">' +
      '<button class="btn ' + (state.preBookingOn ? "btn-primary" : "btn-ghost") + '" data-toggle-prebook title="Show or hide the Pre-Booking section on the website">' +
      (state.preBookingOn ? "Pre-Booking: ON" : "Pre-Booking: OFF") +
      "</button>" +
      '<div class="icon-field" style="width:230px;">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>' +
      '<input type="text" data-item-search value="' +
      esc(state.itemSearchQuery || "") +
      '" placeholder="Search items…">' +
      "</div>" +
      '<button class="btn btn-ghost" data-new-bulk-invoice>+ Multi-Client Order</button>' +
      '<button class="btn btn-gold" data-add-item>+ Add Item</button>' +
      "</div>" +
      "</div>" +
      beadsDivider() +
      '<div class="card">' +
      (filteredItems.length
        ? '<div class="table-wrap"><table><thead><tr><th class="web-cell">Website</th><th></th><th>Item Name</th><th>Quantity We Have</th><th>Price per pc</th><th>Stock Value</th><th></th></tr></thead><tbody>' +
          rows +
          "</tbody></table></div>"
        : emptyState) +
      "</div>"
    );
  }

  function renderCategories() {
    var rows = orderedCategories()
      .map(function (entry) {
        var c = entry.cat;
        var count = state.items.filter(function (i) {
          return i.cat === c.id;
        }).length;
        var childCount = subCategoriesOf(c.id).length;
        return (
          "<tr>" +
          '<td class="item-name" style="' +
          (entry.depth ? "padding-left:34px;" : "") +
          '">' +
          (entry.depth ? "↳ " : "") +
          esc(c.label) +
          '<div class="muted">' +
          esc(c.id) +
          (childCount
            ? " &middot; " + childCount + " sub-categor" + (childCount === 1 ? "y" : "ies")
            : "") +
          "</div></td>" +
          "<td>" +
          count +
          " item" +
          (count === 1 ? "" : "s") +
          "</td>" +
          '<td style="text-align:right; white-space:nowrap;">' +
          (entry.depth === 0
            ? '<button class="btn btn-ghost" data-add-subcategory="' +
              c.id +
              '" style="padding:6px 12px;font-size:12px;">+ Sub-category</button> '
            : "") +
          '<button class="btn btn-ghost" data-edit-category="' +
          c.id +
          '" style="padding:6px 12px;font-size:12px;">Edit</button> ' +
          '<button class="btn btn-danger" data-del-category="' +
          c.id +
          '" style="padding:6px 12px;font-size:12px;">Delete</button>' +
          "</td>" +
          "</tr>"
        );
      })
      .join("");

    return (
      '<div class="page-head">' +
      "<div><h1>Categories</h1><p>These are the exact categories shown on the website's Shop By Category menu and in the item form below — add, rename, nest, or remove one and the site updates automatically.</p></div>" +
      '<button class="btn btn-gold" data-add-category>+ Add Category</button>' +
      "</div>" +
      beadsDivider() +
      '<div class="card">' +
      (state.categories.length
        ? '<div class="table-wrap"><table><thead><tr><th>Category</th><th>Items</th><th></th></tr></thead><tbody>' +
          rows +
          "</tbody></table></div>"
        : '<div class="empty"><div class="glyph">🏷️</div><h3>No categories yet</h3><p>Add your first category.</p></div>') +
      "</div>"
    );
  }

  /* builds the markup for a single invoice line row; kept standalone (rather
     than inline in renderNewInvoice) so a single row can be re-rendered on
     its own while the item combobox is being typed into — re-rendering the
     whole page on every keystroke is what was causing the flicker/"refresh"
     bug when adding items to an invoice */
  function buildLineRowHTML(l) {
    var item = resolveLineItem(l);
    var unitPrice = item ? (typeof l.price === "number" ? l.price : item.price) : 0;
    var amount = item ? unitPrice * l.qty : 0;
    var query = item ? item.name : l.query || "";
    var isActive = state.activeComboLine === l.id;
    var hasExact = state.items.some(function (i) {
      return i.name.trim().toLowerCase() === query.trim().toLowerCase();
    });
    var listHtml = "";
    if (isActive) {
      // no cap here: every matching item must be listed (the list scrolls)
      var matches = comboFilter(state.items, query);
      listHtml += matches
        .map(function (i) {
          return (
            '<div class="combo-item" data-combo-pick="' +
            l.id +
            '" data-combo-item-id="' +
            i.id +
            '">' +
            thumbHTML(i, 24) +
            '<div class="combo-item-text"><div class="combo-item-name">' +
            esc(i.name) +
            '</div><div class="muted" style="font-size:11px;">' +
            i.qty +
            " " +
            unitLabel(i.unit) +
            " left &middot; " +
            fmtMoney(i.price) +
            "/" +
            unitLabel(i.unit) +
            "</div></div>" +
            "</div>"
          );
        })
        .join("");
      if (query.trim() && !hasExact) {
        listHtml +=
          '<div class="combo-item combo-add" data-combo-quickadd="' +
          l.id +
          '" data-combo-quickadd-name="' +
          esc(query.trim()) +
          '">+ Add "' +
          esc(query.trim()) +
          '" as new item</div>';
      }
      if (!matches.length && !query.trim()) {
        listHtml += '<div class="combo-empty muted">Type to search items…</div>';
      }
    }
    return (
      '<div class="line-item-row" id="line-row-' +
      l.id +
      '">' +
      '<div class="combo">' +
      '<input type="text" class="combo-input" data-combo-input="' +
      l.id +
      '" value="' +
      esc(query) +
      '" placeholder="Type item name…" autocomplete="off">' +
      (item && lineOptionsHtml(l, item) ? "" : variantTagsHtml(l.variant)) +
      (item
        ? '<div class="li-pic">' +
          thumbHTML(
            Object.assign({}, item, {
              img: colorPhotoSrc(item, l.colorPick) || item.img || "",
            }),
            56,
          ) +
          "</div>"
        : "") +
      lineOptionsHtml(l, item) +
      (item
        ? '<button type="button" class="combo-edit-link" title="Edit this item" aria-label="Edit this item" data-edit-line-item="' + esc(item.id) + '">✎</button>'
        : "") +
      (isActive ? '<div class="combo-list">' + listHtml + "</div>" : "") +
      "</div>" +
      '<input type="number" class="li-qty" min="0" step="1" inputmode="numeric" aria-label="Quantity" value="' +
      l.qty +
      '" data-line="' +
      l.id +
      '" data-field="qty">' +
      '<div class="muted li-price" style="text-align:right;">' +
      (item
        ? fmtMoney(unitPrice) + "/" + (linePackLabel(l) || unitLabel(item.unit))
        : "—") +
      "</div>" +
      '<div class="amt">' +
      fmtMoney(amount) +
      "</div>" +
      '<button class="remove-row" data-remove-line="' +
      l.id +
      '" title="Remove">✕</button>' +
      "</div>"
    );
  }

  function renderNewInvoice() {
    if (!state.draft) startDraft();
    var d = state.draft;

    ensureLineShots(d.lines);
    var lineRows = d.lines.map(buildLineRowHTML).join("");

    var errs = state.formErrors;
    var errHtml =
      errs && errs.length
        ? '<div style="background:#FBEEEA;border:1px solid #EAD3CC;color:var(--danger);padding:12px 14px;border-radius:8px;font-size:13px;margin-bottom:16px;">' +
          errs.map(esc).join("<br>") +
          "</div>"
        : "";

    return (
      '<div class="page-head">' +
      "<div><h1>" +
      (state.editingInvoiceId ? "Edit Invoice" : "New Invoice") +
      "</h1><p>Invoice " +
      esc(d.invoiceNo) +
      " · " +
      fmtDate(d.date) +
      "</p></div>" +
      '<div class="btn-row">' +
      '<button class="btn btn-ghost" data-cancel-draft>Cancel</button>' +
      '<button class="btn btn-primary" data-save-draft>' +
      (state.editingInvoiceId ? "Save Changes" : "Save &amp; View Invoice") +
      "</button>" +
      "</div>" +
      "</div>" +
      beadsDivider() +
      errHtml +
      '<div class="grid" style="grid-template-columns:1fr 1fr;">' +
      '<div class="card">' +
      '<h3 class="display" style="margin:0 0 14px;font-size:16px;">Client Details</h3>' +
      '<div class="field"><label>Client Name</label><div class="icon-field">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>' +
      '<input type="text" data-draft-field="clientName" value="' +
      esc(d.clientName) +
      '" placeholder="e.g. Yash Gota">' +
      "</div></div>" +
      '<div class="field-row">' +
      '<div class="field"><label>Phone Number</label><div class="icon-field">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/></svg>' +
      '<input type="text" data-draft-field="phone" value="' +
      esc(d.phone) +
      '" placeholder="03xx-xxxxxxx">' +
      "</div></div>" +
      '<div class="field"><label>Date</label><div class="icon-field">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>' +
      '<input type="date" data-draft-field="date" value="' +
      d.date +
      '">' +
      "</div></div>" +
      "</div>" +
      '<div class="field"><label>Client Address</label><div class="icon-field">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0z"/><circle cx="12" cy="10" r="3"/></svg>' +
      '<input type="text" data-draft-field="address" value="' +
      esc(d.address) +
      '" placeholder="Shop / city">' +
      "</div></div>" +
      "</div>" +
      '<div class="card">' +
      '<h3 class="display" style="margin:0 0 14px;font-size:16px;">Invoice Meta</h3>' +
      '<div class="field"><label>Invoice No.</label><div class="prefix-input"><span class="prefix-tag">JSK</span><input type="text" value="' +
      esc(d.invoiceNo.replace(/^JSK-/, "")) +
      '" disabled></div></div>' +
      '<div class="field"><label>Delivery Charges</label><div class="prefix-input"><span class="prefix-tag">Rs.</span><input type="number" min="0" step="1" data-draft-field="deliveryCharges" value="' +
      (Number(d.deliveryCharges) || 0) +
      '" placeholder="0"></div></div>' +
      '<p class="field-hint">Invoice numbers are generated automatically in sequence.</p>' +
      "</div>" +
      "</div>" +
      '<div class="card li-card" style="margin-top:20px;">' +
      '<h3 class="display" style="margin:0 0 14px;font-size:16px;">Items</h3>' +
      (state.items.length
        ? '<div class="line-item-row line-head muted" style="font-size:11px;text-transform:uppercase;letter-spacing:0.06em;"><div>Item</div><div>Qty</div><div style="text-align:right;">Price</div><div style="text-align:right;">Amount</div><div></div></div>' +
          lineRows +
          '<button class="add-row-btn" data-add-line>+ Add another item</button>'
        : '<div class="empty"><div class="glyph">📦</div><h3>No items in inventory</h3><p>Add items in the Inventory tab first.</p></div>') +
      '<div class="totals-box"><div class="row" style="flex-direction:column; align-items:flex-end; gap:6px;">' +
      '<div style="display:flex; gap:26px; align-items:baseline;"><span class="lbl">Items Subtotal</span><span class="muted num" id="draft-subtotal">' +
      fmtMoney(draftSubtotal()) +
      "</span></div>" +
      '<div style="display:flex; gap:26px; align-items:baseline;"><span class="lbl">Delivery Charges</span><span class="muted num" id="draft-delivery">' +
      fmtMoney(draftDeliveryCharges()) +
      "</span></div>" +
      '<div id="draft-end">' + totalsEndHtml(draftTotal(), d.adjustType, draftAdjust()) + "</div>" +
      '<div class="adjust-box"><select data-draft-field="adjustType" aria-label="Discount or paid">' +
      [["", "No discount / payment"], ["discount", "Discount"], ["paid", "Paid"]]
        .map(function (o) {
          return '<option value="' + o[0] + '"' + ((d.adjustType || "") === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
        })
        .join("") +
      '</select><input type="number" min="0" step="1" inputmode="numeric" data-draft-field="adjustAmount" aria-label="Amount in rupees" placeholder="Amount (Rs.)" value="' +
      esc(d.adjustAmount || "") +
      '"' + (d.adjustType ? "" : " disabled") + "></div>" +
      "</div></div>" +
      "</div>"
    );
  }

  /* returns invoices grouped into calendar months, oldest first, each with
     total earned, invoice count, and % change vs the previous month —
     used to power the Monthly Earnings page (chart + up/down trend) */
  function monthlyEarnings() {
    var map = {};
    state.invoices.forEach(function (inv) {
      var key = (inv.date || "").slice(0, 7);
      if (!key) return;
      if (!map[key]) map[key] = { key: key, total: 0, count: 0 };
      map[key].total += inv.total;
      map[key].count += 1;
    });
    var list = Object.keys(map).map(function (k) {
      return map[k];
    });
    list.sort(function (a, b) {
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    list.forEach(function (m, idx) {
      m.label = new Date(m.key + "-01T00:00:00").toLocaleDateString("en-IN", {
        month: "short",
        year: "numeric",
      });
      if (idx > 0) {
        var prevTotal = list[idx - 1].total;
        m.hasPrev = true;
        if (prevTotal > 0) {
          m.change = ((m.total - prevTotal) / prevTotal) * 100;
        } else {
          m.change = m.total > 0 ? 100 : 0;
        }
      } else {
        m.hasPrev = false;
        m.change = 0;
      }
    });
    return list;
  }

  /* small "▲ 4.2%" / "▼ 1.1%" trend pill, shared between the Dashboard and
     the Monthly Earnings page */
  function changePillHtml(m) {
    if (!m || !m.hasPrev) {
      return '<span class="pill" style="background:var(--line);color:#8A7A6B;">— New</span>';
    }
    var up = m.change >= 0;
    return (
      '<span class="pill ' +
      (up ? "ok" : "low") +
      '">' +
      (up ? "▲ " : "▼ ") +
      Math.abs(m.change).toFixed(1) +
      "%</span>"
    );
  }

  /* ---------- Shopify-style sales chart (smooth curve + gradient fill) ---------- */

  /* smooth curve through points using a Catmull-Rom -> cubic-bezier conversion */
  function smoothLinePath(pts) {
    if (!pts.length) return "";
    if (pts.length === 1) {
      return "M " + pts[0].x.toFixed(2) + " " + pts[0].y.toFixed(2);
    }
    var d = "M " + pts[0].x.toFixed(2) + " " + pts[0].y.toFixed(2);
    for (var i = 0; i < pts.length - 1; i++) {
      var p0 = pts[i === 0 ? 0 : i - 1];
      var p1 = pts[i];
      var p2 = pts[i + 1];
      var p3 = pts[i + 2 < pts.length ? i + 2 : i + 1];
      var c1x = p1.x + (p2.x - p0.x) / 6;
      var c1y = p1.y + (p2.y - p0.y) / 6;
      var c2x = p2.x - (p3.x - p1.x) / 6;
      var c2y = p2.y - (p3.y - p1.y) / 6;
      d +=
        " C " +
        c1x.toFixed(2) +
        " " +
        c1y.toFixed(2) +
        ", " +
        c2x.toFixed(2) +
        " " +
        c2y.toFixed(2) +
        ", " +
        p2.x.toFixed(2) +
        " " +
        p2.y.toFixed(2);
    }
    return d;
  }

  /* rounds a max value up to a "nice" number so gridlines read cleanly (0 / half / max) */
  function niceCeil(n) {
    if (!n || n <= 0) return 1;
    var mag = Math.pow(10, Math.floor(Math.log10(n)));
    var norm = n / mag;
    var niceNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
    return niceNorm * mag;
  }

  /* compact currency for axis labels: Rs. 5K / Rs. 1.2M */
  function shortMoney(n) {
    n = Number(n) || 0;
    var sign = n < 0 ? "-" : "";
    n = Math.abs(n);
    var trim = function (v) {
      return (Math.round(v * 10) / 10).toString();
    };
    if (n >= 1000000) return sign + "Rs. " + trim(n / 1000000) + "M";
    if (n >= 1000) return sign + "Rs. " + trim(n / 1000) + "K";
    return sign + "Rs. " + trim(n);
  }

  /* builds a full Shopify-style "Total Sales" card: big number, trend badge,
     smooth gradient-area chart with an optional dotted previous-period line,
     and a small legend underneath. months = monthlyEarnings() list. */
  function shopifySalesCardHtml(months, title) {
    var current = months.slice(-12);
    var previous = months.slice(-24, -12);

    var curTotal = current.reduce(function (s, m) {
      return s + m.total;
    }, 0);
    var prevTotal = previous.reduce(function (s, m) {
      return s + m.total;
    }, 0);
    var periodChange = prevTotal > 0 ? ((curTotal - prevTotal) / prevTotal) * 100 : curTotal > 0 ? 100 : 0;
    var periodUp = periodChange >= 0;
    var hasComparison = previous.length > 0;

    var headHtml =
      '<div class="shopify-card-head">' +
      '<div class="shopify-card-title">' +
      esc(title || "Total Sales") +
      "</div>" +
      '<svg viewBox="0 0 24 24" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" class="shopify-card-icon"><path d="M3 3v18h18"/><path d="M18.7 8-13 13.5 8.5 10 3 15.5"/></svg>' +
      "</div>" +
      '<div class="shopify-card-value-row">' +
      '<div class="shopify-card-value">' +
      fmtMoney(curTotal) +
      "</div>" +
      (hasComparison
        ? '<div class="shopify-card-change ' +
          (periodUp ? "up" : "down") +
          '">' +
          (periodUp ? "↑ " : "↓ ") +
          Math.abs(periodChange).toFixed(0) +
          "%</div>"
        : "") +
      "</div>";

    if (current.length < 2) {
      return (
        headHtml +
        '<div class="empty" style="padding:30px 10px;"><div class="glyph">📈</div><h3>Not enough data yet</h3><p>Save a couple of invoices to see your sales trend here.</p></div>'
      );
    }

    var padL = 8,
      padR = 8,
      padT = 10,
      padB = 10,
      vbW = 1000,
      vbH = 240;
    var plotW = vbW - padL - padR;
    var plotH = vbH - padT - padB;
    var allTotals = current
      .map(function (m) {
        return m.total;
      })
      .concat(
        previous.map(function (m) {
          return m.total;
        })
      );
    var niceMax = niceCeil(Math.max.apply(null, allTotals.concat([0])));

    function toPoints(arr) {
      var n = arr.length;
      return arr.map(function (m, i) {
        var x = n > 1 ? padL + (i * plotW) / (n - 1) : padL + plotW / 2;
        var ratio = niceMax ? m.total / niceMax : 0;
        var y = padT + (1 - ratio) * plotH;
        return { x: x, y: y, m: m };
      });
    }

    var curPts = toPoints(current);
    var prevPts = toPoints(previous);
    var curLineD = smoothLinePath(curPts);
    var prevLineD = prevPts.length > 1 ? smoothLinePath(prevPts) : "";
    var baseY = padT + plotH;
    var curveTail = curLineD.replace(/^M [^ ]+ [^ ]+ /, "");
    var curAreaD =
      "M " +
      curPts[0].x.toFixed(2) +
      " " +
      baseY.toFixed(2) +
      " L " +
      curPts[0].x.toFixed(2) +
      " " +
      curPts[0].y.toFixed(2) +
      " " +
      curveTail +
      " L " +
      curPts[curPts.length - 1].x.toFixed(2) +
      " " +
      baseY.toFixed(2) +
      " Z";

    var gridYTop = padT,
      gridYMid = padT + plotH / 2,
      gridYBase = baseY;
    var gridLinesHtml =
      '<line x1="' +
      padL +
      '" y1="' +
      gridYTop.toFixed(1) +
      '" x2="' +
      (padL + plotW).toFixed(1) +
      '" y2="' +
      gridYTop.toFixed(1) +
      '" class="chart-grid"></line>' +
      '<line x1="' +
      padL +
      '" y1="' +
      gridYMid.toFixed(1) +
      '" x2="' +
      (padL + plotW).toFixed(1) +
      '" y2="' +
      gridYMid.toFixed(1) +
      '" class="chart-grid"></line>' +
      '<line x1="' +
      padL +
      '" y1="' +
      gridYBase.toFixed(1) +
      '" x2="' +
      (padL + plotW).toFixed(1) +
      '" y2="' +
      gridYBase.toFixed(1) +
      '" class="chart-grid chart-grid-base"></line>';

    var dotsHtml = curPts
      .map(function (p) {
        return (
          '<circle cx="' +
          p.x.toFixed(2) +
          '" cy="' +
          p.y.toFixed(2) +
          '" r="4" class="chart-dot" data-view-month="' +
          p.m.key +
          '"><title>' +
          esc(p.m.label) +
          ": " +
          esc(fmtMoney(p.m.total)) +
          "</title></circle>"
        );
      })
      .join("");

    var chartId = "salesFill" + Math.random().toString(36).slice(2, 8);
    var svgHtml =
      '<svg class="shopify-chart-svg" viewBox="0 0 ' +
      vbW +
      " " +
      vbH +
      '" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">' +
      '<defs><linearGradient id="' +
      chartId +
      '" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="var(--teal)" stop-opacity="0.30"></stop>' +
      '<stop offset="100%" stop-color="var(--teal)" stop-opacity="0"></stop>' +
      "</linearGradient></defs>" +
      gridLinesHtml +
      '<path d="' +
      curAreaD +
      '" fill="url(#' +
      chartId +
      ')" stroke="none"></path>' +
      (prevLineD ? '<path d="' + prevLineD + '" fill="none" class="chart-prev-line"></path>' : "") +
      '<path d="' +
      curLineD +
      '" fill="none" class="chart-cur-line"></path>' +
      dotsHtml +
      "</svg>";

    var yLabelsHtml =
      '<div class="chart-ylabel" style="top:0">' +
      shortMoney(niceMax) +
      "</div>" +
      '<div class="chart-ylabel" style="top:50%">' +
      shortMoney(niceMax / 2) +
      "</div>" +
      '<div class="chart-ylabel" style="top:100%">Rs. 0</div>';

    var xLabelsHtml = current
      .map(function (m) {
        return (
          '<div class="chart-xlabel" data-view-month="' +
          m.key +
          '">' +
          esc(m.label.split(" ")[0]) +
          "</div>"
        );
      })
      .join("");

    var curRangeLabel = current[0].label + " – " + current[current.length - 1].label;
    var prevRangeLabel = hasComparison ? previous[0].label + " – " + previous[previous.length - 1].label : "";
    var legendHtml =
      '<div class="shopify-chart-legend">' +
      '<span class="legend-item"><span class="legend-swatch solid"></span>' +
      esc(curRangeLabel) +
      "</span>" +
      (hasComparison
        ? '<span class="legend-item"><span class="legend-swatch dotted"></span>' + esc(prevRangeLabel) + "</span>"
        : "") +
      "</div>";

    return (
      headHtml +
      '<div class="shopify-chart">' +
      '<div class="shopify-chart-plot">' +
      '<div class="chart-ylabels">' +
      yLabelsHtml +
      "</div>" +
      '<div class="chart-svg-wrap">' +
      svgHtml +
      "</div>" +
      "</div>" +
      '<div class="chart-xlabels">' +
      xLabelsHtml +
      "</div>" +
      "</div>" +
      legendHtml
    );
  }

  function renderEarnings() {
    var months = monthlyEarnings();

    var thisKey = new Date().toISOString().slice(0, 7);
    var thisMonth = months.find(function (m) {
      return m.key === thisKey;
    });
    var bestMonth = months.reduce(function (best, m) {
      return !best || m.total > best.total ? m : best;
    }, null);
    var avgMonthly = months.length
      ? months.reduce(function (s, m) {
          return s + m.total;
        }, 0) / months.length
      : 0;

    var salesCardHtml = months.length
      ? shopifySalesCardHtml(months, "Total Sales")
      : '<div class="empty"><div class="glyph">📈</div><h3>No earnings yet</h3><p>Save an invoice to start tracking monthly earnings.</p></div>';

    var rowsHtml = months
      .slice()
      .reverse()
      .map(function (m) {
        return (
          '<tr class="row-clickable" data-view-month="' +
          m.key +
          '" title="Click to see this month\u2019s invoices">' +
          '<td class="item-name">' +
          esc(m.label) +
          "</td>" +
          '<td class="muted">' +
          m.count +
          " invoice" +
          (m.count === 1 ? "" : "s") +
          "</td>" +
          '<td class="num">' +
          fmtMoney(m.total) +
          "</td>" +
          "<td>" +
          changePillHtml(m) +
          "</td>" +
          '<td style="text-align:right;"><button class="btn btn-ghost" data-view-month-btn="' +
          m.key +
          '" style="padding:6px 12px;font-size:12px;">View Invoices</button></td>' +
          "</tr>"
        );
      })
      .join("");

    var rangeFrom = state.earningsRangeFrom || "";
    var rangeTo = state.earningsRangeTo || "";
    var rangeResultHtml = "";
    if (rangeFrom || rangeTo) {
      var rangeMatch = state.invoices.filter(function (inv) {
        if (!inv.date) return false;
        if (rangeFrom && inv.date < rangeFrom) return false;
        if (rangeTo && inv.date > rangeTo) return false;
        return true;
      });
      var rangeTotal = rangeMatch.reduce(function (s, i) {
        return s + i.total;
      }, 0);
      rangeResultHtml =
        '<div class="totals-box" style="margin-top:14px;"><div class="row" style="flex-direction:column; align-items:flex-end; gap:6px;">' +
        '<div style="display:flex; gap:26px; align-items:baseline;"><span class="lbl">Invoices in range</span><span class="muted num">' +
        rangeMatch.length +
        "</span></div>" +
        '<div style="display:flex; gap:26px; align-items:baseline;"><span class="lbl">Total Earned</span><span class="amt">' +
        fmtMoney(rangeTotal) +
        "</span></div>" +
        "</div></div>" +
        (rangeMatch.length
          ? '<div style="text-align:right;margin-top:10px;"><button class="btn btn-ghost" data-view-range>View These Invoices</button></div>'
          : "");
    } else {
      rangeResultHtml =
        '<p class="muted" style="margin-top:12px;">Pick a start date and/or end date to see exactly how much you earned in that period.</p>';
    }

    return (
      '<div class="page-head">' +
      "<div><h1>Monthly Earnings</h1><p>Track how much you're earning each month, and whether it's trending up or down.</p></div>" +
      "</div>" +
      beadsDivider() +
      '<div class="grid stat-grid">' +
      '<div class="stat"><div class="label">This Month</div><div class="value teal">' +
      fmtMoney(thisMonth ? thisMonth.total : 0) +
      "</div></div>" +
      '<div class="stat"><div class="label">Change vs Last Month</div><div class="value">' +
      changePillHtml(thisMonth) +
      "</div></div>" +
      '<div class="stat"><div class="label">Best Month</div><div class="value">' +
      (bestMonth ? esc(bestMonth.label) : "—") +
      "</div></div>" +
      '<div class="stat"><div class="label">Average / Month</div><div class="value teal">' +
      fmtMoney(avgMonthly) +
      "</div></div>" +
      "</div>" +
      '<div class="card" style="margin-top:20px;">' +
      '<h3 class="display" style="margin:0 0 6px;font-size:16px;">Pick Your Own Dates</h3>' +
      '<p class="field-hint" style="margin:0 0 14px;">Choose exactly which day to start counting from and which day to stop.</p>' +
      '<div class="field-row">' +
      '<div class="field"><label>From</label><div class="icon-field">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>' +
      '<input type="date" data-earnings-range="from" value="' +
      esc(rangeFrom) +
      '"></div></div>' +
      '<div class="field"><label>To</label><div class="icon-field">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>' +
      '<input type="date" data-earnings-range="to" value="' +
      esc(rangeTo) +
      '"></div></div>' +
      "</div>" +
      rangeResultHtml +
      "</div>" +
      '<div class="card shopify-sales-card" style="margin-top:20px;">' +
      salesCardHtml +
      "</div>" +
      '<div class="card" style="margin-top:20px;">' +
      '<h3 class="display" style="margin:0 0 14px;font-size:16px;">Month by Month</h3>' +
      '<p class="field-hint" style="margin:0 0 10px;">Click any month to see exactly which invoices made it up.</p>' +
      (months.length
        ? '<div class="table-wrap"><table><thead><tr><th>Month</th><th>Invoices</th><th class="num">Earnings</th><th>Trend</th><th></th></tr></thead><tbody>' +
          rowsHtml +
          "</tbody></table></div>"
        : '<p class="muted">No invoices saved yet.</p>') +
      "</div>"
    );
  }

  function renderInvoicesList() {
    var list = state.invoices;
    var filterChip = "";
    if (state.clientFilter) {
      list = list.filter(function (inv) {
        return inv.clientName === state.clientFilter;
      });
      filterChip =
        '<div class="filter-chip">Showing invoices for ' +
        esc(state.clientFilter) +
        " <button data-clear-filter>✕</button></div>";
    } else if (state.monthFilter) {
      list = list.filter(function (inv) {
        return (inv.date || "").slice(0, 7) === state.monthFilter;
      });
      var mLabel = new Date(
        state.monthFilter + "-01T00:00:00",
      ).toLocaleDateString("en-IN", { month: "long", year: "numeric" });
      filterChip =
        '<div class="filter-chip">Showing invoices for ' +
        esc(mLabel) +
        " <button data-clear-filter>✕</button></div>";
    } else if (
      state.rangeFilter &&
      (state.rangeFilter.from || state.rangeFilter.to)
    ) {
      var rf = state.rangeFilter;
      list = list.filter(function (inv) {
        if (!inv.date) return false;
        if (rf.from && inv.date < rf.from) return false;
        if (rf.to && inv.date > rf.to) return false;
        return true;
      });
      filterChip =
        '<div class="filter-chip">Showing invoices ' +
        (rf.from ? "from " + esc(fmtDate(rf.from)) + " " : "") +
        (rf.to ? "to " + esc(fmtDate(rf.to)) : "") +
        " <button data-clear-filter>✕</button></div>";
    }

    var rows = list
      .map(function (inv) {
        return (
          "<tr>" +
          '<td class="item-name">' +
          esc(inv.invoiceNo) +
          "</td>" +
          "<td>" +
          esc(inv.clientName) +
          '<div class="muted">' +
          esc(inv.phone || "") +
          "</div></td>" +
          "<td>" +
          fmtDate(inv.date) +
          "</td>" +
          "<td>" +
          inv.lines.length +
          " item(s)</td>" +
          '<td class="num">' +
          fmtMoney(inv.total) +
          "</td>" +
          '<td style="text-align:right; white-space:nowrap;">' +
          '<button class="btn btn-ghost" data-view-invoice="' +
          inv.id +
          '" style="padding:6px 12px;font-size:12px;">View</button> ' +
          '<button class="btn btn-ghost" data-edit-invoice="' +
          inv.id +
          '" style="padding:6px 12px;font-size:12px;">Edit</button> ' +
          '<button class="btn btn-danger" data-del-invoice="' +
          inv.id +
          '" style="padding:6px 12px;font-size:12px;">Delete</button>' +
          "</td>" +
          "</tr>"
        );
      })
      .join("");

    return (
      '<div class="page-head">' +
      "<div><h1>Invoice History</h1><p>Every invoice billed to your clients.</p></div>" +
      '<button class="btn btn-primary" data-nav="new-invoice">+ New Invoice</button>' +
      "</div>" +
      beadsDivider() +
      filterChip +
      '<div class="card">' +
      (list.length
        ? '<div class="table-wrap"><table><thead><tr><th>Invoice No.</th><th>Client</th><th>Date</th><th>Items</th><th>Total</th><th></th></tr></thead><tbody>' +
          rows +
          "</tbody></table></div>"
        : '<div class="empty"><div class="glyph">🧾</div><h3>No invoices yet</h3><p>Billed invoices will appear here.</p></div>') +
      "</div>"
    );
  }

  function renderClients() {
    var map = {};
    state.invoices.forEach(function (inv) {
      var key = inv.clientName.trim().toLowerCase();
      if (!map[key]) {
        map[key] = {
          name: inv.clientName,
          phone: inv.phone,
          address: inv.address,
          qty: 0,
          total: 0,
          invoices: 0,
          lastDate: inv.date,
        };
      }
      var c = map[key];
      c.qty += inv.lines.reduce(function (s, l) {
        return s + l.qty;
      }, 0);
      c.total += inv.total;
      c.invoices += 1;
      if (inv.phone && !c.phone) c.phone = inv.phone;
      if (inv.date > c.lastDate) {
        c.lastDate = inv.date;
      }
    });
    var clients = Object.keys(map)
      .map(function (k) {
        return map[k];
      })
      .sort(function (a, b) {
        return b.total - a.total;
      });
    clients.forEach(function (c, i) {
      c.rank = i + 1;
    });

    /* top customer cards: who spent most, bought most pieces, ordered most often */
    function topCard(label, field, format) {
      var best = clients.reduce(function (top, c) {
        return c[field] > top[field] ? c : top;
      }, clients[0]);
      return (
        '<div class="stat"><div class="label">' +
        label +
        '</div><div class="value">' +
        esc(best.name) +
        '</div><div class="muted">' +
        format(best[field]) +
        "</div></div>"
      );
    }
    var topCards = clients.length
      ? '<div class="grid stat-grid" style="margin:0 0 20px;">' +
        topCard("Top spender", "total", fmtMoney) +
        topCard("Most units bought", "qty", function (n) {
          return n + " units";
        }) +
        topCard("Most invoices", "invoices", function (n) {
          return n + (n === 1 ? " invoice" : " invoices");
        }) +
        "</div>"
      : "";

    var query = (state.clientSearchQuery || "").trim().toLowerCase();
    var filteredClients = query
      ? clients.filter(function (c) {
          var words = c.name.toLowerCase().split(/\s+/);
          return (
            c.name.toLowerCase().indexOf(query) > -1 ||
            (c.phone || "").toLowerCase().indexOf(query) > -1 ||
            words.some(function (w) {
              return w.indexOf(query) === 0;
            })
          );
        })
      : clients;

    var rows = filteredClients
      .map(function (c) {
        return (
          "<tr>" +
          '<td class="item-name" style="display:flex;align-items:center;gap:10px;">' +
          '<span class="muted" style="min-width:26px;">#' +
          c.rank +
          "</span>" +
          thumbHTML({ name: c.name }, 34) +
          " <div>" +
          esc(c.name) +
          '<div class="muted">' +
          esc(c.phone || "") +
          "</div></div></td>" +
          "<td>" +
          c.invoices +
          "</td>" +
          "<td>" +
          c.qty +
          " units</td>" +
          '<td class="num">' +
          fmtMoney(c.total) +
          "</td>" +
          "<td>" +
          fmtDate(c.lastDate) +
          "</td>" +
          '<td style="text-align:right;"><button class="btn btn-ghost" data-view-client="' +
          esc(c.name) +
          '" style="padding:6px 12px;font-size:12px;">View Invoices</button> <button class="btn btn-ghost" data-del-client="' +
          esc(c.name) +
          '" style="padding:6px 12px;font-size:12px;color:var(--danger);">Delete</button></td>' +
          "</tr>"
        );
      })
      .join("");

    var emptyState = clients.length
      ? '<div class="empty"><div class="glyph">🔎</div><h3>No matches</h3><p>No clients match "' +
        esc(state.clientSearchQuery) +
        '".</p></div>'
      : '<div class="empty"><div class="glyph">🧑‍🤝‍🧑</div><h3>No clients yet</h3><p>Clients appear here automatically once you save an invoice.</p></div>';

    return (
      '<div class="page-head">' +
      "<div><h1>Clients</h1><p>Everyone you have billed, with total quantity and spend.</p></div>" +
      '<div class="btn-row">' +
      '<div class="icon-field" style="width:230px;">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>' +
      '<input type="text" data-client-search value="' +
      esc(state.clientSearchQuery || "") +
      '" placeholder="Search clients…">' +
      "</div>" +
      "</div>" +
      "</div>" +
      beadsDivider() +
      topCards +
      '<div class="card">' +
      (filteredClients.length
        ? '<div class="table-wrap"><table><thead><tr><th>Client</th><th>Invoices</th><th>Total Quantity</th><th>Total Spent</th><th>Last Billed</th><th></th></tr></thead><tbody>' +
          rows +
          "</tbody></table></div>"
        : emptyState) +
      "</div>"
    );
  }

  function renderItemOrders() {
    var item = state.items.find(function (i) {
      return i.id === state.activeItemId;
    });
    if (!item) {
      return '<div class="empty"><div class="glyph">📦</div><h3>Item not found</h3></div>';
    }

    var byClient = {};
    state.invoices.forEach(function (inv) {
      inv.lines.forEach(function (l) {
        if (l.itemId !== item.id) return;
        var key = inv.clientName.trim().toLowerCase();
        if (!byClient[key]) {
          byClient[key] = { name: inv.clientName, qty: 0, total: 0, orders: 0 };
        }
        byClient[key].qty += l.qty;
        byClient[key].total += l.amount;
        byClient[key].orders += 1;
      });
    });
    var clients = Object.keys(byClient)
      .map(function (k) {
        return byClient[k];
      })
      .sort(function (a, b) {
        return b.total - a.total;
      });
    var grandTotal = clients.reduce(function (s, c) {
      return s + c.total;
    }, 0);
    var grandQty = clients.reduce(function (s, c) {
      return s + c.qty;
    }, 0);

    var rows = clients
      .map(function (c) {
        return (
          "<tr>" +
          '<td class="item-name" style="display:flex;align-items:center;gap:10px;">' +
          thumbHTML({ name: c.name }, 32) +
          " " +
          esc(c.name) +
          "</td>" +
          "<td>" +
          c.qty +
          " " +
          unitLabel(item.unit) +
          "</td>" +
          '<td class="num">' +
          fmtMoney(c.total) +
          "</td>" +
          "</tr>"
        );
      })
      .join("");

    return (
      '<div class="page-head no-print">' +
      "<div><h1>Item Orders</h1><p>Everyone who has ordered " +
      esc(item.name) +
      ", and how much.</p></div>" +
      '<div class="btn-row">' +
      '<button class="btn btn-ghost" data-nav="items">Back to Inventory</button>' +
      '<button class="btn btn-gold" data-print>Print / Save PDF</button>' +
      '<button class="btn btn-primary" data-new-order-item="' +
      item.id +
      '">+ New Order for ' +
      esc(item.name) +
      "</button>" +
      "</div>" +
      "</div>" +
      '<div class="invoice-sheet">' +
      '<div class="inv-top">' +
      '<div style="display:flex;align-items:center;gap:8px;"><img src="logo-mark.png" alt="JSK Creation" class="inv-brand-mark"></div>' +
      "</div>" +
      '<div class="inv-client" style="display:flex; align-items:center; gap:14px; margin-top:22px;">' +
      thumbHTML(item, 56) +
      "<div>" +
      '<h2 style="margin:0;">' +
      esc(item.name) +
      "</h2>" +
      '<div class="sub">' +
      item.qty +
      " " +
      unitLabel(item.unit) +
      " in stock &middot; " +
      fmtMoney(item.price) +
      " per " +
      unitLabel(item.unit) +
      "</div>" +
      "</div>" +
      "</div>" +
      beadsDivider() +
      (clients.length
        ? '<div class="inv-items"><div class="table-wrap">' +
          "<table><thead><tr><th>Clients</th><th>Quantity</th><th>Total Price</th></tr></thead><tbody>" +
          rows +
          "</tbody></table>" +
          "</div></div>" +
          '<div class="totals-box"><div class="row"><span class="lbl">Total Price</span><span class="amt">' +
          fmtMoney(grandTotal) +
          "</span></div></div>" +
          '<p class="muted" style="margin-top:6px;">' +
          grandQty +
          " " +
          unitLabel(item.unit) +
          " ordered in total across " +
          clients.length +
          " client(s).</p>"
        : '<div class="empty"><div class="glyph">🧾</div><h3>No orders yet</h3><p>Once this item appears on a saved invoice, buyers will be listed here.</p></div>') +
      invoiceFooterHTML() +
      "</div>"
    );
  }

  function renderBulkInvoice() {
    if (!state.bulkDraft) startBulkInvoice();
    var d = state.bulkDraft;
    var item = bulkItem();

    var itemOptions =
      '<option value="">Select an item…</option>' +
      state.items
        .map(function (i) {
          return (
            '<option value="' +
            i.id +
            '"' +
            (i.id === d.itemId ? " selected" : "") +
            ">" +
            esc(i.name) +
            " (" +
            i.qty +
            " " +
            unitLabel(i.unit) +
            " left)</option>"
          );
        })
        .join("");

    var rowsHtml = d.rows
      .map(function (r) {
        var amount = bulkRowAmount(r);
        return (
          '<div class="line-item-row" style="grid-template-columns:2fr 100px 110px 110px 34px;">' +
          '<input type="text" data-bulk-row="' +
          r.id +
          '" data-bulk-field="name" value="' +
          esc(r.name) +
          '" placeholder="Client name">' +
          '<input type="number" min="0" step="1" value="' +
          r.qty +
          '" data-bulk-row="' +
          r.id +
          '" data-bulk-field="qty">' +
          '<div class="muted" style="text-align:right;">' +
          (item ? fmtMoney(item.price) + "/" + unitLabel(item.unit) : "—") +
          "</div>" +
          '<div class="amt">' +
          fmtMoney(amount) +
          "</div>" +
          '<button class="remove-row" data-remove-bulk-row="' +
          r.id +
          '" title="Remove">✕</button>' +
          "</div>"
        );
      })
      .join("");

    var errs = state.formErrors;
    var errHtml =
      errs && errs.length
        ? '<div style="background:#FBEEEA;border:1px solid #EAD3CC;color:var(--danger);padding:12px 14px;border-radius:8px;font-size:13px;margin-bottom:16px;">' +
          errs.map(esc).join("<br>") +
          "</div>"
        : "";

    var isEdit = !!state.editingBatchId;
    return (
      '<div class="page-head">' +
      "<div><h1>" +
      (isEdit ? "Edit Multi-Client Order" : "New Multi-Client Order") +
      "</h1><p>" +
      (isEdit
        ? "Adjust clients or quantities on this combined order — you can add, remove, or update any row."
        : "One item, many clients — enter each client's quantity and generate one combined report.") +
      "</p></div>" +
      '<div class="btn-row">' +
      '<button class="btn btn-ghost" data-cancel-bulk>Cancel</button>' +
      '<button class="btn btn-primary" data-save-bulk>' +
      (isEdit ? "Save Changes" : "Save &amp; View Report") +
      "</button>" +
      "</div>" +
      "</div>" +
      beadsDivider() +
      errHtml +
      '<div class="card">' +
      '<h3 class="display" style="margin:0 0 14px;font-size:16px;">Item</h3>' +
      '<div class="field"><label>Choose the item being ordered</label>' +
      '<select data-bulk-item style="width:100%;padding:10px 12px;border-radius:8px;border:1px solid var(--line);font-size:14px;">' +
      itemOptions +
      "</select></div>" +
      (item
        ? '<p class="muted" style="margin-top:6px;">' +
          item.qty +
          " " +
          unitLabel(item.unit) +
          " in stock &middot; " +
          fmtMoney(item.price) +
          " per " +
          unitLabel(item.unit) +
          "</p>"
        : "") +
      "</div>" +
      '<div class="card" style="margin-top:20px;">' +
      '<h3 class="display" style="margin:0 0 14px;font-size:16px;">Clients</h3>' +
      (state.items.length
        ? '<div class="line-item-row line-head muted" style="grid-template-columns:2fr 100px 110px 110px 34px;font-size:11px;text-transform:uppercase;letter-spacing:0.06em;"><div>Client Name</div><div>Qty</div><div style="text-align:right;">Price</div><div style="text-align:right;">Amount</div><div></div></div>' +
          rowsHtml +
          '<button class="add-row-btn" data-add-bulk-row>+ Add another client</button>'
        : '<div class="empty"><div class="glyph">📦</div><h3>No items in inventory</h3></div>') +
      '<div class="totals-box"><div class="row" style="flex-direction:column; align-items:flex-end; gap:6px;">' +
      '<div style="display:flex; gap:26px; align-items:baseline;"><span class="lbl">Total Quantity</span><span class="muted num">' +
      bulkGrandQty() +
      (item ? " " + unitLabel(item.unit) : "") +
      "</span></div>" +
      '<div style="display:flex; gap:26px; align-items:baseline;"><span class="lbl">Total Price</span><span class="amt num">' +
      fmtMoney(bulkGrandTotal()) +
      "</span></div>" +
      "</div></div>" +
      "</div>"
    );
  }

  function renderBulkOrdersList() {
    var batches = getBulkBatches();
    var rows = batches
      .map(function (b) {
        return (
          "<tr>" +
          "<td>" +
          fmtDate(b.date) +
          "</td>" +
          '<td class="item-name" style="display:flex;align-items:center;gap:10px;">' +
          thumbHTML({ name: b.itemName }, 32) +
          " " +
          esc(b.itemName) +
          "</td>" +
          "<td>" +
          b.clients +
          (b.clients === 1 ? " client" : " clients") +
          "</td>" +
          "<td>" +
          b.totalQty +
          "</td>" +
          '<td class="num">' +
          fmtMoney(b.totalAmount) +
          "</td>" +
          '<td style="text-align:right; white-space:nowrap;">' +
          '<button class="btn btn-ghost" data-view-bulk-batch="' +
          b.id +
          '" style="padding:6px 12px;font-size:12px;">View</button> ' +
          '<button class="btn btn-ghost" data-edit-bulk-batch="' +
          b.id +
          '" style="padding:6px 12px;font-size:12px;">Edit</button> ' +
          '<button class="btn btn-danger" data-del-bulk-batch="' +
          b.id +
          '" style="padding:6px 12px;font-size:12px;">Delete</button>' +
          "</td>" +
          "</tr>"
        );
      })
      .join("");

    var emptyState =
      '<div class="empty"><div class="glyph">🧾</div><h3>No multi-client orders yet</h3><p>Use "+ Multi-Client Order" to bill one item to several clients at once — every one you save shows up here so you can view or edit it anytime.</p></div>';

    return (
      '<div class="page-head">' +
      "<div><h1>Multi-Client Orders</h1><p>Every combined order you've saved — one item, several clients. Open any of them to view or edit it.</p></div>" +
      '<div class="btn-row">' +
      '<button class="btn btn-gold" data-new-bulk-invoice>+ Multi-Client Order</button>' +
      "</div>" +
      "</div>" +
      beadsDivider() +
      '<div class="card">' +
      (batches.length
        ? '<div class="table-wrap"><table><thead><tr><th>Date</th><th>Item</th><th>Clients</th><th>Total Qty</th><th>Total Amount</th><th></th></tr></thead><tbody>' +
          rows +
          "</tbody></table></div>"
        : emptyState) +
      "</div>"
    );
  }

  function renderBulkOrderView() {
    var batchId = state.activeBatchId;
    var invs = state.invoices.filter(function (i) {
      return i.batchId === batchId;
    });
    if (!invs.length) {
      return (
        '<div class="page-head no-print">' +
        "<div><h1>Multi-Client Order</h1></div>" +
        '<div class="btn-row">' +
        '<button class="btn btn-ghost" data-nav="bulk-orders">Back to Multi-Client Orders</button>' +
        "</div>" +
        "</div>" +
        '<div class="empty"><div class="glyph">🧾</div><h3>Order not found</h3><p>This multi-client order may have already been deleted.</p></div>'
      );
    }
    var first = invs[0];
    var line0 = first.lines[0];
    var item = state.items.find(function (i) {
      return i.id === line0.itemId;
    });

    var rows = invs
      .map(function (inv) {
        var l = inv.lines[0];
        return (
          "<tr>" +
          '<td class="item-name" style="display:flex;align-items:center;gap:10px;">' +
          thumbHTML({ name: inv.clientName }, 32) +
          " " +
          esc(inv.clientName) +
          "</td>" +
          "<td>" +
          l.qty +
          " " +
          unitLabel(l.unit) +
          "</td>" +
          '<td class="num">' +
          fmtMoney(l.amount) +
          "</td>" +
          "</tr>"
        );
      })
      .join("");

    var totalQty = invs.reduce(function (s, inv) {
      return s + (inv.lines[0] ? inv.lines[0].qty : 0);
    }, 0);
    var totalAmount = invs.reduce(function (s, inv) {
      return s + inv.total;
    }, 0);
    var displayItem = item || { name: line0.name || "Item" };

    return (
      '<div class="page-head no-print">' +
      "<div><h1>Multi-Client Order</h1><p>" +
      esc(displayItem.name) +
      " &middot; " +
      fmtDate(first.date) +
      "</p></div>" +
      '<div class="btn-row">' +
      '<button class="btn btn-ghost" data-nav="bulk-orders">Back to Multi-Client Orders</button>' +
      '<button class="btn btn-gold" data-print>Print / Save PDF</button>' +
      '<button class="btn btn-primary" data-edit-bulk-batch="' +
      batchId +
      '">Edit This Order</button>' +
      "</div>" +
      "</div>" +
      '<div class="invoice-sheet">' +
      '<div class="inv-top">' +
      '<div style="display:flex;align-items:center;gap:8px;"><img src="logo-mark.png" alt="JSK Creation" class="inv-brand-mark"></div>' +
      "</div>" +
      '<div class="inv-client" style="display:flex; align-items:center; gap:14px; margin-top:22px;">' +
      thumbHTML(displayItem, 56) +
      "<div>" +
      '<h2 style="margin:0;">' +
      esc(displayItem.name) +
      "</h2>" +
      '<div class="sub">' +
      fmtDate(first.date) +
      " &middot; " +
      invs.length +
      (invs.length === 1 ? " client" : " clients") +
      "</div>" +
      "</div>" +
      "</div>" +
      beadsDivider() +
      '<div class="inv-items"><div class="table-wrap">' +
      "<table><thead><tr><th>Client</th><th>Quantity</th><th>Amount</th></tr></thead><tbody>" +
      rows +
      "</tbody></table>" +
      "</div></div>" +
      '<div class="totals-box"><div class="row" style="flex-direction:column; align-items:flex-end; gap:6px;">' +
      '<div style="display:flex; gap:26px; align-items:baseline;"><span class="lbl">Total Quantity</span><span class="muted num">' +
      totalQty +
      "</span></div>" +
      '<div style="display:flex; gap:26px; align-items:baseline;"><span class="lbl">Total Amount</span><span class="amt num">' +
      fmtMoney(totalAmount) +
      "</span></div>" +
      "</div></div>" +
      invoiceFooterHTML() +
      "</div>"
    );
  }

  /* Invoice lines do not keep photos (to keep the invoice small), so the
     bill looks them up from the item. If an item has no picture on screen
     yet, load its small saved thumbnail once and redraw the bill. */
  var billThumbRequested = {};
  function ensureBillThumbs(items) {
    var need = items.filter(function (it) {
      return it && !it.img && !billThumbRequested[it.id];
    });
    if (!need.length) return;
    need.forEach(function (it) {
      billThumbRequested[it.id] = true;
    });
    Promise.all(
      need.map(function (it) {
        return storeGet(thumbKey(it.id), null)
          .then(function (t) {
            if (Array.isArray(t) && t.filter(Boolean).length) {
              it.img = t[0];
              it.thumbOnly = true;
              return true;
            }
            return false;
          })
          .catch(function () {
            return false;
          });
      }),
    ).then(function (res) {
      if (res.some(Boolean)) render();
    });
  }
  function renderInvoiceView() {
    var inv = state.invoices.find(function (i) {
      return i.id === state.activeInvoiceId;
    });
    if (!inv) {
      return '<div class="empty"><div class="glyph">🧾</div><h3>Invoice not found</h3></div>';
    }
    ensureBillThumbs(
      (inv.lines || [])
        .map(function (l) {
          return resolveLineItem(l);
        })
        .filter(Boolean),
    );
    ensureLineShots(inv.lines);
    var rows = inv.lines
      .map(function (l, idx) {
        return (
          "<tr>" +
          '<td class="sno">' +
          (idx + 1) +
          "</td>" +
          '<td><div class="row-item">' +
          thumbHTML(
            Object.assign({}, l, {
              itemId: l.itemId || (resolveLineItem(l) || {}).id,
            }),
            28,
          ) +
          ' <div class="row-item-text"><div class="name-tags">' +
          "<span>" + esc(nameWithoutVariant(l.name, l.variant)) + "</span>" +
          variantTagsHtml(l.variant) +
          "</div></div></div></td>" +
          '<td class="qty">' +
          // a "pack" order (e.g. someone bought 2 packs of "3 Pc") stores
          // qty as the number of PACKS, not pieces — showing it against the
          // item's base stock unit ("2 pc") reads as only 2 pieces were
          // sold and contradicted the "(3 Pc)" already appended to the
          // item name, which is exactly what was confusing on the bill.
          // When a pack/variant label is present, show against that label
          // instead, e.g. "2 x 3 Pc".
          (linePackLabel(l) && variantParts(linePackLabel(l)).length
            ? l.qty + " x " + esc(String(linePackLabel(l)).split("·")[0].trim().toLowerCase() === "standard" ? unitLabel(l.unit) : String(linePackLabel(l)).split("·")[0].trim())
            : l.qty + " " + unitLabel(l.unit)) +
          "</td>" +
          '<td class="amt">' +
          fmtMoney(l.price) +
          "</td>" +
          '<td class="amt">' +
          fmtMoney(l.amount) +
          "</td>" +
          "</tr>"
        );
      })
      .join("");

    return (
      '<div class="page-head no-print">' +
      "<div><h1>Invoice</h1><p>" +
      esc(inv.invoiceNo) +
      "</p></div>" +
      '<div class="btn-row">' +
      '<button class="btn btn-ghost" data-nav="invoices">Back to History</button>' +
      '<button class="btn btn-ghost" data-edit-invoice="' +
      inv.id +
      '">Edit Invoice</button>' +
      '<button class="btn btn-gold" data-print>Print / Save PDF</button>' +
      "</div>" +
      "</div>" +
      '<div class="invoice-sheet">' +
      '<div class="inv-top">' +
      '<div style="display:flex;align-items:center;gap:8px;"><img src="logo-mark.png" alt="JSK Creation" class="inv-brand-mark"></div>' +
      '<div class="inv-meta">Invoice No.<br><span class="num">' +
      esc(inv.invoiceNo) +
      "</span><br>Date: " +
      fmtDate(inv.date) +
      "</div>" +
      "</div>" +
      beadsDivider() +
      '<div class="inv-client">' +
      "<h2>" +
      esc(inv.clientName) +
      "</h2>" +
      '<div class="sub">' +
      esc(inv.phone || "") +
      (inv.phone && inv.address ? " · " : "") +
      esc(inv.address || "") +
      "</div>" +
      "</div>" +
      '<div class="inv-items table-wrap">' +
      '<table><thead><tr><th class="sno">S.No</th><th>Item</th><th class="qty">Quantity</th><th class="amt">Price</th><th class="amt">Amount</th></tr></thead><tbody>' +
      rows +
      "</tbody></table>" +
      "</div>" +
      '<div class="totals-box"><div class="row" style="flex-direction:column; align-items:flex-end; gap:6px;">' +
      (inv.deliveryCharges || inv.adjustType === "discount"
        ? '<div style="display:flex; gap:26px; align-items:baseline;"><span class="lbl">Items Subtotal</span><span class="muted num">' +
          fmtMoney(
            inv.subtotal != null
              ? inv.subtotal
              : inv.total - (inv.deliveryCharges || 0),
          ) +
          "</span></div>" +
          '<div style="display:flex; gap:26px; align-items:baseline;"><span class="lbl">Delivery Charges</span><span class="muted num">' +
          fmtMoney(inv.deliveryCharges || 0) +
          "</span></div>"
        : "") +
      totalsEndHtml(inv.total, inv.adjustType, inv.adjustAmount) +
      "</div></div>" +
      invoiceFooterHTML() +
      "</div>"
    );
  }

  /* A collapsed "optional" block on the item form. Its fields are still
     saved while it is closed. It starts open when the item already has
     something filled in there, so editing never hides existing details. */
  function extraSection(title, hint, open, body) {
    return (
      '<details class="card item-sec item-extra"' + (open ? " open" : "") + ">" +
      '<summary><span class="extra-title">' + title + "</span>" +
      '<span class="extra-hint">' + hint + "</span></summary>" +
      '<div class="extra-body">' + body + "</div>" +
      "</details>"
    );
  }
  function checkRow(name, checked, text) {
    return (
      '<label class="check-row"><input type="checkbox" name="' + name + '" value="1"' +
      (checked ? " checked" : "") + "> <span>" + text + "</span></label>"
    );
  }

  function renderItemFormPage() {
    var it = state.itemForm.payload;
    var isEdit = !!it.id;
    var fromInvoice = state.itemForm.returnView === "new-invoice" || state.itemForm.returnView === "bulk-invoice";
    function unitOpt(v, label) {
      return '<option value="' + v + '" ' + ((it.unit || "pc") === v ? "selected" : "") + ">" + label + "</option>";
    }
    function has(list) {
      return !!(list && list.length);
    }
    state.itemForm.photoSlots = Math.max(1, (it.images || []).length);
    var photoSlots = photoSlotNums()
      .map(function (n) {
        return photoSlotHtml(n, (it.images && it.images[n - 1]) || (n === 1 ? it.img : "") || "");
      })
      .join("");
    var categoryOptions =
      (it.cat ? "" : '<option value="" selected disabled>Choose one…</option>') +
      orderedCategories()
        .map(function (entry) {
          var c = entry.cat;
          return '<option value="' + esc(c.id) + '" ' + (it.cat === c.id ? "selected" : "") + ">" + (entry.depth ? " ↳ " : "") + esc(c.label) + "</option>";
        })
        .join("");

    var choicesBody =
      '<div class="field"><label>Colours</label>' +
      '<p class="field-hint">Type the colour name. Price, pieces and photo can be left empty.</p>' +
      '<div class="opt-rows" id="colorOptRows">' + colorRowsHtml(it.colorOptions) + "</div>" +
      '<button type="button" class="btn btn-ghost opt-add-btn" data-add-opt-row="color">+ Add a colour</button></div>' +
      '<div class="field variant-options-field"><label>Pack sizes</label>' +
      '<p class="field-hint">For example 3 Pc or 6 Pc, each with its own price.</p>' +
      '<div class="opt-rows" id="packOptRows">' + optionRowsHtml(it.packOptions, "pack", "e.g. 3 Pc") + "</div>" +
      '<button type="button" class="btn btn-ghost opt-add-btn" data-add-opt-row="pack">+ Add a pack size</button></div>' +
      '<div class="field variant-options-field"><label>Stone or item sizes</label>' +
      '<p class="field-hint">For example 4mm, 6mm or 8mm.</p>' +
      '<div class="opt-rows" id="sizeOptRows">' + optionRowsHtml(it.sizeOptions, "size", "e.g. 6mm") + "</div>" +
      '<button type="button" class="btn btn-ghost opt-add-btn" data-add-opt-row="size">+ Add a size</button></div>';

    var saleBody =
      checkRow("saleOn", !!it.sale, "Put this item on sale") +
      '<div class="sale-fields">' +
      '<div class="field-row">' +
      '<div class="field"><label>Discount (% off, 1 to 90)</label><input type="number" min="1" max="90" step="1" name="salePercent" value="' + (it.sale ? it.sale.percent : "") + '" placeholder="e.g. 20"></div>' +
      '<div class="field"><label>How many days</label><input type="number" min="1" step="1" name="saleDays" value="' + (it.sale ? it.sale.days : "") + '" placeholder="e.g. 7"></div>' +
      "</div>" +
      '<p class="field-hint">The sale starts when you save. After these days the normal price comes back by itself.</p>' +
      (it.sale
        ? '<p class="field-hint"><b>' + (Date.now() < it.sale.end ? "Sale running, ends " : "Sale ended on ") + esc(new Date(it.sale.end).toLocaleString("en-PK")) + "</b></p>"
        : "") +
      "</div>";

    var websiteBody =
      checkRow("showWeb", it.showWeb !== false, "Show this item on the website") +
      '<div class="field"><label>When can customers get it?</label><select name="listing">' +
      '<option value="catalog" ' + ((it.listing || "catalog") === "catalog" ? "selected" : "") + ">Available now</option>" +
      '<option value="prebook" ' + (it.listing === "prebook" ? "selected" : "") + ">Pre-Booking (ships in 2–4 weeks)</option>" +
      "</select></div>" +
      '<div class="field"><label>Description</label><input name="desc" type="text" value="' + esc(it.desc || "") + '" placeholder="A few words about the item"></div>' +
      checkRow("newTag", !!it.newTag, 'Show a "New" tag') +
      checkRow("trending", !!it.trending, "Feature in Trending / New Arrivals") +
      '<div class="field"><label>Your own tag</label><input name="productTag" type="text" maxlength="20" value="' + esc(it.productTag || "") + '" placeholder="e.g. Bestseller, Limited, Gift"></div>';

    return (
      '<div class="item-page-wrap">' +
      '<div class="page-head">' +
      "<div><h1>" + (isEdit ? "Edit Item" : "Add Item") + "</h1>" +
      "<p>" +
      (fromInvoice
        ? "You will come back to your invoice after saving."
        : isEdit
          ? "Change what you need, then press Save Changes."
          : "Fill in the boxes below, then press Add Item.") +
      "</p></div>" +
      '<div class="btn-row"><button type="button" class="btn btn-ghost" data-item-form-cancel>← Back</button></div>' +
      "</div>" +
      '<form id="item-form" class="item-page">' +
      '<div class="card item-sec"><h3><span class="step-no">1</span>Add a photo <em class="sec-note">(you can skip this)</em></h3>' +
      '<div class="img-upload-grid">' + photoSlots + "</div>" +
      '<button type="button" class="btn btn-ghost opt-add-btn" id="addPhotoSlotBtn">+ Add another photo</button>' +
      '<p class="field-hint" id="imgUploadHint">The first photo is the main one customers see.</p>' +
      "</div>" +
      '<div class="card item-sec"><h3><span class="step-no">2</span>Item details</h3>' +
      '<div class="field"><label>Item name</label><input name="name" type="text" value="' + esc(it.name) + '" placeholder="e.g. Kundan earrings" required></div>' +
      '<div class="field-row">' +
      '<div class="field"><label>Price</label><div class="prefix-input"><span class="prefix-tag">Rs.</span><input name="price" type="number" min="0" step="1" value="' + (isEdit ? it.price : "") + '" placeholder="0" inputmode="numeric" required></div></div>' +
      '<div class="field"><label>Sold by</label><select name="unit">' +
      unitOpt("pc", "Piece") + unitOpt("pair", "Pair") + unitOpt("packet", "Packet") + unitOpt("yard", "Yard") + unitOpt("gram", "Gram") + unitOpt("set", "Set") +
      "</select></div></div>" +
      '<div class="field-row">' +
      '<div class="field"><label>How many do you have?</label><input name="qty" type="number" min="0" step="1" value="' + (isEdit ? it.qty : "") + '" placeholder="0" inputmode="numeric" required>' +
      '<p class="field-hint">Type 0 if it is out of stock.</p></div>' +
      '<div class="field"><label>Category</label><select name="cat" required>' + categoryOptions + "</select></div>" +
      "</div></div>" +
      '<p class="extras-title">Extra options. Open one only if you need it.</p>' +
      extraSection("Colours and sizes", "If the item comes in more than one choice", has(it.colorOptions) || has(it.packOptions) || has(it.sizeOptions), choicesBody) +
      extraSection("Sale", "Give a discount for a few days", !!it.sale, saleBody) +
      extraSection("Website settings", "Description, tags, pre-booking, or hide the item", !!(it.desc || it.productTag || it.newTag || it.trending || it.showWeb === false || it.listing === "prebook"), websiteBody) +
      '<div class="item-savebar">' +
      '<button type="button" class="btn btn-ghost" data-item-form-cancel>Cancel</button>' +
      '<button type="submit" class="btn btn-primary" id="itemFormSubmit">' + (isEdit ? "Save Changes" : "Add Item") + "</button>" +
      "</div>" +
      "</form>" +
      "</div>"
    );
  }

  /* ================= modal ================= */
  function renderModal() {
    if (!state.modal) return "";
    if (state.modal.type === "confirmDeleteItem") {
      var item = state.items.find(function (i) {
        return i.id === state.modal.payload.id;
      });
      return (
        '<div class="modal-backdrop" data-close-modal>' +
        '<div class="modal" onclick="event.stopPropagation()">' +
        "<h2>Delete Item?</h2>" +
        '<p class="muted">This removes "' +
        esc(item ? item.name : "") +
        '" from inventory and the website. Past invoices are not affected.</p>' +
        '<div class="modal-actions">' +
        '<button class="btn btn-ghost" data-close-modal>Cancel</button>' +
        '<button class="btn btn-danger" style="background:var(--danger);color:#fff;border:none;" data-confirm-del-item="' +
        state.modal.payload.id +
        '">Delete</button>' +
        "</div>" +
        "</div>" +
        "</div>"
      );
    }
    if (state.modal.type === "category") {
      var cPayload = state.modal.payload;
      var isCatEdit = !!cPayload.id;
      var hasChildren =
        isCatEdit && subCategoriesOf(cPayload.id).length > 0;
      var parentOptions = topLevelCategories().filter(function (c) {
        return c.id !== cPayload.id;
      });
      return (
        '<div class="modal-backdrop" data-close-modal>' +
        '<div class="modal" onclick="event.stopPropagation()">' +
        "<h2>" +
        (isCatEdit ? "Edit Category" : "Add Category") +
        "</h2>" +
        '<p class="muted" style="margin-top:0;">' +
        (isCatEdit
          ? "Renaming updates the label shown on the website immediately."
          : "This appears as a new category in the item form and on the website's Shop By Category menu.") +
        "</p>" +
        '<form id="category-form">' +
        '<div class="field"><label>Category Name</label><input name="label" type="text" value="' +
        esc(cPayload.label) +
        '" placeholder="e.g. Bridal Sets" required></div>' +
        (hasChildren
          ? '<p class="field-hint">This category already has its own sub-categories, so it can\'t be nested under another one.</p>'
          : '<div class="field"><label>Parent Category <em style="text-transform:none;font-weight:400;color:#9A8C7C;">(optional — pick one to make this a sub-category)</em></label><select name="parentId">' +
            '<option value="">None — top-level category</option>' +
            parentOptions
              .map(function (p) {
                return (
                  '<option value="' +
                  esc(p.id) +
                  '" ' +
                  (cPayload.parentId === p.id ? "selected" : "") +
                  ">" +
                  esc(p.label) +
                  "</option>"
                );
              })
              .join("") +
            "</select></div>") +
        '<div class="modal-actions">' +
        '<button type="button" class="btn btn-ghost" data-close-modal>Cancel</button>' +
        '<button type="submit" class="btn btn-primary">' +
        (isCatEdit ? "Save Changes" : "Add Category") +
        "</button>" +
        "</div>" +
        "</form>" +
        "</div>" +
        "</div>"
      );
    }
    if (state.modal.type === "confirmDeleteCategory") {
      var delCatId = state.modal.payload.id;
      var delCat = state.categories.find(function (c) {
        return c.id === delCatId;
      });
      var delItemCount = state.modal.payload.itemCount;
      var delChildCount = state.modal.payload.childCount;
      var otherCats = state.categories.filter(function (c) {
        return c.id !== delCatId;
      });
      var isOnlyCat = state.categories.length <= 1;
      var isBlocked = isOnlyCat || delChildCount > 0;
      return (
        '<div class="modal-backdrop" data-close-modal>' +
        '<div class="modal" onclick="event.stopPropagation()">' +
        "<h2>Delete Category?</h2>" +
        (isBlocked
          ? '<p class="muted">' +
            (delChildCount > 0
              ? '"' +
                esc(delCat ? delCat.label : "") +
                '" has ' +
                delChildCount +
                " sub-categor" +
                (delChildCount === 1 ? "y" : "ies") +
                " under it. Delete or move those first, then delete this one."
              : '"' +
                esc(delCat ? delCat.label : "") +
                '" is your only category. Add another category first before deleting this one.') +
            "</p>" +
            '<div class="modal-actions"><button class="btn btn-ghost" data-close-modal>Close</button></div>'
          : '<p class="muted">This removes "' +
            esc(delCat ? delCat.label : "") +
            '" from the item form and the website\'s category menu' +
            (delItemCount
              ? ". " +
                delItemCount +
                " item(s) are currently in this category — choose where to move them:"
              : ".") +
            "</p>" +
            (delItemCount
              ? '<div class="field"><label>Move items to</label><select id="catReassignSelect">' +
                otherCats
                  .map(function (c) {
                    return (
                      '<option value="' +
                      esc(c.id) +
                      '">' +
                      esc(c.label) +
                      "</option>"
                    );
                  })
                  .join("") +
                "</select></div>"
              : "") +
            '<div class="modal-actions">' +
            '<button class="btn btn-ghost" data-close-modal>Cancel</button>' +
            '<button class="btn btn-danger" style="background:var(--danger);color:#fff;border:none;" data-confirm-del-category="' +
            delCatId +
            '">Delete</button>' +
            "</div>") +
        "</div>" +
        "</div>"
      );
    }
    if (state.modal.type === "changePassword") {
      var cpError = state.modal.payload && state.modal.payload.error;
      return (
        '<div class="modal-backdrop" data-close-modal>' +
        '<div class="modal" onclick="event.stopPropagation()">' +
        "<h2>Change Warehouse Password</h2>" +
        '<p class="muted" style="margin-top:0;">Enter your current password and choose a new one.</p>' +
        '<form id="change-password-form">' +
        '<div class="field"><label>Current Password</label><input type="password" id="cpCurrent" autocomplete="current-password" required></div>' +
        '<div class="field"><label>New Password</label><input type="password" id="cpNew" autocomplete="new-password" required minlength="4"></div>' +
        '<div class="field"><label>Confirm New Password</label><input type="password" id="cpConfirm" autocomplete="new-password" required minlength="4"></div>' +
        (cpError ? '<p class="gate-error">' + esc(cpError) + "</p>" : "") +
        '<div class="modal-actions">' +
        '<button type="button" class="btn btn-ghost" data-close-modal>Cancel</button>' +
        '<button type="submit" class="btn btn-primary">Update Password</button>' +
        "</div>" +
        "</form>" +
        "</div>" +
        "</div>"
      );
    }
    if (state.modal.type === "confirmDeleteInvoice") {
      return (
        '<div class="modal-backdrop" data-close-modal>' +
        '<div class="modal" onclick="event.stopPropagation()">' +
        "<h2>Delete Invoice?</h2>" +
        '<p class="muted">This permanently removes the invoice from history.</p>' +
        '<div class="modal-actions">' +
        '<button class="btn btn-ghost" data-close-modal>Cancel</button>' +
        '<button class="btn btn-danger" style="background:var(--danger);color:#fff;border:none;" data-confirm-del-invoice="' +
        state.modal.payload.id +
        '">Delete</button>' +
        "</div>" +
        "</div>" +
        "</div>"
      );
    }
    if (state.modal.type === "confirmWipe") {
      return renderWipeModal();
    }
    if (state.modal.type === "confirmDeleteBulkBatch") {
      return (
        '<div class="modal-backdrop" data-close-modal>' +
        '<div class="modal" onclick="event.stopPropagation()">' +
        "<h2>Delete Multi-Client Order?</h2>" +
        '<p class="muted">This permanently removes every client invoice in this combined order and returns the stock.</p>' +
        '<div class="modal-actions">' +
        '<button class="btn btn-ghost" data-close-modal>Cancel</button>' +
        '<button class="btn btn-danger" style="background:var(--danger);color:#fff;border:none;" data-confirm-del-bulk-batch="' +
        state.modal.payload.id +
        '">Delete</button>' +
        "</div>" +
        "</div>" +
        "</div>"
      );
    }
    return "";
  }

  /* ================= root render ================= */
  function render() {
    var body = "";
    switch (state.view) {
      case "orders":
        body = renderOrders();
        break;
      case "items":
        body = renderItems();
        break;
      case "categories":
        body = renderCategories();
        break;
      case "new-invoice":
        body = renderNewInvoice();
        break;
      case "item-form":
        body = state.itemForm ? renderItemFormPage() : renderItems();
        break;
      case "invoices":
        body = renderInvoicesList();
        break;
      case "earnings":
        body = renderEarnings();
        break;
      case "clients":
        body = renderClients();
        break;
      case "cleanup":
        body = renderCleanup();
        break;
      case "item-orders":
        body = renderItemOrders();
        break;
      case "bulk-invoice":
        body = renderBulkInvoice();
        break;
      case "bulk-orders":
        body = renderBulkOrdersList();
        break;
      case "bulk-order-view":
        body = renderBulkOrderView();
        break;
      case "invoice-view":
        body = renderInvoiceView();
        break;
      default:
        body = renderDashboard();
    }
    var html =
      renderSidebar() + '<div class="main">' + body + "</div>" + renderModal();
    document.getElementById("app").innerHTML = html;
    bindEvents();
  }

  /* ================= events ================= */
  /* binds the events for invoice line rows (qty, remove, and the item
     combobox). Called both on the whole page (inside bindEvents) and on a
     single freshly-swapped-in row (from updateLineRow), so typing in the
     item search box no longer has to re-render/re-bind the entire page. */
  function bindLineRowEvents(scope) {
    scope.querySelectorAll("[data-edit-line-item]").forEach(function (el) {
      el.addEventListener("click", function () {
        var item = state.items.find(function (i) {
          return i.id === el.getAttribute("data-edit-line-item");
        });
        if (item) openItemModal(item);
      });
    });
    scope.querySelectorAll("[data-remove-line]").forEach(function (el) {
      el.addEventListener("click", function () {
        removeDraftLine(el.getAttribute("data-remove-line"));
      });
    });
    scope.querySelectorAll("[data-line]").forEach(function (el) {
      el.addEventListener("change", function () {
        updateDraftLine(
          el.getAttribute("data-line"),
          el.getAttribute("data-field"),
          el.value,
        );
      });
    });

    // item combobox (searchable item picker on invoice lines)
    scope.querySelectorAll("[data-combo-input]").forEach(function (el) {
      el.addEventListener("focus", function () {
        var lineId = el.getAttribute("data-combo-input");
        if (state.activeComboLine !== lineId) {
          var prevLineId = state.activeComboLine;
          state.activeComboLine = lineId;
          if (prevLineId) updateLineRow(prevLineId);
          updateLineRow(lineId);
        }
      });
      el.addEventListener("input", function () {
        var lineId = el.getAttribute("data-combo-input");
        var line = state.draft.lines.find(function (l) {
          return l.id === lineId;
        });
        if (line) {
          line.query = el.value;
          var currentItem = state.items.find(function (i) {
            return i.id === line.itemId;
          });
          if (currentItem && currentItem.name !== el.value) {
            line.itemId = "";
          }
        }
        state.activeComboLine = lineId;
        updateLineRow(lineId);
      });
      el.addEventListener("keydown", function (e) {
        if (e.key !== "Enter") return;
        e.preventDefault();
        var lineId = el.getAttribute("data-combo-input");
        var q = el.value.trim();
        if (!q) return;
        var exact = state.items.find(function (i) {
          return i.name.trim().toLowerCase() === q.toLowerCase();
        });
        if (exact) {
          selectComboItem(lineId, exact.id);
          return;
        }
        var matches = comboFilter(state.items, q);
        if (matches.length === 1) {
          selectComboItem(lineId, matches[0].id);
        } else if (matches.length === 0) {
          triggerQuickAddItem(lineId, q);
        }
      });
      el.addEventListener("blur", function () {
        var lineId = el.getAttribute("data-combo-input");
        setTimeout(function () {
          var stillFocused =
            document.activeElement &&
            document.activeElement.getAttribute &&
            document.activeElement.getAttribute("data-combo-input") === lineId;
          if (!stillFocused && state.activeComboLine === lineId) {
            state.activeComboLine = null;
            updateLineRow(lineId);
          }
        }, 150);
      });
    });
    scope.querySelectorAll("[data-combo-pick]").forEach(function (el) {
      el.addEventListener("mousedown", function (e) {
        e.preventDefault();
        selectComboItem(
          el.getAttribute("data-combo-pick"),
          el.getAttribute("data-combo-item-id"),
        );
      });
    });
    scope.querySelectorAll("[data-combo-quickadd]").forEach(function (el) {
      el.addEventListener("mousedown", function (e) {
        e.preventDefault();
        triggerQuickAddItem(
          el.getAttribute("data-combo-quickadd"),
          el.getAttribute("data-combo-quickadd-name"),
        );
      });
    });
  }

  /* turns the website's Pre-Booking section on/off; the website reads this
     flag live, so the change shows there without a republish */
  function setPreBooking(on) {
    state.preBookingOn = !!on;
    storeSet("preBookingOn", state.preBookingOn);
    render();
  }

  function bindEvents() {
    var root = document.getElementById("app");

    root.querySelectorAll("[data-toggle-prebook]").forEach(function (el) {
      el.addEventListener("click", function () {
        setPreBooking(!state.preBookingOn);
      });
    });

    root.querySelectorAll("[data-nav]").forEach(function (el) {
      el.addEventListener("click", function () {
        goTo(el.getAttribute("data-nav"));
      });
    });
    root.querySelectorAll("[data-view-invoice]").forEach(function (el) {
      el.addEventListener("click", function () {
        viewInvoice(el.getAttribute("data-view-invoice"));
      });
    });
    root.querySelectorAll("[data-view-client]").forEach(function (el) {
      el.addEventListener("click", function () {
        viewClientInvoices(el.getAttribute("data-view-client"));
      });
    });
    root.querySelectorAll("[data-view-month]").forEach(function (el) {
      el.addEventListener("click", function () {
        viewMonthInvoices(el.getAttribute("data-view-month"));
      });
    });
    root.querySelectorAll("[data-view-month-btn]").forEach(function (el) {
      el.addEventListener("click", function (e) {
        e.stopPropagation();
        viewMonthInvoices(el.getAttribute("data-view-month-btn"));
      });
    });
    root.querySelectorAll("[data-earnings-range]").forEach(function (el) {
      el.addEventListener("change", function () {
        var which = el.getAttribute("data-earnings-range");
        if (which === "from") state.earningsRangeFrom = el.value;
        else state.earningsRangeTo = el.value;
        render();
      });
    });
    var viewRangeBtn = root.querySelector("[data-view-range]");
    if (viewRangeBtn) {
      viewRangeBtn.addEventListener("click", function () {
        viewRangeInvoices(state.earningsRangeFrom, state.earningsRangeTo);
      });
    }
    root.querySelectorAll("[data-view-orders]").forEach(function (el) {
      el.addEventListener("click", function () {
        viewItemOrders(el.getAttribute("data-view-orders"));
      });
    });
    root.querySelectorAll("[data-new-order-item]").forEach(function (el) {
      el.addEventListener("click", function () {
        startDraftForItem(el.getAttribute("data-new-order-item"));
      });
    });
    root.querySelectorAll("[data-bill-order]").forEach(function (el) {
      el.addEventListener("click", function () {
        billOrder(el.getAttribute("data-bill-order"));
      });
    });
    root.querySelectorAll("[data-dismiss-order]").forEach(function (el) {
      el.addEventListener("click", function () {
        dismissOrder(el.getAttribute("data-dismiss-order"));
      });
    });
    root.querySelectorAll("[data-edit-invoice]").forEach(function (el) {
      el.addEventListener("click", function () {
        editInvoice(el.getAttribute("data-edit-invoice"));
      });
    });
    var clearFilter = root.querySelector("[data-clear-filter]");
    if (clearFilter)
      clearFilter.addEventListener("click", function () {
        state.clientFilter = null;
        state.monthFilter = null;
        state.rangeFilter = null;
        render();
      });

    var addItemBtn = root.querySelector("[data-add-item]");
    if (addItemBtn)
      addItemBtn.addEventListener("click", function () {
        openItemModal(null);
      });
    var newBulkBtn = root.querySelector("[data-new-bulk-invoice]");
    if (newBulkBtn)
      newBulkBtn.addEventListener("click", function () {
        startBulkInvoice();
      });
    root.querySelectorAll("[data-toggle-web]").forEach(function (el) {
      el.addEventListener("click", function () {
        var id = el.getAttribute("data-toggle-web");
        var item = state.items.find(function (i) {
          return i.id === id;
        });
        if (!item) return;
        item.showWeb = item.showWeb === false;
        saveItems();
        render();
        var again = document.querySelector('[data-toggle-web="' + id + '"]');
        if (again) again.focus({ preventScroll: true });
      });
    });
    root.querySelectorAll("[data-edit-item]").forEach(function (el) {
      el.addEventListener("click", function () {
        var item = state.items.find(function (i) {
          return i.id === el.getAttribute("data-edit-item");
        });
        openItemModal(item);
      });
    });
    root.querySelectorAll("[data-del-item]").forEach(function (el) {
      el.addEventListener("click", function () {
        confirmDeleteItem(el.getAttribute("data-del-item"));
      });
    });
    var addCategoryBtn = root.querySelector("[data-add-category]");
    if (addCategoryBtn)
      addCategoryBtn.addEventListener("click", function () {
        openCategoryModal(null);
      });
    root.querySelectorAll("[data-add-subcategory]").forEach(function (el) {
      el.addEventListener("click", function () {
        openCategoryModal(null, el.getAttribute("data-add-subcategory"));
      });
    });
    root.querySelectorAll("[data-edit-category]").forEach(function (el) {
      el.addEventListener("click", function () {
        var cat = state.categories.find(function (c) {
          return c.id === el.getAttribute("data-edit-category");
        });
        openCategoryModal(cat);
      });
    });
    root.querySelectorAll("[data-del-category]").forEach(function (el) {
      el.addEventListener("click", function () {
        confirmDeleteCategory(el.getAttribute("data-del-category"));
      });
    });
    var categoryForm = document.getElementById("category-form");
    if (categoryForm) {
      categoryForm.addEventListener("submit", function (e) {
        e.preventDefault();
        submitCategoryModal(categoryForm);
      });
    }
    var confirmDelCategory = root.querySelector(
      "[data-confirm-del-category]",
    );
    if (confirmDelCategory)
      confirmDelCategory.addEventListener("click", function () {
        var reassignSel = document.getElementById("catReassignSelect");
        deleteCategory(
          confirmDelCategory.getAttribute("data-confirm-del-category"),
          reassignSel ? reassignSel.value : null,
        );
      });
    root.querySelectorAll("[data-del-invoice]").forEach(function (el) {
      el.addEventListener("click", function () {
        confirmDeleteInvoice(el.getAttribute("data-del-invoice"));
      });
    });
    var printBtn = root.querySelector("[data-print]");
    if (printBtn)
      printBtn.addEventListener("click", function () {
        /* the browser uses the page title as the PDF / print file name,
           so make it "<Client name> Bill JSK Creation" for this print */
        var inv = state.invoices.find(function (i) {
          return i.id === state.activeInvoiceId;
        });
        var who = String((inv && inv.clientName) || "Customer").trim();
        var prevTitle = document.title;
        document.title = who + " Bill — JSK Creation Billing Ledger";
        window.addEventListener("afterprint", function restoreTitle() {
          document.title = prevTitle;
          window.removeEventListener("afterprint", restoreTitle);
        });
        window.print();
      });

    root.querySelectorAll("[data-close-modal]").forEach(function (el) {
      el.addEventListener("click", function () {
        state.modal = null;
        render();
      });
    });
    root.querySelectorAll("[data-export]").forEach(function (el) {
      el.addEventListener("click", async function () {
        var label = el.textContent;
        el.disabled = true;
        el.textContent = "Preparing…";
        try {
          await exportData(el.getAttribute("data-export"), el.getAttribute("data-export-kind") || "excel");
        } catch (e) {
          console.warn("Export failed:", e);
          saveWarning("Export failed: " + (e && e.message ? e.message : e));
        }
        el.disabled = false;
        el.textContent = label;
      });
    });
    root.querySelectorAll("[data-sync-check]").forEach(function (el) {
      el.addEventListener("click", function () {
        runSyncCheck(el.getAttribute("data-sync-check") === "upload");
      });
    });
    root.querySelectorAll("[data-wipe]").forEach(function (el) {
      el.addEventListener("click", function () {
        confirmWipe(el.getAttribute("data-wipe"));
      });
    });
    root.querySelectorAll("[data-del-client]").forEach(function (el) {
      el.addEventListener("click", function () {
        confirmWipe("client", el.getAttribute("data-del-client"));
      });
    });
    var wipeInput = root.querySelector("#wipeConfirmInput");
    var wipeBtn = root.querySelector("#wipeConfirmBtn");
    if (wipeInput && wipeBtn) {
      wipeInput.focus();
      wipeInput.addEventListener("input", function () {
        var ok = wipeInput.value.trim() === "DELETE";
        wipeBtn.disabled = !ok;
        wipeBtn.style.opacity = ok ? "1" : ".5";
      });
      wipeBtn.addEventListener("click", function () {
        if (wipeInput.value.trim() !== "DELETE") return;
        var wScope = wipeBtn.getAttribute("data-confirm-wipe");
        var wName = wipeBtn.getAttribute("data-wipe-name");
        var wantBackup = !!(root.querySelector("#wipeBackupCheck") || {}).checked;
        wipeBtn.disabled = true;
        (async function () {
          if (wantBackup) {
            wipeBtn.textContent = "Preparing backup…";
            try {
              await exportData(wScope, backupKindFor(wScope), wName);
              await new Promise(function (r) {
                setTimeout(r, 600);
              });
            } catch (e) {
              console.warn("Backup before delete failed:", e);
              saveWarning("Backup failed, so nothing was deleted. Try again, or untick the backup box.");
              wipeBtn.disabled = false;
              wipeBtn.textContent = "Delete";
              return;
            }
          }
          wipeBtn.textContent = "Deleting…";
          wipeData(wScope, wName);
        })();
      });
    }
    var logoutBtn = root.querySelector("[data-logout]");
    if (logoutBtn) {
      logoutBtn.addEventListener("click", function () {
        logout();
      });
    }
    var changePassBtn = root.querySelector("[data-change-password]");
    if (changePassBtn) {
      changePassBtn.addEventListener("click", function () {
        state.modal = { type: "changePassword", payload: {} };
        render();
      });
    }
    var cpForm = document.getElementById("change-password-form");
    if (cpForm) {
      cpForm.addEventListener("submit", function (e) {
        e.preventDefault();
        submitChangePassword();
      });
    }
    var itemForm = document.getElementById("item-form");
    if (itemForm) {
      itemForm.addEventListener("submit", function (e) {
        e.preventDefault();
        submitItemModal(itemForm);
      });
      itemForm.addEventListener("input", function (e) {
        var t = e.target;
        if (t && t.name === "colorName[]") {
          var row = t.closest(".opt-row");
          var hex = colorHexFor(t.value);
          var sw = row && row.querySelector("[data-color-swatch]");
          var hid = row && row.querySelector('input[name="colorHex[]"]');
          if (sw) sw.style.background = hex;
          if (hid) hid.value = hex;
        }
      });
      itemForm.addEventListener("change", function (e) {
        if (e.target && e.target.classList.contains("color-photo-select")) refreshColorPhotoPreviews();
      });
      refreshColorPhotoPreviews();
      itemForm.addEventListener("click", function (e) {
        var addBtn = e.target.closest("[data-add-opt-row]");
        if (addBtn) {
          var kind = addBtn.getAttribute("data-add-opt-row");
          var container = document.getElementById(kind + "OptRows");
          if (container) {
            var wrap = document.createElement("div");
            wrap.innerHTML =
              kind === "color"
                ? colorRowsHtml([{ name: "", hex: "#E5DED2", photo: 0 }])
                : optionRowsHtml(
                    [{ label: "", price: "" }],
                    kind,
                    kind === "size" ? "e.g. 6mm" : "e.g. 3 Pc",
                  );
            container.appendChild(wrap.firstChild);
            refreshColorPhotoPreviews();
          }
          return;
        }
        var removeBtn = e.target.closest("[data-remove-opt-row]");
        if (removeBtn) {
          var row = removeBtn.closest(".opt-row");
          if (row) row.remove();
        }
      });
      var imgHint = document.getElementById("imgUploadHint");
      var itemSubmit = document.getElementById("itemFormSubmit");
      var defaultHint = "The first photo is the main one customers see.";
      /* a wrong value inside a closed section must not block saving silently */
      itemForm.addEventListener(
        "invalid",
        function (e) {
          var box = e.target.closest("details");
          if (box) box.open = true;
        },
        true,
      );
      /* the sale boxes show (and are required) only when the sale is ticked */
      var saleBox = itemForm.querySelector('input[name="saleOn"]');
      function syncSale() {
        var wrap = itemForm.querySelector(".sale-fields");
        wrap.hidden = !saleBox.checked;
        wrap.querySelectorAll("input").forEach(function (inp) {
          inp.required = saleBox.checked;
          inp.disabled = !saleBox.checked;
        });
      }
      saleBox.addEventListener("change", syncSale);
      syncSale();
      function bindPhotoSlot(n) {
        var imgFileInput = document.getElementById("imgFileInput" + n);
        var imgClearBtn = document.getElementById("imgClearBtn" + n);
        if (imgFileInput) {
          imgFileInput.addEventListener("change", function () {
            var file = imgFileInput.files && imgFileInput.files[0];
            if (!file) return;
            if (imgHint) imgHint.textContent = "Processing image…";
            if (itemSubmit) itemSubmit.disabled = true;
            compressImageFile(file)
              .then(function (dataUrl) {
                setImgPreview(n, dataUrl);
                if (imgHint) imgHint.textContent = defaultHint;
              })
              .catch(function (err) {
                if (imgHint)
                  imgHint.textContent =
                    (err && err.message) || "Could not use that image.";
              })
              .then(function () {
                if (itemSubmit) itemSubmit.disabled = false;
                imgFileInput.value = "";
              });
          });
        }
        if (imgClearBtn) {
          imgClearBtn.addEventListener("click", function () {
            setImgPreview(n, "");
          });
        }
      }
      photoSlotNums().forEach(bindPhotoSlot);
      var addPhotoBtn = document.getElementById("addPhotoSlotBtn");
      if (addPhotoBtn)
        addPhotoBtn.addEventListener("click", function () {
          var n = (state.itemForm.photoSlots || 4) + 1;
          state.itemForm.photoSlots = n;
          document.querySelector(".img-upload-grid").insertAdjacentHTML("beforeend", photoSlotHtml(n, ""));
          document.querySelectorAll(".color-photo-select").forEach(function (sel) {
            sel.insertAdjacentHTML("beforeend", '<option value="' + n + '">Photo ' + n + "</option>");
          });
          bindPhotoSlot(n);
        });
    }
    root.querySelectorAll("[data-item-form-cancel]").forEach(function (el) {
      el.addEventListener("click", leaveItemForm);
    });
    var confirmDelItem = root.querySelector("[data-confirm-del-item]");
    if (confirmDelItem)
      confirmDelItem.addEventListener("click", function () {
        deleteItem(confirmDelItem.getAttribute("data-confirm-del-item"));
      });
    var confirmDelInvoice = root.querySelector("[data-confirm-del-invoice]");
    if (confirmDelInvoice)
      confirmDelInvoice.addEventListener("click", function () {
        deleteInvoice(
          confirmDelInvoice.getAttribute("data-confirm-del-invoice"),
        );
      });
    root.querySelectorAll("[data-view-bulk-batch]").forEach(function (el) {
      el.addEventListener("click", function () {
        viewBulkBatch(el.getAttribute("data-view-bulk-batch"));
      });
    });
    root.querySelectorAll("[data-edit-bulk-batch]").forEach(function (el) {
      el.addEventListener("click", function () {
        editBulkBatch(el.getAttribute("data-edit-bulk-batch"));
      });
    });
    root.querySelectorAll("[data-del-bulk-batch]").forEach(function (el) {
      el.addEventListener("click", function () {
        confirmDeleteBulkBatch(el.getAttribute("data-del-bulk-batch"));
      });
    });
    var confirmDelBulkBatch = root.querySelector(
      "[data-confirm-del-bulk-batch]",
    );
    if (confirmDelBulkBatch)
      confirmDelBulkBatch.addEventListener("click", function () {
        deleteBulkBatch(
          confirmDelBulkBatch.getAttribute("data-confirm-del-bulk-batch"),
        );
      });

    var cancelBtn = root.querySelector("[data-cancel-draft]");
    if (cancelBtn) cancelBtn.addEventListener("click", cancelDraft);
    var saveBtn = root.querySelector("[data-save-draft]");
    if (saveBtn) saveBtn.addEventListener("click", saveDraftInvoice);

    var cancelBulkBtn = root.querySelector("[data-cancel-bulk]");
    if (cancelBulkBtn) cancelBulkBtn.addEventListener("click", cancelBulkInvoice);
    var saveBulkBtn = root.querySelector("[data-save-bulk]");
    if (saveBulkBtn) saveBulkBtn.addEventListener("click", saveBulkInvoice);
    var addBulkRowBtn = root.querySelector("[data-add-bulk-row]");
    if (addBulkRowBtn) addBulkRowBtn.addEventListener("click", addBulkRow);
    root.querySelectorAll("[data-remove-bulk-row]").forEach(function (el) {
      el.addEventListener("click", function () {
        removeBulkRow(el.getAttribute("data-remove-bulk-row"));
      });
    });
    var bulkItemSelect = root.querySelector("[data-bulk-item]");
    if (bulkItemSelect)
      bulkItemSelect.addEventListener("change", function () {
        updateBulkItem(bulkItemSelect.value);
      });
    root.querySelectorAll("[data-bulk-row]").forEach(function (el) {
      var field = el.getAttribute("data-bulk-field");
      if (field === "qty") {
        el.addEventListener("change", function () {
          updateBulkRow(el.getAttribute("data-bulk-row"), "qty", el.value);
          render();
        });
      } else {
        el.addEventListener("input", function () {
          updateBulkRow(el.getAttribute("data-bulk-row"), "name", el.value);
        });
      }
    });
    var addLineBtn = root.querySelector("[data-add-line]");
    if (addLineBtn) addLineBtn.addEventListener("click", addDraftLine);
    bindLineRowEvents(root);
    root.querySelectorAll("[data-draft-field]").forEach(function (el) {
      el.addEventListener("input", function () {
        updateDraftField(el.getAttribute("data-draft-field"), el.value);
        if (/^(deliveryCharges|adjust)/.test(el.getAttribute("data-draft-field"))) {
          if (el.tagName === "SELECT") return render();
          refreshDraftTotals();
        }
      });
      el.addEventListener("change", function () {
        updateDraftField(el.getAttribute("data-draft-field"), el.value);
        if (/^(deliveryCharges|adjust)/.test(el.getAttribute("data-draft-field"))) {
          if (el.tagName === "SELECT") return render();
          refreshDraftTotals();
        }
      });
    });

    // inventory search box
    var itemSearchEl = root.querySelector("[data-item-search]");
    if (itemSearchEl) {
      itemSearchEl.addEventListener("input", function () {
        state.itemSearchQuery = itemSearchEl.value;
        withPreservedFocus(render);
      });
    }

    // clients search box
    var clientSearchEl = root.querySelector("[data-client-search]");
    if (clientSearchEl) {
      clientSearchEl.addEventListener("input", function () {
        state.clientSearchQuery = clientSearchEl.value;
        withPreservedFocus(render);
      });
    }
  }

  boot();
})();