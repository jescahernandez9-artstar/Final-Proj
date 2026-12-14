/* AnneTea BrewTrack — saved menu catalog, per-product recipes, ingredient rules, restock / manual adjustment,
   out-of-stock blocking, file-or-camera photo capture, undo, and notification settings.
   Loaded after app.js (uses its globals: MENU, CATEGORIES, inventory, order, stockLogs, session, toast helpers...). */

// =====================================================================
// Small helpers
// =====================================================================
const byId = (id) => document.getElementById(id);
const escH = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cleanName = (s) => String(s || '').trim().replace(/\s+/g, ' ');
const fmtQty = (n) => +Number(n).toFixed(2);
function todayStr() { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10); }

// "pearl", "Pearl ", "PEARLS" all mean the same ingredient → return the name exactly as it is saved in the system
function ingKey(s) {
  let k = String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (k.length > 3 && k.endsWith('s') && !k.endsWith('ss')) k = k.slice(0, -1);
  return k;
}
function resolveIngredient(text) {
  const k = ingKey(text); if (!k) return null;
  return Object.keys(inventory).find((n) => ingKey(n) === k) || null;
}

// Low-stock level per ingredient (saved, editable in Inventory → Edit). Falls back to MIN_STOCK (20).
function getMinMap() { try { return JSON.parse(localStorage.getItem('at_ingredient_min') || '{}') || {}; } catch (e) { return {}; } }
// v13 (panelist): each item has its OWN alert level — no more flat "everything below 20". The default for a new item is still 20.
const STOCK_FLOOR = 20;   // default alert level only (not forced any more)
function getUnitMap() { try { return JSON.parse(localStorage.getItem('at_ingredient_unit') || '{}') || {}; } catch (e) { return {}; } }
function unitOf(name) { return getUnitMap()[name] || ''; }
function setUnitFor(name, u) { const m = getUnitMap(); u = cleanName(u); if (!u) delete m[name]; else m[name] = u; localStorage.setItem('at_ingredient_unit', JSON.stringify(m)); }

// v13 ingredient settings (synced with the server as "ingredient_meta"):
//   buy / per   → how the item is BOUGHT: e.g. buy "bag", per 1000  = 1 bag gives 1000 ml.  Deliveries can be typed in bags/boxes.
//   alert       → 'qty' (alert below an amount) | 'pct' (below a % of the full stock) | 'cups' (below N cups/servings left)
//   alertVal    → the amount, the %, or the number of cups for that alert
//   full        → "full stock" level, used by the % alert
function getMetaMap() { try { return JSON.parse(localStorage.getItem('at_ingredient_meta') || '{}') || {}; } catch (e) { return {}; } }
function saveMetaMap(m) { localStorage.setItem('at_ingredient_meta', JSON.stringify(m)); }
function metaOf(name) { return getMetaMap()[name] || {}; }
function setMetaFor(name, data) { const m = getMetaMap(); if (!data) delete m[name]; else m[name] = data; saveMetaMap(m); }
function buyInfo(name) { const m = metaOf(name); return m.buy && m.per > 0 ? { label: m.buy, per: +m.per } : null; }
const plural = (n, w) => w + (Math.abs(n) === 1 || /s$/i.test(w) ? '' : 's');
// "4200 ml" → "4200 ml (≈ 4.2 bags)"
function inBuyUnits(q, name) { const b = buyInfo(name); if (!b) return ''; const n = fmtQty(q / b.per); return '≈ ' + n + ' ' + plural(n, b.label); }
function fullOf(name) { const m = metaOf(name); if (m.full > 0) return +m.full; const seed = (typeof INGREDIENT_SEED !== 'undefined' && INGREDIENT_SEED[name]) ? INGREDIENT_SEED[name].start : 0; return Math.max(seed, inventory[name] || 0); }
function minFor(name) {
  const m = metaOf(name);
  if (m.alert === 'pct' && m.alertVal > 0) return fmtQty(fullOf(name) * m.alertVal / 100);
  if (m.alert === 'cups' && m.alertVal > 0) { const pc = perCup(name); if (pc > 0) return fmtQty(m.alertVal * pc); }
  const v = getMinMap()[name]; return v != null && v >= 0 ? +v : MIN_STOCK;
}
function alertText(name) {
  const m = metaOf(name);
  if (m.alert === 'pct' && m.alertVal > 0) return m.alertVal + '% of full (' + fmtQty(minFor(name)) + ')';
  if (m.alert === 'cups' && m.alertVal > 0 && perCup(name) > 0) return m.alertVal + ' ' + plural(m.alertVal, 'cup') + ' left (' + fmtQty(minFor(name)) + ')';
  return String(fmtQty(minFor(name)));
}
function setMinFor(name, v) { const m = getMinMap(); if (v == null || v === '' || isNaN(v)) delete m[name]; else m[name] = fmtQty(v); localStorage.setItem('at_ingredient_min', JSON.stringify(m)); }
const withUnit = (q, name) => fmtQty(q) + (unitOf(name) ? ' ' + unitOf(name) : '');
// Low = below the item's own alert level. Out = 0 or less.
function isLowQty(name, q) { return q < minFor(name); }
function lowStockItems() { return Object.entries(inventory).filter(([n, q]) => isLowQty(n, q)); }
function outOfStockItems() { return Object.entries(inventory).filter(([, q]) => q <= 0); }

// A category decides whether its drinks ask for a sugar level (editable in Products → Categories)
function productNeedsSugar(product) {
  for (const [cat, items] of Object.entries(MENU)) {
    if (items.some((x) => x.id === product.id)) { const c = CATEGORIES.find((x) => x.id === cat); return !!(c && c.sugar); }
  }
  return false;
}

// =====================================================================
// CATALOG — categories + products + recipes are saved (and shared with the server), not hard-coded
// =====================================================================
const CATALOG_KEY = 'at_catalog';
const CATALOG_VERSION = 4;   // 4 = recipe list + 1-liter sizes + order-time choices (menu-seed.js)
const sizeLabel = (s) => (s === 'XL' ? '1L' : s);   // XL is the 1-liter cup

function catalogSnapshot() { return { v: CATALOG_VERSION, categories: CATEGORIES, menu: MENU }; }

function applyCatalog(c) {
  if (!c || !Array.isArray(c.categories) || !c.menu || typeof c.menu !== 'object') return false;
  CATEGORIES.length = 0; c.categories.forEach((x) => CATEGORIES.push({ id: x.id, label: x.label, sugar: x.sugar != null ? !!x.sugar : DRINK_CATS.has(x.id) }));
  Object.keys(MENU).forEach((k) => delete MENU[k]);
  CATEGORIES.forEach((cat) => { MENU[cat.id] = Array.isArray(c.menu[cat.id]) ? c.menu[cat.id] : []; });
  return true;
}

function saveCatalog() {
  localStorage.setItem(CATALOG_KEY, JSON.stringify(catalogSnapshot()));
  if (typeof sharedMode !== 'undefined' && sharedMode && typeof pushFullState === 'function') pushFullState();
}

// Units and low-stock levels for the recipe-list ingredients (only filled in where nothing is saved yet)
function seedIngredientSettings() {
  const um = getUnitMap(), mm = getMinMap();
  Object.entries(INGREDIENT_SEED).forEach(([n, x]) => { if (!um[n]) um[n] = x.unit; if (mm[n] == null) mm[n] = x.low; });
  localStorage.setItem('at_ingredient_unit', JSON.stringify(um)); localStorage.setItem('at_ingredient_min', JSON.stringify(mm));
}
// Stock from the old built-in menu → the recipe list's ingredient names. Old demo ingredients no recipe uses are dropped;
// anything the shop added itself is kept. New recipe ingredients start with demo stock.
const OLD_SEED_INGREDIENTS = ['Pearl', 'Milk', 'Tea Base', 'Sugar', 'Creamcheese', 'Ice Cream', 'Mango', 'Ube Halaya', 'Avocado', 'Corn', 'Beef Patty', 'Chicken Nuggets', 'Rice', 'Egg', 'Spam', 'Tocino', 'Hotdog', 'Whipped Cream', 'Salty Cream'];
const OLD_RENAMES = { 'Pearl': 'Tapioca Pearls', 'Creamcheese': 'Cream Cheese', 'Whipped Cream': 'Whipping Cream' };
function migrateInventory(inv, onDrop) {
  const seedNames = Object.keys(INGREDIENT_SEED), toSeed = (n) => seedNames.find((x) => ingKey(x) === ingKey(n)) || null;
  const out = {};
  Object.entries(inv || {}).forEach(([n, q]) => {
    const target = toSeed(OLD_RENAMES[n] || n);
    if (!target && OLD_SEED_INGREDIENTS.includes(n)) { if (onDrop) onDrop(n, q); return; }
    const name = target || n; out[name] = fmtQty((out[name] || 0) + (+q || 0));
  });
  seedNames.forEach((n) => { if (out[n] == null) out[n] = INGREDIENT_SEED[n].start; });
  return out;
}
function migrateLocalInventory() {
  const em = getIngredientExpiryMap(), dropped = [];
  Object.entries(OLD_RENAMES).forEach(([o, n]) => { if (em[o] && !em[n]) setIngredientExpiry(n, em[o]); });
  inventory = migrateInventory(inventory, (n, q) => dropped.push([n, q]));
  Object.keys(getIngredientExpiryMap()).forEach((n) => { if (!(n in inventory)) setIngredientExpiry(n, null); });
  const mm = getMinMap(); Object.keys(mm).forEach((n) => { if (!(n in inventory)) delete mm[n]; }); localStorage.setItem('at_ingredient_min', JSON.stringify(mm));
  localStorage.setItem('at_inventory', JSON.stringify(inventory));
  dropped.forEach(([n, q]) => logStockChange(n, -(+q || 0), 'adjustment', 'Removed: not used by the new recipe list'));
}

function loadCatalog() {
  CATEGORIES.forEach((c) => { if (c.sugar == null) c.sugar = DRINK_CATS.has(c.id); });   // "ask sugar level" is a saved setting per category
  let stored = null;
  try { stored = JSON.parse(localStorage.getItem(CATALOG_KEY) || 'null'); } catch (e) { stored = null; }
  if (stored && (stored.v || 0) >= CATALOG_VERSION && applyCatalog(stored)) { seedIngredientSettings(); return; }
  // First run of this version: the recipe list replaces the old menu and its recipes.
  if (localStorage.getItem('at_inventory')) migrateLocalInventory();
  seedIngredientSettings();
  ['at_deleted_products', 'at_custom_products', 'at_product_expiry'].forEach((k) => localStorage.removeItem(k));
  localStorage.setItem(CATALOG_KEY, JSON.stringify(catalogSnapshot()));
}
// v13 first run: add cups + straws to the inventory and "bought as" units (1 liter = 1000 ml) — only once, so deleting them sticks
function ensureV13Seed() {
  const meta = getMetaMap(); if (meta._v13) return false;
  Object.entries(PACKAGING_SEED).forEach(([n, b]) => {
    const have = resolveIngredient(n);
    if (!have) inventory[n] = 100;
    const name = have || n;
    if (!unitOf(name)) setUnitFor(name, 'pcs');
    if (getMinMap()[name] == null) setMinFor(name, 20);
    if (!meta[name]) meta[name] = Object.assign({ full: 200 }, b);
  });
  const seedUnit = (n) => unitOf(n) || ((typeof INGREDIENT_SEED !== 'undefined' && INGREDIENT_SEED[n]) || {}).unit;
  Object.keys(inventory).forEach((n) => { if (!meta[n] && seedUnit(n) === 'ml') meta[n] = { buy: 'liter', per: 1000 }; });
  meta._v13 = true; saveMetaMap(meta);
  localStorage.setItem('at_inventory', JSON.stringify(inventory));
  return true;
}
loadCatalog();

function findProduct(id) { for (const [cat, list] of Object.entries(MENU)) { const p = list.find((x) => x.id === id); if (p) return Object.assign({}, p, { category: cat }); } return null; }
function getAllProductsFlat() { const out = []; Object.entries(MENU).forEach(([cat, list]) => list.forEach((p) => out.push(Object.assign({}, p, { category: cat })))); return out; }
function catLabelOf(id) { return (CATEGORIES.find((c) => c.id === id) || {}).label || id; }

// =====================================================================
// STOCK RULES — what an order needs, and whether it can be made
// =====================================================================
// A recipe amount is one number (same for every size) or per size: { M: 200, L: 300, XL: 400 }.
// Without a size (e.g. "can this product be made at all?") the smallest size is used.
function recipeQty(v, size) {
  if (typeof v === 'number') return v;
  if (!v || typeof v !== 'object') return +v || 0;
  if (size && v[size] != null) return +v[size];
  if (v.REG != null) return +v.REG;
  const vals = Object.values(v).map(Number).filter((x) => !isNaN(x));
  return vals.length ? Math.min(...vals) : 0;
}
// v13 (panelist): cups and straws are inventory too. Every drink with a size (M / L / 1L) uses 1 cup of that size + 1 straw.
// Only items that exist in the inventory are counted, so removing "Straw" from the inventory stops tracking straws.
const PACKAGING_BY_SIZE = { M: { 'Cup (Medium)': 1, 'Straw': 1 }, L: { 'Cup (Large)': 1, 'Straw': 1 }, XL: { 'Cup (1 Liter)': 1, 'Straw': 1 } };
const PACKAGING_SEED = { 'Cup (Medium)': { buy: 'sleeve', per: 50 }, 'Cup (Large)': { buy: 'sleeve', per: 50 }, 'Cup (1 Liter)': { buy: 'sleeve', per: 25 }, 'Straw': { buy: 'pack', per: 100 } };
function packagingFor(size) { return PACKAGING_BY_SIZE[size] || {}; }
// Everything ONE order line takes out of stock: recipe (per size) + chosen add-on options + cup/straw
function lineUsage(l) {
  const use = {}, add = (ing, q) => { use[ing] = fmtQty((use[ing] || 0) + q); };
  const p = findProduct(l.id); if (!p) return use;
  Object.entries(p.recipe || {}).forEach(([ing, q]) => add(ing, recipeQty(q, l.size) * l.qty));
  if (l.opts) Object.values(l.opts).forEach((ing) => add(ing, l.qty));   // chosen rice / dip / side: 1 each
  Object.entries(packagingFor(l.size)).forEach(([ing, q]) => { if (inventory[ing] !== undefined) add(ing, q * l.qty); });
  return use;
}
function ingredientsNeeded(lines) {
  const need = {};
  lines.forEach((l) => Object.entries(lineUsage(l)).forEach(([ing, q]) => { need[ing] = fmtQty((need[ing] || 0) + q); }));
  return need;
}
// Average amount of an ingredient that one cup/serving uses, per size: { M: 200, L: 300, XL: 600 } (REG for non-drinks)
function usageBySize(name) {
  const sums = {}, counts = {};
  Object.entries(PACKAGING_BY_SIZE).forEach(([z, pk]) => { if (pk[name]) { sums[z] = pk[name]; counts[z] = 1; } });
  if (Object.keys(sums).length) return sums;
  getAllProductsFlat().forEach((p) => {
    const v = p.recipe && p.recipe[name]; if (v == null) return;
    Object.keys(p.prices || {}).forEach((z) => { const q = recipeQty(v, z); if (q > 0) { sums[z] = (sums[z] || 0) + q; counts[z] = (counts[z] || 0) + 1; } });
  });
  const out = {}; Object.keys(sums).forEach((z) => { out[z] = fmtQty(sums[z] / counts[z]); }); return out;
}
// One "cup" for the cups-left alert = a Medium cup (or the item's smallest serving when it has no Medium)
function perCup(name) { const u = usageBySize(name); if (u.M) return u.M; const v = Object.values(u); return v.length ? Math.min(...v) : 0; }
// "≈ 21 M · 14 L · 7 1L" — how many more cups this ingredient can still make
function cupsLeftText(name, qty) {
  const u = usageBySize(name), order = ['M', 'L', 'XL', 'REG'];
  const parts = order.filter((z) => u[z] > 0).map((z) => Math.max(0, Math.floor((qty + 1e-9) / u[z])) + (z === 'REG' ? ' ' + plural(Math.floor(qty / u[z]), 'serving') : ' ' + sizeLabel(z)));
  return parts.length ? '≈ ' + parts.join(' · ') : '—';
}
// How many of this product (at this size) can still be made with the current stock
function maxMakeable(p, size) {
  const use = lineUsage({ id: p.id, qty: 1, size, opts: null }); let n = Infinity;
  Object.entries(use).forEach(([ing, q]) => { if (q > 0) n = Math.min(n, Math.floor(((inventory[ing] == null ? 0 : inventory[ing]) + 1e-9) / q)); });
  return n;
}
function shortagesFor(lines) {
  const need = ingredientsNeeded(lines), out = [];
  Object.entries(need).forEach(([ing, q]) => { const have = inventory[ing] == null ? 0 : inventory[ing]; if (have + 1e-9 < q) out.push({ ing, need: fmtQty(q), have: fmtQty(have) }); });
  return out;
}
const shortageText = (list) => 'Not enough stock — ' + list.map((s) => s.ing + ' (need ' + withUnit(s.need, s.ing) + ', have ' + withUnit(s.have, s.ing) + ')').join(', ');
// A product is unavailable only when NO size can be made (e.g. Medium cups ran out but Large cups are still there)
function productShortage(p) {
  const sizes = Object.keys(p.prices || {}); if (!sizes.length) return shortagesFor([{ id: p.id, qty: 1 }]);
  let first = null;
  for (const z of sizes) { const sh = shortagesFor([{ id: p.id, qty: 1, size: z }]); if (!sh.length) return []; if (!first) first = sh; }
  return first;
}
function productLeft(p) { const sizes = Object.keys(p.prices || {}); return sizes.length ? Math.max(...sizes.map((z) => maxMakeable(p, z))) : maxMakeable(p); }
function unavailableReason(p) { const s = productShortage(p); return s.length ? shortageText(s) : ''; }
function orderLines(extra) { return order.map((i) => ({ id: i.id, qty: i.qty, size: i.size, opts: i.opts || null })).concat(extra || []); }
// Used by payment buttons: false (and a message) when anything in the order cannot be made
function orderStockOk() {
  const s = shortagesFor(orderLines());
  if (!s.length) return true;
  toast(shortageText(s) + '. Remove or reduce the item, or restock first.', 'err');
  return false;
}

function deductInventory(items) {
  items.forEach((item) => {
    Object.entries(lineUsage(item)).forEach(([ing, used]) => {
      if (inventory[ing] === undefined) return;
      inventory[ing] = Math.max(0, +(inventory[ing] - used).toFixed(2));
      logStockChange(ing, -used, 'sale', item.qty + 'x ' + item.name + (item.size ? ' (' + sizeLabel(item.size) + ')' : ''));
    });
  });
  saveInventory();
}

// POS product grid — items that cannot be made are marked and explain why
function renderProducts() {
  const grid = byId('productGrid'); if (!grid) return;
  const items = MENU[currentCat] || [];
  const cat = CATEGORIES.find((c) => c.id === currentCat) || { label: '' };
  const [emoji, hue] = catMeta(currentCat);
  grid.innerHTML = '<div class="products-title">' + escH(cat.label) + '<small>' + items.length + ' item' + (items.length === 1 ? '' : 's') + '</small></div>' +
    (items.length ? items.map((p) => {
      const keys = Object.keys(p.prices);
      const chips = keys.length === 1 ? '<span class="price-chip">₱' + p.prices[keys[0]] + '</span>'
        : keys.map((k) => '<span class="price-chip"><b>' + sizeLabel(k) + '</b>₱' + p.prices[k] + '</span>').join('');
      const sh = productShortage(p), left = sh.length ? 0 : productLeft(p);
      return '<button class="prod ' + (p.star ? 'star ' : '') + (sh.length ? 'oos' : '') + '" data-id="' + escH(p.id) + '" style="--h:' + hue + '" aria-label="' + escH(p.name) + (sh.length ? ' (out of stock)' : '') + '"' + (sh.length ? ' aria-disabled="true"' : '') + '>' +
        (p.star ? '<span class="prod-star">★ BEST</span>' : '') +
        '<span class="prod-avatar" aria-hidden="true">' + emoji + '</span><span class="prod-name">' + escH(p.name) + '</span>' +
        '<span class="prod-prices">' + chips + '</span>' +
        (sh.length ? '<span class="oos-tag">Out of stock · ' + escH(sh[0].ing) + '</span>' : left <= 10 && left !== Infinity ? '<span class="left-tag" title="Based on the current stock and the recipe">Only ' + left + ' left</span>' : '') + '</button>';
    }).join('') : '<div class="empty-block" style="grid-column:1/-1"><span class="empty-ico">🍃</span>Nothing in this category yet</div>');
  grid.querySelectorAll('.prod').forEach((btn) => {
    btn.onclick = () => { btn.classList.remove('flash'); void btn.offsetWidth; btn.classList.add('flash'); selectProduct(btn.dataset.id); };
  });
}

function voidLastItem() {
  if (!order.length) return;
  const removed = order.pop(); renderOrder();
  toast(removed.name + ' voided', 'info', { label: 'Undo', action: () => { order.push(removed); renderOrder(); } });
}

// =====================================================================
// INGREDIENT AUTOCOMPLETE (typeable + searchable)
// =====================================================================
function ensureIngList() {
  let dl = byId('ingList'); if (!dl) { dl = document.createElement('datalist'); dl.id = 'ingList'; document.body.appendChild(dl); }
  dl.innerHTML = Object.keys(inventory).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })).map((n) => '<option value="' + escH(n) + '">').join('');
}

// =====================================================================
// CATEGORIES (create / rename / delete)
// =====================================================================
function renderCategoryManager() {
  const el = byId('catManager'); if (!el) return;
  el.innerHTML = '<div class="cm-head"><b>Categories</b>' +
    '<form class="cm-add" onsubmit="return addCategory(event)"><input type="text" id="newCatName" placeholder="New category name" maxlength="30" /><label class="cm-sugar"><input type="checkbox" id="newCatSugar" /> drinks (ask sugar)</label><button class="btn-sm" type="submit">+ Add</button></form></div>' +
    '<div class="cm-chips">' + CATEGORIES.map((c) => '<span class="cm-chip">' + escH(c.label) + ' <small>' + (MENU[c.id] || []).length + '</small>' +
      '<button type="button" class="cm-sug' + (c.sugar ? ' on' : '') + '" title="' + (c.sugar ? 'Asks sugar level — tap to turn off' : 'No sugar level — tap to ask sugar level') + '" aria-pressed="' + !!c.sugar + '" onclick="toggleCategorySugar(\'' + c.id + '\')">🍬</button>' +
      '<button type="button" title="Rename" aria-label="Rename ' + escH(c.label) + '" onclick="renameCategory(\'' + c.id + '\')">✎</button>' +
      '<button type="button" title="Delete" aria-label="Delete ' + escH(c.label) + '" onclick="deleteCategory(\'' + c.id + '\')">✕</button></span>').join('') + '</div>';
}
function addCategory(e) {
  e.preventDefault();
  const label = cleanName(byId('newCatName').value);
  if (!label) { toast('Type a category name', 'err'); return false; }
  const dup = CATEGORIES.find((c) => c.label.toLowerCase() === label.toLowerCase());
  if (dup) { toast('“' + dup.label + '” already exists — no duplicate created', 'err'); return false; }
  let id = label.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 20) || 'cat'; while (MENU[id]) id += 'x';
  const sugarBox = byId('newCatSugar');
  CATEGORIES.push({ id, label, sugar: !!(sugarBox && sugarBox.checked) }); MENU[id] = []; saveCatalog();
  renderCategoryManager(); renderProductTable(); renderCategories();
  toast('Category “' + label + '” added', 'ok', { label: 'Undo', action: () => {
    if ((MENU[id] || []).length) { toast('“' + label + '” already has products — delete them first', 'err'); return; }
    const i = CATEGORIES.findIndex((c) => c.id === id); if (i >= 0) CATEGORIES.splice(i, 1); delete MENU[id];
    if (currentCat === id) currentCat = CATEGORIES.length ? CATEGORIES[0].id : '';
    saveCatalog(); renderCategoryManager(); renderProductTable(); renderCategories(); renderProducts(); } });
  return false;
}
function toggleCategorySugar(id) {
  const c = CATEGORIES.find((x) => x.id === id); if (!c) return;
  c.sugar = !c.sugar; saveCatalog(); renderCategoryManager();
  toast(c.label + (c.sugar ? ' will ask for a sugar level' : ' will not ask for a sugar level'), 'ok', { label: 'Undo', action: () => { c.sugar = !c.sugar; saveCatalog(); renderCategoryManager(); } });
}
function renameCategory(id) {
  const c = CATEGORIES.find((x) => x.id === id); if (!c) return;
  const label = cleanName(prompt('Rename category', c.label));
  if (!label || label === c.label) return;
  if (CATEGORIES.some((x) => x.id !== id && x.label.toLowerCase() === label.toLowerCase())) { toast('That name is already used', 'err'); return; }
  const old = c.label; c.label = label; saveCatalog();
  renderCategoryManager(); renderProductTable(); renderCategories(); renderProducts();
  toast('Category renamed', 'ok', { label: 'Undo', action: () => { c.label = old; saveCatalog(); renderCategoryManager(); renderProductTable(); renderCategories(); renderProducts(); } });
}
function deleteCategory(id) {
  const c = CATEGORIES.find((x) => x.id === id); if (!c) return;
  if ((MENU[id] || []).length) { toast('“' + c.label + '” still has ' + MENU[id].length + ' product(s). Move or delete them first.', 'err'); return; }
  if (!confirm('Delete category “' + c.label + '”?')) return;
  const idx = CATEGORIES.indexOf(c); CATEGORIES.splice(idx, 1); delete MENU[id];
  if (currentCat === id) currentCat = CATEGORIES.length ? CATEGORIES[0].id : '';
  saveCatalog(); renderCategoryManager(); renderProductTable(); renderCategories(); renderProducts();
  toast('Category deleted', 'ok', { label: 'Undo', action: () => { CATEGORIES.splice(idx, 0, c); MENU[id] = []; saveCatalog(); renderCategoryManager(); renderProductTable(); renderCategories(); renderProducts(); } });
}

// =====================================================================
// PRODUCTS (create / read / update / delete) with a recipe per product
// =====================================================================
function renderProductTable() {
  const catFilter = byId('productCatFilter'), searchEl = byId('productSearch');
  if (catFilter) {
    const keep = catFilter.value || 'all';
    catFilter.innerHTML = '<option value="all">All categories</option>' + CATEGORIES.map((c) => '<option value="' + c.id + '">' + escH(c.label) + '</option>').join('');
    catFilter.value = CATEGORIES.some((c) => c.id === keep) ? keep : 'all';
  }
  const catVal = (catFilter && catFilter.value) || 'all', q = ((searchEl && searchEl.value) || '').trim().toLowerCase();
  let list = getAllProductsFlat();
  if (catVal !== 'all') list = list.filter((p) => p.category === catVal);
  if (q) list = list.filter((p) => p.name.toLowerCase().includes(q) || catLabelOf(p.category).toLowerCase().includes(q));
  const order_ = CATEGORIES.map((c) => c.id);
  list.sort((a, b) => order_.indexOf(a.category) - order_.indexOf(b.category) || a.name.localeCompare(b.name));
  const totalPages = Math.max(1, Math.ceil(list.length / PRODUCT_PAGE_SIZE));
  if (productPage > totalPages) productPage = totalPages; if (productPage < 1) productPage = 1;
  const pageItems = list.slice((productPage - 1) * PRODUCT_PAGE_SIZE, productPage * PRODUCT_PAGE_SIZE);
  let html = '<table><thead><tr><th>Name</th><th>Category</th><th>Prices</th><th>Recipe / stock</th><th></th></tr></thead><tbody>', last = null;
  pageItems.forEach((p) => {
    if (p.category !== last) { last = p.category; html += '<tr><td colspan="5" class="cat-group-header">' + escH(catLabelOf(p.category)) + '</td></tr>'; }
    const prices = Object.entries(p.prices || {}).map(([k, v]) => sizeLabel(k) + ':₱' + Number(v).toFixed(2)).join(' · ');
    const n = Object.keys(p.recipe || {}).length, sh = shortagesFor([{ id: p.id, qty: 1 }]);
    const rec = !n ? '<span class="hint-text">no recipe</span>' : (sh.length ? '<span class="pill low">Out: ' + escH(sh[0].ing) + '</span>' : '<span class="pill ok">' + n + ' ingredient' + (n > 1 ? 's' : '') + '</span>');
    html += '<tr><td>' + (p.star ? '★ ' : '') + escH(p.name) + '</td><td>' + escH(catLabelOf(p.category)) + '</td><td>' + prices + '</td><td>' + rec + '</td>' +
      '<td style="white-space:nowrap"><button class="link-btn" onclick="editProduct(\'' + escH(p.id) + '\')">Edit</button>' +
      (isOwner() ? '<button class="link-btn" onclick="deleteProduct(\'' + escH(p.id) + '\')">Delete</button>' : '') + '</td></tr>';
  });
  if (!pageItems.length) html += '<tr><td colspan="5" style="text-align:center;color:var(--muted)">No products found</td></tr>';
  byId('productTable').innerHTML = html + '</tbody></table>';
  const pager = byId('productPager');
  if (pager) pager.innerHTML = '<button type="button" ' + (productPage <= 1 ? 'disabled' : '') + ' onclick="productPage--;renderProductTable()">Prev</button><span style="color:var(--muted);font-size:.85rem">Page ' + productPage + ' / ' + totalPages + ' · ' + list.length + ' items</span><button type="button" ' + (productPage >= totalPages ? 'disabled' : '') + ' onclick="productPage++;renderProductTable()">Next</button>';
  const sel = byId('prodCat'); if (sel) sel.innerHTML = CATEGORIES.map((c) => '<option value="' + c.id + '">' + escH(c.label) + '</option>').join('');
  renderCategoryManager();
}

const RECIPE_SIZES = ['M', 'L', 'XL', 'REG'];
function pricedSizes() { const on = RECIPE_SIZES.filter((z) => parseFloat((byId('price' + z) || {}).value) > 0); return on.length ? on : ['REG']; }
function addRecipeRow(ing, qty) {
  const box = byId('recipeRows'); if (!box) return;
  const row = document.createElement('div'); row.className = 'rec-row';
  const val = (z) => { const v = qty == null ? null : typeof qty === 'object' ? (qty[z] != null ? qty[z] : null) : qty; return v == null ? '' : v; };
  row.innerHTML = '<input type="text" class="rec-ing" placeholder="Type to search ingredient" value="' + escH(ing || '') + '" autocomplete="off" />' +
    '<span class="rec-qtys">' + RECIPE_SIZES.map((z) => '<label class="rec-q" data-size="' + z + '"><small>' + sizeLabel(z) + '</small><input type="number" class="rec-qty" data-size="' + z + '" step="0.01" min="0" value="' + val(z) + '" /></label>').join('') + '</span>' +
    '<span class="rec-unit hint-text"></span>' +
    '<button type="button" class="link-btn" aria-label="Remove ingredient" onclick="this.closest(\'.rec-row\').remove()">✕</button>';
  box.appendChild(row);
  const ingEl = row.querySelector('.rec-ing'), unitEl = row.querySelector('.rec-unit');
  const showUnit = () => { const r = resolveIngredient(ingEl.value); unitEl.textContent = r ? unitOf(r) : ''; };
  ingEl.addEventListener('input', showUnit); ingEl.addEventListener('change', showUnit); showUnit();
  attachIngCombo(ingEl); syncRecipeSizes();
}
// only show amount boxes for the sizes this product is sold in
function syncRecipeSizes() {
  const on = pricedSizes();
  document.querySelectorAll('#recipeRows .rec-q').forEach((l) => { l.hidden = !on.includes(l.dataset.size); });
}
['M', 'L', 'XL', 'REG'].forEach((z) => document.addEventListener('input', (e) => { if (e.target && e.target.id === 'price' + z) syncRecipeSizes(); }));
function fmtRecipeQty(v, ing) {
  const u = unitOf(ing) ? ' ' + escH(unitOf(ing)) : '';
  if (typeof v !== 'object' || !v) return '<b>' + fmtQty(v) + '</b>' + u;
  return Object.entries(v).map(([z, q]) => '<small>' + sizeLabel(z) + '</small> <b>' + fmtQty(q) + '</b>').join(' / ') + u;
}

function showProductForm(id) {
  if (!canManage()) return;
  ensureIngList();
  byId('prodId').value = id || '';
  byId('productModalTitle').textContent = id ? 'Edit Product' : 'Add Product';
  byId('recipeRows').innerHTML = '';
  const err = byId('prodError'); if (err) err.hidden = true;
  if (id) {
    const p = findProduct(id); if (!p) return;
    byId('prodName').value = p.name; byId('prodCat').value = p.category;
    ['M', 'L', 'XL', 'REG'].forEach((s) => { byId('price' + s).value = p.prices[s] || ''; });
    byId('prodStar').checked = !!p.star;
    Object.entries(p.recipe || {}).forEach(([ing, q]) => addRecipeRow(ing, q));
    byId('prodOptions').value = (p.options || []).map((g) => g.label + ': ' + g.choices.join(', ')).join('\n');
  } else { byId('productForm').reset(); byId('prodId').value = ''; byId('prodOptions').value = ''; }
  syncRecipeSizes();
  byId('productModal').classList.add('show');
}
function editProduct(id) { showProductForm(id); }
function clearProductForm() {
  const id = byId('prodId').value;
  if (id) { showProductForm(id); toast('Changes cleared — showing the saved product', 'info'); return; }
  byId('productForm').reset(); byId('recipeRows').innerHTML = ''; byId('prodError').hidden = true; byId('prodName').focus();
}

function saveProduct(e) {
  e.preventDefault();
  if (!canManage()) return false;
  const err = byId('prodError'), bad = (m) => { err.textContent = m; err.hidden = false; return false; };
  err.hidden = true;
  const editId = byId('prodId').value, name = cleanName(byId('prodName').value), cat = byId('prodCat').value;
  if (!name) return bad('Product name is required.');
  const prices = {}; ['M', 'L', 'XL', 'REG'].forEach((s) => { const v = parseFloat(byId('price' + s).value); if (v > 0) prices[s] = v; });
  if (!Object.keys(prices).length) return bad('Enter at least one price.');
  if ((MENU[cat] || []).some((p) => p.id !== editId && p.name.toLowerCase() === name.toLowerCase())) return bad('“' + name + '” already exists in this category. Edit that product instead.');
  // recipe rows: typed names are matched to the ingredient already in the system (no duplicates, no unknown names)
  const recipe = {};
  const rows = [...document.querySelectorAll('#recipeRows .rec-row')];
  const sizes = Object.keys(prices);
  for (const r of rows) {
    const typed = cleanName(r.querySelector('.rec-ing').value);
    const qs = {}; sizes.forEach((z) => { const el = r.querySelector('.rec-qty[data-size="' + z + '"]'); qs[z] = el ? parseFloat(el.value) : NaN; });
    if (!typed && sizes.every((z) => isNaN(qs[z]))) continue;
    const real = resolveIngredient(typed);
    if (!real) return bad('“' + typed + '” is not in the inventory. Add it in Stock first, or pick one from the list.');
    const missing = sizes.filter((z) => !(qs[z] > 0));
    if (missing.length) return bad('Enter the amount of ' + real + ' for size ' + missing.join(', ') + ' (above 0).');
    const prev = recipe[real]; sizes.forEach((z) => { qs[z] = fmtQty(qs[z] + (prev ? recipeQty(prev, z) : 0)); });
    const vals = sizes.map((z) => qs[z]);
    recipe[real] = vals.every((v) => v === vals[0]) ? vals[0] : qs;   // same for every size → one number
  }
  // Choices the cashier picks when ordering, one group per line: "Rice: Java Rice, Garlic Rice"
  const options = [];
  for (const line of byId('prodOptions').value.split('\n').map((x) => x.trim()).filter(Boolean)) {
    const m = line.match(/^([^:]+):(.+)$/);
    if (!m) return bad('Write each choice like “Rice: Java Rice, Garlic Rice”.');
    const label = cleanName(m[1]), choices = [];
    for (const c of m[2].split(',').map(cleanName).filter(Boolean)) {
      const real = resolveIngredient(c);
      if (!real) return bad('Choice “' + c + '” is not in the inventory. Add it in Stock first.');
      if (!choices.includes(real)) choices.push(real);
    }
    if (choices.length < 2) return bad('“' + label + '” needs at least two choices.');
    options.push({ label, choices });
  }
  const star = byId('prodStar').checked;
  const old = editId ? findProduct(editId) : null;
  if (!isOwner() && old && hasRecipe(old) && !hasRecipe({ recipe, options })) {
    return bad('Only the Owner can delete an entire recipe.');
  }
  const before = old ? JSON.parse(JSON.stringify(MENU[old.category].find((p) => p.id === editId))) : null, beforeIdx = old ? MENU[old.category].findIndex((p) => p.id === editId) : -1;
  const id = editId || ('p_' + Date.now().toString(36));
  const rec = { id, name, prices, star, expires: old ? (old.expires || null) : null, recipe };
  if (options.length) rec.options = options;
  if (old && old.category !== cat) MENU[old.category] = MENU[old.category].filter((p) => p.id !== id);
  if (!MENU[cat]) MENU[cat] = [];
  const idx = MENU[cat].findIndex((p) => p.id === id);
  if (idx >= 0) MENU[cat][idx] = rec; else MENU[cat].push(rec);
  saveCatalog(); closeAllModals(); renderProductTable(); renderProducts(); renderRecipes(); checkExpiryNotify();
  const refresh = () => { saveCatalog(); renderProductTable(); renderProducts(); renderRecipes(); };
  toast((editId ? '“' + name + '” updated' : '“' + name + '” added'), 'ok', { label: 'Undo', action: () => {
    Object.keys(MENU).forEach((k) => { MENU[k] = MENU[k].filter((p) => p.id !== id); });   // take out the saved version…
    if (before) { (MENU[old.category] = MENU[old.category] || []).splice(beforeIdx, 0, before); }   // …and put the old one back
    refresh(); } });
  return false;
}

function deleteProduct(id) {
  if (!isOwner()) return;
  const p = findProduct(id); if (!p) { toast('Product not found', 'err'); return; }
  if (!confirm('Delete product “' + p.name + '”?')) return;
  const list = MENU[p.category], idx = list.findIndex((x) => x.id === id), removed = list.splice(idx, 1)[0];
  saveCatalog(); renderProductTable(); renderProducts(); renderRecipes();
  toast('“' + p.name + '” deleted', 'ok', { label: 'Undo', action: () => { (MENU[p.category] = MENU[p.category] || []).splice(idx, 0, removed); saveCatalog(); renderProductTable(); renderProducts(); renderRecipes(); } });
}

function hasRecipe(product) {
  return Object.keys(product.recipe || {}).length > 0 || (product.options || []).length > 0;
}

function renderRecipes() {
  const el = byId('recipeList'); if (!el) return;
  const q = ((byId('recipeSearch') || {}).value || '').trim().toLowerCase();
  let list = getAllProductsFlat().filter((p) => !q || p.name.toLowerCase().includes(q) || Object.keys(p.recipe || {}).some((i) => i.toLowerCase().includes(q)));
  if (!list.length) { el.innerHTML = '<div class="empty-block">No matching products</div>'; return; }
  el.innerHTML = '<table><thead><tr><th>Product</th><th>Ingredients used per serving</th><th>Can be made?</th><th></th></tr></thead><tbody>' +
    list.map((p) => { const ents = Object.entries(p.recipe || {}), sh = shortagesFor([{ id: p.id, qty: 1 }]);
      return '<tr><td>' + escH(p.name) + '<br><small class="hint-text">' + escH(catLabelOf(p.category)) + '</small></td><td>' +
        (ents.length ? '<div class="rc-chips">' + ents.map(([k, v]) => '<span class="rc-chip"><span>' + escH(k) + '</span> <span>' + fmtRecipeQty(v, k) + '</span></span>').join(' ') + '</div>' + (p.options || []).map((g) => '<span class="hint-text rc-opt">Choice of ' + escH(g.label) + ': ' + g.choices.map(escH).join(' / ') + ' (1 each)</span>').join('') : '<span class="hint-text">none — sales are not tracked for this item</span>') + '</td><td>' +
        (sh.length ? '<span class="pill low">No: ' + escH(sh[0].ing) + '</span>' : '<span class="pill ok">Yes</span>') +
        '</td><td><button class="link-btn" onclick="editProduct(\'' + escH(p.id) + '\')">Edit recipe</button></td></tr>'; }).join('') + '</tbody></table>';
}

// =====================================================================
// INVENTORY (create / read / update / delete) — search, no duplicates, undo
// =====================================================================
function usedByRecipes(ing) { return getAllProductsFlat().filter((p) => (p.recipe && p.recipe[ing] != null) || (p.options || []).some((g) => g.choices.includes(ing))); }

function openInventory(opts) {
  opts = opts || {};
  const expMap = getIngredientExpiryMap();
  const q = ((byId('invSearch') || {}).value || '').trim().toLowerCase();
  let entries = Object.entries(inventory).sort((a, b) => a[0].localeCompare(b[0], undefined, { sensitivity: 'base' }));
  const lowAll = entries.filter(([n, v]) => isLowQty(n, v)), outAll = lowAll.filter(([, v]) => v <= 0);
  if (q) entries = entries.filter(([n]) => n.toLowerCase().includes(q));
  let html = '';
  if (outAll.length) html += '<div class="inv-low-header inv-out-header" id="invOutHeader"><svg class="ic"><use href="#i-alert"/></svg> ' + outAll.length + ' item(s) OUT OF STOCK — restock these first</div>';
  if (lowAll.length > outAll.length) html += '<div class="inv-low-header" id="invLowHeader"><svg class="ic"><use href="#i-alert"/></svg> ' + (lowAll.length - outAll.length) + ' item(s) low on stock (below their own alert level)</div>';
  html += '<p class="hint-text inv-estimate-note">Stock goes down automatically from the recipe of every sale, so it is an <b>estimate</b>. Count the real stock now and then and fix it with Restock → Manual adjustment → “Actual count”.</p>';
  html += '<table><thead><tr><th>Item</th><th>Stock</th><th>Can still make</th><th>Alert at</th><th>Expires</th><th>Status</th><th></th></tr></thead><tbody>';
  entries.forEach(([name, qty]) => {
    const isLow = isLowQty(name, qty), isOut = qty <= 0, exp = expMap[name] || '', days = exp ? daysUntilExpiry(exp) : null;
    let expCell = '—';
    if (exp) expCell = days != null && days < 0 ? '<span class="prod-expired">EXPIRED</span>' : days != null && days <= 5 ? '<span class="prod-expiring">' + exp + ' (' + days + 'd)</span>' : exp;
    const status = isOut ? '<span class="pill out">Out of stock</span>' : isLow ? '<span class="pill low">Low stock</span>' : '<span class="pill ok">OK</span>';
    const a = escH(name).replace(/&#39;/g, "\\'"), buy = inBuyUnits(qty, name);
    html += '<tr' + (isOut ? ' class="inv-row-out"' : isLow ? ' class="inv-row-low"' : '') + '><td>' + escH(name) + '</td><td>' + escH(withUnit(qty, name)) + (buy ? '<br><small class="hint-text">' + escH(buy) + '</small>' : '') + '</td>' +
      '<td class="cups-left">' + escH(cupsLeftText(name, qty)) + '</td><td>' + escH(alertText(name)) + '</td><td>' + expCell + '</td><td>' + status + '</td>' +
      '<td style="white-space:nowrap"><button type="button" class="link-btn" onclick="adjustFromInventory(\'' + a + '\')">Adjust</button>' +
      '<button type="button" class="link-btn" onclick="editInventoryItem(\'' + a + '\')">Edit</button>' +
      '<button type="button" class="link-btn" onclick="removeInventoryItem(\'' + a + '\')">Remove</button></td></tr>';
  });
  if (!entries.length) html += '<tr><td colspan="7" style="text-align:center;color:var(--muted)">' + (q ? 'No ingredient matches “' + escH(q) + '”' : 'Inventory is empty — add an item') + '</td></tr>';
  byId('invTable').innerHTML = html + '</tbody></table>';
  byId('invModal').classList.add('show');
  if (opts.focusLow) setTimeout(() => { const h = byId('invOutHeader') || byId('invLowHeader'); if (h) h.scrollIntoView({ block: 'nearest' }); }, 50);
}

function adjustFromInventory(name) {
  closeAllModals();
  openManagement();
  const tab = document.querySelector('.mgmt-tab[data-tab="restock"]'); if (tab) switchMgmtTab(tab);
  setTimeout(() => { byId('restockItem').value = name; updateRestockUi(); byId('restockAddQty').focus(); }, 30);
}

// Fill the "Bought as" + "Low-stock alert" fields of the item form
function fillInvSettings(name) {
  const m = name ? metaOf(name) : {}, mode = m.alert === 'pct' || m.alert === 'cups' ? m.alert : 'qty';
  byId('invItemBuy').value = m.buy || ''; byId('invItemPer').value = m.per || '';
  byId('invItemAlertMode').value = mode;
  byId('invItemMin').value = mode === 'qty' ? (name ? (getMinMap()[name] != null ? getMinMap()[name] : MIN_STOCK) : '') : (m.alertVal || '');
  byId('invItemFull').value = name ? (m.full || fullOf(name) || '') : '';
  invAlertUi();
}
function invAlertUi() {
  const unit = cleanName(byId('invItemUnit').value) || 'units', mode = byId('invItemAlertMode').value, name = byId('invItemOrig').value;
  byId('invItemPerUnit').textContent = unit; byId('invItemFullUnit').textContent = unit;
  byId('invItemFullWrap').hidden = mode !== 'pct';
  byId('invItemAlertSuffix').textContent = mode === 'pct' ? '%' : mode === 'cups' ? 'cups left' : unit;
  byId('invItemMin').placeholder = mode === 'pct' ? '25' : mode === 'cups' ? '10' : '20';
  const v = parseFloat(byId('invItemMin').value), h = byId('invItemAlertHint');
  if (mode === 'pct') { const full = parseFloat(byId('invItemFull').value); h.textContent = full > 0 && v > 0 ? 'You will be warned when stock is below ' + fmtQty(full * v / 100) + ' ' + unit + ' (' + v + '% of ' + full + ').' : 'Example: full stock 100, alert at 50% → you are warned when it reaches 50.'; }
  else if (mode === 'cups') { const pc = name ? perCup(name) : 0; h.textContent = pc > 0 ? 'One Medium cup / serving uses about ' + pc + ' ' + unit + (v > 0 ? ' → alert below ' + fmtQty(v * pc) + ' ' + unit + '.' : '.') : 'Works once a recipe uses this item. Until then the default alert (' + MIN_STOCK + ') is used.'; }
  else h.textContent = 'Each item has its own alert level — set it to what makes sense for this item.';
}
function readInvSettings() {
  const mode = byId('invItemAlertMode').value, raw = byId('invItemMin').value, v = raw === '' ? null : parseFloat(raw);
  const buy = cleanName(byId('invItemBuy').value), per = parseFloat(byId('invItemPer').value), full = parseFloat(byId('invItemFull').value);
  if (v != null && (isNaN(v) || v < 0)) return { error: 'Enter a valid low-stock alert (0 or more).' };
  if (mode === 'pct' && (v == null || v <= 0 || v >= 100)) return { error: 'Enter a % between 1 and 99 for the alert.' };
  if (mode === 'pct' && !(full > 0)) return { error: 'Enter the full stock level so the % alert can be worked out.' };
  if (mode === 'cups' && !(v > 0)) return { error: 'Enter how many cups / servings left should trigger the alert.' };
  if (buy && !(per > 0)) return { error: 'Enter how many ' + (cleanName(byId('invItemUnit').value) || 'units') + ' are in 1 ' + buy + '.' };
  const meta = {}; if (buy) { meta.buy = buy; meta.per = fmtQty(per); }
  if (full > 0) meta.full = fmtQty(full);
  if (mode !== 'qty') { meta.alert = mode; meta.alertVal = fmtQty(v); }
  return { meta: Object.keys(meta).length ? meta : null, min: mode === 'qty' ? v : null };
}

function showAddInventoryItem() {
  byId('invItemModalTitle').textContent = 'Add inventory item';
  byId('invItemOrig').value = '';
  byId('invItemName').value = ''; byId('invItemQty').value = '0'; byId('invItemQty').readOnly = false;
  byId('invItemQtyLabel').textContent = 'Starting quantity'; byId('invItemQtyHint').textContent = 'If you start with stock, an expiration date is required.';
  byId('invItemExpiry').value = ''; byId('invItemExpiry').min = todayStr(); byId('invItemUnit').value = '';
  fillInvSettings(null);
  byId('invItemExpStar').hidden = true; byId('invItemQty').oninput = () => { byId('invItemExpStar').hidden = !(parseFloat(byId('invItemQty').value) > 0); };
  byId('invItemNameHint').textContent = '';
  byId('invItemError').hidden = true; byId('invItemModal').classList.add('show');
  setTimeout(() => byId('invItemName').focus(), 50);
}
function editInventoryItem(name) {
  byId('invItemModalTitle').textContent = 'Edit inventory item';
  byId('invItemOrig').value = name; byId('invItemName').value = name;
  byId('invItemQty').value = inventory[name] == null ? 0 : inventory[name]; byId('invItemQty').readOnly = true;
  byId('invItemQtyLabel').textContent = 'Current quantity (read-only)';
  byId('invItemQtyHint').textContent = 'To change the quantity use Adjust (Restock / Manual adjustment) so the change is recorded.';
  byId('invItemExpiry').value = getIngredientExpiryMap()[name] || ''; byId('invItemExpiry').min = '';
  byId('invItemUnit').value = unitOf(name); fillInvSettings(name);
  byId('invItemExpStar').hidden = true; byId('invItemQty').oninput = null;
  byId('invItemNameHint').textContent = '';
  byId('invItemError').hidden = true; byId('invItemModal').classList.add('show');
}
// Live duplicate check while typing a new item name ("pearl" → "Pearl already exists")
function invNameHint() {
  const h = byId('invItemNameHint'), orig = byId('invItemOrig').value, typed = cleanName(byId('invItemName').value);
  const clash = typed ? resolveIngredient(typed) : null;
  if (clash && clash !== orig) {
    const a = escH(clash).replace(/&#39;/g, "\\'");
    h.innerHTML = '<span class="warn-txt">“' + escH(clash) + '” is already in the inventory.</span> <button type="button" class="link-btn" onclick="byId(\'invItemModal\').classList.remove(\'show\');adjustFromInventory(\'' + a + '\')">Add/remove stock of ' + escH(clash) + ' instead</button>';
  } else h.textContent = '';
}
function clearInvItemForm() {
  const orig = byId('invItemOrig').value;
  if (orig) { editInventoryItem(orig); return; }
  showAddInventoryItem();
}

function renameIngredient(from, to) {
  inventory[to] = inventory[from]; delete inventory[from];
  const em = getIngredientExpiryMap(); if (em[from]) { setIngredientExpiry(to, em[from]); setIngredientExpiry(from, null); }
  const mm = getMinMap(); if (mm[from] != null) { setMinFor(to, mm[from]); setMinFor(from, null); }
  const um = getUnitMap(); if (um[from]) { setUnitFor(to, um[from]); setUnitFor(from, ''); }
  const md = getMetaMap(); if (md[from]) { md[to] = md[from]; delete md[from]; saveMetaMap(md); }
  let touched = false; getAllProductsFlat().forEach((p) => { if (p.recipe && p.recipe[from] != null) { const m = MENU[p.category].find((x) => x.id === p.id); m.recipe[to] = m.recipe[from]; delete m.recipe[from]; touched = true; } });
  getAllProductsFlat().forEach((p) => { (p.options || []).forEach((g, gi) => { if (g.choices.includes(from)) { const m = MENU[p.category].find((x) => x.id === p.id); m.options[gi].choices = g.choices.map((c) => (c === from ? to : c)); touched = true; } }); });
  if (touched) saveCatalog();
  stockLogs.forEach((l) => { if (l.ingredient === from) l.ingredient = to; }); stockLogsChanged();
}

function saveInventoryItem(e) {
  e.preventDefault();
  const err = byId('invItemError'), bad = (m) => { err.textContent = m; err.hidden = false; return false; };
  err.hidden = true;
  const orig = byId('invItemOrig').value, name = cleanName(byId('invItemName').value);
  const qty = parseFloat(byId('invItemQty').value), expiry = byId('invItemExpiry').value || null, unit = byId('invItemUnit').value;
  if (!name) return bad('Item name is required.');
  const set = readInvSettings(); if (set.error) return bad(set.error);
  const clash = resolveIngredient(name);
  if (clash && clash !== orig) return bad('“' + clash + '” already exists in the inventory' + (clash !== name ? ' (you typed “' + name + '”)' : '') + '. Use Adjust to add or remove stock instead of creating a duplicate.');
  if (!orig) {
    if (isNaN(qty) || qty < 0) return bad('Enter a valid starting quantity.');
    if (qty > 0 && !expiry) return bad('Expiration date is required when you add stock.');
    if (expiry && expiry < todayStr()) return bad('That expiration date has already passed.');
    inventory[name] = fmtQty(qty); setIngredientExpiry(name, expiry); setMinFor(name, set.min); setUnitFor(name, unit); setMetaFor(name, set.meta); saveInventory();
    if (qty > 0) logStockChange(name, qty, 'restock', 'New item added', { expiry });
    toast('“' + name + '” added to inventory', 'ok', { label: 'Undo', action: () => {
      if (usedByRecipes(name).length) { toast('“' + name + '” is now used in a recipe — remove it from Inventory instead', 'err'); return; }
      delete inventory[name]; setIngredientExpiry(name, null); setMinFor(name, null); setUnitFor(name, ''); setMetaFor(name, null); saveInventory(); afterInventoryChange(); } });
  } else {
    const before = { name: orig, expiry: getIngredientExpiryMap()[orig] || null, min: getMinMap()[orig], unit: unitOf(orig), meta: getMetaMap()[orig] || null };
    if (name !== orig) renameIngredient(orig, name);   // rename everywhere it is used
    setIngredientExpiry(name, expiry); setMinFor(name, set.min); setUnitFor(name, unit); setMetaFor(name, set.meta); saveInventory();
    toast('“' + name + '” updated', 'ok', { label: 'Undo', action: () => {
      if (!(name in inventory)) return;
      if (name !== before.name) { if (resolveIngredient(before.name) && resolveIngredient(before.name) !== name) { toast('Cannot undo — “' + before.name + '” exists again', 'err'); return; } renameIngredient(name, before.name); }
      setIngredientExpiry(before.name, before.expiry); setMinFor(before.name, before.min); setUnitFor(before.name, before.unit); setMetaFor(before.name, before.meta); saveInventory(); afterInventoryChange(); } });
  }
  byId('invItemModal').classList.remove('show');
  afterInventoryChange(); return false;
}

function removeInventoryItem(name) {
  const users = usedByRecipes(name);
  const warn = users.length ? '\n\n' + users.length + ' product recipe(s) use it (' + users.slice(0, 3).map((p) => p.name).join(', ') + (users.length > 3 ? '…' : '') + '). Those products will show as out of stock until you change their recipe.' : '';
  if (!confirm('Remove “' + name + '” from inventory?' + warn)) return;
  const prevQty = inventory[name], prevExp = getIngredientExpiryMap()[name] || null, prevMin = getMinMap()[name], prevUnit = unitOf(name), prevMeta = getMetaMap()[name] || null;
  delete inventory[name]; setIngredientExpiry(name, null); setMinFor(name, null); setUnitFor(name, ''); setMetaFor(name, null); saveInventory();
  logStockChange(name, 0, 'adjustment', 'Item removed from list');
  afterInventoryChange();
  toast('“' + name + '” removed', 'ok', { label: 'Undo', action: () => { if (resolveIngredient(name)) { toast('“' + resolveIngredient(name) + '” already exists again', 'err'); return; } inventory[name] = prevQty; if (prevExp) setIngredientExpiry(name, prevExp); setMinFor(name, prevMin); setUnitFor(name, prevUnit); setMetaFor(name, prevMeta); saveInventory(); logStockChange(name, 0, 'adjustment', 'Item restored (undo)'); afterInventoryChange(); } });
}

function afterInventoryChange() {
  ensureIngList();
  if (byId('invModal') && byId('invModal').classList.contains('show')) openInventory();
  fillRestockSelect(); renderProducts(); if (byId('productTable')) renderProductTable(); renderRecipes();
  checkLowStockNotify(); checkExpiryNotify();
}

// =====================================================================
// RESTOCK / MANUAL ADJUSTMENT
//   Two boxes, like the original form: Add quantity and Remove quantity (net change = add − remove)
//   Delivery            → expiration date REQUIRED
//   Manual adjustment   → expiration date and proof photo required
//   Waste / spoilage    → remove only · NO expiration date
// =====================================================================
// v13: quantities can be typed in the base unit (ml, pcs…) or in the "bought as" unit (bag, box…) — converted here
function restockFactor() {
  const sel = byId('restockCountIn'), item = resolveIngredient(cleanName(byId('restockItem').value)), b = item ? buyInfo(item) : null;
  return sel && sel.value === 'buy' && b && !byId('restockCountWrap').hidden ? b.per : 1;
}
function restockMode() {
  const reason = byId('restockReason').value;
  const f = restockFactor();
  const num = (id) => { const v = parseFloat(byId(id).value); return v > 0 ? fmtQty(v * f) : 0; };
  const add = reason === 'waste' ? 0 : num('restockAddQty'), remove = num('restockRemoveQty');
  const delta = fmtQty(add - remove);
  return { reason, add, remove, delta, dir: delta < 0 ? 'remove' : 'add' };
}
// "Count in" choices for the picked item, and the Actual-count helper for manual adjustments
function syncCountIn(real) {
  const wrap = byId('restockCountWrap'), sel = byId('restockCountIn'), b = real ? buyInfo(real) : null, unit = real ? (unitOf(real) || 'units') : '';
  if (!b) { wrap.hidden = true; sel._for = null; return; }
  if (sel._for !== real) {
    sel.innerHTML = '<option value="base">' + escH(unit) + '</option><option value="buy">' + escH(plural(2, b.label)) + ' (1 ' + escH(b.label) + ' = ' + b.per + ' ' + escH(unit) + ')</option>';
    sel.value = byId('restockReason').value === 'restock' ? 'buy' : 'base'; sel._for = real;
  }
  wrap.hidden = false;
  const f = sel.value === 'buy' ? b.per : 1, raw = parseFloat(byId('restockAddQty').value) || 0, rem = parseFloat(byId('restockRemoveQty').value) || 0;
  byId('restockCountHint').textContent = f > 1 && (raw || rem) ? (raw ? raw + ' ' + plural(raw, b.label) + ' × ' + b.per + ' = ' + fmtQty(raw * f) + ' ' + unit : '') + (raw && rem ? ' · ' : '') + (rem ? 'remove ' + rem + ' ' + plural(rem, b.label) + ' = ' + fmtQty(rem * f) + ' ' + unit : '') : '';
}
function applyActualCount() {
  const item = resolveIngredient(cleanName(byId('restockItem').value)), v = parseFloat(byId('restockActual').value);
  if (!item || isNaN(v) || v < 0) return;
  const f = restockFactor(), diff = fmtQty(v * f - inventory[item]);
  byId('restockAddQty').value = diff > 0 ? fmtQty(diff / f) : ''; byId('restockRemoveQty').value = diff < 0 ? fmtQty(-diff / f) : '';
  updateRestockUi();
}
function updateRestockUi() {
  const { reason, dir, add, remove, delta } = restockMode();
  const addEl = byId('restockAddQty');
  addEl.disabled = reason === 'waste'; if (reason === 'waste') addEl.value = '';
  addEl.closest('.field').classList.toggle('is-off', reason === 'waste');
  const needExp = reason !== 'waste';
  byId('restockExpiryWrap').hidden = !needExp;
  { const ex = byId('restockExpiry'), mn = dir === 'add' ? todayStr() : '';   // only touch the attributes when they really change, otherwise the browser resets the date field while typing
    if (ex.required !== needExp) ex.required = needExp; if ((ex.getAttribute('min') || '') !== mn) { if (mn) ex.min = mn; else ex.removeAttribute('min'); } }
  byId('restockExpStar').hidden = !needExp;
  byId('restockPhotoStar').hidden = reason === 'waste';
  byId('restockPhotoOptional').hidden = reason !== 'waste';
  byId('restockHelp').textContent = { restock: 'Stock received from a supplier. Put the amount in Add quantity (use Remove for items sent back).', adjustment: 'Correct the count by hand: fill Add or Remove (or both).', waste: 'Spoiled, spilled or thrown away. Use the Remove quantity box.' }[reason];
  const typed = cleanName(byId('restockItem').value), real = resolveIngredient(typed);
  const cur = byId('restockCurrent'), prev = byId('restockPreview');
  syncCountIn(real);
  byId('restockActualWrap').hidden = reason !== 'adjustment' || !real;
  if (!typed) { cur.textContent = ''; prev.textContent = ''; return; }
  if (!real) { cur.innerHTML = '<span class="warn-txt">“' + escH(typed) + '” is not in the inventory.</span> <button type="button" class="link-btn" onclick="quickAddIngredient()">Add it as a new item</button>'; prev.textContent = ''; return; }
  const savedExp = getIngredientExpiryMap()[real];
  cur.textContent = (real !== typed ? 'Saved as “' + real + '” · ' : '') + 'Now in stock: ' + withUnit(inventory[real], real) + (inBuyUnits(inventory[real], real) ? ' (' + inBuyUnits(inventory[real], real) + ')' : '') + (savedExp ? ' · expires ' + savedExp : '');
  const expEl = byId('restockExpiry');   // manual adjustment: start from the saved date so it only needs confirming
  if (reason === 'adjustment' && savedExp && !expEl.value && expEl._filledFor !== real) { expEl.value = savedExp; expEl._filledFor = real; }
  if (add > 0 || remove > 0) { const after = inventory[real] + delta; prev.innerHTML = escH(real) + ': <b>' + inventory[real] + '</b> → <b' + (after < 0 ? ' class="warn-txt"' : '') + '>' + fmtQty(after) + '</b> ' + escH(unitOf(real)) + ' (' + (delta > 0 ? '+' : '') + delta + ')'; } else prev.textContent = '';
}
function quickAddIngredient() { const n = cleanName(byId('restockItem').value); showAddInventoryItem(); byId('invItemName').value = n; }

function fillRestockSelect() {
  ensureIngList();
  const form = byId('restockForm'); if (!form) return;
  if (!form._wired) {
    form._wired = true;
    ['restockItem', 'restockAddQty', 'restockRemoveQty', 'restockReason', 'restockNotes'].forEach((id) => byId(id).addEventListener('input', updateRestockUi));
    byId('restockCountIn').addEventListener('change', () => { if (byId('restockActual').value) applyActualCount(); else updateRestockUi(); });
    byId('restockActual').addEventListener('input', applyActualCount);
    byId('restockReason').addEventListener('change', updateRestockUi);
    byId('restockExpiry').addEventListener('change', updateRestockUi);   // not 'input': refreshing mid-typing was resetting the date field
    byId('restockItem').addEventListener('change', () => { const r = resolveIngredient(byId('restockItem').value); if (r) byId('restockItem').value = r; updateRestockUi(); });
    attachIngCombo(byId('restockItem'));
    form._picker = initPhotoPicker('restockPhotoPicker');
  }
  updateRestockUi();
}

function clearRestockForm() {
  const f = byId('restockForm'); f.reset(); byId('restockExpiry')._filledFor = null; byId('restockCountIn')._for = null;
  if (f._picker) f._picker.clear();
  f._adjustment = null;
  const m = byId('restockMsg'); m.hidden = true; m.textContent = '';
  updateRestockUi(); byId('restockItem').focus();
}

async function submitRestock(e) {
  e.preventDefault();
  if (!checkExpiry()) return false;
  const msg = byId('restockMsg'), fail = (t) => { msg.textContent = t; msg.className = 'msg err'; msg.hidden = false; return false; };
  const typed = cleanName(byId('restockItem').value), item = resolveIngredient(typed);
  if (!typed) return fail('Type or pick an ingredient.');
  if (!item) return fail('“' + typed + '” is not in the inventory. Add it first (Inventory → + Add item) so there are no duplicates.');
  const { reason, dir, add, remove, delta } = restockMode();
  const notes = cleanName(byId('restockNotes').value), expiry = byId('restockExpiry').value || null;
  if (reason === 'waste' && parseFloat(byId('restockAddQty').value) > 0) return fail('Waste can only remove stock. Use the Remove quantity box.');
  if (!(add > 0) && !(remove > 0)) return fail('Enter an amount in Add quantity or Remove quantity.');
  if (!delta) return fail('Add and Remove are the same, so nothing would change.');
  if (delta < 0 && -delta > inventory[item] + 1e-9) return fail('Only ' + inventory[item] + ' of “' + item + '” in stock — you cannot remove ' + (-delta) + '.');
  if (reason !== 'waste' && !expiry) return fail('Expiration date is required for ' + (reason === 'restock' ? 'a delivery.' : 'a manual adjustment.'));
  if (dir === 'add' && expiry && expiry < todayStr()) return fail('That expiration date has already passed.');
  const f = byId('restockForm'), photo = f._picker ? f._picker.get() : null;
  if (reason !== 'waste' && !photo) return fail('Attach a proof photo using Choose file or Open camera.');
  if (sharedMode) {
    const active = session;
    const save = f.querySelector('[type=submit]');
    if (save.disabled) return false;
    const data = { ingredient: item, change: delta, reason, notes, expiry: reason === 'waste' ? null : expiry, photo };
    const key = JSON.stringify(data);
    if (f._adjustment?.key !== key) {
      f._adjustment = { key, id: crypto.randomUUID?.() || Date.now().toString(16) + Math.random().toString(16).slice(2) };
    }
    const path = '/api/inventory/adjustments/' + f._adjustment.id;
    save.disabled = true;
    try {
      await finishStockWrites();
      if (session !== active) return false;
      const result = await sharedWrite(path, data);
      await pullSharedState();
      if (session !== active) return false;
      clearRestockForm();
      f._adjustment = null;
      msg.textContent = item + ': ' + result.previous + ' → ' + result.balance;
      msg.className = 'msg ok';
      msg.hidden = false;
      afterInventoryChange();
      toast('Stock change saved', 'ok', { label: 'Undo', action: async () => {
        try {
          await finishStockWrites();
          if (session !== active) return;
          await sharedWrite(path, null, 'DELETE');
          await pullSharedState();
          if (session !== active) return;
          afterInventoryChange();
          renderHistory();
        } catch (error) { toast(error.message, 'err'); }
      } });
    } catch (error) { if (session === active) return fail(error.message); }
    finally { save.disabled = false; }
    return false;
  }
  const prev = inventory[item], prevExp = getIngredientExpiryMap()[item] || null;
  const balance = Math.max(0, fmtQty(prev + delta));
  const log = makeStockLog(item, delta, reason, notes, balance, { expiry: reason !== 'waste' ? expiry : null, photo });
  const nextLogs = [log, ...stockLogs].slice(0, 500);
  try { localStorage.setItem('at_stock_logs', JSON.stringify(nextLogs)); }
  catch (error) { return fail('There is not enough device storage to save this stock change and photo.'); }
  stockLogs = nextLogs;
  inventory[item] = balance;
  saveInventory();
  if (reason !== 'waste' && expiry) setIngredientExpiry(item, expiry);
  const logId = log.id;
  msg.textContent = item + ': ' + prev + ' → ' + inventory[item] + (dir === 'add' && expiry ? ' · expires ' + expiry : '');
  msg.className = 'msg ok'; msg.hidden = false;
  f.reset(); byId('restockExpiry')._filledFor = null; byId('restockCountIn')._for = null; if (f._picker) f._picker.clear(); updateRestockUi();
  afterInventoryChange();
  toast(item + ' ' + (delta > 0 ? '+' : '') + delta + ' saved', 'ok', { label: 'Undo', action: () => {
    if (!(item in inventory)) { toast('“' + item + '” was removed from the inventory', 'err'); return; }
    inventory[item] = Math.max(0, fmtQty(inventory[item] - delta));   // reverse only this change (sales made since are kept)
    setIngredientExpiry(item, prevExp); saveInventory();
    removeStockLog(logId);
    afterInventoryChange(); if (typeof renderHistory === 'function') renderHistory(); toast('Change undone', 'info'); } });
  if (typeof renderHistory === 'function') renderHistory();
  return false;
}

// =====================================================================
// PHOTO CAPTURE — choose a file OR open the camera (GCash proof, restock proof)
// =====================================================================
let _camStream = null;
let cameraRequest = 0;
function stopCam() { cameraRequest++; if (_camStream) { _camStream.getTracks().forEach((t) => t.stop()); _camStream = null; } const v = byId('camVideo'); if (v) v.srcObject = null; }
function scaleToJpeg(source, w, h, max = 1024) {
  const s = Math.min(1, max / Math.max(w, h)), c = document.createElement('canvas');
  c.width = Math.round(w * s); c.height = Math.round(h * s); c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.75);
}
// Phone/tablet camera app via <input capture>. Works even on http://192.168.x.x (where the browser blocks live camera access).
function captureViaInput(done, nativeFile = false) {
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*'; inp.setAttribute('capture', 'environment');
  inp.style.display = 'none'; document.body.appendChild(inp);
  inp.addEventListener('cancel', () => inp.remove());
  const active = session;
  inp.onchange = async () => {
    const file = inp.files[0];
    inp.remove();
    if (!file || active !== session) return;
    try {
      const photo = nativeFile ? file : await fileToJpeg(file);
      if (active === session) done(photo);
    } catch (error) { toast(error.message || 'Could not read the photo', 'err'); }
  };
  inp.click();
}
// Any picture (file or camera) is shrunk to a small JPEG so it fits in the browser's storage
function fileToJpeg(file) {
  return new Promise((resolve, reject) => {
    if (!file) return resolve(null);
    if (!/^image\//.test(file.type || 'image/')) return reject(new Error('Please choose a picture (JPG, PNG, screenshot).'));
    if (file.size > 25 * 1024 * 1024) return reject(new Error('Picture is too large (max 25 MB).'));
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => { try { resolve(scaleToJpeg(img, img.naturalWidth, img.naturalHeight)); } catch (e) { reject(e); } finally { URL.revokeObjectURL(url); } };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That file is not a picture this browser can open.')); };
    img.src = url;
  });
}
function openCamera(done, { max = 1024, nativeFile = false, title = 'Take a photo' } = {}) {
  // Live camera needs https / localhost / file://. Otherwise (e.g. tablet on http://192.168.x.x) open the device camera app instead.
  if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { captureViaInput(done, nativeFile); return; }
  let m = byId('camModal');
  if (!m) {
    m = document.createElement('div'); m.id = 'camModal'; m.className = 'modal';
    m.innerHTML = '<div class="modal-box" style="max-width:520px"><h3>Take a photo</h3><div class="idv-cam"><video id="camVideo" autoplay playsinline muted></video></div><p id="camMsg" class="error-msg" hidden></p><div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap"><button type="button" class="btn-primary" id="camShot">Capture</button><button type="button" class="btn-sm" id="camAlt">Use camera app</button><button type="button" class="modal-close" id="camCancel">Cancel</button></div></div>';
    document.body.appendChild(m);
  }
  stopCam();
  const request = cameraRequest;
  m.querySelector('h3').textContent = title;
  const msg = byId('camMsg'); msg.hidden = true;
  const close = () => { stopCam(); m.classList.remove('show'); };
  byId('camCancel').onclick = close;
  byId('camAlt').onclick = () => { close(); captureViaInput(done, nativeFile); };
  byId('camShot').onclick = () => { const v = byId('camVideo'); if (!v.videoWidth) return; const url = scaleToJpeg(v, v.videoWidth, v.videoHeight, max); close(); done(url); };
  byId('camShot').disabled = false;
  m.classList.add('show');
  navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: Math.max(1280, max) } }, audio: false })
    .then((st) => { if (request !== cameraRequest) { st.getTracks().forEach(track => track.stop()); return; } _camStream = st; const v = byId('camVideo'); v.srcObject = st; v.play().catch(() => {}); })
    .catch((er) => { if (request !== cameraRequest) return; msg.textContent = (er && er.name === 'NotAllowedError' ? 'Camera permission was denied.' : 'No camera could be opened here.') + ' Tap “Use camera app” or choose a file instead.'; msg.hidden = false; byId('camShot').disabled = true; });
}

function initPhotoPicker(rootId, onPhoto) {
  const root = byId(rootId); if (!root) return null;
  const pid = rootId.replace(/Picker$/, '') + 'Preview';
  root.innerHTML = '<div class="pp-btns"><button type="button" class="btn-sm" data-pp="file">📁 Choose file</button><button type="button" class="btn-sm" data-pp="cam">📷 Open camera</button><button type="button" class="link-btn" data-pp="clear" hidden>Remove photo</button></div>' +
    '<input type="file" accept="image/*" hidden /><div id="' + pid + '" class="photo-preview" hidden></div>';
  const input = root.querySelector('input[type=file]'), prev = byId(pid), clearBtn = root.querySelector('[data-pp=clear]');
  let data = null;
  const set = (url) => { data = url; prev.hidden = !url; prev.innerHTML = url ? '<img src="' + url + '" alt="Attached photo" title="Click to enlarge" />' : ''; clearBtn.hidden = !url; if (onPhoto) onPhoto(url); };
  root.querySelector('[data-pp=file]').onclick = () => input.click();
  root.querySelector('[data-pp=cam]').onclick = () => openCamera((url) => { set(url); toast('Photo attached', 'ok'); });
  clearBtn.onclick = () => { const was = data; input.value = ''; set(null); if (was) toast('Photo removed', 'info', { label: 'Undo', action: () => set(was) }); };
  input.onchange = async () => { const f = input.files && input.files[0]; if (!f) return;
    try { set(await fileToJpeg(f)); toast('Photo attached', 'ok'); } catch (er) { input.value = ''; toast(er.message || 'Photo upload failed', 'err'); } };
  return { get: () => data, clear: () => { input.value = ''; set(null); } };
}
const _closeAllBase = window.closeAllModals;
window.closeAllModals = function () { stopCam(); _closeAllBase(); };

// =====================================================================
// GCASH — reference number + proof photo from a file or the camera
// =====================================================================
function openGCash() {
  if (!order.length) { toast('Add items first', 'err'); return; }
  if (!orderStockOk()) return;
  const total = order.reduce((s, i) => s + i.price * i.qty, 0);
  pendingGCash = { total, photo: null };
  byId('gcashAmount').textContent = '₱' + total.toFixed(2);
  const input = byId('gcashRefInput'); input.value = '';
  initPhotoPicker('gcashPhotoPicker', (url) => { if (pendingGCash) pendingGCash.photo = url; });
  const st = byId('gcashStatus'); st.textContent = ''; st.className = 'gcash-status';
  byId('gcashConfirmBtn').disabled = false; byId('gcashModal').classList.add('show');
  setTimeout(() => input.focus(), 100);
  input.oninput = () => {
    const digits = input.value.replace(/\D/g, '').slice(0, 13); input.value = digits;
    if (!digits.length) { st.textContent = ''; st.className = 'gcash-status'; }
    else if (digits.length < 13) { st.textContent = 'Reference must be exactly 13 digits (' + digits.length + '/13)'; st.className = 'gcash-status waiting'; }
    else { st.textContent = '13 digits entered — ready to confirm'; st.className = 'gcash-status success'; }
  };
}
async function confirmGCashPayment() {
  if (!pendingGCash || !order.length) { closeAllModals(); return; }
  const ref = (byId('gcashRefInput').value || '').replace(/\D/g, ''), st = byId('gcashStatus');
  if (!/^\d{13}$/.test(ref)) {
    st.textContent = 'Invalid reference. Enter exactly 13 numbers (no letters or spaces).'; st.className = 'gcash-status waiting';
    byId('gcashRefInput').focus(); toast('GCash reference must be exactly 13 digits', 'err'); return;
  }
  st.textContent = 'Saving payment…'; st.className = 'gcash-status success'; byId('gcashConfirmBtn').disabled = true;
  setTimeout(() => { completeSale('GCash', { ref, photo: pendingGCash ? pendingGCash.photo : null }); pendingGCash = null; }, 400);
}

// =====================================================================
// NOTIFICATIONS — no countdown timers (optional auto-hide in My ID → Notifications)
// =====================================================================
const AUTOHIDE_KEY = 'at_notify_autohide';
const notifyAutoHide = () => localStorage.getItem(AUTOHIDE_KEY) === '1';
function syncToastClear() {
  const wrap = byId('toastWrap'); if (!wrap) return;
  const n = wrap.querySelectorAll('.toast').length; let c = wrap.querySelector('.toast-clear');
  if (n >= 2 && !c) { c = document.createElement('button'); c.className = 'toast-clear'; c.textContent = 'Dismiss all'; c.onclick = () => { wrap.querySelectorAll('.toast').forEach((t) => t.remove()); syncToastClear(); }; wrap.appendChild(c); }
  else if (n < 2 && c) c.remove();
  if (c) wrap.appendChild(c);   // keep the button as the last (top-most) child
}
// ---------- UNDO: every message with an Undo button is also kept in a short history (top-bar Undo / Ctrl+Z) ----------
const undoStack = [];
function pushUndo(label, fn) { const u = { label, fn, el: null }; undoStack.push(u); if (undoStack.length > 20) undoStack.shift(); renderUndoBtns(); return u; }
function runUndo(u) {
  const i = undoStack.indexOf(u); if (i < 0) return false;    // already undone
  undoStack.splice(i, 1); renderUndoBtns();
  if (u.el) u.el.remove(); syncToastClear();
  try { u.fn(); } catch (e) { console.error(e); toast('Could not undo: ' + (e.message || e), 'err'); }
  return true;
}
function undoLast() {
  const u = undoStack[undoStack.length - 1];
  if (!u) { toast('Nothing to undo', 'info'); return; }
  if (runUndo(u)) toast('Undone: ' + u.label, 'info');
}
function clearUndo() { undoStack.length = 0; renderUndoBtns(); }
function renderUndoBtns() {
  const u = undoStack[undoStack.length - 1];
  document.querySelectorAll('[data-undo-btn]').forEach((b) => { b.disabled = !u; b.title = u ? 'Undo: ' + u.label + ' (Ctrl+Z)' : 'Nothing to undo'; });
}
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.key.toLowerCase() !== 'z') return;
  const t = e.target; if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;   // let text fields undo typing
  if (!session || document.querySelector('.modal.show')) return;
  e.preventDefault(); undoLast();
});

// ---------- ALERT SOUND: every pop-up message, banner, error and confirm box makes a sound ----------
// Made with the Web Audio API (no sound files). Browsers only allow sound after the first tap/click/key on the page.
const SOUND_KEY = 'at_notify_sound';
const notifySoundOn = () => localStorage.getItem(SOUND_KEY) !== '0';
let _actx = null, _lastBeep = 0;
function _audio() {
  const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return null;
  if (!_actx) { try { _actx = new AC(); } catch (e) { return null; } }
  if (_actx.state === 'suspended') _actx.resume().catch(() => {});
  return _actx;
}
['pointerdown', 'keydown', 'touchstart'].forEach((ev) => document.addEventListener(ev, () => { _audio(); }, { capture: true, passive: true }));
const ALERT_TONES = {          // [frequency Hz, start s, length s]
  ok:   [[880, 0, .12], [1320, .1, .16]],
  info: [[740, 0, .18]],
  low:  [[660, 0, .14], [660, .2, .14]],                    // low stock: two beeps
  out:  [[880, 0, .16], [587, .18, .16], [392, .36, .28]],  // out of stock: falling three-tone
  exp:  [[523, 0, .16], [659, .14, .16], [784, .28, .26]],  // expiring: rising chime
  err:  [[440, 0, .16], [330, .18, .3]],
  warn: [[600, 0, .12], [600, .16, .12], [600, .32, .12]]
};
function playAlertSound(kind, force) {
  if (!force && !notifySoundOn()) return;
  const now = Date.now(); if (!force && now - _lastBeep < 250) return;   // several messages at once = one sound
  _lastBeep = now;
  const ctx = _audio(); if (!ctx) return;
  try {
    const t0 = ctx.currentTime + 0.02;
    (ALERT_TONES[kind] || ALERT_TONES.info).forEach(([f, st, len]) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = kind === 'err' || kind === 'out' ? 'square' : 'sine'; o.frequency.value = f;
      const vol = o.type === 'square' ? 0.09 : 0.22;
      g.gain.setValueAtTime(0.0001, t0 + st); g.gain.exponentialRampToValueAtTime(vol, t0 + st + 0.015); g.gain.exponentialRampToValueAtTime(0.0001, t0 + st + len);
      o.connect(g); g.connect(ctx.destination); o.start(t0 + st); o.stop(t0 + st + len + 0.02);
    });
  } catch (e) {}
}
// Browser confirm/alert boxes beep too
(function () {
  const c = window.confirm.bind(window), a = window.alert.bind(window);
  window.confirm = (m) => { playAlertSound('warn'); return c(m); };
  window.alert = (m) => { playAlertSound('err'); return a(m); };
})();
// Red error lines inside forms (wrong password, missing field…) beep when they appear
document.addEventListener('DOMContentLoaded', () => {
  const seen = new WeakMap();
  const check = (el) => { const vis = !el.hidden && el.textContent.trim() !== ''; const key = vis ? el.textContent : ''; if (vis && seen.get(el) !== key) playAlertSound('err'); seen.set(el, key); };
  new MutationObserver((muts) => muts.forEach((m) => {
    const t = m.target.nodeType === 1 ? m.target : m.target.parentElement;
    if (t && t.classList && t.classList.contains('error-msg')) check(t);
  })).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
});

function toast(msg, type, opts) {
  type = type || 'info'; opts = opts || {};
  const wrap = byId('toastWrap'); if (!wrap) return;
  const icon = { ok: 'check', err: 'alert', info: 'info', low: 'alert', out: 'alert', exp: 'alert' }[type] || 'info';
  if (!opts.silent) playAlertSound(type);
  const el = document.createElement('div'); el.className = 'toast ' + type; el.setAttribute('role', type === 'err' || type === 'out' ? 'alert' : 'status');
  el.innerHTML = '<svg class="ic t-ic" aria-hidden="true"><use href="#i-' + icon + '"/></svg><span class="t-msg"></span>';
  el.querySelector('.t-msg').textContent = msg;
  const close = () => { el.classList.add('leaving'); setTimeout(() => { el.remove(); syncToastClear(); }, 250); };
  if (opts.action) {
    const u = pushUndo(msg, opts.action); u.el = el;
    const b = document.createElement('button'); b.className = 't-act'; b.textContent = opts.label || 'Undo';
    b.onclick = (ev) => { ev.stopPropagation(); runUndo(u); };
    el.appendChild(b);
  }
  const x = document.createElement('button'); x.className = 't-x'; x.setAttribute('aria-label', 'Dismiss notification'); x.textContent = '×'; x.onclick = (ev) => { ev.stopPropagation(); close(); }; el.appendChild(x);
  if (!opts.action && !['err', 'out', 'low', 'exp'].includes(type)) el.dataset.soft = '1';   // routine messages clear on the next click anywhere
  wrap.appendChild(el);
  const all = wrap.querySelectorAll('.toast'); for (let i = 0; i < all.length - 3; i++) all[i].remove();   // keep at most 3 (closed Undo messages stay in the Undo button)
  syncToastClear();
  if (notifyAutoHide() || opts.duration) setTimeout(close, opts.duration || (opts.action ? 7000 : 3500));
}
function notifSettingsHtml() {
  return '<h4 class="idv-sub" style="margin-top:18px">Notifications</h4><label class="check" style="margin-bottom:8px"><input type="checkbox" id="notifSound" ' + (notifySoundOn() ? 'checked' : '') + '/> <span>Play a sound with every alert and notification<br><span class="hint-text">Two beeps = low stock (orange) · falling tones = out of stock (red) · chime = expiring (violet).</span></span></label><label class="check"><input type="checkbox" id="notifAutoHide" ' + (notifyAutoHide() ? 'checked' : '') + '/> <span>Hide pop-up messages automatically after a few seconds<br><span class="hint-text">Off = messages stay until you tap ×. Closed messages that had an Undo can still be undone with the Undo button at the top.</span></span></label>';
}
document.addEventListener('change', (e) => { if (e.target && e.target.id === 'notifSound') { localStorage.setItem(SOUND_KEY, e.target.checked ? '1' : '0'); if (e.target.checked) playAlertSound('ok', true); } });
document.addEventListener('change', (e) => { if (e.target && e.target.id === 'notifAutoHide') { localStorage.setItem(AUTOHIDE_KEY, e.target.checked ? '1' : '0'); toast('Pop-up messages ' + (e.target.checked ? 'will hide automatically' : 'will stay until closed'), 'info'); } });

let lowDismissedSig = null, lowToastSig = null, outDismissedSig = null, outToastSig = null, expDismissedSig = null, expToastSig = null;
const sigOf = (list) => list.map(([n]) => n).sort().join('|');
// Banners stack at the top: out of stock (red) · low stock (orange) · expiring (violet)
function layoutBanners() {
  let top = 0;
  ['outStockBanner', 'lowStockBanner', 'expiryBanner'].forEach((id) => { const b = byId(id); if (b && !b.hidden) { b.style.top = top + 'px'; top += 52; } });
  document.body.style.setProperty('--banner-h', top + 'px');
  document.body.classList.toggle('has-expiry-banner', !!(byId('expiryBanner') && !byId('expiryBanner').hidden));
}
function checkLowStockNotify() {
  const all = lowStockItems(), out = all.filter(([, q]) => q <= 0), low = all.filter(([, q]) => q > 0);
  updateStockButtons(all.length, out.length);
  const ob = byId('outStockBanner'), ot = byId('outStockBannerText');
  if (ob && ot) {
    if (!out.length) { ob.hidden = true; outDismissedSig = outToastSig = null; }
    else {
      const sig = sigOf(out);
      ot.textContent = 'Out of stock: ' + out.slice(0, 4).map(([n]) => n).join(' · ') + (out.length > 4 ? ' · +' + (out.length - 4) + ' more' : '') + ' — tap to restock';
      ob.hidden = outDismissedSig === sig;
      if (outToastSig !== sig) { outToastSig = sig; playAlertSound('out'); }   // banner only — no duplicate pop-up
    }
  }
  const banner = byId('lowStockBanner'), text = byId('lowStockBannerText');
  if (banner && text) {
    if (!low.length) { banner.hidden = true; lowDismissedSig = lowToastSig = null; }
    else {
      const sig = sigOf(low);
      text.textContent = 'Low stock: ' + low.slice(0, 4).map(([n, q]) => n + ' (' + q + ')').join(' · ') + (low.length > 4 ? ' · +' + (low.length - 4) + ' more' : '') + ' — tap to open';
      banner.hidden = lowDismissedSig === sig;
      if (lowToastSig !== sig) { lowToastSig = sig; playAlertSound('low'); }   // banner only — no duplicate pop-up
    }
  }
  checkExpiryNotify();
}
function dismissLowStockBanner() { lowDismissedSig = sigOf(lowStockItems().filter(([, q]) => q > 0)); const b = byId('lowStockBanner'); if (b) b.hidden = true; layoutBanners(); }
function dismissOutStockBanner() { outDismissedSig = sigOf(outOfStockItems()); const b = byId('outStockBanner'); if (b) b.hidden = true; layoutBanners(); }
function checkExpiryNotify() {
  const expiring = getExpiringProducts(), banner = byId('expiryBanner'), text = byId('expiryBannerText');
  if (!banner || !text) return layoutBanners();
  if (!expiring.length) { banner.hidden = true; expDismissedSig = expToastSig = null; return layoutBanners(); }
  const sig = expiring.map((p) => p.kind + ':' + p.name).sort().join('|');
  const bits = expiring.slice(0, 3).map((p) => { const tag = p.kind === 'ingredient' ? ' [stock]' : ''; return p.name + tag + (p.daysLeft < 0 ? ' (EXPIRED)' : p.daysLeft === 0 ? ' (today)' : ' (' + p.daysLeft + 'd)'); });
  text.textContent = 'Expiring soon: ' + bits.join(' · ') + (expiring.length > 3 ? ' +' + (expiring.length - 3) + ' more' : '') + ' — tap to view';
  banner.hidden = expDismissedSig === sig;
  if (expToastSig !== sig) { expToastSig = sig; playAlertSound('exp'); }   // banner only — no duplicate pop-up
  layoutBanners();
}
function dismissExpiryBanner() { expDismissedSig = getExpiringProducts().map((p) => p.kind + ':' + p.name).sort().join('|'); const b = byId('expiryBanner'); if (b) b.hidden = true; layoutBanners(); }

// Routine ("saved", "added"…) messages disappear on the next click anywhere; errors and Undo messages stay until you close them.
document.addEventListener('click', () => { document.querySelectorAll('.toast[data-soft]').forEach((t) => t.remove()); syncToastClear(); }, true);
document.addEventListener('DOMContentLoaded', () => { ensureIngList(); });

// =====================================================================
// INGREDIENT PICKER — type to search, works on phones/tablets too (replaces the browser's datalist)
// =====================================================================
function attachIngCombo(input) {
  if (!input || input._combo) return; input._combo = true;
  input.removeAttribute('list'); input.setAttribute('role', 'combobox'); input.setAttribute('aria-autocomplete', 'list'); input.setAttribute('aria-expanded', 'false');
  const wrap = document.createElement('span'); wrap.className = 'combo-wrap';
  input.parentNode.insertBefore(wrap, input); wrap.appendChild(input);
  const list = document.createElement('ul'); list.className = 'combo-list'; list.setAttribute('role', 'listbox'); list.hidden = true; wrap.appendChild(list);
  let items = [], active = -1;
  const pick = (name) => {
    input.value = name; hide();
    input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const hide = () => { list.hidden = true; active = -1; input.setAttribute('aria-expanded', 'false'); };
  const show = () => {
    const raw = cleanName(input.value).toLowerCase(), k = ingKey(raw);
    const names = Object.keys(inventory).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    items = !raw ? names : names.filter((n) => n.toLowerCase().includes(raw) || (k && ingKey(n).includes(k)))
      .sort((a, b) => (b.toLowerCase().startsWith(raw) ? 1 : 0) - (a.toLowerCase().startsWith(raw) ? 1 : 0));
    items = items.slice(0, 50);
    if (!items.length) { list.innerHTML = '<li class="combo-empty">No ingredient matches “' + escH(input.value) + '”</li>'; list.hidden = false; return; }
    list.innerHTML = items.map((n, i) => { const q = inventory[n], low = q <= minFor(n);
      return '<li role="option" data-i="' + i + '"' + (i === active ? ' class="active"' : '') + '><span>' + escH(n) + '</span><small class="' + (q <= 0 ? 'warn-txt' : low ? 'combo-low' : '') + '">' + withUnit(q, n) + ' in stock</small></li>'; }).join('');
    list.hidden = false; input.setAttribute('aria-expanded', 'true');
  };
  input.addEventListener('focus', show);
  input.addEventListener('input', () => { active = -1; show(); });
  input.addEventListener('blur', () => setTimeout(hide, 150));
  list.addEventListener('mousedown', (e) => { const li = e.target.closest('li[data-i]'); if (!li) return; e.preventDefault(); pick(items[+li.dataset.i]); });
  input.addEventListener('keydown', (e) => {
    if (list.hidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { show(); return; }
    if (list.hidden) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(items.length - 1, active + 1); show(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); show(); }
    else if (e.key === 'Enter' && active >= 0 && items[active]) { e.preventDefault(); pick(items[active]); }
    else if (e.key === 'Escape') { e.stopPropagation(); hide(); }
    const a = list.querySelector('li.active'); if (a && a.scrollIntoView) a.scrollIntoView({ block: 'nearest' });
  });
}

// =====================================================================
// VOID / UNDO A SALE — puts the ingredients back; the sale stays in the records marked "Voided"
// =====================================================================
function saleUsage(sale) { return sale.used && typeof sale.used === 'object' ? sale.used : ingredientsNeeded((sale.items || []).map((i) => ({ id: i.id, qty: i.qty, size: i.size, opts: i.opts || null }))); }
function refreshAfterSaleChange() {
  afterInventoryChange();
  if (byId('salesHistoryModal') && byId('salesHistoryModal').classList.contains('show')) renderSalesHistory();
  if (byId('todayScreen') && byId('todayScreen').classList.contains('active')) buildTodayPage();
  if (byId('dashScreen') && byId('dashScreen').classList.contains('active')) buildDashboard();
  if (typeof renderHistory === 'function') renderHistory();
}
function finishStockWrites() {
  clearTimeout(_stockPushTimer);
  if (stockLogsPending.size || stockLogsRemoved.size) pushInventoryToServer();
  return stockWrite;
}

async function syncSaleStatus(sale, voided) {
  const active = session;
  try {
    await saleWrites.get(sale.id);
    await finishStockWrites();
    if (session !== active) return false;
    await sharedWrite('/api/sales/' + sale.id + '/status', { voided, usage: saleUsage(sale) });
    await pullSharedState();
    return session === active;
  } catch (error) { toast(error.message, 'err'); return false; }
}

async function voidSale(id, opts) {
  if (!isOwner()) return;
  opts = opts || {};
  const all = getSalesList(), sale = all.find((s) => String(s.id) === String(id));
  if (!sale) { toast('Sale not found', 'err'); return; }
  if (sale.voided) { toast((sale.order_no || 'Sale') + ' is already voided', 'info'); return; }
  if ((sale.returns || []).length) { toast((sale.order_no || 'Sale') + ' already has a remake/refund — use Waste/Return for the rest instead of Void', 'err'); return; }
  if (!opts.reopen && !confirm('Void ' + (sale.order_no || 'this sale') + ' (₱' + Number(sale.total).toFixed(2) + ')? Its ingredients go back into stock and it is left out of the sales totals.')) return;
  if (sharedMode) {
    if (!await syncSaleStatus(sale, true)) return;
  } else {
    Object.entries(saleUsage(sale)).forEach(([ing, q]) => {
      if (inventory[ing] === undefined) return;
      inventory[ing] = fmtQty(inventory[ing] + q);
      logStockChange(ing, q, 'void', (sale.order_no || 'Sale') + ' voided');
    });
    sale.voided = { by: session ? session.username : 'user', time: new Date().toISOString() };
    setSalesList(all); saveInventory();
  }
  if (opts.reopen) {          // "Undo sale" right after paying: put the items back on the ticket so it can be fixed
    order = (sale.items || []).map((i) => Object.assign({}, i)).concat(order); renderOrder();
    const rm = byId('receiptModal'); if (rm) rm.classList.remove('show');
  }
  refreshAfterSaleChange();
  toast((sale.order_no || 'Sale') + ' voided' + (opts.reopen ? ' — items are back on the order' : ''), 'ok', { label: 'Undo', action: () => {
    if (opts.reopen) { const k = (i) => i.id + '|' + i.size + '|' + (i.sugar || '') + '|' + JSON.stringify(i.opts || null); const ids = new Set((sale.items || []).map(k)); order = order.filter((i) => !ids.has(k(i))); renderOrder(); }
    unvoidSale(sale.id, true);
  } });
}
async function unvoidSale(id, silent) {
  if (!isOwner()) return;
  const all = getSalesList(), sale = all.find((s) => String(s.id) === String(id));
  if (!sale || !sale.voided) return;
  if (sharedMode) {
    if (!await syncSaleStatus(sale, false)) return;
  } else {
    const use = saleUsage(sale), short = Object.entries(use).filter(([ing, q]) => inventory[ing] !== undefined && inventory[ing] + 1e-9 < q);
    if (short.length) { toast('Cannot restore ' + (sale.order_no || 'sale') + ' — not enough ' + short.map(([n]) => n).join(', ') + ' left', 'err'); return; }
    Object.entries(use).forEach(([ing, q]) => { if (inventory[ing] === undefined) return; inventory[ing] = Math.max(0, fmtQty(inventory[ing] - q)); logStockChange(ing, -q, 'sale', (sale.order_no || 'Sale') + ' restored'); });
    delete sale.voided;
    setSalesList(all); saveInventory();
  }
  refreshAfterSaleChange();
  if (!silent) toast((sale.order_no || 'Sale') + ' restored', 'ok');
}


// =====================================================================
// v14 WASTE / RETURN (product returns) — a made drink/food that the customer gives back.
//   The cashier opens POS → Waste/Return, types the TIN printed on the receipt, picks the item(s) and chooses:
//     REMAKE → make it again for free: the ingredients + cup are deducted AGAIN, no money changes hands
//     REFUND → give the money back: the refund comes off the sale; the ingredients were already used (recorded as product waste)
//   These are kept apart from spoiled stock (Restock → Waste), and have their own filter in Stock History.
// =====================================================================
const RETURN_REASONS = ['Wrong order / wrong flavor', 'Wrong sugar level or size', 'Customer complaint (taste / quality)', 'Spilled / damaged', 'Other'];
const retAction = (r) => r.action || 'refund';   // v13 returns had no action → they were refunds
const saleRefunds = (s) => (s.returns || []).reduce((t, r) => t + (+r.refund || 0), 0);
function saleNet(s) { return s.voided ? 0 : fmtQty((+s.total || 0) - saleRefunds(s)); }
function returnedQty(s, i) { return (s.returns || []).reduce((t, r) => t + (r.lines || []).filter((l) => l.i === i).reduce((a, l) => a + l.qty, 0), 0); }
let _wrSale = null, _wrAction = 'remake';

function openWasteReturn(saleId) {
  if (typeof checkExpiry === 'function' && !checkExpiry()) return;
  closeAllModals();
  ['posScreen', 'dashScreen', 'mgmtScreen', 'todayScreen'].forEach((id) => { const el = byId(id); if (el) el.classList.remove('active'); });
  byId('wasteScreen').classList.add('active');
  const c = byId('clockWaste'); if (c) c.textContent = (byId('clock') || {}).textContent || '';
  byId('wrError').hidden = true;
  if (saleId != null) { const s = getSalesList().find((x) => String(x.id) === String(saleId)); if (s) { byId('wrTin').value = s.tin || s.order_no || ''; showReturnOrder(s.id); } }
  else { byId('wrTin').value = ''; byId('wrMatches').innerHTML = ''; byId('wrOrderCard').hidden = true; _wrSale = null; setTimeout(() => byId('wrTin').focus(), 50); }
  renderWrHistory();
}
function backToPOSFromWaste() { byId('wasteScreen').classList.remove('active'); byId('posScreen').classList.add('active'); }

// TIN on the receipt, e.g. 000-000-000-000123. Typing only the last digits (123) or the order number (ORD-001001) also works.
function findSalesByTin(text) {
  const q = String(text || '').trim().toLowerCase(), digits = q.replace(/\D/g, '');
  if (!q) return [];
  return getSalesList().filter((s) => {
    const tin = String(s.tin || '').replace(/\D/g, ''), ord = String(s.order_no || '').toLowerCase();
    return (digits && tin && (tin === digits || (digits.length <= 6 && tin.endsWith(digits.padStart(6, '0'))))) || (ord && (ord === q || ord.replace(/\D/g, '') === digits && /^ord/i.test(q)));
  }).sort((a, b) => new Date(b.time) - new Date(a.time));
}
function findReturnReceipt(e) {
  if (e) e.preventDefault();
  const found = findSalesByTin(byId('wrTin').value), box = byId('wrMatches');
  byId('wrOrderCard').hidden = true; _wrSale = null; byId('wrError').hidden = true;
  if (!cleanName(byId('wrTin').value)) { box.innerHTML = '<p class="warn-txt">Type the TIN printed on the receipt.</p>'; return false; }
  if (!found.length) { box.innerHTML = '<p class="warn-txt">No receipt with that TIN. Check the number on the receipt (e.g. 000-000-000-000123).</p>'; return false; }
  if (found.length === 1) { box.innerHTML = ''; showReturnOrder(found[0].id); return false; }
  box.innerHTML = '<p class="hint-text">More than one receipt matches — pick one:</p>' + found.slice(0, 8).map((s) =>
    '<button type="button" class="wr-match" onclick="showReturnOrder(' + Number(s.id) + ')"><b>' + escH(s.tin || '') + '</b> · ' + escH(s.order_no || '') + ' · ' + new Date(s.time).toLocaleString('en-PH', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' · ₱' + Number(s.total).toFixed(2) + '</button>').join('');
  return false;
}
function showReturnOrder(id) {
  const sale = getSalesList().find((s) => String(s.id) === String(id)); if (!sale) return;
  const rs = byId('wrReason'); if (!rs.options.length) rs.innerHTML = RETURN_REASONS.map((r) => '<option>' + escH(r) + '</option>').join('');
  byId('wrMatches').innerHTML = '';
  const card = byId('wrOrderCard'); card.hidden = false; _wrSale = sale.id;
  byId('wrOrderTitle').textContent = (sale.order_no || 'Order') + ' · TIN ' + (sale.tin || '—');
  byId('wrOrderMeta').textContent = new Date(sale.time).toLocaleString('en-PH', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' · ' + sale.method + ' · ₱' + Number(sale.total).toFixed(2) + (saleRefunds(sale) ? ' (₱' + saleRefunds(sale).toFixed(2) + ' already refunded)' : '') + ' · cashier ' + (sale.roleLabel || sale.user || '—');
  if (sale.voided) {
    byId('wrLines').innerHTML = '<p class="warn-txt">This sale was voided — nothing can be returned.</p>'; byId('wrForm').hidden = true; return;
  }
  const rows = (sale.items || []).map((it, i) => ({ it, i, left: it.qty - returnedQty(sale, i) }));
  byId('wrForm').hidden = !rows.some((r) => r.left > 0);
  byId('wrLines').innerHTML = rows.map(({ it, i, left }) =>
    '<div class="ret-line' + (left > 0 ? '' : ' is-done') + '"><div class="ret-name"><b>' + escH(it.name) + '</b> <small>' + escH(it.size ? sizeLabel(it.size) : '') + (it.sugar ? ' · ' + escH(it.sugar) + '% sugar' : '') + '</small><br><small class="hint-text">₱' + Number(it.price).toFixed(2) + ' each · ' + (left > 0 ? left + ' of ' + it.qty + ' can be returned' : 'already returned') + '</small></div>' +
    (left > 0 ? '<div class="ret-step"><button type="button" onclick="stepReturn(' + i + ',-1)" aria-label="Less">−</button><input type="number" id="retQty' + i + '" data-i="' + i + '" data-max="' + left + '" data-price="' + it.price + '" min="0" max="' + left + '" value="' + (rows.length === 1 && left === 1 ? 1 : 0) + '" oninput="updateWrSummary()" aria-label="How many ' + escH(it.name) + '" /><button type="button" onclick="stepReturn(' + i + ',1)" aria-label="More">+</button></div>' : '') + '</div>').join('');
  setWrAction(_wrAction); byId('wrReason').value = RETURN_REASONS[0]; byId('wrNote').value = ''; byId('wrError').hidden = true;
  updateWrSummary();
}
function setWrAction(a) {
  _wrAction = a === 'refund' ? 'refund' : 'remake';
  document.querySelectorAll('#wrActions .wr-act').forEach((b) => { const on = b.dataset.act === _wrAction; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
  updateWrSummary();
}
function stepReturn(i, d) { const el = byId('retQty' + i); el.value = Math.min(+el.dataset.max, Math.max(0, (parseInt(el.value, 10) || 0) + d)); updateWrSummary(); }
function wrPicked() {
  return [...document.querySelectorAll('#wrLines input[data-i]')].map((el) => ({ i: +el.dataset.i, qty: Math.min(+el.dataset.max, Math.max(0, parseInt(el.value, 10) || 0)), price: +el.dataset.price })).filter((l) => l.qty > 0);
}
function updateWrSummary() {
  const el = byId('wrSummary'); if (!el) return;
  const picked = wrPicked(), amount = picked.reduce((t, l) => t + l.qty * l.price, 0), n = picked.reduce((t, l) => t + l.qty, 0);
  el.textContent = !picked.length ? 'Choose how many of each item the customer is returning.'
    : _wrAction === 'remake' ? 'Remake ' + n + ' item' + (n === 1 ? '' : 's') + ' for free — ingredients and cup are used again. No refund.'
    : 'Refund ₱' + amount.toFixed(2) + ' to the customer — taken off this sale. The returned item is recorded as product waste.';
  byId('wrSave').textContent = _wrAction === 'remake' ? 'Save remake' : 'Save refund';
}
async function saveWasteReturn() {
  const all = getSalesList(), sale = all.find((s) => String(s.id) === String(_wrSale)), err = byId('wrError');
  const fail = (m) => { err.textContent = m; err.hidden = false; return false; };
  err.hidden = true;
  if (!sale) return fail('Find the receipt first.');
  const picked = wrPicked(); if (!picked.length) return fail('Set how many of an item the customer is returning.');
  const action = _wrAction, reason = byId('wrReason').value, note = cleanName(byId('wrNote').value).slice(0, 120);
  if (reason === 'Other' && !note) return fail('Type the reason (Other).');
  const lineReq = picked.map((l) => { const it = sale.items[l.i]; return { id: it.id, qty: l.qty, size: it.size, opts: it.opts || null }; });
  if (action === 'remake') { const sh = shortagesFor(lineReq); if (sh.length) return fail('Cannot remake — ' + shortageText(sh).replace(/^Not enough stock — /, 'not enough ') + '. Choose Refund instead or restock first.'); }
  const lines = picked.map((l) => { const it = sale.items[l.i]; return { i: l.i, qty: l.qty, name: it.name, size: it.size || null, amount: fmtQty(l.qty * it.price) }; });
  const usage = ingredientsNeeded(lineReq);
  const ret = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), time: new Date().toISOString(), by: session ? session.username : 'user',
    lines, action, refund: action === 'refund' ? fmtQty(lines.reduce((t, l) => t + l.amount, 0)) : 0, reason, note, usage };
  const label = sale.order_no || 'Sale', what = lines.map((l) => l.qty + 'x ' + l.name + (l.size ? ' (' + sizeLabel(l.size) + ')' : '')).join(', ');
  const save = byId('wrSave'); if (save.disabled) return false; save.disabled = true;
  try {
    if (sharedMode) {
      const active = session;
      try {
        await saleWrites.get(sale.id); await finishStockWrites();
        if (session !== active) return false;
        await sharedWrite('/api/sales/' + sale.id + '/return', ret);
        await pullSharedState();
      } catch (e) { return fail(e.message); }
    } else {
      Object.entries(usage).forEach(([ing, q]) => {
        if (inventory[ing] === undefined) return;
        const why = reason + (note ? ': ' + note : '');
        if (action === 'remake') { inventory[ing] = Math.max(0, fmtQty(inventory[ing] - q)); logStockChange(ing, -q, 'return_remake', 'Remake for ' + label + ' (' + what + ') · ' + why); }
        else logStockChange(ing, 0, 'return_refund', 'Refunded ' + label + ' (' + what + ') · ' + why + ' — already used when sold', { wasted: q });
      });
      sale.returns = (sale.returns || []).concat([ret]);
      setSalesList(all); saveInventory();
    }
  } finally { save.disabled = false; }
  refreshAfterSaleChange();
  showReturnOrder(sale.id); renderWrHistory();
  toast(action === 'remake' ? 'Remake saved · ' + what + ' (' + label + ')' : 'Refund ₱' + ret.refund.toFixed(2) + ' saved · ' + what + ' (' + label + ')', 'ok');
  checkLowStockNotify();
  return false;
}
// Every product return, newest first (the "Waste / Return" record — separate from spoiled stock)
function allProductReturns() {
  const out = [];
  getSalesList().forEach((s) => (s.returns || []).forEach((r) => (r.lines || []).forEach((l) => out.push({ s, r, l }))));
  return out.sort((a, b) => new Date(b.r.time) - new Date(a.r.time));
}
function renderWrHistory() {
  const el = byId('wrHistory'); if (!el) return;
  const f = (byId('wrHistFilter') || {}).value || 'all', q = ((byId('wrHistSearch') || {}).value || '').trim().toLowerCase();
  const rows = allProductReturns().filter(({ s, r, l }) => (f === 'all' || retAction(r) === f) &&
    (!q || [s.tin, s.order_no, l.name, r.reason, r.note, r.by].join(' ').toLowerCase().includes(q)));
  const today = allProductReturns().filter(({ r }) => new Date(r.time).toDateString() === new Date().toDateString());
  const sum = (list, a) => list.filter((x) => retAction(x.r) === a).reduce((t, x) => t + x.l.qty, 0);
  byId('wrToday').textContent = 'Today: ' + sum(today, 'remake') + ' remade · ' + sum(today, 'refund') + ' refunded (₱' + today.filter((x) => retAction(x.r) === 'refund').reduce((t, x) => t + (+x.l.amount || 0), 0).toFixed(2) + ')';
  el.innerHTML = rows.length ? '<table><thead><tr><th>When</th><th>TIN / Order</th><th>Item</th><th>Qty</th><th>Action</th><th>Reason</th><th>Amount</th><th>By</th></tr></thead><tbody>' +
    rows.slice(0, 200).map(({ s, r, l }) => '<tr><td>' + new Date(r.time).toLocaleString('en-PH', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + '</td><td style="font-size:.8rem"><span style="font-family:monospace">' + escH(s.tin || '—') + '</span><br>' + escH(s.order_no || '') + '</td><td>' + escH(l.name) + (l.size ? ' <small>' + escH(sizeLabel(l.size)) + '</small>' : '') + '</td><td>' + l.qty + '</td><td>' +
      (retAction(r) === 'remake' ? '<span class="pill wr-remake">Remake</span>' : '<span class="pill wr-refund">Refund</span>') + '</td><td style="font-size:.82rem;max-width:200px">' + escH((r.reason || '—') + (r.note ? ' — ' + r.note : '')) + '</td><td>' + (retAction(r) === 'refund' ? '₱' + Number(l.amount || 0).toFixed(2) : '<small class="hint-text">free</small>') + '</td><td>' + escH(r.by || '—') + '</td></tr>').join('') + '</tbody></table>'
    : '<div class="empty-block"><span class="empty-ico">🧋</span>No ' + (f === 'all' ? 'returned products' : f + 's') + ' recorded yet</div>';
}

// =====================================================================
// ORDER-TIME CHOICES — e.g. Java or Garlic rice, nugget dip, burger side. The pick is deducted from stock (1 each).
// =====================================================================
function openOptionPicker(product, size, price, sugar) {
  let m = byId('optModal');
  if (!m) { m = document.createElement('div'); m.id = 'optModal'; m.className = 'modal'; m.innerHTML = '<div class="modal-box"><h3 id="optTitle"></h3><div id="optGroups"></div><p id="optErr" class="error-msg" hidden></p><div style="margin-top:14px;display:flex;gap:8px"><button type="button" class="btn-primary" id="optAdd">Add to order</button><button type="button" class="modal-close" onclick="closeAllModals()">Cancel</button></div></div>'; document.body.appendChild(m); }
  const picks = {};
  byId('optTitle').textContent = product.name + (size && size !== 'REG' ? ' · ' + sizeLabel(size) : '');
  byId('optErr').hidden = true;
  byId('optGroups').innerHTML = product.options.map((g, gi) => '<h4 class="idv-sub">Choose ' + escH(g.label) + '</h4><div class="size-grid opt-grid">' +
    g.choices.map((c) => { const sh = shortagesFor(orderLines([{ id: product.id, qty: 1, size, opts: { [g.label]: c } }]));
      return '<button type="button" class="size-btn' + (sh.length ? ' oos' : '') + '" data-g="' + gi + '" data-c="' + escH(c) + '"' + (sh.length ? ' disabled' : '') + '><span class="sz">' + escH(c) + '</span><span class="sz-price">' + (sh.length ? 'Out of stock' : withUnit(inventory[c] || 0, c) + ' left') + '</span></button>'; }).join('') + '</div>').join('');
  byId('optGroups').querySelectorAll('button[data-c]').forEach((b) => { b.onclick = () => {
    const g = product.options[+b.dataset.g]; picks[g.label] = b.dataset.c;
    byId('optGroups').querySelectorAll('button[data-g="' + b.dataset.g + '"]').forEach((x) => x.classList.toggle('selected', x === b));
    if (product.options.every((gg) => picks[gg.label])) byId('optAdd').click();   // one group: add straight away
  }; });
  byId('optAdd').onclick = () => {
    const missing = product.options.filter((g) => !picks[g.label]).map((g) => g.label);
    if (missing.length) { byId('optErr').textContent = 'Choose ' + missing.join(' and ') + '.'; byId('optErr').hidden = false; return; }
    m.classList.remove('show'); addItem(product, size, price, sugar, Object.assign({}, picks));
  };
  // close any size/sugar dialog that led here, then show the choices
  ['sizeModal', 'sugarModal'].forEach((id) => { const x = byId(id); if (x) x.classList.remove('show'); });
  m.classList.add('show');
}

// v13: runs after every constant above exists (cups + straws, liter units — once)
ensureV13Seed();
