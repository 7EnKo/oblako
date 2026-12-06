#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Мини-приложение «Настройки бота».

Небольшая служба рядом с ботом: отдаёт страничку настроек, которую Telegram
открывает как мини-приложение, и маленькое API к ней. Меняет только общие
настройки бота — аккаунт и беседу по умолчанию, пределы и текст-подводку.
Файл настроек бота подхватывает изменения на ходу, перезапуск не нужен.

Слушает только 127.0.0.1; наружу выводит nginx.

Запуск: tb-bot-admin.py            — обслуживать на 127.0.0.1:8794
        tb-bot-admin.py --check    — показать, что видит служба (без запуска)
"""

import hashlib
import hmac
import importlib.util
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs

BOT_PATH = os.environ.get('TB_BOT_PATH', '/usr/local/bin/tb-bot.py')
PORT = int(os.environ.get('TB_ADMIN_PORT', '8794'))
AUTH_MAX_AGE = 24 * 3600
LOCK = threading.Lock()


def _load_bot():
    spec = importlib.util.spec_from_file_location('tbbot', BOT_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


BOT = _load_bot()


# ---------------------------------------------------------------- данные бота

def accounts_list():
    accs = BOT.read_accounts() or []
    if accs:
        return accs
    cfg = BOT.load_config()
    return [{'id': str(x), 'label': '', 'name': ''} for x in (cfg.get('accounts') or [])]


def settings_view():
    cfg = BOT.load_config()
    return {
        'account': str(cfg.get('account') or '1'),
        'default_chat': str(cfg.get('default_chat') or ''),
        'max_files': int(cfg.get('max_files') or 10),
        'max_out_files': int(cfg.get('max_out_files') or 30),
        'settle_seconds': int(cfg.get('settle_seconds') or 8),
        'lead_in': str(cfg.get('lead_in') or ''),
        'allowed': [str(x) for x in (cfg.get('allowed') or [])],
    }


def status_view():
    st = {}
    try:
        with open(str(BOT.load_config().get('state_file')), encoding='utf-8') as f:
            st = json.load(f) or {}
    except Exception:
        st = {}
    return {
        'tg_ip': str(st.get('tg_ip') or ''),
        'chats': len(st.get('chats') or {}),
        'active': True,
    }


def chats_of(account):
    cfg = BOT.load_config()
    ag = BOT.Agent(cfg, str(account))
    q = {
        'app_id': 250528, 'web': 1, 'channel': 'dubox', 'clienttype': 0,
        'lang': 'ru', 'client': 'web', 'pass_version': '2.8', 'clientfrom': 'h5',
        'page_size': 50, 'cursor': '',
    }
    raw = ag.request('GET', '/ai/proxy/record/list?' + ag.enc(q), timeout=60)
    d = json.loads(raw.decode('utf-8', 'ignore'))
    out = []
    for it in ((d.get('data') or {}).get('record_list') or []):
        rec = it.get('record') or {}
        rid = rec.get('record_id') or it.get('record_id')
        if not rid:
            continue
        ft = it.get('feature_type', rec.get('feature_type'))
        if ft is not None and int(ft or 0) != 15:
            continue
        out.append({'id': str(rid), 'title': str(rec.get('title') or 'без названия'),
                    'time': rec.get('time') or it.get('time') or 0})
    return out


def apply_settings(patch):
    cfg = BOT.load_config()
    ids = {str(a.get('id')) for a in accounts_list()}
    changed = []

    def as_int(key, lo, hi):
        try:
            v = int(patch.get(key))
        except (TypeError, ValueError):
            return None
        return max(lo, min(hi, v))

    if 'account' in patch:
        v = str(patch.get('account') or '')
        if v and (not ids or v in ids):
            cfg['account'] = v
            changed.append('account')
    if 'default_chat' in patch:
        v = str(patch.get('default_chat') or '')
        if v == '' or v.isalnum():
            cfg['default_chat'] = v
            changed.append('default_chat')
    for key, lo, hi in (('max_files', 1, 200), ('max_out_files', 1, 200),
                        ('settle_seconds', 2, 120)):
        if key in patch:
            v = as_int(key, lo, hi)
            if v is not None:
                cfg[key] = v
                changed.append(key)
    if 'lead_in' in patch:
        cfg['lead_in'] = str(patch.get('lead_in') or '')[:1000]
        changed.append('lead_in')
    if 'allowed' in patch:
        raw = patch.get('allowed') or []
        if isinstance(raw, str):
            raw = [x for x in raw.replace(',', ' ').split()]
        cfg['allowed'] = [str(x).strip() for x in raw if str(x).strip().isdigit()]
        changed.append('allowed')

    if changed:
        BOT.save_config(cfg)
    return settings_view(), changed


# ---------------------------------------------------------------- проверка входа

def verify(init_data):
    """Проверяем подпись Telegram и свежесть — иначе посторонний не пройдёт."""
    if not init_data:
        return None
    try:
        data = {k: v[0] for k, v in parse_qs(init_data, keep_blank_values=True).items()}
    except Exception:
        return None
    got = data.pop('hash', '')
    if not got:
        return None
    dcs = '\n'.join('%s=%s' % (k, data[k]) for k in sorted(data))
    token = str(BOT.load_config().get('bot_token') or '')
    secret = hmac.new(b'WebAppData', token.encode('utf-8'), hashlib.sha256).digest()
    calc = hmac.new(secret, dcs.encode('utf-8'), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(calc, got):
        return None
    try:
        if time.time() - int(data.get('auth_date') or 0) > AUTH_MAX_AGE:
            return None
        user = json.loads(data.get('user') or '{}')
    except Exception:
        return None
    if not user.get('id'):
        return None
    allow = [str(x) for x in (BOT.load_config().get('allowed') or [])]
    if allow and str(user['id']) not in allow:
        return None
    return user


# ---------------------------------------------------------------- страничка

PAGE = r"""<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Настройки бота</title>
<link rel="stylesheet" href="app.css">
<script src="https://telegram.org/js/telegram-web-app.js"></script>
</head>
<body>
<div id="app"><div class="note">Загрузка…</div></div>
<script src="app.js"></script>
</body>
</html>
"""

CSS = r"""
:root{
  --bg:var(--tg-theme-bg-color,#ffffff);
  --card:var(--tg-theme-secondary-bg-color,#f2f3f5);
  --text:var(--tg-theme-text-color,#111);
  --hint:var(--tg-theme-hint-color,#8a8f98);
  --btn:var(--tg-theme-button-color,#2b7cff);
  --btntx:var(--tg-theme-button-text-color,#ffffff);
  --line:rgba(128,128,128,.22);
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);
  font:16px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
  -webkit-font-smoothing:antialiased}
#app{padding:12px 12px 96px;max-width:640px;margin:0 auto}
h1{font-size:22px;margin:6px 4px 12px}
h2{font-size:15px;margin:0 0 10px;color:var(--text)}
.card{background:var(--card);border-radius:14px;padding:14px;margin-bottom:12px}
.note{color:var(--hint);text-align:center;padding:40px 16px;font-size:15px}
.muted{color:var(--hint);font-size:13px;margin:6px 0}
.chips{display:flex;flex-wrap:wrap;gap:8px}
.chip{border:1px solid var(--line);background:transparent;color:var(--text);
  border-radius:999px;padding:8px 14px;font-size:14px}
.chip.on{background:var(--btn);color:var(--btntx);border-color:var(--btn)}
.list{display:flex;flex-direction:column;gap:2px;margin-top:4px}
.row{display:flex;align-items:center;gap:10px;padding:11px 10px;border-radius:10px;
  background:var(--bg);cursor:pointer;font-size:14px}
.row.on{outline:2px solid var(--btn)}
.row .dot{width:16px;height:16px;border-radius:50%;border:2px solid var(--hint);flex:none}
.row.on .dot{border-color:var(--btn);background:var(--btn);box-shadow:inset 0 0 0 3px var(--bg)}
.row .t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row .t b{font-weight:600}
.row .s{color:var(--hint);font-size:12px}
.field{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 0;border-bottom:1px solid var(--line)}
.field:last-child{border-bottom:0}
.field label{font-size:14px}
.field input,.field textarea{border:1px solid var(--line);background:var(--bg);color:var(--text);
  border-radius:10px;padding:8px 10px;font:inherit;width:118px;text-align:right}
.field textarea{width:100%;text-align:left;min-height:64px;resize:vertical}
.field.wide{display:block}
.field.wide textarea{margin-top:8px}
.bar{position:fixed;left:0;right:0;bottom:0;padding:10px 12px calc(10px + env(safe-area-inset-bottom));
  background:var(--bg);border-top:1px solid var(--line)}
.bar button{width:100%;max-width:640px;margin:0 auto;display:block;border:0;border-radius:12px;
  padding:14px;font:inherit;font-weight:600;background:var(--btn);color:var(--btntx)}
.bar button:disabled{opacity:.5}
.toast{position:fixed;left:50%;transform:translateX(-50%);bottom:84px;background:#111;color:#fff;
  padding:10px 16px;border-radius:10px;font-size:14px;opacity:0;transition:opacity .2s;pointer-events:none}
.toast.on{opacity:.92}
.status{display:flex;gap:14px;flex-wrap:wrap;color:var(--hint);font-size:13px}
.status b{color:var(--text);font-weight:600}
.pill{display:inline-flex;align-items:center;gap:6px}
.pill i{width:8px;height:8px;border-radius:50%;background:#28c76f;display:inline-block}
"""

JS = r"""
'use strict';
var tg = (window.Telegram && window.Telegram.WebApp) ? window.Telegram.WebApp : null;
if (tg) { try { tg.ready(); tg.expand(); tg.setHeaderColor && tg.setHeaderColor('secondary_bg_color');
  tg.setBackgroundColor && tg.setBackgroundColor('bg_color'); } catch (e) {} }
var initData = tg ? (tg.initData || '') : '';
var app = document.getElementById('app');
var ST = { accounts: [], settings: {}, chats: [], status: {} };

function el(tag, cls, text) {
  var e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function note(text) { app.innerHTML = ''; app.appendChild(el('div', 'note', text)); }
function toast(msg) {
  var t = el('div', 'toast', msg); document.body.appendChild(t);
  requestAnimationFrame(function () { t.classList.add('on'); });
  setTimeout(function () { t.classList.remove('on'); setTimeout(function () { t.remove(); }, 250); }, 1600);
}
async function api(path, extra) {
  var body = Object.assign({ initData: initData }, extra || {});
  var r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

function section(title) { var s = el('section', 'card'); s.appendChild(el('h2', null, title)); return s; }

function renderAccounts() {
  var s = section('Аккаунт хранилища по умолчанию');
  var wrap = el('div', 'chips');
  ST.accounts.forEach(function (a) {
    var label = (a.label ? a.label + ' · ' : '') + (a.name ? '@' + a.name : 'аккаунт ' + a.id);
    var b = el('button', 'chip' + (String(a.id) === String(ST.settings.account) ? ' on' : ''), label);
    b.addEventListener('click', function () { selectAccount(a.id); });
    wrap.appendChild(b);
  });
  s.appendChild(wrap);
  if (!ST.accounts.length) s.appendChild(el('div', 'muted', 'Список аккаунтов пуст.'));
  return s;
}

function chatRow(title, sub, on, fn) {
  var r = el('div', 'row' + (on ? ' on' : ''));
  r.appendChild(el('div', 'dot'));
  var t = el('div', 't'); t.appendChild(el('b', null, title));
  if (sub) t.appendChild(el('div', 's', sub));
  r.appendChild(t);
  r.addEventListener('click', fn);
  return r;
}

function renderChats() {
  var s = section('Беседа по умолчанию');
  s.appendChild(el('div', 'muted', 'Куда пойдут сообщения. Ниже — беседы выбранного аккаунта.'));
  var list = el('div', 'list');
  var cur = String(ST.settings.default_chat || '');
  list.appendChild(chatRow('Новая беседа', 'создастся с первым сообщением', cur === '', function () { chooseChat(''); }));
  ST.chats.forEach(function (c) {
    list.appendChild(chatRow(c.title, c.id ? c.id.slice(0, 10) + '…' : '', String(c.id) === cur, function () { chooseChat(String(c.id)); }));
  });
  if (!ST.chats.length) list.appendChild(el('div', 'muted', 'Беседы не загрузились.'));
  s.appendChild(list);
  return s;
}

function renderBehavior() {
  var s = section('Поведение');
  var defs = [
    ['max_files', 'Сколько файлов сворачивать в архив', 10],
    ['max_out_files', 'Сколько файлов присылать от агента', 30],
    ['settle_seconds', 'Пауза сбора сообщений, с', 8]
  ];
  defs.forEach(function (d) {
    var f = el('div', 'field');
    f.appendChild(el('label', null, d[1]));
    var i = el('input'); i.type = 'number'; i.min = '1'; i.max = '200';
    i.value = String(ST.settings[d[0]] != null ? ST.settings[d[0]] : d[2]);
    i.dataset.key = d[0];
    f.appendChild(i);
    s.appendChild(f);
  });
  var w = el('div', 'field wide');
  w.appendChild(el('label', null, 'Вступительный текст к заданию (необязательно)'));
  var ta = el('textarea'); ta.dataset.key = 'lead_in'; ta.value = String(ST.settings.lead_in || '');
  w.appendChild(ta);
  s.appendChild(w);
  return s;
}

function renderAccess() {
  var s = section('Кому разрешено');
  s.appendChild(el('div', 'muted', 'Номера пользователей Telegram через запятую. Пусто — разрешено только по коду доступа.'));
  var w = el('div', 'field wide');
  var ta = el('textarea'); ta.dataset.key = 'allowed';
  ta.value = (ST.settings.allowed || []).join(', ');
  w.appendChild(ta);
  s.appendChild(w);
  return s;
}

function render() {
  app.innerHTML = '';
  app.appendChild(el('h1', null, 'Настройки бота'));
  var st = section('Состояние');
  var row = el('div', 'status');
  var p1 = el('span', 'pill'); p1.appendChild(el('i')); p1.appendChild(el('span', null, 'Бот работает'));
  row.appendChild(p1);
  if (ST.status.tg_ip) {
    var p2 = el('span'); p2.appendChild(el('span', null, 'Канал: '));
    p2.appendChild(el('b', null, ST.status.tg_ip)); row.appendChild(p2);
  }
  st.appendChild(row);
  app.appendChild(st);
  app.appendChild(renderAccounts());
  app.appendChild(renderChats());
  app.appendChild(renderBehavior());
  app.appendChild(renderAccess());

  var bar = el('div', 'bar');
  var btn = el('button', null, 'Сохранить');
  btn.addEventListener('click', save);
  bar.appendChild(btn); app.appendChild(bar);
}

function collect() {
  var out = { account: ST.settings.account, default_chat: ST.settings.default_chat };
  document.querySelectorAll('input[data-key],textarea[data-key]').forEach(function (f) {
    var k = f.dataset.key;
    if (k === 'allowed') { out.allowed = f.value; }
    else if (k === 'lead_in') { out.lead_in = f.value; }
    else { out[k] = f.value; }
  });
  return out;
}

async function save() {
  var btn = document.querySelector('.bar button');
  if (btn) btn.disabled = true;
  try {
    var r = await api('api/save', { settings: collect() });
    if (r && r.settings) ST.settings = r.settings;
    toast('Сохранено, применится сразу');
    render();
  } catch (e) { toast('Не удалось сохранить'); }
  finally { var b = document.querySelector('.bar button'); if (b) b.disabled = false; }
}

async function selectAccount(id) {
  ST.settings.account = String(id);
  render();
  try {
    var r = await api('api/chats', { account: String(id) });
    ST.chats = r.chats || [];
    if (ST.settings.default_chat && !ST.chats.some(function (c) { return String(c.id) === String(ST.settings.default_chat); })) {
      ST.settings.default_chat = '';
    }
    render();
  } catch (e) { toast('Беседы не загрузились'); }
}

function chooseChat(id) { ST.settings.default_chat = String(id); render(); }

async function boot() {
  if (!initData) { note('Откройте это приложение из Telegram — кнопкой в боте.'); return; }
  try {
    var r = await api('api/data', { account: null });
    ST.accounts = r.accounts || [];
    ST.settings = r.settings || {};
    ST.status = r.status || {};
    ST.chats = r.chats || [];
    render();
  } catch (e) { note('Не удалось загрузить настройки (' + e.message + ').'); }
}

boot();
"""


# ---------------------------------------------------------------- служба

class Handler(BaseHTTPRequestHandler):
    server_version = 'tb-bot-admin'

    def log_message(self, fmt, *a):
        sys.stderr.write('%s %s\n' % (time.strftime('%H:%M:%S'), fmt % a))

    # ----- вспомогательное
    def _send(self, code, body, ctype='application/json; charset=utf-8'):
        if isinstance(body, str):
            body = body.encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False))

    def _body(self):
        try:
            n = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            n = 0
        raw = self.rfile.read(n) if n else b''
        try:
            return json.loads(raw.decode('utf-8')) if raw else {}
        except Exception:
            return {}

    def _auth(self, payload):
        user = verify(str((payload or {}).get('initData') or ''))
        if not user:
            self._json({'error': 'доступ только из Telegram и только для владельца'}, 403)
            return None
        return user

    # ----- маршруты
    def do_GET(self):
        path = self.path.split('?')[0]
        if path in ('/', '/index.html'):
            return self._send(200, PAGE, 'text/html; charset=utf-8')
        if path == '/app.css':
            return self._send(200, CSS, 'text/css; charset=utf-8')
        if path == '/app.js':
            return self._send(200, JS, 'application/javascript; charset=utf-8')
        if path == '/favicon.ico':
            return self._send(204, b'', 'image/x-icon')
        return self._send(404, 'not found', 'text/plain; charset=utf-8')

    def do_POST(self):
        path = self.path.split('?')[0]
        payload = self._body()
        if self._auth(payload) is None:
            return
        try:
            if path == '/api/data':
                cur = settings_view()
                acc = str((payload or {}).get('account') or cur['account'])
                try:
                    chats = chats_of(acc)
                except Exception as e:
                    chats = []
                    sys.stderr.write('беседы не получены: %s\n' % str(e)[:150])
                return self._json({'accounts': accounts_list(), 'settings': cur,
                                   'status': status_view(), 'chats': chats})
            if path == '/api/chats':
                acc = str((payload or {}).get('account') or settings_view()['account'])
                return self._json({'chats': chats_of(acc)})
            if path == '/api/save':
                patch = (payload or {}).get('settings') or {}
                with LOCK:
                    view, changed = apply_settings(patch)
                return self._json({'ok': True, 'changed': changed, 'settings': view})
        except Exception as e:
            sys.stderr.write('ошибка обработки: %s\n' % str(e)[:200])
            return self._json({'error': 'внутренняя ошибка'}, 500)
        return self._send(404, 'not found', 'text/plain; charset=utf-8')


def main(argv):
    if '--check' in argv:
        print('аккаунты:', accounts_list())
        print('настройки:', settings_view())
        print('состояние:', status_view())
        return 0
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    srv.daemon_threads = True
    print('Служба настроек бота на 127.0.0.1:%d' % PORT, flush=True)
    srv.serve_forever()
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
