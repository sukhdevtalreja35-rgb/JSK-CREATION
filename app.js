/* JSK Creation - new storefront.
   Reads the SAME Firestore data the Warehouse writes (collection "jsk-creation"),
   and writes orders to the SAME "orders" collection, so nothing needs renewing. */
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-app.js";
import {
  getFirestore, initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, getDoc, onSnapshot, collection, addDoc,
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyAP1W9aEd6alEs-3Ac2s36ecRT6sIkzkFs",
  authDomain: "jsk-creation.firebaseapp.com",
  projectId: "jsk-creation",
  storageBucket: "jsk-creation.firebasestorage.app",
  messagingSenderId: "682729907422",
  appId: "1:682729907422:web:7a2b9a127ef70a4e0e8e4f",
};
const COL = "jsk-creation";
const ORDER_EMAIL_WORKER_URL = "https://jsk-order-email.talrejasubhash23.workers.dev";
const ORDER_EMAIL_SHARED_SECRET = "ac33450b2993ddfc42ad648b0aedc7b3";
const PAGE = 12;
const DEFAULT_CATEGORIES = [
  { id: "tulip", label: "Tulip", parentId: null }, { id: "moon", label: "Moon", parentId: null },
  { id: "lotus", label: "Lotus", parentId: null }, { id: "kundan", label: "Kundan", parentId: null },
  { id: "ghanthan-mala", label: "Ghanthan Mala", parentId: null }, { id: "connectors", label: "Connectors", parentId: null },
  { id: "minakari", label: "Minakari", parentId: null }, { id: "chains", label: "Chains", parentId: null },
  { id: "stones", label: "Stones", parentId: null },
];

/* ---------- Firebase ---------- */
const app = initializeApp(firebaseConfig);
let db;
try {
  db = initializeFirestore(app, { ignoreUndefinedProperties: true,
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
} catch (e) {
  db = getFirestore(app);
}

/* ---------- small on-device cache (IndexedDB) for pictures ---------- */
let idbP = null;
function idb() {
  if (!idbP) idbP = new Promise((res) => {
    try {
      const r = indexedDB.open("jsk-new-pics", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("p");
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(null);
    } catch (e) { res(null); }
  });
  return idbP;
}
async function picGet(key) {
  const db2 = await idb(); if (!db2) return null;
  return new Promise((res) => {
    try { const q = db2.transaction("p").objectStore("p").get(key); q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); }
    catch (e) { res(null); }
  });
}
function picPut(key, val) {
  idb().then((db2) => { if (!db2) return; try { db2.transaction("p", "readwrite").objectStore("p").put(val, key); } catch (e) {} });
}

/* ---------- helpers ---------- */
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (n) => "Rs." + Number(n).toFixed(2);
const verOf = (it) => (it.photoVer == null ? null : it.photoVer);
const initials = (name) => String(name || "?").trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase();

/* ---------- data ---------- */
let rawItems = [];          // as written by the Warehouse
let categories = DEFAULT_CATEGORIES;
let preBookingOn = true;
let products = [];          // normalized for display + pricing
let loaded = false;

function toProduct(raw) {
  const list = Number(raw.price) || 0;
  const sale = raw.sale;
  const now = Date.now();
  const onSale = !!(sale && list > 0 && sale.percent > 0 && now >= sale.start && now < sale.end);
  const basePrice = onSale ? Math.round(list * (1 - sale.percent / 100)) : list;
  const mult = (price) => (list > 0 ? (Number(price) || 0) / list : 1);
  const opts = (arr) => (Array.isArray(arr) && arr.length ? arr.map((o) => ({ label: o.label, mult: mult(o.price) })) : null);
  const stock = Number(raw.qty) || 0;
  const prebook = raw.listing === "prebook" && preBookingOn;
  let tag = null;
  if (stock <= 0 && !prebook) tag = "Out of Stock";
  else if (prebook) tag = "Pre-Order";
  else if (raw.productTag) tag = raw.productTag;
  else if (raw.newTag === true) tag = "New";
  else if (raw.trending) tag = "Trending";
  return {
    id: String(raw.id), name: raw.name || "Untitled item", cat: raw.cat || "", desc: raw.desc || "",
    basePrice, listPrice: list, onSale, unit: (raw.unitLabel && raw.unitLabel.trim()) || raw.unit || "pc",
    packLabel: "Pack Size", packOptions: opts(raw.packOptions), sizeOptions: opts(raw.sizeOptions),
    colorOptions: Array.isArray(raw.colorOptions) && raw.colorOptions.length
      ? raw.colorOptions.map((c) => ({ name: c.name, hex: c.hex, photo: Number(c.photo) || 0,
          mult: Number(c.price) > 0 && list > 0 ? Number(c.price) / list : 1 }))
      : null,
    stock, prebook, tag, photoVer: verOf(raw), hasThumb: !!raw.hasThumb, hasPhoto: raw.hasPhoto === true,
  };
}
function currentPrice(p, pack, size, color) {
  const m = (opts, i) => (opts && opts[i] ? opts[i].mult : 1);
  return p.basePrice * m(p.packOptions, pack) * m(p.sizeOptions, size) * m(p.colorOptions, color);
}
function priceRange(p) {
  const ms = (o) => (o ? o.map((x) => x.mult) : [1]);
  const lo = p.basePrice * Math.min(...ms(p.packOptions)) * Math.min(...ms(p.sizeOptions)) * Math.min(...ms(p.colorOptions));
  const hi = p.basePrice * Math.max(...ms(p.packOptions)) * Math.max(...ms(p.sizeOptions)) * Math.max(...ms(p.colorOptions));
  return [lo, hi];
}

/* Catalog: live from Firestore (cached on the device after the first visit) */
function startCatalog() {
  onSnapshot(doc(db, COL, "items"), (snap) => {
    rawItems = snap.exists() && Array.isArray(snap.data().value) ? snap.data().value : [];
    rebuild();
  }, (err) => console.error("Catalog sync failed", err));
  onSnapshot(doc(db, COL, "categories"), (snap) => {
    if (snap.exists() && Array.isArray(snap.data().value) && snap.data().value.length) categories = snap.data().value;
    if (loaded) route();
  });
  onSnapshot(doc(db, COL, "preBookingOn"), (snap) => {
    preBookingOn = !snap.exists() || snap.data().value !== false;
    rebuild();
  });
}
function rebuild() {
  products = rawItems.filter((r) => r.showWeb !== false).map(toProduct);
  loaded = true;
  route();
}

/* Pictures: thumbnail (small, for cards) and full photos (product page only) */
const thumbMem = {}, fullMem = {};
const fetchQueue = []; let inFlight = 0;
function queued(fn) {
  return new Promise((resolve, reject) => {
    fetchQueue.push({ fn, resolve, reject }); pump();
  });
}
function pump() {
  while (inFlight < 6 && fetchQueue.length) {
    const job = fetchQueue.shift(); inFlight++;
    job.fn().then(job.resolve, job.reject).finally(() => { inFlight--; pump(); });
  }
}
async function thumbFor(p) {
  if (thumbMem[p.id] !== undefined) return thumbMem[p.id];
  const cached = await picGet("t:" + p.id);
  if (cached && cached.ver === p.photoVer && cached.thumbs && cached.thumbs[0]) return (thumbMem[p.id] = cached.thumbs[0]);
  if (!p.hasThumb && !p.hasPhoto) return (thumbMem[p.id] = "");
  const thumbs = await queued(async () => {
    const snap = await getDoc(doc(db, COL, "itemthumb_" + p.id));
    return snap.exists() && Array.isArray(snap.data().value) ? snap.data().value : null;
  }).catch(() => null);
  if (thumbs && thumbs[0]) {
    picPut("t:" + p.id, { ver: p.photoVer, thumbs });
    return (thumbMem[p.id] = thumbs[0]);
  }
  // older item with no thumbnail yet: fall back to its first full photo
  const full = await fullPhotos(p);
  return (thumbMem[p.id] = (full[0] || ""));
}
async function fullPhotos(p) {
  if (fullMem[p.id]) return fullMem[p.id];
  const cached = await picGet("f:" + p.id);
  if (cached && cached.ver === p.photoVer && cached.images && cached.images.length) return (fullMem[p.id] = cached.images);
  const imgs = await queued(async () => {
    const head = await getDoc(doc(db, COL, "itemimg_" + p.id));
    if (!head.exists()) return [];
    const v = head.data().value;
    if (Array.isArray(v)) return v.filter(Boolean);
    let out = [];
    if (v && v.chunks) {
      for (let j = 1; j <= v.chunks; j++) {
        const part = await getDoc(doc(db, COL, "itemimg_" + p.id + "_part" + j));
        if (part.exists() && Array.isArray(part.data().value)) out = out.concat(part.data().value);
      }
    }
    return out.filter(Boolean);
  }).catch(() => []);
  if (imgs.length) picPut("f:" + p.id, { ver: p.photoVer, images: imgs });
  return (fullMem[p.id] = imgs);
}

/* ---------- cart ---------- */
const CART_KEY = "jsk-new-cart";
let cart = [];
try { cart = JSON.parse(localStorage.getItem(CART_KEY) || "[]"); } catch (e) { cart = []; }
function saveCart() { try { localStorage.setItem(CART_KEY, JSON.stringify(cart)); } catch (e) {} updateCartCount(); }
function updateCartCount() { $("#cartCount").textContent = cart.reduce((n, l) => n + l.qty, 0); }
function variantLabel(p, pack, size, color) {
  const parts = [];
  if (p.packOptions) parts.push(p.packOptions[pack].label);
  if (p.sizeOptions) parts.push(p.sizeOptions[size].label);
  if (p.colorOptions) parts.push(p.colorOptions[color].name);
  return parts.join(" / ");
}
function addToCart(p, pack, size, color, qty) {
  const variant = variantLabel(p, pack, size, color);
  const price = currentPrice(p, pack, size, color);
  const hit = cart.find((l) => l.id === p.id && l.variant === variant);
  if (hit) hit.qty += qty;
  else cart.push({ id: p.id, rawId: p.rawId || p.id, name: p.name, variant, price, qty, preorder: p.prebook });
  saveCart();
}
function cartTotal() { return cart.reduce((n, l) => n + l.price * l.qty, 0); }

/* ---------- views ---------- */
const app$ = $("#app");
let shown = PAGE, currentCat = "", sortBy = "featured", query = "";

function catMatch(p, catId) {
  if (!catId) return true;
  if (p.cat === catId) return true;
  const c = categories.find((x) => x.id === p.cat);
  return !!c && c.parentId === catId;
}
function visibleProducts() {
  const q = query.trim().toLowerCase();
  let list = products.filter((p) => catMatch(p, currentCat) && (!q || p.name.toLowerCase().includes(q)));
  const sorts = {
    "price-asc": (a, b) => a.basePrice - b.basePrice,
    "price-desc": (a, b) => b.basePrice - a.basePrice,
    "name-asc": (a, b) => a.name.localeCompare(b.name),
  };
  if (sorts[sortBy]) list = list.slice().sort(sorts[sortBy]);
  return list;
}
function cardHTML(p) {
  const [lo, hi] = priceRange(p);
  const price = lo === hi ? fmt(lo) : fmt(lo) + " - " + fmt(hi);
  const tag = p.tag ? `<span class="tag">${esc(p.tag)}</span>` : "";
  return `<article class="card" data-go="${esc(p.id)}">
    <div class="ph" data-pic="${esc(p.id)}"><span class="mono">${esc(initials(p.name))}</span>${tag}</div>
    <div class="body"><div class="name">${esc(p.name)}</div>
    <div class="price">${price}</div><div class="muted">per ${esc(p.unit)}</div></div></article>`;
}
function renderHome() {
  const cats = [{ id: "", label: "All" }].concat(categories.filter((c) => !c.parentId).map((c) => ({ id: c.id, label: c.label })));
  const list = visibleProducts();
  app$.innerHTML = `
    <div class="cats">${cats.map((c) => `<button class="cat ${c.id === currentCat ? "on" : ""}" data-cat="${esc(c.id)}">${esc(c.label)}</button>`).join("")}</div>
    <div class="toolbar"><span class="muted">${list.length} products</span>
      <select id="sort" aria-label="Sort">
        <option value="featured">Featured</option><option value="price-asc">Price: low to high</option>
        <option value="price-desc">Price: high to low</option><option value="name-asc">Name A-Z</option>
      </select></div>
    <section class="grid" id="grid"></section>
    <div class="more" id="more"></div>`;
  $("#sort").value = sortBy;
  if (!currentCat && !query && list.length) {
    const hero = document.createElement("div");
    hero.className = "hero";
    hero.innerHTML = `<img src="banner-raw-materials.webp" alt="Kundan, meenakari and pearl jewellery raw materials" width="1390" height="311" fetchpriority="high">
      <div class="promos"><img src="banner-kundan-meenakari.webp" alt="Loose kundan and meenakari stones" loading="lazy" width="1536" height="345">
      <img src="banner-earring-sets.webp" alt="Finished kundan and meenakari earring sets" loading="lazy" width="1536" height="334"></div>`;
    $(".cats").insertAdjacentElement("afterend", hero);
  }
  if (!list.length) { $("#grid").innerHTML = `<p class="empty" style="grid-column:1/-1">${loaded ? "No products match. Try another search or category." : "Loading products..."}</p>`; return; }
  appendCards(list, 0);
}
/* Load More only ADDS the new cards; it never rebuilds the ones already shown */
function appendCards(list, from) {
  const grid = $("#grid"); if (!grid) return;
  const part = list.slice(from, shown);
  grid.insertAdjacentHTML("beforeend", part.map(cardHTML).join(""));
  const more = $("#more");
  if (more) more.innerHTML = shown < list.length ? `<button class="btn ghost" id="loadMore">Load more products</button>` : "";
  part.forEach((p) => watchPic(p));
}
function watchPic(p) {
  const el = document.querySelector(`[data-pic="${CSS.escape(p.id)}"]`);
  if (!el) return;
  const show = async () => {
    const src = await thumbFor(p);
    if (!src || !el.isConnected) return;
    el.insertAdjacentHTML("afterbegin", `<img alt="${esc(p.name)}" loading="lazy" decoding="async" src="${src}">`);
    el.querySelector(".mono")?.remove();
  };
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { io.disconnect(); show(); }
    }, { rootMargin: "200px" });
    io.observe(el);
  } else show();
}

function renderProduct(id) {
  const p = products.find((x) => x.id === String(id));
  if (!p) { app$.innerHTML = `<p class="empty">This product is no longer available. <a href="#/">Back to products</a></p>`; return; }
  const s = { pack: 0, size: 0, color: 0, qty: 1 };
  const chips = (key, opts, label) => opts ? `<div class="opt"><label>${esc(label)}</label><div class="chips">${opts.map((o, i) =>
    `<button class="chip ${i === s[key] ? "on" : ""}" data-key="${key}" data-i="${i}">${esc(o.label || o.name)}</button>`).join("")}</div></div>` : "";
  app$.innerHTML = `
    <a class="back" href="#/">&larr; Back to products</a>
    <div class="pdp">
      <div class="gallery"><div class="main" id="mainPic"><span class="mono">${esc(initials(p.name))}</span></div><div class="thumbs" id="thumbs"></div></div>
      <div class="box">
        <h1>${esc(p.name)}</h1>
        <p class="price" id="price" style="font-size:20px"></p>
        <p class="muted">per ${esc(p.unit)}${p.onSale ? " · sale price" : ""}</p>
        ${p.tag ? `<p class="notice">${esc(p.tag)}</p>` : ""}
        ${chips("pack", p.packOptions, p.packLabel)}
        ${chips("size", p.sizeOptions, "Size")}
        ${p.colorOptions ? `<div class="opt"><label>Colour</label><div class="chips">${p.colorOptions.map((c, i) =>
          `<button class="chip ${i === 0 ? "on" : ""}" data-key="color" data-i="${i}">${esc(c.name)}</button>`).join("")}</div></div>` : ""}
        ${p.desc ? `<p>${esc(p.desc)}</p>` : ""}
        <div class="row" style="margin-top:14px">
          <label>Qty <input type="number" id="qty" min="1" value="1"></label>
          <button class="btn" id="addBtn">Add to cart</button>
        </div>
        <p class="err" id="err"></p>
      </div>
    </div>`;
  const refresh = () => {
    $("#price").textContent = fmt(currentPrice(p, s.pack, s.size, s.color));
    const out = p.stock <= 0 && !p.prebook;
    $("#addBtn").disabled = out;
    $("#addBtn").textContent = out ? "Out of stock" : "Add to cart";
  };
  refresh();
  app$.querySelectorAll(".chip").forEach((b) => b.addEventListener("click", () => {
    const key = b.dataset.key; s[key] = Number(b.dataset.i);
    app$.querySelectorAll(`.chip[data-key="${key}"]`).forEach((x) => x.classList.toggle("on", x === b));
    refresh();
  }));
  $("#addBtn").addEventListener("click", () => {
    const qty = Math.max(1, Math.floor(Number($("#qty").value) || 1));
    addToCart(p, s.pack, s.size, s.color, qty);
    $("#err").textContent = "Added to cart.";
  });
  // full-size photos only on this page
  fullPhotos(p).then((imgs) => {
    const main = $("#mainPic"); if (!main || !imgs.length) return;
    const show = (src) => { main.innerHTML = `<img alt="${esc(p.name)}" src="${src}">`; };
    show(imgs[0]);
    $("#thumbs").innerHTML = imgs.length > 1 ? imgs.map((src, i) => `<img data-i="${i}" src="${src}" alt="">`).join("") : "";
    $("#thumbs").querySelectorAll("img").forEach((t) => t.addEventListener("click", () => show(t.src)));
  });
}

function renderCart() {
  if (!cart.length) { app$.innerHTML = `<p class="empty">Your cart is empty. <a href="#/">Browse products</a></p>`; return; }
  app$.innerHTML = `<h2>Your cart</h2><div class="box">
    ${cart.map((l, i) => `<div class="line"><div class="info"><div class="name">${esc(l.name)}</div>
      <div class="muted">${esc(l.variant)}${l.preorder ? " · pre-order" : ""}</div>
      <div class="row"><button class="chip" data-minus="${i}">−</button> ${l.qty}
      <button class="chip" data-plus="${i}">+</button> <button class="chip" data-del="${i}">Remove</button></div></div>
      <div class="price">${fmt(l.price * l.qty)}</div></div>`).join("")}
    <div class="total"><span>Total</span><span>${fmt(cartTotal())}</span></div>
    <p class="muted">Delivery charges are confirmed on the call after your order.</p>
    <div class="row"><a class="btn ghost" href="#/" style="text-decoration:none">Continue shopping</a>
    <a class="btn" href="#/checkout" style="text-decoration:none">Checkout</a></div></div>`;
  const change = (i, d) => { cart[i].qty += d; if (cart[i].qty < 1) cart.splice(i, 1); saveCart(); renderCart(); };
  app$.querySelectorAll("[data-minus]").forEach((b) => b.onclick = () => change(Number(b.dataset.minus), -1));
  app$.querySelectorAll("[data-plus]").forEach((b) => b.onclick = () => change(Number(b.dataset.plus), 1));
  app$.querySelectorAll("[data-del]").forEach((b) => b.onclick = () => { cart.splice(Number(b.dataset.del), 1); saveCart(); renderCart(); });
}

function renderCheckout() {
  if (!cart.length) { location.hash = "#/cart"; return; }
  app$.innerHTML = `<h2>Checkout</h2><div class="box"><form id="form">
    <div class="f"><label for="cn">Full name</label><input id="cn" required autocomplete="name"></div>
    <div class="f"><label for="cp">Phone (WhatsApp)</label><input id="cp" required type="tel" autocomplete="tel"></div>
    <div class="f"><label for="ca">Delivery address</label><textarea id="ca" required rows="3" autocomplete="street-address"></textarea></div>
    <div class="f"><label for="cc">City</label><input id="cc" required autocomplete="address-level2"></div>
    <div class="total"><span>Total</span><span>${fmt(cartTotal())}</span></div>
    <p class="err" id="err"></p>
    <button class="btn" id="place" type="submit">Place order</button>
  </form></div>`;
  $("#form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("#place"); btn.disabled = true; $("#err").textContent = "Sending your order...";
    const customer = { name: $("#cn").value.trim(), phone: $("#cp").value.trim(), address: $("#ca").value.trim(), city: $("#cc").value.trim() };
    const lines = cart.map((l) => ({ itemId: l.rawId, name: l.name, qty: l.qty, price: l.price, variant: l.variant, preorder: !!l.preorder }));
    const order = { status: "pending", createdAt: new Date().toISOString(), customer, lines,
      total: cartTotal(), hasPreorder: lines.some((l) => l.preorder) };
    try {
      const ref = await addDoc(collection(db, "orders"), order);
      order.id = ref.id;
      fetch(ORDER_EMAIL_WORKER_URL, { method: "POST",
        headers: { "Content-Type": "application/json", "X-Shared-Secret": ORDER_EMAIL_SHARED_SECRET },
        body: JSON.stringify({ orderId: order.id, order }) }).catch(() => {});
      cart = []; saveCart();
      app$.innerHTML = `<div class="box"><h2>Thank you!</h2><p>Your order has been received. We will call you on ${esc(customer.phone)} to confirm.</p>
        <p class="muted">Order reference: ${esc(order.id)}</p><a class="btn" href="#/" style="text-decoration:none">Continue shopping</a></div>`;
    } catch (err) {
      console.error("Order failed", err);
      btn.disabled = false;
      $("#err").textContent = "We could not send your order. Please check your internet and try again.";
    }
  });
}

/* ---------- routing ---------- */
function route() {
  updateCartCount();
  const h = location.hash || "#/";
  if (h.startsWith("#/p/")) return renderProduct(decodeURIComponent(h.slice(4)));
  if (h === "#/cart") return renderCart();
  if (h === "#/checkout") return renderCheckout();
  renderHome();
}
/* one set of listeners for the whole page (not re-added on every render) */
app$.addEventListener("click", (e) => {
  if (!$("#grid")) return;
  const cat = e.target.closest("[data-cat]");
  if (cat) { currentCat = cat.dataset.cat; shown = PAGE; renderHome(); return; }
  if (e.target.closest("#loadMore")) {
    const list = visibleProducts(); const from = shown; shown += PAGE; appendCards(list, from); return;
  }
  const card = e.target.closest("[data-go]");
  if (card) location.hash = "#/p/" + encodeURIComponent(card.dataset.go);
});
app$.addEventListener("change", (e) => {
  if (e.target.id === "sort") { sortBy = e.target.value; shown = PAGE; renderHome(); }
});
$("#search").addEventListener("input", (e) => {
  query = e.target.value; shown = PAGE;
  if (location.hash && location.hash !== "#/") location.hash = "#/"; else renderHome();
});
window.addEventListener("hashchange", route);

updateCartCount();
startCatalog();
route();
