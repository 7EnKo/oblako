#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Публичные ссылки на файлы облака.

Ссылка открывается без пароля сайта: доступ закрывает только сама метка и её
срок. В адресе нет слов, из-за которых ссылки срезают блокировщики рекламы
(share, pshare, share_id). Файл берёт служба показа, которая уже умеет
отдавать файлы с печенками аккаунта, — своей работы с чужими ключами здесь нет.

Адреса одной и той же ссылки:
  /s/<метка>   — страница предпросмотра (без пароля)
  /f/<метка>   — сам файл, на скачивание (без пароля, годится для копирования)
  /v/<метка>   — те же байты, но для показа внутри страницы
  /mint        — выдача ссылки (только по паролю сайта, зовётся из клиента)
"""
import base64
import hashlib
import hmac
import html as _h
import json
import os
import re
import time
import urllib.error
import urllib.parse
import sys
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = 8793
KEY_FILE = '/etc/tb-share.key'
VIEW = 'http://127.0.0.1:8790'          # служба показа: умеет отдать файл
TTL_HOURS = 6 * 24                      # срок ссылки по умолчанию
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
        for pref, act in (('/s/', 'page'), ('/v/', 'view'), ('/f/', 'file')):
            if not path.startswith(pref):
                continue
            tok = path[len(pref):].split('/')[0].strip()
            if not tok:
                return self._out(404, 'Ссылка не подходит.\n', 'text/plain; charset=utf-8')
            p = check(tok)
            if not p:
                return self._out(403, 'Ссылка не подходит или срок её истёк.\n',
                                 'text/plain; charset=utf-8')
            if act == 'page':
                return self._page(tok, p, sp.query)
            return self._relay(p, _q(sp.query, 'entry'), inline=(act == 'view'))
        return self._out(404, 'Нет такой страницы.\n', 'text/plain; charset=utf-8')

    def do_POST(self):
        sp = urllib.parse.urlsplit(self.path)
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
        tok = sign({'u': u, 'name': name, 'size': size, 'exp': exp})
        host = (self.headers.get('Host') or 'ai.konstant.tech').split(':')[0]
        base = 'https://' + host
        return self._out(200, json.dumps({'errno': 0, 'url': base + '/s/' + tok,
                                          'dl': base + '/f/' + tok, 'exp': exp},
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

    # ----- страница предпросмотра -----

    def _page(self, tok, p, query):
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

        if kind == 'archive' and entry:
            d = _view_json('/piece', p['u'], nm, {'entry': entry})
            text = (d or {}).get('text') or ''
            if not text:
                note = 'Эту запись не покажем — её можно скачать.'

        # ----- что показать -----
        body = ''
        if kind == 'image':
            body = ('<p class="note">Если картинка не показалась — скачайте её кнопкой «Скачать».</p>'
                    '<img class="media" src="/v/%s" alt="%s">' % (tok, e_nm))
        elif kind == 'video':
            body = ('<video class="media" controls playsinline preload="metadata" src="/v/%s"></video>'
                    '<p class="note">Если видео не запускается — скачайте его кнопкой «Скачать».</p>' % tok)
        elif kind == 'audio':
            body = ('<audio controls src="/v/%s"></audio>'
                    '<p class="note">Если звук не играет — скачайте файл кнопкой «Скачать».</p>' % tok)
        elif kind == 'pdf':
            body = '<iframe class="pdf" src="/v/%s" title="%s"></iframe>' % (tok, e_nm)
        elif kind == 'text':
            if text:
                body = '<pre class="code">%s</pre>' % _h.escape(text)
                if nxt:
                    body += ('<p class="note">Показано начало%s. '
                             '<a class="btn" href="/s/%s?from=%s">Показать продолжение</a></p>'
                             % ((' из ' + _sz(total)) if _sz(total) else '', tok, _h.escape(str(nxt))))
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
                    rows += ('<div class="rowwrap"><a class="row%s" href="/s/%s?entry=%s">'
                             '<span class="ext2">%s</span><span class="nm2">%s</span>'
                             '<span class="sz">%s</span></a>'
                             '<a class="dlc" href="/f/%s?entry=%s">скачать</a></div>'
                             % (' on' if n2 == entry else '', tok, enc,
                                _h.escape((_ext(n2) or 'файл').upper()[:4]), _h.escape(n2),
                                _sz(e.get('size')), tok, enc))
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

        host = (self.headers.get('Host') or 'ai.konstant.tech').split(':')[0]
        direct = 'https://' + host + '/f/' + tok
        till = time.strftime('%d.%m.%Y %H:%M', time.localtime(exp)) if exp else ''
        openbtn = ('<a class="btn" href="/v/%s" target="_blank" rel="noreferrer">Открыть отдельно</a>'
                   % tok) if kind in ('image', 'video', 'audio', 'pdf') else ''

        page = PAGE.format(
            title=e_nm, ext=_h.escape(ext), name=e_nm,
            kind=_h.escape(LABEL.get(kind, 'файл')) + ((' · ' + _sz(total)) if _sz(total) else ''),
            tok=tok, body=body, openbtn=openbtn, direct=_h.escape(direct), till=_h.escape(till))
        return self._out(200, page, 'text/html; charset=utf-8',
                         {'X-Content-Type-Options': 'nosniff',
                          'Referrer-Policy': 'no-referrer',
                          'X-Robots-Tag': 'noindex, nofollow'})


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
  <div class="mini">Ссылка действует до {till}.</div>
</div>
</div></div></body></html>
"""


if __name__ == '__main__':
    ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
