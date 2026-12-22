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
  /              — корень домена: без параметров прежняя заглушка, /?p=<код> — страница,
                   /?t=<код> — простой текст

Клиенту выдаём адреса с окончанием .html: часть читалок открывает только то,
что похоже на веб-страницу, а адрес без расширения считает файлом.
"""
import base64
import hashlib
import hmac
import html as _h
import ipaddress
import json
import os
import quopri
import re
import secrets
import threading
import zlib
import time
import urllib.error
import urllib.parse
import sys
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = 8793
KEY_FILE = '/etc/tb-share.key'
PLACEHOLDER = '/var/www/ai.konstant.tech/index.html'   # прежняя страница-заглушка корня
STORE_FILE = '/etc/tb-share-links.json'   # короткий код -> сама метка
STORE_LOCK = threading.Lock()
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

# Наш настоящий домен для публичных ссылок и список «своих» имён. Заголовок
# Host подделывается, поэтому по нему публичные адреса не строим.
SITE_HOST = 'ai.konstant.tech'
HOST_ALLOW = ('ai.konstant.tech', 'files.konstant.tech')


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


def _lbl(n):
    """Ярлык вида записи по её расширению. Хвост из одних цифр — не
    расширение (имя вроде config.json.bak.1794886517), тогда «файл». """
    e = _ext(n) or ''
    if not e.isalpha() or len(e) > 8:
        return 'файл'
    return e.upper()[:4]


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


_INTERNAL_NAMES = ('localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback')


def _internal_host(host):
    """True для внутренних/частных/зарезервированных адресов (IPv4 и IPv6) и
    известных внутренних имён. Разбор через ipaddress, без строковых шаблонов."""
    h = str(host or '').strip().lower()
    if h.startswith('[') and h.endswith(']'):
        h = h[1:-1]
    if len(h) > 1 and h.endswith('.'):
        h = h[:-1]
    if not h or h in _INTERNAL_NAMES:
        return True
    try:
        ip = ipaddress.ip_address(h)
    except ValueError:
        return False
    return (ip.is_loopback or ip.is_private or ip.is_link_local
            or ip.is_reserved or ip.is_multicast or ip.is_unspecified)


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
    if not host or _internal_host(host):
        return False
    if host.endswith('.googleapis.com'):
        return True
    for d in SERVICE_HOSTS:
        if host == d[1:] or host.endswith(d):
            return True
    return False


def _is_storage(u):
    """Адрес самого хранилища — только его отдаём браузеру напрямую."""
    try:
        sp = urllib.parse.urlsplit(str(u or ''))
    except Exception:
        return False
    h = (sp.hostname or '').lower()
    return bool(h) and (h == 'storage.googleapis.com'
                        or h.endswith('.googleapis.com'))


def _named(url):
    """В адресе есть подпись хранилища — значит, можно просить имя файла."""
    return bool(_is_storage(url)) and bool(
        re.search(r'[?&](Signature|X-Goog-Signature|GoogleAccessId)=', url, re.I))


def _url_ext(url):
    """Расширение из хвоста адреса хранилища (там имя файла с расширением)."""
    try:
        hb = urllib.parse.urlsplit(str(url or '')).path.rsplit('/', 1)[-1]
    except Exception:
        return ''
    dd = hb.rfind('.')
    if 0 <= dd < len(hb) - 1:
        ee = hb[dd + 1:].lower()
        if ee.isalnum() and len(ee) <= 8:
            return ee
    return ''


def _dl_name(url, name):
    """Прямой адрес + просьба отдать файл с его обычным именем."""
    if not _named(url):
        return url
    nm = re.sub(r'[\x00-\x1f"\\/:*?<>|]+', '_', str(name or '')).strip()[:120]
    nm = re.sub(r'\s+', ' ', nm) or 'file'
    if not ('.' in nm and not nm.endswith('.')):
        ne = _url_ext(url)
        if ne:
            nm = nm + '.' + ne
    if all(0x20 <= ord(ch) < 0x7F for ch in nm):
        val = 'attachment; filename="%s"' % nm
    else:
        ext = (nm.rsplit('.', 1)[-1] if '.' in nm else 'bin')[:8]
        val = "attachment; filename=\"file.%s\"; filename*=UTF-8''%s" % (
            ext, urllib.parse.quote(nm))
    return url + ('&' if '?' in url else '?') \
        + 'response-content-disposition=' + urllib.parse.quote(val, safe='')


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


# ---------- свежий адрес файла ----------
# Подпись хранилища живёт недолго (у d.terabox.best — часы), а сама публичная
# ссылка — до нескольких суток. Поэтому адрес файла не считаем постоянным:
# когда его срок вышел, просим свежий по номеру файла, который клиент
# присылает при выдаче ссылки. Ссылки без номера работают, пока живёт подпись.

FRESH = {}             # номер файла -> {'u': адрес, 'at': получен, 'try': пробовали}
FRESH_LOCK = threading.Lock()
FRESH_LIFE = 1800      # сколько держим свежий адрес, с
FRESH_ASK_GAP = 45     # как часто повторять просьбу, если не вышло, с
FRESH_SOON = 900       # за сколько секунд до конца подписи просим свежий адрес
ACCT_FILE = '/etc/nginx/tb-accounts.json'
TO_TYPE = {'pdf': 2, 'doc': 0, 'docx': 1, 'txt': 3, 'md': 4, 'ppt': 5, 'pptx': 6, 'html': 7,
           'xls': 8, 'xlsx': 8, 'csv': 8, 'wps': 12, 'py': 9, 'js': 9, 'ts': 9, 'json': 9,
           'xml': 9, 'sql': 9, 'sh': 9, 'c': 9, 'cpp': 9, 'java': 9}


def _tok_secs(s):
    """'8h' -> 28800; '90m' -> 5400; '7d' -> 604800."""
    m = re.match(r'^\s*(\d+)\s*([smhd]?)\s*$', str(s or '').lower())
    if not m:
        return 0
    n = int(m.group(1))
    k = m.group(2) or 's'
    return n * {'s': 1, 'm': 60, 'h': 3600, 'd': 86400}[k]


def _addr_dead(u, p=None):
    """До какого времени годен адрес файла. 0 — по адресу не понять."""
    try:
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(str(u or '')).query)
    except Exception:
        return 0

    def one(k):
        for kk in q:
            if kk.lower() == k.lower():
                return q[kk][0] if q[kk] else ''
        return ''

    ex = one('Expires')
    if ex.isdigit():
        return int(ex)
    gd, ge = one('X-Goog-Date'), one('X-Goog-Expires')
    if gd and ge:
        try:
            t = time.mktime(time.strptime(gd, '%Y%m%dT%H%M%SZ')) - time.timezone
            return int(t) + _tok_secs(ge)
        except Exception:
            pass
    dur = _tok_secs(one('expires'))
    if dur:
        base = 0
        ds = one('dstime')
        if ds.isdigit():
            base = int(ds)
        if not base and p:
            base = int(p.get('at') or 0)
        if base:
            return base + dur
    return 0


def _acct_cookie():
    """Печенья основного аккаунта: тот же набор, что подставляет веб-сервер."""
    try:
        with open(ACCT_FILE, encoding='utf-8') as fh:
            d = json.load(fh)
    except Exception:
        return ''
    accs = (d or {}).get('accounts') or []
    if not accs:
        return ''
    want = str((d or {}).get('active') or '')
    for a in accs:
        if str(a.get('id')) == want:
            return str(a.get('cookies') or '')
    return str(accs[0].get('cookies') or '')


def _get_json(url, cookie, timeout=25):
    try:
        req = urllib.request.Request(url, headers={
            'Cookie': cookie, 'Referer': 'https://www.terabox.best/main',
            'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json', 'Origin': ''})
        r = urllib.request.urlopen(req, timeout=timeout)
        try:
            return json.loads(r.read().decode('utf-8', 'replace'))
        finally:
            r.close()
    except Exception:
        return {}


def _renew(p):
    """Свежий адрес файла по его номеру: облачный файл — по номеру в облаке,
       вложение беседы — ссылкой на скачивание."""
    fid = str((p or {}).get('id') or '')
    if not fid:
        return ''
    ck = _acct_cookie()
    if not ck:
        return ''

    def dlink_of(fs_id):
        q = urllib.parse.urlencode({'dlink': 1, 'fsids': json.dumps([str(fs_id)])})
        j = _get_json('https://www.terabox.best/api/filemetas?' + q, ck)
        inf = (j.get('info') or [{}])[0] if isinstance(j, dict) else {}
        if not isinstance(inf, dict):
            return ''
        return str(inf.get('dlink') or inf.get('dlink_url') or
                   ((inf.get('dlinks') or [{}])[0] or {}).get('dlink') or '')

    if fid.isdigit():
        return dlink_of(fid)
    nm = str(p.get('name') or '')
    q = {'client_source': 1, 'doc_id': fid, 'to_type': TO_TYPE.get(_ext(nm), 0),
         'transfer_path': '/', 'filename': nm}
    if p.get('chat'):
        q['chat_id'] = p['chat']
    if p.get('q'):
        q['query_id'] = p['q']
    j = _get_json('https://www.terabox.best/ai/proxy/agent/filedownload?' +
                  urllib.parse.urlencode(q), ck)
    dl = str((j or {}).get('dlink') or '') if isinstance(j, dict) else ''
    if dl:
        return dl
    return dlink_of(fid)


def _freshen(p, force=False):
    """Тот же набор, но с адресом, годным сейчас (если срок подписи вышел)."""
    if not isinstance(p, dict):
        return p
    fid = str(p.get('id') or '')
    u = str(p.get('u') or '')
    if not fid:
        return p
    now = time.time()
    with FRESH_LOCK:
        rec = dict(FRESH.get(fid) or {})
    if rec.get('u') and now - rec.get('at', 0) < FRESH_LIFE:
        q = dict(p)
        q['u'] = rec['u']
        return q
    dead = _addr_dead(u, p)
    if not force and dead and (dead - now) > FRESH_SOON:
        return p
    if now - rec.get('try', 0) < FRESH_ASK_GAP:
        if rec.get('u'):
            q = dict(p)
            q['u'] = rec['u']
            return q
        return p
    rec['try'] = now
    with FRESH_LOCK:
        FRESH[fid] = rec
    nu = _renew(p)
    if nu:
        with FRESH_LOCK:
            FRESH[fid] = {'u': nu, 'at': now, 'try': now}
        q = dict(p)
        q['u'] = nu
        return q
    return p


# ---------- снимок веб-страницы одним файлом (mhtml) ----------

# Записи бывают снимками веб-страницы: в файле сама страница лежит под
# служебной обёрткой письма, а картинки и стили идут отдельными частями. На
# экране такую запись показывают развёрнутой — и на странице ссылки делаем то
# же самое: собираем страницу и вшиваем её части внутрь прямо в разметке.

SNAP_EXT = set('mhtml mht'.split())
PAGE_EXT = set('html htm'.split())
MEDIA_EXT = IMG | VID | AUD | set(('pdf',))
ENTRY_TEXT = 400000          # сколько знаков записи показываем страницей


def _hdr(head, key):
    """Значение служебной строки в части снимка."""
    m = re.search(r'(?im)^%s\s*:\s*([^\r\n]*)' % re.escape(key), head)
    return m.group(1).strip() if m else ''


def _part_bytes(body, cte):
    """Тело части снимка — байтами, как его записали."""
    if 'base64' in cte:
        s = re.sub(r'\s+', '', body)
        try:
            return base64.b64decode(s + '=' * (-len(s) % 4))
        except Exception:
            return b''
    if 'quoted-printable' in cte:
        try:
            return quopri.decodestring(body.encode('utf-8', 'replace'))
        except Exception:
            return b''
    try:
        return body.encode('utf-8', 'replace')
    except Exception:
        return b''


def _norm_loc(s):
    """Адрес части приводим к одному виду: без схемы, узла, запроса и «./»."""
    t = str(s or '').strip()
    t = re.sub(r'^[a-z][a-z0-9+.-]*://[^/]*', '', t, flags=re.I)
    t = re.sub(r'[?#][\s\S]*$', '', t)
    t = re.sub(r'^\./', '', t)
    t = re.sub(r'/{2,}', '/', t).lstrip('/')
    return t.lower()


def _inline_page(page, data):
    """Вшиваем части внутрь страницы: ссылки на свои же части — готовыми данными."""
    def look(url):
        t = str(url or '').strip()
        if not t or t.startswith('data:'):
            return ''
        k = t if t.lower().startswith('cid:') else _norm_loc(t)
        return (data.get(k) or data.get(k.rsplit('/', 1)[-1])
                or data.get(_norm_loc(t)) or '')

    def ref(m):
        name = m.group(1)
        quoted = m.group(2)
        url = m.group(3) if m.group(3) is not None else (m.group(4) or '')
        uri = look(url)
        if not uri:
            return m.group(0)
        q = quoted[0]
        return '%s=%s%s%s' % (name, q, uri, q)

    page = re.sub(r'(?i)\b(src|href|poster)\s*=\s*("([^"]*)"|\'([^\']*)\')', ref, page)

    def css(m):
        inner = m.group(1) or m.group(2) or m.group(3) or ''
        uri = look(inner.strip())
        return 'url(%s)' % uri if uri else m.group(0)

    return re.sub(r'(?i)url\(\s*(?:"([^"]*)"|\'([^\']*)\'|([^)\s]+))\s*\)', css, page)


def _mhtml_page(raw):
    """Снимок страницы — одной самостоятельной страницей. Пусто — не вышло."""
    try:
        txt = raw.decode('utf-8', 'replace')
    except Exception:
        return ''
    m = re.search(r'boundary\s*=\s*"?([^";\r\n]+)"?', txt[:8000], re.I)
    if not m:
        return ''
    bm = m.group(1)
    page = ''
    data = {}
    for part in txt.split('--' + bm):
        he = re.search(r'\r?\n\r?\n', part)
        if not he:
            continue
        head = part[:he.start()]
        body = part[he.end():]
        cut = re.search(r'\r?\n--' + re.escape(bm) + r'(--)?[ \t]*\r?\n?[\s\S]*$', body)
        if cut:
            body = body[:cut.start()]
        ct = _hdr(head, 'content-type').split(';')[0].strip().lower()
        cte = _hdr(head, 'content-transfer-encoding').strip().lower()
        cs = ''
        cm = re.search(r'charset\s*=\s*"?([^";\r\n]+)"?', head, re.I)
        if cm:
            cs = cm.group(1).strip()
        cid = _hdr(head, 'content-id').strip().strip('<>')
        loc = _hdr(head, 'content-location').strip()
        if not ct:
            continue
        if ct in ('text/html', 'application/xhtml+xml') and not page:
            rb = _part_bytes(body, cte)
            try:
                page = rb.decode(cs or 'utf-8', 'replace')
            except Exception:
                page = rb.decode('utf-8', 'replace')
            continue
        if not (ct.startswith('image/') or ct.startswith('font/') or ct == 'text/css'):
            continue
        b = _part_bytes(body, cte)
        if not b:
            continue
        uri = 'data:%s;base64,%s' % (ct, base64.b64encode(b).decode('ascii'))
        if cid:
            data['cid:' + cid] = uri
        if loc:
            data[_norm_loc(loc)] = uri
            last = _norm_loc(loc).rsplit('/', 1)[-1]
            if last:
                data.setdefault(last, uri)
    if not page:
        return ''
    return _inline_page(page, data)


# ---------- служба ----------

def public_host(srv):
    """Домен для публичных ссылок берём из настроек, а не из заголовка запроса:
    заголовок Host подделывается, по нему строить ссылки нельзя. Свой Host
    принимаем только если он в согласованном списке; иначе — настроенный домен."""
    h = (srv.headers.get('Host') or '').split(':')[0].strip().lower()
    if h in HOST_ALLOW:
        return h
    return SITE_HOST


def _same_origin(srv):
    """Пришёл ли запрос с той же страницы, что и наш сервер. Host берём из
    заголовка Host; разрешающим считаем Origin/Referer, чей узел совпадает.
    Нет обоих заголовков или чужой узел — запрос со стороны отклоняем."""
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
            if not _same_origin(self):
                return self._out(403, 'Запрос отклонён: не удалось подтвердить источник.\n',
                                 'text/plain; charset=utf-8')
            return self._mint(sp.query, None)
        if path in ('', '/'):
            # корень домена: ?p=<код> — страница файла, ?t=<код> — простой текст
            return self._root(sp.query)
        want_html = bool(re.search(r'\.html?$', urllib.parse.unquote(path), re.I))
        for pref, act in (('/s/', 'page'), ('/p/', 'page'), ('/pv/', 'entrypage'), ('/v/', 'view'),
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
            p = _freshen(p)
            if act == 'page':
                return self._page(ref, p, sp.query)
            if act == 'entrypage':
                return self._entry_page(ref, p, sp.query)
            if act == 'text':
                return self._plain(ref, p, sp.query, want_html)
            return self._relay(ref, p, _q(sp.query, 'entry'), inline=(act == 'view'))
        return self._out(404, 'Нет такой страницы.\n', 'text/plain; charset=utf-8')

    def do_POST(self):
        sp = urllib.parse.urlsplit(self.path)
        if not sp.path.startswith('/mint'):
            return self._out(404, 'Нет такой страницы.\n', 'text/plain; charset=utf-8')
        if not _same_origin(self):
            return self._out(403, 'Запрос отклонён: не удалось подтвердить источник.\n',
                             'text/plain; charset=utf-8')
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

    # ----- корень домена -----

    def _root(self, query):
        code = _q(query, 'p').strip()
        if not code:
            t = _q(query, 't').strip()
            if t:
                p = check(t) or _store_get(t)
                if not p:
                    return self._out(403, 'Ссылка не подходит или срок её истёк.\n',
                                     'text/plain; charset=utf-8')
                p = _freshen(p)
                return self._plain(t, p, '', False)
            try:
                with open(PLACEHOLDER, 'rb') as f:
                    data = f.read()
                return self._out(200, data, 'text/html; charset=utf-8')
            except Exception:
                return self._out(200,
                                 '<!doctype html><meta charset="utf-8">'
                                 '<p>Здесь пока ничего нет.</p>',
                                 'text/html; charset=utf-8')
        p = check(code) or _store_get(code)
        if not p:
            return self._out(403, 'Ссылка не подходит или срок её истёк.\n',
                             'text/plain; charset=utf-8')
        p = _freshen(p)
        return self._page(code, p, query)

    # ----- выдача ссылки -----

    def _mint(self, query, body):
        def val(k):
            if body and str(body.get(k) or '').strip():
                return str(body[k]).strip()
            return _q(query, k).strip()
        u = val('u')
        name = val('name')
        size = val('size')
        doc_id = val('id').strip()
        if doc_id and not re.match(r'^[A-Za-z0-9_-]{6,64}$', doc_id):
            doc_id = ''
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
        if doc_id:
            payload['id'] = doc_id
        payload['at'] = int(time.time())
        tok = sign(payload)
        code = _store_make(payload)
        host = public_host(self)
        base = 'https://' + host
        tail = '/' + _slug(name) if _slug(name) else ''
        return self._out(200, json.dumps({'errno': 0,
                                          'url': base + '/p/' + code + '.html',
                                          'dl': base + '/f/' + code,
                                          'txt': base + '/t/' + code + '.html',
                                          'txt_raw': base + '/t/' + code,
                                          'tok': base + '/s/' + tok, 'exp': exp},
                                         ensure_ascii=False),
                         'application/json; charset=utf-8')

    # ----- байты файла -----

    def _relay(self, ref, p, entry, inline):
        name = p.get('name') or 'file'
        rng = self.headers.get('Range') or ''

        def once(addr):
            url = _file_url(addr, name, entry, dl=not inline)
            try:
                r = _hop(url, rng or None, 900)
            except urllib.error.HTTPError as e:
                return e, getattr(e, 'code', 0) or 0, {}
            except Exception as e:
                return None, -1, {'err': str(e)}
            try:
                code = getattr(r, 'status', None) or getattr(r, 'code', 200) or 200
                hd = {k.lower(): v for k, v in r.getheaders()}
                return r, code, hd
            except Exception:
                try:
                    r.close()
                except Exception:
                    pass
                return None, -2, {}

        r, code, hd = once(p.get('u'))
        if r is None or code >= 400:
            # Подпись адреса могла выйти: просим свежий адрес по номеру файла.
            more = _freshen(p, force=True)
            if more.get('u') and more.get('u') != p.get('u'):
                if r is not None:
                    try:
                        r.close()
                    except Exception:
                        pass
                r, code, hd = once(more.get('u'))
                p = more
        if r is None:
            if code == -1:
                return self._out(502, 'Файл сейчас не отдаётся: ' + str(hd.get('err') or '')[:120] + '\n',
                                 'text/plain; charset=utf-8')
            return self._out(502, 'Файл сейчас не отдаётся.\n', 'text/plain; charset=utf-8')
        if entry and code >= 400 and 'json' in (hd.get('content-type') or ''):
            # Запись из архива не досталась. Служебную строку в ответе наружу
            # не выставляем: человеку нужна понятная страница и кнопка скачать
            # сам архив целиком — так было бы и при любой другой причине отказа.
            try:
                r.close()
            except Exception:
                pass
            return self._out(200, self._entry_fail(ref, p, entry),
                             'text/html; charset=utf-8',
                             {'X-Content-Type-Options': 'nosniff',
                              'X-Robots-Tag': 'noindex, nofollow'})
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

    def _entry_fail(self, ref, p, entry):
        """Запись из архива не досталась. Показываем понятную страницу с
           кнопкой «скачать весь архив» вместо служебной строки."""
        nm = _h.escape(str(p.get('name') or 'файл'))
        en = _h.escape(str(entry))
        rf = _h.escape(str(ref))
        return ('<!doctype html><html lang="ru"><head><meta charset="utf-8">'
                '<meta name="viewport" content="width=device-width,initial-scale=1">'
                '<meta name="robots" content="noindex,nofollow">'
                '<title>Запись из архива</title><style>'
                ':root{color-scheme:dark}'
                'body{margin:0;background:#12141a;color:#e8eaf0;'
                'font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}'
                '.wrap{max-width:640px;margin:0 auto;padding:40px 16px}'
                'h2{font-size:19px;margin:0 0 10px}'
                '.p{color:#98a0b3}'
                '.btn{display:inline-block;margin:18px 8px 0 0;padding:10px 16px;border-radius:9px;'
                'text-decoration:none;color:#e8eaf0;background:#2b3140;border:1px solid #39404f}'
                '.btn.primary{background:#3b6ef6;border-color:#3b6ef6;color:#fff;font-weight:600}'
                '</style></head><body><div class="wrap">'
                '<h2>Эту запись можно достать только вместе со всем архивом</h2>'
                '<p class="p">Запись «%s» из архива «%s» по одной не отдаётся. '
                'Скачайте архив целиком — кнопка ниже.</p>'
                '<a class="btn primary" href="/f/%s">Скачать архив целиком</a>'
                '<a class="btn" href="/p/%s.html">Вернуться к списку записей</a>'
                '</div></body></html>' % (en, nm, rf, rf))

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
        host = public_host(self)
        _du = str(p.get('u') or '')
        dl = _dl_name(_du, p.get('name')) if _named(_du) \
            else 'https://' + host + '/f/' + ref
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

    def _direct_span(self, u, first, last, name=''):
        """Кусок файла прямо у его источника. Просим только часть: без этого
           тянулся бы весь файл (иногда в сотни мегабайт) ради одной записи.
           Читает служба показа — та же, что отдаёт файл целиком: у неё есть
           и доступ к хранилищу, и свежие адреса для старых ссылок."""
        url = _file_url(u, name or 'file', '', False)
        r = _hop(url, 'bytes=%d-%d' % (int(first), int(last)), 180)
        try:
            code = getattr(r, 'status', None) or getattr(r, 'code', 200) or 200
            if code != 206:
                return b''
            return r.read(int(last) - int(first) + 1)
        finally:
            try:
                r.close()
            except Exception:
                pass

    def _entry_from_list(self, p, nm, it):
        """Байты записи по данным уже собранного перечня: читаем только
           заголовок записи и её сжатые байты."""
        if not it:
            return b''
        try:
            off = int(it.get('off') or 0)
            csize = int(it.get('csize') or 0) or int(it.get('size') or 0)
            method = int(it.get('method') or 0)
        except Exception:
            return b''
        if off < 0 or csize <= 0 or csize > 64 * 1024 * 1024 or method not in (0, 8):
            return b''
        head = self._direct_span(p.get('u'), off, off + 29, nm)
        if len(head) < 30 or head[:4] != b'PK\x03\x04':
            return b''
        nlen = int.from_bytes(head[26:28], 'little')
        elen = int.from_bytes(head[28:30], 'little')
        start = off + 30 + nlen + elen
        raw = self._direct_span(p.get('u'), start, start + csize - 1, nm)
        if len(raw) < csize:
            return b''
        if method == 8:
            try:
                return zlib.decompress(raw, -15)
            except Exception:
                return b''
        return raw

    def _entry_bytes(self, p, nm, entry, cap=64 * 1024 * 1024):
        """Байты одной записи архива — тем же путём, что и скачивание файла."""
        url = _file_url(p.get('u'), nm, entry, dl=True)
        r = _hop(url, None, 300)
        try:
            hd = {k.lower(): v for k, v in r.getheaders()}
            try:
                n = int(hd.get('content-length') or 0)
            except Exception:
                n = 0
            if n and n > cap:
                return b''
            return r.read(cap)
        finally:
            try:
                r.close()
            except Exception:
                pass

    def _entry_page(self, ref, p, query):
        """Одна запись архива отдельной страницей: снимок страницы — развёрнутым."""
        nm = str(p.get('name') or 'file')
        entry = _q(query, 'entry').strip()
        enc = urllib.parse.quote(entry, safe='')
        if not entry:
            return self._out(404, 'Запись не указана.\n', 'text/plain; charset=utf-8')
        e_ext = _ext(entry)
        raw = b''
        if e_ext in SNAP_EXT:
            try:
                raw = self._entry_bytes(p, nm, entry)
            except Exception:
                raw = b''
            if raw:
                page = _mhtml_page(raw)
                if page:
                    return self._out(200, page, 'text/html; charset=utf-8',
                                     {'X-Content-Type-Options': 'nosniff',
                                      'X-Robots-Tag': 'noindex, nofollow'})
        # Не снимок — отдаём запись тем же путём, что и весь файл: браузер сам
        # покажет картинку, страницу или документ.
        return self._out(302, '', 'text/plain; charset=utf-8',
                         {'Location': '/v/%s?entry=%s' % (ref, enc)})

    # ----- страница предпросмотра -----

    def _page(self, ref, p, query):
        nm = str(p.get('name') or 'file')
        e_nm = _h.escape(nm)
        ext = (_lbl(nm)).upper()[:4]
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

        # Перечень архива и текст файла собираются не быстро: это походы в
        # хранилище (а иногда и десятки кусков). Поэтому страницу отдаём сразу,
        # а предпросмотр подгружаем следом отдельным запросом — ссылка
        # открывается мгновенно, а содержимое доезжает за ним.
        part = _q(query, 'part').strip()
        if kind in ('text', 'archive', 'other') and part != 'body':
            return self._page_shell(ref, p, kind, WAIT_BODY, size)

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

        frame = ''
        frame_html = ''
        if kind == 'archive' and entry:
            e_ext = _ext(entry)
            enc = urllib.parse.quote(entry, safe='')
            if e_ext in SNAP_EXT or e_ext in PAGE_EXT:
                # Снимок страницы (или просто страница): собираем её своими
                # руками — тем же способом, что и показ в облаке, — и показываем
                # рамкой прямо здесь. Наполняем рамку сами, а не адресом: адрес
                # тянул бы запись второй раз и требовал бы ещё одной сборки перечня.
                it = next((e for e in entries if str(e.get('name')) == entry), None)
                raw = self._entry_from_list(p, nm, it) if it else b''
                if raw:
                    if e_ext in SNAP_EXT:
                        frame_html = _mhtml_page(raw)
                    else:
                        frame_html = raw.decode('utf-8', 'replace')
                if not frame_html:
                    note = ('Запись не развернулась — скачайте её кнопкой рядом или можно '
                            'взять архив целиком кнопкой вверху.')
            elif e_ext in MEDIA_EXT:
                # Картинка, звук или видео — их браузер показывает сам: путь тот
                # же, что и у всего файла, только берём из него одну запись.
                frame = '/v/%s?entry=%s' % (ref, enc)
            else:
                d = _view_json('/piece', p['u'], nm, {'entry': entry})
                text = (d or {}).get('text') or ''
                if len(text) > ENTRY_TEXT:
                    text = text[:ENTRY_TEXT]
                    note = 'Показано начало записи — целиком её можно скачать кнопкой рядом.'
                if not text:
                    note = ('Запись не прочиталась по частям — можно скачать её кнопкой '
                            'рядом или взять архив целиком кнопкой вверху.')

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
                                _h.escape(_lbl(n2)), _h.escape(n2),
                                _sz(e.get('size')), ref, enc))
                body = ('<div class="ziphead">В архиве записей: %d</div>%s'
                        % (len(entries), rows))
                if frame_html:
                    body += ('<iframe class="snap" srcdoc="%s" title="%s"></iframe>'
                             % (_h.escape(frame_html, True), _h.escape(os.path.basename(entry)))
                             + '<p class="note">Это запись из архива: снимок страницы показан '
                               'как есть. Скачать её можно кнопкой рядом.</p>')
                if frame:
                    body += ('<iframe class="snap" src="%s" title="%s" loading="lazy"></iframe>'
                             % (_h.escape(frame), _h.escape(os.path.basename(entry))))
                if text:
                    body += '<pre class="code">%s</pre>' % _h.escape(text)
                elif entry and note:
                    body += '<p class="note">%s</p>' % _h.escape(note)
            else:
                body = '<p class="note">%s</p>' % _h.escape(
                    note or 'Перечень архива показать не вышло — архив можно скачать.')
        else:
            body = '<p class="note">%s</p>' % _h.escape(
                note or 'Для таких файлов предпросмотра нет — скачайте файл кнопкой «Скачать».')

        if part == 'body':
            return self._out(200, body, 'text/html; charset=utf-8',
                             {'X-Content-Type-Options': 'nosniff',
                              'X-Robots-Tag': 'noindex, nofollow'})
        return self._page_shell(ref, p, kind, body, total)

    def _page_shell(self, ref, p, kind, body, size):
        """Оболочка страницы ссылки: карточка файла и место под предпросмотр."""
        nm = str(p.get('name') or 'file')
        e_nm = _h.escape(nm)
        ext = (_lbl(nm)).upper()[:4]
        exp = int(p.get('exp') or 0)
        total = str(size or '')
        host = public_host(self)
        _du = str(p.get('u') or '')
        direct = _du if _is_storage(_du) else 'https://' + host + '/f/' + ref
        dlhref = _dl_name(_du, p.get('name')) if _named(_du) else 'https://' + host + '/f/' + ref
        txturl = 'https://' + host + '/t/' + ref
        till = time.strftime('%d.%m.%Y %H:%M', time.localtime(exp)) if exp else ''
        openbtn = ('<a class="btn" href="/v/%s" target="_blank" rel="noreferrer">Открыть отдельно</a>'
                   % ref) if kind in ('image', 'video', 'audio', 'pdf') else ''

        page = PAGE.format(
            title=e_nm, ext=_h.escape(ext), name=e_nm,
            kind=_h.escape(LABEL.get(kind, 'файл')) + ((' · ' + _sz(total)) if _sz(total) else ''),
            tok=ref, body=body, openbtn=openbtn, direct=_h.escape(direct),
            dlhref=_h.escape(dlhref),
            txturl=_h.escape(txturl), till=_h.escape(till))
        return self._out(200, page, 'text/html; charset=utf-8',
                         {'X-Content-Type-Options': 'nosniff',
                          'Referrer-Policy': 'no-referrer',
                          'X-Robots-Tag': 'noindex, nofollow'})


# Место под предпросмотр: страница показывается сразу, а перечень архива или
# текст файла доезжают следом — за этот же страницей идёт запрос.
WAIT_BODY = (
    '<div id="pv" role="status" style="display:flex;align-items:center;gap:10px;'
    'color:#98a0b3;padding:14px 16px;font-size:14px">'
    '<span style="width:16px;height:16px;border:2px solid #98a0b3;border-top-color:transparent;'
    'border-radius:50%;display:inline-block;animation:pvspin .8s linear infinite"></span>'
    'Готовим предпросмотр…</div>'
    '<style>@keyframes pvspin{to{transform:rotate(360deg)}}</style>'
    '<script>(function(){var b=document.getElementById("pv");if(!b)return;'
    'var q=location.search?("&"+location.search.slice(1)):"";'
    'fetch(location.pathname+"?part=body"+q,{credentials:"same-origin"})'
    '.then(function(r){return r.ok?r.text():""})'
    '.then(function(t){if(t){b.outerHTML=t}else{b.textContent="Предпросмотр не собрался — файл можно скачать кнопкой выше."}})'
    '.catch(function(){b.textContent="Предпросмотр не собрался — файл можно скачать кнопкой выше."})})();</script>')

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
iframe.snap{{width:100%;height:78vh;border:0;background:#fff;border-radius:10px}}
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
  <div class="act"><a class="btn primary" href="{dlhref}" download>Скачать</a>{openbtn}</div>
</div>
<div class="bd">{body}</div>
<div class="foot">Прямая ссылка на файл — её можно копировать и открывать без входа на сайт:
  <span class="url">{direct}</span>
  <div class="mini">Простой текст этого файла: <span class="url">{txturl}</span></div>
  <div class="mini">Ссылка действует до {till}.</div>
</div>
</div></div></body></html>
"""


if __name__ == '__main__':
    ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
