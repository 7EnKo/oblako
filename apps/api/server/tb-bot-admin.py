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
        'single_chat': bool(cfg.get('single_chat', True)),
        'zip_batch': bool(cfg.get('zip_batch', True)),
        'send_files': bool(cfg.get('send_files', True)),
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


def current_chat(chat_id):
    """Что сейчас выбрано у разговора — читаем состояние бота (только чтение)."""
    try:
        with open(str(BOT.load_config().get('state_file')), encoding='utf-8') as f:
            st = json.load(f) or {}
    except Exception:
        return {}
    return ((st.get('chats') or {}).get(str(chat_id))) or {}


def write_inbox(chat_id, account, ai_chat_id, title='', do='', limit=0):
    """Заявка боту: сменить аккаунт и беседу у разговора или выгрузить
    переписку. Пишем отдельным файлом, чтобы не мешать боту вести состояние."""
    cfg = BOT.load_config()
    path = str(cfg.get('inbox_file') or '/var/lib/tb-bot/inbox.json')
    action = {'chat': str(chat_id), 'account': str(account or ''),
              'ai_chat_id': str(ai_chat_id or ''), 'title': str(title or '')}
    if do:
        action['do'] = str(do)
        action['limit'] = int(limit or 0)
    d = {'actions': [action]}
    tmp = path + '.tmp'
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(d, f, ensure_ascii=False)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    return path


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
    for key in ('single_chat', 'zip_batch', 'send_files'):
        if key in patch:
            v = patch.get(key)
            if isinstance(v, str):
                v = v.strip().lower() in ('1', 'true', 'on', 'да', 'yes')
            cfg[key] = bool(v)
            changed.append(key)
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
    if str(user['id']) not in allow:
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
#app{padding:12px 12px 78px;max-width:640px;margin:0 auto}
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
.bar{position:fixed;left:0;right:0;bottom:0;padding:6px 12px calc(6px + env(safe-area-inset-bottom));
  background:var(--bg);border-top:1px solid var(--line)}
.bar button{width:100%;max-width:640px;margin:0 auto;display:block;border:0;border-radius:9px;
  padding:9px 12px;font:inherit;font-size:15px;line-height:1.25;font-weight:600;background:var(--btn);color:var(--btntx)}
.bar button:disabled{opacity:.5}
.toast{position:fixed;left:50%;transform:translateX(-50%);bottom:64px;background:#111;color:#fff;
  padding:10px 16px;border-radius:10px;font-size:14px;opacity:0;transition:opacity .2s;pointer-events:none}
.toast.on{opacity:.92}
.status{display:flex;gap:14px;flex-wrap:wrap;color:var(--hint);font-size:13px}
.status b{color:var(--text);font-weight:600}
.pill{display:inline-flex;align-items:center;gap:6px}
.pill i{width:8px;height:8px;border-radius:50%;background:#28c76f;display:inline-block}
.chip .x{border:0;background:transparent;color:inherit;font:inherit;margin-left:6px;opacity:.85;cursor:pointer;padding:0 2px}
.mini{border:1px solid var(--line);background:var(--bg);color:var(--text);border-radius:10px;padding:9px 12px;font:inherit;font-size:14px;cursor:pointer}
.mini.wide{width:100%;margin-top:8px}
.mini.ghost{background:transparent}
.sw{position:relative;width:46px;height:28px;flex:none;display:inline-block}
.sw input{position:absolute;inset:0;width:100%;border:0;padding:0;margin:0;opacity:0;text-align:left;cursor:pointer}
.sw i{position:absolute;inset:0;border-radius:999px;background:var(--line);transition:.15s;pointer-events:none}
.sw i:after{content:'';position:absolute;top:3px;left:3px;width:22px;height:22px;border-radius:50%;background:#fff;transition:.15s}
.sw input:checked + i{background:var(--btn)}
.sw input:checked + i:after{left:21px}
"""

JS = r"""
'use strict';
var tg = (window.Telegram && window.Telegram.WebApp) ? window.Telegram.WebApp : null;
if (tg) { try { tg.ready(); tg.expand(); tg.setHeaderColor && tg.setHeaderColor('secondary_bg_color');
  tg.setBackgroundColor && tg.setBackgroundColor('bg_color'); } catch (e) {} }
var initData = tg ? (tg.initData || '') : '';
var app = document.getElementById('app');
var ST = { accounts: [], settings: {}, chats: [], status: {}, me: '', linked: false, current: {} };
var CHAT_TOKEN = '';
try { CHAT_TOKEN = new URLSearchParams(location.search).get('c') || ''; } catch (e) { CHAT_TOKEN = ''; }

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
  var body = Object.assign({ initData: initData, chat: CHAT_TOKEN }, extra || {});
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
  var togs = [
    ['single_chat', 'Все сообщения — в одну беседу'],
    ['zip_batch', 'Сворачивать пачку файлов в архив'],
    ['send_files', 'Присылать готовые файлы от агента']
  ];
  togs.forEach(function (t) {
    var f = el('div', 'field');
    f.appendChild(el('label', null, t[1]));
    var sw = el('label', 'sw');
    var cb = el('input'); cb.type = 'checkbox'; cb.dataset.key = t[0];
    cb.checked = ST.settings[t[0]] !== false;
    sw.appendChild(cb); sw.appendChild(el('i'));
    f.appendChild(sw);
    s.appendChild(f);
  });
  return s;
}

function renderAccess() {
  var s = section('Кому разрешено');
  s.appendChild(el('div', 'muted', 'Нажмите ✕, чтобы убрать. Вход в приложение разрешён только этим людям.'));
  var wrap = el('div', 'chips');
  var list = (ST.settings.allowed || []).map(String);
  list.forEach(function (id) {
    var c = el('span', 'chip on');
    c.appendChild(el('span', null, id));
    if (String(id) === String(ST.me)) {
      c.appendChild(el('span', 's', ' — вы'));
    } else {
      var x = el('button', 'x', '✕');
      x.addEventListener('click', function () {
        ST.settings.allowed = list.filter(function (v) { return v !== id; });
        render();
      });
      c.appendChild(x);
    }
    wrap.appendChild(c);
  });
  if (!list.length) wrap.appendChild(el('span', 'muted', 'Список пуст.'));
  s.appendChild(wrap);
  var add = el('div', 'field');
  add.appendChild(el('label', null, 'Добавить по номеру'));
  var inp = el('input'); inp.type = 'text'; inp.placeholder = 'номер';
  add.appendChild(inp);
  var ab = el('button', 'mini', 'Добавить');
  ab.addEventListener('click', function () {
    var v = (inp.value || '').trim();
    if (v && list.indexOf(v) < 0) { ST.settings.allowed = list.concat([v]); render(); }
  });
  add.appendChild(ab);
  s.appendChild(add);
  if (ST.me && list.indexOf(String(ST.me)) < 0) {
    var mb = el('button', 'mini wide', 'Разрешить себя (' + ST.me + ')');
    mb.addEventListener('click', function () {
      ST.settings.allowed = list.concat([String(ST.me)]); render();
    });
    s.appendChild(mb);
  }
  return s;
}

function renderCurrent() {
  if (!ST.linked) return null;
  var s = section('Эта беседа');
  var acc = ST.current.account || ST.settings.account || '?';
  var title = ST.current.chat_title
    ? '«' + ST.current.chat_title + '»'
    : (ST.current.ai_chat_id ? String(ST.current.ai_chat_id).slice(0, 10) + '…' : 'новая беседа');
  s.appendChild(el('div', 'muted', 'Сейчас здесь: аккаунт ' + acc + ', ' + title + '.'));
  var b1 = el('button', 'mini wide', 'Применить выбранные аккаунт и беседу сюда');
  b1.addEventListener('click', function () { applyCurrent(false); });
  s.appendChild(b1);
  var b2 = el('button', 'mini wide ghost', 'Здесь начать новую беседу');
  b2.addEventListener('click', function () { applyCurrent(true); });
  s.appendChild(b2);
  var b3 = el('button', 'mini wide', 'Выгрузить переписку этой беседы в чат');
  b3.addEventListener('click', function () { exportHistory(); });
  s.appendChild(b3);
  s.appendChild(el('div', 'muted', 'Пришлю сюда все сообщения беседы — можно будет посмотреть старые.'));
  s.appendChild(el('div', 'muted', 'Аккаунт и беседа берутся из выбора выше; ниже их можно сохранить как значения по умолчанию.'));
  return s;
}

async function applyCurrent(newChat) {
  var b = document.querySelector('.bar button'); if (b) b.disabled = true;
  try {
    var r = await api('api/apply', {
      account: String(ST.settings.account || ''),
      ai_chat_id: newChat ? '' : String(ST.settings.default_chat || '')
    });
    ST.current = (r && r.current) || {};
    toast((r && r.applied) ? 'Применено к этой беседе' : 'Отправлено, применится через пару секунд');
    render();
  } catch (e) { toast('Не удалось применить'); }
  finally { var bb = document.querySelector('.bar button'); if (bb) bb.disabled = false; }
}

async function exportHistory() {
  var b = document.querySelector('.bar button'); if (b) b.disabled = true;
  try {
    var r = await api('api/history', { limit: 100 });
    toast((r && r.queued) ? 'Выгружаю — сообщения придут в чат' : 'Не удалось запустить выгрузку');
  } catch (e) { toast('Не удалось запустить выгрузку'); }
  finally { var bb = document.querySelector('.bar button'); if (bb) bb.disabled = false; }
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
  if (!ST.linked) {
    st.appendChild(el('div', 'muted', 'Чтобы менять аккаунт и беседу конкретного разговора, откройте приложение командой /app прямо в этом разговоре.'));
  }
  app.appendChild(st);
  var curBlock = renderCurrent();
  if (curBlock) app.appendChild(curBlock);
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
  var out = { account: ST.settings.account, default_chat: ST.settings.default_chat,
              allowed: (ST.settings.allowed || []).map(String) };
  document.querySelectorAll('input[data-key],textarea[data-key]').forEach(function (f) {
    var k = f.dataset.key;
    if (f.type === 'checkbox') { out[k] = f.checked; }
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
    ST.me = String(r.me || '');
    ST.linked = !!r.linked;
    ST.current = r.current || {};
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
        user = self._auth(payload)
        if user is None:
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
                secret = str(BOT.load_config().get('bot_token') or '')
                chat_id = BOT.check_app_token(secret, str((payload or {}).get('chat') or ''))
                return self._json({'accounts': accounts_list(), 'settings': cur,
                                   'status': status_view(), 'chats': chats,
                                   'linked': bool(chat_id),
                                   'current': current_chat(chat_id) if chat_id else {},
                                   'me': str(user.get('id') or '')})
            if path == '/api/chats':
                acc = str((payload or {}).get('account') or settings_view()['account'])
                return self._json({'chats': chats_of(acc)})
            if path == '/api/apply':
                secret = str(BOT.load_config().get('bot_token') or '')
                chat_id = BOT.check_app_token(secret, str((payload or {}).get('chat') or ''))
                if not chat_id:
                    return self._json({'error': 'беседа не распознана — откройте приложение командой /app в этом разговоре'}, 400)
                with LOCK:
                    p = write_inbox(chat_id, (payload or {}).get('account'),
                                    (payload or {}).get('ai_chat_id'),
                                    (payload or {}).get('title'))
                deadline = time.time() + 10
                while time.time() < deadline and os.path.exists(p):
                    time.sleep(0.4)
                return self._json({'ok': True, 'applied': not os.path.exists(p),
                                   'current': current_chat(chat_id)})
            if path == '/api/history':
                secret = str(BOT.load_config().get('bot_token') or '')
                chat_id = BOT.check_app_token(secret, str((payload or {}).get('chat') or ''))
                if not chat_id:
                    return self._json({'error': 'беседа не распознана — откройте приложение командой /app в этом разговоре'}, 400)
                try:
                    lim = int((payload or {}).get('limit') or 0)
                except (TypeError, ValueError):
                    lim = 0
                with LOCK:
                    p = write_inbox(chat_id, None, None, None, do='history', limit=lim)
                deadline = time.time() + 10
                while time.time() < deadline and os.path.exists(p):
                    time.sleep(0.2)
                return self._json({'ok': True, 'queued': not os.path.exists(p)})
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
