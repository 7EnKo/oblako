#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Учёт нескольких аккаунтов для зеркала.

Держит наборы печенек в одном файле, собирает из них карту для nginx и
показывает список странице. nginx по выбранному номеру подставляет нужный
набор печенек в запросы к хранилищу, поэтому переключение аккаунта не
требует входа заново.

Запуск: tb-accounts.py serve | list | add | remove | rename | active | signin | sync
"""

import json
import os
import re
import subprocess
import sys
import threading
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


# Адреса самой Google: по ним и само хранилище на странице входа считает,
# что перед ним вход через аккаунт Google. Своего способа входа оно не
# сообщает ни одним из доступных запросов, поэтому в записи лежит понятое
# по адресу значение, а верное — можно задать вручную (команда signin).
GOOGLE_MAILS = ('gmail.com', 'google.com', 'googlemail.com')


def signin_kind(mail):
    """Способ входа аккаунта по его адресу: 'google' или 'email'.
    Пусто — когда адреса ещё нет, тогда и говорить нечего."""
    addr = str(mail or '').strip().lower()
    if '@' not in addr:
        return ''
    return 'google' if addr.rsplit('@', 1)[1] in GOOGLE_MAILS else 'email'


def signin_of(a):
    """Способ входа для показа: ручная пометка важнее понятой по адресу."""
    return str(a.get('signin_manual') or a.get('signin') or '')


def set_signin(acc_id, kind):
    """Пометка способа входа вручную: google | email | auto (снять пометку).
    Нужна, когда по адресу аккаунт выглядит одним, а входит иначе."""
    kind = str(kind or '').strip().lower()
    if kind not in ('google', 'email', 'auto'):
        return False, 'нужно google, email или auto'
    d = load()
    for a in d.get('accounts') or []:
        if str(a.get('id')) == str(acc_id):
            if kind == 'auto':
                a.pop('signin_manual', None)
            else:
                a['signin_manual'] = kind
            save(d)
            return True, ''
    return False, 'аккаунт не найден'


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
        acc['signin'] = signin_kind(mail)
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
            'signin': signin_of(a),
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
        kind = signin_kind(a.get('email'))
        if kind and kind != a.get('signin'):
            a['signin'] = kind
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
        else:
            self._send(404, {'ok': False, 'error': 'неизвестный запрос'})

    def do_POST(self):
        path = self.path.split('?')[0].rstrip('/')
        data = self._body()
        # Любой меняющий состояние запрос принимаем только со своей страницы.
        if path in ('/add', '/active', '/rename', '/remove') and not _same_origin(self):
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
    if cmd == 'signin':
        ok, err = set_signin(argv[2] if len(argv) > 2 else '', argv[3] if len(argv) > 3 else '')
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
