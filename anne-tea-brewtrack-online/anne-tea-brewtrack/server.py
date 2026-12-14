"""
AnneTea BrewTrack - Shared backend for multi-device use
Run on the main PC:  python server.py
Then on laptop/tablet open:  http://THIS-PC-IP:5000
All devices share the same sales, inventory, and history.

Online (Render, see DEPLOY.md): started by  gunicorn server:app  with these environment variables:
  SHOP_KEY       password every device types once before it can read or save shop data
  DATABASE_URL   free Postgres (e.g. Neon) so data is kept when the free server sleeps or restarts
  BREVO_API_KEY + MAIL_FROM   password-reset emails over HTTPS (free hosts block Gmail SMTP)
"""
from flask import Flask, request, jsonify, send_from_directory, abort, g
from itsdangerous import BadData, URLSafeTimedSerializer
import base64, binascii, hashlib, math, hmac, json, os, re, secrets, smtplib, ssl, threading, time, urllib.request, urllib.error
from datetime import datetime, timezone
from email.message import EmailMessage
from pathlib import Path

try:
    from flask_cors import CORS
except ImportError:
    CORS = None

ROOT = Path(__file__).resolve().parent
DATA_FILE = ROOT / 'shared_data.json'

def load_env_file(path):
    """Read NAME=value lines from .env next to server.py (no extra packages needed).
    Values already set in the real environment win."""
    if not path.exists():
        return False
    for raw in path.read_text(encoding='utf-8').splitlines():
        line = raw.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        name, value = line.split('=', 1)
        name, value = name.strip(), value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in '"\'':
            value = value[1:-1]
        if name and name not in os.environ:
            os.environ[name] = value
    return True

ENV_LOADED = load_env_file(ROOT / '.env')
app = Flask(__name__, static_folder=None)
if CORS:
    CORS(app)

SESSION_SECONDS = 5 * 60 * 60
SESSIONS = {}
LOGIN_ATTEMPTS = {}
ROLES = {'owner': 'Owner', 'co_owner': 'Co-owner', 'staff': 'Staff'}
IDENTITY_FIELDS = {'fullName', 'idVerified', 'verificationId', 'faceTemplate', 'faceTemplateAt',
                   'faceLogin', 'idDeletedAt', 'idDeletedBy'}
DEMO_HASH = 'f981d29e764c7051b2e6dfa7a11e5801e471cf532f76d348aeafde1e2eb9af2c'

DEFAULT = {
    "sales": [],
    "inventory": None,
    "stock_logs": [],
    "stock_logs_removed": [],
    "accounts": None,
    "catalog": None,
    "ingredient_expiry": {},
    "ingredient_min": {},
    "ingredient_unit": {},
    "ingredient_meta": {},
    "product_expiry": {},
    "custom_products": [],
    "verifications": []
}

DATA_LOCK = threading.RLock()   # one writer at a time: devices save sales/stock at the same moment

def locked(fn):
    from functools import wraps
    @wraps(fn)
    def inner(*a, **k):
        with DATA_LOCK:
            return fn(*a, **k)
    return inner

# ---------------------------------------------------------------------------
# STORAGE: Postgres when DATABASE_URL is set (online), otherwise shared_data.json (shop PC)
# ---------------------------------------------------------------------------
DATABASE_URL = os.environ.get('DATABASE_URL', '').strip()
_pg = None

def _db():
    global _pg
    import psycopg2
    if _pg is None or _pg.closed:
        _pg = psycopg2.connect(DATABASE_URL, connect_timeout=15)
        _pg.autocommit = True
        with _pg.cursor() as c:
            c.execute('CREATE TABLE IF NOT EXISTS brewtrack_state (id INT PRIMARY KEY, data TEXT NOT NULL, updated TIMESTAMPTZ DEFAULT now())')
    return _pg

def _db_run(fn):
    """Run fn(cursor); reconnect once if the database dropped the idle connection (free databases sleep)."""
    with DATA_LOCK:
        for attempt in (1, 2):
            try:
                with _db().cursor() as c:
                    return fn(c)
            except Exception:
                global _pg
                try: _pg.close()
                except Exception: pass
                _pg = None
                if attempt == 2:
                    raise

OWNER_EMAIL = 'jescahernandez9@gmail.com'
OLD_OWNER_EMAILS = {'', 'owner.annetea@gmail.com'}

def _migrate(data):
    """v9: the owner account's Gmail is now jescahernandez9@gmail.com (replaces the old placeholder)."""
    if data.get('accounts') is None:
        data['accounts'] = {
            user: {'pass': DEMO_HASH, 'role': role, 'name': ROLES[role], 'email': email}
            for user, role, email in (
                ('owner', 'owner', OWNER_EMAIL),
                ('coowner', 'co_owner', 'coowner.annetea@gmail.com'),
                ('staff', 'staff', 'staff.annetea@gmail.com'),
            )
        }
    old_hash = hashlib.sha256(b'1234').hexdigest()
    for account in data['accounts'].values():
        if account.get('pass') == old_hash:
            account['pass'] = DEMO_HASH
    owner = data['accounts'].get('owner')
    if isinstance(owner, dict) and str(owner.get('email') or '').strip().lower() in OLD_OWNER_EMAILS:
        owner['email'] = OWNER_EMAIL
    return data

def load_data():
    return _migrate(_load_data())

def _load_data():
    if DATABASE_URL:
        def get(c):
            c.execute('SELECT data FROM brewtrack_state WHERE id = 1'); return c.fetchone()
        row = _db_run(get)
        data = json.loads(row[0]) if row else {}
        for k, v in DEFAULT.items():
            data.setdefault(k, json.loads(json.dumps(v)))
        return data
    if DATA_FILE.exists():
        with DATA_LOCK, open(DATA_FILE, 'r', encoding='utf-8') as f:
            data = json.load(f)
        for k, v in DEFAULT.items():
            data.setdefault(k, v)
        return data
    return dict(DEFAULT)

def save_data(data):
    if DATABASE_URL:
        txt = json.dumps(data, ensure_ascii=False)
        _db_run(lambda c: c.execute('INSERT INTO brewtrack_state (id, data, updated) VALUES (1, %s, now()) '
                                    'ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated = now()', (txt,)))
        return
    # write to a temp file, then swap it in, so a reader never sees a half-written file
    tmp = DATA_FILE.with_suffix('.tmp')
    with DATA_LOCK:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
        os.replace(tmp, DATA_FILE)

def merge_stock_logs(db, incoming, removed):
    """Stock history is merged by entry id, never replaced as a whole list.
    So a device that sends an older copy (or saves a moment too early) cannot erase
    restocks saved by another device. Undone entries come in 'removed' and stay removed."""
    tomb = [str(x) for x in (db.get('stock_logs_removed') or [])]
    tset = set(tomb)
    for r in (removed or []):
        if str(r) not in tset:
            tomb.append(str(r)); tset.add(str(r))
    db['stock_logs_removed'] = tomb[-2000:]
    tset = set(db['stock_logs_removed'])
    by_id = {}
    for l in (db.get('stock_logs') or []):
        if isinstance(l, dict):
            by_id[str(l.get('id'))] = l
    for l in (incoming or []):
        if not isinstance(l, dict):
            continue
        k = str(l.get('id'))
        old = by_id.get(k)
        if old and old.get('photo') and not l.get('photo'):   # a device whose storage was full sends it without the photo
            l = dict(l, photo=old['photo'])
        by_id[k] = l
    logs = [l for k, l in by_id.items() if k not in tset]
    logs.sort(key=lambda l: str(l.get('time') or ''), reverse=True)
    db['stock_logs'] = logs[:500]

# ---------------------------------------------------------------------------
# Only the app's own page files are served. server.py, .env, shared_data.json, schema.sql, php/ ... are never sent.
# ---------------------------------------------------------------------------
STATIC_OK = {'.html', '.js', '.css', '.png', '.jpg', '.jpeg', '.svg', '.ico', '.webp', '.gif', '.woff', '.woff2'}

@app.route('/')
def index():
    return send_from_directory(ROOT, 'index.html')

@app.route('/<path:name>')
def static_files(name):
    p = Path(name)
    if name.startswith('api/') or any(part.startswith('.') for part in p.parts) or len(p.parts) != 1 or p.suffix.lower() not in STATIC_OK:
        abort(404)
    return send_from_directory(ROOT, name)

# ---------------------------------------------------------------------------
# SHOP KEY: when SHOP_KEY is set, every /api/ call must send it (header X-Shop-Key).
# Each device asks for it once and remembers it. Without it the shop data cannot be read or changed.
# ---------------------------------------------------------------------------
SHOP_KEY = os.environ.get('SHOP_KEY', '').strip()

@app.before_request
def require_shop_key():
    if not SHOP_KEY or not request.path.startswith('/api/') or request.path == '/api/health':
        return None
    sent = request.headers.get('X-Shop-Key', '')
    if not hmac.compare_digest(sent.encode('utf-8'), SHOP_KEY.encode('utf-8')):
        return jsonify({"ok": False, "error": "shop_key_required"}), 401
    return None

@app.route('/api/key-check')
def key_check():
    return jsonify({"ok": True})

@app.route('/api/health')
def health():
    return jsonify({"ok": True, "shared": True, "needs_key": bool(SHOP_KEY), "storage": "database" if DATABASE_URL else "file"})

def error(message, status):
    return jsonify(ok=False, error=message), status


def json_body():
    body = request.get_json(silent=True)
    return body if isinstance(body, dict) else {}


def stamp():
    return datetime.now(timezone.utc).isoformat()


@app.before_request
def require_session():
    path = request.path
    if not path.startswith('/api/') or path.startswith('/api/forgot/') or path in (
        '/api/health', '/api/key-check', '/api/session/login',
    ):
        return None
    token = request.headers.get('Authorization', '').removeprefix('Bearer ')
    with DATA_LOCK:
        current = SESSIONS.get(token)
        if not current or current['expires'] <= time.time():
            SESSIONS.pop(token, None)
            return error('Sign in again.', 401)
        account = load_data()['accounts'].get(current['user'])
        if not account or account.get('role') != current['role']:
            SESSIONS.pop(token, None)
            return error('Sign in again.', 401)
    g.token, g.user, g.role = token, current['user'], current['role']


def valid_hash(value):
    return isinstance(value, str) and re.fullmatch('[0-9a-f]{64}', value) is not None


def matches_password(account, value):
    return valid_hash(value) and hmac.compare_digest(account.get('pass', ''), value)


def visible_account(user, account):
    return {key: value for key, value in account.items() if key != 'pass' and
            (user == g.user or key not in ('faceTemplate', 'faceTemplateAt'))}


def face_key(account, secret):
    payload = account['pass'] + ':' + str(account.get('faceTemplateAt') or '')
    return hmac.new(secret.encode(), payload.encode(), hashlib.sha256).hexdigest()


@app.route('/api/session/login', methods=['POST'])
@locked
def login():
    body = json_body()
    user = str(body.get('username') or '').strip().lower()
    now = time.time()
    key = (request.remote_addr, user)
    for old in [key for key, (_, expiry) in LOGIN_ATTEMPTS.items() if expiry <= now]:
        LOGIN_ATTEMPTS.pop(old)
    attempts, until = LOGIN_ATTEMPTS.get(key, (0, now + 120))
    if attempts >= 5:
        return error('Too many attempts. Wait two minutes and try again.', 429)
    db = load_data()
    account = db['accounts'].get(user)
    matches = account and matches_password(account, body.get('passwordHash'))
    secret = db.get('auth_secret')
    device = body.get('deviceKey')
    if not matches and account and secret and account.get('faceLogin') and isinstance(device, str):
        serializer = URLSafeTimedSerializer(secret, salt='brewtrack-face-device')
        try:
            matches = serializer.loads(device, max_age=30 * 86400) == [user, face_key(account, secret)]
        except BadData:
            pass
    if not matches:
        LOGIN_ATTEMPTS[key] = (attempts + 1, until)
        return error('Invalid credentials. Sign in with your password.', 401)
    LOGIN_ATTEMPTS.pop(key, None)
    if not secret:
        secret = db['auth_secret'] = secrets.token_hex(32)
        save_data(db)
    for expired in [key for key, value in SESSIONS.items() if value['expires'] <= now]:
        SESSIONS.pop(expired)
    token = secrets.token_urlsafe(32)
    expires = now + SESSION_SECONDS
    SESSIONS[token] = {'user': user, 'role': account['role'], 'expires': expires}
    g.user = user
    device_key = URLSafeTimedSerializer(secret, salt='brewtrack-face-device').dumps([user, face_key(account, secret)])
    return jsonify(token=token, expires=int(expires * 1000), account=visible_account(user, account), deviceKey=device_key)


@app.route('/api/session/logout', methods=['POST'])
@locked
def logout():
    SESSIONS.pop(g.token, None)
    return jsonify(ok=True)


@app.route('/api/session/password', methods=['POST'])
def check_password():
    account = load_data()['accounts'].get(g.user) or {}
    if not matches_password(account, json_body().get('passwordHash')):
        return error('Invalid password.', 403)
    return jsonify(ok=True)


def visible_records(db):
    return [record for record in db['verifications'] if g.role == 'owner' or record.get('username') == g.user]


@app.route('/api/state', methods=['GET'])
def get_state():
    db = load_data()
    result = {key: db[key] for key in DEFAULT}
    result['accounts'] = {
        user: visible_account(user, account) for user, account in db['accounts'].items()
        if g.role == 'owner' or user == g.user
    }
    result['verifications'] = visible_records(db)
    if g.role != 'owner':
        result['verified_id_hashes'] = [
            record.get('idNumberHash') for record in db['verifications']
            if record.get('status') == 'verified' and record.get('username') in db['accounts']
        ]
    return jsonify(result)


def merge_verification(db, record):
    safe = {key: value for key, value in record.items()
            if key not in ('image', 'photo', 'face', 'descriptor', 'descriptors')}
    records = {item['id']: item for item in db['verifications']}
    if safe['id'] not in records or safe['status'] == 'deleted':
        records[safe['id']] = safe
    db['verifications'] = sorted(records.values(), key=lambda item: str(item.get('time', '')), reverse=True)[:500]


@app.route('/api/accounts/<user>', methods=['POST', 'DELETE'])
@locked
def account_api(user):
    db = load_data()
    accounts = db['accounts']
    current = accounts.get(user)
    owner = g.role == 'owner'
    if not owner and user != g.user:
        return error('Owner access required.', 403)
    if request.method == 'DELETE':
        if not owner or user in ('owner', g.user):
            return error('This account cannot be deleted.', 403)
        if user not in accounts:
            return error('Account not found.', 404)
        del accounts[user]
        save_data(db)
        return jsonify(ok=True)
    body = json_body()
    incoming, record = body.get('account'), body.get('verification')
    if not isinstance(incoming, dict) or not re.fullmatch(r'[a-z0-9_.-]{2,40}', user):
        return error('Invalid account.', 400)
    updated = dict(current or {})
    updated.update({key: value for key, value in incoming.items() if key in IDENTITY_FIELDS})
    role = incoming.get('role', updated.get('role'))
    if not owner and (not current or role != current.get('role')):
        return error('Only the Owner can change roles.', 403)
    if owner:
        if role not in ROLES or (user in ('owner', g.user) and role != 'owner'):
            return error('Invalid role.', 400)
        updated.update(role=role, name=ROLES[role], email=incoming.get('email') or '')
    password = incoming.get('pass')
    if password is not None:
        if not valid_hash(password) or (not owner and not matches_password(current, body.get('currentPasswordHash'))):
            return error('Password change denied.', 403)
        updated['pass'] = password
    if not updated.get('pass'):
        return error('Password required.', 400)
    was_verified = bool(current and current.get('idVerified'))
    if not current and not updated.get('idVerified'):
        return error('Verify the new account’s identity first.', 400)
    if updated.get('idVerified') and was_verified:
        for field in IDENTITY_FIELDS - {'faceLogin'}:
            if field in current:
                updated[field] = current[field]
            else:
                updated.pop(field, None)
    if was_verified and not updated.get('idVerified'):
        if not owner:
            return error('Only the Owner can delete a verified ID.', 403)
        rid = current.get('verificationId') or 'IDV-' + secrets.token_hex(8)
        when = stamp()
        old_record = next((item for item in db['verifications'] if item['id'] == rid), {})
        for field in ('faceTemplate', 'faceTemplateAt', 'fullName'):
            updated.pop(field, None)
        updated.update(faceLogin=False, verificationId='', idDeletedAt=when, idDeletedBy=g.user)
        merge_verification(db, {
            'id': rid, 'status': 'deleted', 'username': user, 'role': role,
            'time': old_record.get('time') or when, 'verifiedBy': old_record.get('verifiedBy', ''),
            'deletedAt': when, 'deletedBy': g.user, 'deleteMethod': 'owner (Accounts)',
            'reasons': ['Verified ID and face data deleted'],
        })
    elif updated.get('idVerified') and not was_verified:
        if (not isinstance(record, dict) or not record.get('id') or record.get('username') != user or
                record.get('status') != 'verified' or record['id'] != updated.get('verificationId')):
            return error('Verification record is required.', 400)
        if any(item.get('status') == 'verified' and item.get('idNumberHash') == record.get('idNumberHash')
               and item.get('username') in accounts for item in db['verifications']):
            return error('This ID is already verified for an account.', 409)
        merge_verification(db, dict(record, verifiedBy=g.user))
    accounts[user] = updated
    save_data(db)
    return jsonify(ok=True, account=visible_account(user, updated))


def catalog_products(catalog):
    return {product['id']: product for category in catalog['categories']
            for product in catalog['menu'].get(category['id'], [])}


@app.route('/api/state', methods=['POST'])
@locked
def post_state():
    if g.role not in ('owner', 'co_owner'):
        return error('Management access required.', 403)
    body = json_body()
    if set(body) != {'catalog'}:
        return error('Use the corresponding data endpoint.', 403)
    incoming = body['catalog']
    db = load_data()
    try:
        products = catalog_products(incoming)
        original = catalog_products(db['catalog']) if db['catalog'] else {}
    except (AttributeError, KeyError, TypeError):
        return error('Invalid catalog.', 400)
    if g.role != 'owner':
        for key, product in original.items():
            replacement = products.get(key)
            if not replacement or ((product.get('recipe') or product.get('options')) and
                                   not (replacement.get('recipe') or replacement.get('options'))):
                return error('Only the Owner can delete products and recipes.', 403)
    db['catalog'] = incoming
    save_data(db)
    return jsonify(ok=True)

@app.route('/api/sales', methods=['GET'])
def get_sales():
    return jsonify(load_data().get('sales', []))

@app.route('/api/sales', methods=['POST'])
@locked
def post_sale():
    db = load_data()
    sale = json_body()
    if sale.get('voided'):
        return error('Only the Owner can void a recorded sale.', 403)
    sale['user'] = g.user
    sale['roleLabel'] = ROLES[g.role]
    if not sale.get('id'):
        sale['id'] = int(datetime.now().timestamp() * 1000)
    if not sale.get('time'):
        sale['time'] = datetime.now().isoformat()
    # avoid duplicates
    ids = {s.get('id') for s in db['sales']}
    if sale['id'] not in ids:
        db['sales'].append(sale)
        save_data(db)
    return jsonify({"ok": True, "sale": sale})

def stock_entry(log_id, item, change, balance, reason, notes, expiry=None, photo=None):
    return {
        'id': log_id, 'ingredient': item, 'change': change, 'balance': balance, 'reason': reason,
        'notes': notes, 'expiry': expiry, 'photo': photo, 'user': g.user, 'time': stamp(),
    }


@app.route('/api/sales/<sale_id>/status', methods=['POST'])
@locked
def sale_status(sale_id):
    if g.role != 'owner':
        return error('Only the Owner can void or restore sales.', 403)
    db = load_data()
    sale = next((row for row in db['sales'] if str(row.get('id')) == sale_id), None)
    if sale is None:
        return error('Sale not found.', 404)
    body = json_body()
    voided = body.get('voided')
    if not isinstance(voided, bool):
        return error('Choose whether to void or restore the sale.', 400)
    if bool(sale.get('voided')) == voided:
        return jsonify(ok=True)
    if voided and sale.get('returns'):
        return error('This sale already has a remake or refund. Use Waste/Return for the rest instead of Void.', 409)
    usage = sale.get('used')
    if not isinstance(usage, dict):
        usage = body.get('usage', {})
    if not isinstance(usage, dict) or any(type(qty) not in (int, float) or not math.isfinite(qty) or qty < 0
                                          for qty in usage.values()):
        return error('Invalid ingredient quantities.', 400)
    inventory = db['inventory'] or {}
    items = {item: qty for item, qty in usage.items() if item in inventory}
    if not voided and any(inventory[item] + 1e-9 < qty for item, qty in items.items()):
        return error('There is not enough stock to restore this sale.', 409)
    logs = []
    for item, qty in items.items():
        change = qty if voided else -qty
        inventory[item] = max(0, round(inventory[item] + change, 2))
        notes = (sale.get('order_no') or 'Sale') + (' voided' if voided else ' restored')
        logs.append(stock_entry(secrets.token_hex(12), item, change, inventory[item],
                                'void' if voided else 'sale', notes))
    if voided:
        sale['voided'] = {'by': g.user, 'time': stamp()}
    else:
        sale.pop('voided', None)
    merge_stock_logs(db, logs, None)
    save_data(db)
    return jsonify(ok=True)


@app.route('/api/sales/<sale_id>/return', methods=['POST'])
@locked
def sale_return(sale_id):
    """v14 Waste/Return: a customer returned a product that was already made.
    action='remake' → make it again for free: ingredients + cup are deducted again (stock log 'return_remake').
    action='refund' → money back: the refund comes off the sale's net total; ingredients were already used
    (stock log 'return_refund' with change 0, for the record). Any signed-in cashier can do this."""
    db = load_data()
    sale = next((row for row in db['sales'] if str(row.get('id')) == sale_id), None)
    if sale is None:
        return error('Sale not found.', 404)
    if sale.get('voided'):
        return error('This sale is voided.', 409)
    body = json_body()
    ret_id, lines, usage = str(body.get('id') or '')[:40], body.get('lines'), body.get('usage')
    if not ret_id or any(str(r.get('id')) == ret_id for r in sale.get('returns') or []):
        return jsonify(ok=True)   # already saved (retry)
    action = body.get('action')
    if action not in ('remake', 'refund'):
        return error('Choose Remake or Refund.', 400)
    items = sale.get('items') or []
    if not isinstance(lines, list) or not lines or not isinstance(usage, dict):
        return error('Choose the items to return.', 400)
    returned = {}
    for r in sale.get('returns') or []:
        for l in r.get('lines') or []:
            returned[l.get('i')] = returned.get(l.get('i'), 0) + l.get('qty', 0)
    clean, amount_total = [], 0.0
    for l in lines:
        i, qty = (l.get('i'), l.get('qty')) if isinstance(l, dict) else (None, None)
        if type(i) is not int or type(qty) is not int or not 0 <= i < len(items) or qty <= 0:
            return error('Invalid item to return.', 400)
        if returned.get(i, 0) + qty > items[i].get('qty', 0):
            return error('More items returned than were sold.', 409)
        returned[i] = returned.get(i, 0) + qty
        amount = round(qty * float(items[i].get('price') or 0), 2)
        amount_total += amount
        clean.append({'i': i, 'qty': qty, 'name': items[i].get('name'), 'size': items[i].get('size'), 'amount': amount})
    if any(type(q) not in (int, float) or not math.isfinite(q) or q < 0 for q in usage.values()):
        return error('Invalid ingredient quantities.', 400)
    reason = str(body.get('reason') or 'Other')[:60]
    note = str(body.get('note') or '')[:120]
    inventory = db['inventory'] or {}
    tracked = {item: round(qty, 2) for item, qty in usage.items() if item in inventory and qty}
    if action == 'remake':
        short = [item for item, qty in tracked.items() if inventory[item] + 1e-9 < qty]
        if short:
            return error('Cannot remake — not enough ' + ', '.join(short) + '. Choose Refund instead or restock first.', 409)
    label = sale.get('order_no') or 'Sale'
    what = ', '.join('%dx %s' % (l['qty'], l['name']) for l in clean)
    why = reason + ((': ' + note) if note else '')
    logs = []
    for item, qty in tracked.items():
        if action == 'remake':
            inventory[item] = max(0, round(inventory[item] - qty, 2))
            logs.append(stock_entry(secrets.token_hex(12), item, -qty, inventory[item], 'return_remake',
                                    'Remake for %s (%s) · %s' % (label, what, why)))
        else:
            entry = stock_entry(secrets.token_hex(12), item, 0, inventory[item], 'return_refund',
                                'Refunded %s (%s) · %s — already used when sold' % (label, what, why))
            entry['wasted'] = qty
            logs.append(entry)
    sale.setdefault('returns', []).append({
        'id': ret_id, 'time': stamp(), 'by': g.user, 'lines': clean, 'action': action,
        'refund': round(amount_total, 2) if action == 'refund' else 0, 'reason': reason, 'note': note,
        'usage': {k: round(v, 2) for k, v in usage.items()},
    })
    merge_stock_logs(db, logs, None)
    save_data(db)
    return jsonify(ok=True)


@app.route('/api/verifications', methods=['GET'])
def get_verifications():
    return jsonify(visible_records(load_data()))


@app.route('/api/verifications', methods=['POST'])
@locked
def post_verification():
    rec = json_body()
    if not rec.get('id') or rec.get('status') != 'failed':
        return error('Only failed attempts can be saved here.', 400)
    db = load_data()
    merge_verification(db, dict(rec, username=g.user, verifiedBy=g.user))
    save_data(db)
    return jsonify(ok=True)

# ---------------------------------------------------------------------------
# FORGOT PASSWORD - the 6-digit code is emailed to the address registered on the account.
# Configure SMTP with environment variables (see README):
#   SMTP_HOST (default smtp.gmail.com)  SMTP_PORT (587)  SMTP_USER  SMTP_PASS  SMTP_FROM
#   SMTP_SECURITY = starttls (default) | ssl | none
# The code is never returned to the browser. DEV_PRINT_CODE=1 prints it in THIS console when SMTP is not set up.
# ---------------------------------------------------------------------------
RESETS = {}      # username -> {hash, salt, expires, tries}
RATE = {}        # ('u'|'ip', key) -> [timestamps]
RESET_LOCK = threading.Lock()
CODE_TTL = 600

class EmailNotConfigured(Exception):
    pass

def brevo_ready():
    return bool(os.environ.get('BREVO_API_KEY') and (os.environ.get('MAIL_FROM') or os.environ.get('SMTP_FROM')))

def email_ready():
    return brevo_ready() or smtp_ready()

def _parse_from(text):
    m = re.match(r'\s*(.*?)\s*<([^>]+)>\s*$', text or '')
    return (m.group(1) or 'AnneTea BrewTrack', m.group(2)) if m else ('AnneTea BrewTrack', (text or '').strip())

def send_via_brevo(to, subject, body):
    name, addr = _parse_from(os.environ.get('MAIL_FROM') or os.environ.get('SMTP_FROM'))
    payload = json.dumps({"sender": {"name": name, "email": addr}, "to": [{"email": to}],
                          "subject": subject, "textContent": body}).encode('utf-8')
    req = urllib.request.Request(os.environ.get('BREVO_API_URL', 'https://api.brevo.com/v3/smtp/email'), data=payload, method='POST',
                                 headers={'api-key': os.environ['BREVO_API_KEY'].strip(), 'Content-Type': 'application/json', 'Accept': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            r.read()
    except urllib.error.HTTPError as e:
        raise RuntimeError('Brevo said %s: %s' % (e.code, e.read()[:300].decode('utf-8', 'replace')))

def smtp_ready():
    sec = os.environ.get('SMTP_SECURITY', 'starttls').lower()
    if sec == 'none':
        return bool(os.environ.get('SMTP_HOST'))
    return bool(os.environ.get('SMTP_USER') and os.environ.get('SMTP_PASS'))

def send_email(to, subject, body):
    if brevo_ready():
        return send_via_brevo(to, subject, body)
    if not smtp_ready():
        raise EmailNotConfigured()
    host = os.environ.get('SMTP_HOST', 'smtp.gmail.com'); port = int(os.environ.get('SMTP_PORT', 587))
    sec = os.environ.get('SMTP_SECURITY', 'starttls').lower()
    user = os.environ.get('SMTP_USER', '').strip()
    pw = os.environ.get('SMTP_PASS', '').replace(' ', '')   # Gmail shows app passwords as 'abcd efgh ijkl mnop'
    msg = EmailMessage()
    msg['Subject'] = subject; msg['To'] = to
    msg['From'] = os.environ.get('SMTP_FROM') or user or 'annetea-brewtrack@localhost'
    msg.set_content(body)
    if sec == 'ssl':
        smtp = smtplib.SMTP_SSL(host, port or 465, context=ssl.create_default_context(), timeout=20)
    else:
        smtp = smtplib.SMTP(host, port, timeout=20)
        if sec == 'starttls':
            smtp.starttls(context=ssl.create_default_context())
    try:
        if user and pw:
            smtp.login(user, pw)
        smtp.send_message(msg)
    finally:
        try: smtp.quit()
        except Exception: pass

def _hash_code(salt, code):
    return hashlib.sha256((salt + code).encode()).hexdigest()

@app.route('/api/forgot/status')
def forgot_status():
    """Lets the login page warn early when email is not set up (says nothing about any account)."""
    return jsonify({"email_ready": email_ready() or os.environ.get('DEV_PRINT_CODE') == '1'})

def resolve_account(ident, accounts):
    """Username OR the Gmail address registered on the account -> (username, account) or (None, None)."""
    ident = str(ident or '').strip().lower()
    if not ident:
        return None, None
    if ident in accounts and isinstance(accounts[ident], dict):
        return ident, accounts[ident]
    if '@' in ident:
        for u, a in accounts.items():
            if isinstance(a, dict) and str(a.get('email') or '').strip().lower() == ident:
                return u, a
    return None, None

@app.route('/api/forgot/request', methods=['POST'])
def forgot_request():
    body = request.json or {}
    ident = str(body.get('username', '')).strip().lower()   # a username or a registered Gmail address
    if not ident:
        return jsonify({"ok": False, "error": "Enter your username or Gmail address."}), 400
    dev = os.environ.get('DEV_PRINT_CODE') == '1'
    if not email_ready() and not dev:
        return jsonify({"ok": False, "error": "email_not_configured"}), 503
    now = time.time()
    with RESET_LOCK:
        for key in (('u', ident), ('ip', request.remote_addr)):
            RATE[key] = [t for t in RATE.get(key, []) if now - t < 900]
        if len(RATE[('u', ident)]) >= 3 or len(RATE[('ip', request.remote_addr)]) >= 10:
            return jsonify({"ok": False, "error": "Too many requests. Please wait a few minutes and try again."}), 429
        RATE[('u', ident)].append(now); RATE[('ip', request.remote_addr)].append(now)
    user, acct = resolve_account(ident, load_data().get('accounts') or {})
    email = str((acct or {}).get('email') or '').strip()
    if acct and email:           # same answer either way, so usernames cannot be probed
        code = '%06d' % secrets.randbelow(1000000)
        salt = secrets.token_hex(8)
        try:
            if email_ready():
                send_email(email, 'AnneTea BrewTrack password reset code',
                    'Your AnneTea BrewTrack password reset code is: %s\n\nUsername: %s\n\nIt expires in 10 minutes. '
                    'If you did not ask to reset your password, ignore this email - your password has not changed.' % (code, user))
            else:
                print('[DEV_PRINT_CODE] reset code for %s (%s): %s' % (user, email, code))
        except Exception as e:
            print('[forgot] email failed:', repr(e))
            return jsonify({"ok": False, "error": "The email could not be sent. Check the server's email settings and try again."}), 502
        with RESET_LOCK:
            RESETS[user] = {"hash": _hash_code(salt, code), "salt": salt, "expires": now + CODE_TTL, "tries": 0}
    return jsonify({"ok": True})

@app.route('/api/forgot/confirm', methods=['POST'])
@locked
def forgot_confirm():
    body = request.json or {}
    ident = str(body.get('username', '')).strip().lower()
    user, _a = resolve_account(ident, load_data().get('accounts') or {})
    user = user or ident
    code = str(body.get('code', '')).strip()
    new_hash = str(body.get('newHash', '')).strip().lower()
    if not re.fullmatch(r'[0-9a-f]{64}', new_hash) or not re.fullmatch(r'\d{6}', code):
        return jsonify({"ok": False, "error": "Invalid request."}), 400
    with RESET_LOCK:
        rec = RESETS.get(user)
        if not rec or time.time() > rec['expires']:
            RESETS.pop(user, None)
            return jsonify({"ok": False, "error": "Code expired or not requested. Request a new code."}), 400
        rec['tries'] += 1
        if rec['tries'] > 5:
            RESETS.pop(user, None)
            return jsonify({"ok": False, "error": "Too many wrong codes. Request a new code."}), 429
        if not hmac.compare_digest(rec['hash'], _hash_code(rec['salt'], code)):
            return jsonify({"ok": False, "error": "Incorrect verification code."}), 400
        RESETS.pop(user, None)
    db = load_data()
    acct = (db.get('accounts') or {}).get(user)
    if not acct:
        return jsonify({"ok": False, "error": "Account not found."}), 404
    acct['pass'] = new_hash
    save_data(db)
    return jsonify({"ok": True})

@app.route('/api/inventory', methods=['GET', 'POST'])
@locked
def inventory_api():
    db = load_data()
    if request.method == 'POST':
        body = request.json or {}
        if isinstance(body.get('inventory'), dict):
            db['inventory'] = body['inventory']
        if isinstance(body.get('ingredient_expiry'), dict):
            db['ingredient_expiry'] = body['ingredient_expiry']
        if isinstance(body.get('ingredient_min'), dict):
            db['ingredient_min'] = body['ingredient_min']
        if isinstance(body.get('ingredient_unit'), dict):
            db['ingredient_unit'] = body['ingredient_unit']
        if isinstance(body.get('ingredient_meta'), dict):
            db['ingredient_meta'] = body['ingredient_meta']
        if isinstance(body.get('stock_logs'), list) or isinstance(body.get('stock_logs_removed'), list):
            manual_ids = {str(log['id']) for log in db['stock_logs'] if log.get('operation') == 'manual'}
            incoming = [log for log in (body.get('stock_logs') or [])
                        if isinstance(log, dict) and str(log.get('id')) not in manual_ids and not log.get('operation')]
            removed = [key for key in (body.get('stock_logs_removed') or []) if str(key) not in manual_ids]
            merge_stock_logs(db, incoming, removed)
        save_data(db)
        return jsonify({"ok": True})
    return jsonify({
        "inventory": db.get('inventory'),
        "ingredient_expiry": db.get('ingredient_expiry', {}),
        "ingredient_min": db.get('ingredient_min', {}),
        "ingredient_unit": db.get('ingredient_unit', {}),
        "ingredient_meta": db.get('ingredient_meta', {}),
        "stock_logs": db.get('stock_logs', []),
        "stock_logs_removed": db.get('stock_logs_removed', [])
    })

def valid_photo(photo):
    prefix = 'data:image/jpeg;base64,'
    if not isinstance(photo, str) or not photo.startswith(prefix) or len(photo) > 2_000_000:
        return False
    try:
        image = base64.b64decode(photo[len(prefix):], validate=True)
    except (binascii.Error, ValueError):
        return False
    return len(image) > 4 and image.startswith(b'\xff\xd8\xff') and image.endswith(b'\xff\xd9')


@app.route('/api/inventory/adjustments/<log_id>', methods=['POST', 'DELETE'])
@locked
def adjust_stock(log_id):
    if not re.fullmatch(r'[a-f0-9-]{20,50}', log_id):
        return error('Invalid stock adjustment.', 400)
    db = load_data()
    inventory = db['inventory'] or {}
    expiries = db['ingredient_expiry']
    old = next((entry for entry in db['stock_logs'] if str(entry.get('id')) == log_id), None)
    if request.method == 'DELETE':
        if not old:
            return jsonify(ok=True)
        if old.get('operation') != 'manual' or (g.role != 'owner' and old['user'] != g.user):
            return error('This account cannot undo the stock change.', 403)
        item = old['ingredient']
        if item not in inventory or inventory[item] - old['change'] < -1e-9:
            return error('Current stock cannot support undoing this change.', 409)
        inventory[item] = max(0, round(inventory[item] - old['change'], 2))
        if old['expiry'] and expiries.get(item) == old['expiry']:
            if old.get('previousExpiry'):
                expiries[item] = old['previousExpiry']
            else:
                expiries.pop(item, None)
        merge_stock_logs(db, None, [log_id])
        save_data(db)
        return jsonify(ok=True)
    if old and old.get('operation') == 'manual' and old['user'] == g.user:
        return jsonify(ok=True, previous=round(old['balance'] - old['change'], 2), balance=old['balance'])
    if old or log_id in db['stock_logs_removed']:
        return error('This adjustment ID is already used.', 409)
    body = json_body()
    item, reason, delta = body.get('ingredient'), body.get('reason'), body.get('change')
    date, photo = body.get('expiry'), body.get('photo')
    if not isinstance(item, str) or item not in inventory:
        return error('This ingredient is no longer in the inventory.', 404)
    if (reason not in ('restock', 'adjustment', 'waste') or type(delta) not in (int, float) or
            not math.isfinite(delta) or not delta or abs(delta) > 1e9 or (reason == 'waste' and delta > 0)):
        return error('Enter a valid stock change.', 400)
    if (reason != 'waste' or photo) and not valid_photo(photo):
        return error('Attach a proof photo using Choose file or Open camera.', 400)
    if reason == 'waste':
        date = None
    else:
        try:
            datetime.strptime(date, '%Y-%m-%d')
        except (ValueError, TypeError):
            return error('Enter a valid expiration date.', 400)
    previous = inventory[item]
    balance = round(previous + delta, 2)
    if balance < 0:
        return error('The change would reduce stock below zero.', 409)
    previous_expiry = expiries.get(item)
    if date:
        expiries[item] = date
    inventory[item] = balance
    log = stock_entry(log_id, item, delta, balance, reason, str(body.get('notes') or '')[:120], date, photo)
    log.update(operation='manual', previousExpiry=previous_expiry)
    merge_stock_logs(db, [log], None)
    save_data(db)
    return jsonify(ok=True, previous=previous, balance=balance)


@app.after_request
def no_cache(resp):
    if request.path.startswith('/api/'):
        resp.headers['Cache-Control'] = 'no-store'
    return resp

def email_status_line():
    if brevo_ready():
        return 'Password-reset email: ON (Brevo, sending as %s)' % _parse_from(os.environ.get('MAIL_FROM') or os.environ.get('SMTP_FROM'))[1]
    if smtp_ready():
        return 'Password-reset email: ON (sending as %s via %s)' % (os.environ.get('SMTP_FROM') or os.environ.get('SMTP_USER'), os.environ.get('SMTP_HOST', 'smtp.gmail.com'))
    if os.environ.get('DEV_PRINT_CODE') == '1':
        return 'Password-reset email: OFF - DEV_PRINT_CODE=1, codes are printed in this window'
    return 'Password-reset email: OFF - fill in SMTP_USER and SMTP_PASS in .env (see .env.example)'

if __name__ == '__main__':
    import sys
    if len(sys.argv) == 3 and sys.argv[1] == '--test-email':
        # python server.py --test-email someone@gmail.com   -> checks the SMTP settings without starting the server
        print(email_status_line())
        try:
            send_email(sys.argv[2], 'AnneTea BrewTrack test email', 'Email settings work. Password-reset codes will be sent from this address.')
            print('Test email sent to', sys.argv[2])
        except EmailNotConfigured:
            print('Not sent: email is not configured.')
        except Exception as e:
            print('Not sent:', repr(e))
            print('Gmail tips: use an App password (not your normal password), with 2-Step Verification turned on.')
        sys.exit(0)
    print('=' * 50)
    print('AnneTea BrewTrack SHARED server')
    print('On this PC open:  http://127.0.0.1:5000')
    print('On other devices: http://<this-pc-lan-ip>:5000')
    print('All devices will share the same transactions.')
    print(('Settings loaded from .env' if ENV_LOADED else 'No .env file found (optional)'))
    print(email_status_line())
    print('=' * 50)
    print('Shop key: ' + ('ON' if SHOP_KEY else 'off (anyone on this network can open it)'))
    print('Data saved in: ' + ('the database (DATABASE_URL)' if DATABASE_URL else str(DATA_FILE)))
    app.run(host='0.0.0.0', port=int(os.environ.get('PORT', 5000)), debug=False)
