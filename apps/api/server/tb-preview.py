#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Локальный помощник просмотра: скачивает файл беседы по внутренней ссылке службы,
   разбирает архив или отдаёт текст. Слушает только 127.0.0.1."""
import base64, hashlib, io, json, os, re, secrets, socket, subprocess, sys, threading, time, zipfile, zlib
import hmac
import ipaddress
import urllib.error, urllib.parse, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Разбор оглавлений zip (включая zip64), rar4/5 и 7z лежит отдельным модулем
# tbtail.py рядом с этой службой: он читает только хвост, начало и заголовки
# записей, а сам архив целиком не тянет. Если модуля нет — лёгкий путь просто
# не сработает, и ничего другого не сломается.
try:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import tbtail
except Exception:
    tbtail = None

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

# Журнал заданий приёма ответа (шаг 2): пара «аккаунт:беседа» -> запись.
# Переживает перезапуск службы и закрытую вкладку: страница лишь спрашивает
# «что нового», а ответ ведёт наш сервер.
JOBS_FILE = '/var/lib/tb-preview/jobs.json'
CHATS_FILE = '/var/lib/tb-preview/chats.json'   # память о беседах: удалённые, восстановленные, корзина
JOBS_LOCK = threading.Lock()
JOBS_RUNNING = set()          # какие задания сейчас ведёт работник
JOB_IO = {}                   # key -> {'tail': неполная строка, 'want': размер чтения}
JOB_STEP = 64 * 1024          # сколько новых байт читаем за раз
JOB_MAX = 1024 * 1024
JOB_POLL_MIN = 2              # пауза опроса без роста
JOB_POLL_MAX = 15             # предел замедления
JOB_SILENT = 180              # столько молчания файла — «ответ не придёт»
JOB_KEEP = 6 * 3600           # сколько держим оконченное задание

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


def thumb_ctype(body):
    """Что за картинку отдаём — по самим байтам, а не по имени."""
    e = ok_ext(guess_ext(body or b'', '', ''))
    return CTYPE.get(e) or ('image/jpeg' if (body or b'')[:3] == b'\xff\xd8\xff' else 'application/octet-stream')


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

try:
    os.makedirs(CACHE, exist_ok=True)
except Exception:
    pass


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
    # Адреса самого хранилища: по ним служба отдаёт файлы, в том числе те,
    # что присылают в беседу вложением. Подпись X-Goog-Signature сама по себе
    # больше не служит пропуском — она допустима лишь вместе с узлом хранилища.
    if host.endswith('.googleapis.com') or host.endswith('.terabox.best'):
        return True
    for d in ('.terabox.com', '.terabox.app', '.teraboxapp.com', '.1024terabox.com',
              '.dubox.com', '.terabox.net', '.tv.terabox.com'):
        if host == d[1:] or host.endswith(d):
            return True
    return False


# ---------- Передатчик: поход на чужие адреса по просьбе нашей страницы ----------
# Зачем он нужен. Браузеру читать ответ чужого сайта запрещено правилом
# «чужой источник»: запрос уходит, а тело показывать нельзя. Поэтому разбирать
# чужие API прямо из песочницы страницы не выходит — а нам это нужно. Служба
# ходит по адресу сама, здесь ответ читается и отдаётся странице как обычный
# набор полей.
#
# Что закрыто. Внутренние и местные адреса, наши собственные узлы, имена без
# точки, ссылки с ключом внутри. Проверяются и сами буквы адреса, и все
# адреса, в которые разрешается имя. Переходы по перенаправлениям проверяются
# теми же правилами — иначе правило обходится одной ссылкой на себя же.

PERENOS_TOKEN_FILE = '/etc/tb-perenos.token'   # слово-ключ передатчика
PERENOS_TIMEOUT = 25            # обычный предел ожидания ответа, с
PERENOS_TIMEOUT_MAX = 60        # дольше этого не ждём (веб-сервер ждёт 120 с)
PERENOS_OUT_MAX = 8 * 1024 * 1024    # сколько байт ответа принимаем
PERENOS_IN_MAX = 4 * 1024 * 1024     # сколько байт тела принимаем от страницы
PERENOS_PER_MIN = 120           # просьб в минуту — мягкий предел
PERENOS_OWN = ('konstant.tech', 'oblako.local')   # наши узлы: сюда нельзя
PERENOS_HITS = {}
PERENOS_LOCK = threading.Lock()


def _perenos_dns_ok(host):
    """Имя годится, только если ВСЕ его адреса наружные: иначе запись вида
       «сайт наружу, а внутри себя» увела бы поход в местную сеть."""
    try:
        infos = socket.getaddrinfo(host, None)
    except Exception:
        return False
    if not infos:
        return False
    for _fam, _kind, _proto, _name, sa in infos:
        try:
            if _internal_host(str(sa[0])):
                return False
        except Exception:
            return False
    return True


def _perenos_url_ok(url):
    """Адрес, по которому передатчику ходить можно: любой наружный узел,
       кроме внутренних, местных и наших собственных."""
    try:
        sp = urllib.parse.urlsplit(url)
    except Exception:
        return False
    if sp.scheme not in ('http', 'https'):
        return False
    if sp.username or sp.password:
        return False                    # ключ внутри ссылки не пропускаем
    host = (sp.hostname or '').strip().strip('[]').rstrip('.').lower()
    if not host or _internal_host(host):
        return False
    if host == 'localhost' or host.endswith('.localhost'):
        return False
    if host.endswith('.local') or host.endswith('.internal') or host.endswith('.lan'):
        return False
    for d in PERENOS_OWN:
        if host == d or host.endswith('.' + d):
            return False                # наши же службы: иначе поход вернётся к нам
    try:
        ipaddress.ip_address(host)
        return True                     # числовой наружный адрес
    except ValueError:
        pass
    if '.' not in host:
        return False                    # имя без точки — почти всегда внутреннее
    return _perenos_dns_ok(host)


def _perenos_token():
    """Слово-ключ передатчика. Заводим сами при первом обращении: так выкладка
       обходится без правки файлов на сервере руками."""
    try:
        with open(PERENOS_TOKEN_FILE, 'r', encoding='utf-8') as fh:
            got = fh.read().strip()
        if got:
            return got
    except Exception:
        pass
    fresh = secrets.token_urlsafe(24)
    try:
        fd = os.open(PERENOS_TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as fh:
            fh.write(fresh + '\n')
    except Exception as e:
        _log('слово-ключ передатчика не сохранить:', type(e).__name__, str(e)[:60])
    return fresh


def _perenos_key_ok(srv):
    """Через передатчик ходит только наша страница: слово-ключ она берёт у
       службы, а снаружи взять его неоткуда. Сравниваем байты, а не знаки:
       слово с чужими знаками иначе вызвало бы срыв, а не отказ."""
    want = _perenos_token()
    got = (srv.headers.get('X-Tb-Perenos') or '').strip()
    if not want or not got:
        return False
    try:
        return hmac.compare_digest(got.encode('utf-8'), want.encode('utf-8'))
    except Exception:
        return False


def _perenos_rate_ok(who):
    """Мягкий предел: одна страница не должна забивать выход в интернет."""
    now = time.time()
    with PERENOS_LOCK:
        q = PERENOS_HITS.setdefault(who, [])
        while q and now - q[0] > 60:
            q.pop(0)
        if len(q) >= PERENOS_PER_MIN:
            return False
        q.append(now)
        if len(PERENOS_HITS) > 100:
            for k in [k for k in PERENOS_HITS if not PERENOS_HITS[k]]:
                PERENOS_HITS.pop(k, None)
    return True


class _PerenosJump(urllib.request.HTTPRedirectHandler):
    """Переход по перенаправлению — только на разрешённый адрес: без этого
       правило обходится одной ссылкой на себя же."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not _perenos_url_ok(newurl):
            raise ValueError('переход на недопустимый адрес: ' + str(newurl)[:80])
        return urllib.request.HTTPRedirectHandler.redirect_request(
            self, req, fp, code, msg, headers, newurl)


_PERENOS_OPENER = urllib.request.build_opener(_PerenosJump)


def _perenos_ask(req):
    """Один поход на чужой адрес. Отдаём ответ как есть: код, заголовки, тело.
       Ничего своего (наши ключи, печеньки, пометки) к чужому сайту не
       прикладываем — только то, что дал человек."""
    url = str(req.get('url') or '').strip()
    if not _perenos_url_ok(url):
        raise ValueError('этот адрес не пропускаем: внутренние и наши узлы закрыты')
    method = str(req.get('method') or 'GET').strip().upper()
    if method not in ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'):
        raise ValueError('такой способ не поддерживаем: ' + method[:12])
    body = b''
    if req.get('body_b64'):
        try:
            body = base64.b64decode(str(req['body_b64']))
        except Exception:
            raise ValueError('тело не разобрать')
    elif isinstance(req.get('body'), str):
        body = req['body'].encode('utf-8')
    if len(body) > PERENOS_IN_MAX:
        raise ValueError('тело больше допустимого')
    try:
        wait = float(req.get('timeout') or PERENOS_TIMEOUT)
    except Exception:
        wait = float(PERENOS_TIMEOUT)
    wait = max(1.0, min(float(PERENOS_TIMEOUT_MAX), wait))
    send = {}
    for k, v in (req.get('headers') or {}).items():
        k = str(k).strip()
        if not k or '\n' in k or '\r' in k:
            continue
        if k.lower() in ('host', 'content-length', 'connection', 'accept-encoding'):
            continue                    # эти собираем сами
        send[k] = str(v)[:4000]
    if body and not any(k.lower() == 'content-type' for k in send):
        send['Content-Type'] = 'application/x-www-form-urlencoded'
    send.setdefault('Accept', '*/*')
    send['Accept-Encoding'] = 'identity'    # сжатие не нужно: качаем как есть
    ask = urllib.request.Request(url, data=body if method not in ('GET', 'HEAD') else None,
                                 headers=send, method=method)
    t0 = time.time()
    try:
        conn = _PERENOS_OPENER.open(ask, timeout=wait)
    except urllib.error.HTTPError as e:
        conn = e                        # отказ чужого сайта — тоже ответ
    try:
        code = int(getattr(conn, 'status', None) or getattr(conn, 'code', 0) or 0)
        reason = str(getattr(conn, 'reason', '') or '')
        final = str(getattr(conn, 'url', url) or url)
        head = list(conn.headers.items())
        raw = conn.read(PERENOS_OUT_MAX + 1)
    finally:
        try:
            conn.close()
        except Exception:
            pass
    cut = len(raw) > PERENOS_OUT_MAX
    if cut:
        raw = raw[:PERENOS_OUT_MAX]
    enc = ''
    ctype = ''
    for k, v in head:
        low = k.lower()
        if low == 'content-encoding':
            enc = v.lower()
        elif low == 'content-type':
            ctype = v
    if 'gzip' in enc:
        try:
            raw = zlib.decompress(raw, 16 + zlib.MAX_WBITS)
        except Exception:
            pass
    ctype = ctype.split(';')[0].strip().lower()
    texty = (ctype.startswith('text/') or ctype.endswith('+json') or ctype in (
        'application/json', 'application/xml', 'application/javascript',
        'application/x-www-form-urlencoded'))
    out = {
        'ok': True,
        'status': code,
        'status_text': reason,
        'final_url': final,
        'headers': dict((k, v) for k, v in head[:60]),
        'ms': int((time.time() - t0) * 1000),
        'size': len(raw),
        'cut': cut,
    }
    if texty:
        out['body'] = raw.decode('utf-8', 'replace')
    else:
        out['body_b64'] = base64.b64encode(raw).decode('ascii')
    _log('передатчик:', method, url[:120], '→', code, len(raw), 'байт за', out['ms'], 'мс')
    return out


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


def _safe_ext(url):
    """Расширение для копии: только буквы/цифры, до 8 знаков. Всё прочее
    (слэши, точки, пустота) заменяем безопасным .bin — иначе из пути адреса
    можно вылезти за каталог копий."""
    ext = os.path.splitext(urllib.parse.urlsplit(url).path)[1].lower().lstrip('.')
    return ('.' + ext) if ext.isalnum() and len(ext) <= 8 else '.bin'


def cache_path(url, cookie):
    """Путь копии строго внутри каталога копий: имя — только хэш плюс
    проверенное расширение; итог сверяем через realpath и, если он оказался
    вне каталога, возвращаем безопасный путь внутри него."""
    key = hashlib.sha1((url + '|' + cookie).encode('utf-8')).hexdigest()
    name = key + _safe_ext(url)
    base = os.path.realpath(CACHE)
    full = os.path.realpath(os.path.join(base, name))
    if os.path.dirname(full) != base:   # вылезли за каталог копий — возвращаем внутрь
        full = os.path.realpath(os.path.join(base, key + '.bin'))
    return full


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
    if not want or not got:
        return False
    # Сравниваем байты: слово с чужими знаками иначе вызвало бы срыв, а не отказ.
    try:
        return hmac.compare_digest(got.encode('utf-8'), want.encode('utf-8'))
    except Exception:
        return False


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


def _parallel_limit():
    """Ограничить число одновременных range-запросов.

    Один preview создаёт отдельное HTTPS-соединение на каждый кусок; восемь
    одновременных запросов на каждый из нескольких preview быстро упираются в
    лимиты Nginx и DNS. Значение можно временно поднять на сервере, но не выше
    восьми и не ниже одного.
    """
    try:
        value = int(os.environ.get('TB_PREVIEW_PARALLEL', '4'))
    except (TypeError, ValueError):
        value = 4
    return max(1, min(8, value))


DL_AT_ONCE = _parallel_limit()
PARALLEL_PARTS = DL_AT_ONCE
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
    parts = max(1, min(PARALLEL_PARTS, (left + CHUNK - 1) // CHUNK if left > 0 else 1))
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
    """Одна запись архива: читаем только её кусок.

    Оглавление берём тем же разбором, что и перечень записей на экране.
    Раньше здесь стоял свой, урезанный разбор хвоста, и у архивов, где имена
    записаны не в utf-8 (обычное дело для архивов, сделанных на Windows),
    имена у него выходили другими — запись «не находилась», и её приходилось
    брать только вместе со всем архивом. Один разбор на всё — и имена
    совпадают, а заодно сами собой решаются zip64 и большие оглавления."""
    _kind, _total, items, _unp = archive_index(u, cookie, name)
    it = None
    for x in items:
        if x['name'] == name:
            it = x
            break
    if it is None:
        # Последняя попытка: сверяем по последней части имени в архиве —
        # папку внутри архива разные упаковщики пишут по-разному.
        base = str(name).rsplit('/', 1)[-1]
        for x in items:
            if str(x['name']).rsplit('/', 1)[-1] == base:
                it = x
                break
    if it is None:
        raise ValueError('запись не найдена')
    need = it['csize'] or it['size'] or 0
    if need <= 0 or it['method'] not in (0, 8):
        raise ValueError('запись не читается по частям')
    head, _t2, _s2 = _range(u, cookie, it['off'], it['off'] + 29)
    if len(head) < 30 or head[:4] != b'PK\x03\x04':
        raise ValueError('заголовок записи не прочитан')
    nlen = int.from_bytes(head[26:28], 'little')
    elen = int.from_bytes(head[28:30], 'little')
    start = it['off'] + 30 + nlen + elen
    raw, _t3, _s3 = _range(u, cookie, start, start + need - 1)
    if len(raw) < need:
        raise ValueError('байты записи прочитались не целиком')
    if it['method'] == 8:
        raw = zlib.decompress(raw, -15)
    return raw


# ---------- оглавление любой упаковки по кускам ----------
# zip, zip64, rar4/5 и 7z разбираем одним общим слоем: он читает куски файла
# у службы и только по ним собирает перечень записей. Сам архив при этом не
# качается — за это и держится лёгкий путь показа.

def _tail_reader(u, cookie):
    """Чтение файла кусками у службы — для общего разбора упаковок."""
    def fetch(first, last):
        body, total, _st = _range(u, cookie, first, last)
        return body, total
    return tbtail.Reader(fetch, 0)


def _bytes_reader(data):
    """Тот же слой поверх уже приехавших байт (когда архив всё же скачали)."""
    size = len(data or b'')

    def fetch(first, last):
        first = max(0, int(first))
        last = min(int(last), size - 1)
        if last < first:
            return b'', size
        return data[first:last + 1], size

    return tbtail.Reader(fetch, size)


def archive_index(u, cookie, name='', data=None):
    """Что за упаковка и что в ней. Возвращает (вид, размер, записи,
       распакованный размер). data — уже приехавшие байты; иначе читаем кусками."""
    rd = _bytes_reader(data) if data is not None else _tail_reader(u, cookie)
    kind, (total, items, unpacked) = tbtail.idx_archive(rd, name)
    return kind, total, items, unpacked


# ---------- «посмотреть со скачиванием» с настоящим ходом ----------
# Когда по кускам упаковку разобрать не удалось, архив целиком качается
# только по явной просьбе человека — и при этом видно, сколько уже
# получено. Задание живёт в памяти службы: страница заводит его и время
# от времени спрашивает «как дела».
UNPACK = {}                   # id -> {состояние, получено, всего, записи, …}
UNPACK_LOCK = threading.Lock()
UNPACK_KEEP = 3600            # сколько держим готовое задание
UNPACK_MAX = 8                # сколько заданий ведём разом


def _unpack_prune():
    now = time.time()
    for k in list(UNPACK.keys()):
        if now - float(UNPACK[k].get('at') or now) > UNPACK_KEEP:
            UNPACK.pop(k, None)


def _stream_pull(url, cookie, sink, prog, depth=0):
    """Скачивание архива целиком с отчётом о ходе: читаем кусками и после
       каждого куска обновляем «получено». Переходы разбираем сами — как и
       везде, адрес перехода проверяем, чтобы не уйти на посторонний узел."""
    import http.client, ssl
    sp = urllib.parse.urlsplit(url)
    host = sp.hostname or ''
    path_q = (sp.path or '/') + (('?' + sp.query) if sp.query else '')
    conn = http.client.HTTPSConnection(host, timeout=180, context=ssl.create_default_context())
    try:
        h = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.terabox.com/', 'Accept': '*/*'}
        if cookie:
            h['Cookie'] = cookie
        conn.request('GET', path_q or '/', headers=h)
        r = conn.getresponse()
        if r.status in (301, 302, 303, 307, 308) and depth < 3:
            loc = r.getheader('Location') or ''
            try:
                r.read(65536)
            except Exception:
                pass
            if loc:
                nxt = urllib.parse.urljoin(url, loc)
                if not allowed(nxt):
                    raise ValueError('переход на посторонний адрес')
                return _stream_pull(nxt, cookie, sink, prog, depth + 1)
            raise ValueError('переход без адреса')
        if r.status >= 400:
            raise ValueError('служба ответила %d' % r.status)
        try:
            cl = int(r.getheader('Content-Length') or 0)
        except Exception:
            cl = 0
        if cl:
            prog['total'] = cl
        got = 0
        while True:
            chunk = r.read(262144)
            if not chunk:
                break
            sink.write(chunk)
            got += len(chunk)
            prog['got'] = got
            if got > MAXBYTES:
                raise ValueError('файл слишком большой')
        return got
    finally:
        try:
            conn.close()
        except Exception:
            pass


def _unpack_run(jid, u, cookie, name):
    """Задание: скачать архив целиком с ходом и собрать его перечень."""
    def put(**kw):
        with UNPACK_LOCK:
            j = UNPACK.get(jid)
            if j is not None:
                j.update(kw)
                j['at'] = time.time()
    put(state='идёт')
    tmp = os.path.join(CACHE, 'unpack-' + jid + '.part')
    try:
        os.makedirs(CACHE, exist_ok=True)
        with open(tmp, 'wb') as fh:
            _stream_pull(u, cookie, fh, UNPACK.get(jid) or {})
        data = open(tmp, 'rb').read()
        put(got=len(data), total=(UNPACK.get(jid) or {}).get('total') or len(data))
        items = []
        packer = ''
        total = len(data)
        unpacked = 0
        if tbtail is not None:
            try:
                packer, total, items, unpacked = archive_index(u, cookie, name, data=data)
            except Exception:
                items = []
        if not items:
            try:
                if is_zip(data):
                    e2, t2 = entries_of(data)
                    items = e2
                    total = len(data)
                    unpacked = t2
                    packer = 'zip'
            except Exception:
                items = []
        if items:
            _log('архив скачан целиком:', name[:40], 'записей', len(items), 'байт', len(data))
            put(state='готов', entries=items, size=total, unpacked=unpacked, packer=packer)
        else:
            put(state='ошибка', error='перечень архива не собрался')
    except Exception as e:
        _log('скачивание архива не вышло:', name[:40], type(e).__name__, str(e)[:80])
        put(state='ошибка', error=type(e).__name__)
    finally:
        try:
            os.remove(tmp)
        except Exception:
            pass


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


# Имена в упаковках бывают не в UTF-8: старые и чужие сборки пишут их в cp866
# (DOS), cp1251 или koi8-r. Пробуем по очереди и берём то, что читается без
# «мусорных» знаков — иначе в перечне видны одни квадратики.
def dec_name(raw):
    """Имя записи архива человеческим текстом."""
    raw = bytes(raw or b'')
    if not raw:
        return ''
    best, best_bad = '', None
    for enc in ('utf-8', 'cp866', 'cp1251', 'koi8-r'):
        try:
            t = raw.decode(enc)
        except Exception:
            continue
        bad = t.count('\ufffd') + sum(1 for ch in t if ord(ch) < 32 and ch not in '\t')
        if best_bad is None or bad < best_bad:
            best, best_bad = t, bad
        if not bad:
            break
    return best or raw.decode('utf-8', 'replace')


def tar_header_ok(blk):
    """Заголовок tar проверяем по контрольной сумме. Без неё перечнем
       становится случайный набор байт — так выглядит файл, который только
       назван .tar, а внутри сжатие или что-то вовсе иное."""
    if len(blk) < 512:
        return False
    try:
        want = int((blk[148:156].split(b'\x00')[0].strip() or b'0'), 8)
    except Exception:
        return False
    got = 0
    for i in range(512):
        got += 32 if 148 <= i < 156 else blk[i]
    return want == got


def _tar_items(buf, base=0, gz=False, strict=False):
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
        if strict and i == 0 and not tar_header_ok(blk):
            # Это не tar: из таких байт вышел бы мусорный перечень.
            return [], -1, True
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
        name = dec_name(nm)
        if pend:
            name = dec_name(pend)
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
            its, used, ended = _tar_items(win, pos, False, strict=(pos == 0))
            items += its
            if used < 0:
                break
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
        its, used, ended = _tar_items(data, 0, True, strict=True)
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


def tar_gz_hint(u, cookie, by_name):
    """Сжат ли этот tar — решаем по самим байтам, а не по имени файла: файл
       с именем .tar нередко оказывается сжатым (и наоборот). Пока решение
       бралось из имени, разбор по имени не находил ни одной записи, и
       скачивание одной записи отвечало «запись не нашлась». Если байты
       прочитать не удалось, остаётся подсказка из имени."""
    try:
        head, _ = read_span(u, cookie, 0, 512)
    except Exception:
        return by_name
    if head[:2] == b'\x1f\x8b':
        return True                 # внутри gzip
    if head[:4] == b'\xfd7zXZ' or head[:3] == b'BZh':
        return False                # внутри xz или bzip2
    if tar_header_ok(head):
        return False                # внутри обычный, не сжатый tar
    return by_name


def entry_bytes(data, entry):
    """Запись из уже скачанного архива: сперва как из zip, потом как из tar —
       хоть обычного, хоть сжатого (gzip, bzip2, xz). Возвращаем байты записи
       или None, если её в архиве нет."""
    try:
        return zipfile.ZipFile(io.BytesIO(data)).read(entry)
    except Exception:
        pass
    try:
        import tarfile
        with tarfile.open(fileobj=io.BytesIO(data)) as tf:
            for nm in (entry, './' + entry, entry.replace('/', '\\')):
                try:
                    fh = tf.extractfile(nm)
                except Exception:
                    fh = None
                if fh is not None:
                    return fh.read()
    except Exception:
        pass
    return None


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


# ---------------------------------------------------------------------------
# Приём ответа ИИ-агента на сервере (шаг 2 плана).
# Ответ ведёт фоновая задача: читает растущий файл ответа ТОЛЬКО новыми
# байтами, копит текст, файлы и признаки окончания, переживает перезапуск
# службы и закрытую вкладку. Страница лишь спрашивает «что нового».
# ---------------------------------------------------------------------------

def _jobs_load():
    try:
        with open(JOBS_FILE, encoding='utf-8') as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def _jobs_prune(d):
    now = time.time()
    for k in list(d.keys()):
        j = d.get(k) or {}
        if j.get('state') != 'идёт' and now - float(j.get('at_end') or j.get('since') or now) > JOB_KEEP:
            d.pop(k, None)
    return d


def _jobs_save(d):
    try:
        os.makedirs(os.path.dirname(JOBS_FILE), exist_ok=True)
        tmp = JOBS_FILE + '.part'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(_jobs_prune(d), f, ensure_ascii=False, separators=(',', ':'))
        os.replace(tmp, JOBS_FILE)
        os.chmod(JOBS_FILE, 0o600)
    except Exception:
        pass


# ---------- память о беседах ----------
# Убранные и возвращённые беседы, а также корзина должны быть видны в любом
# браузере. Поэтому они лежат у нас на машине, а браузер держит лишь копию
# для быстрого показа. У каждой беседы две отметки времени: когда её вписали
# (at) и когда убрали (off). Чья отметка свежее — та и верна, поэтому браузеры
# не спорят между собой, а дополняют друг друга.


def _chats_load():
    try:
        with open(CHATS_FILE, encoding='utf-8') as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def _chats_save(d):
    try:
        os.makedirs(os.path.dirname(CHATS_FILE), exist_ok=True)
        tmp = CHATS_FILE + '.part'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(d, f, ensure_ascii=False, separators=(',', ':'))
        os.replace(tmp, CHATS_FILE)
        os.chmod(CHATS_FILE, 0o600)
    except Exception:
        pass


def _chats_default_acc():
    """Аккаунт по умолчанию: тот же, что берут прочие запросы, если страница
    своего ещё не выбрала. Иначе одна и та же беседа попала бы в разные наборы
    у двух браузеров и не нашлась бы из одного в другом."""
    try:
        with open('/etc/nginx/tb-accounts.json', encoding='utf-8') as fh:
            d = json.load(fh)
        return str((d or {}).get('active') or '')
    except Exception:
        return ''


def _chats_acc(srv, d=None):
    """Чей это набор. Номер берём из самого запроса: веб-сервер подменяет
    печеньки хранилища своими и до службы номер аккаунта из них не доходит.
    Порядок: явный номер в адресе или теле, затем служебный заголовок, затем
    печенька, а если ничего нет — аккаунт по умолчанию."""
    pick = ''
    try:
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(srv.path).query)
        pick = (q.get('acc') or [''])[0]
    except Exception:
        pick = ''
    if not pick and isinstance(d, dict):
        pick = str(d.get('acc') or '')
    if not pick:
        pick = str(srv.headers.get('X-Tb-Account') or '')
    if not pick:
        pick = _pick_of(srv.headers.get('Cookie')) or ''
    if not pick:
        pick = _chats_default_acc()
    pick = re.sub(r'[^0-9A-Za-z_.-]', '', pick)[:32]
    return pick or 'main'


def _chats_merge(base, add):
    """Складываем две записи: по каждому полю берём более свежую отметку.
    Стало быть, удаление и возврат не спорят, а идут по времени."""
    out = {'gone': {}, 'back': {}, 'saved': {}, 'trash': {}}
    for src in (base or {}, add or {}):
        src = src if isinstance(src, dict) else {}
        for sec in ('gone', 'back'):
            for k, v in (src.get(sec) or {}).items():
                k = str(k)
                t = float(v or 0)
                if k and t > float(out[sec].get(k) or 0):
                    out[sec][k] = t
        for sec in ('saved', 'trash'):
            for k, v in (src.get(sec) or {}).items():
                k = str(k)
                if not k:
                    continue
                v = v if isinstance(v, dict) else {}
                cur = out[sec].get(k) or {'title': 'Беседа', 'at': 0, 'off': 0}
                at = float(v.get('at') or 0)
                title = str(v.get('title') or cur.get('title') or 'Беседа')[:200]
                if at < float(cur.get('at') or 0):
                    title = str(cur.get('title') or title)[:200]
                out[sec][k] = {'title': title,
                               'at': max(at, float(cur.get('at') or 0)),
                               'off': max(float(v.get('off') or 0), float(cur.get('off') or 0))}
    return out


def _chats_prune(st):
    """Памятки об удалении и возврате нужны, пока беседа может всплыть вновь;
    через полгода они уже ни к чему. Корзина и свой список хранятся иначе —
    корзина у нас бессрочная, её по времени не чистим."""
    now = time.time()
    keep = 180 * 24 * 3600
    for sec in ('gone', 'back'):
        d = st.get(sec) or {}
        for k in list(d.keys()):
            if now - float(d.get(k) or 0) > keep:
                d.pop(k, None)
        keys = sorted(d.keys(), key=lambda k: float(d.get(k) or 0), reverse=True)
        for k in keys[2000:]:
            d.pop(k, None)
    for sec in ('saved', 'trash'):
        d = st.get(sec) or {}
        keys = sorted(d.keys(), key=lambda k: float((d.get(k) or {}).get('at') or 0), reverse=True)
        for k in keys[4000:]:
            d.pop(k, None)
    return st


def _chats_slim(all_):
    """Держим заодно небольшое число наборов — на случай многих аккаунтов."""
    if len(all_) <= 20:
        return all_

    def when(a):
        st = all_.get(a) or {}
        t = 0.0
        for sec in ('gone', 'back'):
            for v in (st.get(sec) or {}).values():
                t = max(t, float(v or 0))
        for sec in ('saved', 'trash'):
            for v in (st.get(sec) or {}).values():
                v = v if isinstance(v, dict) else {}
                t = max(t, float(v.get('at') or 0), float(v.get('off') or 0))
        return t

    order = sorted(all_.keys(), key=when, reverse=True)
    return {a: all_[a] for a in order[:20]}


def _job_public(job):
    """Что отдаём странице: накопленный ответ, файлы, состояние и размер."""
    return {'ok': True, 'acc': job.get('acc'), 'chat': job.get('chat'),
            'answer': job.get('answer'), 'state': job.get('state'),
            'text': job.get('text') or '', 'think': job.get('think') or '',
            'files': job.get('files') or [], 'bytes': job.get('off') or 0,
            'since': int(job.get('since') or 0),
            'answer_time': int(job.get('answer_time') or 0)}


def _loads(line):
    try:
        return json.loads(line.decode('utf-8', 'replace'))
    except Exception:
        return None


def _payload_of(obj):
    """Разбор обёртки строки -> событие (так же, как читает страница)."""
    if not isinstance(obj, dict):
        return obj
    if obj.get('event_type'):
        return obj
    if isinstance(obj.get('result'), str):
        try:
            return json.loads(obj['result'])
        except Exception:
            return None
    if isinstance(obj.get('data'), dict) and obj['data'].get('result') is not None:
        return obj['data']['result']
    return obj


def _is_end_mark(p):
    """Завершающая отметка ответа — та же примета, что и у страницы:
       у события стоит object «response» И состояние «completed». Без состояния
       отметкой не считаем (иначе раннее событие обрывало бы ответ на полуслове).
       Внутри обёртки отметка может лежать в поле data."""
    if isinstance(p, str):
        return p == 'response'
    if not isinstance(p, dict):
        return False
    box = p if p.get('object') == 'response' else (p.get('data') if isinstance(p.get('data'), dict) else None)
    if not box or box.get('object') != 'response':
        return False
    return str(box.get('status') or '') == 'completed'


def _job_event(job, line):
    """Одно событие: текст по id (delta — дописать, иначе взять более длинный),
       готовые файлы и завершающая отметка «ответ готов»."""
    p = _payload_of(_loads(line))
    if p is None:
        return
    if _is_end_mark(p):
        job['ready'] = True
        return
    if not isinstance(p, dict):
        return
    t = str(p.get('type') or p.get('event_type') or '')
    if t == 'text':
        if p.get('object') == 'message':
            oid = p.get('id') or p.get('msg_id')
        else:
            oid = p.get('msg_id') or p.get('id')
        oid = str(oid or 'text')
        txt = str(p.get('text') or '')
        parts = job.setdefault('parts', {})
        if p.get('delta') is True:
            parts[oid] = (parts.get(oid) or '') + txt
        elif len(txt) > len(parts.get(oid) or ''):
            parts[oid] = txt
        job['text'] = ''.join(parts.values())[-MAXTEXT:]
    elif t == 'file' and str(p.get('status') or 'completed') == 'completed':
        fid = str(p.get('id') or p.get('msg_id') or '')
        nm = str(p.get('name') or p.get('file_name') or '')
        uu = str(p.get('url') or '')
        if fid or nm or uu:
            job.setdefault('files', []).append({'id': fid, 'name': nm, 'url': uu})


def _job_ingest(key, job, body):
    """Разбор только целых строк; недобранную держим в памяти. Смещение считаем
       по последней целой строке — недописанное событие не теряется."""
    io = JOB_IO.setdefault(key, {'tail': b'', 'want': JOB_STEP})
    buf = io['tail'] + body
    last = buf.rfind(b'\n')
    if last < 0:
        io['tail'] = buf
        io['want'] = min(JOB_MAX, io['want'] * 2)
        return 0
    good, io['tail'] = buf[:last + 1], buf[last + 1:]
    io['want'] = JOB_STEP
    for line in good.split(b'\n'):
        if line.strip():
            _job_event(job, line)
    return len(good)


def _job_decide(job):
    """(а) завершающая отметка -> готов; (б) есть время окончания без отметки ->
       оборван, а при метке отмены, равной 2, — отменён; (в) времени нет -> идёт."""
    if job.get('ready'):
        return 'готов'
    if job.get('answer_time'):
        return 'отменён' if int(job.get('cancel') or 0) == 2 else 'оборван'
    return ''


def _looks_expired(err):
    s = str(err)
    return ('401' in s) or ('403' in s) or ('нужно обновить доступ' in s)


def _job_history(key):
    """Из истории беседы за одно чтение: свежий адрес файла ответа, время
       окончания и метка отмены. Это внешние данные — смещение файла ответа
       они не трогают."""
    with JOBS_LOCK:
        job = _jobs_load().get(key) or {}
        hist, acc, want = job.get('hist') or '', job.get('acc') or '', str(job.get('answer') or '')
    if not hist:
        return
    try:
        head, _t = read_span(hist, _acct_cookie(acc), 0, 512 * 1024)
    except Exception:
        return
    new_url, at, cancel = '', 0, None
    for line in head.split(b'\n'):
        if not line.strip():
            continue
        p = _payload_of(_loads(line))
        if not isinstance(p, dict):
            continue
        mid = str(p.get('id') or p.get('msg_id') or '')
        if want and mid and mid != want:
            continue
        for m in re.finditer(r'https?://[^\s"\'<>]+', json.dumps(p, ensure_ascii=False)):
            if allowed(m.group(0)):
                new_url = m.group(0)
        if p.get('answer_time'):
            try:
                at = int(p['answer_time'])
            except Exception:
                at = 1
        if p.get('is_canceled') is not None:
            try:
                cancel = int(p['is_canceled'])
            except Exception:
                pass
    with JOBS_LOCK:
        d = _jobs_load()
        j = d.get(key)
        if not j or j.get('state') != 'идёт':
            return
        if new_url and new_url != j.get('url'):
            j['url'] = new_url
        if at and int(j.get('answer_time') or 0) != at:
            j['answer_time'] = at
        if cancel is not None and int(j.get('cancel') or 0) != cancel:
            j['cancel'] = cancel
        _jobs_save(d)


def _job_finish(key, state):
    with JOBS_LOCK:
        d = _jobs_load()
        job = d.get(key)
        if job:
            job['state'] = state
            job['at_end'] = time.time()
            _jobs_save(d)
    _log('задание', key, 'итог:', state)


def _job_worker(key):
    """Ведёт одно задание: читает файл ответа ТОЛЬКО новыми байтами, копит
       текст, файлы и признаки окончания; замедляется без роста и честно
       заканчивает при молчании службы, окончании ответа или истёкшем доступе."""
    wait = JOB_POLL_MIN
    while True:
        with JOBS_LOCK:
            job = _jobs_load().get(key)
            if not job or job.get('state') != 'идёт':
                return
            acc = job.get('acc') or ''
        _job_history(key)                    # свежий адрес, время окончания, отмена
        with JOBS_LOCK:
            job = _jobs_load().get(key)
            io = JOB_IO.setdefault(key, {'tail': b'', 'want': JOB_STEP})
            if not job or job.get('state') != 'идёт':
                return
            url = job.get('url') or ''
            off = int(job.get('off') or 0) + len(io['tail'])
            want = io['want']
        body = b''
        if url:
            try:
                body, _total = read_span(url, _acct_cookie(acc), off, want)
            except Exception as e:
                if _looks_expired(e):
                    _job_finish(key, 'нужно обновить доступ')
                    return
                body = b''
        now = time.time()
        with JOBS_LOCK:
            store = _jobs_load()
            job = store.get(key)
            if not job or job.get('state') != 'идёт':
                return
            if body:
                job['off'] = int(job.get('off') or 0) + _job_ingest(key, job, body)
                job['seen'] = now
                wait = JOB_POLL_MIN
            else:
                wait = min(JOB_POLL_MAX, wait + 1)
            st = _job_decide(job)
            if st:
                job['state'] = st
                job['at_end'] = now
            idle = now - float(job.get('seen') or now)
            _jobs_save(store)
            if st:
                _log('задание', key, 'итог:', st)
                return
        if idle > JOB_SILENT:
            _job_finish(key, 'ответ не пришёл')
            return
        time.sleep(wait)


def _job_spawn(key):
    with JOBS_LOCK:
        if key in JOBS_RUNNING:
            return
        JOBS_RUNNING.add(key)

    def run():
        try:
            _job_worker(key)
        finally:
            with JOBS_LOCK:
                JOBS_RUNNING.discard(key)

    threading.Thread(target=run, daemon=True).start()


def _jobs_resume():
    """После перезапуска поднимаем незаконченные задания — они пережили и
       перезапуск службы, и закрытую вкладку."""
    for key, job in _jobs_load().items():
        if job.get('state') == 'идёт':
            _job_spawn(key)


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

    def _from_here(self):
        """Служба слушает только свою машину, а наружу её выводит веб-сервер.
           Значит, любая просьба приходит от него — извне сюда не постучать."""
        try:
            return self.client_address[0] in ('127.0.0.1', '::1', 'localhost')
        except Exception:
            return False

    def _perenos_key(self):
        """Слово-ключ передатчика для нашей же страницы."""
        if not self._from_here():
            return self.js({'ok': False, 'error': 'только с самой машины'}, 403)
        return self.js({'ok': True, 'key': _perenos_token()})

    def _perenos(self, d):
        """Поход на чужой адрес по просьбе страницы: браузер сам прочитать
           чужой ответ не может, а служба может."""
        if not self._from_here():
            return self.js({'ok': False, 'error': 'только с самой машины'}, 403)
        if not _perenos_key_ok(self):
            return self.js({'ok': False, 'error': 'передатчик: нет доступа'}, 403)
        who = self.client_address[0] if self.client_address else '?'
        if not _perenos_rate_ok(who):
            return self.js({'ok': False, 'error': 'слишком много просьб — подождите минуту'}, 429)
        try:
            out = _perenos_ask(d if isinstance(d, dict) else {})
        except ValueError as e:
            return self.js({'ok': False, 'error': str(e)}, 400)
        except Exception as e:
            _log('передатчик не смог:', type(e).__name__, str(e)[:120])
            return self.js({'ok': False, 'error': 'не дошло: ' + type(e).__name__ + ' — ' + str(e)[:120]}, 502)
        return self.js(out)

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

    def _local_ok(self):
        try:
            return self.client_address[0] in ('127.0.0.1', '::1', 'localhost')
        except Exception:
            return False

    def _job_start(self, d):
        """Завести (или продолжить) задание по паре «аккаунт:беседа». Задание
           ведёт наш сервер, а не вкладка: файл ответа читается только новыми
           байтами и переживает перезапуск и закрытую страницу."""
        if not self._local_ok():
            return self.js({'ok': False, 'error': 'только с самой машины'}, 403)
        acc = (self.headers.get('X-Tb-Account') or '').strip()[:32]
        chat = str(d.get('chat') or '').strip()[:64]
        if not acc or acc == '-' or not chat:
            return self.js({'ok': False, 'error': 'нет аккаунта или беседы'}, 400)
        url = str(d.get('url') or '').strip()
        if url and not allowed(url):
            return self.js({'ok': False, 'error': 'адрес ответа не от службы'}, 400)
        key, now = acc + ':' + chat, time.time()
        with JOBS_LOCK:
            store = _jobs_load()
            job = store.get(key)
            if job and job.get('state') == 'идёт':
                if url:
                    job['url'] = url
                if d.get('hist'):
                    job['hist'] = str(d['hist'])
                if d.get('answer'):
                    job['answer'] = str(d['answer'])
                job['seen'] = now
            else:
                job = {'acc': acc, 'chat': chat, 'answer': str(d.get('answer') or ''),
                       'state': 'идёт', 'url': url, 'hist': str(d.get('hist') or ''),
                       'off': 0, 'parts': {}, 'text': '', 'think': '', 'files': [],
                       'ready': False, 'answer_time': 0, 'cancel': 0,
                       'since': now, 'seen': now, 'at_end': 0}
            store[key] = job
            _jobs_save(store)
            pub = _job_public(job)
        _log('задание заведено:', key, 'адрес', bool(url))
        _job_spawn(key)
        return self.js(pub)

    def _job_state(self, d):
        """Что нового в задании этой беседы: текст, ход, файлы и итог."""
        if not self._local_ok():
            return self.js({'ok': False, 'error': 'только с самой машины'}, 403)
        d = d if isinstance(d, dict) else {}
        acc = (self.headers.get('X-Tb-Account') or '').strip()[:32]
        chat = str(d.get('chat') or '').strip()[:64]
        if not acc or acc == '-' or not chat:
            return self.js({'ok': False, 'error': 'нет аккаунта или беседы'}, 400)
        with JOBS_LOCK:
            job = _jobs_load().get(acc + ':' + chat)
        if not job:
            return self.js({'ok': False, 'error': 'задания нет'}, 404)
        return self.js(_job_public(job))

    def _job_stop(self, d):
        """Убрать задание: работник увидит пропажу и выйдет сам."""
        if not self._local_ok():
            return self.js({'ok': False, 'error': 'только с самой машины'}, 403)
        d = d if isinstance(d, dict) else {}
        acc = (self.headers.get('X-Tb-Account') or '').strip()[:32]
        chat = str(d.get('chat') or '').strip()[:64]
        if not acc or acc == '-' or not chat:
            return self.js({'ok': False, 'error': 'нет аккаунта или беседы'}, 400)
        key = acc + ':' + chat
        with JOBS_LOCK:
            store = _jobs_load()
            had = store.pop(key, None)
            _jobs_save(store)
            JOB_IO.pop(key, None)
        return self.js({'ok': bool(had)})

    # Снимки (значки) файлов: мелкая картинка, а запрашивается десятками на
    # каждое открытие папки. Держим копию у себя долго и разрешаем браузеру
    # держать её сутки — тогда повторные заходы в папку идут вовсе без походов
    # в хранилище, и значки перестают «отвисать».
    THUMB_TTL = 7 * 24 * 3600
    THUMB_MAX = 4 * 1024 * 1024

    def send_thumb(self, u, cookie=''):
        """Значок файла со своей машины: из копии, а если копии нет — из хранилища.

           Значок берём той же учётной записью, что и сам файл: без неё узел
           отвечает отказом, и значок молча пропадал (страница видела 404)."""
        head = {'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff'}
        miss = {'Cache-Control': 'no-store'}
        try:
            cp = os.path.join(CACHE, 'thumb-' + hashlib.sha1(u.encode('utf-8', 'replace')).hexdigest())
        except Exception:
            cp = ''
        try:
            if cp and os.path.exists(cp) and time.time() - os.path.getmtime(cp) < self.THUMB_TTL:
                with open(cp, 'rb') as fh:
                    body = fh.read(self.THUMB_MAX)
                if body:
                    return self.send(200, body, thumb_ctype(body), head)
        except Exception:
            pass
        conn = None
        try:
            conn, rq = open_upstream(u, cookie, {'Accept': 'image/*,*/*'})
            ct = (rq.headers.get('Content-Type') or '').split(';')[0].strip()
            body = rq.read(self.THUMB_MAX)
        except Exception as e:
            _log('снимок не пришёл:', type(e).__name__, str(e)[:60])
            return self.send(404, b'', 'text/plain', miss)
        finally:
            try:
                if conn:
                    conn.close()
            except Exception:
                pass
        if not body:
            return self.send(404, b'', 'text/plain', miss)
        try:
            if cp:
                with open(cp, 'wb') as fh:
                    fh.write(body)
        except Exception:
            pass
        return self.send(200, body, ct if ct.startswith('image/') else thumb_ctype(body), head)

    def stream_file(self, u, name, download=False, cookie=''):
        """Файл уходит в браузер сразу, с именем из ответа службы. Небольшие
           файлы — одним потоком; куски — только для больших.

           download — файл именно скачивают. Иначе показываем прямо в окне
           (например, страницу PDF): тогда служба отдаёт его как вложение
           только по прямой просьбе скачать, а не для любого обращения."""
        rng = self.headers.get('Range') or ''
        # Печенек браузер может и не прислать (ссылка открывается сама по себе
        # или зовёт наша служба ссылок) — тогда берём набор выбранного аккаунта.
        # Готовый набор можно передать и прямо: так ходят просьбы, где адрес
        # хранилища собираем мы сами (см. /cloud ниже).
        ck = cookie or self.headers.get('Cookie') or _cloud_cookie('') or _host_cookie()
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
                extra = {'Content-Disposition': cd_header(fname, download), 'Accept-Ranges': 'bytes',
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
        # Файл уходит получателю одним потоком: служба отдаёт байты по мере
        # прихода, не ожидая ни конца файла, ни первого крупного куска.
        # Кусками тут не выходит: при потолке скорости на аккаунт (около
        # 1,8 МБ/с) первый кусок по 4 МБ приходит лишь через десятки секунд,
        # и получатель всё это время видит пустоту. Прежняя попытка именно
        # так и делала — отсюда «долгая подготовка» перед скачиванием.
        self.send_response(r.status)
        self.send_header('Content-Type', ctype)
        if up.get('content-length'):
            self.send_header('Content-Length', up['content-length'])
        if up.get('content-range'):
            self.send_header('Content-Range', up['content-range'])
        self.send_header('Content-Disposition', cd_header(fname, download))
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
        # Обычный путь: один поток, сразу в браузер, байты идут не прерываясь.
        # Копию для повторного показа держим для файлов до 64 МБ включительно.
        keep = None
        if not rng and total and total <= CACHE_MAX:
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
                if keep is not None and len(keep) < CACHE_MAX:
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

    def _chats_get(self):
        """Память о беседах отдаём с нашей машины, а не из браузера: тогда
        убранные и возвращённые беседы видно в любом браузере."""
        acc = _chats_acc(self)
        return self.js({'ok': True, 'acc': acc, 'store': (_chats_load().get(acc) or {})})

    def _chats_post(self, d):
        """Принимаем запись из браузера, складываем её со своей и отдаём
        обратно — уже общую. Так ничья работа не теряется."""
        d = d or {}
        acc = _chats_acc(self, d)
        all_ = _chats_load()
        add = d.get('store') if isinstance(d.get('store'), dict) else {}
        st = _chats_prune(_chats_merge(all_.get(acc) or {}, add))
        all_[acc] = st
        _chats_save(_chats_slim(all_))
        return self.js({'ok': True, 'acc': acc, 'store': st})

    def do_POST(self):
        _log("запрос POST", self.path[:120])
        sp = urllib.parse.urlsplit(self.path)
        if sp.path.rstrip('/') in ("/chats", "/tbview/chats"):
            return self._chats_post(_ai_body(self))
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
        if sp.path.rstrip('/') in ("/perenos", "/tbview/perenos"):
            return self._perenos(_ai_body(self))
        if sp.path.rstrip('/') in ("/job/start", "/tbjob/start"):
            return self._job_start(_ai_body(self))
        if sp.path.rstrip('/') in ("/job/stop", "/tbjob/stop"):
            return self._job_stop(_ai_body(self))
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

    def _unpack_start(self, q):
        """Человек сам попросил скачать архив целиком — заводим задание с ходом."""
        try:
            u = decode((q.get('u') or [''])[0])
        except Exception:
            return self.js({'ok': False, 'error': 'плохая ссылка'}, 400)
        if not allowed(u):
            return self.js({'ok': False, 'error': 'ссылка не из службы'}, 403)
        name = (q.get('name') or [''])[0]
        _cookie = _cloud_cookie(self.headers.get('Cookie')) or _host_cookie()
        with UNPACK_LOCK:
            _unpack_prune()
            if len([1 for j in UNPACK.values() if j.get('state') == 'идёт']) >= UNPACK_MAX:
                return self.js({'ok': False, 'error': 'слишком много заданий разом'}, 429)
            jid = hashlib.sha1((u + '|' + str(time.time())).encode('utf-8')).hexdigest()[:16]
            UNPACK[jid] = {'state': 'идёт', 'got': 0, 'total': 0, 'entries': [],
                           'size': 0, 'unpacked': 0, 'packer': '', 'error': '', 'at': time.time()}
        th = threading.Thread(target=_unpack_run, args=(jid, u, _cookie, name))
        th.daemon = True
        th.start()
        _log('задание на скачивание архива заведено:', name[:40], jid)
        return self.js({'ok': True, 'id': jid, 'state': 'идёт', 'got': 0, 'total': 0})

    def _unpack_state(self, q):
        """Как идёт скачивание архива: сколько получено, готово ли, что внутри."""
        jid = (q.get('id') or [''])[0]
        with UNPACK_LOCK:
            j = UNPACK.get(jid)
            if not j:
                return self.js({'ok': False, 'error': 'задание не найдено'}, 404)
            j['at'] = time.time()
            return self.js({'ok': True, 'id': jid, 'state': j.get('state'),
                            'got': int(j.get('got') or 0), 'total': int(j.get('total') or 0),
                            'entries': j.get('entries') or [], 'size': int(j.get('size') or 0),
                            'unpacked': int(j.get('unpacked') or 0), 'packer': j.get('packer') or '',
                            'error': j.get('error') or ''})

    def do_GET(self):
        _log("запрос GET", self.path[:200], "от", self.client_address[0])
        if urllib.parse.urlsplit(self.path).path in ("/session", "/tbview/session"):
            return _session_page(self)
        if urllib.parse.urlsplit(self.path).path.rstrip('/') in ("/state", "/tbaichat/state"):
            _q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            return self._ai_chat('state', {'chat': (_q.get('chat') or [''])[0],
                                           'who': (_q.get('who') or [''])[0]})
        if urllib.parse.urlsplit(self.path).path.rstrip('/') in ("/chats", "/tbview/chats"):
            return self._chats_get()
        if urllib.parse.urlsplit(self.path).path.rstrip('/') in ("/perenos/klyuch", "/tbview/perenos/klyuch"):
            return self._perenos_key()
        if urllib.parse.urlsplit(self.path).path.rstrip('/') in ("/job/state", "/tbjob/state"):
            _q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            return self._job_state({'chat': (_q.get('chat') or [''])[0]})
        if urllib.parse.urlsplit(self.path).path.rstrip('/') == '/unpack/start':
            _q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            return self._unpack_start(_q)
        if urllib.parse.urlsplit(self.path).path.rstrip('/') == '/unpack/state':
            _q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            return self._unpack_state(_q)
        sp = urllib.parse.urlsplit(self.path)
        q = urllib.parse.parse_qs(sp.query)
        if sp.path.rstrip('/') in ('', '/tbview'):
            return self.js({'ok': True})
        # Содержимое личного файла облака по его пути внутри хранилища.
        # Адрес службы хранения собираем здесь, на машине, и ходим по его
        # переходам сами: в страницу чужие адреса не попадают вовсе, а
        # браузер не спотыкается о запрет чтения чужого ответа.
        if sp.path.rstrip('/') in ('/cloud', '/tbview/cloud'):
            p = q.get('path', [''])[0]
            nm = q.get('name', [''])[0]
            if not p:
                return self.js({'error': 'не указан файл'}, 400)
            ask = 'https://www.terabox.best/rest/2.0/pcs/file?' + urllib.parse.urlencode(
                {'method': 'download', 'app_id': 250528, 'path': p})
            ck = _cloud_cookie(self.headers.get('Cookie')) or _host_cookie()
            return self.stream_file(ask, nm, True, ck)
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
            # Прямую просьбу скачать (dl=1) отдаём вложением, обычный показ —
            # прямо в окне: так PDF и другие встроенные виды открываются, а
            # кнопки «скачать» продолжают работать как раньше.
            return self.stream_file(u, name, (q.get('dl') or [''])[0] == '1')
        # Лёгкий путь для архивов: сначала хвост файла и оглавление; если узел
        # не умеет частичное чтение — берём файл целиком, как раньше.
        _cookie = _cloud_cookie(self.headers.get('Cookie')) or _host_cookie()
        if sp.path.rstrip('/') == '/inspect' and ext in TAR_EXT.union(GZ_TAR_EXT):
            # Вид упаковки решаем по самим байтам, а не по имени: файл с именем
            # .tar нередко оказывается сжатым (и наоборот), а по имени вместо
            # перечня показывался случайный набор байт.
            _gz = tar_gz_hint(u, _cookie, ext in GZ_TAR_EXT)
            try:
                _total_t, _items_t, _trunc_t = tar_index(u, _cookie, _gz)
                if _items_t:
                    _log('перечень архива по частям:', name[:40], 'записей', len(_items_t),
                         'усечено', _trunc_t)
                    return self.js({'kind': 'zip', 'entries': _items_t, 'size': _total_t,
                                    'unpacked': sum(x['size'] for x in _items_t), 'partial': _trunc_t})
            except Exception as e:
                _log('перечень архива не вышел:', type(e).__name__, str(e)[:50])
        if (sp.path.rstrip('/') == '/inspect' and ext not in OFFICE
                and (ext in ARCHIVE_EXT or not ext) and tbtail is not None):
            try:
                _kind, _total, _items, _unpacked = archive_index(u, _cookie, name)
                if _items:
                    _log('оглавление по кускам:', name[:40], _kind, 'записей', len(_items),
                         'размер', _total)
                    return self.js({'kind': 'zip', 'packer': _kind, 'entries': _items,
                                    'size': _total, 'unpacked': _unpacked})
            except Exception as e:
                _log('оглавление по кускам не вышло:', name[:40], type(e).__name__, str(e)[:60])
            # По кускам не разобрали. Архив целиком сами НЕ качаем: говорим об этом
            # прямо, а человек решает сам («Посмотреть со скачиванием»).
            if q.get('dl', [''])[0] != '1':
                try:
                    _head0, _sz0 = read_span(u, _cookie, 0, HEAD_BYTES)
                except Exception:
                    _head0, _sz0 = b'', 0
                _looks = (_sz0 > TAIL_MIN and (_head0[:2] == b'PK'
                                              or _head0[:4] == b'Rar!'
                                              or _head0.startswith(b'7z\xbc\xaf\x27\x1c')))
                if _looks:
                    _log('архив целиком не качаю, жду согласия:', name[:40], 'байт', _sz0)
                    return self.js({'kind': 'need-download', 'size': _sz0})
        if (sp.path.rstrip('/') == '/piece' and q.get('entry', [''])[0]
                and ext in TAR_EXT.union(GZ_TAR_EXT)):
            try:
                _raw_t = tar_entry(u, _cookie, q.get('entry', [''])[0],
                                  tar_gz_hint(u, _cookie, ext in GZ_TAR_EXT))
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
                _log('запись не читается по частям:', type(e).__name__, str(e)[:50])
        if sp.path.rstrip('/') == '/piece' and q.get('entry', [''])[0]:
            # Запись по частям достать не удалось. Архив целиком сами НЕ качаем:
            # это делает человек и только после своего согласия — говорим прямо.
            _log('запись не читается по частям, жду согласия:', name[:40])
            return self.js({'kind': 'need-archive'})
        if sp.path.rstrip('/') == '/thumb':
            return self.send_thumb(u, _cookie)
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
                _preset = tar_entry(u, _cookie, q.get('entry', [''])[0],
                                    tar_gz_hint(u, _cookie, ext in GZ_TAR_EXT))
                _pname = os.path.basename(q.get('entry', [''])[0])
                _log('запись архива по частям:', _pname[:40], 'байт', len(_preset))
            except Exception as e:
                _preset = None
                _log('запись архива не читается по частям:', type(e).__name__, str(e)[:50])
        if _preset is None and sp.path.rstrip('/') == '/file' and q.get('entry', [''])[0]:
            # Одну запись по частям достать не вышло. Архив целиком сами НЕ
            # качаем: это делает человек и только после своего согласия.
            _log('запись не читается по частям, жду согласия:', name[:40])
            return self.js({'need': 'archive',
                            'error': 'запись достаётся только вместе со всем архивом'}, 409)
        if _preset is not None:
            data = b''
        else:
            try:
                data = fetch(u, _cookie)
            except Exception as e:
                return self.js({'error': 'файл не скачался: ' + type(e).__name__}, 502)

        if sp.path.rstrip('/') == '/inspect':
            if ext in OFFICE and is_zip(data):
                return self.js({'kind': 'text', 'text': office_text(data, ext)})
            # Архив уже скачан целиком — разбираем любым разбором: и ZIP, и RAR, и 7z.
            if tbtail is not None:
                try:
                    _k2, _t2, _i2, _u2 = archive_index(u, _cookie, name, data=data)
                    if _i2:
                        return self.js({'kind': 'zip', 'packer': _k2, 'entries': _i2,
                                        'size': _t2, 'unpacked': _u2})
                except Exception as e:
                    _log('разбор скачанного архива не вышел:', name[:40], type(e).__name__, str(e)[:50])
            if is_zip(data):
                try:
                    items, total = entries_of(data)
                except Exception:
                    return self.js({'kind': 'other'})
                return self.js({'kind': 'zip', 'packer': 'zip', 'entries': items,
                                'size': len(data), 'unpacked': total})
            t = text_of(data)
            if t:
                return self.js({'kind': 'text', 'text': t})
            return self.js({'kind': 'other'})

        if sp.path.rstrip('/') == '/piece':
            entry = q.get('entry', [''])[0]
            if entry:
                raw = None
                try:
                    raw = zipfile.ZipFile(io.BytesIO(data)).read(entry)
                except Exception:
                    raw = None
                if raw is None:
                    # Быстрые пути не справились — пробуем тем же порядком по
                    # уже скачанному архиву: сперва zip, потом tar (в том числе
                    # сжатый). Имя файла при этом больше ничего не решает.
                    raw = entry_bytes(data, entry)
                if raw is None:
                    return self.js({'kind': 'other'})
                e2 = os.path.splitext(entry)[1].lstrip('.').lower()
                if e2 in OFFICE:
                    return self.js({'kind': 'text', 'text': office_text(raw, e2)})
                t = text_of(raw)
                return self.js({'kind': 'text', 'text': t} if t else {'kind': 'other'})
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
                body = entry_bytes(data, entry)
                if body is None:
                    return self.js({'error': 'запись не нашлась'}, 404)
                fname = os.path.basename(entry)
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
    t = subprocess.run(['/usr/local/bin/tb-accounts.py', 'set-cookie', 'active'],
                       input=sess, capture_output=True, text=True)
    if t.returncode != 0:
        return _session_reply(srv, 'Новая строка не принята — оставил прежнюю.')
    subprocess.run(['systemctl', 'reload', 'nginx'])
    _log('сессия аккаунта обновлена, полей:', len(good))
    return _session_reply(srv, 'Готово: сессия сохранена на сервере.')


if __name__ == '__main__':
    _jobs_resume()                                   # поднять незаконченные задания
    ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
