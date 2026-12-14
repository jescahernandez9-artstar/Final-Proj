/* AnneTea BrewTrack POS
   Secure login · GCash payment · Light/Dark theme · Owner Dashboard
*/

// ---------- AUTH (secure demo) ----------
// Production: use server-side bcrypt. Hash below = SHA-256 of "1234".
const USERS = {
  // Default password for all demo accounts: Annetea@1  (meets 8-15 policy)
  owner:  { pass: 'f981d29e764c7051b2e6dfa7a11e5801e471cf532f76d348aeafde1e2eb9af2c', role: 'owner',  name: 'Owner' },
  coowner:{ pass: 'f981d29e764c7051b2e6dfa7a11e5801e471cf532f76d348aeafde1e2eb9af2c', role: 'co_owner', name: 'Co-owner' },
  staff:  { pass: 'f981d29e764c7051b2e6dfa7a11e5801e471cf532f76d348aeafde1e2eb9af2c', role: 'staff',  name: 'Staff' }
};

const SESSION_TTL = 5 * 60 * 60 * 1000;
let session = null;
let sessionTimer;
let sharedMode = false;
let remoteAccounts = {};
let remoteIdHashes = [];
const isOwner = () => session?.role === 'owner';
const canManage = () => isOwner() || session?.role === 'co_owner';
let pendingGCash = null; // { total, ref, photo }
let productPage = 1;
const PRODUCT_PAGE_SIZE = 15;
const BUSINESS_TIN_BASE = '000-000-000'; // store TIN base (update with real TIN when available)
let tinSeq = parseInt(localStorage.getItem('at_tin_seq') || '0', 10);
let orderSeq = parseInt(localStorage.getItem('at_order_seq') || '1000', 10);

/** Permanent registries — numbers used once forever (even next day / after browser reopen) */
function loadUsedSet(key) {
  try { return new Set(JSON.parse(localStorage.getItem(key) || '[]')); }
  catch (e) { return new Set(); }
}
function saveUsedSet(key, set) {
  localStorage.setItem(key, JSON.stringify([...set]));
}
function markUsed(key, value) {
  const set = loadUsedSet(key);
  set.add(value);
  saveUsedSet(key, set);
}
function rebuildUsedFromSales() {
  // Sync registries from all historical sales so nothing is ever reused
  const sales = (typeof getSalesList === 'function') ? getSalesList() : [];
  const orders = loadUsedSet('at_used_order_nos');
  const tins = loadUsedSet('at_used_tins');
  sales.forEach(s => {
    if (s.order_no) orders.add(s.order_no);
    if (s.tin) tins.add(s.tin);
  });
  saveUsedSet('at_used_order_nos', orders);
  saveUsedSet('at_used_tins', tins);
}

/** Unique TIN per transaction — one-time use only, never repeated across days */
function nextUniqueTin() {
  rebuildUsedFromSales();
  const used = loadUsedSet('at_used_tins');
  let candidate;
  do {
    tinSeq += 1;
    candidate = BUSINESS_TIN_BASE + '-' + String(tinSeq).padStart(6, '0');
  } while (used.has(candidate));
  localStorage.setItem('at_tin_seq', String(tinSeq));
  markUsed('at_used_tins', candidate);
  return candidate;
}

function validatePasswordPolicy(pass) {
  if (!pass || pass.length < 8 || pass.length > 15) {
    return 'Password must be 8–15 characters.';
  }
  if (!/[A-Z]/.test(pass)) return 'Include at least one uppercase letter.';
  if (!/[a-z]/.test(pass)) return 'Include at least one lowercase letter.';
  if (!/[0-9]/.test(pass)) return 'Include at least one number.';
  if (!/[^A-Za-z0-9]/.test(pass)) return 'Include at least one special symbol.';
  return null;
}

function nextOrderNumber() {
  // Unique order numbers — one-time use only, never repeated next day
  rebuildUsedFromSales();
  const used = loadUsedSet('at_used_order_nos');
  let candidate;
  do {
    orderSeq += 1;
    candidate = 'ORD-' + String(orderSeq).padStart(6, '0');
  } while (used.has(candidate));
  localStorage.setItem('at_order_seq', String(orderSeq));
  markUsed('at_used_order_nos', candidate);
  return candidate;
}

function nextSaleId() {
  // Unique sale id (never reuse)
  const existing = new Set(getSalesList().map(s => String(s.id)));
  let id = Date.now();
  while (existing.has(String(id))) id += 1;
  return id;
}

function readFileAsDataURL(file, maxBytes) {
  return new Promise((resolve, reject) => {
    if (!file) return resolve(null);
    if (file.size > maxBytes) {
      reject(new Error('File too large (max ' + Math.round(maxBytes/1024/1024) + 'MB)'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read file'));
    reader.readAsDataURL(file);
  });
}

async function sha256(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function getLoginState() {
  try {
    return JSON.parse(localStorage.getItem('at_login_state') || '{}');
  } catch (e) { return {}; }
}
function setLoginState(state) {
  localStorage.setItem('at_login_state', JSON.stringify(state));
}

function saveSession() {
  localStorage.setItem('at_session', JSON.stringify(session));
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(checkExpiry, Math.max(0, session.expires - Date.now()));
}
function loadSession() {
  const stored = lsGetJson('at_session', null);
  if (!stored) return false;
  if (!Number.isFinite(stored.issuedAt) || !Number.isFinite(stored.expires) ||
      stored.expires > stored.issuedAt + SESSION_TTL || stored.expires <= Date.now()) {
    localStorage.removeItem('at_session');
    showLoginNotice('Session locked. Sign in again.');
    return false;
  }
  session = stored;
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(checkExpiry, session.expires - Date.now());
  return true;
}
function showLoginNotice(text) {
  const message = document.getElementById('loginError');
  message.textContent = text;
  message.hidden = false;
}
function checkExpiry() {
  if (!session) return false;
  const remaining = session.expires - Date.now();
  if (remaining <= 0) {
    endSession('Session locked after 5 hours. Sign in again.');
    return false;
  }
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(checkExpiry, remaining);
  return true;
}
document.addEventListener('visibilitychange', checkExpiry);
window.addEventListener('focus', checkExpiry);
window.addEventListener('storage', event => {
  if (session && event.key === 'at_session' && lsGetJson('at_session', null)?.token !== session.token) {
    endSession('Session ended in another tab. Sign in again.', false);
  }
});

function togglePassword() {
  const input = document.getElementById('password');
  const btn = document.querySelector('.pwd-toggle');
  if (input.type === 'password') {
    input.type = 'text';
    btn.textContent = 'Hide';
  } else {
    input.type = 'password';
    btn.textContent = 'Show';
  }
}


async function doLogin(e) {
  e.preventDefault();
  if (typeof loginMethod !== 'undefined' && loginMethod === 'face') { loginWithFace(); return false; }
  const btn = document.getElementById('loginBtn');
  const err = document.getElementById('loginError');
  err.hidden = true;

  btn.disabled = true;
  btn.textContent = 'Signing in…';

  const user = document.getElementById('username').value.trim().toLowerCase();
  const pass = document.getElementById('password').value;
  try {
    const hash = await sha256(pass);
    if (await serverReady) {
      await signInShared(user, { passwordHash: hash });
    } else {
      const account = USERS[user];
      if (!account || account.pass !== hash) throw new Error('Invalid username or password');
      await startSession(user, account);
    }
  } catch (error) {
    showLoginNotice(error.message || 'Sign-in failed. Please try again.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sign In';
  }
  return false;
}

async function startSession(user, account, serverLogin) {
  const issuedAt = Date.now();
  session = {
    username: user, role: account.role, name: account.name, issuedAt, shared: !!serverLogin,
    token: serverLogin?.token || crypto.randomUUID?.() || Math.random().toString(36).slice(2),
    expires: Math.min(serverLogin?.expires || Infinity, issuedAt + SESSION_TTL)
  };
  saveSession();
  if (serverLogin) {
    const active = session;
    remoteAccounts = { [user]: account };
    rememberFaceDevice(user, account, serverLogin.deviceKey);
    await pullSharedState();
    if (session !== active) return;
  }
  enterApp();
  toast('Welcome, ' + account.name, 'ok');
}

function doLogout() {
  if (order.length && !confirm('There is an open order. Logout anyway?')) return;
  endSession();
}

function endSession(notice, removeStored = true) {
  if (removeStored && session?.shared) {
    fetch(API_BASE + '/api/session/logout', {
      method: 'POST', headers: { Authorization: 'Bearer ' + session.token }, keepalive: true
    }).catch(() => {});
  }
  clearTimeout(sessionTimer);
  session = null;
  remoteAccounts = {};
  remoteIdHashes = [];
  if (removeStored) localStorage.removeItem('at_session');
  if (sharedMode) localStorage.removeItem('at_verifications');
  closeAllModals();
  window.FaceAuth?.cancel();
  document.getElementById('photoLightbox')?.remove();
  document.getElementById('toastWrap')?.replaceChildren();
  document.getElementById('accountsTable')?.replaceChildren();
  document.getElementById('verifTable')?.replaceChildren();
  const restock = document.getElementById('restockForm');
  restock.reset();
  restock._picker?.clear();
  restock._adjustment = null;
  document.getElementById('restockExpiry')._filledFor = null;
  document.getElementById('restockMsg').hidden = true;
  ['lowStockBanner', 'expiryBanner', 'outStockBanner'].forEach(id => {
    const banner = document.getElementById(id);
    if (banner) banner.hidden = true;
  });
  layoutBanners();
  order = [];
  pendingGCash = null;
  if (typeof clearUndo === 'function') clearUndo();
  ['posScreen','dashScreen','mgmtScreen','todayScreen','wasteScreen'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.remove('active');
  });
  document.getElementById('loginScreen').classList.add('active');
  ['wrMatches', 'wrHistory'].forEach(id => document.getElementById(id)?.replaceChildren());
  if (document.getElementById('wrOrderCard')) document.getElementById('wrOrderCard').hidden = true;
  document.getElementById('username').value = '';
  document.getElementById('password').value = '';
  const lb = document.getElementById('loginBtn'); if (lb) { lb.disabled = false; lb.textContent = 'Sign In'; }
  const le = document.getElementById('loginError'); if (le) le.hidden = true;
  if (notice) showLoginNotice(notice);
  else toast('Logged out', 'info');
}

function enterApp() {
  document.getElementById('loginScreen').classList.remove('active');
  document.getElementById('posScreen').classList.add('active');
  const roleLabel = { owner: 'Owner', co_owner: 'Co-owner', staff: 'Staff' };
  document.getElementById('displayRole').textContent = roleLabel[session.role] || session.role;
  document.querySelectorAll('[data-dashboard-btn]').forEach(button => { button.hidden = !canManage(); });
  // Manage is available to all roles (staff = restock only)
  renderCategories();
  renderProducts();
  renderOrder();
  checkLowStockNotify();
}

// ---------- MENU DATA ----------
// Categories and menu come from menu-seed.js (built from the shop's recipe list). After the first run they are saved
// and edited in Manage → Products (stock-menu.js), so these are only the starting values.
const CATEGORIES = JSON.parse(JSON.stringify(CATALOG_SEED.categories));

const CAT_META = {
  classic: ['🧋', 150], creamcheese: ['🧀', 45], creampuff: ['☁️', 205], cheesecake: ['🍰', 330],
  house: ['🍯', 35], salty: ['🧂', 190], fruitea: ['🍓', 355], summer: ['🍹', 20],
  frappe: ['🥤', 280], coldbrew: ['☕', 25], latte: ['🥛', 60], dirty: ['🤎', 20],
  snacks: ['🍟', 40], rice: ['🍚', 95], sinkers: ['🫧', 215], meiji: ['🍫', 15]
};
function catMeta(id) { return CAT_META[id] || ['🍵', 150]; }

const MENU = JSON.parse(JSON.stringify(CATALOG_SEED.menu));

// Recipes are saved per product in the catalog (see stock-menu.js)

// Inventory
let inventory = JSON.parse(localStorage.getItem('at_inventory') || 'null') ||
  Object.fromEntries(Object.entries(INGREDIENT_SEED).map(([n, x]) => [n, x.start]));   // demo starting stock — set real counts with Restock
const MIN_STOCK = 20;   // default low-stock level for a new item; each ingredient has its own level (Inventory → Edit)

function saveInventory() {
  localStorage.setItem('at_inventory', JSON.stringify(inventory));
  if (typeof pushInventoryToServer === 'function') pushInventoryToServer();
  if (typeof renderProducts === 'function' && document.getElementById('productGrid')) renderProducts();   // keep out-of-stock marks current
}

// ---------- STATE ----------
let currentCat = 'classic';
let order = [];
let pending = null;
let salesChart = null;

// ---------- CLOCK ----------
function tick() {
  const t = new Date().toLocaleString('en-PH', {
    weekday: 'short', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit'
  });
  document.getElementById('clock').textContent = t;
  const c2 = document.getElementById('clock2');
  if (c2) c2.textContent = t;
}
setInterval(tick, 1000);
tick();

// ---------- CATEGORIES & PRODUCTS ----------
function renderCategories() {
  const nav = document.getElementById('catNav');
  nav.innerHTML = CATEGORIES.map(c =>
    `<button class="cat-btn ${c.id === currentCat ? 'active' : ''}" data-id="${c.id}" aria-pressed="${c.id === currentCat}">
      <span class="cat-emoji" aria-hidden="true">${catMeta(c.id)[0]}</span><span class="cat-label">${c.label}</span></button>`
  ).join('');
  nav.querySelectorAll('.cat-btn').forEach(btn => {
    btn.onclick = () => {
      currentCat = btn.dataset.id;
      renderCategories();
      renderProducts();
      const grid = document.getElementById('productGrid');
      if (grid) grid.scrollTop = 0;
    };
  });
  const active = nav.querySelector('.cat-btn.active');
  if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest', inline: 'center' });
}


const DRINK_CATS = new Set(['classic','creamcheese','creampuff','cheesecake','house','salty','fruitea','summer','frappe','coldbrew','latte','dirty','meiji']);
const SUGAR_LEVELS = [
  { id: '0', label: 'No Sugar' },
  { id: '25', label: '25%' },
  { id: '50', label: '50%' },
  { id: '75', label: '75%' },
  { id: '100', label: '100%' }
];

function productNeedsSugar(product) {
  // Find category of product
  for (const [cat, items] of Object.entries(MENU)) {
    if (items.some(x => x.id === product.id)) return DRINK_CATS.has(cat);
  }
  return false;
}

function selectProduct(id) {
  const p = Object.values(MENU).flat().find(x => x.id === id);
  if (!p) return;
  const why = unavailableReason(p);
  if (why) { toast(p.name + ' — ' + why, 'err'); return; }
  const sizes = Object.keys(p.prices);
  const needsSugar = productNeedsSugar(p);

  if (sizes.length === 1 && !needsSugar) {
    addItem(p, sizes[0], p.prices[sizes[0]], null);
    return;
  }

  if (sizes.length === 1 && needsSugar) {
    pending = { product: p, size: sizes[0], price: p.prices[sizes[0]] };
    document.getElementById('sugarTitle').textContent = p.name + ' · Sugar';
    renderSugarGrid('sugarGridSolo', (sugar) => {
      addItem(pending.product, pending.size, pending.price, sugar);
      closeAllModals();
      pending = null;
    });
    document.getElementById('sugarModal').classList.add('show');
    return;
  }

  // Multi-size (± sugar)
  pending = { product: p };
  document.getElementById('sizeTitle').textContent = p.name;
  document.getElementById('sizeGrid').innerHTML = sizes.map(s =>
    { const sh = shortagesFor(orderLines([{ id: p.id, qty: 1, size: s }]));   // a size can be out even when a smaller one is not
      return `<button class="size-btn${sh.length ? ' oos' : ''}" data-size="${s}"${sh.length ? ' disabled title="' + shortageText(sh).replace(/"/g, '') + '"' : ''}><span class="sz">${sizeLabel(s)}</span><span class="sz-price">${sh.length ? 'Out: ' + sh[0].ing : '₱' + p.prices[s]}</span></button>`; }
  ).join('');
  const sugarSec = document.getElementById('sugarSection');
  if (needsSugar) {
    sugarSec.hidden = false;
    let chosenSugar = '100';
    renderSugarGrid('sugarGrid', (sugar) => { chosenSugar = sugar; }, chosenSugar);
    document.querySelectorAll('#sizeGrid .size-btn').forEach(b => {
      b.onclick = () => {
        const sugar = document.querySelector('#sugarGrid .sugar-btn.selected')?.dataset.sugar || '100';
        addItem(p, b.dataset.size, p.prices[b.dataset.size], sugar);
        closeAllModals();
        pending = null;
      };
    });
  } else {
    sugarSec.hidden = true;
    document.querySelectorAll('#sizeGrid .size-btn').forEach(b => {
      b.onclick = () => {
        addItem(p, b.dataset.size, p.prices[b.dataset.size], null);
        closeAllModals();
        pending = null;
      };
    });
  }
  document.getElementById('sizeModal').classList.add('show');
}

function renderSugarGrid(containerId, onPick, preselect) {
  const grid = document.getElementById(containerId);
  if (!grid) return;
  const pre = preselect || '100';
  grid.innerHTML = SUGAR_LEVELS.map(s =>
    `<button type="button" class="sugar-btn${s.id === pre ? ' selected' : ''}" data-sugar="${s.id}">${s.label}</button>`
  ).join('');
  grid.querySelectorAll('.sugar-btn').forEach(btn => {
    btn.onclick = () => {
      grid.querySelectorAll('.sugar-btn').forEach(x => x.classList.remove('selected'));
      btn.classList.add('selected');
      if (onPick && containerId === 'sugarGridSolo') onPick(btn.dataset.sugar);
    };
  });
}

function addItem(product, size, price, sugar, opts) {
  // products with a choice (rice, dip, side…) ask for it first
  if (product.options && product.options.length && !opts) { openOptionPicker(product, size, price, sugar); return; }
  opts = opts || null;
  const short = shortagesFor(orderLines([{ id: product.id, qty: 1, size, opts }]));
  if (short.length) { toast(shortageText(short), 'err'); return; }
  const sugarKey = sugar == null ? '' : String(sugar);
  const optKey = opts ? JSON.stringify(opts) : '';
  const found = order.find(i => i.id === product.id && i.size === size && (i.sugar || '') === sugarKey && (i.opts ? JSON.stringify(i.opts) : '') === optKey);
  if (found) found.qty++;
  else order.push({
    id: product.id,
    name: product.name,
    size,
    price,
    qty: 1,
    sugar: sugarKey || null,
    sugarLabel: sugarKey === '0' ? 'No Sugar' : (sugarKey ? sugarKey + '%' : null),
    opts,
    optLabel: opts ? Object.values(opts).join(', ') : null
  });
  renderOrder();
}

// ---------- ORDER ----------
function renderOrder() {
  const body = document.getElementById('orderList');
  const count = order.reduce((n, i) => n + i.qty, 0);
  if (!order.length) {
    body.innerHTML = '<div class="empty-state"><span class="empty-ico">🧋</span><strong>No items yet</strong>Tap a product to start an order</div>';
  } else {
    body.innerHTML = order.map((i, idx) => `
      <div class="line">
        <div class="line-top">
          <div class="line-info">
            <div class="line-name">${i.name}</div>
            <div class="line-size">${sizeLabel(i.size)}${i.optLabel ? ' · ' + i.optLabel : ''}${i.sugarLabel ? ' · ' + i.sugarLabel + ' sugar' : ''} · ₱${Number(i.price).toFixed(2)} each</div>
          </div>
          <div class="line-amt">₱${(i.price * i.qty).toFixed(2)}</div>
        </div>
        <div class="line-bottom">
          <div class="stepper">
            <button type="button" aria-label="Decrease quantity" onclick="changeQty(${idx}, -1)"><svg class="ic"><use href="#i-minus"/></svg></button>
            <span class="q">${i.qty}</span>
            <button type="button" aria-label="Increase quantity" onclick="changeQty(${idx}, 1)"><svg class="ic"><use href="#i-plus"/></svg></button>
          </div>
          <button type="button" class="line-del" aria-label="Remove ${i.name}" onclick="removeLine(${idx})"><svg class="ic"><use href="#i-trash"/></svg></button>
        </div>
      </div>`).join('');
    body.scrollTop = body.scrollHeight;
  }
  const sub = order.reduce((s, i) => s + i.price * i.qty, 0);
  const money = `₱${sub.toFixed(2)}`;
  document.getElementById('subtotal').textContent = money;
  document.getElementById('grandTotal').textContent = money;
  const mini = document.getElementById('miniTotal'); if (mini) mini.textContent = money;
  const pill = document.getElementById('orderCount');
  if (pill) { pill.textContent = count; pill.classList.toggle('zero', !count); }
  ['payCash', 'payGcash', 'btnVoid', 'btnReceipt', 'btnClear'].forEach(id => {
    const b = document.getElementById(id); if (b) b.disabled = !order.length;
  });
}

function changeQty(idx, delta) {
  const it = order[idx]; if (!it) return;
  if (delta > 0) { const short = shortagesFor(orderLines([{ id: it.id, qty: delta, size: it.size, opts: it.opts }])); if (short.length) { toast(shortageText(short), 'err'); return; } }
  it.qty += delta;
  if (it.qty <= 0) order.splice(idx, 1);
  renderOrder();
}
function removeLine(idx) {
  const it = order[idx]; if (!it) return;
  const removed = order.splice(idx, 1)[0];
  renderOrder();
  toast(removed.name + ' removed', 'info', { label: 'Undo', action: () => { order.splice(idx, 0, removed); renderOrder(); } });
}

// Mobile / tablet-portrait: the order ticket is a bottom sheet
function onTicketHeadClick(e) {
  if (e.target.closest('button')) return;
  if (window.matchMedia('(max-width: 820px)').matches) document.getElementById('ticket').classList.toggle('open');
}

function clearOrder() {
  if (!order.length) return;
  const backup = order;
  order = [];
  renderOrder();
  toast('Order cleared', 'info', { label: 'Undo', action: () => { order = backup.concat(order); renderOrder(); } });
}


// ---------- PAYMENT + INVENTORY RULES ----------
function logStockChange(ingredient, change, reason, notes, extra) {
  const log = makeStockLog(ingredient, change, reason, notes, inventory[ingredient], extra);
  stockLogs = [log, ...stockLogs].slice(0, 500);
  stockLogsPending.add(String(log.id));
  stockLogsChanged();
}

function makeStockLog(ingredient, change, reason, notes, after, extra = {}) {
  return {
    id: Date.now() + Math.random(),
    ingredient,
    change: +Number(change).toFixed(2),
    balance: after != null ? +Number(after).toFixed(2) : null,
    reason,
    notes: notes || '',
    expiry: extra.expiry || null,
    photo: extra.photo || null,
    wasted: extra.wasted ? +Number(extra.wasted).toFixed(2) : undefined,   // v13: returned item thrown away (already deducted by the sale)
    user: (session && (session.username || session.name)) || 'system',
    time: new Date().toISOString()
  };
}


function completeSale(method, extra) {
  if (!checkExpiry()) return;
  extra = extra || {};
  const _short = shortagesFor(orderLines());   // stock may have changed since the items were added
  if (_short.length) { pendingGCash = null; closeAllModals(); toast(shortageText(_short) + '. Sale not completed.', 'err'); return; }
  const total = order.reduce((s, i) => s + i.price * i.qty, 0);
  const used = ingredientsNeeded(orderLines());   // exact amounts, so a void/undo puts back what was really taken
  deductInventory(order);

  const roleLabel = { owner: 'Owner', co_owner: 'Co-owner', staff: 'Staff' }[session.role] || session.role;
  const sale = {
    id: nextSaleId(),
    order_no: nextOrderNumber(), // unique, never repeated
    transaction_no: (method === 'GCash' && extra.ref) ? extra.ref : ('AT' + Date.now()),
    items: JSON.parse(JSON.stringify(order)),
    total,
    method,
    payment_ref: extra.ref || null,
    payment_photo: extra.photo || null,
    tendered: extra.tendered != null ? extra.tendered : null,
    change: extra.change != null ? extra.change : null,
    tin: nextUniqueTin(), // unique per sale — never repeated
    user: session.username,
    name: session.name,
    roleLabel: roleLabel,
    used,
    time: new Date().toISOString()
  };
  const all = getSalesList();
  all.push(sale);
  setSalesList(all);
  const sync = pushSaleToServer(sale);
  if (sharedMode) {
    saleWrites.set(sale.id, sync);
    sync.finally(() => saleWrites.delete(sale.id));
  }

  // Close payment modals only — do NOT close receipt
  ['cashModal', 'gcashModal', 'sizeModal'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.remove('show');
  });

  order = [];
  renderOrder();
  toast('Sale completed · ' + sale.order_no + ' · ' + method + ' · ₱' + total.toFixed(2), 'ok', isOwner() ? { label: 'Undo sale', action: () => voidSale(sale.id, { reopen: true }) } : undefined);
  checkLowStockNotify();

  // Always show dual receipt right after payment
  showReceipt(sale);
}

function takePayment(method) {
  if (!order.length) {
    toast('Add items first', 'err');
    return;
  }
  if (!orderStockOk()) return;
  if (method === 'GCash') {
    openGCash();
    return;
  }
  openCashCalculator();
}

function openCashCalculator() {
  const total = order.reduce((s, i) => s + i.price * i.qty, 0);
  document.getElementById('cashDue').textContent = '₱' + total.toFixed(2);
  document.getElementById('cashTendered').value = '';
  document.getElementById('cashChange').textContent = '₱0.00';
  document.getElementById('cashChange').className = '';
  document.getElementById('cashError').hidden = true;
  document.getElementById('cashModal').classList.add('show');
  bindCashNumpad(total);
}

function bindCashNumpad(due) {
  const input = document.getElementById('cashTendered');
  const changeEl = document.getElementById('cashChange');
  const pad = document.getElementById('cashNumpad');
  const err = document.getElementById('cashError');
  const quick = document.getElementById('cashQuick');
  if (quick) quick.onclick = (e) => {
    const b = e.target.closest('button[data-bill]'); if (!b) return;
    input.value = parseFloat(b.dataset.bill).toFixed(2);
    if (err) { err.hidden = true; err.className = 'error-msg'; err.style.color = ''; err.style.background = ''; }
    updateChange();
  };

  function updateChange() {
    const tendered = parseFloat(input.value) || 0;
    const change = tendered - due;
    if (tendered <= 0) {
      changeEl.textContent = '₱0.00';
      changeEl.className = '';
    } else if (change < 0) {
      changeEl.textContent = 'Short ₱' + Math.abs(change).toFixed(2);
      changeEl.className = 'short';
    } else {
      changeEl.textContent = '₱' + change.toFixed(2);
      changeEl.className = '';
    }
  }

  pad.onclick = (e) => {
    const btn = e.target.closest('button[data-k]');
    if (!btn) return;
    const k = btn.dataset.k;
    let v = input.value || '';
    if (k === 'eq') {
      // Record the amount customer gave — lock display & show change
      if (!v || parseFloat(v) <= 0) {
        if (err) {
          err.textContent = 'Enter the amount the customer gave first.';
          err.hidden = false;
        }
        return;
      }
      const tendered = parseFloat(v);
      input.value = tendered.toFixed(2);
      updateChange();
      if (err) {
        if (tendered < due) {
          err.textContent = 'Recorded ₱' + tendered.toFixed(2) + ' — still short of amount due.';
          err.hidden = false;
        } else {
          err.textContent = 'Recorded ₱' + tendered.toFixed(2) + ' · Change ₱' + (tendered - due).toFixed(2);
          err.hidden = false;
          err.className = 'error-msg';
          err.style.color = 'var(--cash)';
          err.style.background = 'var(--success-soft)';
        }
      }
      return;
    }
    if (err) {
      err.hidden = true;
      err.style.color = '';
      err.style.background = '';
      err.className = 'error-msg';
    }
    if (k === 'clear') v = '';
    else if (k === 'back') v = v.slice(0, -1);
    else if (k === 'exact') v = due.toFixed(2);
    else if (k === '.') {
      if (!v.includes('.')) v = (v || '0') + '.';
    } else if (k === '00') {
      if (v.includes('.')) {
        const parts = v.split('.');
        if (parts[1].length >= 2) return;
        v = v + '00';
        if (v.split('.')[1].length > 2) v = parts[0] + '.' + (parts[1] + '00').slice(0, 2);
      } else v = v + '00';
    } else {
      if (v.includes('.')) {
        const parts = v.split('.');
        if (parts[1].length >= 2) return;
      }
      v = v + k;
    }
    if (v && !v.startsWith('0.') && /^0+[1-9]/.test(v)) v = v.replace(/^0+/, '');
    input.value = v;
    updateChange();
  };
}

function confirmCashPayment() {
  const due = order.reduce((s, i) => s + i.price * i.qty, 0);
  const tendered = parseFloat(document.getElementById('cashTendered').value) || 0;
  const err = document.getElementById('cashError');
  if (tendered < due) {
    err.textContent = 'Customer cash is less than the amount due.';
    err.hidden = false;
    return;
  }
  err.hidden = true;
  const change = tendered - due;
  completeSale('Cash', { tendered, change });
}



function cancelGCash() {
  pendingGCash = null;
  closeAllModals();
  toast('GCash payment cancelled', 'info');
}

// ---------- RECEIPT ----------
function buildCustomerReceipt(sale) {
  const d = new Date(sale.time);
  let t = '';
  t += '      ANNETEA BREWTRACK\n';
  t += '  Sitio Trangka, Pinagsibaan\n';
  t += '     Rosario, Batangas\n';
  t += '  TIN: ' + (sale.tin || '—') + '\n';
  t += '--------------------------------\n';
  t += 'CUSTOMER RECEIPT\n';
  t += d.toLocaleString('en-PH') + '\n';
  t += 'Order No: ' + (sale.order_no || sale.id) + '\n';
  t += 'Cashier: ' + (sale.roleLabel || sale.name || sale.user) + '\n';
  t += '--------------------------------\n';
  (sale.items || []).forEach(i => {
    const sug = i.sugarLabel ? ' ' + i.sugarLabel : '';
    const line = i.qty + 'x ' + i.name + ' (' + sizeLabel(i.size) + sug + (i.optLabel ? ', ' + i.optLabel : '') + ')';
    const amt = '₱' + (i.price * i.qty).toFixed(2);
    t += line.substring(0, 24).padEnd(24) + amt.padStart(8) + '\n';
  });
  t += '--------------------------------\n';
  t += 'TOTAL'.padEnd(22) + ('₱' + Number(sale.total).toFixed(2)).padStart(10) + '\n';
  t += 'Payment: ' + sale.method + '\n';
  if (sale.payment_ref) t += 'GCash Ref: ' + sale.payment_ref + '\n';
  if (sale.tendered != null) t += 'Cash: ₱' + Number(sale.tendered).toFixed(2) + '\n';
  if (sale.change != null) t += 'Change: ₱' + Number(sale.change).toFixed(2) + '\n';
  t += '--------------------------------\n';
  t += '   Thank you! Come again.\n';
  t += '     annetea · 2026\n';
  return t;
}

function buildKitchenReceipt(sale) {
  const d = new Date(sale.time);
  let t = '';
  t += '   *** STAFF / CHEF COPY ***\n';
  t += '      ANNETEA BREWTRACK\n';
  t += '--------------------------------\n';
  t += 'Order No: ' + (sale.order_no || sale.id) + '\n';
  t += 'TIN: ' + (sale.tin || '—') + '\n';
  t += d.toLocaleString('en-PH') + '\n';
  t += 'Cashier: ' + (sale.roleLabel || sale.user) + '\n';
  t += '--------------------------------\n';
  t += 'PREPARE:\n';
  (sale.items || []).forEach(i => {
    const sug = i.sugarLabel ? ' · ' + i.sugarLabel : '';
    t += ' ' + i.qty + 'x ' + i.name + '\n';
    t += '    Size: ' + sizeLabel(i.size) + sug + '\n';
    if (i.optLabel) t += '    With: ' + i.optLabel + '\n';
  });
  t += '--------------------------------\n';
  t += 'Items: ' + (sale.items || []).reduce((s,i)=>s+i.qty,0) + '\n';
  t += '*** NOT A CUSTOMER RECEIPT ***\n';
  return t;
}

function showReceipt(sale) {
  window._lastSaleReceipt = sale;
  const paper = document.getElementById('receiptPaper');
  const kit = document.getElementById('receiptPaperKitchen');
  paper.textContent = buildCustomerReceipt(sale);
  if (kit) {
    kit.textContent = buildKitchenReceipt(sale);
    kit.hidden = true;
  }
  paper.hidden = false;
  document.querySelectorAll('.receipt-tab').forEach(t => {
    t.classList.toggle('active', t.dataset.rcpt === 'customer');
  });
  document.getElementById('receiptModal').classList.add('show');
}

function switchReceiptTab(which, btn) {
  document.querySelectorAll('.receipt-tab').forEach(t => t.classList.remove('active'));
  if (btn) btn.classList.add('active');
  const paper = document.getElementById('receiptPaper');
  const kit = document.getElementById('receiptPaperKitchen');
  if (which === 'kitchen') {
    paper.hidden = true;
    if (kit) kit.hidden = false;
  } else {
    paper.hidden = false;
    if (kit) kit.hidden = true;
  }
}

function printBothReceipts() {
  const sale = window._lastSaleReceipt;
  if (!sale) { window.print(); return; }
  const paper = document.getElementById('receiptPaper');
  const kit = document.getElementById('receiptPaperKitchen');
  const original = paper.textContent;
  paper.hidden = false;
  if (kit) kit.hidden = true;
  paper.textContent = buildCustomerReceipt(sale) + '\n\n' + buildKitchenReceipt(sale);
  window.print();
  paper.textContent = original;
}

function previewReceipt() {
  if (!order.length) {
    toast('No open order', 'err');
    return;
  }
  const total = order.reduce((s, i) => s + i.price * i.qty, 0);
  showReceipt({
    id: 'PREVIEW',
    items: order,
    total,
    method: '—',
    name: session.name,
    time: new Date().toISOString()
  });
}

// ---------- INVENTORY MODAL ----------
function getIngredientExpiryMap() {
  try { return JSON.parse(localStorage.getItem('at_ingredient_expiry') || '{}'); }
  catch (e) { return {}; }
}
function setIngredientExpiry(name, dateStr) {
  const map = getIngredientExpiryMap();
  if (dateStr) map[name] = dateStr;
  else delete map[name];
  localStorage.setItem('at_ingredient_expiry', JSON.stringify(map));
}






function goToLowStock(e) {
  if (e) e.preventDefault();
  // Ensure we are on a screen where inventory is usable
  const mgmt = document.getElementById('mgmtScreen');
  const dash = document.getElementById('dashScreen');
  if (mgmt && mgmt.classList.contains('active')) {
    // stay on mgmt but open inventory modal for the problem items
  }
  openInventory({ focusLow: true });
  // Also offer restock path for owners
  if (session && (session.role === 'owner' || session.role === 'co_owner')) {
    toast('Low items highlighted — use Manage → Restock to add/remove stock', 'info');
  }
}

// ---------- REPORTS (quick) ----------
function openReports() {
  openTodayPage();
}

// ---------- OWNER DASHBOARD ----------
function openDashboard() {
  if (!canManage()) return;
  document.getElementById('posScreen').classList.remove('active');
  document.getElementById('todayScreen')?.classList.remove('active');
  document.getElementById('mgmtScreen').classList.remove('active');
  document.getElementById('dashScreen').classList.add('active');
  buildDashboard();
}

function backToPOS() {
  document.getElementById('dashScreen').classList.remove('active');
  document.getElementById('posScreen').classList.add('active');
}

function buildDashboard() {
  const sales = JSON.parse(localStorage.getItem('at_sales') || '[]');
  const todayStr = new Date().toDateString();
  const todays = sales.filter(s => new Date(s.time).toDateString() === todayStr);
  const revenue = todays.reduce((s, x) => s + x.total, 0);
  const count = todays.length;
  const avg = count ? revenue / count : 0;
  const lowCount = lowStockItems().length;

  document.getElementById('kpiRevenue').textContent = '₱' + revenue.toLocaleString('en-PH', { maximumFractionDigits: 0 });
  document.getElementById('kpiCount').textContent = count;
  document.getElementById('kpiAvg').textContent = '₱' + avg.toFixed(0);
  document.getElementById('kpiLow').textContent = lowCount;

  // Best sellers
  const tally = {};
  todays.forEach(s => s.items.forEach(i => {
    tally[i.name] = (tally[i.name] || 0) + i.qty;
  }));
  const ranked = Object.entries(tally).sort((a, b) => b[1] - a[1]).slice(0, 6);
  document.getElementById('bestSellers').innerHTML = ranked.length
    ? ranked.map(([name, qty], i) =>
        `<div class="best-item"><div class="best-top"><span><span class="best-rank">${i + 1}</span>${escH(name)}</span><span class="best-qty">${qty} sold</span></div><div class="best-bar"><i style="width:${Math.max(6, Math.round(qty / ranked[0][1] * 100))}%"></i></div></div>`
      ).join('')
    : '<p style="color:var(--muted);font-size:0.9rem">No sales yet today</p>';

  // Recent
  const recent = sales.slice(-8).reverse();
  let table = '<table><thead><tr><th>Time</th><th>Order</th><th>TIN</th><th>Cashier</th><th>Method</th><th>Total</th></tr></thead><tbody>';
  recent.forEach(s => {
    const t = new Date(s.time).toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit' });
    table += `<tr><td>${t}</td><td>${escH(s.order_no || '—')}</td><td style="font-size:0.75rem;font-family:monospace">${escH(s.tin || '—')}</td><td>${escH(s.roleLabel || s.name || s.user || '—')}</td><td>${methodPill(s.method)}</td><td>₱${Number(s.total).toFixed(2)}</td></tr>`;
  });
  table += '</tbody></table>';
  document.getElementById('recentSales').innerHTML = recent.length ? table : '<div class="empty-block"><span class="empty-ico">🧾</span>No transactions yet</div>';

  // Chart – last 7 days
  const days = [];
  const vals = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const key = d.toDateString();
    days.push(d.toLocaleDateString('en-PH', { weekday: 'short', day: 'numeric' }));
    vals.push(sales.filter(s => new Date(s.time).toDateString() === key).reduce((sum, x) => sum + x.total, 0));
  }
  const ctx = document.getElementById('salesChart').getContext('2d');
  if (salesChart) salesChart.destroy();
  salesChart = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: days,
      datasets: [{
        label: 'Revenue (₱)',
        data: vals,
        backgroundColor: getComputedStyle(document.documentElement).getPropertyValue('--green-2').trim() || '#1b7a4a',
        borderRadius: 6,
        maxBarThickness: 36
      }]
    },
    options: {
      responsive: true,
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => ' ₱' + Number(c.parsed.y).toLocaleString('en-PH', { minimumFractionDigits: 2 }) } } },
      scales: {
        x: { ticks: { color: '#8b9bb4' }, grid: { display: false } },
        y: { beginAtZero: true, ticks: { color: getComputedStyle(document.documentElement).getPropertyValue('--muted').trim(), callback: v => '₱' + v.toLocaleString('en-PH') }, grid: { color: getComputedStyle(document.documentElement).getPropertyValue('--line').trim() } }
      }
    }
  });
}

// ---------- MODALS ----------
function closeAllModals() {
  document.querySelectorAll('.modal').forEach(m => m.classList.remove('show'));
}

// ---------- BOOT ----------
document.addEventListener('DOMContentLoaded', async () => {
  if (!loadSession()) return;
  const active = session;
  if ((await serverReady) !== session?.shared) {
    if (session === active) endSession('Sign in again to use this version.');
    return;
  }
  if (session.shared) await pullSharedState();
  if (session === active) enterApp();
});

// ============================================================
// MANAGEMENT MODULE (Owner / Co-owner)
// ============================================================

let stockLogs = JSON.parse(localStorage.getItem('at_stock_logs') || '[]');

// ---------- STOCK HISTORY SAVING ----------
// Each history entry is sent to the server right after it is written. Entries the server has not
// confirmed yet are remembered ("pending"), so a refresh from the server (every 15 s, or when the app
// is opened again) can never wipe a restock that was just saved. Undone entries are sent as "removed".
function lsGetJson(key, fallback) {
  try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return v == null ? fallback : v; } catch (e) { return fallback; }
}
let stockLogsPending = new Set(lsGetJson('at_stock_logs_pending', []).map(String));
let stockLogsRemoved = new Set(lsGetJson('at_stock_logs_removed', []).map(String));
let _stockPushTimer = null;

function saveStockLogsLocal() {
  try { localStorage.setItem('at_stock_logs', JSON.stringify(stockLogs)); }
  catch (e) {   // browser storage full (restock photos are big): keep this device's copy without photos; the server keeps them
    try { localStorage.setItem('at_stock_logs', JSON.stringify(stockLogs.map((l) => (l.photo ? Object.assign({}, l, { photo: null }) : l)))); } catch (e2) {}
  }
  try {
    localStorage.setItem('at_stock_logs_pending', JSON.stringify([...stockLogsPending]));
    localStorage.setItem('at_stock_logs_removed', JSON.stringify([...stockLogsRemoved]));
  } catch (e) {}
}
// Call after any change to stockLogs: saves on this device now and sends to the server a moment later
function stockLogsChanged() {
  saveStockLogsLocal();
  clearTimeout(_stockPushTimer);
  _stockPushTimer = setTimeout(() => { if (typeof pushInventoryToServer === 'function') pushInventoryToServer(); }, 300);
}
function removeStockLog(id) {
  const k = String(id);
  stockLogs = stockLogs.filter((l) => String(l.id) !== k);
  stockLogsPending.delete(k); stockLogsRemoved.add(k);
  stockLogsChanged();
}
// What is sent to the server, and what to forget once the server said OK
function stockLogPayload() {
  return { stock_logs: stockLogs, stock_logs_removed: [...stockLogsRemoved],
           _sent: new Set(stockLogs.map((l) => String(l.id))), _removed: [...stockLogsRemoved] };
}
function stockLogsSynced(p) {
  p._sent.forEach((k) => stockLogsPending.delete(k));
  p._removed.forEach((k) => stockLogsRemoved.delete(k));
  saveStockLogsLocal();
}
// Server list + this device's entries the server does not have yet (newest first)
function mergeServerStockLogs(serverLogs, serverRemoved) {
  const gone = new Set((serverRemoved || []).map(String));
  const onServer = new Set(serverLogs.map((l) => String(l.id)));
  stockLogsPending.forEach((k) => { if (onServer.has(k) || gone.has(k)) stockLogsPending.delete(k); });
  const localPhoto = {}; stockLogs.forEach((l) => { if (l.photo) localPhoto[String(l.id)] = l.photo; });
  const waiting = stockLogs.filter((l) => stockLogsPending.has(String(l.id)));
  const fromServer = serverLogs.filter((l) => !stockLogsRemoved.has(String(l.id)) && !gone.has(String(l.id)))
    .map((l) => (!l.photo && localPhoto[String(l.id)] ? Object.assign({}, l, { photo: localPhoto[String(l.id)] }) : l));
  stockLogs = waiting.concat(fromServer).sort((a, b) => String(b.time || '').localeCompare(String(a.time || ''))).slice(0, 500);
  saveStockLogsLocal();
  return waiting.length > 0 || stockLogsRemoved.size > 0;   // true: something still has to be sent
}

function openManagement() {
  if (!checkExpiry()) return;
  document.getElementById('posScreen').classList.remove('active');
  document.getElementById('dashScreen').classList.remove('active');
  document.getElementById('mgmtScreen').classList.add('active');
  const c3 = document.getElementById('clock3');
  if (c3) c3.textContent = document.getElementById('clock').textContent;

  document.querySelectorAll('.mgmt-tab').forEach(tab => {
    tab.hidden = !canOpenManagementTab(tab);
    tab.style.display = tab.hidden ? 'none' : '';
  });

  // Default tab: restock for staff, keep products for owner
  let defaultTab = document.querySelector('.mgmt-tab[data-tab="restock"]');
  if (canManage()) {
    defaultTab = document.querySelector('.mgmt-tab[data-tab="products"]') || defaultTab;
  }
  if (defaultTab) switchMgmtTab(defaultTab);
  fillRestockSelect();
  renderHistory();
  if (canManage()) {
    renderProductTable();
    renderRecipes();
  }
}


function canOpenManagementTab(tab) {
  if (!session) return false;
  if (tab.dataset.tab === 'accounts') return isOwner();
  return tab.dataset.ownerOnly !== '1' || canManage();
}

function switchMgmtTab(btn) {
  if (!canOpenManagementTab(btn)) return;
  document.querySelectorAll('.mgmt-tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.mgmt-panel').forEach(p => p.classList.remove('active'));
  btn.classList.add('active');
  const tab = btn.dataset.tab;
  document.getElementById('tab-' + tab).classList.add('active');
  if (tab === 'products') renderProductTable();
  if (tab === 'history') renderHistory();
  if (tab === 'recipes') renderRecipes();
  if (tab === 'restock') fillRestockSelect();
  if (tab === 'accounts') renderAccountsTable();
}


function daysUntilExpiry(dateStr) {
  if (!dateStr) return null;
  const exp = new Date(dateStr + 'T23:59:59');
  if (isNaN(exp.getTime())) return null;
  const now = new Date();
  return Math.ceil((exp - now) / (1000 * 60 * 60 * 24));
}



function editProduct(id) { showProductForm(id); }






// ----- History -----
function renderHistory() {
  const el = document.getElementById('historyTable');
  if (!el) return;

  const filterEl = document.getElementById('stockHistoryFilter');
  const reasonEl = document.getElementById('stockHistoryReason');
  const filter = (filterEl && filterEl.value || '').trim().toLowerCase();
  const reasonFilter = (reasonEl && reasonEl.value) || 'all';

  let logs = stockLogs.slice();
  if (reasonFilter === 'product_return') {   // v14: remakes + refunds of returned products (kept apart from spoiled stock)
    logs = logs.filter(l => l.reason === 'return_remake' || l.reason === 'return_refund' || (l.reason === 'waste' && l.wasted) || l.reason === 'return');
  } else if (reasonFilter === 'waste') {
    logs = logs.filter(l => l.reason === 'waste' && !l.wasted);
  } else if (reasonFilter !== 'all') {
    logs = logs.filter(l => l.reason === reasonFilter);
  }
  if (filter) {
    logs = logs.filter(l => {
      const blob = [l.ingredient, l.reason, l.user, l.notes, String(l.change)].join(' ').toLowerCase();
      return blob.includes(filter);
    });
  }

  if (!logs.length) {
    el.innerHTML = '<div class="empty-block"><span class="empty-ico">📦</span>No inventory changes recorded yet</div>';
    return;
  }

  let html = `<table><thead><tr>
    <th>When</th><th>Item</th><th>Change</th><th>Balance</th><th>Reason</th>
    <th>Exp. date</th><th>Notes</th><th>Photo</th><th>By</th>
  </tr></thead><tbody>`;
  logs.slice(0, 100).forEach(l => {
    const t = new Date(l.time).toLocaleString('en-PH', { month:'short', day:'numeric', hour:'2-digit', minute:'2-digit' });
    const sign = l.change > 0 ? '+' : '';
    const bal = l.balance != null ? l.balance : '—';
    const reasonLabel = ({
      sale: 'Sale',
      restock: 'Restock',
      adjustment: 'Adjustment',
      waste: l.wasted ? 'Refunded product (v13)' : 'Waste (spoiled)',
      void: 'Sale voided',
      return: 'Returned (back to stock)',
      return_remake: 'Remake (Waste/Return)',
      return_refund: 'Refund (Waste/Return)'
    })[l.reason] || l.reason;
    // expiry may be on field or parsed from notes
    let exp = l.expiry || '—';
    if (!l.expiry && l.notes && /Exp:\s*([\d-]+)/i.test(l.notes)) {
      exp = l.notes.match(/Exp:\s*([\d-]+)/i)[1];
    }
    const notesClean = (l.notes || '')
      .replace(/\s*·\s*Exp:\s*[\d-]+/gi, '')
      .replace(/\s*·\s*\[photo attached\]/gi, '')
      .trim() || '—';
    const photoCell = l.photo
      ? `<img class="hist-thumb" src="${escH(l.photo)}" alt="proof" title="Click to view" onclick="openPhotoLightbox(this.src)" />`
      : '—';
    html += `<tr>
      <td>${t}</td>
      <td>${escH(l.ingredient)}</td>
      <td style="color:${l.change > 0 ? '#7dcea0' : '#ff8a8a'};font-weight:600">${l.wasted ? '<span title="Already deducted when the product was sold">0 (used ' + escH(l.wasted) + ')</span>' : sign + escH(l.change)}</td>
      <td>${escH(bal)}</td>
      <td>${escH(reasonLabel)}</td>
      <td style="font-size:0.8rem">${escH(exp)}</td>
      <td style="font-size:0.8rem;max-width:140px">${escH(notesClean)}</td>
      <td>${photoCell}</td>
      <td>${escH(l.user)}</td>
    </tr>`;
  });
  html += '</tbody></table>';
  el.innerHTML = html;
}


// Make sure clock3 updates
const _origTick = tick;
tick = function() {
  _origTick();
  const c3 = document.getElementById('clock3');
  if (c3) c3.textContent = document.getElementById('clock').textContent;
};

// ---------- THEME (Light / Dark) ----------
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('at_theme', theme);
  document.querySelectorAll('.theme-btn').forEach(b => b.setAttribute('aria-pressed', theme === 'dark'));
  const dash = document.getElementById('dashScreen');
  if (dash && dash.classList.contains('active') && typeof buildDashboard === 'function') buildDashboard();
}
function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme') || 'dark';
  applyTheme(cur === 'dark' ? 'light' : 'dark');
}
(function initTheme() {
  const saved = localStorage.getItem('at_theme') || 'dark';
  applyTheme(saved);
})();


// ---------- FORGOT PASSWORD (Gmail verification) ----------
let resetUser = null; // username that a code was requested for

function isValidGmail(email) {
  email = (email || '').trim().toLowerCase();
  // Accept any email ending in gmail.com for this school project
  return /^[a-z0-9._%+-]+@gmail\.com$/.test(email);
}

function openForgotPassword() {
  resetUser = null;
  document.getElementById('forgotUser').value = '';
  document.getElementById('forgotCode').value = '';
  document.getElementById('forgotNew').value = '';
  document.getElementById('forgotConfirm').value = '';
  document.getElementById('forgotError').hidden = true;
  document.getElementById('forgotError2').hidden = true;
  document.getElementById('forgotStep1').hidden = false;
  document.getElementById('forgotStep2').hidden = true;
  document.getElementById('forgotModal').classList.add('show');
  checkEmailSetup();
  return false;
}

// Warn before the user tries, when this copy cannot email codes yet
async function checkEmailSetup() {
  const w = document.getElementById('forgotSetupWarn'); if (!w) return;
  w.hidden = true;
  if (!API_BASE) { w.textContent = 'Email codes need the server: start server.py and open the site through it (not by double-clicking index.html).'; w.hidden = false; return; }
  try {
    const r = await fetch(API_BASE + '/api/forgot/status', { cache: 'no-store' });
    const d = await r.json();
    if (!d.email_ready) { w.textContent = 'Email is not set up on the server yet. The owner must fill in SMTP_USER and SMTP_PASS in the .env file (see README).'; w.hidden = false; }
  } catch (e) { w.textContent = 'Cannot reach the server. Make sure server.py is running.'; w.hidden = false; }
}

// The 6-digit code is generated and emailed by the SERVER to the email registered on the account.
// It is never shown on screen.
async function sendResetCode() {
  const err = document.getElementById('forgotError');
  const btn = document.getElementById('forgotSendBtn');
  err.hidden = true;
  const user = document.getElementById('forgotUser').value.trim().toLowerCase();   // username OR registered Gmail
  const fail = (m) => { err.textContent = m; err.hidden = false; };
  if (!user) return fail('Enter your username or your Gmail address.');
  if (user.includes('@') && !isValidGmail(user)) return fail('Type the full Gmail address saved on your account (name@gmail.com), or your username.');
  if (!API_BASE) return fail('Email codes need the server. Start server.py and open the site through it (see README), not by double-clicking index.html.');
  btn.disabled = true;
  try {
    const res = await fetch(API_BASE + '/api/forgot/request', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user })
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 503) return fail('The server cannot send email yet. Ask the owner to set up the email (SMTP) settings — see README.');
    if (!res.ok) return fail(data.error || 'Could not send the code. Try again.');
    resetUser = user;
    document.getElementById('forgotStep1').hidden = true;
    document.getElementById('forgotStep2').hidden = false;
    document.getElementById('forgotError2').hidden = true;
    document.getElementById('forgotCodeHint').textContent =
      (user.includes('@')
        ? 'If “' + user + '” is the Gmail saved on an account, a 6-digit code was just sent to it (the email also shows the username). '
        : 'If “' + user + '” has a registered Gmail address, a 6-digit code was just sent to it. ') + 'Check your inbox (and spam). The code is valid for 10 minutes.';
    toast('Check your registered email for the code', 'ok');
  } catch (e) {
    fail('Cannot reach the server. Make sure server.py is running.');
  } finally {
    btn.disabled = false;
  }
}

async function submitForgotPassword() {
  const err = document.getElementById('forgotError2');
  err.hidden = true;
  const fail = (m) => { err.textContent = m; err.hidden = false; };
  if (!resetUser) return fail('Go back and request a new code.');
  const code = (document.getElementById('forgotCode').value || '').trim();
  const p1 = document.getElementById('forgotNew').value;
  const p2 = document.getElementById('forgotConfirm').value;
  if (!/^\d{6}$/.test(code)) return fail('Enter the 6-digit code from your email.');
  if (!p1 || !p2) return fail('Fill in both password fields.');
  const pol = validatePasswordPolicy(p1);
  if (pol) return fail(pol);
  if (p1 !== p2) return fail('Passwords do not match.');
  try {
    const res = await fetch(API_BASE + '/api/forgot/confirm', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: resetUser, code, newHash: await sha256(p1) })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return fail(data.error || 'Could not reset the password.');
    resetUser = null;
    await pullSharedState();
    closeAllModals();
    toast('Password updated. Sign in with your new password.', 'ok');
  } catch (e) {
    fail('Cannot reach the server. Make sure server.py is running.');
  }
}

// ---------- ACCOUNT STORAGE (owner management) ----------
const OWNER_EMAIL = 'jescahernandez9@gmail.com';
function defaultAccounts() {
  return {
    owner:  { pass: 'f981d29e764c7051b2e6dfa7a11e5801e471cf532f76d348aeafde1e2eb9af2c', role: 'owner',  name: 'Owner', email: OWNER_EMAIL },
    coowner:{ pass: 'f981d29e764c7051b2e6dfa7a11e5801e471cf532f76d348aeafde1e2eb9af2c', role: 'co_owner', name: 'Co-owner', email: 'coowner.annetea@gmail.com' },
    staff:  { pass: 'f981d29e764c7051b2e6dfa7a11e5801e471cf532f76d348aeafde1e2eb9af2c', role: 'staff',  name: 'Staff', email: 'staff.annetea@gmail.com' }
  };
}

function loadAccounts() {
  if (sharedMode) return structuredClone(remoteAccounts);
  let accounts = null;
  try {
    const raw = localStorage.getItem('at_accounts');
    if (raw) accounts = JSON.parse(raw);
  } catch (e) { accounts = null; }

  if (!accounts || typeof accounts !== 'object') {
    accounts = defaultAccounts();
  }

  // Migrate old demo password hash (1234) → Annetea@1
  let changed = false;
  Object.keys(accounts).forEach(u => {
    if (accounts[u] && accounts[u].pass === '03ac674216f3e15c761ee1a5e255f067953623c8b388b4459e13f978d7c846f4') {
      accounts[u].pass = 'f981d29e764c7051b2e6dfa7a11e5801e471cf532f76d348aeafde1e2eb9af2c';
      changed = true;
    }
  });

  // v9: the owner account's Gmail moved from the old placeholder to the real one
  if (accounts.owner && (!accounts.owner.email || accounts.owner.email === 'owner.annetea@gmail.com')) {
    accounts.owner.email = OWNER_EMAIL;
    changed = true;
  }

  if (changed || !localStorage.getItem('at_accounts')) {
    localStorage.setItem('at_accounts', JSON.stringify(accounts));
  }

  Object.keys(USERS).forEach(k => delete USERS[k]);
  Object.assign(USERS, accounts);
  return accounts;
}

async function saveAccounts(accounts, user, extra = {}) {
  if (!checkExpiry() || (!isOwner() && session.username !== user)) return false;
  if (sharedMode) {
    const active = session;
    const account = accounts[user];
    try {
      const result = await sharedWrite('/api/accounts/' + encodeURIComponent(user),
        { account, ...extra }, account ? 'POST' : 'DELETE');
      if (session !== active) return false;
      if (account) remoteAccounts[user] = result.account;
      else delete remoteAccounts[user];
      if (user === session.username) rememberFaceDevice(user, result.account);
      return true;
    } catch (error) {
      toast(error.message, 'err');
      return false;
    }
  }
  localStorage.setItem('at_accounts', JSON.stringify(accounts));
  Object.keys(USERS).forEach(k => delete USERS[k]);
  Object.assign(USERS, accounts);
  return true;
}

async function verifyPassword(hash) {
  if (!checkExpiry()) return false;
  if (!sharedMode) return loadAccounts()[session.username]?.pass === hash;
  try {
    await sharedWrite('/api/session/password', { passwordHash: hash });
    return true;
  } catch (error) { return false; }
}

// Load accounts on boot (before login)
loadAccounts();

function renderAccountsTable() {
  if (!isOwner()) return;
  const accounts = loadAccounts();
  const el = document.getElementById('accountsTable');
  if (!el) return;
  let html = `<table><thead><tr><th>Username</th><th>Role</th><th>Gmail</th><th>Identity</th><th>Face login</th><th>Actions</th></tr></thead><tbody>`;
  Object.entries(accounts).forEach(([user, info]) => {
    const roleLabel = { owner: 'Owner', co_owner: 'Co-owner', staff: 'Staff' }[info.role] || info.role;
    const canDelete = user !== 'owner' && user !== session.username;
    html += `<tr>
      <td>${escH(user)}</td>
      <td>${escH(roleLabel)}</td>
      <td style="font-size:0.8rem">${escH(info.email || '—')}</td>
      <td>${info.idVerified ? '<span class="pill-status ok" title="' + (info.verificationId || '') + '">✓ Verified</span>' : '<span class="pill-status">' + (info.idDeletedAt ? 'ID deleted' : 'Not verified') + '</span>'}</td>
      <td>${info.faceLogin ? '<span class="pill-status ok">On</span>' : '<span class="pill-status">Off</span>'}</td>
      <td>
        <button class="link-btn" onclick="showAccountForm('${escH(user)}')">Edit</button>
        ${info.idVerified && session.role === 'owner' ? `<button class="link-btn" onclick="ownerDeleteId('${escH(user)}')">Delete ID</button>` : ''}
        ${!info.idVerified ? `<button class="link-btn" onclick="openIdentityVerification('${escH(user)}')">Verify ID</button>` : ''}
        ${canDelete ? `<button class="link-btn" onclick="deleteAccount('${escH(user)}')">Delete</button>` : ''}
      </td>
    </tr>`;
  });
  html += '</tbody></table>';
  el.innerHTML = html;
  if (typeof renderVerificationLog === 'function') renderVerificationLog();
}

function showAccountForm(editUser) {
  if (!isOwner()) return;
  document.getElementById('acctError').hidden = true;
  document.getElementById('accountModalTitle').textContent = editUser ? 'Edit Account' : 'Add Account';
  document.getElementById('acctEditUser').value = editUser || '';
  if (editUser) {
    const accounts = loadAccounts();
    const a = accounts[editUser];
    if (!a) return;
    document.getElementById('acctUsername').value = editUser;
    document.getElementById('acctUsername').disabled = true;
    document.getElementById('acctRole').value = a.role;
    document.getElementById('acctEmail').value = a.email || '';
    document.getElementById('acctPassword').value = '';
    document.getElementById('acctPassLabel').textContent = 'New password (leave blank to keep)';
    document.getElementById('acctPassword').required = false;
  } else {
    document.getElementById('acctUsername').value = '';
    document.getElementById('acctUsername').disabled = false;
    document.getElementById('acctRole').value = 'staff';
    document.getElementById('acctEmail').value = '';
    document.getElementById('acctPassword').value = '';
    document.getElementById('acctPassLabel').textContent = 'Password';
    document.getElementById('acctPassword').required = true;
  }
  document.getElementById('accountModal').classList.add('show');
}

async function saveAccount(event) {
  event.preventDefault();
  if (!isOwner()) return false;
  const active = session;
  const byId = id => document.getElementById(id);
  const error = byId('acctError');
  const fail = message => { error.textContent = message; error.hidden = false; return false; };
  error.hidden = true;
  const user = byId('acctEditUser').value;
  const role = byId('acctRole').value;
  const email = byId('acctEmail').value.trim().toLowerCase();
  const password = byId('acctPassword').value;
  const accounts = loadAccounts(), account = accounts[user];
  if (!account) return fail('Use Add Account to verify an ID and create a new account.');
  if (!['owner', 'co_owner', 'staff'].includes(role)) return fail('Choose a valid role.');
  if ((user === 'owner' || user === session.username) && role !== 'owner') return fail('This account must keep the Owner role.');
  if (email && !isValidGmail(email)) return fail('Gmail must end with @gmail.com.');
  if (password) {
    const policy = validatePasswordPolicy(password);
    if (policy) return fail(policy);
    account.pass = await sha256(password);
  }
  if (session !== active) return false;
  account.role = role;
  account.name = { owner: 'Owner', co_owner: 'Co-owner', staff: 'Staff' }[role];
  account.email = email || account.email || '';
  if (!await saveAccounts(accounts, user)) return fail('Could not save the account.');
  closeAllModals();
  renderAccountsTable();
  toast('Account saved', 'ok');
  return false;
}

async function deleteAccount(user) {
  if (!isOwner() || user === 'owner' || user === session.username) return;
  const accounts = loadAccounts(), removed = accounts[user];
  if (!removed || !confirm('Delete account "' + user + '"?')) return;
  delete accounts[user];
  if (!await saveAccounts(accounts, user)) return;
  renderAccountsTable();
  toast('Account deleted', 'ok', sharedMode ? undefined : { label: 'Undo', action: async () => {
    if (!isOwner()) return;
    const restored = loadAccounts();
    if (restored[user]) return;
    restored[user] = removed;
    if (await saveAccounts(restored, user)) renderAccountsTable();
  } });
}

// Hook accounts tab into switchMgmtTab
const _origSwitchMgmt = typeof switchMgmtTab === 'function' ? switchMgmtTab : null;
// Will patch switchMgmtTab via string replace below

// ---------- LOW STOCK NOTIFICATIONS ----------
let lowStockDismissed = false;

function updateStockButtons(lowCount, outCount) {
  document.querySelectorAll('[data-stock-btn]').forEach(btn => {
    let badge = btn.querySelector('.badge');
    btn.classList.toggle('stock-alert', lowCount > 0);
    btn.classList.toggle('stock-out', (outCount || 0) > 0);
    if (lowCount > 0) {
      if (!badge) { badge = document.createElement('span'); badge.className = 'badge'; btn.appendChild(badge); }
      badge.textContent = lowCount;
      btn.title = 'Inventory · ' + (outCount ? outCount + ' out of stock, ' : '') + (lowCount - (outCount || 0)) + ' low';
    } else {
      if (badge) badge.remove();
      btn.title = 'Inventory';
    }
  });
}




// ---------- SALES / PAYMENT HISTORY (all roles) ----------
function openSalesHistory() {
  renderSalesHistory();
  document.getElementById('salesHistoryModal').classList.add('show');
}

function methodPill(m) {
  return `<span class="pill ${String(m).toLowerCase() === 'gcash' ? 'gcash' : 'cash'}">${escH(m)}</span>`;
}

function renderSalesHistory() {
  const el = document.getElementById('salesHistoryTable');
  if (!el) return;
  const filter = (document.getElementById('salesHistoryFilter')?.value || '').trim().toLowerCase();
  let sales = getSalesList().slice().reverse();

  if (filter) {
    sales = sales.filter(s => {
      const blob = [
        s.method, s.payment_ref, s.transaction_no, s.user, s.name, s.roleLabel,
        String(s.total), new Date(s.time).toLocaleString('en-PH')
      ].join(' ').toLowerCase();
      return blob.includes(filter);
    });
  }

  if (!sales.length) {
    el.innerHTML = '<div class="empty-block"><span class="empty-ico">🧾</span>No payments yet</div>';
    return;
  }

  let html = `<table><thead><tr>
    <th>Time</th><th>Order</th><th>TIN</th><th>Method</th><th>Total</th><th>Ref / Cash given</th><th>Change</th><th>Proof</th><th>Cashier</th><th></th>
  </tr></thead><tbody>`;

  const canVoid = isOwner(), canReturn = true;   // v14: any cashier can open Waste/Return for a receipt
  sales.forEach((s) => {
    const t = new Date(s.time);
    const timeStr = t.toLocaleString('en-PH', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    let refOrCash = '—';
    let changeCell = '—';
    if (s.method === 'GCash' && s.payment_ref) {
      refOrCash = s.payment_ref;
    } else if (s.method === 'Cash') {
      if (s.tendered != null) refOrCash = '₱' + Number(s.tendered).toFixed(2);
      if (s.change != null) changeCell = '₱' + Number(s.change).toFixed(2);
    }
    const cashier = s.roleLabel || s.user || '—';
    const orderNo = s.order_no || '—';
    const tinNo = s.tin || '—';
    const photoCell = s.payment_photo
      ? `<img class="hist-thumb" src="${escH(s.payment_photo)}" alt="proof" onclick="viewPaymentPhoto(${Number(s.id)})" title="View proof" />`
      : '—';
    const voidCell = s.voided
      ? `<span class="pill low" title="Voided by ${escH(s.voided.by || '')}">Voided</span>${canVoid ? ` <button type="button" class="link-btn" onclick="unvoidSale(${Number(s.id)})">Restore</button>` : ''}`
      : (canReturn && (s.items || []).some((it, i) => it.qty - returnedQty(s, i) > 0) ? `<button type="button" class="link-btn" onclick="openWasteReturn(${Number(s.id)})" title="Customer returned a product: remake or refund">Waste/Return</button>` : '') +
        (canVoid && !(s.returns || []).length ? ` <button type="button" class="link-btn" onclick="voidSale(${Number(s.id)})" title="Whole order was not made">Void</button>` : '');
    const refunded = saleRefunds(s);
    const totalCell = refunded > 0 && !s.voided
      ? `<s class="hint-text">₱${Number(s.total).toFixed(2)}</s> ₱${saleNet(s).toFixed(2)}<br><small class="ret-badge" title="${escH((s.returns || []).map(r => r.lines.map(l => l.qty + 'x ' + l.name).join(', ') + ' (' + retAction(r) + ')').join(' · '))}">−₱${refunded.toFixed(2)} refunded</small>`
      : `₱${Number(s.total).toFixed(2)}` + ((s.returns || []).some(r => retAction(r) === 'remake') ? '<br><small class="ret-badge">remade</small>' : '');
    html += `<tr${s.voided ? ' class="sale-voided"' : ''}>
      <td>${timeStr}</td>
      <td>${escH(orderNo)}</td>
      <td style="font-family:monospace;font-size:0.78rem">${escH(tinNo)}</td>
      <td>${methodPill(s.method)}</td>
      <td>${totalCell}</td>
      <td style="font-family:monospace;font-size:0.82rem">${escH(refOrCash)}</td>
      <td>${escH(changeCell)}</td>
      <td>${photoCell}</td>
      <td>${escH(cashier)}</td>
      <td style="white-space:nowrap"><button type="button" class="link-btn" onclick="viewSaleReceipt(${Number(s.id)})">Receipt</button> ${voidCell}</td>
    </tr>`;
  });
  html += '</tbody></table>';
  el.innerHTML = html;
}

function viewSaleReceipt(saleId) {
  const sales = getSalesList();
  const sale = sales.find(s => s.id === saleId);
  if (!sale) {
    toast('Sale not found', 'err');
    return;
  }
  closeAllModals();
  showReceipt(sale);
}


// ---------- PRODUCT EXPIRY (5-day warning) ----------
function loadProductExpiries() {
  try {
    return JSON.parse(localStorage.getItem('at_product_expiry') || '{}');
  } catch (e) { return {}; }
}
function saveProductExpiry(id, expires) {
  const map = loadProductExpiries();
  if (expires) map[id] = expires;
  else delete map[id];
  localStorage.setItem('at_product_expiry', JSON.stringify(map));
}
function applyStoredExpiries() { /* expiry is stored on each product in the saved catalog (stock-menu.js) */ }

let expiryDismissed = false;
function getExpiringProducts() {
  applyStoredExpiries();
  const list = [];
  getAllProductsFlat().forEach(p => {
    if (!p.expires) return;
    const days = daysUntilExpiry(p.expires);
    if (days == null) return;
    if (days <= 5) list.push({ ...p, daysLeft: days, kind: 'product' });
  });
  // Inventory ingredients
  const expMap = getIngredientExpiryMap();
  Object.keys(expMap).forEach(name => {
    const days = daysUntilExpiry(expMap[name]);
    if (days == null) return;
    if (days <= 5) list.push({ name, expires: expMap[name], daysLeft: days, kind: 'ingredient' });
  });
  list.sort((a, b) => a.daysLeft - b.daysLeft);
  return list;
}



function goToExpiringProducts(e) {
  if (e) e.preventDefault();
  const expiring = getExpiringProducts();
  const hasIngredient = expiring.some(x => x.kind === 'ingredient');
  if (hasIngredient) {
    openInventory({ focusLow: false });
    toast('Check Expires column — items within 5 days are highlighted', 'info');
  } else if (session.role === 'owner' || session.role === 'co_owner') {
    openManagement();
    const tab = document.querySelector('.mgmt-tab[data-tab="products"]');
    if (tab) switchMgmtTab(tab);
    toast('Products expiring within 5 days are marked in the list', 'info');
  } else {
    openInventory();
  }
}


// ---------- OWNER DASHBOARD (day / week / month / year) ----------
let dashPeriod = 'day';

function openDashboard() {
  if (!canManage()) return;
  document.getElementById('posScreen').classList.remove('active');
  document.getElementById('todayScreen')?.classList.remove('active');
  document.getElementById('mgmtScreen').classList.remove('active');
  document.getElementById('dashScreen').classList.add('active');
  buildDashboard();
}

function backToPOS() {
  document.getElementById('dashScreen').classList.remove('active');
  document.getElementById('mgmtScreen')?.classList.remove('active');
  document.getElementById('todayScreen')?.classList.remove('active');
  document.getElementById('posScreen').classList.add('active');
}

function setDashPeriod(period, btn) {
  dashPeriod = period;
  document.querySelectorAll('#dashPeriodTabs .period-tab').forEach(t => t.classList.remove('active'));
  if (btn) btn.classList.add('active');
  buildDashboard();
}

function filterSalesByPeriod(sales, period) {
  const now = new Date();
  return sales.filter(s => {
    if (s.voided) return false;
    const d = new Date(s.time);
    if (isNaN(d.getTime())) return false;
    if (period === 'day') return d.toDateString() === now.toDateString();
    if (period === 'week') {
      const start = new Date(now);
      start.setDate(now.getDate() - 6);
      start.setHours(0,0,0,0);
      return d >= start;
    }
    if (period === 'month') return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
    if (period === 'year') return d.getFullYear() === now.getFullYear();
    return true;
  });
}

function buildDashboard() {
  const sales = getSalesList().filter(s => !s.voided);
  const period = dashPeriod || 'day';
  const filtered = filterSalesByPeriod(sales, period);
  const revenue = filtered.reduce((s, x) => s + saleNet(x), 0);   // v13: refunds of returned items are taken off
  const count = filtered.length;
  const avg = count ? revenue / count : 0;
  const lowCount = lowStockItems().length;

  const labels = {
    day: "Today's Sales",
    week: 'Last 7 Days Sales',
    month: "This Month's Sales",
    year: "This Year's Sales"
  };
  const bestLabels = {
    day: 'Best Sellers Today',
    week: 'Best Sellers (7 days)',
    month: 'Best Sellers (Month)',
    year: 'Best Sellers (Year)'
  };

  const elLabel = document.getElementById('kpiRevenueLabel');
  if (elLabel) elLabel.textContent = labels[period] || labels.day;
  document.getElementById('kpiRevenue').textContent = '₱' + revenue.toLocaleString('en-PH', { maximumFractionDigits: 0 });
  document.getElementById('kpiCount').textContent = count;
  document.getElementById('kpiAvg').textContent = '₱' + avg.toFixed(0);
  document.getElementById('kpiLow').textContent = lowCount;
  const bestTitle = document.getElementById('bestTitle');
  if (bestTitle) bestTitle.textContent = bestLabels[period];

  const tally = {};
  filtered.forEach(s => (s.items || []).forEach((i, idx) => {
    const kept = i.qty - returnedQty(s, idx);
    if (kept > 0) tally[i.name] = (tally[i.name] || 0) + kept;
  }));
  const ranked = Object.entries(tally).sort((a, b) => b[1] - a[1]).slice(0, 6);
  document.getElementById('bestSellers').innerHTML = ranked.length
    ? ranked.map(([name, qty], i) =>
        `<div class="best-item"><div class="best-top"><span><span class="best-rank">${i + 1}</span>${escH(name)}</span><span class="best-qty">${qty} sold</span></div><div class="best-bar"><i style="width:${Math.max(6, Math.round(qty / ranked[0][1] * 100))}%"></i></div></div>`
      ).join('')
    : '<div class="empty-block"><span class="empty-ico">📈</span>No sales in this period</div>';

  const recent = filtered.slice().sort((a,b) => new Date(b.time) - new Date(a.time)).slice(0, 10);
  let table = '<table><thead><tr><th>Time</th><th>Order</th><th>TIN</th><th>Cashier</th><th>Method</th><th>Total</th></tr></thead><tbody>';
  recent.forEach(s => {
    const t = new Date(s.time).toLocaleString('en-PH', { month:'short', day:'numeric', hour: '2-digit', minute: '2-digit' });
    table += `<tr><td>${t}</td><td>${escH(s.order_no || '—')}</td><td style="font-size:0.75rem;font-family:monospace">${escH(s.tin || '—')}</td><td>${escH(s.roleLabel || s.user || '—')}</td><td>${methodPill(s.method)}</td><td>₱${saleNet(s).toFixed(2)}${saleRefunds(s) ? ' <small class="ret-badge">returned</small>' : ''}</td></tr>`;
  });
  table += '</tbody></table>';
  document.getElementById('recentSales').innerHTML = recent.length ? table : '<div class="empty-block"><span class="empty-ico">🧾</span>No transactions yet</div>';

  // Chart by period
  let chartLabels = [];
  let chartVals = [];
  const chartTitle = document.getElementById('chartTitle');
  if (period === 'day') {
    if (chartTitle) chartTitle.textContent = 'Sales by hour (today)';
    for (let h = 0; h < 24; h++) {
      chartLabels.push(String(h).padStart(2,'0') + ':00');
      chartVals.push(filtered.filter(s => new Date(s.time).getHours() === h).reduce((sum, x) => sum + saleNet(x), 0));
    }
  } else if (period === 'week') {
    if (chartTitle) chartTitle.textContent = 'Sales (last 7 days)';
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = d.toDateString();
      chartLabels.push(d.toLocaleDateString('en-PH', { weekday: 'short', day: 'numeric' }));
      chartVals.push(sales.filter(s => new Date(s.time).toDateString() === key).reduce((sum, x) => sum + saleNet(x), 0));
    }
  } else if (period === 'month') {
    if (chartTitle) chartTitle.textContent = 'Sales by day (this month)';
    const daysInMonth = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate();
    for (let day = 1; day <= daysInMonth; day++) {
      chartLabels.push(String(day));
      chartVals.push(filtered.filter(s => new Date(s.time).getDate() === day).reduce((sum, x) => sum + saleNet(x), 0));
    }
  } else {
    if (chartTitle) chartTitle.textContent = 'Sales by month (this year)';
    const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    for (let m = 0; m < 12; m++) {
      chartLabels.push(months[m]);
      chartVals.push(filtered.filter(s => new Date(s.time).getMonth() === m).reduce((sum, x) => sum + saleNet(x), 0));
    }
  }
  buildPeakHours(filtered, period);
  buildWasteReport(filtered, period);

  const ctx = document.getElementById('salesChart').getContext('2d');
  if (salesChart) salesChart.destroy();
  salesChart = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: chartLabels,
      datasets: [{
        label: 'Revenue (₱)',
        data: chartVals,
        backgroundColor: getComputedStyle(document.documentElement).getPropertyValue('--green-2').trim() || '#1b7a4a',
        borderRadius: 6,
        maxBarThickness: period === 'month' ? 18 : 36
      }]
    },
    options: {
      responsive: true,
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => ' ₱' + Number(c.parsed.y).toLocaleString('en-PH', { minimumFractionDigits: 2 }) } } },
      scales: {
        x: { ticks: { color: getComputedStyle(document.documentElement).getPropertyValue('--muted').trim(), maxRotation: 0, autoSkip: true, maxTicksLimit: 14 }, grid: { display: false } },
        y: { beginAtZero: true, ticks: { color: getComputedStyle(document.documentElement).getPropertyValue('--muted').trim(), callback: v => '₱' + v.toLocaleString('en-PH') }, grid: { color: getComputedStyle(document.documentElement).getPropertyValue('--line').trim() } }
      }
    }
  });
}

// ---------- v13 REPORTS: busiest hours, waste & returns, inventory movement ----------
const PERIOD_WORDS = { day: 'today', week: 'last 7 days', month: 'this month', year: 'this year' };
function periodStart(period) {
  const d = new Date(); d.setHours(0, 0, 0, 0);
  if (period === 'week') d.setDate(d.getDate() - 6);
  else if (period === 'month') d.setDate(1);
  else if (period === 'year') d.setMonth(0, 1);
  return d;
}
function hourLabel(h) { const ap = h < 12 ? 'AM' : 'PM', x = h % 12 || 12; return x + ' ' + ap; }
function buildPeakHours(filtered, period) {
  const t = document.getElementById('peakTitle'); if (t) t.textContent = 'Busiest hours (' + PERIOD_WORDS[period] + ')';
  const by = Array.from({ length: 24 }, (_, h) => ({ h, orders: 0, sales: 0 }));
  filtered.forEach(s => { const h = new Date(s.time).getHours(); by[h].orders++; by[h].sales += saleNet(s); });
  const ranked = by.filter(x => x.orders).sort((a, b) => b.orders - a.orders || b.sales - a.sales).slice(0, 5);
  const days = period === 'day' ? 1 : Math.max(1, Math.ceil((Date.now() - periodStart(period)) / 864e5));
  document.getElementById('peakHours').innerHTML = ranked.length
    ? ranked.map((x, i) => `<div class="best-item"><div class="best-top"><span><span class="best-rank">${i + 1}</span>${hourLabel(x.h)} – ${hourLabel((x.h + 1) % 24)}</span><span class="best-qty">${x.orders} order${x.orders === 1 ? '' : 's'}${days > 1 ? ' · ' + (x.orders / days).toFixed(1) + '/day' : ''} · ₱${x.sales.toLocaleString('en-PH', { maximumFractionDigits: 0 })}</span></div><div class="best-bar"><i style="width:${Math.max(6, Math.round(x.orders / ranked[0].orders * 100))}%"></i></div></div>`).join('') +
      '<p class="hint-text" style="margin-top:6px">Use this to plan staff and prep (brew tea, cook pearls) before the rush.</p>'
    : '<div class="empty-block"><span class="empty-ico">⏰</span>No sales in this period</div>';
}
// Spoiled stock in the period = Restock → Waste (rotten / expired / spilled ingredients). Returned products are NOT counted here.
function wasteInPeriod(period) {
  const start = periodStart(period), waste = {};
  stockLogs.forEach(l => { if (l.reason === 'waste' && !l.wasted && l.change < 0 && new Date(l.time) >= start) waste[l.ingredient] = (waste[l.ingredient] || 0) + -l.change; });
  return waste;
}
let _movementRows = [];
function buildWasteReport(filtered, period) {
  const start = periodStart(period);
  const t = document.getElementById('wasteTitle'); if (t) t.textContent = 'Waste & returns (' + PERIOD_WORDS[period] + ')';
  const rets = []; getSalesList().forEach(s => (s.returns || []).forEach(r => { if (new Date(r.time) >= start) rets.push({ s, r }); }));
  rets.sort((a, b) => new Date(a.r.time) - new Date(b.r.time));
  const count = (list) => list.reduce((a, x) => a + x.r.lines.reduce((b, l) => b + l.qty, 0), 0);
  const remakes = rets.filter(x => retAction(x.r) === 'remake'), refundsL = rets.filter(x => retAction(x.r) === 'refund');
  const refunds = refundsL.reduce((a, x) => a + (+x.r.refund || 0), 0);
  const waste = wasteInPeriod(period), top = Object.entries(waste).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const spoiled = stockLogs.filter(l => l.reason === 'waste' && !l.wasted && l.change < 0 && new Date(l.time) >= start).length;
  const reasons = {}; rets.forEach(x => { const k = x.r.reason || 'Other'; reasons[k] = (reasons[k] || 0) + x.r.lines.reduce((b, l) => b + l.qty, 0); });
  document.getElementById('wasteSummary').innerHTML =
    '<p class="hint-text" style="margin:0 0 4px"><b>Returned products</b> (POS → Waste/Return)</p>' +
    `<div class="waste-kpis"><div><b>${count(remakes)}</b><span>remade (free)</span></div><div><b>${count(refundsL)}</b><span>refunded · ₱${refunds.toFixed(2)}</span></div></div>` +
    (Object.keys(reasons).length ? Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `<div class="waste-row"><span>${escH(k)}</span><b>${n}</b></div>`).join('') : '') +
    '<p class="hint-text" style="margin:12px 0 4px"><b>Spoiled stock</b> (Restock → Waste) · ' + spoiled + ' record' + (spoiled === 1 ? '' : 's') + '</p>' +
    (top.length ? top.map(([n, q]) => `<div class="waste-row"><span>${escH(n)}</span><b>${escH(withUnit(q, n))}</b></div>`).join('') : '<p class="hint-text">No spoiled stock in this period.</p>');
  // movement table: delivered / used by sales / remakes / spoiled / adjusted / ending stock
  const used = {}, delivered = {}, adjusted = {}, back = {}, remade = {};
  filtered.forEach(s => Object.entries(saleUsage(s)).forEach(([ing, q]) => { used[ing] = (used[ing] || 0) + q; }));
  getSalesList().forEach(s => (s.returns || []).forEach(r => { if (new Date(r.time) < start) return;
    const bucket = r.action === 'remake' ? remade : (!r.action && r.wasted === false ? back : null);   // v13 "not made" returns went back to stock
    if (bucket) Object.entries(r.usage || {}).forEach(([ing, q]) => { bucket[ing] = (bucket[ing] || 0) + q; }); }));
  stockLogs.forEach(l => { if (new Date(l.time) < start) return;
    if (l.reason === 'restock') delivered[l.ingredient] = (delivered[l.ingredient] || 0) + l.change;
    else if (l.reason === 'adjustment') adjusted[l.ingredient] = (adjusted[l.ingredient] || 0) + l.change; });
  const names = new Set([...Object.keys(inventory), ...Object.keys(used), ...Object.keys(waste), ...Object.keys(remade)]);
  _movementRows = [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })).map(n => ({
    n, delivered: fmtQty(delivered[n] || 0), used: fmtQty(Math.max(0, (used[n] || 0) - (back[n] || 0))), remade: fmtQty(remade[n] || 0), wasted: fmtQty(waste[n] || 0), adjusted: fmtQty(adjusted[n] || 0), now: inventory[n]
  }));
  const mt = document.getElementById('movementTitle'); if (mt) mt.textContent = 'Inventory movement & ending stock (' + PERIOD_WORDS[period] + ')';
  renderMovement();
}
function renderMovement() {
  const el = document.getElementById('movementTable'); if (!el) return;
  const q = (document.getElementById('movementSearch')?.value || '').trim().toLowerCase();
  const rows = _movementRows.filter(r => (!q || r.n.toLowerCase().includes(q)) && (q || r.delivered || r.used || r.remade || r.wasted || r.adjusted));
  const f = (v, n) => v ? escH(withUnit(v, n)) : '—';
  el.innerHTML = rows.length ? '<table class="movement"><thead><tr><th>Ingredient</th><th>Delivered (+)</th><th>Used by sales (−)</th><th>Remakes (−)</th><th>Spoiled (−)</th><th>Adjusted (±)</th><th>Ending stock (now)</th></tr></thead><tbody>' +
    rows.map(r => `<tr><td>${escH(r.n)}</td><td>${f(r.delivered, r.n)}</td><td>${f(r.used, r.n)}</td><td>${f(r.remade, r.n)}</td><td${r.wasted ? ' class="warn-txt"' : ''}>${f(r.wasted, r.n)}</td><td>${r.adjusted ? (r.adjusted > 0 ? '+' : '') + escH(withUnit(r.adjusted, r.n)) : '—'}</td><td>${r.now == null ? '<small class="hint-text">removed</small>' : `<b>${escH(withUnit(r.now, r.n))}</b>${inBuyUnits(r.now, r.n) ? '<br><small class="hint-text">' + escH(inBuyUnits(r.now, r.n)) + '</small>' : ''}`}</td></tr>`).join('') + '</tbody></table>'
    : '<div class="empty-block"><span class="empty-ico">📦</span>' + (q ? 'No ingredient matches' : 'No stock movement in this period') + '</div>';
}

function openTodayPage() {
  if (!checkExpiry()) return;
  document.getElementById('posScreen').classList.remove('active');
  document.getElementById('dashScreen')?.classList.remove('active');
  document.getElementById('mgmtScreen')?.classList.remove('active');
  document.getElementById('todayScreen').classList.add('active');
  const c = document.getElementById('clockToday');
  if (c) c.textContent = document.getElementById('clock')?.textContent || '';
  buildTodayPage();
}

function backToPOSFromToday() {
  document.getElementById('todayScreen').classList.remove('active');
  document.getElementById('posScreen').classList.add('active');
}

function buildTodayPage() {
  const sales = filterSalesByPeriod(getSalesList(), 'day')
    .sort((a, b) => new Date(b.time) - new Date(a.time));
  const revenue = sales.reduce((s, x) => s + saleNet(x), 0);
  const cash = sales.filter(s => s.method === 'Cash').reduce((s, x) => s + saleNet(x), 0);
  const gcash = sales.filter(s => s.method === 'GCash').reduce((s, x) => s + saleNet(x), 0);
  document.getElementById('todayRevenue').textContent = '₱' + revenue.toLocaleString('en-PH', { maximumFractionDigits: 0 });
  document.getElementById('todayCount').textContent = sales.length;
  document.getElementById('todayCash').textContent = '₱' + cash.toLocaleString('en-PH', { maximumFractionDigits: 0 });
  document.getElementById('todayGcash').textContent = '₱' + gcash.toLocaleString('en-PH', { maximumFractionDigits: 0 });

  const el = document.getElementById('todayTable');
  if (!sales.length) {
    el.innerHTML = '<div class="empty-block"><span class="empty-ico">🧋</span>No transactions yet today</div>';
    return;
  }
  let html = `<table><thead><tr>
    <th>Time</th><th>Order</th><th>TIN</th><th>Method</th><th>Total</th><th>Ref / Cash given</th><th>Change</th><th>Proof</th><th>Cashier</th><th></th>
  </tr></thead><tbody>`;
  sales.forEach(s => {
    const t = new Date(s.time).toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit' });
    let refOrCash = '—';
    let changeCell = '—';
    if (s.method === 'GCash' && s.payment_ref) refOrCash = s.payment_ref;
    else if (s.method === 'Cash') {
      if (s.tendered != null) refOrCash = '₱' + Number(s.tendered).toFixed(2);
      if (s.change != null) changeCell = '₱' + Number(s.change).toFixed(2);
    }
    const photoCell = s.payment_photo
      ? `<img class="hist-thumb" src="${escH(s.payment_photo)}" alt="proof" onclick="viewPaymentPhoto(${Number(s.id)})" title="View proof" />`
      : '—';
    html += `<tr>
      <td>${t}</td>
      <td>${escH(s.order_no || '—')}</td>
      <td style="font-family:monospace;font-size:0.78rem">${escH(s.tin || '—')}</td>
      <td>${methodPill(s.method)}</td>
      <td>₱${saleNet(s).toFixed(2)}${saleRefunds(s) ? ' <small class="ret-badge">−₱' + saleRefunds(s).toFixed(2) + ' returned</small>' : ''}</td>
      <td style="font-family:monospace;font-size:0.82rem">${escH(refOrCash)}</td>
      <td>${escH(changeCell)}</td>
      <td>${photoCell}</td>
      <td>${escH(s.roleLabel || s.user || '—')}</td>
      <td><button type="button" class="link-btn" onclick="viewSaleReceipt(${Number(s.id)})">Receipt</button></td>
    </tr>`;
  });
  html += '</tbody></table>';
  el.innerHTML = html;
}


// ---------- SHARED DATA (multi-device via server.py) ----------
const API_BASE = (function() {
  if (location.protocol === 'file:') return '';
  return location.origin;
})();
const serverReady = API_BASE ? fetch(API_BASE + '/api/health', { cache: 'no-store' })
  .then(response => response.ok ? response.json() : null)
  .then(data => sharedMode = data?.shared === true)
  .catch(() => sharedMode = lsGetJson('at_session', null)?.shared === true) : Promise.resolve(false);

const faceDeviceStorage = 'at_face_devices';
const trustedFaceDevice = user => lsGetJson(faceDeviceStorage, {})[user];
function rememberFaceDevice(user, account, deviceKey) {
  const devices = lsGetJson(faceDeviceStorage, {});
  const key = deviceKey || devices[user]?.key;
  if (key && account?.faceLogin && account.faceTemplate) devices[user] = { key, faceTemplate: account.faceTemplate };
  else delete devices[user];
  localStorage.setItem(faceDeviceStorage, JSON.stringify(devices));
}
async function signInShared(user, credentials) {
  const response = await fetch(API_BASE + '/api/session/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: user, ...credentials })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Sign-in failed.');
  await startSession(user, data.account, data);
}

async function sharedRequest(path, options = {}) {
  if (!session?.shared || !checkExpiry()) throw new Error('Sign in again.');
  const active = session;
  const response = await fetch(API_BASE + path, {
    ...options, headers: { ...options.headers, Authorization: 'Bearer ' + active.token }
  });
  if (response.status === 401 && session === active) endSession('Session ended. Sign in again.');
  return response;
}

async function sharedWrite(path, data, method = 'POST') {
  const response = await sharedRequest(path, {
    method, headers: { 'Content-Type': 'application/json' },
    body: method === 'DELETE' ? undefined : JSON.stringify(data)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Could not save this change.');
  return result;
}

function getSalesList() {
  try { return JSON.parse(localStorage.getItem('at_sales') || '[]'); }
  catch (e) { return []; }
}
function setSalesList(list) {
  for (let tries = 0; tries < 200; tries++) {
    try { localStorage.setItem('at_sales', JSON.stringify(list)); return; }
    catch (e) {   // browser storage full: drop the oldest proof photos (the sale itself is always kept)
      const old = list.find(s => s.payment_photo);
      if (!old) throw e;
      old.payment_photo = null; old.photo_dropped = true;
      if (tries === 0 && typeof toast === 'function') toast('Storage is full — older GCash proof photos were removed to save this sale.', 'err');
    }
  }
}

async function pullSharedState() {
  if (!sharedMode || !session?.shared) return;
  const active = session;
  try {
    const res = await sharedRequest('/api/state', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    if (session !== active) return;
    const serverMenuOld = data.catalog && (data.catalog.v || 0) < CATALOG_VERSION;
    if (serverMenuOld && isOwner()) {   // another device still has the old menu: this copy has the new recipe list, so send it
      data.catalog = null;
      if (data.inventory && typeof migrateInventory === 'function') data.inventory = migrateInventory(data.inventory);
    }
    if (data.catalog && typeof applyCatalog === 'function' && JSON.stringify(data.catalog) !== JSON.stringify(catalogSnapshot())) {
      applyCatalog(data.catalog); localStorage.setItem('at_catalog', JSON.stringify(data.catalog));
      if (document.getElementById('productGrid')) { renderCategories(); renderProducts(); }
    }
    if (Array.isArray(data.sales)) setSalesList(data.sales);
    if (data.inventory && typeof data.inventory === 'object') {
      inventory = data.inventory;
      localStorage.setItem('at_inventory', JSON.stringify(inventory));
      renderProducts();
    }
    if (Array.isArray(data.stock_logs)) {
      if (mergeServerStockLogs(data.stock_logs, data.stock_logs_removed)) stockLogsChanged();
      if (typeof renderHistory === 'function' && document.getElementById('historyTable')) renderHistory();
    }
    if (data.ingredient_expiry) {
      localStorage.setItem('at_ingredient_expiry', JSON.stringify(data.ingredient_expiry));
    }
    if (!serverMenuOld && data.ingredient_min && typeof data.ingredient_min === 'object') {
      localStorage.setItem('at_ingredient_min', JSON.stringify(data.ingredient_min));
    }
    if (!serverMenuOld && data.ingredient_unit && typeof data.ingredient_unit === 'object') {
      localStorage.setItem('at_ingredient_unit', JSON.stringify(data.ingredient_unit));
    }
    if (!serverMenuOld && data.ingredient_meta && typeof data.ingredient_meta === 'object') {
      localStorage.setItem('at_ingredient_meta', JSON.stringify(data.ingredient_meta));
    }
    const seededNow = data.inventory && typeof ensureV13Seed === 'function' && ensureV13Seed();
    if (seededNow) renderProducts();
    if (Array.isArray(data.verifications)) idvRecords.save(data.verifications);
    remoteIdHashes = data.verified_id_hashes || [];
    if (data.accounts) {
      remoteAccounts = data.accounts;
      rememberFaceDevice(session.username, remoteAccounts[session.username]);
    }
    if (canManage() && (!data.catalog || (serverMenuOld && isOwner()))) await pushFullState();
    if (!data.inventory || (serverMenuOld && isOwner()) || seededNow) await pushInventoryToServer();
    const el = document.getElementById('syncStatus');
    if (el) el.textContent = '✓ Shared mode — devices on this server see the same data';
  } catch (e) {
    const el = document.getElementById('syncStatus');
    if (el) el.textContent = 'Could not refresh shared data';
  }
}

const saleWrites = new Map();
let stockWrite = Promise.resolve();
async function pushSaleToServer(sale) {
  if (!sharedMode || !session) return;
  try {
    await sharedRequest('/api/sales', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sale)
    });
  } catch (e) {}
}

function pushInventoryToServer() {
  if (!sharedMode || !session) return;
  const active = session, logs = stockLogPayload();
  const body = JSON.stringify({
    inventory,
    ingredient_expiry: getIngredientExpiryMap(),
    ingredient_min: getMinMap(),
    ingredient_unit: getUnitMap(),
    ingredient_meta: getMetaMap(),
    stock_logs: logs.stock_logs,
    stock_logs_removed: logs.stock_logs_removed
  });
  stockWrite = stockWrite.then(async () => {
    if (session !== active) return;
    try {
      const response = await sharedRequest('/api/inventory', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body
      });
      if (response.ok && session === active) stockLogsSynced(logs);
    } catch (error) {}
  });
  return stockWrite;
}

async function pushFullState() {
  if (!sharedMode || !canManage()) return;
  try { await sharedWrite('/api/state', { catalog: catalogSnapshot() }); }
  catch (error) { toast(error.message, 'err'); }
}

setInterval(() => { if (session?.shared) pullSharedState(); }, 15000);

// ---------- CHANGE OWN PASSWORD (admin / any logged-in user) ----------
function openChangePassword() {
  document.getElementById('chgPassCurrent').value = '';
  document.getElementById('chgPassNew').value = '';
  document.getElementById('chgPassConfirm').value = '';
  document.getElementById('chgPassError').hidden = true;
  document.getElementById('changePassModal').classList.add('show');
}

async function submitChangePassword() {
  const err = document.getElementById('chgPassError');
  err.hidden = true;
  const cur = document.getElementById('chgPassCurrent').value;
  const n1 = document.getElementById('chgPassNew').value;
  const n2 = document.getElementById('chgPassConfirm').value;
  if (!session) return;
  const active = session;
  const accounts = loadAccounts();
  const me = accounts[session.username];
  if (!me) {
    err.textContent = 'Account not found.';
    err.hidden = false;
    return;
  }
  const curHash = await sha256(cur);
  if (!await verifyPassword(curHash)) {
    err.textContent = 'Current password is incorrect.';
    err.hidden = false;
    return;
  }
  const pol = validatePasswordPolicy(n1);
  if (pol) {
    err.textContent = pol;
    err.hidden = false;
    return;
  }
  if (n1 !== n2) {
    err.textContent = 'New passwords do not match.';
    err.hidden = false;
    return;
  }
  me.pass = await sha256(n1);
  accounts[session.username] = me;
  if (session !== active || !await saveAccounts(accounts, active.username, { currentPasswordHash: curHash })) return;
  closeAllModals();
  toast('Password changed successfully', 'ok');
}


function viewPaymentPhoto(saleId) {
  const sale = getSalesList().find(s => String(s.id) === String(saleId));
  if (!sale || !sale.payment_photo) {
    toast('No photo for this payment', 'err');
    return;
  }
  openPhotoLightbox(sale.payment_photo);
}


// ---------- UX: modal dismissal (Esc / click outside) ----------
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const open = document.querySelector('.modal.show');
  if (!open) return;
  if (open.id === 'idvModal') return; // handled by idv.js (asks before discarding progress)
  if (open.id === 'gcashModal') cancelGCash(); else closeAllModals();
});
document.addEventListener('mousedown', (e) => {
  const m = e.target;
  // Payment modals are excluded so a stray tap can't lose an in-progress payment
  if (m.classList && m.classList.contains('modal') && m.classList.contains('show') && !['cashModal', 'gcashModal', 'idvModal'].includes(m.id)) {
    closeAllModals();
  }
});


// ---------- PHOTO LIGHTBOX (preview → full view on click) ----------
function openPhotoLightbox(src) {
  if (!src) return;
  let box = document.getElementById('photoLightbox');
  if (!box) {
    box = document.createElement('div');
    box.id = 'photoLightbox';
    box.className = 'photo-lightbox';
    box.innerHTML = '<button type="button" class="lightbox-close" aria-label="Close">&times;</button><img alt="Preview" />';
    document.body.appendChild(box);
    box.addEventListener('click', (e) => {
      if (e.target === box || e.target.classList.contains('lightbox-close')) closePhotoLightbox();
    });
  }
  box.querySelector('img').src = src;
  box.classList.add('show');
}
function closePhotoLightbox() {
  const box = document.getElementById('photoLightbox');
  if (box) box.classList.remove('show');
}


// Enhance GCash / history thumbs to use lightbox
document.addEventListener('click', (e) => {
  const img = e.target.closest('img.hist-thumb, #gcashPhotoPreview img, #restockPhotoPreview img');
  if (img && img.src) {
    e.preventDefault();
    openPhotoLightbox(img.src);
  }
});

document.addEventListener('DOMContentLoaded', () => {
  try { rebuildUsedFromSales(); } catch (e) {}
});
