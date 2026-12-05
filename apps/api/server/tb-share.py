#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Публичные ссылки на файлы облака.

Ссылка открывается без пароля сайта: доступ закрывает только сама метка и её
срок. В адресе нет слов, из-за которых ссылки срезают блокировщики рекламы
(share, pshare, share_id). Файл берёт служба показа, которая уже умеет
отдавать файлы с печенками аккаунта, — своей работы с чужими ключами здесь нет.

Адреса одной и той же ссылки (клиенту выдаётся короткий читаемый код,
длинная метка остаётся для уже разосланных ссылок):
  /p/<код>[/имя] — страница предпросмотра (без пароля, без скриптов)
  /t/<код>[/имя] — тот же файл простым текстом (для читалок и роботов)
  /f/<код>       — сам файл, на скачивание
  /v/<код>       — те же байты, но для показа внутри страницы
  /s/<метка>     — то же, что /p/, но по длинной метке (старые ссылки)
  /mint          — выдача ссылки (только по паролю сайта, зовётся из клиента)
  /              — сам корень домена (без пути и без параметров): показывает файл,
                   выбранный кнопкой на его странице; /?p=<код> — страница, /?t=<код> —
                   текст, POST /root/<код> — выбрать файл для главной страницы

Клиенту выдаём адреса с окончанием .html: часть читалок открывает только то,
что похоже на веб-страницу, а адрес без расширения считает файлом.
"""
import base64
import hashlib
import hmac
import html as _h
import json
import os
import re
import secrets
import threading
import time
import urllib.error
import urllib.parse
import sys
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = 8793
KEY_FILE = '/etc/tb-share.key'
STORE_FILE = '/etc/tb-share-links.json'   # короткий код -> сама метка
STORE_LOCK = threading.Lock()
MAIN_HOST = os.environ.get('TB_SHARE_HOST', 'ai.konstant.tech').strip()  # домен коротких адресов
ROOT_FILE = '/etc/tb-share-root.json'                  # какой файл сейчас на «голом» корне
PLACEHOLDER = '/var/www/ai.konstant.tech/index.html'   # прежняя страница-заглушка пустого корня
ROOT_LOCK = threading.Lock()
VIEW = 'http://127.0.0.1:8790'          # служба показа: умеет отдать файл
TTL_HOURS = 6 * 24                      # срок ссылки по умолчанию
TEXT_LIMIT = 300000                     # сколько знаков файла показываем на странице
MAX_HOURS = 6 * 24                      # подпись на сами файлы живёт около 7 суток

IMG = set('jpg jpeg png gif webp bmp svg avif heic heif jfif ico'.split())
VID = set('mp4 mov m4v webm mkv avi wmv flv 3gp mpeg mpg ts'.split())
AUD = set('mp3 wav m4a aac flac ogg oga opus wma amr'.split())
TXT = set(('txt md markdown js mjs cjs jsx ts tsx py css scss less html htm json csv xml yml yaml '
           'ini cfg conf log sh bash bat cmd sql svelte vue java c h cpp hpp go rs php rb toml '
           'patch diff srt vtt env gitignore').split())
ARC = set('zip rar 7z tar gz tgz bz2 xz'.split())

LABEL = {'image': 'изображение', 'video': 'видео', 'audio': 'звук', 'pdf': 'документ PDF',
         'text': 'текстовый файл', 'archive': 'архив', 'other': 'файл'}

SERVICE_HOSTS = ('.terabox.best', '.terabox.com', '.terabox.app', '.teraboxapp.com',
                 '.1024terabox.com', '.dubox.com', '.terabox.net', '.googleapis.com')


# ---------- подпись ----------

def _key():
    try:
        with open(KEY_FILE, 'rb') as f:
            k = f.read().strip()
        if k:
            return k
    except OSError:
        pass
    k = os.urandom(32)
    with open(KEY_FILE, 'wb') as f:
        f.write(k)
    os.chmod(KEY_FILE, 0o600)
    return k


def _b64(raw):
    return base64.urlsafe_b64encode(raw).decode().rstrip('=')


def _unb64(s):
    return base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))


def sign(payload):
    body = _b64(json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))
    mac = hmac.new(_key(), body.encode('ascii'), hashlib.sha256).digest()
    return body + '.' + _b64(mac)


def check(token):
    try:
        body, mac = token.split('.', 1)
        want = hmac.new(_key(), body.encode('ascii'), hashlib.sha256).digest()
        if not hmac.compare_digest(want, _unb64(mac)):
            return None
        p = json.loads(_unb64(body))
        if not p.get('u') or int(p.get('exp', 0)) < time.time():
            return None
        return p
    except Exception:
        return None


# ---------- короткие коды ----------

def _store_read():
    try:
        with open(STORE_FILE, 'r', encoding='utf-8') as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def _store_write(d):
    tmp = STORE_FILE + '.new'
    try:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(d, f, ensure_ascii=False, separators=(',', ':'))
        os.replace(tmp, STORE_FILE)
        os.chmod(STORE_FILE, 0o600)
    except Exception:
        pass


def _store_make(payload):
    now = time.time()
    abc = 'abcdefghijkmnpqrstuvwxyz23456789'
    with STORE_LOCK:
        d = {k: v for k, v in _store_read().items() if int(v.get('exp', 0)) > now}
        code = ''
        for _ in range(60):
            code = ''.join(secrets.choice(abc) for _ in range(10))
            if code not in d:
                break
        d[code] = payload
        _store_write(d)
    return code


def _store_get(code):
    with STORE_LOCK:
        d = _store_read()
    p = d.get(code)
    if not p or int(p.get('exp', 0)) < time.time():
        return None
    return p


# ---------- выбор файла для «голого» корня домена ----------

def _root_get():
    try:
        with open(ROOT_FILE, 'r', encoding='utf-8') as f:
            d = json.load(f)
        if isinstance(d, dict):
            return str(d.get('code') or ''), str(d.get('name') or '')
    except Exception:
        pass
    return '', ''


def _root_set(code, name):
    with ROOT_LOCK:
        tmp = ROOT_FILE + '.new'
        try:
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump({'code': code, 'name': name, 'ts': int(time.time())}, f,
                          ensure_ascii=False)
            os.replace(tmp, ROOT_FILE)
            os.chmod(ROOT_FILE, 0o600)
            return True
        except Exception:
            return False


def _root_clear():
    with ROOT_LOCK:
        try:
            os.replace(ROOT_FILE, ROOT_FILE + '.old')
        except Exception:
            pass


_TR = {'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'e', 'ж': 'zh', 'з': 'z',
       'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r',
       'с': 's', 'т': 't', 'у': 'u', 'ф': 'f', 'х': 'h', 'ц': 'c', 'ч': 'ch', 'ш': 'sh',
       'щ': 'sch', 'ъ': '', 'ы': 'y', 'ь': '', 'э': 'e', 'ю': 'yu', 'я': 'ya'}


def _slug(n):
    """Читаемый хвост адреса: имя файла латиницей, без пробелов и лишних знаков."""
    s = str(n or '').lower()
    s = ''.join(_TR.get(ch, ch) for ch in s)
    s = re.sub(r'[^a-z0-9._-]+', '-', s).strip('-._')
    return s[:48]


# ---------- мелочи ----------

def _ext(n):
    s = str(n or '')
    d = s.rfind('.')
    return s[d + 1:].lower() if 0 <= d < len(s) - 1 else ''


def _kind(n):
    e = _ext(n)
    if e in IMG:
        return 'image'
    if e in VID:
        return 'video'
    if e in AUD:
        return 'audio'
    if e == 'pdf':
        return 'pdf'
    if e in TXT:
        return 'text'
    if e in ARC:
        return 'archive'
    return 'other'


def _sz(n):
    try:
        v = float(int(n or 0))
    except Exception:
        return ''
    if v <= 0:
        return ''
    u = ['\u0411', '\u041a\u0411', '\u041c\u0411', '\u0413\u0411', '\u0422\u0411', '\u041f\u0411']
    i = 0
    while v >= 1024 and i < len(u) - 1:
        v /= 1024.0
        i += 1
    s = ('%.0f' % v) if (i == 0 or v >= 100) else ('%.1f' % v)
    return s.replace('.', ',') + ' ' + u[i]


def _code(u):
    return base64.urlsafe_b64encode(str(u).encode('utf-8')).decode('ascii').rstrip('=')


def _allowed(u):
    """Служба показа принимает только адреса самого хранилища — здесь та же
    проверка, чтобы выдать ссылку на то, что действительно откроется."""
    try:
        sp = urllib.parse.urlsplit(u)
    except Exception:
        return False
    if sp.scheme not in ('http', 'https'):
        return False
    host = (sp.hostname or '').lower()
    if not host or host == 'localhost' or re.match(
            r'^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)', host):
        return False
    if 'X-Goog-Signature' in sp.query:
        return True
    if host.endswith('.googleapis.com'):
        return True
    for d in SERVICE_HOSTS:
        if host == d[1:] or host.endswith(d):
            return True
    return False


# ---------- разговор со службой показа ----------

def _q(query, key):
    vals = urllib.parse.parse_qs(query or '').get(key)
    return vals[0] if vals else ''


def _hop(url, rng=None, timeout=900):
    h = {'User-Agent': 'tb-share'}
    if rng:
        h['Range'] = rng
    return urllib.request.urlopen(urllib.request.Request(url, headers=h), timeout=timeout)


def _file_url(u, name, entry, dl):
    q = {'u': _code(u), 'name': name}
    if entry:
        q['entry'] = entry
    if dl:
        q['dl'] = '1'
    return VIEW + '/file?' + urllib.parse.urlencode(q)


def _view_json(path, u, name, extra):
    q = {'u': _code(u), 'name': name}
    q.update(extra or {})
    url = VIEW + path + '?' + urllib.parse.urlencode(q)
    try:
        r = _hop(url, None, 180)
        try:
            return json.loads(r.read().decode('utf-8', 'replace'))
        finally:
            try:
                r.close()
            except Exception:
                pass
    except Exception:
        return {}


# ---------- служба ----------

class H(BaseHTTPRequestHandler):
    server_version = 'tb-share'
    protocol_version = 'HTTP/1.0'

    def log_message(self, *a):
        pass

    def _out(self, code, body, ctype, extra=None):
        if isinstance(body, str):
            body = body.encode('utf-8')
        extra = dict(extra or {})
        if code < 400:
            # содержимое и так публичное: разрешаем читать его из браузера,
            # иначе часть читалок получает «Failed to fetch» без ответа
            extra.setdefault('Access-Control-Allow-Origin', '*')
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command == 'HEAD':
            return
        try:
            self.wfile.write(body)
        except Exception:
            pass

    # ----- маршруты -----

    def do_GET(self):
        sp = urllib.parse.urlsplit(self.path)
        path = sp.path
        if path.startswith('/mint'):
            return self._mint(sp.query, None)
        if path in ('', '/'):
            # сам корень домена: без параметров — выбранный файл, ?p=<код> — страница,
            # ?t=<код> — простой текст. Читалки надёжнее всего открывают именно корень.
            return self._root(sp.query)
        want_html = bool(re.search(r'\.html?$', urllib.parse.unquote(path), re.I))
        for pref, act in (('/s/', 'page'), ('/p/', 'page'), ('/v/', 'view'),
                          ('/f/', 'file'), ('/t/', 'text')):
            if not path.startswith(pref):
                continue
            segs = [urllib.parse.unquote(s) for s in path[len(pref):].split('/') if s]
            if not segs:
                return self._out(404, 'Ссылка не подходит.\n', 'text/plain; charset=utf-8')
            ref = re.sub(r'\.(html?|txt)$', '', segs[0], flags=re.I)
            if not ref:
                return self._out(404, 'Ссылка не подходит.\n', 'text/plain; charset=utf-8')
            p = check(ref) or _store_get(ref)
            if not p:
                return self._out(403, 'Ссылка не подходит или срок её истёк.\n',
                                 'text/plain; charset=utf-8')
            if act == 'page':
                return self._page(ref, p, sp.query)
            if act == 'text':
                return self._plain(ref, p, sp.query, want_html)
            return self._relay(p, _q(sp.query, 'entry'), inline=(act == 'view'))
        return self._out(404, 'Нет такой страницы.\n', 'text/plain; charset=utf-8')

    def do_POST(self):
        sp = urllib.parse.urlsplit(self.path)
        if sp.path.startswith('/root/'):
            # кнопка «показать этот файл на главной» на странице файла
            return self._publish(sp.path[len('/root/'):])
        if not sp.path.startswith('/mint'):
            return self._out(404, 'Нет такой страницы.\n', 'text/plain; charset=utf-8')
        n = int(self.headers.get('Content-Length') or 0)
        raw = self.rfile.read(n) if n else b''
        body = None
        if raw:
            txt = raw.decode('utf-8', 'replace')
            try:
                j = json.loads(txt)
                body = {str(k): str(v) for k, v in j.items()} if isinstance(j, dict) else None
            except Exception:
                body = {k: v[0] for k, v in urllib.parse.parse_qs(txt).items()}
        return self._mint(sp.query, body)

    def do_HEAD(self):
        self.do_GET()

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Accept, Accept-Language, Range')
        self.send_header('Access-Control-Max-Age', '600')
        self.send_header('Content-Length', '0')
        self.end_headers()

    # ----- «голый» корень домена -----

    def _root(self, query):
        code = _q(query, 'p').strip()
        if not code:
            t = _q(query, 't').strip()
            if t:
                p = check(t) or _store_get(t)
                if not p:
                    return self._out(403, 'Ссылка не подходит или срок её истёк.\n',
                                     'text/plain; charset=utf-8')
                return self._plain(t, p, '', False)
        if code:
            p = check(code) or _store_get(code)
            if not p:
                return self._out(403, 'Ссылка не подходит или срок её истёк.\n',
                                 'text/plain; charset=utf-8')
            return self._page(code, p, query)
        cur, _nm = _root_get()
        if cur:
            p = check(cur) or _store_get(cur)
            if p:
                return self._page(cur, p, '', True)
            _root_clear()
        try:
            with open(PLACEHOLDER, 'rb') as f:
                data = f.read()
            return self._out(200, data, 'text/html; charset=utf-8',
                             {'Pragma': 'no-cache', 'Expires': '0'})
        except Exception:
            return self._out(200, TPL_EMPTY, 'text/html; charset=utf-8')

    def _publish(self, tail):
        code = re.sub(r'\.(html?|txt)$', '', urllib.parse.unquote(tail).strip('/'), flags=re.I)
        p = (check(code) or _store_get(code)) if code else None
        if not p:
            return self._out(403, 'Эта ссылка не подходит или срок её истёк. '
                                  'Обновите страницу файла и нажмите кнопку ещё раз.\n',
                             'text/plain; charset=utf-8')
        nm = str(p.get('name') or 'файл')
        if not _root_set(code, nm):
            return self._out(500, 'Не вышло запомнить выбор. Нажмите кнопку ещё раз.\n',
                             'text/plain; charset=utf-8')
        bare = 'https://' + MAIN_HOST + '/'
        return self._out(200, TPL_SAVED.format(nm=_h.escape(nm), bare=_h.escape(bare),
                                              page=_h.escape(bare + '?p=' + code)),
                         'text/html; charset=utf-8')

    # ----- выдача ссылки -----

    def _mint(self, query, body):
        def val(k):
            if body and str(body.get(k) or '').strip():
                return str(body[k]).strip()
            return _q(query, k).strip()
        u = val('u')
        name = val('name')
        size = val('size')
        if not u:
            return self._out(400, '{"errno":1,"msg":"нет адреса файла"}',
                             'application/json; charset=utf-8')
        if not _allowed(u):
            try:
                sys.stderr.write('отказ в ссылке: %s\n' % (urllib.parse.urlsplit(u).hostname or '?'))
            except Exception:
                pass
            return self._out(400, '{"errno":1,"msg":"адрес файла не от службы"}',
                             'application/json; charset=utf-8')
        try:
            hours = int(val('hours') or TTL_HOURS)
        except ValueError:
            hours = TTL_HOURS
        hours = max(1, min(hours, MAX_HOURS))
        exp = int(time.time()) + hours * 3600
        payload = {'u': u, 'name': name, 'size': size, 'exp': exp}
        tok = sign(payload)
        code = _store_make(payload)
        host = (self.headers.get('Host') or 'ai.konstant.tech').split(':')[0]
        base = 'https://' + host
        bare = 'https://' + MAIN_HOST + '/'
        return self._out(200, json.dumps({'errno': 0,
                                          'url': base + '/?p=' + code,
                                          'page': base + '/p/' + code + '.html',
                                          'dl': base + '/f/' + code,
                                          'txt': base + '/t/' + code + '.html',
                                          'txt_raw': base + '/t/' + code,
                                          'bare': bare,
                                          'tok': base + '/s/' + tok, 'exp': exp},
                                         ensure_ascii=False),
                         'application/json; charset=utf-8')

    # ----- байты файла -----

    def _relay(self, p, entry, inline):
        name = p.get('name') or 'file'
        url = _file_url(p['u'], name, entry, dl=not inline)
        rng = self.headers.get('Range') or ''
        try:
            r = _hop(url, rng or None, 900)
        except urllib.error.HTTPError as e:
            r = e
        except Exception as e:
            return self._out(502, 'Файл сейчас не отдаётся: ' + str(e)[:120] + '\n',
                             'text/plain; charset=utf-8')
        try:
            code = getattr(r, 'status', None) or getattr(r, 'code', 200) or 200
            hd = {k.lower(): v for k, v in r.getheaders()}
        except Exception:
            try:
                r.close()
            except Exception:
                pass
            return self._out(502, 'Файл сейчас не отдаётся.\n', 'text/plain; charset=utf-8')
        self.send_response(code)
        self.send_header('Content-Type', hd.get('content-type') or 'application/octet-stream')
        for h in ('content-length', 'content-range', 'content-disposition'):
            if hd.get(h):
                self.send_header(h.title(), hd[h])
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Cache-Control', 'no-store' if not inline else 'private, max-age=600')
        self.end_headers()
        if self.command == 'HEAD':
            try:
                r.close()
            except Exception:
                pass
            return
        try:
            while True:
                b = r.read(65536)
                if not b:
                    break
                self.wfile.write(b)
        except Exception:
            pass
        try:
            r.close()
        except Exception:
            pass

    # ----- текст файла -----

    def _direct_bytes(self, u, limit):
        r = _hop(u, 'bytes=0-%d' % (limit - 1), 90)
        try:
            return r.read(limit)
        finally:
            try:
                r.close()
            except Exception:
                pass

    def _read_text(self, u, name, limit=TEXT_LIMIT):
        """Возвращает (текст, вид): сперва спрашиваем службу показа, а если она
        не справилась — читаем файл прямо по его адресу."""
        d = _view_json('/inspect', u, name, {})
        kind = (d or {}).get('kind') or ''
        if kind == 'text':
            parts = [d.get('text') or '']
            nxt = d.get('next')
            have = len(parts[0])
            for _ in range(40):
                if not nxt or have >= limit:
                    break
                d2 = _view_json('/more', u, name, {'from': nxt})
                t = (d2 or {}).get('text') or ''
                if not t:
                    break
                parts.append(t)
                have += len(t)
                nxt = (d2 or {}).get('next')
            return ''.join(parts), 'text'
        if _ext(name) in TXT:
            try:
                txt = self._direct_bytes(u, limit).decode('utf-8', 'replace')
                if txt.strip():
                    return txt, 'text'
            except Exception:
                pass
        return '', kind

    def _plain(self, ref, p, query, want_html=False):
        nm = str(p.get('name') or 'file')
        # ссылки ведут на основной домен: страница открывается и с других наших адресов
        host = MAIN_HOST
        dl = 'https://' + host + '/f/' + ref
        entry = _q(query, 'entry').strip()
        text = ''
        if entry:
            d = _view_json('/piece', p['u'], nm, {'entry': entry})
            text = (d or {}).get('text') or ''
        if not text.strip():
            text, _k = self._read_text(p['u'], nm, 600000)
        if not text.strip():
            d = _view_json('/inspect', p['u'], nm, {})
            if (d or {}).get('kind') == 'zip':
                rows = [str(e.get('name') or '') + '\t' + _sz(e.get('size'))
                        for e in (d.get('entries') or [])]
                if rows:
                    text = 'В архиве записей: %d\n' % len(rows) + '\n'.join(rows)
        head = 'Файл: %s\nПрямая ссылка: %s\n' % (nm, dl)
        if text.strip():
            out = head + '\n' + text.rstrip('\n') + '\n'
        else:
            out = (head + '\nСодержимое простым текстом показать не вышло — '
                   'файл можно скачать по ссылке выше.\n')
        # Если сюда заходит браузер или робот-читалка (они просят именно html),
        # отдаём такую же безобидную страницу без скриптов — многие читалки
        # разбирают только html, и простой текст для них выглядит как ошибка.
        accept = (self.headers.get('Accept') or '').lower()
        if want_html or 'text/html' in accept:
            return self._out(200, TPL_MIN.format(nm=_h.escape(nm), dl=_h.escape(dl),
                                                 body=_h.escape(out)),
                             'text/html; charset=utf-8',
                             {'X-Content-Type-Options': 'nosniff',
                              'X-Robots-Tag': 'noindex, nofollow'})
        return self._out(200, out, 'text/plain; charset=utf-8',
                         {'X-Content-Type-Options': 'nosniff',
                          'X-Robots-Tag': 'noindex, nofollow'})

    # ----- страница предпросмотра -----

    def _page(self, ref, p, query, on_root=False):
        nm = str(p.get('name') or 'file')
        e_nm = _h.escape(nm)
        ext = (_ext(nm) or 'файл').upper()[:4]
        size = str(p.get('size') or '')
        exp = int(p.get('exp') or 0)
        frm = _q(query, 'from').strip()
        entry = _q(query, 'entry').strip()
        kind = _kind(nm)
        text = ''
        nxt = None
        total = size
        entries = []
        note = ''

        if kind in ('text', 'archive', 'other'):
            if frm:
                d = _view_json('/more', p['u'], nm, {'from': frm})
                kind = 'text'
                text = d.get('text') or ''
                nxt = d.get('next')
                total = str(d.get('size') or size)
            else:
                d = _view_json('/inspect', p['u'], nm, {})
                k = (d or {}).get('kind') or ''
                if k == 'text':
                    kind = 'text'
                    text = d.get('text') or ''
                    nxt = d.get('next')
                    total = str(d.get('size') or size)
                elif k == 'zip':
                    kind = 'archive'
                    entries = d.get('entries') or []
                elif k in ('image', 'video', 'audio', 'pdf'):
                    kind = k
                elif k == 'other':
                    kind = 'other'
                else:
                    note = 'Содержимое посмотреть не вышло — файл можно скачать.'

        # текст показываем целиком: страницу читают и роботы, которым нужен
        # весь файл, а не только первая порция
        if kind != 'text' and _ext(nm) in TXT:
            alt, k2 = self._read_text(p['u'], nm)
            if k2 == 'text' and alt.strip():
                kind, text, nxt, note = 'text', alt, None, ''
        elif kind == 'text' and nxt:
            more, _k = self._read_text(p['u'], nm)
            if len(more) > len(text or ''):
                text, nxt, note = more, None, ''

        if kind == 'archive' and entry:
            d = _view_json('/piece', p['u'], nm, {'entry': entry})
            text = (d or {}).get('text') or ''
            if not text:
                note = 'Эту запись не покажем — её можно скачать.'

        # ----- что показать -----
        body = ''
        if kind == 'image':
            body = ('<p class="note">Если картинка не показалась — скачайте её кнопкой «Скачать».</p>'
                    '<img class="media" src="/v/%s" alt="%s">' % (ref, e_nm))
        elif kind == 'video':
            body = ('<video class="media" controls playsinline preload="metadata" src="/v/%s"></video>'
                    '<p class="note">Если видео не запускается — скачайте его кнопкой «Скачать».</p>' % ref)
        elif kind == 'audio':
            body = ('<audio controls src="/v/%s"></audio>'
                    '<p class="note">Если звук не играет — скачайте файл кнопкой «Скачать».</p>' % ref)
        elif kind == 'pdf':
            body = '<iframe class="pdf" src="/v/%s" title="%s"></iframe>' % (ref, e_nm)
        elif kind == 'text':
            if text:
                body = '<pre class="code">%s</pre>' % _h.escape(text)
                if nxt:
                    body += ('<p class="note">Показано начало%s. '
                             '<a class="btn" href="/p/%s?from=%s">Показать продолжение</a></p>'
                             % ((' из ' + _sz(total)) if _sz(total) else '', ref, _h.escape(str(nxt))))
                elif _sz(total):
                    body += '<p class="note">Показан весь файл — %s.</p>' % _sz(total)
            else:
                body = '<p class="note">%s</p>' % _h.escape(note or 'Этот файл можно скачать.')
        elif kind == 'archive':
            if entries:
                rows = ''
                for e in entries:
                    n2 = str(e.get('name') or '')
                    enc = urllib.parse.quote(n2, safe='')
                    rows += ('<div class="rowwrap"><a class="row%s" href="/p/%s?entry=%s">'
                             '<span class="ext2">%s</span><span class="nm2">%s</span>'
                             '<span class="sz">%s</span></a>'
                             '<a class="dlc" href="/f/%s?entry=%s">скачать</a></div>'
                             % (' on' if n2 == entry else '', ref, enc,
                                _h.escape((_ext(n2) or 'файл').upper()[:4]), _h.escape(n2),
                                _sz(e.get('size')), ref, enc))
                body = ('<div class="ziphead">В архиве записей: %d</div>%s'
                        % (len(entries), rows))
                if text:
                    body += '<pre class="code">%s</pre>' % _h.escape(text)
                elif entry:
                    body += '<p class="note">%s</p>' % _h.escape(note)
            else:
                body = '<p class="note">%s</p>' % _h.escape(
                    note or 'Перечень архива показать не вышло — архив можно скачать.')
        else:
            body = '<p class="note">%s</p>' % _h.escape(
                note or 'Для таких файлов предпросмотра нет — скачайте файл кнопкой «Скачать».')

        host = MAIN_HOST
        direct = 'https://' + host + '/f/' + ref
        txturl = 'https://' + host + '/t/' + ref
        till = time.strftime('%d.%m.%Y %H:%M', time.localtime(exp)) if exp else ''
        openbtn = ('<a class="btn" href="/v/%s" target="_blank" rel="noreferrer">Открыть отдельно</a>'
                   % ref) if kind in ('image', 'video', 'audio', 'pdf') else ''

        bare = 'https://' + MAIN_HOST + '/'
        if on_root:
            rootbox = ('<div class="foot" style="border-top:1px solid #2a2f3a">'
                       '<b>Этот файл сейчас показывается на главной странице.</b> '
                       'Постоянные адреса без пути и без параметров: <span class="url">%s</span>'
                       '<div class="mini">Тот же файл открывается и по адресу <span class="url">'
                       'https://konstant.tech/</span> — это свежий адрес, если читалка запомнила '
                       'старую версию страницы. Чтобы показать другой файл — откройте его страницу '
                       'и нажмите там кнопку «Показать этот файл на главной».</div></div>'
                       % _h.escape(bare))
        else:
            rootbox = ('<div class="foot" style="border-top:1px solid #2a2f3a">'
                       '<form method="post" action="https://%s/root/%s">'
                       '<button class="btn primary" type="submit">Показать этот файл на главной</button>'
                       '</form>'
                       '<div class="mini">Кнопка подменяет содержимое адреса <span class="url">%s</span> '
                       '(сам домен, без пути и без параметров) на эту страницу. Так удобно отдавать '
                       'файл читалкам, которые открывают только домен.</div></div>'
                       % (_h.escape(MAIN_HOST), _h.escape(ref), _h.escape(bare)))
        page = PAGE.format(
            title=e_nm, ext=_h.escape(ext), name=e_nm,
            kind=_h.escape(LABEL.get(kind, 'файл')) + ((' · ' + _sz(total)) if _sz(total) else ''),
            tok=ref, body=body, openbtn=openbtn, direct=_h.escape(direct),
            txturl=_h.escape(txturl), till=_h.escape(till), rootbox=rootbox)
        # с «голого» корня отдаём как раньше и просим вообще не запоминать страницу
        hdr = ({'Pragma': 'no-cache', 'Expires': '0'} if on_root else
               {'X-Content-Type-Options': 'nosniff',
                'Referrer-Policy': 'no-referrer',
                'X-Robots-Tag': 'noindex, nofollow'})
        return self._out(200, page, 'text/html; charset=utf-8', hdr)


TPL_EMPTY = """<!doctype html>
<html lang="ru"><head>
<meta charset="utf-8">
<meta name="robots" content="noindex,nofollow">
<title>Здесь пока ничего нет</title>
</head>
<body>
<p>Здесь пока ничего нет.</p>
</body></html>
"""


TPL_SAVED = """<!doctype html>
<html lang="ru"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Файл выбран для главной</title>
<style>
body{{margin:0;padding:24px 16px 48px;background:#12141a;color:#e8eaf0;
  font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}}
.wrap{{max-width:760px;margin:0 auto}}
.card{{background:#1b1e26;border:1px solid #2a2f3a;border-radius:14px;padding:18px}}
h1{{font-size:18px;margin:0 0 10px}}
a{{color:#9fb4ff}}
.url{{display:block;margin:8px 0 0;padding:10px 12px;background:#0d0f14;border:1px dashed #39404f;
  border-radius:9px;color:#c8d2ea;font:13px ui-monospace,Menlo,Consolas,monospace;
  overflow-wrap:anywhere;user-select:all}}
.btn{{display:inline-block;margin-top:14px;padding:10px 16px;border-radius:9px;background:#3b6ef6;
  color:#fff;text-decoration:none;font-weight:600}}
.mini{{color:#98a0b3;font-size:13px;margin-top:10px}}
</style></head>
<body><div class="wrap"><div class="card">
<h1>Готово: на главной странице теперь файл «{nm}»</h1>
<div>Адреса, которые открывают именно этот файл (сам домен, без пути и без параметров):</div>
<span class="url">{bare}</span>
<span class="url">https://konstant.tech/</span>
<div class="mini">Обычная страница этого файла: <a href="{page}">{page}</a></div>
<div class="mini">Чтобы показать на главной другой файл — откройте его страницу и нажмите на ней ту же кнопку.</div>
<a class="btn" href="{bare}">Открыть главную</a>
</div></div></body></html>
"""


TPL_MIN = """<!doctype html>
<html lang="ru"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>{nm} — текст файла</title>
<style>
body{{margin:0;padding:20px 14px 40px;background:#12141a;color:#e8eaf0;
  font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}}
.wrap{{max-width:900px;margin:0 auto}}
h1{{font-size:17px;margin:0 0 6px;overflow-wrap:anywhere}}
a{{color:#9fb4ff}}
pre{{margin:14px 0 0;padding:12px;background:#0d0f14;border:1px solid #2a2f3a;border-radius:10px;
  overflow:auto;font:13px/1.45 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;
  overflow-wrap:anywhere}}
</style></head>
<body><div class="wrap">
<h1>{nm}</h1>
<div><a href="{dl}" download>Скачать файл</a></div>
<pre>{body}</pre>
</div></body></html>
"""


PAGE = """<!doctype html>
<html lang="ru"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>{title} — файл</title>
<style>
:root{{color-scheme:dark}}
*{{box-sizing:border-box}}
body{{margin:0;background:#12141a;color:#e8eaf0;
  font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}}
.wrap{{max-width:900px;margin:0 auto;padding:20px 14px 40px}}
.card{{background:#1b1e26;border:1px solid #2a2f3a;border-radius:14px;overflow:hidden}}
.head{{display:flex;gap:12px;align-items:center;padding:14px 16px;border-bottom:1px solid #2a2f3a;flex-wrap:wrap}}
.ext{{flex:0 0 auto;width:48px;height:48px;border-radius:10px;background:#2b3140;display:flex;
  align-items:center;justify-content:center;font-weight:700;font-size:12px;color:#cfd6e6}}
.ti{{flex:1 1 220px;min-width:0}}
.nm{{font-weight:600;font-size:16px;overflow-wrap:anywhere}}
.mini{{color:#98a0b3;font-size:13px;margin-top:2px}}
.act{{flex:0 0 auto;display:flex;gap:8px;flex-wrap:wrap}}
.btn{{display:inline-block;padding:9px 14px;border-radius:9px;text-decoration:none;
  color:#e8eaf0;background:#2b3140;border:1px solid #39404f;font-size:14px}}
.btn.primary{{background:#3b6ef6;border-color:#3b6ef6;color:#fff;font-weight:600}}
.bd{{padding:16px}}
.media{{max-width:100%;display:block;margin:0 auto;border-radius:10px}}
video.media{{width:100%;max-height:70vh}}
iframe.pdf{{width:100%;height:72vh;border:0;background:#fff;border-radius:10px}}
audio{{width:100%}}
pre.code{{margin:0;padding:12px;background:#0d0f14;border:1px solid #2a2f3a;border-radius:10px;
  overflow:auto;font:13px/1.45 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}}
.note{{color:#98a0b3;margin:12px 0 0}}
.ziphead{{color:#98a0b3;margin:0 0 8px}}
.rowwrap{{display:flex;gap:8px;align-items:center}}
.row{{flex:1 1 auto;display:flex;gap:10px;align-items:center;padding:8px 10px;border-radius:9px;
  text-decoration:none;color:#e8eaf0;min-width:0}}
.row:hover{{background:#232833}}
.row.on{{background:#26304a}}
.ext2{{flex:0 0 auto;width:38px;height:32px;border-radius:8px;background:#2b3140;display:flex;
  align-items:center;justify-content:center;font-size:11px;font-weight:700;color:#cfd6e6}}
.nm2{{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}}
.sz{{flex:0 0 auto;color:#98a0b3;font-size:12px}}
.dlc{{flex:0 0 auto;color:#9fb4ff;text-decoration:none;padding:4px 10px;
  border:1px solid #39404f;border-radius:8px;font-size:12px;white-space:nowrap}}
.foot{{padding:12px 16px;border-top:1px solid #2a2f3a;color:#98a0b3;font-size:13px}}
.url{{display:block;margin-top:6px;padding:9px 11px;background:#0d0f14;border:1px dashed #39404f;
  border-radius:9px;color:#c8d2ea;font:12.5px ui-monospace,Menlo,Consolas,monospace;
  overflow-wrap:anywhere;user-select:all;-webkit-user-select:all}}
@media(max-width:560px){{.head{{padding:12px}}.act{{width:100%}}}}
</style></head>
<body><div class="wrap"><div class="card">
<div class="head">
  <span class="ext">{ext}</span>
  <div class="ti"><div class="nm">{name}</div><div class="mini">{kind}</div></div>
  <div class="act"><a class="btn primary" href="/f/{tok}" download>Скачать</a>{openbtn}</div>
</div>
<div class="bd">{body}</div>
<div class="foot">Прямая ссылка на файл — её можно копировать и открывать без входа на сайт:
  <span class="url">{direct}</span>
  <div class="mini">Простой текст этого файла: <span class="url">{txturl}</span></div>
  <div class="mini">Ссылка действует до {till}.</div>
</div>
{rootbox}
</div></div></body></html>
"""


if __name__ == '__main__':
    ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
