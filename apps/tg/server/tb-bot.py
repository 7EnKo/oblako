#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
«Работай по этим сообщениям» — бот для Telegram.

Принимает обычные и пересланные сообщения, а также приложенные к ним файлы,
складывает их в пачку и выполняет работу нашим ИИ-агентом тем же путём, что
использует наш клиент. Ответ приходит потоком, поэтому бот показывает его по
мере появления и присылает файлы, которые сделал агент.

Наружу ничего не слушает: сам спрашивает службу Telegram (длинный опрос) и
обращается к нашему серверу как обычный клиент.

Запуск: tb-bot.py            — обычная работа
        tb-bot.py --check    — проверка настроек, связи и агента
        tb-bot.py --once     — один проход опроса (для проверок)
"""

import base64
import hashlib
import hmac
import http.client
import io
import ipaddress
import json
import os
import re
import socket
import ssl
import sys
import threading
import time
import urllib.parse
import uuid
import zipfile
from html import escape as esc_html

# Проверка сертификата включена. Соединение идёт по нужному адресу, но TLS-имя
# узла передаётся настоящее (см. TlsTo), поэтому сертификат проверяется штатно.
# Отключать проверку нельзя: в запросах к Telegram идёт токен бота, а к своему
# серверу — заголовок с паролем, и при перехвате трафика утекает и то и другое.
CTX = ssl.create_default_context()

# Общие правила общения со службой Telegram: короткий таймаут и немного
# повторных попыток с небольшой паузой. Одиночный сетевой сбой больше не
# теряет сообщение, но и вызов не зависает надолго.
TG_TIMEOUT = 30        # таймаут одного вызова метода Telegram, с
TG_TRIES = 3           # сколько всего раз пробуем один метод
TG_PAUSE = 1.5         # пауза между попытками, с

CONFIG_PATH = os.environ.get('TB_BOT_CONFIG', '/etc/tb-bot/config.json')


def sign_app_token(secret, value, ttl_days=30):
    """Подписанная ссылка на мини-приложение для конкретного разговора: по ней
    приложение понимает, к какой беседе применять настройки, а подпись не даёт
    подделать номер разговора."""
    raw = json.dumps({'v': str(value), 't': int(time.time())},
                     ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    payload = base64.urlsafe_b64encode(raw).decode('ascii').rstrip('=')
    sig = hmac.new(str(secret).encode('utf-8'), payload.encode('ascii'),
                   hashlib.sha256).hexdigest()[:40]
    return payload + '.' + sig


def check_app_token(secret, token, ttl_days=30):
    """Проверяем подпись ссылки и возвращаем номер разговора (или пусто)."""
    try:
        payload, sig = str(token or '').split('.', 1)
    except ValueError:
        return ''
    want = hmac.new(str(secret).encode('utf-8'), payload.encode('ascii'),
                    hashlib.sha256).hexdigest()[:40]
    if not hmac.compare_digest(want, sig):
        return ''
    try:
        pad = '=' * (-len(payload) % 4)
        d = json.loads(base64.urlsafe_b64decode(payload + pad).decode('utf-8'))
    except Exception:
        return ''
    if ttl_days and time.time() - int(d.get('t') or 0) > ttl_days * 86400:
        return ''
    return str(d.get('v') or '')


def log(*a):
    print(time.strftime('%Y-%m-%d %H:%M:%S'), *a, flush=True)


DEFAULT_CONFIG = {
    'bot_token': '',
    'telegram_host': 'api.telegram.org',
    'telegram_ips': ['149.154.167.220', '149.154.167.197', '149.154.175.50',
                    '149.154.175.100', '149.154.164.250', '91.108.4.251'],
    'api_base': '',
    'site_address': '127.0.0.1',
    'site_host': 'ai.konstant.tech',
    'site_port': 443,
    'site_user': '',
    'site_password': '',
    'account': '1',
    'accounts': ['1', '2'],
    'default_chat': '',
    'app_url': '',
    'inbox_file': '/var/lib/tb-bot/inbox.json',
    'single_chat': True,
    'zip_batch': True,
    'send_files': True,
    'access_code': '',
    'allowed': [],
    'settle_seconds': 8,
    'max_batch': 200,
    'max_files': 10,
    'max_out_files': 30,
    'workers': 1,
    'idle_seconds': 90,
    'lead_in': '',
    'state_file': '/var/lib/tb-bot/state.json',
    'work_dir': '/var/lib/tb-bot/incoming',
}


def load_config(path=CONFIG_PATH):
    cfg = dict(DEFAULT_CONFIG)
    try:
        with open(path, encoding='utf-8') as f:
            cfg.update(json.load(f) or {})
    except FileNotFoundError:
        log('настройки не найдены, работаю на значениях по умолчанию:', path)
    except Exception as e:
        log('настройки прочитать не удалось:', str(e)[:120])
    return cfg


def save_config(cfg, path=CONFIG_PATH):
    try:
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(cfg, f, ensure_ascii=False, indent=2)
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except Exception as e:
        log('настройки сохранить не удалось:', str(e)[:120])


# ------------------------------------------------- список аккаунтов

ACCOUNTS_PATH = os.environ.get('TB_BOT_ACCOUNTS', '/etc/nginx/tb-accounts.json')


def read_accounts(path=None):
    """Список аккаунтов хранилища: номер, подпись и имя пользователя.
    Берём из общей книги аккаунтов; если её нет — список пуст."""
    out = []
    try:
        with open(path or ACCOUNTS_PATH, encoding='utf-8') as f:
            d = json.load(f)
        for a in (d.get('accounts') or []):
            if isinstance(a, dict):
                out.append({'id': str(a.get('id') or ''), 'label': str(a.get('label') or ''),
                            'name': str(a.get('name') or '')})
    except Exception:
        out = []
    return [a for a in out if a.get('id')]


def account_hint(a, mark=''):
    """Как показать аккаунт: подпись и имя пользователя."""
    bits = []
    if a.get('label'):
        bits.append(str(a['label']))
    if a.get('name'):
        bits.append('@' + str(a['name']).lstrip('@'))
    if not bits:
        bits.append('аккаунт ' + str(a.get('id') or ''))
    return '%s%s (номер %s)' % (mark, ' — '.join(bits), a.get('id') or '')


def account_match(query, accs):
    """Находим аккаунт по имени пользователя, подписи или номеру.
    При неоднозначности возвращаем пусто — пусть человек уточнит."""
    q = str(query or '').strip().lstrip('@').lower()
    if not q:
        return None
    for a in accs:
        if str(a.get('id') or '') == q:
            return a
    same = []
    for a in accs:
        for f in ('label', 'name'):
            v = str(a.get(f) or '').strip().lstrip('@').lower()
            if v and v == q:
                same.append(a)
                break
    if len(same) == 1:
        return same[0]
    if len(same) > 1:
        return None
    part = []
    for a in accs:
        for f in ('label', 'name'):
            v = str(a.get(f) or '').strip().lstrip('@').lower()
            if v and q in v:
                part.append(a)
                break
    return part[0] if len(part) == 1 else None


# ------------------------------------------------------------------ связь

class TlsTo(http.client.HTTPSConnection):
    """Соединение по одному адресу, но TLS-имя другого: нужно, чтобы адрес
    службы можно было задать самому, а шифрование осталось настоящим."""

    def __init__(self, addr, tls_name, port, timeout, context):
        super().__init__(addr, port, timeout=timeout, context=context)
        self._tls_name = tls_name

    def connect(self):
        s = socket.create_connection((self.host, self.port), self.timeout)
        self.sock = self._context.wrap_socket(s, server_hostname=self._tls_name)


class TgError(Exception):
    def __init__(self, msg, code=None):
        super().__init__(msg)
        self.code = code


def _mp_filename(name):
    """Имя файла для multipart: сохраняем буквы любых языков, убираем только
    то, что ломает заголовок (перевод строки и кавычки)."""
    s = str(name if name not in (None, '') else 'file')
    s = s.replace('\r', ' ').replace('\n', ' ').replace('"', '_').strip()
    return s or 'file'


def _multipart(fields, files):
    bd = '----tb' + uuid.uuid4().hex[:16]
    out = []
    for k, v in (fields or {}).items():
        out.append(b'--' + bd.encode() + b'\r\n')
        out.append(('Content-Disposition: form-data; name="%s"\r\n\r\n' % k).encode())
        out.append(str(v).encode('utf-8') + b'\r\n')
    for k, item in (files or {}).items():
        name, body = item
        safe = _mp_filename(name)
        out.append(b'--' + bd.encode() + b'\r\n')
        out.append(('Content-Disposition: form-data; name="%s"; filename="%s"\r\n' % (k, safe)).encode('utf-8'))
        out.append(b'Content-Type: application/octet-stream\r\n\r\n')
        out.append(body + b'\r\n')
    out.append(b'--' + bd.encode() + b'--\r\n')
    return bd, b''.join(out)


class Telegram:
    """Служба Telegram. Адреса перебираем сами: обычный вопрос имени на этой
    машине ведёт в сеть, откуда служба не отвечает."""

    def __init__(self, cfg, good=None):
        self.cfg = cfg
        self.host = cfg.get('telegram_host') or 'api.telegram.org'
        self.ips = [x for x in (cfg.get('telegram_ips') or []) if x]
        self.base = (cfg.get('api_base') or '').rstrip('/')
        # Последний рабочий адрес помним между запусками: перебор мёртвых
        # адресов — главная причина задержек, а первый рабочий отвечает сразу.
        self.good = (str(good) if good in self.ips else '') or (self.ips[0] if self.ips else None)
        self.lock = threading.Lock()

    def _conn(self, timeout, ip=None):
        if self.base:
            u = urllib.parse.urlsplit(self.base)
            if u.scheme == 'https':
                return TlsTo(u.hostname, u.hostname, u.port or 443, timeout, CTX)
            return http.client.HTTPConnection(u.hostname, u.port or 80, timeout=timeout)
        addr = ip or self.good or self.host
        return TlsTo(addr, self.host, 443, timeout, CTX)

    def call(self, method, params=None, files=None, timeout=60, tries=1):
        token = self.cfg.get('bot_token') or ''
        path = '/bot%s/%s' % (token or 'test', method)
        headers = {'Host': self._host_header()}
        if files:
            bd, body = _multipart(params, files)
            headers['Content-Type'] = 'multipart/form-data; boundary=' + bd
        else:
            body = json.dumps(params or {}, ensure_ascii=False).encode('utf-8')
            headers['Content-Type'] = 'application/json'
        ip_list = [None] if self.base else ([self.good] + [x for x in self.ips if x != self.good] if self.good else self.ips)
        last = None
        for attempt in range(max(1, int(tries or 1))):
            if attempt:
                time.sleep(min(5, 1 + attempt))
            for ip in ip_list:
                try:
                    conn = self._conn(timeout, ip)
                    conn.request('POST', path, body=body, headers=headers)
                    resp = conn.getresponse()
                    raw = resp.read()
                    txt = raw.decode('utf-8', 'ignore')
                    try:
                        obj = json.loads(txt)
                    except Exception:
                        raise TgError('служба Telegram ответила непонятно: ' + txt[:120])
                    if not obj.get('ok'):
                        code = obj.get('error_code')
                        desc = obj.get('description') or 'служба отказала'
                        # Служба просит подождать — это не отказ, а просьба;
                        # выдерживаем паузу и идём дальше по списку адресов.
                        if code == 429:
                            ra = int((obj.get('parameters') or {}).get('retry_after') or 3)
                            log('Telegram просит паузу %s с' % ra)
                            time.sleep(min(60, max(1, ra)))
                            last = TgError(desc, code)
                            continue
                        raise TgError(desc, code)
                    if ip:
                        self.good = ip
                    return obj.get('result')
                except TgError as e:
                    if e.code == 429:
                        last = e
                        continue
                    raise
                except Exception as e:
                    last = e
                    if not self.base:
                        log('адрес Telegram %s не отвечает: %s' % (ip or self.host, str(e)[:90]))
        raise TgError('служба Telegram недоступна: ' + str(last))

    def call_retry(self, method, params=None, files=None, timeout=None, tries=None):
        """Вызов метода Telegram по общему правилу: короткий таймаут и несколько
        повторных попыток с небольшой паузой. Повторяем только то, что имеет
        смысл повторять: сетевые осечки и занятость службы. Отказы по существу
        (неверный запрос, нет прав) не повторяем — со второй попытки они не
        пройдут, а только задержат работу."""
        timeout = int(timeout or TG_TIMEOUT)
        tries = max(1, int(tries or TG_TRIES))
        last = None
        for attempt in range(1, tries + 1):
            try:
                return self.call(method, params, files=files, timeout=timeout, tries=1)
            except TgError as e:
                if e.code in (400, 401, 403, 404):
                    raise
                last = e
            except Exception as e:
                last = e
            if attempt < tries:
                time.sleep(TG_PAUSE * attempt)
        raise TgError('служба Telegram недоступна: ' + str(last))

    def _host_header(self):
        """Имя службы, которое видит Telegram: по нему он выбирает нужный
        раздел. Без него в ответ приходит просто перенаправление страницы."""
        if self.base:
            return urllib.parse.urlsplit(self.base).netloc or self.base
        return self.host

    def get_updates(self, offset, wait=25):
        return self.call('getUpdates', {'offset': offset, 'timeout': wait, 'limit': 100,
                                        'allowed_updates': ['message']}, timeout=wait + 25)

    def send(self, chat_id, text, parse_mode=None, reply_to=None):
        p = {'chat_id': chat_id, 'text': text, 'disable_web_page_preview': True}
        if parse_mode:
            p['parse_mode'] = parse_mode
        if reply_to:
            p['reply_to_message_id'] = reply_to
        return self.call_retry('sendMessage', p)

    def edit(self, chat_id, message_id, text, parse_mode=None):
        p = {'chat_id': chat_id, 'message_id': message_id, 'text': text,
             'disable_web_page_preview': True}
        if parse_mode:
            p['parse_mode'] = parse_mode
        return self.call_retry('editMessageText', p)

    def delete(self, chat_id, message_id):
        try:
            return self.call_retry('deleteMessage', {'chat_id': chat_id, 'message_id': message_id})
        except Exception:
            return None

    def get_file(self, file_id):
        return self.call_retry('getFile', {'file_id': file_id})

    def send_document(self, chat_id, name, data, caption=None):
        fields = {'chat_id': chat_id}
        if caption:
            fields['caption'] = caption[:1000]
        return self.call_retry('sendDocument', fields, files={'document': (name, data)}, timeout=240, tries=2)

    def download(self, file_path, limit=20 * 1024 * 1024):
        token = self.cfg.get('bot_token') or 'test'
        path = '/file/bot%s/%s' % (token, file_path)
        ip_list = [None] if self.base else ([self.good] + [x for x in self.ips if x != self.good] if self.good else self.ips)
        last = None
        for ip in ip_list:
            try:
                conn = self._conn(120, ip)
                conn.request('GET', path, headers={'Host': self._host_header()})
                resp = conn.getresponse()
                if resp.status != 200:
                    raise TgError('файл не отдался (код %s)' % resp.status)
                size = int(resp.getheader('Content-Length') or 0)
                if size and size > limit:
                    raise TgError('файл больше %d МБ' % (limit // (1024 * 1024)))
                out = resp.read(limit + 1)
                if len(out) > limit:
                    raise TgError('файл больше %d МБ' % (limit // (1024 * 1024)))
                return out
            except TgError:
                raise
            except Exception as e:
                last = e
        raise TgError('файл из Telegram не забрать: ' + str(last))


# ------------------------------------------------------------------- агент

def _jloads(v):
    if isinstance(v, str) and v.strip()[:1] in ('{', '['):
        try:
            return json.loads(v)
        except Exception:
            return None
    return None


def _text_piece(x):
    if isinstance(x, str):
        return x
    if not isinstance(x, dict):
        return ''
    for k in ('text', 'delta', 'content', 'answer', 'message'):
        v = x.get(k)
        if isinstance(v, str) and v:
            return v
    return ''


class Collector:
    """Сборка ответа из потока. Повторные куски служба присылает дважды,
    поэтому склеиваем так же, как это делает наш клиент."""

    def __init__(self):
        self.shown = ''
        self.parts = []
        self.ids = {}
        self.files = []
        self._files_seen = set()
        self.error = ''
        self.steps = 0

    def text(self, t, delta):
        if not t:
            return
        s = str(t)
        shown = self.shown
        if delta is not False:
            if len(s) >= 8 and s in shown:
                return
            self.shown += s
            self.parts.append(s)
            return
        if s == shown or shown.startswith(s):
            return
        if s.startswith(shown):
            add = s[len(shown):]
            self.shown = s
            self.parts.append(add)
            return
        if len(s) >= 8 and s in shown:
            return
        piece = ('\n\n' if shown else '') + s
        self.shown += piece
        self.parts.append(piece)

    def put_ids(self, box):
        for k in ('echat_id', 'chat_id', 'equery_id', 'query_id', 'message_id'):
            v = box.get(k)
            if v and not self.ids.get(k):
                self.ids[k] = str(v)

    def put_files(self, obj, depth=0):
        """Собираем всё, что агент выдал готовым файлом: и записи с номерами
        (files/file_details), и прямые ссылки (artifacts). Лежат они на разной
        глубине кадра, поэтому обходим его целиком."""
        if depth > 9 or not isinstance(obj, (dict, list)):
            return
        if isinstance(obj, list):
            for x in obj:
                self.put_files(x, depth + 1)
            return
        for key in ('files', 'file_details'):
            arr = obj.get(key)
            if isinstance(arr, list):
                for it in arr:
                    if isinstance(it, dict):
                        self.add_file({'doc_id': str(it.get('doc_id') or it.get('raw_docid') or ''),
                                       'filename': str(it.get('filename') or it.get('name') or ''),
                                       'url': str(it.get('url') or '')})
        art = obj.get('artifacts')
        if isinstance(art, list):
            for u in art:
                if isinstance(u, str) and u.startswith('http'):
                    self.add_file({'url': u})
        for v in obj.values():
            if isinstance(v, (dict, list)):
                self.put_files(v, depth + 1)
            elif isinstance(v, str) and v.strip()[:1] in '{[':
                p = _jloads(v)
                if p is not None:
                    self.put_files(p, depth + 1)

    def add_file(self, item):
        key = item.get('url') or item.get('doc_id') or item.get('filename')
        if not key or key in self._files_seen:
            return
        self._files_seen.add(key)
        self.files.append(item)

    def feed(self, raw_text):
        """Один кадр потока: строка после data:. Возвращает новый кусок ответа."""
        s = raw_text.strip()
        if s.startswith('data:'):
            s = s[5:].strip()
        if not s.startswith('{'):
            return ''
        try:
            root = json.loads(s)
        except Exception:
            return ''
        name = root.get('event') or root.get('type') or 'answer_delta'
        before = self.shown
        self.put_ids(root)
        self.put_files(root)
        box = root.get('data')
        if isinstance(box, str):
            box = _jloads(box)
        if isinstance(box, dict):
            self.put_ids(box)
        if name == 'error':
            self.error = _error_text(root) or 'агент отказал'
            return ''
        if name in ('answer_delta', 'text'):
            self.text(_text_piece(root.get('data')) or _text_piece(root), root.get('delta') is True)
        if isinstance(box, dict):
            res = box.get('result')
            if isinstance(res, str):
                res = _jloads(res)
            if isinstance(res, dict):
                self.put_ids(res)
                if res.get('type') == 'text':
                    self.text(_text_piece(res), res.get('delta') is True)
                st = res.get('status')
                if st in ('in_progress', 'running'):
                    self.steps += 1
            for u in (box.get('artifacts') or []):
                if isinstance(u, str) and u.startswith('http'):
                    self.add_file({'url': u})
        if name == 'generating':
            self.steps += 1
        return self.shown[len(before):]

    @property
    def answer(self):
        return ''.join(self.parts).strip()


def _error_text(frame):
    words = []
    queue = [frame, frame.get('data')]
    seen = []
    while queue:
        b = queue.pop(0)
        if not isinstance(b, dict) or b in seen:
            continue
        seen.append(b)
        for k in ('show_msg', 'showMsg', 'desc', 'description', 'reason', 'msg', 'message'):
            v = b.get(k)
            if isinstance(v, str) and v.strip() and len(v) <= 200:
                words.append(v.strip())
        for k in ('result', 'data', 'error', 'errors', 'detail'):
            v = b.get(k)
            if isinstance(v, str):
                v = _jloads(v)
            if isinstance(v, dict):
                queue.append(v)
    return words[0] if words else ''


# Узлы хранилища, с которых разрешено забирать готовые файлы агента.
# Список согласован с apps/api/server/tb-preview.py (allowed).
STORAGE_HOSTS = (
    'terabox.best', 'terabox.com', 'terabox.app', 'teraboxapp.com',
    '1024terabox.com', 'dubox.com', 'terabox.net', 'tv.terabox.com',
    'googleapis.com',
)

_LOCAL_NAMES = ('localhost', 'localhost.localdomain', 'ip6-localhost',
                'ip6-loopback', 'broadcasthost')


def _host_matches_storage(host):
    for base in STORAGE_HOSTS:
        if host == base or host.endswith('.' + base):
            return True
    return False


def _storage_host(url):
    """Строгая проверка адреса готового файла: только https, только известные
    узлы хранилища, без внутренних адресов и имён. Возвращает имя узла или
    бросает TgError. Сетевого обмена здесь нет."""
    if not isinstance(url, str) or '://' not in url:
        raise TgError('у файла нет адреса')
    u = urllib.parse.urlsplit(url)
    if u.scheme != 'https':
        raise TgError('адрес файла должен быть https')
    try:
        port = u.port
    except ValueError:
        raise TgError('адрес файла не может задавать произвольный порт')
    if port not in (None, 443):
        raise TgError('адрес файла не может задавать произвольный порт')
    host = (u.hostname or '').strip().lower()
    if not host:
        raise TgError('у файла нет адреса')
    if host in _LOCAL_NAMES:
        raise TgError('адрес файла ведёт на внутренний узел')
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None:
        raise TgError('адрес файла ведёт не на узел хранилища')
    if not _host_matches_storage(host):
        raise TgError('адрес файла ведёт не на узел хранилища')
    return host


class Agent:
    """Наш сервер: тот же путь, которым пользуется клиент в браузере."""

    def __init__(self, cfg, account):
        self.cfg = cfg
        self.account = str(account or cfg.get('account') or '1')
        self._keys = None

    def _conn(self, timeout):
        return TlsTo(self.cfg['site_address'], self.cfg['site_host'], int(self.cfg['site_port']),
                     timeout, CTX)

    def _headers(self, ctype=None):
        h = {'Host': self.cfg['site_host'], 'Cookie': 'tb_acc=' + self.account,
             'Accept': 'application/json'}
        user = self.cfg.get('site_user') or ''
        pw = self.cfg.get('site_password') or ''
        if pw:
            h['Authorization'] = 'Basic ' + base64.b64encode(('%s:%s' % (user, pw)).encode()).decode()
        if ctype:
            h['Content-Type'] = ctype
        return h

    def request(self, method, path, body=None, ctype=None, timeout=60):
        conn = self._conn(timeout)
        conn.request(method, path, body=body, headers=self._headers(ctype))
        resp = conn.getresponse()
        raw = resp.read()
        if resp.status != 200:
            raise TgError('наш сервер ответил кодом %s' % resp.status)
        return raw

    @staticmethod
    def param(value):
        if value is True:
            return '1'
        if value is False:
            return '0'
        if isinstance(value, (dict, list)):
            return json.dumps(value, ensure_ascii=False)
        return str(value)

    def enc(self, params):
        return urllib.parse.urlencode({k: self.param(v) for k, v in params.items()})

    def keys(self):
        """Подписи для загрузки файла берём со страницы сайта — как клиент."""
        if self._keys:
            return self._keys
        html = self.request('GET', '/russian/main', timeout=60).decode('utf-8', 'ignore')
        self._keys = {'jsToken': _pick_key(html, 'jsToken'), 'bdstoken': _pick_key(html, 'bdstoken')}
        return self._keys

    def sig(self):
        k = self.keys()
        s = {'app_id': 250528, 'web': 1, 'channel': 'dubox', 'clienttype': 0,
             'jsToken': k.get('jsToken', ''), 'bdstoken': k.get('bdstoken', '')}
        try:
            raw = open('/etc/nginx/tb-accounts.json', encoding='utf-8').read()
            acc = (json.loads(raw).get('accounts') or [])[max(0, int(self.account) - 1)]
            m = re.search(r'browserid=([^;]+)', acc.get('cookies', ''))
            if m:
                s['devuid'] = m.group(1)
        except Exception:
            pass
        return s

    def upload(self, name, data):
        """Кладём файл в облако аккаунта и получаем его номер для вложения."""
        name = _safe_name(name)
        path = '/Upload/' + name
        sig = self.sig()
        pre = json.loads(self.request('POST', '/api/precreate?' + self.enc(sig),
            self.enc({'path': path, 'size': len(data), 'isdir': 0, 'autoinit': 1,
                      'target_path': '/Upload/', 'local_mtime': int(time.time()),
                      'block_list': json.dumps(['5910a591dd8fc18c32a8f3df4fdc1761']),
                      'file_limit_switch_v34': True}).encode(),
            'application/x-www-form-urlencoded; charset=UTF-8', timeout=90).decode('utf-8', 'ignore'))
        if pre.get('errno'):
            raise TgError('облако не дало место под файл (код %s)' % pre.get('errno'))
        if int(pre.get('return_type') or 0) == 1 and (pre.get('fs_id') or pre.get('file_id')):
            return str(pre.get('fs_id') or pre.get('file_id'))
        bd2 = '----tb' + uuid.uuid4().hex[:12]
        safe = re.sub(r'[^\x20-\x7e]', '_', name).replace('"', '_') or 'file'
        mp = (('--' + bd2 + '\r\nContent-Disposition: form-data; name="file"; filename="' + safe +
              '"\r\nContent-Type: application/octet-stream\r\n\r\n').encode() + data +
              ('\r\n--' + bd2 + '--\r\n').encode())
        q = self.enc(dict(sig, method='upload', path=path, uploadid=str(pre.get('uploadid')),
                          uploadsign=str(pre.get('uploadsign', 0)), partseq=0))
        part = json.loads(self.request('POST', '/rest/2.0/pcs/superfile2?' + q, mp,
            'multipart/form-data; boundary=' + bd2, timeout=600).decode('utf-8', 'ignore'))
        if part.get('error_code') or part.get('errno'):
            raise TgError('файл не дошёл до облака (код %s)' % (part.get('error_code') or part.get('errno')))
        done = json.loads(self.request('POST', '/api/create?' + self.enc(sig),
            self.enc({'path': path, 'size': len(data), 'isdir': 0, 'uploadid': str(pre.get('uploadid')),
                      'target_path': '/Upload/', 'block_list': json.dumps([part.get('md5') or ''])}).encode(),
            'application/x-www-form-urlencoded; charset=UTF-8', timeout=90).decode('utf-8', 'ignore'))
        fs = str(done.get('fs_id') or done.get('file_id') or '')
        if not fs:
            raise TgError('облако не закрепило файл (код %s)' % done.get('errno'))
        return fs

    def stream(self, collector, content, attachments, chat_id, is_first, resume_ids,
               stop_flag, idle, on_growth):
        """Один заход к агенту. Текст складывается в collector."""
        q = self.enc({'language': 'ru', 'client_source': 1, 'clienttype': 0})
        body = {'messages': [{'role': 'user', 'content': content, 'attachments': attachments}],
                'is_first': bool(is_first), 'is_rechat': False,
                'chat_id': chat_id or None, 'chat_scene': 0}
        if resume_ids:
            body['is_first'] = False
            body['is_resume'] = True
            if resume_ids.get('query_id'):
                body['query_id'] = resume_ids['query_id']
            if resume_ids.get('message_id'):
                body['id'] = resume_ids['message_id']
        conn = self._conn(idle + 30)
        conn.request('POST', '/ai/proxy/agent/stream?' + q,
                     body=json.dumps(body, ensure_ascii=False).encode('utf-8'),
                     headers=self._headers('application/json'))
        resp = conn.getresponse()
        if resp.status != 200:
            raise TgError('агент ответил кодом %s' % resp.status)
        buf = ''
        last = time.time()
        while True:
            if stop_flag is not None and stop_flag.is_set():
                break
            try:
                chunk = resp.read1(4096)
            except socket.timeout:
                col.error = col.error or ('ответ получен не полностью' if col.parts else 'агент молчит')
                break
            except Exception as e:
                raise TgError('связь с агентом оборвалась: ' + str(e)[:80])
            if not chunk:
                break
            last = time.time()
            buf += chunk.decode('utf-8', 'ignore')
            lines = re.split(r'\r?\n', buf)
            buf = lines.pop()
            for line in lines:
                grew = collector.feed(line)
                if grew and on_growth:
                    on_growth(grew)
                if line.strip() == 'data: {"event":"end"}' or '"event":"end"' in line:
                    return collector
            if time.time() - last > idle:
                collector.error = collector.error or 'агент молчит'
                break
        return collector

    def stop(self, ids):
        try:
            body = {'client_source': 1, 'chat_id': ids.get('chat_id'),
                    'query_id': ids.get('query_id'), 'message_id': ids.get('message_id')}
            self.request('POST', '/ai/proxy/agent/querycancel?' + self.enc({'client_source': 1}),
                         json.dumps(body, ensure_ascii=False).encode('utf-8'),
                         'application/json', timeout=30)
        except Exception as e:
            log('остановку агент не принял:', str(e)[:100])

    def file_link(self, item, chat_id=None, query_id=None):
        for k in ('url', 'raw', 'preview', 'dlink', 'download_url', 'link', 'src'):
            v = item.get(k)
            if isinstance(v, str) and v.startswith('http'):
                return v
        for k in ('doc_id', 'raw_docid', 'raw_id', 'db_doc_id'):
            v = str(item.get(k) or '')
            if not v:
                continue
            q = {'client_source': 1, 'doc_id': v, 'transfer_path': '/',
                 'filename': item.get('filename') or ''}
            if chat_id:
                q['chat_id'] = chat_id
            if query_id:
                q['query_id'] = query_id
            try:
                data = json.loads(self.request('POST', '/ai/proxy/agent/filedownload?' + self.enc(q),
                                               timeout=60).decode('utf-8', 'ignore'))
                if data.get('dlink'):
                    return data['dlink']
            except Exception:
                continue
        return ''

    def fetch(self, url, limit=50 * 1024 * 1024, tries=TG_TRIES):
        """Забираем готовый файл агента строго с узла хранилища.

        Адрес сначала проходит проверку: только https, только известные узлы
        хранилища, никаких внутренних адресов и имён. Если адрес не прошёл —
        ничего не скачиваем: отдаём понятную ошибку. Проверка узла делается
        один раз, до повторных попыток.

        Сетевые осечки повторяем ограниченное число раз с небольшой паузой,
        без бесконечного цикла. На отказе по существу (код ответа, слишком
        большой файл) не повторяем."""
        host = _storage_host(url)
        u = urllib.parse.urlsplit(url)
        path = u.path or '/'
        if u.query:
            path += '?' + u.query
        tries = max(1, int(tries))
        last = None
        for attempt in range(1, tries + 1):
            try:
                conn = TlsTo(host, host, 443, 120, CTX)
                conn.request('GET', path)
                resp = conn.getresponse()
                if resp.status != 200:
                    raise TgError('файл ответа не отдался (код %s)' % resp.status)
                data = resp.read(limit + 1)
                if len(data) > limit:
                    raise TgError('файл больше %d МБ' % (limit // (1024 * 1024)))
                return data
            except TgError:
                raise
            except Exception as e:
                last = e
                if attempt < tries:
                    time.sleep(TG_PAUSE * attempt)
        raise last


def _default_media_name(m):
    if m.get('voice'):
        return 'voice.oga'
    if m.get('video_note'):
        return 'video_note.mp4'
    if m.get('video'):
        return 'video.mp4'
    if m.get('animation'):
        return 'animation.mp4'
    if m.get('audio'):
        return 'audio.mp3'
    if m.get('sticker'):
        return 'sticker.webp'
    return 'file.bin'


def _item_name(it, i):
    n = (it.get('file_name') or '').strip()
    if not n:
        n = ('photo_%02d.jpg' % i) if it.get('is_photo') else ('file_%02d' % i)
    return n


def _collect_task(items, download):
    """Собирает текст по порядку сообщений и скачивает вложения.

    download(item) -> байты файла (или бросает исключение).
    Возвращает (content, files, limits, nfiles): content перечисляет все
    сообщения по порядку, files — список (номер_сообщения, имя, данные).
    """
    parts = []
    files = []
    limits = []
    nfiles = 0
    for i, it in enumerate(items, 1):
        if it.get('kind') == 'text':
            t = (it.get('text') or '').strip()
            if t:
                parts.append('Сообщение %d:\n%s' % (i, t))
            continue
        nfiles += 1
        name = _item_name(it, i)
        note = (it.get('text') or '').strip()
        tail = ('\n' + note) if note else ''
        try:
            data = download(it)
        except Exception as e:
            limits.append('%s (%s)' % (name, str(e)[:70]))
            parts.append('Сообщение %d — файл «%s» (не приложен)%s' % (i, name, tail))
            continue
        k = len(files) + 1
        files.append((i, name, data))
        parts.append('Сообщение %d — вложение №%d «%s»%s' % (i, k, name, tail))
    return '\n\n'.join(p for p in parts if p.strip()), files, limits, nfiles


def _manifest(files):
    return '; '.join('№%d %s' % (k, nm) for k, (_, nm, _) in enumerate(files, 1))


def _make_zip(files, stamp):
    """Сворачивает файлы в один архив — так же, как на странице при >10 файлах."""
    raw = 0
    for (_, _, d) in files:
        raw += len(d or b'')
    mode = zipfile.ZIP_DEFLATED if raw <= 50 * 1024 * 1024 else zipfile.ZIP_STORED
    used = {}
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', mode) as z:
        for (_, name, data) in files:
            n = name or 'файл'
            if n in used:
                used[n] += 1
                d = n.rfind('.')
                base = n[:d] if d > 0 else n
                ext = n[d:] if d > 0 else ''
                n = '%s (%d)%s' % (base, used[n], ext)
            used.setdefault(n, 1)
            z.writestr(n, data or b'')
    zname = time.strftime('подборка %d.%m_%H-%M', time.localtime()) + '.zip'
    return zname, buf.getvalue()


def _safe_name(name):
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', str(name or 'файл')).lstrip('.').strip()
    if not s:
        s = 'файл'
    if len(s) > 120:
        d = s.rfind('.')
        s = (s[:100] + s[d:]) if 0 < d <= 100 else s[:120]
    return s


def _ext_of(url):
    tail = urllib.parse.unquote(urllib.parse.urlsplit(str(url or '')).path.split('/')[-1])
    for cut in ('?', '#'):
        tail = tail.split(cut)[0]
    d = tail.rfind('.')
    ext = tail[d + 1:].lower() if d > 0 else ''
    return ext if re.match(r'^[a-z0-9]{1,6}$', ext) else ''


def _name_from_url(url, ext):
    """Имя из адреса. Если там только отпечаток (только цифры и буквы без
    по-нятного имени), собираем своё: «готовый-файл-1.<вид>»."""
    tail = urllib.parse.unquote(urllib.parse.urlsplit(str(url or '')).path.split('/')[-1])
    tail = re.sub(r'[^\w\-._ ]+', '_', tail).strip('_ ')
    d = tail.rfind('.')
    body = tail[:d] if d > 0 else tail
    if not body or re.match(r'^[0-9a-fA-F_]{16,}$', body) or len(body) > 60:
        body = 'готовый-файл' if not ext else 'готовый-файл'
    return (body + ('.' + ext if ext and not tail.lower().endswith('.' + ext) else '')) or 'файл'


def _name_from_answer(answer, ext):
    """Имя файла часто упомянуто в самом ответе — берём оттуда."""
    if not answer or not ext:
        return ''
    m = re.findall(r'[\w\u0400-\u04ff\-._ ]{2,60}\.' + re.escape(ext) + r'(?![\w])', answer, flags=re.I)
    if not m:
        return ''
    got = m[-1].strip(' .')
    got = re.sub(r'[^\w\u0400-\u04ff\-._ ]+', '', got).strip()
    return got if got and len(got) <= 60 else ''


def _pick_key(html, name):
    m = re.search('"' + name + '":"([^"]+)"', html) or re.search(name + r"\s*[:=]\s*[\"']([^\"']+)", html)
    v = urllib.parse.unquote(m.group(1)) if m else ''
    inner = re.search(r"fn\(\s*[\"']([0-9A-Fa-f]{32,})[\"']\s*\)", v) or re.search(r"[\"']([0-9A-Fa-f]{32,})[\"']", v)
    if inner:
        return inner.group(1)
    if re.match(r'^[0-9A-Fa-f]{32,}$', v):
        return v
    b = re.search(r'[0-9A-Fa-f]{96,}', html)
    return b.group(0) if b else v


# -------------------------------------------------------------- сам бот

TRIGGERS = ('/go', 'выполни', 'выполняй', 'запускай', 'поехали', 'готово')


def split_chunks(text, limit=3900):
    """Режем длинный ответ на части, стараясь не рвать абзацы и кодовые блоки."""
    out = []
    rest = str(text or '')
    while len(rest) > limit:
        window = rest[:limit]
        cut = limit
        block = window.rfind('\n\n')
        if block >= limit // 2:
            cut = block
        else:
            line = window.rfind('\n')
            if line >= limit // 2:
                cut = line
        if window.count('```') % 2:
            end = rest.find('```', limit - 3)
            if end != -1 and end - limit < 3000:
                stop = rest.find('\n', end + 3)
                cut = stop + 1 if stop != -1 else end + 3
        out.append(rest[:cut].rstrip())
        rest = rest[cut:].lstrip('\n')
    if rest.strip():
        out.append(rest)
    return out or ['']


def _plural(n, one, few, many):
    n10, n100 = int(n) % 10, int(n) % 100
    if n10 == 1 and n100 != 11:
        return one
    if 2 <= n10 <= 4 and not 12 <= n100 <= 14:
        return few
    return many


TG_WRAP = 36          # до какой ширины (в знаках) укладываем строку, чтобы отступ продолжения держался
TG_TABLE = 36         # предельная ширина таблицы в моноширинном виде


def _split_row(line):
    s = line.strip()
    if s.startswith('|'):
        s = s[1:]
    if s.endswith('|'):
        s = s[:-1]
    return [c.strip() for c in s.split('|')]


def _is_sep_row(line):
    if '|' not in line:
        return False
    s = line.strip().strip('|').strip()
    return bool(s) and '-' in s and all(ch in '-:| ' for ch in s)


def _is_table_start(lines, i):
    if '|' not in lines[i] or lines[i].count('|') < 2:
        return False
    return i + 1 < len(lines) and _is_sep_row(lines[i + 1])


def _wrap_words(text, width):
    """Переносим по словам, укладываясь в width знаков."""
    width = max(6, int(width))
    out, cur = [], ''
    for w in str(text or '').split(' '):
        if not cur:
            cur = w
        elif len(cur) + 1 + len(w) <= width:
            cur += ' ' + w
        else:
            out.append(cur)
            cur = w
    out.append(cur)
    return out or ['']


def _indent_lines(lines, width=TG_WRAP):
    """Сохраняем отступы: перенесённая часть строки встаёт под текстом, а не под
    номером пункта. Неразрывные пробелы помогают отступу не пропасть."""
    out = []
    for raw in lines:
        line = str(raw or '').rstrip()
        if not line.strip():
            out.append('')
            continue
        lead = len(line) - len(line.lstrip(' '))
        body = line.strip()
        m = re.match(r'^([-*•]\s+|\d+[.)]\s+)', body)
        marker = m.group(1) if m else ''
        head = '\u00a0' * lead + marker
        tail = '\u00a0' * (lead + len(marker))
        rest = body[len(marker):] if marker else body
        for num, chunk in enumerate(_wrap_words(rest, width - (lead + len(marker))) or ['']):
            out.append((head if num == 0 else tail) + chunk)
    return out


def _render_table(rows, width=TG_TABLE):
    """Таблицу из ответа показываем ровными столбцами — иначе строки слипаются."""
    cols = max(len(r) for r in rows)
    nat = [max((len(r[i]) if i < len(r) else 0) for r in rows) for i in range(cols)]
    room = width - 3 * (cols - 1)
    while sum(nat) > room and max(nat) > 4:
        nat[nat.index(max(nat))] -= 1
    out = []
    for r in rows:
        cells = [_wrap_words(r[i] if i < len(r) else '', nat[i]) or [''] for i in range(cols)]
        for h in range(max(len(c) for c in cells)):
            out.append(' | '.join((c[h] if h < len(c) else '').ljust(nat[i])
                                  for i, c in enumerate(cells)).rstrip())
    return out


def _needs_indent(line):
    """Строку показываем с отступами, если у неё уже есть отступ или это длинный
    пункт списка — иначе перенос потеряет ровный край."""
    if line[:1] in (' ', '\t'):
        return True
    return bool(re.match(r'^([-*•]\s+|\d+[.)]\s+)', line.strip())) and len(line) > TG_WRAP


def _inline_md(text):
    out = esc_html(text, quote=False)
    out = re.sub(r'`([^`\n]+)`', r'<code>\1</code>', out)
    out = re.sub(r'\*\*([^*\n]+)\*\*', r'<b>\1</b>', out)
    out = re.sub(r'(?m)^\s{0,3}#{1,6}\s*(.+)$', r'<b>\1</b>', out)
    out = re.sub(r'\[([^\]\n]+)\]\((https?://[^)\s]+)\)', r'<a href="\2">\1</a>', out)
    return out


def to_tg_html(text):
    t = str(text or '').replace('\u00a0', ' ').replace('\r\n', '\n').replace('\r', '\n')
    lines = t.split('\n')
    total = len(lines)
    out = []
    i = 0
    while i < total:
        line = lines[i]
        if line.strip().startswith('```'):
            i += 1
            buf = []
            while i < total and not lines[i].strip().startswith('```'):
                buf.append(lines[i])
                i += 1
            i += 1
            out.append('<pre>' + esc_html('\n'.join(buf).strip('\n'), quote=False) + '</pre>')
            continue
        if not line.strip():
            out.append('')
            i += 1
            continue
        if _is_table_start(lines, i):
            rows = []
            while i < total and lines[i].strip() and '|' in lines[i]:
                if not _is_sep_row(lines[i]):
                    rows.append(_split_row(lines[i]))
                i += 1
            if rows:
                out.append('<pre>' + esc_html('\n'.join(_render_table(rows)), quote=False) + '</pre>')
            continue
        buf = []
        while i < total and lines[i].strip():
            buf.append(lines[i])
            i += 1
        if any(_needs_indent(x) for x in buf):
            out.append(_inline_md('\n'.join(_indent_lines(buf))))
        else:
            out.append(_inline_md('\n'.join(buf)))
    return '\n'.join(out)


def to_plain(text):
    """Аккуратный вид без разметки — на случай, если разметку служба не приняла."""
    t = str(text or '').replace('\u00a0', ' ').replace('\r\n', '\n').replace('\r', '\n')
    t = '\n'.join(l for l in t.split('\n') if not _is_sep_row(l))
    t = re.sub(r'```([^`]*)```', lambda m: m.group(1).strip('\n'), t, flags=re.S)
    t = re.sub(r'`([^`\n]+)`', r'\1', t)
    t = re.sub(r'(?m)^\s{0,3}#{1,6}\s*', '', t)
    t = re.sub(r'\*\*([^*\n]+)\*\*', r'\1', t)
    t = re.sub(r'\[([^\]\n]+)\]\((https?://[^)\s]+)\)', r'\1 (\2)', t)
    return t


class Session:
    def __init__(self, chat_id):
        self.chat_id = chat_id
        self.ai_chat_id = ''
        self.chat_title = ''
        self.account = ''
        self.items = []
        self.last_chats = []
        self.status_text = ''
        self.status_queued = False
        self.timer = None
        self.status_id = None
        self.running = False
        self.stop_flag = threading.Event()
        self.last_item = 0.0
        self.last_edit = 0.0
        self.last_ids = {}
        self.lock = threading.Lock()


class Bot:
    def __init__(self, cfg):
        self.cfg = cfg
        self.state = self._load_state()
        self.tg = Telegram(cfg, good=self.state.get('tg_ip'))
        self.sessions = {}
        self.queue = []
        self.queue_lock = threading.Lock()
        self.cv = threading.Condition(self.queue_lock)
        self.offset = int(self.state.get('offset') or 0)
        self.agents = {}
        self.stop_all = threading.Event()
        try:
            self._cfg_mtime = os.path.getmtime(CONFIG_PATH)
        except OSError:
            self._cfg_mtime = None
        # Очередь отложенной отправки: её разбирает отдельный поток, поэтому
        # медленный ответ службы Telegram не задерживает приём сообщений.
        self.outq = []
        self.outq_lock = threading.Lock()
        self.outq_cv = threading.Condition(self.outq_lock)
        self.sender = threading.Thread(target=self._sender_loop, daemon=True)
        self.sender.start()
        # Отдельный сторож перечитывает настройки, как только их изменили
        # из мини-приложения — тогда правки применяются за пару секунд.
        self.watcher = threading.Thread(target=self._cfg_watch, daemon=True)
        self.watcher.start()

    # ---------- состояние ----------
    def _load_state(self):
        try:
            with open(self.cfg['state_file'], encoding='utf-8') as f:
                return json.load(f) or {}
        except Exception:
            return {}

    def _save_state(self):
        st = {'offset': self.offset, 'chats': self.state.get('chats') or {},
              'exports': self.state.get('exports') or {},
              'allowed': self.cfg.get('allowed') or [],
              'tg_ip': getattr(self.tg, 'good', '') or ''}
        path = self.cfg['state_file']
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            tmp = path + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(st, f, ensure_ascii=False, indent=2)
            os.replace(tmp, path)
        except Exception as e:
            log('состояние сохранить не удалось:', str(e)[:100])

    def agent(self, account):
        key = str(account)
        if key not in self.agents:
            self.agents[key] = Agent(self.cfg, key)
        return self.agents[key]

    def session(self, chat_id):
        key = str(chat_id)
        if key not in self.sessions:
            s = Session(chat_id)
            saved = (self.state.get('chats') or {}).get(key) or {}
            s.ai_chat_id = str(saved.get('ai_chat_id') or self.cfg.get('default_chat') or '')
            s.chat_title = str(saved.get('chat_title') or '')
            s.account = str(saved.get('account') or self.cfg.get('account') or '1')
            self.sessions[key] = s
        return self.sessions[key]

    def remember(self, s):
        chats = self.state.setdefault('chats', {})
        chats[str(s.chat_id)] = {'ai_chat_id': s.ai_chat_id, 'account': s.account,
                                 'chat_title': getattr(s, 'chat_title', '')}

    # ---------- доступ ----------
    def allowed(self, uid):
        return str(uid) in [str(x) for x in (self.cfg.get('allowed') or [])]

    # ---------- приём ----------
    def poll_forever(self):
        workers = max(1, int(self.cfg.get('workers') or 1))
        for i in range(workers):
            threading.Thread(target=self.worker, args=(i,), daemon=True).start()
        back = 2
        while not self.stop_all.is_set():
            wait = 4 if self._pending() else 25
            try:
                ups = self.tg.get_updates(self.offset, wait=wait) or []
                back = 2
                for u in ups:
                    self.offset = int(u.get('update_id', self.offset)) + 1
                    try:
                        self.handle_update(u)
                    except Exception as e:
                        log('обновление обработать не удалось:', str(e)[:150])
                if ups:
                    self._save_state()
                # запускаем задание только после удачного опроса: если связь
                # с Telegram оборвалась, часть пересылки ещё в очереди —
                # дождёмся её, а не стартуем с половины.
                self.settle_sweep()
            except TgError as e:
                log('опрос не удался:', str(e)[:150])
                if e.code == 409:
                    log('кто-то ещё читает очередь этого бота — выдерживаю паузу')
                    time.sleep(20)
                    continue
                time.sleep(back)
                back = min(30, back * 2)
            except Exception as e:
                log('опрос прервался:', str(e)[:150])
                time.sleep(5)

    # ---------- настройки на ходу ----------
    def _cfg_watch(self):
        """Лёгкий сторож: замечает правку настроек и заявки из мини-приложения."""
        while not self.stop_all.is_set():
            try:
                self.reload_cfg()
                self.process_inbox()
            except Exception as e:
                log('фоновая проверка не удалась:', str(e)[:100])
            time.sleep(3)

    def process_inbox(self):
        """Заявки из мини-приложения: сменить аккаунт и беседу у конкретного
        разговора. Файл пишет служба настроек, читает и убирает — сам бот,
        поэтому состояние по-прежнему пишет только он."""
        path = str(self.cfg.get('inbox_file') or '')
        if not path or not os.path.exists(path):
            return
        try:
            with open(path, encoding='utf-8') as f:
                d = json.load(f) or {}
        except Exception:
            return
        actions = d.get('actions') if isinstance(d, dict) else None
        for a in (actions or []):
            if not isinstance(a, dict) or not a.get('chat'):
                continue
            if str(a.get('do') or '') == 'history':
                try:
                    lim = int(a.get('limit') or 0)
                except (TypeError, ValueError):
                    lim = 0
                self.start_history(str(a.get('chat')), lim if lim > 0 else 100)
                log('из мини-приложения: выгрузка переписки в %s' % a.get('chat'))
                continue
            s = self.session(str(a.get('chat')))
            newacc = str(a.get('account') or '')
            if newacc and newacc != str(s.account):
                s.account = newacc
                s.ai_chat_id = ''
                s.chat_title = ''
                s.last_ids = {}
            s.ai_chat_id = str(a.get('ai_chat_id') or '')
            s.chat_title = str(a.get('title') or '')
            s.last_ids = {}
            self.remember(s)
            log('из мини-приложения: разговор %s — аккаунт %s, беседа %s' % (
                s.chat_id, s.account or '?', s.ai_chat_id or 'новая'))
        if actions:
            self._save_state()
        try:
            os.remove(path)
        except Exception:
            pass

    def reload_cfg(self):
        """Перечитываем файл настроек, если он изменился: правки из мини-приложения
        применяются без перезапуска. Работаем по ссылке на общий словарь."""
        try:
            m = os.path.getmtime(CONFIG_PATH)
        except OSError:
            return
        if m == self._cfg_mtime:
            return
        self._cfg_mtime = m
        new = load_config()
        before = (self.cfg.get('bot_token'), self.cfg.get('telegram_host'),
                  tuple(self.cfg.get('telegram_ips') or ()))
        self.cfg.update(new)
        after = (self.cfg.get('bot_token'), self.cfg.get('telegram_host'),
                 tuple(self.cfg.get('telegram_ips') or ()))
        if before != after:
            self.tg = Telegram(self.cfg, good=getattr(self.tg, 'good', None))
        log('настройки перечитаны')

    def post(self, fn, *args, **kw):
        """Отложенная отправка. Разбирает её отдельный поток, поэтому приём
        сообщений не ждёт медленный ответ Telegram."""
        with self.outq_lock:
            self.outq.append((fn, args, kw))
            self.outq_cv.notify()
        return True

    def _sender_loop(self):
        """Разбирает очередь отправки. Повторные попытки и паузы теперь внутри
        обёртки call_retry, поэтому здесь достаточно одной попытки: не копим
        вложенные повторы."""
        while not self.stop_all.is_set():
            with self.outq_lock:
                if not self.outq:
                    self.outq_cv.wait(1.0)
                    continue
                fn, args, kw = self.outq.pop(0)
            try:
                fn(*args, **kw)
            except TgError as e:
                if 'not modified' not in str(e).lower():
                    log('отправка не прошла: %s' % str(e)[:120])
            except Exception as e:
                log('отправка не прошла: %s' % str(e)[:120])

    def flush(self, seconds=6):
        """Дать очереди отправки договорить — нужно на один проход опроса."""
        end = time.time() + max(0.0, float(seconds))
        while time.time() < end and self.outq:
            time.sleep(0.2)
        return True

    def _pending(self):
        for s in self.sessions.values():
            if s.items and not s.running:
                return True
        return False

    def settle_sweep(self):
        now = time.time()
        settle = float(self.cfg.get('settle_seconds') or 6)
        due = []
        for s in list(self.sessions.values()):
            if s.running or not s.items:
                continue
            if now - s.last_item >= settle:
                due.append(s)
        for s in due:
            self.start_now(s)

    def handle_update(self, u):
        m = u.get('message')
        if not isinstance(m, dict):
            return
        if m.get('from', {}).get('is_bot'):
            return
        chat = m.get('chat') or {}
        chat_id = chat.get('id')
        uid = (m.get('from') or {}).get('id')
        if chat_id is None or uid is None:
            return
        text = m.get('text') or m.get('caption') or ''
        if text.startswith('/'):
            self.command(chat_id, uid, m, text)
            return
        if not self.allowed(uid):
            self.post(self.tg.send, chat_id, 'Доступ закрыт. Пришлите команду с кодом: /start <код>')
            return
        s = self.session(chat_id)
        low = text.strip().lower()
        if low in TRIGGERS and (s.items or s.running):
            self.start_now(s)
            return
        decided = self.collect(s, m, text)
        if decided == 'now':
            self.start_now(s)

    def command(self, chat_id, uid, m, text):
        parts = text.strip().split()
        cmd = parts[0][1:].split('@')[0].lower()
        args = parts[1:]
        s = self.session(chat_id)
        if cmd == 'start':
            if self.allowed(uid):
                self.post(self.tg.send, chat_id, 'На связи. Пришлите сообщения — можно сразу пачкой, в том числе пересланные. Я выполню по ним работу и пришлю результат.')
                return
            code = (args[0] if args else '')
            if code and code == str(self.cfg.get('access_code') or ''):
                allow = [str(x) for x in (self.cfg.get('allowed') or [])]
                if str(uid) not in allow:
                    allow.append(str(uid))
                self.cfg['allowed'] = allow
                save_config(self.cfg)
                self._save_state()
                log('доступ открыт для %s' % uid)
                self.post(self.tg.send, chat_id, 'Доступ открыт. Пришлите сообщения (в том числе пересланные) — выполню работу и пришлю результат. Справка: /help')
            else:
                self.post(self.tg.send, chat_id, 'Доступ закрыт. Пришлите команду с кодом: /start <код>')
            return
        if not self.allowed(uid):
            self.post(self.tg.send, chat_id, 'Доступ закрыт. Пришлите команду с кодом: /start <код>')
            return
        if cmd == 'help':
            self.post(self.tg.send, chat_id,
                'Как я работаю:\n'
                '• пришлите одно или несколько сообщений (можно пересланных) — соберу их вместе и выполню работу;\n'
                '• если сообщения приходят с задержкой, жду несколько секунд и потом беру в работу;\n'
                '• пришлите файл (документ, картинку, запись) — приложу его к заданию;\n'
                '• ответ показываю по мере появления, готовые файлы присылаю отдельно.\n\n'
                'Аккаунт и беседа:\n'
                '• /acc — список аккаунтов; /acc <имя пользователя> — работать под выбранным;\n'
                '• /chats — список бесед аккаунта; /chat <номер> — писать в выбранную; /new — начать новую;\n'
                '• /history — прислать сюда переписку беседы (последние 100; /history all — всю, /history 50 — только последние 50);\n'
                '• /app — открыть настройки бота кнопкой.\n\n'
                'Ещё: /go — начать сразу, /stop — прервать, /status — что сейчас делается, /id — мой номер.')
            return
        if cmd == 'id':
            self.post(self.tg.send, chat_id, 'Ваш номер: %s' % uid)
            return
        if cmd == 'new':
            s.ai_chat_id = ''
            s.chat_title = ''
            s.last_ids = {}
            s.items = []
            self.remember(s)
            self._save_state()
            self.post(self.tg.send, chat_id, 'Начал новую беседу — следующие сообщения уйдут в новую. Присылайте.')
            return
        if cmd in ('chats', 'list'):
            self.send_chats(s, chat_id)
            return
        if cmd in ('history', 'hist', 'история', 'выгрузка'):
            limit = 100
            arg = (args[0].lower() if args else '')
            if arg in ('all', 'все', 'всё', 'полностью'):
                limit = None
            elif arg.isdigit():
                limit = max(1, int(arg))
            self.start_history(chat_id, limit)
            return
        if cmd == 'chat':
            if not args:
                if s.ai_chat_id:
                    self.post(self.tg.send, chat_id,
                        'Текущая беседа: «%s» (%s).\nСмена: /chats — список, /chat <номер> — выбрать, /new — новая.'
                        % (s.chat_title or 'без названия', s.ai_chat_id))
                else:
                    self.post(self.tg.send, chat_id,
                        'Беседа пока не выбрана — начнётся с первым сообщением.\n'
                        'Выбрать готовую: /chats — список, /chat <номер>; новая: /new.')
                return
            self.select_chat(s, chat_id, ' '.join(args))
            return
        if cmd == 'acc':
            self.cmd_acc(s, chat_id, args)
            return
        if cmd in ('app', 'menu', 'settings'):
            url = str(self.cfg.get('app_url') or '')
            if not url:
                self.post(self.tg.send, chat_id, 'Приложение настройки ещё не подключено.')
                return
            tok = sign_app_token(self.cfg.get('bot_token') or '', chat_id)
            sep = '&' if '?' in url else '?'
            full = url + sep + 'c=' + urllib.parse.quote(tok)
            kb = {'inline_keyboard': [[{'text': '⚙️ Настройки бота', 'web_app': {'url': full}}]]}
            self.post(self.tg.call_retry, 'sendMessage',
                      {'chat_id': chat_id, 'text': 'Откройте настройки кнопкой ниже. '
                       'Если открыть отсюда, изменения можно применить прямо к этой беседе.',
                       'reply_markup': kb})
            return
        if cmd == 'status':
            if s.running:
                self.post(self.tg.send, chat_id, 'Сейчас выполняю задание. В очереди ещё: %d.' % len(s.items))
            elif s.items:
                self.post(self.tg.send, chat_id, 'Собрано сообщений: %d — запущу через %s с или по /go.' % (len(s.items), self.cfg.get('settle_seconds')))
            else:
                self.post(self.tg.send, chat_id, 'Свободен. Аккаунт %s, беседа %s.' % (
                    self.account_show(s.account),
                    ('«%s»' % s.chat_title) if s.ai_chat_id else 'не выбрана'))
            return
        if cmd == 'go':
            if s.items:
                self.start_now(s)
            else:
                self.post(self.tg.send, chat_id, 'Пока нечего выполнять — пришлите сообщения.')
            return
        if cmd == 'stop':
            if s.running:
                s.stop_flag.set()
                self.post(self.tg.send, chat_id, 'Останавливаю…')
            else:
                self.post(self.tg.send, chat_id, 'Сейчас ничего не выполняется.')
            return
        self.post(self.tg.send, chat_id, 'Такой команды не знаю. Справка: /help')

    # ---------- аккаунт и беседа ----------
    def account_show(self, account):
        for a in read_accounts():
            if str(a.get('id') or '') == str(account or ''):
                return account_hint(a)
        return 'аккаунт %s' % (account or '?')

    def cmd_acc(self, s, chat_id, args):
        accs = read_accounts()
        if not accs:
            accs = [{'id': str(x), 'label': '', 'name': ''} for x in (self.cfg.get('accounts') or ['1'])]
        if not args:
            lines = ['Аккаунты хранилища (переключение: /acc <имя пользователя>):']
            for a in accs:
                lines.append(account_hint(a, mark=('▶ ' if str(a.get('id')) == str(s.account) else '   ')))
            lines.append('Сейчас работаю под: ' + self.account_show(s.account))
            self.post(self.tg.send, chat_id, '\n'.join(lines))
            return
        a = account_match(' '.join(args), accs)
        if not a:
            self.post(self.tg.send, chat_id, 'Не нашёл аккаунт «%s». Возьмите имя из списка /acc.' % ' '.join(args))
            return
        if str(a.get('id')) != str(s.account):
            s.account = str(a.get('id'))
            # Беседы у каждого аккаунта свои — прежняя сюда не подходит.
            s.ai_chat_id = ''
            s.chat_title = ''
            s.last_ids = {}
        self.remember(s)
        self._save_state()
        self.post(self.tg.send, chat_id, 'Работаю под аккаунтом %s.\nБеседа: %s. Список бесед — /chats.' % (
            account_hint(a), ('«%s»' % s.chat_title) if s.ai_chat_id else 'начнётся с первым сообщением'))

    def chats(self, account):
        """Список бесед аккаунта: номер, название, время."""
        a = self.agent(account)
        q = {'app_id': 250528, 'web': 1, 'channel': 'dubox', 'clienttype': 0, 'lang': 'ru',
             'client': 'web', 'pass_version': '2.8', 'clientfrom': 'h5', 'page_size': 20, 'cursor': ''}
        raw = a.request('GET', '/ai/proxy/record/list?' + a.enc(q), timeout=60)
        d = json.loads(raw.decode('utf-8', 'ignore'))
        out = []
        for rec in (d.get('data') or {}).get('record_list') or []:
            r = (rec.get('record') if isinstance(rec, dict) else None) or rec
            if not isinstance(r, dict):
                continue
            ft = r.get('feature_type')
            if ft is not None and ft != 15:
                continue
            cid = str(r.get('record_id') or '')
            if not cid:
                continue
            out.append({'id': cid, 'title': str(r.get('title') or 'Беседа'), 't': int(r.get('time') or 0)})
        return out

    def send_chats(self, s, chat_id):
        try:
            chats = self.chats(s.account)
        except Exception as e:
            self.post(self.tg.send, chat_id, 'Список бесед не получил: ' + str(e)[:200])
            return
        s.last_chats = chats
        if not chats:
            self.post(self.tg.send, chat_id, 'В этом аккаунте бесед пока нет. Пришлите сообщение — начнём новую, или /new.')
            return
        lines = ['Беседы аккаунта %s (всего %d):' % (self.account_show(s.account), len(chats))]
        for i, c in enumerate(chats, 1):
            mark = '▶ ' if c['id'] == s.ai_chat_id else '   '
            when = time.strftime('%d.%m %H:%M', time.localtime(c['t'])) if c['t'] else ''
            lines.append('%s%d. %s  %s' % (mark, i, str(c['title'])[:60], when))
        lines.append('Писать в выбранную: /chat <номер>. Новая беседа: /new.')
        self.post(self.tg.send, chat_id, '\n'.join(lines))

    def select_chat(self, s, chat_id, q):
        chats = getattr(s, 'last_chats', []) or []
        if not chats:
            try:
                chats = self.chats(s.account)
            except Exception as e:
                self.post(self.tg.send, chat_id, 'Список бесед не получил: ' + str(e)[:200])
                return
            s.last_chats = chats
        pick = None
        qs = str(q or '').strip()
        if qs.isdigit() and 1 <= int(qs) <= len(chats):
            pick = chats[int(qs) - 1]
        if pick is None and qs:
            low = qs.lower()
            for c in chats:
                if low in str(c['title']).lower() or str(c['id']).startswith(qs):
                    pick = c
                    break
        if pick is None:
            self.post(self.tg.send, chat_id, 'Не нашёл беседу «%s». Возьмите номер из списка /chats.' % qs)
            return
        s.ai_chat_id = pick['id']
        s.chat_title = pick['title']
        self.remember(s)
        self._save_state()
        self.post(self.tg.send, chat_id, 'Теперь пишу в беседу «%s».\nСледующие сообщения уйдут в неё.' % pick['title'])

    # ---------- выгрузка переписки ----------
    def fetch_history(self, account, chat_id, page_size=50, max_pages=100):
        """Все сообщения беседы, от старых к новым."""
        a = self.agent(account)
        pages = []
        page = 1
        while page <= max_pages:
            q = {'app_id': 250528, 'web': 1, 'channel': 'dubox', 'clienttype': 0, 'lang': 'ru',
                 'client': 'web', 'pass_version': '2.8', 'clientfrom': 'h5', 'client_source': 1,
                 'language': 'ru', 'chat_id': chat_id, 'page_no': page, 'page_size': page_size,
                 'create_time': int(time.time() * 1000)}
            raw = a.request('GET', '/ai/proxy/agent/messagelist?' + a.enc(q), timeout=90)
            d = json.loads(raw.decode('utf-8', 'ignore'))
            data = d.get('data') or {}
            part = data.get('message_list') or []
            if not part:
                break
            pages.append(part)
            if not data.get('has_more'):
                break
            page += 1
        got = []
        for block in reversed(pages):
            got.extend(block)
        return got

    def _fetch_answer(self, agent, msg, cap=3 * 1024 * 1024):
        """Ответ нейросети служба хранит отдельным потоком — достаём из него текст."""
        try:
            obj = json.loads(str(msg.get('data') or '{}'))
        except Exception:
            return ''
        url = str(obj.get('allURL') or '')
        if not url or obj.get('is_success') is False:
            return ''
        try:
            raw = agent.fetch(url, limit=cap).decode('utf-8', 'ignore')
        except Exception:
            return ''
        parts = []
        for line in raw.split('\n'):
            line = line.strip()
            if not line.startswith('{'):
                continue
            try:
                res = json.loads(line).get('result')
            except Exception:
                continue
            if isinstance(res, str):
                res = _jloads(res)
            if not isinstance(res, dict):
                continue
            if str(res.get('object')) != 'content' or str(res.get('type')) != 'text':
                continue
            if res.get('delta') is not True:
                continue
            piece = str(res.get('text') or '')
            if piece:
                parts.append(piece)
        return ''.join(parts).strip()

    def _hist_head(self, msg):
        """Подпись сообщения беседы: когда и от кого."""
        who = 'Вы' if str(msg.get('role') or '') == 'user' else 'Нейросеть'
        when = ''
        try:
            stamp = int(msg.get('ctime') or msg.get('query_time') or 0)
            if stamp:
                when = time.strftime('%d.%m %H:%M', time.localtime(stamp))
        except Exception:
            when = ''
        return ('%s · %s' % (when, who)) if when else who

    def _hist_body(self, msg, agent=None):
        """Текст сообщения (ответ нейросети лежит в отдельном потоке)."""
        text = str(msg.get('content') or '').strip()
        if not text and agent is not None and str(msg.get('role') or '') != 'user':
            text = self._fetch_answer(agent, msg)
        if not text:
            cnt = len(msg.get('attachments') or [])
            if not cnt:
                return ''
            text = '[вложение: %d]' % cnt
        return text

    def _hist_piece(self, msg, agent=None):
        """Одно сообщение беседы в двух видах: с разметкой и без."""
        text = self._hist_body(msg, agent)
        if not text:
            return None
        head = self._hist_head(msg)
        return ('<b>%s</b>\n%s' % (esc_html(head, quote=False), to_tg_html(text)),
                '%s\n%s' % (head, to_plain(text)))

    def _export_clear(self, chat_id):
        """Убираем сообщения прошлой выгрузки в этом разговоре."""
        ex = self.state.get('exports') or {}
        ids = list(ex.get(str(chat_id)) or [])
        for mid in ids:
            self.tg.delete(chat_id, mid)
            time.sleep(0.12)
        if ids:
            ex.pop(str(chat_id), None)
            self.state['exports'] = ex
            self._save_state()
        return len(ids)

    def _export_save(self, chat_id, ids):
        ex = self.state.setdefault('exports', {})
        ex[str(chat_id)] = [int(i) for i in ids if i][-3000:]
        self._save_state()

    def _send_hist_one(self, chat_id, html, plain):
        """Одно сообщение беседы — отдельным сообщением. Возвращает его номер."""
        for mode, payload in (('HTML', html), (None, plain)):
            try:
                r = self.tg.send(chat_id, payload, parse_mode=mode)
                return (r or {}).get('message_id') if isinstance(r, dict) else None
            except Exception as e:
                if 'not modified' in str(e).lower():
                    return None
        log('сообщение истории не ушло в %s' % chat_id)
        return None

    def send_history(self, s, chat_id, limit=None):
        """Выгружаем переписку беседы: каждое сообщение — отдельным сообщением."""
        if not s.account:
            self.post(self.tg.send, chat_id, 'Сначала выберите аккаунт: /acc <имя пользователя>.')
            return
        if not s.ai_chat_id:
            self.post(self.tg.send, chat_id, 'Сначала выберите беседу: /chats — список, /chat <номер>.')
            return
        title = s.chat_title or s.ai_chat_id
        ids = []
        head_id = self._send_hist_one(
            chat_id,
            '<b>Собираю переписку беседы «%s»…</b>' % esc_html(title, quote=False),
            'Собираю переписку беседы «%s»…' % title)
        if head_id:
            ids.append(head_id)
        # Прежнюю выгрузку убираем, чтобы выложить переписку заново.
        self._export_clear(chat_id)
        agent = self.agent(s.account)
        msgs = self.fetch_history(s.account, s.ai_chat_id)
        if not msgs:
            self.post(self.tg.send, chat_id, 'В беседе «%s» сообщений не нашёл.' % title)
            return
        total = len(msgs)
        if limit and limit > 0:
            msgs = msgs[-limit:]
        shown = len(msgs)
        head_txt = 'Переписка беседы «%s»: %d %s%s' % (
            title, shown, _plural(shown, 'сообщение', 'сообщения', 'сообщений'),
            '' if shown >= total else ' (последние)')
        if head_id:
            try:
                self.tg.edit(chat_id, head_id, head_txt)
            except Exception:
                pass
        sent = [0]

        def one(html, plain):
            mid = self._send_hist_one(chat_id, html, plain)
            if mid:
                ids.append(mid)
                sent[0] += 1
            time.sleep(0.5)

        for m in msgs:
            piece = self._hist_piece(m, agent)
            if not piece:
                continue
            h, p = piece
            if len(h) <= 3800:
                one(h, p)
                continue
            head = self._hist_head(m)
            for i, chunk in enumerate(split_chunks(self._hist_body(m, agent), 3400)):
                pre = ('<b>%s</b>\n' % esc_html(head, quote=False)) if i == 0 else ''
                pre_plain = (head + '\n') if i == 0 else ''
                one(pre + to_tg_html(chunk), pre_plain + to_plain(chunk))
        one('— конец переписки —', '— конец переписки —')
        try:
            self._export_save(chat_id, ids)
        except Exception as e:
            log('список выгрузки сохранить не удалось:', str(e)[:100])
        log('выгрузка беседы в %s: %d сообщений' % (chat_id, sent[0]))

    def start_history(self, chat_id, limit=None):
        threading.Thread(target=self._history_worker, args=(str(chat_id), limit), daemon=True).start()

    def _history_worker(self, chat_id, limit):
        try:
            self.send_history(self.session(chat_id), chat_id, limit)
        except Exception as e:
            log('выгрузка истории не удалась:', str(e)[:160])
            self.post(self.tg.send, chat_id, 'Не удалось выгрузить историю: ' + str(e)[:160])

    # ---------- сбор ----------
    def collect(self, s, m, text):
        item = None
        doc = (m.get('document') or m.get('audio') or m.get('voice') or m.get('video')
               or m.get('animation') or m.get('video_note') or m.get('sticker'))
        photos = m.get('photo')
        if doc:
            base = doc.get('file_name') or _default_media_name(m)
            item = {'kind': 'file', 'file_id': doc.get('file_id'), 'file_name': base,
                    'text': text or '', 'size': doc.get('file_size') or 0}
        elif photos:
            best = max(photos, key=lambda p: p.get('file_size') or p.get('width') or 0)
            item = {'kind': 'file', 'file_id': best.get('file_id'), 'file_name': '',
                    'is_photo': True, 'text': text or '', 'size': best.get('file_size') or 0}
        if item is None and text:
            item = {'kind': 'text', 'text': text}
        if item is None:
            return
        with s.lock:
            s.items.append(item)
            s.last_item = time.time()
            n = len(s.items)
        log('собрал %d: вид %s, «%s»' % (n, item.get('kind'), str(item.get('text') or item.get('file_name') or '').replace('\n', ' ')[:70]))
        if not s.running:
            self.status(s, n)
        if n >= int(self.cfg.get('max_batch') or 60) and not s.running:
            return 'now'

    def status(self, s, n):
        """Подсказка «собрал N». Отправку выносим в очередь: сообщения
        приходят вереницей, а ждать ответ Telegram на каждое нельзя."""
        s.status_text = ('Собрал сообщений: %d. Запущу через %s с — или пришлите /go.'
                         % (n, self.cfg.get('settle_seconds')))
        if s.status_queued:
            return
        s.status_queued = True
        self.post(self._status_do, s)

    def _status_do(self, s):
        s.status_queued = False
        txt = s.status_text or ''
        try:
            if s.status_id is None:
                r = self.tg.send(s.chat_id, txt)
                if s.status_id is None:
                    s.status_id = (r or {}).get('message_id')
            else:
                self.tg.edit(s.chat_id, s.status_id, txt)
        except Exception as e:
            if 'not modified' not in str(e).lower():
                log('подсказку показать не вышло:', str(e)[:120])
        s.last_edit = time.time()

    def start_now(self, s):
        with s.lock:
            if s.running or not s.items:
                return
            s.running = True
        with self.queue_lock:
            self.queue.append(s)
            self.cv.notify()

    def worker(self, n):
        while not self.stop_all.is_set():
            with self.queue_lock:
                if not self.queue:
                    self.cv.wait(1.0)
                    continue
                s = self.queue.pop(0)
            try:
                self.run_task(s)
            except Exception as e:
                log('задание упало:', str(e)[:200])
                try:
                    self.tg.send(s.chat_id, 'Не вышло выполнить задание: ' + str(e)[:300])
                except Exception:
                    pass
            finally:
                with s.lock:
                    s.running = False
                # Если во время задания пришли новые сообщения, не стартуем
                # сразу — пусть сработает обычное ожидание тишины.

    # ---------- выполнение ----------
    def run_task(self, s):
        with s.lock:
            items = list(s.items)
            s.items = []
            s.stop_flag.clear()
        if not items:
            return
        if not self.cfg.get('single_chat', True):
            # Настройка выключена: каждый заход начинается с новой беседы.
            s.ai_chat_id = ''
            s.chat_title = ''
            s.last_ids = {}
        log('задание: записей %d (текст %d, файл %d), беседа %s, аккаунт %s' % (
            len(items), len([x for x in items if x.get('kind') == 'text']),
            len([x for x in items if x.get('kind') != 'text']), s.ai_chat_id or 'новая', s.account))
        agent = self.agent(s.account)
        cap = max(1, int(self.cfg.get('max_files') or 10))
        stamp = time.strftime('%y%m%d-%H%M%S')

        def download(it):
            f = self.tg.get_file(it.get('file_id')) or {}
            return self.tg.download(f.get('file_path') or '')

        content, files, limits, nfiles = _collect_task(items, download)
        if nfiles:
            log('к заданию приложено файлов: %d из %d' % (len(files), nfiles))

        atts = []

        def send_parts():
            # Запасной путь: шлём файлы частями в одну и ту же беседу.
            nonlocal content
            chat0 = s.ai_chat_id or None
            first0 = not bool(s.ai_chat_id)
            up = []
            for (i, name, data) in files:
                try:
                    up.append((i, name, agent.upload('%s_%02d_%s' % (stamp, i, name), data)))
                except Exception as e2:
                    limits.append('%s (%s)' % (name, str(e2)[:70]))
            groups = [up[k:k + cap] for k in range(0, len(up), cap)]
            try:
                self.tg.send(s.chat_id, 'Файлов %d — передаю их агенту частями (%d).' % (len(up), len(groups)))
            except Exception:
                pass
            for gi, g in enumerate(groups, 1):
                names = '; '.join('№%d %s' % (k + 1, nm) for k, (_, nm, _) in enumerate(g))
                part = 'Часть %d из %d. Приложены вложения %s.' % (gi, len(groups), names)
                part += (' Пока ничего не выполняй — задание придёт отдельным сообщением.'
                         if gi < len(groups) else ' Больше вложений не будет.')
                try:
                    nc = self.ask_quiet(agent, part,
                                        [{'doc_id': fs, 'source': ''} for (_, _, fs) in g], chat0, first0)
                    if nc:
                        chat0 = nc
                    first0 = False
                except Exception as e2:
                    log('часть вложений %d не ушла: %s' % (gi, str(e2)[:150]))
            if chat0 and not s.ai_chat_id:
                s.ai_chat_id = str(chat0)
                self.remember(s)
            if content:
                content += '\n\n[Вложение: файлов %d, идут по порядку — %s]' % (len(up), _manifest(files))

        if files and len(files) <= cap:
            for (i, name, data) in files:
                try:
                    fs = agent.upload('%s_%02d_%s' % (stamp, i, name), data)
                except Exception as e:
                    limits.append('%s (%s)' % (name, str(e)[:70]))
                    continue
                atts.append({'doc_id': fs, 'source': ''})
            if content and atts:
                content += '\n\n[Вложение: файлов %d, идут по порядку — %s]' % (len(atts), _manifest(files))
        elif files and bool(self.cfg.get('zip_batch', True)):
            # Файлов больше, чем служба принимает к одному вопросу: сворачиваем
            # их в один архив — так же, как это делает страница при выборе >10 файлов.
            try:
                zname, zdata = _make_zip(files, stamp)
                fs = agent.upload(zname, zdata)
                atts.append({'doc_id': fs, 'source': ''})
                if content:
                    content += '\n\n[Файлы приложены одним архивом «%s» (файлов %d), внутри по порядку — %s]' % (
                        zname, len(files), _manifest(files))
                log('файлов %d — свернул в архив %s (%d байт)' % (len(files), zname, len(zdata)))
            except Exception as e:
                log('архив собрать не удалось: %s' % str(e)[:150])
                send_parts()
        elif files:
            # Сворачивание в архив выключено — передаём файлы частями.
            send_parts()

        if content and limits:
            content += '\n\n[Не удалось приложить: %s]' % ', '.join(limits)
        if not content and atts:
            content = 'Посмотри приложенные файлы и скажи, что в них.'
        if not content:
            self.final_note(s, 'Нечего выполнять — в сообщениях нет ни текста, ни файлов.')
            return
        lead = str(self.cfg.get('lead_in') or '').strip()
        if lead:
            content = lead + '\n\n' + content
        col = Collector()
        self.stream_show(s, col, agent, content, atts, s.ai_chat_id or None, not bool(s.ai_chat_id))
        self.finish(s, agent, col, items)

    def ask_quiet(self, agent, content, atts, chat, first):
        """Вспомогательный заход к агенту без показа ответа в Telegram."""
        col = Collector()
        idle = float(self.cfg.get('idle_seconds') or 90)
        agent.stream(col, content, atts, chat, first, None, threading.Event(), idle, None)
        return str(col.ids.get('echat_id') or col.ids.get('chat_id') or chat or '')

    def stream_show(self, s, col, agent, content, atts, chat=None, first=None):
        s.stop_flag.clear()
        idle = float(self.cfg.get('idle_seconds') or 90)
        state = {'text': ''}

        def show(force=False):
            now = time.time()
            if not force and now - s.last_edit < 1.3:
                return
            s.last_edit = now
            body = (state['text'] or '').strip() or 'Думаю над заданием…'
            body = to_plain(body)[:4000]
            try:
                if s.status_id:
                    self.tg.edit(s.chat_id, s.status_id, body)
                else:
                    r = self.tg.send(s.chat_id, body)
                    s.status_id = (r or {}).get('message_id')
            except TgError as e:
                if 'not modified' in str(e).lower():
                    return
                log('показ ответа не удался:', str(e)[:120])

        def growth(piece):
            state['text'] = col.answer
            show()

        if s.status_id is None:
            try:
                r = self.tg.send(s.chat_id, 'Взял в работу. Думаю над заданием…')
                s.status_id = (r or {}).get('message_id')
            except Exception as e:
                log('сообщение о начале не ушло:', str(e)[:120])
        if chat is None:
            chat = s.ai_chat_id or None
        if first is None:
            first = not bool(s.ai_chat_id)
        try:
            agent.stream(col, content, atts, chat, first, None, s.stop_flag,
                         idle, growth)
        except TgError as e:
            log('первый заход к агенту не удался:', str(e)[:150])
            ids = {'query_id': col.ids.get('equery_id') or col.ids.get('query_id'),
                   'message_id': col.ids.get('message_id')}
            if ids.get('query_id') or ids.get('message_id'):
                try:
                    agent.stream(col, content, atts, chat, False, ids, s.stop_flag,
                                 idle, growth)
                except TgError as e2:
                    col.error = col.error or str(e2)[:200]
            else:
                col.error = col.error or str(e)[:200]
        state['text'] = col.answer
        cid = str(col.ids.get('echat_id') or col.ids.get('chat_id') or '')
        if cid:
            s.ai_chat_id = cid
        s.last_ids = {'chat_id': s.ai_chat_id,
                      'query_id': col.ids.get('equery_id') or col.ids.get('query_id'),
                      'message_id': col.ids.get('message_id')}
        if s.ai_chat_id:
            self.remember(s)

    def finish(self, s, agent, col, items):
        answer = col.answer
        note = ''
        if col.error:
            note = 'Агент сообщил: ' + col.error
        if not answer and not note:
            note = 'Ответа не получил. Попробуйте ещё раз или /new.'
        files = self.pick_files(col, s, agent) if self.cfg.get('send_files', True) else []
        if answer:
            chunks = split_chunks(answer)
            self.edit_final(s, chunks[0])
            for extra in chunks[1:]:
                self.send_md(s.chat_id, extra)
        elif note:
            self.edit_final(s, note)
        if note and answer:
            try:
                self.tg.send(s.chat_id, note)
            except Exception:
                pass
        if files:
            sent = 0
            for url, name in files:
                try:
                    data = agent.fetch(url)
                    self.tg.send_document(s.chat_id, name, data)
                    sent += 1
                except TgError as e:
                    try:
                        self.tg.send(s.chat_id, 'Файл «%s» приложу ссылкой: %s (%s)' % (name, url[:200], str(e)[:60]))
                    except Exception:
                        pass
                except Exception as e:
                    try:
                        self.tg.send(s.chat_id, 'Файл «%s» не удалось забрать: %s' % (name, str(e)[:80]))
                    except Exception:
                        pass
            if sent:
                log('готовых файлов отправил: %d' % sent)
        # Подтягиваем настоящее название беседы — оно нужно для /chat и /chats.
        if s.ai_chat_id and not s.chat_title:
            try:
                for c in self.chats(s.account):
                    if c['id'] == s.ai_chat_id:
                        s.chat_title = c['title']
                        self.remember(s)
                        break
            except Exception:
                pass
        s.status_id = None
        s.last_edit = 0.0

    def send_md(self, chat_id, text):
        """Отправляет кусок ответа с разметкой, а при отказе — чистым текстом."""
        body = str(text or '')[:3500]
        if not body.strip():
            return
        for mode, payload in (('HTML', to_tg_html(body)), (None, to_plain(body))):
            try:
                self.tg.send(chat_id, payload, parse_mode=mode)
                return
            except TgError as e:
                if 'not modified' in str(e).lower():
                    return
            except Exception:
                pass

    def edit_final(self, s, text):
        body = text[:3500] if text else 'Готово'
        for mode, payload in (('HTML', to_tg_html(body)), (None, to_plain(body))):
            try:
                if s.status_id:
                    self.tg.edit(s.chat_id, s.status_id, payload, parse_mode=mode)
                else:
                    r = self.tg.send(s.chat_id, payload, parse_mode=mode)
                    s.status_id = (r or {}).get('message_id')
                return
            except TgError as e:
                if 'not modified' in str(e).lower():
                    return
                log('итоговый показ не удался (%s): %s' % (mode, str(e)[:100]))
            except Exception as e:
                log('итоговый показ не удался: %s' % str(e)[:100])

    def final_note(self, s, text):
        try:
            if s.status_id:
                self.tg.edit(s.chat_id, s.status_id, text)
            else:
                self.tg.send(s.chat_id, text)
        except Exception:
            pass
        s.status_id = None

    def pick_files(self, col, s, agent):
        """Готовые файлы агента: у каждой записи есть либо прямой адрес, либо
        номер, по которому адрес надо спросить. Имя берём понятное, а если в
        адресе вместо имени только отпечаток — пытаемся взять его из ответа."""
        out = []
        seen = []
        cap = max(1, int(self.cfg.get('max_out_files') or 30))
        for it in col.files or []:
            url = ''
            if it.get('url'):
                url = str(it['url'])
            else:
                try:
                    url = agent.file_link(it, s.last_ids.get('chat_id'), s.last_ids.get('query_id'))
                except Exception:
                    url = ''
            if not url:
                continue
            ext = _ext_of(url)
            name = _safe_name(it.get('filename') or it.get('name') or '')
            if not name or name == 'файл':
                name = _name_from_url(url, ext)
                better = _name_from_answer(col.answer, ext)
                if better:
                    name = better
            name = _safe_name(name)
            if name in seen:
                continue
            seen.append(name)
            out.append((url, name))
            if len(out) >= cap:
                log('готовых файлов больше предела показа: %d' % len(col.files or []))
                break
        return out


# --------------------------------------------------------------- проверка

def check(cfg):
    ok = True
    log('настройки:', CONFIG_PATH)
    log('ключ бота:', 'задан' if cfg.get('bot_token') else 'НЕ ЗАДАН')
    log('доступ разрешён для:', cfg.get('allowed') or 'никого (нужен код)')
    tok = Telegram(cfg)
    try:
        if cfg.get('bot_token'):
            me = tok.call('getMe', {}, timeout=30)
            log('бот представлен:', '@' + str((me or {}).get('username')))
        else:
            try:
                tok.call('getMe', {}, timeout=30)
            except TgError as e:
                if e.code in (401, 404):
                    log('служба Telegram доступна (ключ пока не задан)')
                else:
                    raise
    except Exception as e:
        ok = False
        log('связи с Telegram нет:', str(e)[:160])
    if cfg.get('site_password'):
        try:
            a = Agent(cfg, cfg.get('account') or '1')
            q = {'app_id': 250528, 'web': 1, 'channel': 'dubox', 'clienttype': 0, 'lang': 'ru',
                 'client': 'web', 'pass_version': '2.8', 'clientfrom': 'h5', 'page_size': 1, 'cursor': ''}
            raw = a.request('GET', '/ai/proxy/record/list?' + a.enc(q), timeout=60)
            d = json.loads(raw.decode('utf-8', 'ignore'))
            n = len((d.get('data') or {}).get('record_list') or [])
            log('агент отвечает, бесед в аккаунте:', n, '(проверка лишних бесед не создаёт)')
        except Exception as e:
            ok = False
            log('агент не ответил:', str(e)[:160])
    else:
        ok = False
        log('не задан пароль доступа к нашему серверу')
    return ok


def main(argv):
    cfg = load_config()
    if '--check' in argv:
        return 0 if check(cfg) else 1
    if '--once' in argv:
        b = Bot(cfg)
        ups = b.tg.get_updates(b.offset, wait=0)
        for u in ups:
            b.offset = int(u.get('update_id', 0)) + 1
            b.handle_update(u)
        b.flush(seconds=8)
        b._save_state()
        log('прошёл один опрос:', len(ups), 'сообщений')
        return 0
    bot = Bot(cfg)
    log('бот запущен в', CONFIG_PATH)
    try:
        bot.poll_forever()
    except KeyboardInterrupt:
        pass
    finally:
        bot.stop_all.set()
        log('бот остановлен')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
