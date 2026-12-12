#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Локальный помощник просмотра: скачивает файл беседы по внутренней ссылке службы,
   разбирает архив или отдаёт текст. Слушает только 127.0.0.1."""
import base64, hashlib, io, json, os, re, subprocess, threading, time, zipfile, zlib
import ipaddress
import urllib.parse, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = 8790
CACHE = '/var/cache/tb-preview'
MAXBYTES = 300 * 1024 * 1024
CACHE_TTL = 1800
NGINX_CACHE = '/var/cache/nginx/tbfiles'   # копии файлов беседы у веб-сервера
PURGE_TOKEN_FILE = '/etc/tb-purge.token'  # слово-ключ для очистки кэшей

# Отметка «в беседе идёт ответ»: страницы узнают о занятости беседы отсюда,
# а не из своей памяти. Пока владелец отметки подаёт признаки жизни, чужой
# вопрос в ту же беседу не уходит; замолчавшую отметку можно забрать, но
# только когда сама служба говорит, что ответа в беседе уже нет.
AI_BUSY = {}              # ключ «аккаунт:беседа» -> {начало, признак жизни, метка вкладки}
AI_BUSY_TTL = 180         # сколько секунд молчания — и отметка считается брошенной
AI_BUSY_STALE = 25        # раньше этого срока чужую отметку не забираем
AI_BUSY_LOCK = threading.Lock()
MAXTEXT = 400000
TEXT_STEP = 4 * 1024 * 1024     # порция догрузки большого текста: крупнее — значит меньше остановок
HEAD_BYTES = 400000          # сколько байт читаем от начала: и вид файла, и начало текста
TEXTS = {'txt','md','markdown','js','mjs','cjs','jsx','ts','tsx','py','css','scss','less','html','htm',
         'json','csv','xml','yml','yaml','ini','cfg','conf','log','sh','bash','bat','sql','svelte','vue',
         'java','c','h','cpp','hpp','go','rs','php','rb','toml','env','patch','diff','srt','vtt'}
OFFICE = {'docx': ['word/document.xml'],
          'pptx': ['ppt/slides/slide1.xml'],
          'xlsx': ['xl/sharedStrings.xml']}

# Что за файл по содержимому — на случай, когда в имени нет расширения.
MAGIC = [
    (b'\x89PNG\r\n\x1a\n', 'png'),
    (b'\xff\xd8\xff', 'jpg'),
    (b'GIF87a', 'gif'),
    (b'GIF89a', 'gif'),
    (b'%PDF-', 'pdf'),
    (b'\x1aE\xdf\xa3', 'webm'),
    (b'7z\xbc\xaf\x27\x1c', '7z'),
    (b'Rar!\x1a\x07', 'rar'),
    (b'\x1f\x8b\x08', 'gz'),
    (b'BZh', 'bz2'),
    (b'\xfd7zXZ\x00', 'xz'),
    (b'ID3', 'mp3'),
    (b'fLaC', 'flac'),
    (b'OggS', 'ogg'),
    (b'\x00\x00\x01\xba', 'mpg'),
]

# Расширение — вид содержимого для браузера.
CTYPE = {
    'png': 'image/png', 'jpg': 'image/jpeg', 'jpeg': 'image/jpeg', 'gif': 'image/gif',
    'webp': 'image/webp', 'bmp': 'image/bmp', 'avif': 'image/avif', 'heic': 'image/heic',
    'heif': 'image/heif', 'svg': 'image/svg+xml', 'ico': 'image/x-icon',
    'mp4': 'video/mp4', 'm4v': 'video/mp4', 'mov': 'video/quicktime', 'webm': 'video/webm',
    'mkv': 'video/x-matroska', 'avi': 'video/x-msvideo', '3gp': 'video/3gpp', 'ts': 'video/mp2t',
    'mp3': 'audio/mpeg', 'wav': 'audio/wav', 'm4a': 'audio/mp4', 'aac': 'audio/aac',
    'flac': 'audio/flac', 'ogg': 'audio/ogg', 'oga': 'audio/ogg', 'opus': 'audio/opus',
    'wma': 'audio/x-ms-wma', 'amr': 'audio/amr',
    'pdf': 'application/pdf', 'zip': 'application/zip', '7z': 'application/x-7z-compressed',
    'rar': 'application/vnd.rar', 'tar': 'application/x-tar', 'gz': 'application/gzip',
    'tgz': 'application/gzip', 'bz2': 'application/x-bzip2', 'xz': 'application/x-xz',
    'doc': 'application/msword', 'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'xls': 'application/vnd.ms-excel', 'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'ppt': 'application/vnd.ms-powerpoint',
    'pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'json': 'application/json; charset=utf-8', 'csv': 'text/csv; charset=utf-8',
    'xml': 'application/xml; charset=utf-8', 'epub': 'application/epub+zip',
}
for _e in TEXTS:
    CTYPE.setdefault(_e, 'text/plain; charset=utf-8')


def ext_of_name(name):
    """Расширение из имени или из адреса файла (без точки, в нижнем регистре)."""
    return os.path.splitext(name or '')[1].lstrip('.').lower()


def ok_ext(e):
    """Годится ли хвост на роль расширения: до пяти букв и цифр, без точек и подчёркиваний."""
    e = (e or '').lower()
    return e if e and len(e) <= 5 and re.fullmatch(r'[a-z0-9]+', e) else ''


def sane_ext(name):
    """Есть ли в имени файла настоящее расширение.
       «…terai6377@yandex.ru_20261124_015216» — нет, там только точка внутри имени."""
    return ok_ext(ext_of_name(name))


def guess_ext(data, name, url):
    """Расширение файла: сначала имя или адрес, потом — что внутри."""
    e = sane_ext(name) or sane_ext(urllib.parse.urlsplit(url or '').path)
    if e:
        return e
    head = data[:16]
    for sig, e2 in MAGIC:
        if head.startswith(sig):
            return e2
    if data[:4] == b'RIFF' and data[8:12] == b'WAVE':
        return 'wav'
    if data[4:12] in (b'ftypisom', b'ftypmp42', b'ftypM4V ', b'ftypqt  ', b'ftypiso2'):
        return 'mp4'
    if is_zip(data):
        try:
            names = zipfile.ZipFile(io.BytesIO(data)).namelist()
        except Exception:
            return 'zip'
        if any(n == 'word/document.xml' for n in names):
            return 'docx'
        if any(n.startswith('xl/') for n in names):
            return 'xlsx'
        if any(n.startswith('ppt/') for n in names):
            return 'pptx'
        return 'zip'
    if text_of(data):
        return 'txt'
    return ''


def with_ext(name, data, url):
    """Имя файла с расширением — чтобы скачанное открывалось нужной программой."""
    base = name or os.path.basename(urllib.parse.urlsplit(url or '').path) or 'file'
    if sane_ext(base):
        return base
    e = ok_ext(guess_ext(data, '', url))
    return base + ('.' + e if e else '')


def cd_header(fname, download):
    """Заголовок с именем файла: понятный и для латиницы, и для кириллицы."""
    safe = re.sub(r'[\\/:*?"<>|\r\n]+', '_', fname).strip() or 'file'
    quoted = urllib.parse.quote(safe, safe='')
    ascii_name = re.sub(r'_+', '_', re.sub(r'[^A-Za-z0-9._ -]+', '_', safe)).strip() or 'file'
    if not re.search(r'[A-Za-z0-9]', ascii_name):
        e = ext_of_name(safe)
        ascii_name = ('file.' + e) if e else 'file'
    kind = 'attachment' if download else 'inline'
    return "%s; filename=\"%s\"; filename*=UTF-8''%s" % (kind, ascii_name, quoted)

os.makedirs(CACHE, exist_ok=True)


def decode(u):
    pad = '=' * (-len(u) % 4)
    return base64.urlsafe_b64decode(u + pad).decode('utf-8', 'strict')


# Сеть оператора (CGNAT) и служебные диапазоны, куда ходить нельзя.
_CGNAT = ipaddress.ip_network('100.64.0.0/10')


def _internal_host(host):
    """Адрес внутри машины или местной сети — по такому ходить запрещено.
       Проверяем и имена, и числовые адреса, включая IPv6: иначе список
       разрешённых адресов обходится записью вида [::1]."""
    h = (host or '').strip().strip('[]').rstrip('.').lower()
    if not h or h == 'localhost' or h.endswith('.localhost'):
        return True
    try:
        ip = ipaddress.ip_address(h)
    except ValueError:
        return False
    if ip.version == 6:
        if ip.ipv4_mapped:
            ip = ip.ipv4_mapped
        else:
            return (ip.is_private or ip.is_loopback or ip.is_link_local
                    or ip.is_reserved or ip.is_unspecified or ip.is_multicast)
    return (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved
            or ip.is_unspecified or ip.is_multicast or ip in _CGNAT)


def allowed(url):
    try:
        sp = urllib.parse.urlsplit(url)
    except Exception:
        return False
    if sp.scheme not in ('http', 'https'):
        return False
    host = (sp.hostname or '').lower()
    if _internal_host(host):
        return False
    signed = 'X-Goog-Signature' in sp.query
    if signed or host.endswith('.googleapis.com') or host.endswith('.terabox.best'):
        return True
    # Адреса самого хранилища: по ним служба отдаёт файлы, в том числе те,
    # что присылают в беседу вложением.
    for d in ('.terabox.com', '.terabox.app', '.teraboxapp.com', '.1024terabox.com',
              '.dubox.com', '.terabox.net', '.tv.terabox.com'):
        if host == d[1:] or host.endswith(d):
            return True
    return False


LOG_PATH = "/var/log/tb-view.log"


def _log(*a):
    try:
        with open(LOG_PATH, "a", encoding="utf-8") as fh:
            fh.write(time.strftime("%Y-%m-%d %H:%M:%S ") + " ".join(str(x) for x in a) + "\n")
    except Exception:
        pass


def _host_cookie():
    """Сессия аккаунта лежит на сервере — берём её, если браузер ничего не прислал."""
    try:
        return open('/root/.ck', encoding='utf-8').read().strip()
    except Exception:
        return ''


def _pick_of(raw):
    """Номер выбранного аккаунта из присланных браузером печенек."""
    m = re.search(r'(?:^|;\s*)tb_acc=([^;]+)', raw or '')
    return m.group(1).strip() if m else ''


def _acct_cookie(pick=''):
    """Набор печенек аккаунта из общего списка: выбранного, иначе основного."""
    try:
        import json as _json
        with open('/etc/nginx/tb-accounts.json', encoding='utf-8') as fh:
            d = _json.load(fh)
    except Exception:
        return ''
    accs = (d or {}).get('accounts') or []
    if not accs:
        return ''
    want = str(pick or (d or {}).get('active') or '')
    for a in accs:
        if str(a.get('id')) == want:
            return str(a.get('cookies') or '')
    return str(accs[0].get('cookies') or '')


def _cloud_cookie(raw):
    """Из присланных браузером печенек берём только относящиеся к хранилищу,
    а если их нет — подставляем набор выбранного аккаунта."""
    keep = []
    for chunk in (raw or '').split(';'):
        chunk = chunk.strip()
        if not chunk or '=' not in chunk:
            continue
        if chunk.split('=', 1)[0].strip() == 'tb_acc':
            continue
        keep.append(chunk)
    if keep:
        return '; '.join(keep)
    return _acct_cookie(_pick_of(raw))


def _hop(host, path_query, cookie='', host_header='', timeout=30):
    # У обычной библиотеки нельзя подменить имя узла в заголовке, а нам это
    # нужно — поэтому соединяемся сами.
    import http.client
    import ssl
    conn = http.client.HTTPSConnection(host, timeout=timeout, context=ssl.create_default_context())
    try:
        h = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.terabox.com/', 'Accept': '*/*'}
        if cookie:
            h['Cookie'] = cookie
        if host_header:
            h['Host'] = host_header
        conn.request('GET', path_query or '/', headers=h)
        r = conn.getresponse()
        head = {k.lower(): v for k, v in r.getheaders()}
        if r.status in (301, 302, 303, 307, 308):
            r.read(65536)
            return r.status, head, b''
        body = r.read(MAXBYTES + 1)
        return r.status, head, body
    finally:
        try:
            conn.close()
        except Exception:
            pass


def _pull(url, cookie='', depth=0):
    sp = urllib.parse.urlsplit(url)
    host = sp.hostname or ''
    path_q = (sp.path or '/') + (('?' + sp.query) if sp.query else '')
    st, head, body = _hop(host, path_q, cookie)
    if st in (301, 302, 303, 307, 308) and depth < 3:
        loc = head.get('location') or ''
        if loc:
            nxt = urllib.parse.urljoin(url, loc)
            # Адрес перехода проверяем так же, как первый: иначе достаточно
            # открытого перехода на разрешённом узле, чтобы попасть внутрь.
            if not allowed(nxt):
                raise ValueError('переход на посторонний адрес')
            return _pull(nxt, cookie, depth + 1)
    if st >= 400:
        raise ValueError('служба ответила %d' % st)
    return body


def open_upstream(url, cookie='', headers=None, depth=0):
    """Открыть файл у службы и вернуть ответ, НЕ вычитывая его целиком:
       так скачивание начинается сразу, даже если файл большой.

       Кусочное чтение здесь больше не пробуем. Раньше на каждый файл уходил
       лишний поход в службу («первый кусок»), а небольшой файл от него не
       выигрывал — только ждал лишние секунды. Теперь обычный файл уходит
       одним потоком, а куски остаются лишь для больших файлов (см. stream_file)
       и для тех случаев, где нужна именно часть файла — оглавление архива,
       начало документа, продолжение текста."""
    import http.client
    import ssl
    extra = dict(headers or {})
    sp = urllib.parse.urlsplit(url)
    host = (sp.hostname or '').lower()
    path_q = (sp.path or '/') + (('?' + sp.query) if sp.query else '')
    ctx = ssl.create_default_context()
    # Узел превью (data.*) отдаёт свой путь сам: подстановка чужого имени ему
    # только мешает — www.terabox.best такого пути не знает и отвечает страницей.
    # Подставляем имя лишь узлам раздачи, которые с этой машины не открываются.
    if depth == 0 and (host.endswith('.terabox.com') or host.endswith('.terabox.best')) \
            and not host.startswith('data.'):
        # Узел, который выдаёт ссылку, бывает недоступен с этой машины: просим тот
        # же путь у доступного родственника, подставляя настоящее имя. По переходу
        # идём уже напрямую к узлу раздачи — он доступен сам.
        conn = http.client.HTTPSConnection('www.terabox.best', timeout=60, context=ctx)
        h = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.terabox.com/',
             'Accept': '*/*', 'Host': host}
        if cookie:
            h['Cookie'] = cookie
        h.update(extra)
        conn.request('GET', path_q, headers=h)
        r = conn.getresponse()
        if r.status in (301, 302, 303, 307, 308):
            loc = ''
            for k, v in r.getheaders():
                if k.lower() == 'location':
                    loc = v
            try:
                r.read(4096)
                conn.close()
            except Exception:
                pass
            if loc and depth < 4:
                nxt = urllib.parse.urljoin('https://' + host + path_q, loc)
                # Переход тоже проверяем: подставленное имя узла не должно
                # уводить запрос на посторонний адрес.
                if not allowed(nxt):
                    raise ValueError('переход на посторонний адрес')
                return open_upstream(nxt, cookie, headers, depth + 1)
            raise ValueError('служба ответила %d' % r.status)
        if r.status >= 400:
            try:
                conn.close()
            except Exception:
                pass
            raise ValueError('служба ответила %d' % r.status)
        return conn, r
    conn = http.client.HTTPSConnection(host, timeout=60, context=ctx)
    h = {'User-Agent': 'Mozilla/5.0', 'Accept': '*/*'}
    if cookie:
        h['Cookie'] = cookie
    h.update(extra)
    conn.request('GET', path_q, headers=h)
    r = conn.getresponse()
    if r.status >= 400:
        try:
            conn.close()
        except Exception:
            pass
        raise ValueError('служба ответила %d' % r.status)
    return conn, r


def cache_path(url, cookie):
    key = hashlib.sha1((url + '|' + cookie).encode('utf-8')).hexdigest()
    ext = os.path.splitext(urllib.parse.urlsplit(url).path)[1].lower()
    return os.path.join(CACHE, key + ext)


def _save_cache(path, data):
    """Кладём файл в местную копию: повторный показ обойдётся без похода в службу.
       Пишем через промежуточное имя, чтобы неполовина не попала в копию."""
    try:
        os.makedirs(CACHE, exist_ok=True)
        tmp = path + '.part'
        with open(tmp, 'wb') as fh:
            fh.write(data)
        os.replace(tmp, path)
    except Exception:
        pass


def _purge_dir(path):
    """Стираем содержимое каталога с копиями; сам каталог оставляем на месте.
       Возвращаем, сколько копий убрали и сколько места это освободило."""
    n = 0
    size = 0
    try:
        for root, _dirs, files in os.walk(path):
            for f in files:
                fp = os.path.join(root, f)
                try:
                    size += os.path.getsize(fp)
                except Exception:
                    pass
                try:
                    os.remove(fp)
                    n += 1
                except Exception:
                    pass
    except Exception:
        pass
    return {'копий': n, 'байт': size}


def _purge_allowed(srv):
    """Очистку принимаем только с самой машины и только по слову-ключу,
       которое приписывает наш же веб-сервер: снаружи её не вызвать."""
    try:
        if srv.client_address[0] not in ('127.0.0.1', '::1', 'localhost'):
            return False
    except Exception:
        return False
    want = ''
    try:
        with open(PURGE_TOKEN_FILE, 'r', encoding='utf-8') as fh:
            want = fh.read().strip()
    except Exception:
        return False
    got = (srv.headers.get('X-Tb-Purge') or '').strip()
    return bool(want) and got == want


CHUNK = 1024 * 1024          # обычный размер куска при чтении по частям
# С какого размера файл выгоднее тянуть кусками сразу. Ниже этого порога один
# поток быстрее: лишние походы в службу дороже, чем выигрыш от параллельности.
BIG_PIECES = 8 * 1024 * 1024
ARCHIVE_EXT = {'zip', 'apk', 'jar', 'epub', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'war', 'ipa', 'cbz'}
TAR_EXT = {'tar'}
GZ_TAR_EXT = {'tgz', 'tbz2', 'txz'}


def read_span(u, cookie, off, size):
    """Кусок файла. Если файл уже лежит в кэше — берём из него, без похода в службу."""
    try:
        cp = cache_path(u, cookie)
        if os.path.exists(cp) and time.time() - os.path.getmtime(cp) < CACHE_TTL:
            with open(cp, 'rb') as fh:
                total = os.path.getsize(cp)
                fh.seek(max(0, off))
                return fh.read(size), total
    except Exception:
        pass
    body, total, _st = _range(u, cookie, off, off + size - 1)
    return body, total


DL_PART = 4 * 1024 * 1024     # кусок скачивания — как при загрузке: по 4 МБ
DL_AT_ONCE = 8                # кусков читаем сразу — как при загрузке: восемь
CACHE_MAX = 64 * 1024 * 1024  # до этого размера держим копию для повторного показа


def _stream_pieces(url, cookie, total, sink, first=b'', also=None):
    """Файл уходит получателю кусками сразу и по порядку: куски по 4 МБ,
       восемь в полёте — тем же порядком, каким идёт загрузка в облако.
       Память ограничена числом кусков в работе, а не размером файла."""
    first = first or b''
    if first:
        sink.write(first)
        if also is not None:
            also.write(first)
    spans = []
    a = len(first)
    while a < total:
        b = min(total, a + DL_PART)
        spans.append((a, b))
        a = b
    n = len(spans)
    if n == 0:
        return
    lock = threading.Lock()
    cond = threading.Condition(lock)
    ready = {}
    fails = []
    running = {}

    def one(i, span):
        try:
            body, _t, _s = _range(url, cookie, span[0], span[1] - 1)
        except Exception as e:
            with cond:
                fails.append(e)
                cond.notify_all()
            return
        with cond:
            ready[i] = body
            cond.notify_all()

    nxt = 0
    while nxt < n or running:
        while nxt < n and len(running) < DL_AT_ONCE:
            th = threading.Thread(target=one, args=(nxt, spans[nxt]))
            th.daemon = True
            th.start()
            running[nxt] = th
            nxt += 1
        i = min(running)
        with cond:
            while i not in ready and not fails:
                cond.wait(0.5)
        if i not in ready:
            why = type(fails[0]).__name__ if fails else 'ожидание'
            raise ValueError('кусок не пришёл: ' + why)
        body = ready.pop(i)
        running.pop(i)
        if not body:
            raise ValueError('кусок пустой')
        sink.write(body)
        if also is not None:
            also.write(body)


def _parallel_pull(url, cookie, total, first=b''):
    """Файл добирается несколькими кусками сразу — так он приезжает быстрее.
       Первый кусок уже прочитан, его не тянем заново."""
    import threading
    have = len(first or b'')
    left = max(0, total - have)
    parts = max(2, min(8, (left + CHUNK - 1) // CHUNK if left > 0 else 2))
    if left <= 0:
        return first
    step = max(1, (left + parts - 1) // parts)
    out = []
    err = []
    lock = threading.Lock()

    def one(a, b):
        try:
            body, _t, _s = _range(url, cookie, a, b - 1)
            with lock:
                out.append((a, body))
        except Exception as e:
            with lock:
                err.append(e)

    ths = []
    a = have
    while a < total:
        b = min(total, a + step)
        th = threading.Thread(target=one, args=(a, b))
        th.daemon = True
        th.start()
        ths.append(th)
        a = b
    for th in ths:
        th.join(300)
    if err or len(out) != len(ths):
        raise ValueError('куски пришли не все')
    out.sort(key=lambda x: x[0])
    data = (first or b'') + b''.join(x[1] for x in out)
    if len(data) != total:
        raise ValueError('размер не сошёлся')
    return data


def fetch(url, cookie=''):
    key = hashlib.sha1((url + '|' + cookie).encode('utf-8')).hexdigest()
    ext = os.path.splitext(urllib.parse.urlsplit(url).path)[1].lower()
    path = os.path.join(CACHE, key + ext)
    if os.path.exists(path) and time.time() - os.path.getmtime(path) < CACHE_TTL:
        return open(path, 'rb').read()
    sp = urllib.parse.urlsplit(url)
    host = (sp.hostname or '').lower()
    path_q = (sp.path or '/') + (('?' + sp.query) if sp.query else '')
    data = None
    last = None
    if host.endswith('.terabox.com') or host.endswith('.terabox.best'):
        # Узел, который выдает ссылку, бывает недоступен с этой машины: просим тот
        # же путь у доступного родственного узла, подставляя настоящее имя, а файл
        # забираем по переходу — там его отдает уже другой узел. Куки берём у браузера.
        try:
            st, head, body = _hop('www.terabox.best', path_q, cookie, host_header=host)
            if st in (301, 302, 303, 307, 308):
                loc = head.get('location') or ''
                nxt = urllib.parse.urljoin('https://' + host + path_q, loc) if loc else ''
                if nxt and not allowed(nxt):
                    raise ValueError('переход на посторонний адрес')
                data = _pull(nxt, cookie) if nxt else None
            elif st < 400:
                data = body
            else:
                last = ValueError('служба ответила %d' % st)
        except Exception as e:
            last = e
            data = None
    if data is None:
        try:
            data = _pull(url, cookie)
        except Exception as e:
            last = e
    if data is None:
        raise last if last else ValueError('не удалось забрать файл')
    if len(data) > MAXBYTES:
        raise ValueError('файл слишком большой')
    open(path, 'wb').write(data)
    return data



TAIL_BYTES = 300 * 1024
MAX_CD = 6 * 1024 * 1024
TAIL_MIN = 400 * 1024


def _range(u, cookie='', first=None, last=None, depth=0):
    """Кусок файла у службы. Ходим ровно тем способом, который проверен снаружи:
       переходы, сессия, метка источника — всё как у обычной ссылки."""
    import tempfile
    if first is None and last is not None:
        try:
            _b0, total0, _s0 = _range(u, cookie, 0, 0, depth)
        except Exception:
            total0 = 0
        if total0:
            first, last = max(0, total0 - last), None
    rng = ''
    if first is not None:
        rng = '%d-%s' % (first, '' if last is None else str(last))
    tmp = tempfile.NamedTemporaryFile(delete=False)
    tmp.close()
    hdr = tmp.name + '.h'
    ck = ''
    if cookie:
        # Печенья кладём в отдельный файл, а не в командную строку: аргументы
        # видны в списке процессов любому местному пользователю.
        ck = tmp.name + '.ck'
        fd = os.open(ck, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as fh:
            fh.write('Cookie: ' + cookie + '\n')

    def _once(addr):
        """Один запрос без следования переходам: переход разбираем сами."""
        cmd = ['curl', '-sS', '--max-time', '180', '-A', 'Mozilla/5.0',
               '-e', 'https://www.terabox.com/', '-D', hdr, '-o', tmp.name]
        if ck:
            cmd += ['-H', '@' + ck]
        if rng:
            cmd += ['-r', rng]
        cmd.append(addr)
        try:
            subprocess.run(cmd, capture_output=True, text=True)
        except Exception as e:
            raise ValueError('не смог спросить узел: %s' % type(e).__name__)
        try:
            h = open(hdr, encoding='utf-8', errors='replace').read()
        except Exception:
            h = ''
        try:
            b = open(tmp.name, 'rb').read()
        except Exception:
            b = b''
        codes = re.findall(r'^HTTP/[0-9.]+ (\d{3})', h, re.M)
        return (int(codes[-1]) if codes else 0), h, b

    try:
        u_cur = u
        st, head, body = _once(u_cur)
        hop = 0
        # Переходы разбираем сами: curl -L пошёл бы куда угодно, включая
        # внутренние службы машины, — а адрес перехода надо проверять.
        while st in (301, 302, 303, 307, 308) and hop < 4:
            m_loc = re.search(r'^Location:\s*(\S+)', head, re.I | re.M)
            loc = m_loc.group(1) if m_loc else ''
            if not loc:
                break
            nxt = urllib.parse.urljoin(u_cur, loc)
            if not allowed(nxt):
                raise ValueError('переход на посторонний адрес')
            u_cur = nxt
            hop += 1
            st, head, body = _once(u_cur)
    finally:
        for f in (tmp.name, hdr, ck):
            try:
                if f:
                    os.remove(f)
            except Exception:
                pass
    total = 0
    m = re.search(r'Content-Range:\s*bytes\s+\d+-\d+/(\d+)', head, re.I)
    if m:
        total = int(m.group(1))
    elif not rng:
        m = re.search(r'Content-Length:\s*(\d+)', head, re.I)
        if m:
            total = int(m.group(1))
    if st >= 400:
        raise ValueError('ответ %d (%s)' % (st, body[:90].decode('utf-8', 'replace')))
    if rng and st == 200 and total and total > 4 * (last or MAX_CD):
        raise ValueError('узел отдал файл целиком вместо куска')
    _log('кусок', rng or 'целиком', 'код', st, 'байт', len(body))
    return body, total, st

def zip_tail_index(u, cookie):
    """Оглавление архива из хвоста файла: без скачивания архива целиком."""
    tail, total, _st = _range(u, cookie, None, TAIL_BYTES)
    i = tail.rfind(b'PK\x05\x06')
    if i < 0:
        raise ValueError('оглавление в хвосте не найдено')
    cd_size = int.from_bytes(tail[i + 12:i + 16], 'little')
    cd_off = int.from_bytes(tail[i + 16:i + 20], 'little')
    if cd_off == 0xFFFFFFFF or cd_size == 0xFFFFFFFF or cd_size == 0:
        raise ValueError('нужен полный разбор')
    if cd_size > MAX_CD:
        raise ValueError('оглавление слишком большое')
    if total and cd_off + cd_size > total:
        raise ValueError('смещения не сходятся')
    if total and total - cd_off <= len(tail):
        cd = tail[len(tail) - (total - cd_off):]
    else:
        cd, _t, _s = _range(u, cookie, cd_off, cd_off + cd_size - 1)
    items = []
    p = 0
    while len(items) < 400:
        p = cd.find(b'PK\x01\x02', p)
        if p < 0 or p + 46 > len(cd):
            break
        method = int.from_bytes(cd[p + 10:p + 12], 'little')
        csize = int.from_bytes(cd[p + 20:p + 24], 'little')
        usize = int.from_bytes(cd[p + 24:p + 28], 'little')
        nlen = int.from_bytes(cd[p + 28:p + 30], 'little')
        elen = int.from_bytes(cd[p + 30:p + 32], 'little')
        clen = int.from_bytes(cd[p + 32:p + 34], 'little')
        lho = int.from_bytes(cd[p + 42:p + 46], 'little')
        nm = cd[p + 46:p + 46 + nlen].decode('utf-8', 'replace')
        p = p + 46 + nlen + elen + clen
        if nm.endswith('/'):
            continue
        items.append({'name': nm, 'size': usize, 'text': os.path.splitext(nm)[1].lstrip('.').lower() in TEXTS,
                      'method': method, 'csize': csize, 'off': lho})
    if not items:
        raise ValueError('записей не видно')
    return total, items, sum(x['size'] for x in items)


def zip_tail_entry(u, cookie, name):
    """Одна запись архива: читаем только её кусок."""
    _t, items, _s = zip_tail_index(u, cookie)
    it = None
    for x in items:
        if x['name'] == name:
            it = x
            break
    if not it:
        raise ValueError('запись не найдена')
    need = it['csize'] or it['size']
    if need <= 0 or it['method'] not in (0, 8):
        raise ValueError('запись не читается по частям')
    head, _t2, _s2 = _range(u, cookie, it['off'], it['off'] + 29)
    if len(head) < 30 or head[:4] != b'PK\x03\x04':
        raise ValueError('заголовок записи не прочитан')
    nlen = int.from_bytes(head[26:28], 'little')
    elen = int.from_bytes(head[28:30], 'little')
    start = it['off'] + 30 + nlen + elen
    raw, _t3, _s3 = _range(u, cookie, start, start + need - 1)
    if it['method'] == 8:
        raw = zlib.decompress(raw, -15)
    return raw


# Какие имена и виды относятся к картинкам, записям и документам.
KIND_BY_EXT = {
    'png': 'image', 'jpg': 'image', 'jpeg': 'image', 'gif': 'image', 'webp': 'image',
    'bmp': 'image', 'ico': 'image', 'svg': 'image', 'heic': 'image', 'heif': 'image',
    'mp4': 'video', 'mov': 'video', 'webm': 'video', 'mkv': 'video', 'avi': 'video', 'm4v': 'video',
    'mp3': 'audio', 'wav': 'audio', 'm4a': 'audio', 'ogg': 'audio', 'flac': 'audio',
    'aac': 'audio', 'opus': 'audio', 'wma': 'audio',
    'pdf': 'pdf'
}


def kind_of_head(head, ext=''):
    """Что это за файл — по первым байтам и по имени. Пусто, если непонятно."""
    h = head or b''
    for sig, e in MAGIC:
        if h.startswith(sig):
            k = KIND_BY_EXT.get(e, '')
            if k:
                return k
            if e in ('gz', 'bz2', 'xz', '7z', 'rar', 'tar'):
                return 'other'
    if h[4:8] == b'ftyp':
        return 'video'
    if h[:4] == b'RIFF':
        if h[8:12] == b'WAVE':
            return 'audio'
        return 'video'
    if h.lstrip()[:4].lower() == b'<svg':
        return 'image'
    e = (ext or '').lower().lstrip('.')
    return KIND_BY_EXT.get(e, '')


WIN = 256 * 1024           # окно чтения заголовков tar
WIN_MAX = 4 * 1024 * 1024   # самое большое окно при доборе


def _pax_name(chunk):
    """Имя записи из добавочного заголовка (там строки вида path=имя)."""
    out = None
    for line in chunk.split(b'\n'):
        if b'path=' in line:
            out = line.split(b'path=', 1)[1].rstrip(b'\n')
    return out


def _tar_items(buf, base=0, gz=False):
    """Записи tar из прочитанного куска. Возвращаем список, где остановились
       и найден ли конец архива."""
    items = []
    i = 0
    n = len(buf)
    pend = None
    while i + 512 <= n:
        blk = buf[i:i + 512]
        if blk.strip(b'\x00') == b'':
            return items, i, True
        nm = blk[:100].split(b'\x00')[0]
        if blk[257:262] == b'ustar':
            pre = blk[345:500].split(b'\x00')[0]
            if pre:
                nm = pre + b'/' + nm
        try:
            size = int((blk[124:136].split(b'\x00')[0].strip() or b'0'), 8)
        except Exception:
            size = 0
        if size < 0 or size > (1 << 40):
            size = 0
        typ = blk[156:157]
        data_at = i + 512
        nxt = data_at + ((size + 511) // 512) * 512
        if typ in (b'x', b'L'):
            if data_at + size > n:
                # добавочный заголовок не влез в прочитанное — нужен кусок больше
                return items, i, False
            chunk = buf[data_at:data_at + size]
            if typ == b'L':
                pend = chunk.split(b'\x00')[0]
            else:
                got = _pax_name(chunk)
                if got:
                    pend = got
            i = nxt
            continue
        name = nm.decode('utf-8', 'replace')
        if pend:
            name = pend.decode('utf-8', 'replace')
            pend = None
        if typ in (b'0', b'\x00', b'', b'5') and name and not name.endswith('/'):
            items.append({'name': name, 'size': size,
                          'text': os.path.splitext(name)[1].lstrip('.').lower() in TEXTS,
                          'method': 0, 'csize': size, 'off': base + data_at, 'gz': bool(gz)})
        i = nxt
    return items, i, False


def tar_index(u, cookie, gz=False, max_items=400):
    """Перечень записей tar. Сжатый (tgz) распаковываем на ходу.
       Возвращаем (всего байт, записи, усечён ли перечень)."""
    items = []
    total = 0
    trunc = False
    if not gz:
        pos = 0
        want = WIN
        reqs = 0
        while reqs < 16 and len(items) < max_items:
            try:
                win, tot2 = read_span(u, cookie, pos, want)
            except Exception:
                break
            reqs += 1
            if tot2:
                total = tot2
            if not win:
                break
            its, used, ended = _tar_items(win, pos, False)
            items += its
            if ended:
                break
            if used <= 0:
                # разбор упёрся в конец прочитанного — читаем то же место, но шире
                if want >= WIN_MAX:
                    break
                want = min(WIN_MAX, want * 2)
                continue
            pos = pos + used
            want = WIN
            if total and pos >= total:
                break
        else:
            trunc = True
        if reqs >= 16 or len(items) >= max_items:
            trunc = True
    else:
        data = b''
        dec = zlib.decompressobj(31)
        pos = 0
        reqs = 0
        budget = 16 * 1024 * 1024
        while reqs < 24 and len(data) < budget:
            try:
                piece, tot2 = read_span(u, cookie, pos, 4 * CHUNK)
            except Exception:
                break
            reqs += 1
            if tot2:
                total = tot2
            if not piece:
                break
            pos += len(piece)
            try:
                data += dec.decompress(piece)
            except Exception:
                break
            if total and pos >= total:
                break
        its, used, ended = _tar_items(data, 0, True)
        items = its
        if not ended or len(items) >= max_items:
            trunc = True
    if len(items) > max_items:
        items = items[:max_items]
        trunc = True
    return total, items, trunc


def tar_entry(u, cookie, name, gz=False, cap=96 * 1024 * 1024):
    """Одна запись tar. Обычный архив читаем прямо по её адресу, сжатый —
       распаковывая с начала (не дальше разумного предела)."""
    _t, items, _tr = tar_index(u, cookie, gz)
    it = None
    for x in items:
        if x['name'] == name:
            it = x
            break
    if not it:
        raise ValueError('запись не найдена')
    if not gz:
        body, _tt = read_span(u, cookie, it['off'], max(1, it['size']))
        return body[:it['size']] if it['size'] else body
    want = it['off'] + it['size']
    if want > cap:
        raise ValueError('запись лежит далеко в сжатом архиве')
    data = b''
    dec = zlib.decompressobj(31)
    pos = 0
    while len(data) < want:
        piece, tot = read_span(u, cookie, pos, 4 * CHUNK)
        if not piece:
            break
        pos += len(piece)
        try:
            data += dec.decompress(piece)
        except Exception:
            break
        if tot and pos >= tot:
            break
    return data[it['off']:want]


def is_zip(data):
    return data[:4] == b'PK\x03\x04' or data[:4] == b'PK\x05\x06'


def printable(b):
    b = b[:4000]
    if not b:
        return 1.0
    good = sum(1 for c in b if 9 <= c <= 13 or 32 <= c < 127 or c >= 128)
    return good / len(b)


def text_of(data):
    if b'\x00' in data[:8000] or printable(data) < 0.93:
        return ''
    for enc in ('utf-8', 'cp1251'):
        try:
            return data.decode(enc)[:MAXTEXT]
        except Exception:
            continue
    return data.decode('utf-8', 'replace')[:MAXTEXT]


def consumed_bytes(txt, head):
    """Сколько байт файла отвечает показанному тексту — по этому месту продолжим."""
    try:
        u = txt.encode('utf-8', 'ignore')
        if len(u) <= len(head):
            return len(u)
    except Exception:
        pass
    return min(len(txt), len(head))


def office_text(data, ext):
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
    except Exception:
        return ''
    out = []
    for name in OFFICE.get(ext, []):
        try:
            xml = z.read(name).decode('utf-8', 'replace')
        except Exception:
            continue
        xml = re.sub(r'</w:p>|</a:p>|</text:p>', '\n', xml)
        xml = re.sub(r'<[^>]+>', '', xml)
        out.append(xml)
    if ext == 'xlsx':
        try:
            for n in z.namelist():
                if re.match(r'xl/worksheets/sheet\d+\.xml$', n):
                    x = re.sub(r'<[^>]+>', ' ', z.read(n).decode('utf-8', 'replace'))
                    out.append(re.sub(r'\s{2,}', ' ', x))
        except Exception:
            pass
    return '\n'.join(out)[:MAXTEXT]


def entries_of(data):
    z = zipfile.ZipFile(io.BytesIO(data))
    items = []
    total = 0
    for info in z.infolist():
        if info.filename.endswith('/'):
            continue
        total += info.file_size
        items.append({'name': info.filename, 'size': info.file_size,
                      'text': os.path.splitext(info.filename)[1].lstrip('.').lower() in TEXTS})
        if len(items) >= 400:
            break
    return items, total


def entry_text(data, name):
    z = zipfile.ZipFile(io.BytesIO(data))
    raw = z.read(name)
    ext = os.path.splitext(name)[1].lstrip('.').lower()
    if ext in OFFICE:
        return office_text(raw, ext), 'text'
    t = text_of(raw)
    return (t, 'text') if t else ('', 'other')


def _ai_body(srv):
    """Тело запроса отметки: маленький набор полей, ничего лишнего."""
    n = int(srv.headers.get('Content-Length') or 0)
    raw = srv.rfile.read(n).decode('utf-8', 'replace') if n else ''
    try:
        d = json.loads(raw) if raw.strip() else {}
    except Exception:
        d = {}
    return d if isinstance(d, dict) else {}


def _ai_busy(acc, chat, who, act):
    """Отметка о беседе, в которой пишется ответ.
       Действия: state — спросить, claim — занять, steal — забрать брошенную,
       ping — подать признак жизни, free — отпустить."""
    now = time.time()
    key = acc + ":" + chat
    with AI_BUSY_LOCK:
        for k in [k for k in AI_BUSY if now - AI_BUSY[k]['seen'] > AI_BUSY_TTL]:
            AI_BUSY.pop(k, None)
        cur = AI_BUSY.get(key)
        mine = bool(cur) and cur.get('by') == who
        idle = int(now - cur['seen']) if cur else 0
        if act == 'state':
            return {'ok': True, 'busy': bool(cur), 'mine': mine, 'idle': idle,
                    'since': int(cur['at']) if cur else 0}
        if act == 'free':
            drop = bool(cur) and (mine or not who)
            if drop:
                AI_BUSY.pop(key, None)
            rest = AI_BUSY.get(key)
            return {'ok': True, 'busy': bool(rest), 'freed': drop,
                    'mine': bool(rest) and rest.get('by') == who}
        if act in ('claim', 'steal'):
            if cur and not mine:
                # Живой владелец отметки или слишком свежая отметка — не трогаем.
                if act != 'steal' or idle < AI_BUSY_STALE:
                    return {'ok': True, 'busy': True, 'mine': False, 'idle': idle,
                            'since': int(cur['at'])}
            start = cur['at'] if mine else now
            AI_BUSY[key] = {'at': start, 'seen': now, 'by': who}
            return {'ok': True, 'busy': False, 'mine': True, 'since': int(start)}
        if act == 'ping':
            if cur and not mine:
                return {'ok': True, 'busy': True, 'mine': False, 'idle': idle,
                        'since': int(cur['at'])}
            if cur:
                cur['seen'] = now
                return {'ok': True, 'busy': False, 'mine': True, 'since': int(cur['at'])}
            AI_BUSY[key] = {'at': now, 'seen': now, 'by': who}
            return {'ok': True, 'busy': False, 'mine': True, 'since': int(now)}
    return {'ok': False, 'error': 'непонятное действие'}


class H(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *a):
        pass

    def send(self, code, body, ctype='application/json; charset=utf-8', extra=None, cache='no-store', head=False):
        if isinstance(body, str):
            body = body.encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', cache)
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if head:
            return
        self.wfile.write(body)

    def js(self, obj, code=200):
        self.send(code, json.dumps(obj, ensure_ascii=False))

    def _ai_chat(self, act, d=None):
        """Занятость беседы. Слушаем только через веб-сервер: он же
           подставляет номер аккаунта, поэтому беседы разных аккаунтов не
           смешиваются."""
        try:
            if self.client_address[0] not in ('127.0.0.1', '::1', 'localhost'):
                return self.js({'ok': False, 'error': 'только с самой машины'}, 403)
        except Exception:
            return self.js({'ok': False, 'error': 'только с самой машины'}, 403)
        d = d if isinstance(d, dict) else {}
        chat = str(d.get('chat') or '').strip()[:64]
        who = str(d.get('who') or '').strip()[:64]
        acc = (self.headers.get('X-Tb-Account') or '').strip()[:32] or '-'
        if not chat:
            return self.js({'ok': False, 'error': 'нет номера беседы'}, 400)
        out = _ai_busy(acc, chat, who, act)
        if act in ('claim', 'steal', 'free'):
            _log('отметка беседы:', act, 'занята' if out.get('busy') else 'свободна',
                 'аккаунт', acc, 'беседа', chat[-6:])
        return self.js(out)

    def stream_file(self, u, name):
        """Файл уходит в браузер сразу, с именем из ответа службы. Небольшие
           файлы — одним потоком; куски — только для больших."""
        rng = self.headers.get('Range') or ''
        # Печенек браузер может и не прислать (ссылка открывается сама по себе
        # или зовёт наша служба ссылок) — тогда берём набор выбранного аккаунта.
        ck = self.headers.get('Cookie') or _cloud_cookie('') or _host_cookie()
        # Если файл уже приезжал для просмотра — отдаём его сразу, без нового похода в службу.
        cp = cache_path(u, ck)
        try:
            fresh = os.path.exists(cp) and time.time() - os.path.getmtime(cp) < CACHE_TTL
        except Exception:
            fresh = False
        if fresh:
            try:
                with open(cp, 'rb') as fh:
                    body = fh.read()
            except Exception:
                body = b''
            if body:
                fname = with_ext(name or '', body, u)
                e2 = ext_of_name(fname)
                ctype = CTYPE.get(e2) or 'application/octet-stream'
                extra = {'Content-Disposition': cd_header(fname, True), 'Accept-Ranges': 'bytes',
                         'X-Content-Type-Options': 'nosniff'}
                m = re.match(r'^bytes=(\d*)-(\d*)$', rng.strip())
                if m:
                    start = int(m.group(1) or 0)
                    end = int(m.group(2)) if m.group(2) else len(body) - 1
                    if start > end or start >= len(body):
                        return self.send(416, b'', ctype, {'Content-Range': 'bytes */%d' % len(body)})
                    end = min(end, len(body) - 1)
                    extra['Content-Range'] = 'bytes %d-%d/%d' % (start, end, len(body))
                    return self.send(206, body[start:end + 1], ctype, extra, head=(self.command == 'HEAD'))
                return self.send(200, body, ctype, extra, head=(self.command == 'HEAD'))
        hdrs = {'Range': rng} if rng else {}
        self.close_connection = True
        try:
            conn, r = open_upstream(u, ck, hdrs)
        except Exception as e:
            return self.js({'error': 'файл не скачался: ' + type(e).__name__}, 502)
        up = {}
        for k, v in r.getheaders():
            up[k.lower()] = v
        try:
            head = r.read(32768)
        except Exception:
            try:
                conn.close()
            except Exception:
                pass
            return self.js({'error': 'файл не читается'}, 502)
        fname = with_ext(name or '', head, u)
        e2 = ext_of_name(fname)
        ctype = CTYPE.get(e2) or up.get('content-type') or 'application/octet-stream'
        try:
            total = int(up.get('content-length') or 0)
        except Exception:
            total = 0
        # Большой файл уходит получателю сразу: куски по 4 МБ, восемь в полёте —
        # тем же порядком, каким идёт загрузка в облако. Ждать, пока файл приедет
        # целиком, больше не нужно, и на размер тут ограничения нет.
        # Всё, что меньше порога (фото, значки, превью), отдаём одним потоком.
        if (not rng) and total >= BIG_PIECES:
            try:
                conn.close()
            except Exception:
                pass
            self.send_response(200)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(total))
            self.send_header('Content-Disposition', cd_header(fname, True))
            self.send_header('Accept-Ranges', 'bytes')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            if self.command == 'HEAD':
                return
            part = None
            fh = None
            if total <= CACHE_MAX:
                try:
                    os.makedirs(CACHE, exist_ok=True)
                    part = cp + '.part'
                    fh = open(part, 'wb')
                except Exception:
                    part = None
                    fh = None
            try:
                _stream_pieces(u, ck, total, self.wfile, first=head, also=fh)
            except Exception as e:
                _log('большой файл кусками не вышел:', type(e).__name__, str(e)[:60])
                return
            finally:
                try:
                    if fh:
                        fh.close()
                except Exception:
                    pass
            if part:
                try:
                    os.replace(part, cp)
                except Exception:
                    pass
            return
        self.send_response(r.status)
        self.send_header('Content-Type', ctype)
        if up.get('content-length'):
            self.send_header('Content-Length', up['content-length'])
        if up.get('content-range'):
            self.send_header('Content-Range', up['content-range'])
        self.send_header('Content-Disposition', cd_header(fname, True))
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Connection', 'close')
        self.end_headers()
        if self.command == 'HEAD':
            try:
                conn.close()
            except Exception:
                pass
            return
        # Обычный путь: один поток, сразу в браузер. Небольшую вещь заодно
        # кладём в копию — повторный показ обойдётся совсем без службы.
        keep = None
        if not rng and total and total <= BIG_PIECES:
            keep = bytearray()
        try:
            self.wfile.write(head)
            if keep is not None:
                keep.extend(head)
            while True:
                chunk = r.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)
                if keep is not None and len(keep) < BIG_PIECES:
                    keep.extend(chunk)
        except Exception:
            pass
        finally:
            try:
                conn.close()
            except Exception:
                pass
        if keep is not None and total and len(keep) == total:
            try:
                _save_cache(cp, bytes(keep))
            except Exception:
                pass

    def do_POST(self):
        _log("запрос POST", self.path[:120])
        sp = urllib.parse.urlsplit(self.path)
        if sp.path in ("/session", "/tbview/session"):
            return _session_save(self)
        if sp.path.rstrip('/') in ("/claim", "/tbaichat/claim"):
            return self._ai_chat('claim', _ai_body(self))
        if sp.path.rstrip('/') in ("/steal", "/tbaichat/steal"):
            return self._ai_chat('steal', _ai_body(self))
        if sp.path.rstrip('/') in ("/ping", "/tbaichat/ping"):
            return self._ai_chat('ping', _ai_body(self))
        if sp.path.rstrip('/') in ("/free", "/tbaichat/free"):
            return self._ai_chat('free', _ai_body(self))
        if sp.path.rstrip('/') in ("/purge", "/tbview/purge"):
            return self._purge(sp)
        self.send_response(405)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _purge(self, sp):
        """Стираем копии, которые держим на нашем сервере, чтобы беседа
           собиралась прямо из хранилища — и была видна настоящая скорость.
           «files»/«answers» — копии файлов беседы у веб-сервера;
           «preview» — временные копии просмотра; «all» — и то и другое."""
        if not _purge_allowed(self):
            return self.js({'error': 'очистка недоступна'}, 403)
        q = urllib.parse.parse_qs(sp.query)
        what = (q.get('what', ['all'])[0] or 'all').strip().lower()
        if what not in ('files', 'answers', 'preview', 'all'):
            return self.js({'error': 'неизвестный кэш'}, 400)
        out = {'ok': True, 'what': what}
        if what in ('files', 'answers', 'all'):
            out['файлы'] = _purge_dir(NGINX_CACHE)
            # Веб-сервер держит в памяти список своих копий: после нашей уборки
            # он иначе спотыкался бы об уже убранные файлы. Тихо перечитываем
            # настройку — обслуживание при этом не прерывается.
            try:
                subprocess.run(['systemctl', 'reload', 'nginx'], capture_output=True, timeout=30)
            except Exception:
                pass
        if what in ('preview', 'all'):
            out['просмотр'] = _purge_dir(CACHE)
        _log('очистка кэшей на сервере:', json.dumps(out, ensure_ascii=False))
        return self.js(out)

    def do_GET(self):
        _log("запрос GET", self.path[:200], "от", self.client_address[0])
        if urllib.parse.urlsplit(self.path).path in ("/session", "/tbview/session"):
            return _session_page(self)
        if urllib.parse.urlsplit(self.path).path.rstrip('/') in ("/state", "/tbaichat/state"):
            _q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            return self._ai_chat('state', {'chat': (_q.get('chat') or [''])[0],
                                           'who': (_q.get('who') or [''])[0]})
        sp = urllib.parse.urlsplit(self.path)
        q = urllib.parse.parse_qs(sp.query)
        if sp.path.rstrip('/') in ('', '/tbview'):
            return self.js({'ok': True})
        try:
            u = decode(q.get('u', [''])[0])
        except Exception:
            return self.js({'error': 'плохая ссылка'}, 400)
        if not allowed(u):
            return self.js({'error': 'ссылка не из службы'}, 403)
        name = q.get('name', [''])[0]
        ext = sane_ext(name) or sane_ext(urllib.parse.urlsplit(u).path)
        # Скачивание и показ файла отдаём потоком: не ждём, пока файл целиком
        # приедет на машину. Записи из архива так отдать нельзя — их берём ниже.
        if sp.path.rstrip('/') == '/file' and not q.get('entry', [''])[0]:
            return self.stream_file(u, name)
        # Лёгкий путь для архивов: сначала хвост файла и оглавление; если узел
        # не умеет частичное чтение — берём файл целиком, как раньше.
        _cookie = _cloud_cookie(self.headers.get('Cookie')) or _host_cookie()
        if sp.path.rstrip('/') == '/inspect' and ext in TAR_EXT.union(GZ_TAR_EXT):
            try:
                _total_t, _items_t, _trunc_t = tar_index(u, _cookie, ext in GZ_TAR_EXT)
                if _items_t:
                    _log('перечень архива по частям:', name[:40], 'записей', len(_items_t),
                         'усечено', _trunc_t)
                    return self.js({'kind': 'zip', 'entries': _items_t, 'size': _total_t,
                                    'unpacked': sum(x['size'] for x in _items_t), 'partial': _trunc_t})
            except Exception as e:
                _log('перечень архива не вышел:', type(e).__name__, str(e)[:50])
        if (sp.path.rstrip('/') == '/inspect' and ext not in OFFICE
                and (ext in ARCHIVE_EXT or not ext)):
            try:
                _total, _items, _unpacked = zip_tail_index(u, _cookie)
                if _total > TAIL_MIN:
                    _log('оглавление по хвосту:', name[:40], 'записей', len(_items), 'размер', _total)
                    return self.js({'kind': 'zip', 'entries': _items, 'size': _total, 'unpacked': _unpacked})
            except Exception as e:
                _log('лёгкий путь не вышел, беру целиком:', name[:40], type(e).__name__, str(e)[:50])
        if (sp.path.rstrip('/') == '/piece' and q.get('entry', [''])[0]
                and ext in TAR_EXT.union(GZ_TAR_EXT)):
            try:
                _raw_t = tar_entry(u, _cookie, q.get('entry', [''])[0], ext in GZ_TAR_EXT)
                _t2t = text_of(_raw_t)
                return self.js({'kind': 'text', 'text': _t2t} if _t2t else {'kind': 'other'})
            except Exception as e:
                _log('запись архива по частям не вышла, беру файл целиком:', type(e).__name__, str(e)[:50])
        if sp.path.rstrip('/') == '/piece' and q.get('entry', [''])[0]:
            try:
                _raw = zip_tail_entry(u, _cookie, q.get('entry', [''])[0])
                _e2 = os.path.splitext(q.get('entry', [''])[0])[1].lstrip('.').lower()
                if _e2 in OFFICE:
                    return self.js({'kind': 'text', 'text': office_text(_raw, _e2)})
                _t2 = text_of(_raw)
                return self.js({'kind': 'text', 'text': _t2} if _t2 else {'kind': 'other'})
            except Exception as e:
                _log('запись по частям не вышла, беру архив целиком:', type(e).__name__, str(e)[:50])
        if sp.path.rstrip('/') == '/more':
            try:
                _from = max(0, int(q.get('from', ['0'])[0] or 0))
            except Exception:
                _from = 0
            try:
                _body_m, _tot_m = read_span(u, _cookie, _from, TEXT_STEP)
                _txt_m = _body_m.decode('utf-8', 'ignore')
                _used_m = consumed_bytes(_txt_m, _body_m)
                _nxt_m = (_from + _used_m) if (_tot_m and _used_m and _from + _used_m < _tot_m) else None
                _log('продолжение текста:', name[:40], 'с байта', _from, 'дано', len(_body_m))
                return self.js({'kind': 'text', 'text': _txt_m, 'next': _nxt_m, 'size': _tot_m})
            except Exception as e:
                return self.js({'error': 'продолжение не прочиталось: ' + type(e).__name__}, 502)

        # Обычный файл тоже показываем, прочитав только его начало: и вид файла,
        # и начало текста. Целый файл качаем лишь тогда, когда по началу не ясно.
        if sp.path.rstrip('/') == '/inspect' and ext not in OFFICE:
            try:
                _head, _hsize = read_span(u, _cookie, 0, HEAD_BYTES)
                if _head and not is_zip(_head):
                    _k = kind_of_head(_head, ext)
                    if _k and _k != 'other':
                        _log('файл опознан по содержимому:', name[:40], _k)
                        return self.js({'kind': _k, 'size': _hsize})
                    _t = text_of(_head)
                    if _t:
                        _used = consumed_bytes(_t, _head)
                        _nxt = _used if (_hsize and _used and _used < _hsize) else None
                        _log('показ по началу файла:', name[:40], 'байт', len(_head), 'из', _hsize)
                        return self.js({'kind': 'text', 'text': _t, 'size': _hsize,
                                        'partial': bool(_nxt), 'next': _nxt})
                    if printable(_head) < 0.93 or b'\x00' in _head[:8000]:
                        _log('файл не текстовый — целиком не качаю:', name[:40])
                        return self.js({'kind': 'other', 'size': _hsize})
            except Exception as e:
                _log('начало файла не прочиталось, беру как раньше:', name[:40], type(e).__name__, str(e)[:50])

        # Запись из архива берём по хвосту: сам архив целиком не качаем.
        _preset = None
        _pname = ''
        if sp.path.rstrip('/') == '/file' and q.get('entry', [''])[0]:
            try:
                _preset = zip_tail_entry(u, _cookie, q.get('entry', [''])[0])
                _pname = os.path.basename(q.get('entry', [''])[0])
                _log('запись из архива по хвосту:', _pname[:40], 'байт', len(_preset))
            except Exception as e:
                _preset = None
                _log('запись по хвосту не вышла, беру архив целиком:', type(e).__name__, str(e)[:50])
        if _preset is None and sp.path.rstrip('/') == '/file' and q.get('entry', [''])[0] and ext in TAR_EXT.union(GZ_TAR_EXT):
            try:
                _preset = tar_entry(u, _cookie, q.get('entry', [''])[0], ext in GZ_TAR_EXT)
                _pname = os.path.basename(q.get('entry', [''])[0])
                _log('запись архива по частям:', _pname[:40], 'байт', len(_preset))
            except Exception as e:
                _preset = None
                _log('запись архива не вышла, беру файл целиком:', type(e).__name__, str(e)[:50])
        if _preset is not None:
            data = b''
        else:
            try:
                data = fetch(u, _cookie)
            except Exception as e:
                return self.js({'error': 'файл не скачался: ' + type(e).__name__}, 502)

        if sp.path.rstrip('/') == '/inspect':
            if is_zip(data):
                try:
                    items, total = entries_of(data)
                except Exception:
                    return self.js({'kind': 'other'})
                if ext in OFFICE:
                    return self.js({'kind': 'text', 'text': office_text(data, ext)})
                return self.js({'kind': 'zip', 'entries': items, 'size': len(data), 'unpacked': total})
            t = text_of(data)
            if t:
                return self.js({'kind': 'text', 'text': t})
            return self.js({'kind': 'other'})

        if sp.path.rstrip('/') == '/piece':
            entry = q.get('entry', [''])[0]
            if entry:
                try:
                    t, kind = entry_text(data, entry)
                except Exception:
                    return self.js({'kind': 'other'})
                return self.js({'kind': kind, 'text': t})
            if is_zip(data) and ext in OFFICE:
                return self.js({'kind': 'text', 'text': office_text(data, ext)})
            t = text_of(data)
            return self.js({'kind': 'text', 'text': t})

        if sp.path.rstrip('/') == '/file':
            entry = q.get('entry', [''])[0]
            body = data
            fname = name or ''
            if entry and _preset is not None and _pname:
                body = _preset
                fname = _pname
            elif entry:
                try:
                    body = zipfile.ZipFile(io.BytesIO(data)).read(entry)
                    fname = os.path.basename(entry)
                except Exception:
                    return self.js({'error': 'запись не нашлась'}, 404)
            # Имя обязательно с расширением: иначе при скачивании файл теряет вид.
            fname = with_ext(fname, body, u)
            e2 = ext_of_name(fname)
            ctype = CTYPE.get(e2) or 'application/octet-stream'
            download = q.get('dl', [''])[0] == '1'
            extra = {'Content-Disposition': cd_header(fname, download),
                     'Accept-Ranges': 'bytes',
                     'X-Content-Type-Options': 'nosniff'}
            cache = 'no-store' if download else 'private, max-age=1800'
            # Поддержка частичной загрузки — нужна для длинных видео и музыки.
            rng = self.headers.get('Range') or ''
            m = re.match(r'^bytes=(\d*)-(\d*)$', rng.strip())
            if m:
                start = int(m.group(1) or 0)
                end = int(m.group(2)) if m.group(2) else len(body) - 1
                if start > end or start >= len(body):
                    return self.send(416, b'', ctype, {'Content-Range': 'bytes */%d' % len(body)})
                end = min(end, len(body) - 1)
                chunk = body[start:end + 1]
                extra['Content-Range'] = 'bytes %d-%d/%d' % (start, end, len(body))
                return self.send(206, chunk, ctype, extra, cache=cache,
                                 head=(self.command == 'HEAD'))
            return self.send(200, body, ctype, extra, cache=cache, head=(self.command == 'HEAD'))

        return self.js({'error': 'не знаю такой команды'}, 404)

    def do_HEAD(self):
        self.do_GET()



def _session_reply(srv, text):
    body = ("<!DOCTYPE html><html lang='ru'><meta charset='utf-8'><title>Сессия аккаунта</title>"
            "<body style='font-family:sans-serif;max-width:640px;margin:40px auto;line-height:1.5'>"
            "<h3>" + text + "</h3><p><a href='/tbview/session'>назад</a></p></body></html>").encode('utf-8')
    srv.send_response(200)
    srv.send_header('Content-Type', 'text/html; charset=utf-8')
    srv.send_header('Content-Length', str(len(body)))
    srv.end_headers()
    srv.wfile.write(body)


def _session_page(srv):
    body = ("<!DOCTYPE html><html lang='ru'><meta charset='utf-8'><title>Сессия аккаунта</title>"
            "<body style='font-family:sans-serif;max-width:680px;margin:40px auto;line-height:1.5'>"
            "<h2>Сессия аккаунта</h2>"
            "<p>Вставьте строку печенья вашего аккаунта: на настоящем сайте откройте панель разработчика,"
            " вкладку «Сеть», выберите любой запрос к облаку и скопируйте значение заголовка Cookie целиком.</p>"
            "<form method='post' action='/tbview/session'>"
            "<textarea name='sess' rows='9' style='width:100%;font-family:monospace'></textarea>"
            "<p><button style='padding:8px 16px'>Сохранить на сервере</button></p></form>"
            "<p>Строка сохраняется только на сервере; в браузере она не остаётся.</p></body></html>").encode('utf-8')
    srv.send_response(200)
    srv.send_header('Content-Type', 'text/html; charset=utf-8')
    srv.send_header('Content-Length', str(len(body)))
    srv.end_headers()
    srv.wfile.write(body)


def _same_origin(srv):
    """Пришёл ли запрос со своей же страницы.

    Смена сессии — действие, которое меняет доступ ко всем файлам аккаунта,
    поэтому принимать его с чужого сайта нельзя: браузер сам приложит к такому
    запросу учётные данные входа, и подделанная форма сработает.
    """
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


def _session_save(srv):
    if not _same_origin(srv):
        return _session_reply(srv, 'Запрос пришёл не со страницы сессии — ничего не менял.')
    n = int(srv.headers.get('Content-Length') or 0)
    raw = srv.rfile.read(n).decode('utf-8', 'replace') if n else ''
    sess = (urllib.parse.parse_qs(raw).get('sess') or [''])[0].strip().replace('\n', ' ')
    if len(sess) < 20:
        return _session_reply(srv, 'Строка пустая — ничего не менял.')
    good = [x.strip() for x in sess.split(';') if x.strip() and '$' not in x and '"' not in x]
    sess = '; '.join(good)
    open('/root/.ck', 'w', encoding='utf-8').write(sess + '\n')
    # Раньше строка печенек вписывалась прямо в настройку nginx. Теперь учёт
    # аккаунтов ведёт отдельная служба: обновляем набор у заведённого аккаунта,
    # поэтому выбор в списке аккаунтов продолжает работать.
    t = subprocess.run(['/usr/local/bin/tb-accounts.py', 'set-cookie', 'active', sess],
                       capture_output=True, text=True)
    if t.returncode != 0:
        return _session_reply(srv, 'Новая строка не принята — оставил прежнюю.')
    subprocess.run(['systemctl', 'reload', 'nginx'])
    _log('сессия аккаунта обновлена, полей:', len(good))
    return _session_reply(srv, 'Готово: сессия сохранена на сервере.')


if __name__ == '__main__':
    ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
