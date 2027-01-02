#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Учёт нескольких аккаунтов для зеркала.

Держит наборы печенек в одном файле, собирает из них карту для nginx и
показывает список странице. nginx по выбранному номеру подставляет нужный
набор печенек в запросы к хранилищу, поэтому переключение аккаунта не
требует входа заново.

Запуск: tb-accounts.py serve | list | add | remove | rename | active | sync
"""

import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.request import Request, urlopen
import urllib.parse

STORE = '/etc/nginx/tb-accounts.json'
MAP = '/etc/nginx/conf.d/tb-accounts.conf'
LOCKDIR = '/etc/nginx/tb-accounts.lock'
PORT = 8792
NAME_RE = re.compile(r'^[A-Za-z0-9_.\-]+$')
BAD = set('"\\$;\n\r\x00')
LOCK = threading.Lock()


# ---------- хранилище ----------

def load():
    try:
        with open(STORE, encoding='utf-8') as f:
            d = json.load(f)
    except Exception:
        d = {}
    if not isinstance(d, dict):
        d = {}
    accs = d.get('accounts')
    if not isinstance(accs, list):
        accs = []
    d = {'accounts': accs, 'active': str(d.get('active') or '')}
    return d


def save(d):
    tmp = STORE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(d, f, ensure_ascii=False, indent=2)
    os.replace(tmp, STORE)


# ---------- разбор печенек ----------

def clean_cookie(raw):
    """Из присланной строки оставляем только безопасные пары.

    Значения со знаками, которые ломают настройку nginx (кавычки, доллар,
    точка с запятой), отбрасываем — это служебные счётчики, для доступа к
    хранилищу они не нужны.
    """
    out = []
    seen = set()
    for chunk in str(raw or '').split(';'):
        chunk = chunk.strip()
        if not chunk or '=' not in chunk:
            continue
        name, val = chunk.split('=', 1)
        name = name.strip()
        val = val.strip()
        if not name or not NAME_RE.match(name) or name in seen:
            continue
        if any(c in BAD for c in val):
            continue
        seen.add(name)
        out.append(name + '=' + val)
    return '; '.join(out)


def cookie_names(raw):
    names = []
    for chunk in str(raw or '').split(';'):
        if '=' in chunk:
            names.append(chunk.split('=', 1)[0].strip())
    return [n for n in names if n]


# ---------- обращения к хранилищу ----------

def _ask(path, cookies, timeout=12):
    """Спрашиваем у хранилища от имени аккаунта. Необязательно: не
    получилось — вернём None, вызывающий сам решает, что показать."""
    if not cookies:
        return None
    try:
        req = Request('https://www.terabox.best' + path, headers={
            'Cookie': cookies,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Accept': 'application/json, text/plain, */*',
            'Referer': 'https://www.terabox.best/main',
            'Origin': 'https://www.terabox.best',
        })
        with urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode('utf-8', 'ignore'))
    except Exception:
        return None


def _pick(o, keys):
    """Первую непустую строку по списку имён, как бы глубоко она ни лежала."""
    if isinstance(o, dict):
        for key in keys:
            v = o.get(key)
            if isinstance(v, str) and v.strip():
                return v.strip()
        for v in o.values():
            got = _pick(v, keys)
            if got:
                return got
    elif isinstance(o, list):
        for v in o:
            got = _pick(v, keys)
            if got:
                return got
    return ''


# ---------- имя и почта аккаунта ----------

COMMON_Q = ('app_id=250528&web=1&channel=dubox&clienttype=0&client=web&pass_version=2.8'
            '&lang=ru&clientfrom=h5')


def home_data(cookies):
    """Что хранилище рассказывает про сам аккаунт: имя и внутренний номер."""
    data = _ask('/api/home/info?' + COMMON_Q + '&need_quota=1', cookies)
    inner = data.get('data') if isinstance(data, dict) else None
    return inner if isinstance(inner, dict) else {}


def cookie_value(cookies, name):
    """Значение печеньки по имени — нужно для служебного пропуска запроса."""
    m = re.search(r'(?:^|;\s*)' + name + r'=([^;]*)', cookies or '')
    return m.group(1).strip() if m else ''


def fetch_name(cookies, data=None):
    """Спрашиваем у хранилища, как называется аккаунт. Необязательно:
    если не получилось — останется подпись, заданная вручную."""
    data = home_data(cookies) if data is None else data
    name = _pick(data, ('name', 'username', 'netdisk_name', 'baidu_name'))
    return name[:60]


def fetch_email(cookies, data=None):
    """Почта аккаунта — как её отдаёт хранилище.

    Часть знаков служба хранилища скрывает сама (например
    «te***377@yandex.ru»): скрывать иначе она не умеет, зато такого адреса
    хватает, чтобы различать аккаунты в списке. Полный адрес человек при
    желании пишет в подписи аккаунта. Необязательно: не получилось — пусто.
    """
    data = home_data(cookies) if data is None else data
    uk = str(data.get('uk') or '') if isinstance(data, dict) else ''
    if not uk:
        return ''
    # Служебный пропуск: у зеркала это печенька csrfToken, без неё запрос
    # отвечает отказом и почту не показывает.
    token = cookie_value(cookies, 'csrfToken')
    q = ('/api/user/getinfo?' + COMMON_Q + '&user_list=[' + uk + ']'
         '&need_relation=0&need_secret_info=1&bdstoken=' + urllib.parse.quote(token, safe=''))
    ans = _ask(q, cookies)
    if not isinstance(ans, dict) or ans.get('errno') != 0:
        return ''
    mail = _pick(ans, ('email', 'user_email', 'mail'))
    return mail[:60]


def fill_identity(acc):
    """Запоминаем имя и почту аккаунта; ходим к хранилищу дважды — за
    сведениями о самом аккаунте и за почтой. Подпись человека не трогаем."""
    data = home_data(acc.get('cookies'))
    name = fetch_name(acc.get('cookies'), data)
    mail = fetch_email(acc.get('cookies'), data)
    if name:
        acc['name'] = name
    if mail:
        acc['email'] = mail
    return acc


def set_cookie(acc_id, cookie):
    """Обновляем набор печенек у уже заведённого аккаунта."""
    cookies = clean_cookie(cookie)
    if not cookies:
        return False, 'не нашлось ни одной подходящей печеньки'
    d = load()
    accs = d.get('accounts') or []
    if not accs:
        return add('Основной', cookie, make_active=True)
    want = str(acc_id or '').strip()
    if want in ('', 'active'):
        want = str(d.get('active') or '')
    for a in accs:
        if str(a.get('id')) == want:
            a['cookies'] = cookies
            fill_identity(a)
            save(d)
            return True, ''
    a = accs[0]
    a['cookies'] = cookies
    fill_identity(a)
    save(d)
    return True, ''


# ---------- карта для nginx ----------

def build_map(d):
    accs = [a for a in d.get('accounts') or [] if a]
    if not accs:
        return '# аккаунтов пока нет\n'
    active = str(d.get('active') or '')
    first = None
    for a in accs:
        if str(a.get('id')) == active:
            first = a
            break
    if first is None:
        first = accs[0]
    lines = [
        '# Список аккаунтов для nginx. Файл собирает служба учёта — правки затрутся.',
        'map $cookie_tb_acc $tb_account_cookie {',
        '    default "%s";' % str(first.get('cookies') or ''),
    ]
    for a in accs:
        if a is first:
            continue
        lines.append('    "%s" "%s";' % (str(a.get('id')), str(a.get('cookies') or '')))
    lines.append('}')
    return '\n'.join(lines) + '\n'


def sync(d=None):
    """Пересобираем карту и, если она изменилась, проверяем и перечитываем nginx."""
    d = d if d is not None else load()
    text = build_map(d)
    old = ''
    try:
        with open(MAP, encoding='utf-8') as f:
            old = f.read()
    except Exception:
        old = ''
    if text == old:
        return True, ''
    tmp = MAP + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write(text)
    os.replace(tmp, MAP)
    check = subprocess.run(['nginx', '-t'], capture_output=True, text=True)
    if check.returncode != 0:
        with open(MAP, 'w', encoding='utf-8') as f:
            f.write(old)
        return False, (check.stderr or '').strip()[-400:]
    subprocess.run(['systemctl', 'reload', 'nginx'], capture_output=True)
    return True, ''


# ---------- действия ----------

def public_list(d=None):
    d = d if d is not None else load()
    items = []
    for a in d.get('accounts') or []:
        items.append({
            'id': str(a.get('id')),
            'label': str(a.get('label') or ''),
            'name': str(a.get('name') or ''),
            'email': str(a.get('email') or ''),
            'cookies': len(cookie_names(a.get('cookies'))),
        })
    return {'ok': True, 'accounts': items, 'active': str(d.get('active') or '')}


def new_id(d):
    used = set()
    for a in d.get('accounts') or []:
        used.add(str(a.get('id')))
    n = 1
    while str(n) in used:
        n += 1
    return str(n)


def add(label, cookie, make_active=False, name=None):
    cookies = clean_cookie(cookie)
    if not cookies:
        return False, 'не нашлось ни одной подходящей печеньки'
    d = load()
    d['accounts'].append({
        'id': new_id(d),
        'label': (str(label or '').strip() or 'Аккаунт')[:40],
        'name': str(name or '')[:60],
        'email': '',
        'cookies': cookies,
        'at': int(__import__('time').time()),
    })
    if make_active or not d.get('active'):
        d['active'] = d['accounts'][-1]['id']
    save(d)
    return True, ''


def remove(acc_id):
    d = load()
    accs = [a for a in d.get('accounts') or [] if str(a.get('id')) != str(acc_id)]
    if len(accs) == len(d.get('accounts') or []):
        return False, 'такого аккаунта нет'
    d['accounts'] = accs
    if str(d.get('active')) == str(acc_id):
        d['active'] = str(accs[0]['id']) if accs else ''
    save(d)
    return True, ''


def set_active(acc_id):
    d = load()
    for a in d.get('accounts') or []:
        if str(a.get('id')) == str(acc_id):
            d['active'] = str(acc_id)
            save(d)
            return True, ''
    return False, 'такого аккаунта нет'


def rename(acc_id, label):
    d = load()
    for a in d.get('accounts') or []:
        if str(a.get('id')) == str(acc_id):
            a['label'] = (str(label or '').strip() or a.get('label') or 'Аккаунт')[:40]
            save(d)
            return True, ''
    return False, 'такого аккаунта нет'


def find_cookie(acc_id):
    d = load()
    for a in d.get('accounts') or []:
        if str(a.get('id')) == str(acc_id):
            return str(a.get('cookies') or '')
    return ''


def refresh_names():
    """Подтягиваем имя и почту по всем аккаунтам: список показывает их рядом.
    Спрашиваем хранилище от имени самого аккаунта и сохраняем только то, что
    и впрямь изменилось, — лишних записей на диск не делаем."""
    d = load()
    changed = False
    for a in d.get('accounts') or []:
        data = home_data(a.get('cookies'))
        name = fetch_name(a.get('cookies'), data)
        mail = fetch_email(a.get('cookies'), data)
        if name and name != a.get('name'):
            a['name'] = name
            changed = True
        if mail and mail != a.get('email'):
            a['email'] = mail
            changed = True
    if changed:
        save(d)
    return changed


# ---------- служба ----------


def fetch_quota(cookies):
    """Сколько занято у аккаунта и сколько всего. Спрашиваем у хранилища
    от имени этого аккаунта. Необязательно: не получилось — вернём None."""
    data = _ask('/api/quota?app_id=250528&web=1&channel=dubox'
                '&clienttype=0&client=web&lang=ru&clientfrom=h5&client_source=1'
                '&checkexpire=1&checkfree=1', cookies)
    if not isinstance(data, dict) or data.get('errno') != 0:
        return None
    used = data.get('used')
    total = data.get('total')
    try:
        used = int(used)
        total = int(total)
    except Exception:
        return None
    if total <= 0:
        return None
    return {'used': used, 'total': total}


def quotas_now(d=None):
    """Счётчики по всем аккаунтам: у каждого свой короткий запрос, идём к ним
    разом, чтобы меню не ждало их по очереди."""
    d = d or load()
    accs = [a for a in (d.get('accounts') or []) if a]
    out = {}

    def one(a):
        q = fetch_quota(a.get('cookies') or '')
        if q:
            out[str(a.get('id'))] = q

    ths = [threading.Thread(target=one, args=(a,), daemon=True) for a in accs]
    for t in ths:
        t.start()
    for t in ths:
        t.join(timeout=15)
    return out


# ---------- Gold: баланс, задания, сбор ----------

GOLD_BIN = '/usr/local/bin/tb-gold.py'
GOLD_AUTO = '/etc/nginx/tb-gold-auto.json'
GOLD_DAILY = '/etc/nginx/tb-gold-daily.json'
GOLD_RUN_DIR = '/var/lib/tb-gold'
GOLD_TTL = 60
GOLD_CACHE = {}


def gold_accounts():
    d = load()
    return {str(a.get('id')): a for a in (d.get('accounts') or []) if a}


def gold_auto_read():
    try:
        with open(GOLD_AUTO, encoding='utf-8') as f:
            d = json.load(f)
        return {str(k): bool(v) for k, v in d.items()} if isinstance(d, dict) else {}
    except Exception:
        return {}


def gold_auto_write(flags):
    tmp = GOLD_AUTO + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(flags, f, ensure_ascii=False, indent=1)
    os.replace(tmp, GOLD_AUTO)


def gold_daily_read():
    """Автосбор заданий приложения: про кого не записано — включён."""
    try:
        with open(GOLD_DAILY, encoding='utf-8') as f:
            d = json.load(f)
        return {str(k): bool(v) for k, v in d.items()} if isinstance(d, dict) else {}
    except Exception:
        return {}


def gold_daily_write(flags):
    tmp = GOLD_DAILY + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(flags, f, ensure_ascii=False, indent=1)
    os.replace(tmp, GOLD_DAILY)


def gold_running(acc_id):
    try:
        age = time.time() - os.path.getmtime(os.path.join(GOLD_RUN_DIR, '%s.run' % acc_id))
        return age < 600
    except Exception:
        return False


def gold_info(acc_id, force=False):
    """Сведения о Gold: баланс, задания, магазин. Собирает отдельный
    сборщик, поэтому ответ держим минуту и не дёргаем его на каждую
    перерисовку страницы."""
    key = str(acc_id)
    now = time.time()
    hit = GOLD_CACHE.get(key)
    if hit and not force and now - hit[0] < GOLD_TTL:
        out = dict(hit[1])
    else:
        try:
            p = subprocess.run([sys.executable, GOLD_BIN, '--account', key, '--info'],
                               capture_output=True, text=True, timeout=75)
            lines = [x for x in (p.stdout or '').strip().splitlines() if x.strip()]
            out = json.loads(lines[-1]) if lines else {'ok': False, 'error': 'сборщик ничего не ответил'}
        except Exception as e:
            out = {'ok': False, 'error': 'сведения о Gold сейчас недоступны: %s' % str(e)[:120]}
        if out.get('ok'):
            GOLD_CACHE[key] = (now, dict(out))
    out['id'] = key
    out['auto'] = gold_auto_read().get(key, False)
    out['daily_auto'] = gold_daily_read().get(key, True)
    out['running'] = gold_running(key)
    try:
        with open(os.path.join(GOLD_RUN_DIR, 'state.json'), encoding='utf-8') as f:
            st = json.load(f)
        out['last'] = st.get(key)
    except Exception:
        out['last'] = out.get('last')
    return out


def gold_start(acc_id, daily_only=False):
    """Запускаем сбор в отдельном ходе: страница не ждёт его конца."""
    key = str(acc_id)
    if key not in gold_accounts():
        return False, 'аккаунт не найден'
    if gold_running(key):
        return True, 'сбор уже идёт'
    try:
        os.makedirs(GOLD_RUN_DIR, exist_ok=True)
        with open(os.path.join(GOLD_RUN_DIR, '%s.run' % key), 'w') as f:
            f.write('started')
    except Exception:
        pass
    try:
        cmd = [sys.executable, GOLD_BIN, '--account', key]
        if daily_only:
            cmd.append('--daily')
        subprocess.Popen(cmd,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True)
    except Exception as e:
        return False, 'не удалось запустить сбор: %s' % str(e)[:120]
    return True, ''


# ---------- Gem Merge: автоматизация игры ----------

GM_BIN = '/opt/tbgold/venv/bin/python'
GM_SCRIPT = '/opt/tbgold/gm_auto.py'
GM_STATE = '/var/lib/tb-gold/gemmerge.json'
GM_LOG = '/var/lib/tb-gold/gemmerge.log'
GM_WANT = '/var/lib/tb-gold/gemmerge.want'
GM_ACC = '/var/lib/tb-gold/gemmerge.acc'
GM_DAILY = '/var/lib/tb-gold/gm_daily.json'
GM_LIMIT = '/var/lib/tb-gold/gm_daily_limit'
GM_DAILY_LIMIT = 11
GM_FLAGS = '/var/lib/tb-gold/gm_flags.json'


def gm_acc():
    """Аккаунт, под которым идёт игра на эмуляторе."""
    try:
        with open(GM_ACC, encoding='utf-8') as f:
            v = f.read().strip()
        if v:
            return v
    except Exception:
        pass
    try:
        for a in load().get('accounts') or []:
            if 'естов' in (a.get('label') or ''):
                return str(a.get('id') or '')
    except Exception:
        pass
    return ''


def gm_want_read():
    """Выбранный вручную режим игры: play, fill или auto."""
    try:
        with open(GM_WANT, encoding='utf-8') as f:
            v = f.read().strip()
        return v if v in ('play', 'fill') else 'auto'
    except Exception:
        return 'auto'


def gm_want_write(mode):
    try:
        tmp = GM_WANT + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            f.write(mode)
        os.replace(tmp, GM_WANT)
    except Exception:
        pass


def gm_flags_read():
    """Два выключателя: автоматизация уровней и автозапуск новых игр."""
    try:
        with open(GM_FLAGS, encoding='utf-8') as f:
            d = json.load(f)
        return {'play': bool(d.get('play', True)), 'start': bool(d.get('start', True))}
    except Exception:
        return {'play': True, 'start': True}


def gm_flags_write(play=None, start=None):
    cur = gm_flags_read()
    if play is not None:
        cur['play'] = bool(play)
    if start is not None:
        cur['start'] = bool(start)
    try:
        tmp = GM_FLAGS + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(cur, f, ensure_ascii=False)
        os.replace(tmp, GM_FLAGS)
    except Exception:
        pass
    return cur


def gm_limit_read():
    """Сколько партий в день разрешено: после этого игра платит 1 Gold за уровень."""
    try:
        with open(GM_LIMIT, encoding='utf-8') as f:
            v = int(f.read().strip())
        return v if 1 <= v <= 200 else GM_DAILY_LIMIT
    except Exception:
        return GM_DAILY_LIMIT


def gm_limit_write(n):
    try:
        tmp = GM_LIMIT + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            f.write(str(int(n)))
        os.replace(tmp, GM_LIMIT)
    except Exception:
        pass


def gm_pids():
    # Только настоящие процессы скрипта (python ... gm_auto.py),
    # чтобы случайные упоминания имени в чужих командных строках не считались запуском.
    try:
        p = subprocess.run(['pgrep', '-f', 'gm_auto.py'], capture_output=True,
                           text=True, timeout=5)
    except Exception:
        return []
    out = []
    for x in p.stdout.split():
        if not x.strip().isdigit():
            continue
        pid = int(x)
        try:
            with open('/proc/%d/cmdline' % pid, 'rb') as f:
                args = [a.decode('utf-8', 'replace') for a in f.read().split(b'\0') if a]
        except Exception:
            continue
        if not args or not os.path.basename(args[0]).startswith('python'):
            continue
        if not any(a.endswith('gm_auto.py') for a in args[1:]):
            continue
        if pid != os.getpid():
            out.append(pid)
    return out


GM_SHOT_LOCK = threading.Lock()
GM_SHOT = {'ts': 0.0, 'data': b''}
HAVE_PIL = True
try:
    from PIL import Image
    import io as _io
except Exception:
    HAVE_PIL = False


def _adb_env():
    env = dict(os.environ)
    env['HOME'] = '/var/lib/tb-gold'
    env['ANDROID_USER_HOME'] = '/var/lib/tb-gold/.android'
    env['PATH'] = '/usr/local/bin:/usr/bin:/bin:' + (env.get('PATH') or '')
    return env


def gm_shot():
    """Кадр экрана эмулятора (JPEG). Кэш на секунду: несколько зрителей
    не должны дёргать эмулятор одновременно."""
    with GM_SHOT_LOCK:
        if time.time() - GM_SHOT['ts'] < 1.2 and GM_SHOT['data']:
            return GM_SHOT['data']
        try:
            p = subprocess.run(['/opt/android/sdk/platform-tools/adb', 'exec-out',
                                'screencap', '-p'], capture_output=True,
                               timeout=40, env=_adb_env())
            png = p.stdout
        except Exception:
            png = b''
        if not png:
            return GM_SHOT['data']
        data = b''
        if HAVE_PIL:
            try:
                img = Image.open(_io.BytesIO(png)).convert('RGB')
                img.thumbnail((540, 1200))
                buf = _io.BytesIO()
                img.save(buf, 'JPEG', quality=70)
                data = buf.getvalue()
            except Exception:
                data = b''
        if data:
            GM_SHOT['ts'] = time.time()
            GM_SHOT['data'] = data
        return data or GM_SHOT['data']

GM_INPUT_LOCK = threading.Lock()
GM_SIZE = {'w': 0, 'h': 0, 'ts': 0.0}
GM_KEYS = {'back': 'KEYCODE_BACK', 'home': 'KEYCODE_HOME', 'recent': 'KEYCODE_APP_SWITCH',
           'enter': 'KEYCODE_ENTER', 'del': 'KEYCODE_DEL', 'power': 'KEYCODE_POWER',
           'volup': 'KEYCODE_VOLUME_UP', 'voldown': 'KEYCODE_VOLUME_DOWN'}


def gm_screen_size():
    """Размер экрана эмулятора в пикселях (запоминаем на пять минут)."""
    if GM_SIZE['w'] and time.time() - GM_SIZE['ts'] < 300:
        return GM_SIZE['w'], GM_SIZE['h']
    try:
        p = subprocess.run(['/opt/android/sdk/platform-tools/adb', 'shell', 'wm', 'size'],
                           capture_output=True, text=True, timeout=15, env=_adb_env())
        m = re.search(r'(\d+)x(\d+)', p.stdout or '')
        if m:
            GM_SIZE.update(w=int(m.group(1)), h=int(m.group(2)), ts=time.time())
    except Exception:
        pass
    if not GM_SIZE['w']:
        return 1080, 2340
    return GM_SIZE['w'], GM_SIZE['h']


def gm_adb_input(args, timeout=25):
    """Команда ввода в эмулятор (касание, свайп, клавиша): по одной за раз."""
    with GM_INPUT_LOCK:
        try:
            p = subprocess.run(['/opt/android/sdk/platform-tools/adb', 'shell'] + args,
                               capture_output=True, text=True, timeout=timeout, env=_adb_env())
        except Exception as e:
            return False, str(e)[:120]
        if p.returncode != 0:
            return False, (p.stderr or p.stdout or 'эмулятор не принял ввод').strip()[:120]
        return True, ''


def gm_tap(nx, ny):
    w, h = gm_screen_size()
    x = min(w - 1, max(0, int(round(float(nx) * w))))
    y = min(h - 1, max(0, int(round(float(ny) * h))))
    return gm_adb_input(['input', 'tap', str(x), str(y)])


def gm_swipe(nx1, ny1, nx2, ny2, ms):
    w, h = gm_screen_size()
    x1 = min(w - 1, max(0, int(round(float(nx1) * w))))
    y1 = min(h - 1, max(0, int(round(float(ny1) * h))))
    x2 = min(w - 1, max(0, int(round(float(nx2) * w))))
    y2 = min(h - 1, max(0, int(round(float(ny2) * h))))
    dur = min(2000, max(60, int(ms or 300)))
    return gm_adb_input(['input', 'swipe', str(x1), str(y1), str(x2), str(y2), str(dur)])


def gm_key(name):
    code = GM_KEYS.get(str(name or '').strip().lower())
    if not code:
        return False, 'неизвестная клавиша'
    return gm_adb_input(['input', 'keyevent', code])


def gm_text(text):
    s = ''.join(c for c in str(text or '')[:200] if c.isalnum() or c in ' @._-+')
    if not s.strip():
        return False, 'пустой текст'
    return gm_adb_input(['input', 'text', s.replace(' ', '%s')])


GM_STREAM_CV = threading.Condition()
GM_STREAM = {'thread': None, 'viewers': 0, 'last_leave': 0.0, 'seq': 0,
             'data': b'', 'ts': 0.0, 'procs': None}
GM_STREAM_MAX = 4


def gm_stream_pipeline():
    """Живой конвейер: screenrecord с эмулятора -> ffmpeg -> JPEG-кадры.
    Работает, пока в GM_STREAM['procs'] лежат процессы (их гасит gm_stream_leave)."""
    env = _adb_env()
    adb = ['/opt/android/sdk/platform-tools/adb', 'exec-out', 'screenrecord',
           '--output-format=h264', '--size', '540x1170', '--bit-rate', '1500000',
           '--time-limit', '170', '-']
    ff = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-threads', '1',
          '-probesize', '32', '-analyzeduration', '0', '-f', 'h264', '-i', '-',
          '-threads', '1', '-vf', 'fps=10,scale=360:-2,format=yuvj420p',
          '-q:v', '9', '-strict', 'unofficial',
          '-flush_packets', '1', '-avioflags', 'direct',
          '-f', 'image2pipe', '-c:v', 'mjpeg', '-']
    try:
        ps = subprocess.Popen(adb, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
        pf = subprocess.Popen(ff, stdin=ps.stdout, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        ps.stdout.close()
    except Exception:
        return
    with GM_STREAM_CV:
        GM_STREAM['procs'] = (ps, pf)
        GM_STREAM_CV.notify_all()
    buf = bytearray()
    try:
        while True:
            chunk = pf.stdout.read(8192)
            if not chunk:
                break
            buf += chunk
            while True:
                i = buf.find(b'\xff\xd8')
                if i < 0:
                    del buf[:-1]
                    break
                j = buf.find(b'\xff\xd9', i + 2)
                if j < 0:
                    if i:
                        del buf[:i]
                    break
                frame = bytes(buf[i:j + 2])
                del buf[:j + 2]
                with GM_STREAM_CV:
                    GM_STREAM['data'] = frame
                    GM_STREAM['seq'] += 1
                    GM_STREAM['ts'] = time.time()
                    GM_STREAM_CV.notify_all()
    except Exception:
        pass
    finally:
        for p in (pf, ps):
            try:
                p.kill()
            except Exception:
                pass
        with GM_STREAM_CV:
            if GM_STREAM['procs'] == (ps, pf):
                GM_STREAM['procs'] = None


def gm_stream_loop():
    """Держит конвейер, пока есть зрители; после ухода последнего гасит его."""
    try:
        while True:
            with GM_STREAM_CV:
                if GM_STREAM['viewers'] <= 0 and time.time() - GM_STREAM['last_leave'] > 1.0:
                    GM_STREAM['thread'] = None
                    return
            gm_stream_pipeline()
            with GM_STREAM_CV:
                if GM_STREAM['viewers'] <= 0 and time.time() - GM_STREAM['last_leave'] > 1.0:
                    GM_STREAM['thread'] = None
                    return
            time.sleep(0.3)
    except Exception:
        with GM_STREAM_CV:
            GM_STREAM['thread'] = None


def gm_stream_join():
    with GM_STREAM_CV:
        GM_STREAM['viewers'] += 1
        t = GM_STREAM['thread']
        if t is None or not t.is_alive():
            t = threading.Thread(target=gm_stream_loop, daemon=True)
            GM_STREAM['thread'] = t
            t.start()
        return GM_STREAM['seq']


def gm_stream_leave():
    procs = None
    with GM_STREAM_CV:
        GM_STREAM['viewers'] = max(0, GM_STREAM['viewers'] - 1)
        GM_STREAM['last_leave'] = time.time()
        if GM_STREAM['viewers'] == 0:
            procs = GM_STREAM['procs']
    if procs:
        for p in procs:
            try:
                p.kill()
            except Exception:
                pass


def gm_daily_read():
    """Дневной счёт партий: с наступлением новых суток показываем нули."""
    today = time.strftime('%Y-%m-%d')
    empty = {'date': today, 'games': 0, 'gold': 0, 'levels': 0, 'cut': False, 'low': 0}
    try:
        with open(GM_DAILY, encoding='utf-8') as f:
            d = json.load(f)
    except Exception:
        return empty
    if not isinstance(d, dict) or d.get('date') != today:
        return empty
    return d


def gm_status():
    out = {'running': bool(gm_pids()), 'acc': gm_acc(), 'want': gm_want_read()}
    out['daily'] = gm_daily_read()
    out['limit'] = gm_limit_read()
    out['flags'] = gm_flags_read()
    try:
        with open(GM_STATE, encoding='utf-8') as f:
            out['state'] = json.load(f)
    except Exception:
        out['state'] = None
    try:
        with open(GM_LOG, 'rb') as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - 4000))
            out['log'] = f.read().decode('utf-8', 'ignore').splitlines()[-12:]
    except Exception:
        out['log'] = []
    return out


def gm_start():
    if gm_pids():
        return True, ''
    if not os.path.exists(GM_SCRIPT):
        return False, 'скрипт автоматизации не установлен'
    try:
        env = dict(os.environ)
        env['HOME'] = '/var/lib/tb-gold'
        env['ANDROID_USER_HOME'] = '/var/lib/tb-gold/.android'
        env['PATH'] = '/usr/local/bin:/usr/bin:/bin:' + (env.get('PATH') or '')
        os.makedirs('/var/lib/tb-gold/.android', exist_ok=True)
        with open(GM_LOG, 'a') as lf:
            subprocess.Popen([GM_BIN, GM_SCRIPT], stdin=subprocess.DEVNULL,
                             stdout=lf, stderr=subprocess.STDOUT, env=env,
                             start_new_session=True)
    except Exception as e:
        return False, 'не удалось запустить: %s' % str(e)[:120]
    return True, ''


def gm_manual(kind):
    """Ручное действие на эмуляторе: перезапуск приложения или открытие игры.
    Тот же ход, что автоматика делает при рекламе и сбое, только по нажатию
    из панели: заново открытая беседа с заданием снова даёт бесплатную попытку."""
    if kind not in ('restart', 'game', 'resume'):
        return False, 'неизвестное действие'
    if not os.path.exists(GM_SCRIPT):
        return False, 'скрипт автоматизации не установлен'
    # Одно действие за раз: пока идёт прошлое, второе не запускаем.
    try:
        with open('/var/lib/tb-gold/gm_manual.json', encoding='utf-8') as f:
            d = json.load(f)
        if time.time() - float(d.get('ts') or 0) < 60:
            return False, 'действие уже идёт — подождите'
    except Exception:
        pass
    try:
        env = dict(os.environ)
        env['HOME'] = '/var/lib/tb-gold'
        env['ANDROID_USER_HOME'] = '/var/lib/tb-gold/.android'
        env['PATH'] = '/usr/local/bin:/usr/bin:/bin:' + (env.get('PATH') or '')
        os.makedirs('/var/lib/tb-gold/.android', exist_ok=True)
        with open(GM_LOG, 'a') as lf:
            subprocess.Popen([GM_BIN, GM_SCRIPT, '--' + kind], stdin=subprocess.DEVNULL,
                             stdout=lf, stderr=subprocess.STDOUT, env=env,
                             start_new_session=True)
    except Exception as e:
        return False, 'не удалось запустить: %s' % str(e)[:120]
    return True, ''


def gm_stop():
    pids = gm_pids()
    if not pids:
        return True, ''
    try:
        for p in pids:
            os.kill(p, signal.SIGTERM)
    except Exception as e:
        return False, str(e)[:120]
    return True, ''


# ---------- эмулятор Android: перезапуск из панели ----------

EMU_UNIT = 'emu-tb'
EMU_LOCK = threading.Lock()
EMU = {'restarting': False, 'stage': '', 'error': '', 'ts': 0.0}


def _emu_adb(*args, timeout=10):
    try:
        p = subprocess.run(['/opt/android/sdk/platform-tools/adb'] + list(args),
                           capture_output=True, text=True, timeout=timeout, env=_adb_env())
        return (p.stdout or '').strip(), p.returncode
    except Exception:
        return '', 1


def emu_status():
    """Что сейчас с эмулятором: служба, связь adb и загрузилась ли система."""
    with EMU_LOCK:
        cur = dict(EMU)
    unit = ''
    try:
        p = subprocess.run(['systemctl', 'is-active', EMU_UNIT], capture_output=True,
                           text=True, timeout=5)
        unit = (p.stdout or '').strip()
    except Exception:
        pass
    adb = _emu_adb('get-state', timeout=6)[0] or 'none'
    booted = False
    if adb == 'device':
        booted = _emu_adb('shell', 'getprop', 'sys.boot_completed', timeout=8)[0] == '1'
    return {'ok': True, 'unit': unit, 'adb': adb, 'booted': booted,
            'restarting': cur['restarting'], 'stage': cur['stage'],
            'error': cur['error'], 'ts': cur['ts']}


def _emu_restart_do():
    def stage(s, err=''):
        with EMU_LOCK:
            EMU['stage'] = s
            EMU['error'] = err
            EMU['ts'] = time.time()
    try:
        gm_stop()
        stage('останавливаем эмулятор')
        subprocess.run(['systemctl', 'stop', EMU_UNIT], capture_output=True, timeout=90)
        subprocess.run(['pkill', '-TERM', '-f', 'qemu-system-x86_64-headless'], capture_output=True)
        for _ in range(45):
            if subprocess.run(['pgrep', '-f', 'qemu-system-x86_64-headless'],
                              capture_output=True).returncode != 0:
                break
            time.sleep(1)
        else:
            subprocess.run(['pkill', '-KILL', '-f', 'qemu-system-x86_64-headless'], capture_output=True)
            time.sleep(3)
        stage('запускаем эмулятор')
        p = subprocess.run(['systemctl', 'start', EMU_UNIT], capture_output=True,
                           text=True, timeout=60)
        if p.returncode != 0:
            stage('ошибка запуска', (p.stderr or p.stdout or '').strip()[:200])
            return
        stage('ждём загрузки')
        for _ in range(90):
            adb = _emu_adb('get-state', timeout=6)[0]
            if adb == 'device' and _emu_adb('shell', 'getprop', 'sys.boot_completed', timeout=8)[0] == '1':
                stage('эмулятор перезапущен')
                return
            time.sleep(3)
        stage('эмулятор не ответил', 'загрузка не завершилась за отведённое время')
    except Exception as e:
        stage('ошибка', str(e)[:200])
    finally:
        with EMU_LOCK:
            EMU['restarting'] = False


def emu_restart():
    """Перезапуск эмулятора по нажатию из панели. Сама работа — в отдельном
    потоке: ответ приходит сразу, страница следит за ходом по состоянию."""
    with EMU_LOCK:
        if EMU['restarting']:
            return False, 'перезапуск уже идёт — подождите'
        EMU['restarting'] = True
        EMU['stage'] = 'начинаем'
        EMU['error'] = ''
        EMU['ts'] = time.time()
    threading.Thread(target=_emu_restart_do, daemon=True).start()
    return True, ''


def _same_origin(srv):
    """Пришёл ли запрос с той же страницы, что и наш сервер.

    Host берём из заголовка Host; разрешающим считаем Origin и/или Referer,
    у которых имя узла совпадает с нашим. Нет обоих заголовков или чужой
    узел — запрос со стороны отклоняется."""
    host = (srv.headers.get('Host') or '').split(':')[0].strip().lower()
    if not host:
        return False
    for name in ('Origin', 'Referer'):
        val = srv.headers.get(name) or ''
        if not val:
            continue
        try:
            sp = urllib.parse.urlsplit(val)
        except Exception:
            return False
        if (sp.hostname or '').lower() == host:
            return True
    return False


class Handler(BaseHTTPRequestHandler):
    server_version = 'tb-accounts/1'

    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _send_bytes(self, code, ctype, data):
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except Exception:
            pass

    def _stream(self):
        """Живой экран эмулятора: поток JPEG-кадров (multipart/x-mixed-replace)."""
        with GM_STREAM_CV:
            if GM_STREAM['viewers'] >= GM_STREAM_MAX:
                self._send(503, {'ok': False, 'error': 'слишком много зрителей'})
                return
        last = gm_stream_join()
        try:
            self.send_response(200)
            self.send_header('Content-Type', 'multipart/x-mixed-replace; boundary=gmframe')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Accel-Buffering', 'no')
            self.send_header('Connection', 'close')
            self.end_headers()
        except Exception:
            gm_stream_leave()
            return
        self.close_connection = True
        misses = 0
        try:
            while True:
                with GM_STREAM_CV:
                    GM_STREAM_CV.wait_for(
                        lambda: GM_STREAM['seq'] != last or GM_STREAM['thread'] is None,
                        timeout=1.2)
                    seq = GM_STREAM['seq']
                    data = GM_STREAM['data']
                    alive = GM_STREAM['thread'] is not None
                if seq == last:
                    if not alive:
                        break
                    # Экран не меняется — кодировщик новых кадров не шлёт, и поток
                    # замирал бы. Тогда берём отдельный снимок экрана: он и
                    # держит картинку, и не даёт соединению закрыться.
                    snap = gm_shot()
                    if snap and time.time() - GM_SHOT['ts'] < 20:
                        data = snap
                    else:
                        misses += 1
                        if misses >= 3:
                            break
                        continue
                misses = 0
                last = seq
                head = (b'--gmframe\r\nContent-Type: image/jpeg\r\nContent-Length: '
                        + str(len(data)).encode() + b'\r\n\r\n')
                self.wfile.write(head + data + b'\r\n')
                self.wfile.flush()
        except Exception:
            pass
        finally:
            gm_stream_leave()

    def _body(self):
        try:
            n = int(self.headers.get('Content-Length') or 0)
        except Exception:
            n = 0
        raw = self.rfile.read(n) if n > 0 else b''
        try:
            return json.loads(raw.decode('utf-8', 'ignore') or '{}')
        except Exception:
            return {}

    def do_GET(self):
        path = self.path.split('?')[0].rstrip('/')
        if path in ('', '/list'):
            with LOCK:
                threading.Thread(target=refresh_names, daemon=True).start()
                self._send(200, public_list())
        elif path == '/health':
            self._send(200, {'ok': True})
        elif path == '/quota':
            self._send(200, {'ok': True, 'quotas': quotas_now()})
        elif path == '/gold':
            qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            acc = (qs.get('acc') or [''])[0].strip()
            if not acc:
                acc = load().get('active') or ''
            if acc not in gold_accounts():
                self._send(400, {'ok': False, 'error': 'аккаунт не найден'})
                return
            force = (qs.get('fresh') or [''])[0] == '1'
            self._send(200, gold_info(acc, force=force))
        elif path == '/emulator':
            self._send(200, emu_status())
        elif path == '/gemmerge':
            self._send(200, gm_status())
        elif path == '/gemmerge/shot':
            data = gm_shot()
            if not data:
                self._send(503, {'ok': False, 'error': 'кадр экрана не получился'})
                return
            self._send_bytes(200, 'image/jpeg', data)
        elif path == '/gemmerge/stream':
            self._stream()
        else:
            self._send(404, {'ok': False, 'error': 'неизвестный запрос'})

    def do_POST(self):
        path = self.path.split('?')[0].rstrip('/')
        data = self._body()
        # Любой меняющий состояние запрос принимаем только со своей страницы.
        if path in ('/add', '/active', '/rename', '/remove', '/gold/run', '/gold/auto',
                    '/gold/daily', '/gold/dailyrun',
                    '/gemmerge/start', '/gemmerge/stop', '/gemmerge/mode', '/gemmerge/limit',
                    '/gemmerge/auto',
                    '/gemmerge/tap', '/gemmerge/swipe', '/gemmerge/key', '/gemmerge/text',
                    '/gemmerge/restart', '/gemmerge/game', '/emulator/restart') and not _same_origin(self):
            self._send(403, {'ok': False, 'error': 'запрос отклонён: не удалось подтвердить источник'})
            return
        with LOCK:
            if path == '/add':
                ok, err = add(data.get('label'), data.get('cookie'))
                if not ok:
                    self._send(400, {'ok': False, 'error': err})
                    return
                d = load()
                a = d['accounts'][-1]
                fill_identity(a)
                save(d)
                ok, err = sync(d)
                if not ok:
                    remove(a['id'])
                    sync()
                    self._send(500, {'ok': False, 'error': 'настройка не принята: ' + err})
                    return
                self._send(200, public_list())
            elif path == '/active':
                ok, err = set_active(data.get('id'))
                if ok:
                    ok2, err2 = sync()
                    if not ok2:
                        self._send(500, {'ok': False, 'error': err2})
                        return
                self._send(200 if ok else 400, public_list() if ok else {'ok': False, 'error': err})
            elif path == '/rename':
                ok, err = rename(data.get('id'), data.get('label'))
                self._send(200 if ok else 400, public_list() if ok else {'ok': False, 'error': err})
            elif path == '/remove':
                ok, err = remove(data.get('id'))
                if ok:
                    sync()
                self._send(200 if ok else 400, public_list() if ok else {'ok': False, 'error': err})
            elif path == '/gold/run':
                acc = str(data.get('acc') or '').strip() or str(load().get('active') or '')
                ok, err = gold_start(acc)
                GOLD_CACHE.pop(acc, None)
                self._send(200 if ok else 400, {'ok': ok, 'note': err, 'error': '' if ok else err})
            elif path == '/gold/auto':
                acc = str(data.get('acc') or '').strip() or str(load().get('active') or '')
                if acc not in gold_accounts():
                    self._send(400, {'ok': False, 'error': 'аккаунт не найден'})
                    return
                flags = gold_auto_read()
                flags[acc] = bool(data.get('on'))
                gold_auto_write(flags)
                self._send(200, {'ok': True, 'auto': flags[acc]})
            elif path == '/gold/daily':
                acc = str(data.get('acc') or '').strip() or str(load().get('active') or '')
                if acc not in gold_accounts():
                    self._send(400, {'ok': False, 'error': 'аккаунт не найден'})
                    return
                flags = gold_daily_read()
                flags[acc] = bool(data.get('on'))
                gold_daily_write(flags)
                self._send(200, {'ok': True, 'daily': flags[acc]})
            elif path == '/gold/dailyrun':
                acc = str(data.get('acc') or '').strip() or str(load().get('active') or '')
                ok, err = gold_start(acc, daily_only=True)
                GOLD_CACHE.pop(acc, None)
                self._send(200 if ok else 400, {'ok': ok, 'note': err, 'error': '' if ok else err})
            elif path == '/gemmerge/start':
                gm_flags_write(True, True)
                ok, err = gm_start()
                self._send(200 if ok else 400, {'ok': ok, 'note': err, 'error': '' if ok else err})
            elif path == '/gemmerge/stop':
                ok, err = gm_stop()
                self._send(200 if ok else 400, {'ok': ok, 'note': err, 'error': '' if ok else err})
            elif path == '/gemmerge/mode':
                mode = str(data.get('mode') or 'auto').strip()
                if mode not in ('auto', 'play', 'fill'):
                    self._send(400, {'ok': False, 'error': 'неизвестный режим'})
                    return
                gm_want_write(mode)
                self._send(200, {'ok': True, 'want': gm_want_read()})
            elif path == '/gemmerge/auto':
                cur = gm_flags_read()
                play = data.get('play', cur['play'])
                start = data.get('start', cur['start'])
                cur = gm_flags_write(bool(play), bool(start))
                if cur['play'] or cur['start']:
                    ok, err = gm_start()
                else:
                    ok, err = gm_stop()
                self._send(200 if ok else 400,
                           {'ok': ok, 'error': '' if ok else err, 'flags': cur})
            elif path == '/emulator/restart':
                ok, err = emu_restart()
                self._send(200 if ok else 400, {'ok': ok, 'error': '' if ok else err})
            elif path in ('/gemmerge/restart', '/gemmerge/game'):
                ok, err = gm_manual(path.rsplit('/', 1)[-1])
                self._send(200 if ok else 400, {'ok': ok, 'note': err, 'error': '' if ok else err})
            elif path == '/gemmerge/limit':
                try:
                    n = int(data.get('limit'))
                except Exception:
                    n = 0
                if not (1 <= n <= 200):
                    self._send(400, {'ok': False, 'error': 'нужно число от 1 до 200'})
                    return
                gm_limit_write(n)
                self._send(200, {'ok': True, 'limit': gm_limit_read()})
            elif path in ('/gemmerge/tap', '/gemmerge/swipe', '/gemmerge/key', '/gemmerge/text'):
                ok, err = False, 'неизвестное действие'
                if path == '/gemmerge/tap':
                    try:
                        x = float(data.get('x')); y = float(data.get('y'))
                        if 0 <= x <= 1 and 0 <= y <= 1:
                            ok, err = gm_tap(x, y)
                        else:
                            err = 'координаты вне экрана'
                    except Exception:
                        err = 'нужны координаты касания'
                elif path == '/gemmerge/swipe':
                    try:
                        ok, err = gm_swipe(data.get('x1'), data.get('y1'),
                                           data.get('x2'), data.get('y2'), data.get('ms'))
                    except Exception:
                        err = 'нужны координаты свайпа'
                elif path == '/gemmerge/key':
                    ok, err = gm_key(data.get('key'))
                else:
                    ok, err = gm_text(data.get('text'))
                self._send(200 if ok else 400, {'ok': ok, 'error': '' if ok else err})
            else:
                self._send(404, {'ok': False, 'error': 'неизвестный запрос'})


def serve():
    os.umask(0o022)
    httpd = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    threading.Thread(target=refresh_names, daemon=True).start()
    httpd.serve_forever()


# ---------- запуск из консоли ----------

def seed_from_nginx(path, label, make_active=True):
    """Заводим аккаунт из уже прописанного набора печенек в настройке."""
    try:
        with open(path, encoding='utf-8') as f:
            text = f.read()
    except Exception as e:
        return False, 'не прочитать настройку: %s' % e
    m = re.search(r'proxy_set_header\s+Cookie\s+"([^"]*)"', text)
    if not m:
        return False, 'набор печенек не найден'
    return add(label, m.group(1), make_active=make_active)


def main(argv):
    cmd = argv[1] if len(argv) > 1 else 'list'
    if cmd == 'serve':
        serve()
        return 0
    if cmd == 'list':
        print(json.dumps(public_list(), ensure_ascii=False, indent=2))
        return 0
    if cmd == 'sync':
        ok, err = sync()
        print('ок' if ok else err)
        return 0 if ok else 1
    if cmd == 'add':
        label = argv[2] if len(argv) > 2 else 'Аккаунт'
        cookie = argv[3] if len(argv) > 3 else sys.stdin.read()
        ok, err = add(label, cookie, make_active='--active' in argv)
        if ok:
            d = load()
            fill_identity(d['accounts'][-1])
            save(d)
            ok, err = sync()
        print('ок' if ok else err)
        return 0 if ok else 1
    if cmd == 'seed-from-nginx':
        path = argv[2] if len(argv) > 2 else '/etc/nginx/tb-cookie.conf'
        label = argv[3] if len(argv) > 3 else 'Основной'
        ok, err = seed_from_nginx(path, label, make_active='--active' in argv)
        if ok:
            d = load()
            fill_identity(d['accounts'][-1])
            save(d)
            ok, err = sync()
        print('ок' if ok else err)
        return 0 if ok else 1
    if cmd == 'active':
        ok, err = set_active(argv[2]); sync() if ok else None
        print('ок' if ok else err)
        return 0 if ok else 1
    if cmd == 'remove':
        ok, err = remove(argv[2]); sync() if ok else None
        print('ок' if ok else err)
        return 0 if ok else 1
    if cmd == 'rename':
        ok, err = rename(argv[2], argv[3] if len(argv) > 3 else '')
        print('ок' if ok else err)
        return 0 if ok else 1
    if cmd == 'set-cookie':
        ok, err = set_cookie(argv[2] if len(argv) > 2 else 'active',
                             argv[3] if len(argv) > 3 else sys.stdin.read())
        if ok:
            ok, err = sync()
        print('ок' if ok else err)
        return 0 if ok else 1
    if cmd == 'names':
        refresh_names()
        print('ок')
        return 0
    print(__doc__)
    return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv))
