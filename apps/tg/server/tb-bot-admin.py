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


# ---------------------------------------------------------------- артефакты
KIND_ORDER = ('doc', 'image', 'video', 'audio', 'archive', 'other')
KIND_LABEL = {'doc': 'Документы', 'image': 'Изображения', 'video': 'Видео',
              'audio': 'Аудио', 'archive': 'Архивы', 'other': 'Прочее'}
_EXT_KIND = {}
for _kind, _exts in (
        ('doc', 'pdf doc docx txt rtf odt ods md csv tsv xls xlsx ppt pptx epub fb2 djvu tex log json xml html htm pub key'),
        ('image', 'jpg jpeg png gif webp bmp heic heif svg tiff tif ico'),
        ('video', 'mp4 mov avi mkv webm m4v mpg mpeg 3gp'),
        ('audio', 'mp3 wav m4a flac ogg oga aac opus wma amr'),
        ('archive', 'zip rar 7z tar gz bz2 xz tgz iso')):
    for _e in _exts.split():
        _EXT_KIND[_e] = _kind

ART_JOBS = {}
ART_TTL = 21600            # готовый список держим шесть часов
ART_WORKERS = 16           # сколько ответов читаем одновременно
ART_PAGE_WORKERS = 6       # сколько страниц переписки читаем одновременно
ART_PAGE_SIZE = 50
ART_PAGE_CAP = 60          # страховка от бесконечной беседы
ART_STREAM_LIMIT = 4 * 1024 * 1024


def ext_of(name, url):
    """Расширение файла — из имени или из адреса."""
    for s in (name or '', url or ''):
        s = str(s)
        if s.startswith('http'):
            s = s.split('?')[0].split('#')[0]
        seg = s.rsplit('/', 1)[-1]
        if '.' in seg:
            e = seg.rsplit('.', 1)[1].strip().lower()
            if 1 <= len(e) <= 6 and e.isalnum():
                return e
    return ''


def kind_of(name, url, ctype):
    """К какой вкладке отнести файл."""
    e = ext_of(name, url)
    if not e:
        e = str(ctype or '').strip().lower()
    if e in _EXT_KIND:
        return _EXT_KIND[e]
    if e in ('image', 'picture', 'photo', 'img'):
        return 'image'
    if e in ('video', 'movie'):
        return 'video'
    if e in ('audio', 'voice', 'music', 'sound'):
        return 'audio'
    if e in ('archive', 'zip', 'rar'):
        return 'archive'
    if e in ('pdf', 'doc', 'docx', 'txt', 'text', 'word', 'excel', 'ppt', 'sheet', 'csv', 'bdjson'):
        return 'doc'
    return 'other'


def _msg_page(ag, ai_chat_id, page, page_size=ART_PAGE_SIZE):
    """Одна страница переписки беседы."""
    q = {'app_id': 250528, 'web': 1, 'channel': 'dubox', 'clienttype': 0, 'lang': 'ru',
         'client': 'web', 'pass_version': '2.8', 'clientfrom': 'h5', 'client_source': 1,
         'language': 'ru', 'chat_id': ai_chat_id, 'page_no': page, 'page_size': page_size,
         'create_time': int(time.time() * 1000)}
    raw = ag.request('GET', '/ai/proxy/agent/messagelist?' + ag.enc(q), timeout=90)
    return json.loads(raw.decode('utf-8', 'ignore')).get('data') or {}


def _messages_of(ag, ai_chat_id, max_pages=ART_PAGE_CAP):
    """Все сообщения беседы, от старых к новым (страницы читаем пачками)."""
    from concurrent.futures import ThreadPoolExecutor
    pages, first, stop = [], 1, False
    while first <= max_pages and not stop:
        batch = list(range(first, min(first + ART_PAGE_WORKERS, max_pages + 1)))
        with ThreadPoolExecutor(max_workers=len(batch)) as ex:
            got = list(ex.map(lambda n: _msg_page(ag, ai_chat_id, n), batch))
        for data in got:
            part = (data or {}).get('message_list') or []
            if not part:
                stop = True
                break
            pages.append(part)
        first += len(batch)
    out = []
    for block in reversed(pages):
        out.extend(block)
    return out


def _file_records(raw):
    """Файлы, которые нейросеть отдала в ответе (адрес, имя, тип)."""
    out = []
    for line in str(raw or '').split('\n'):
        line = line.strip()
        if not line.startswith('{'):
            continue
        try:
            res = json.loads(line).get('result')
        except Exception:
            continue
        if isinstance(res, str):
            try:
                res = json.loads(res)
            except Exception:
                continue
        if not isinstance(res, dict) or str(res.get('type')) != 'file':
            continue
        for f in ((res.get('metadata') or {}).get('files') or []):
            if isinstance(f, dict):
                out.append(f)
    return out


def _answer_files(ag, msg):
    """Файлы одного ответа — читаем поток рядом с ответом."""
    try:
        obj = json.loads(str(msg.get('data') or '{}'))
    except Exception:
        return []
    url = str(obj.get('allURL') or '')
    if not url or obj.get('is_success') is False:
        return []
    try:
        raw = ag.fetch(url, limit=ART_STREAM_LIMIT).decode('utf-8', 'ignore')
    except Exception:
        return []
    return _file_records(raw)


def _art_cache_path():
    try:
        st = str(BOT.load_config().get('state_file') or '/var/lib/tb-bot/state.json')
    except Exception:
        st = '/var/lib/tb-bot/state.json'
    return os.path.join(os.path.dirname(st), 'art_cache.json')


def _art_cache_get(key):
    try:
        with open(_art_cache_path(), encoding='utf-8') as f:
            d = json.load(f) or {}
    except Exception:
        return None
    it = d.get(key)
    if not isinstance(it, dict) or time.time() - float(it.get('ts') or 0) > ART_TTL:
        return None
    res = it.get('res')
    return res if isinstance(res, dict) else None


def _art_cache_put(key, res):
    path = _art_cache_path()
    try:
        with open(path, encoding='utf-8') as f:
            d = json.load(f) or {}
    except Exception:
        d = {}
    d[key] = {'ts': time.time(), 'res': res}
    for k in list(d.keys()):
        if time.time() - float((d.get(k) or {}).get('ts') or 0) > 7 * 86400:
            d.pop(k, None)
    try:
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(d, f, ensure_ascii=False)
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except Exception:
        pass


def artifacts_of(account, ai_chat_id, prog=None):
    """Все файлы беседы: вложения сообщений плюс адреса из потоков ответов."""
    def note(phase, done=None, total=None):
        if prog is None:
            return
        try:
            prog['phase'] = phase
            if done is not None:
                prog['done'] = done
            if total is not None:
                prog['total'] = total
        except Exception:
            pass

    ag = BOT.Agent(BOT.load_config(), str(account))
    note('list')
    msgs = _messages_of(ag, str(ai_chat_id))
    entries, keys = [], {}
    for m in msgs:
        mtime = int(m.get('ctime') or m.get('query_time') or m.get('utime') or 0)
        qid = str(m.get('query_id') or '')
        for it in (m.get('attachments') or []):
            if not isinstance(it, dict):
                continue
            doc = str(it.get('doc_id') or it.get('raw_docid') or '')
            url = str(it.get('url') or '')
            if not doc and not url:
                continue
            key = doc or url
            if key in keys:
                continue
            name = str(it.get('title') or it.get('file_name') or '').strip()
            ctype = str(it.get('content_type') or '')
            e = {'key': key, 'doc': doc, 'url': url, 'ext': (ext_of(name, url) or ctype).lower(),
                 'kind': kind_of(name, url, ctype), 'size': int(it.get('size') or 0),
                 'time': int(it.get('ctime') or mtime or 0), 'q': qid, 'name': name,
                 'tmp': 1 if it.get('is_intermediate') else 0}
            keys[key] = e
            entries.append(e)
    # поток читаем только там, где вложение обещает настоящий файл
    scan = []
    for m in msgs:
        if str(m.get('role') or '') == 'user' or not m.get('data'):
            continue
        if any(not it.get('is_intermediate') for it in (m.get('attachments') or [])):
            scan.append(m)
    note('files', 0, len(scan))
    from concurrent.futures import ThreadPoolExecutor, as_completed
    streams = {}
    with ThreadPoolExecutor(max_workers=ART_WORKERS) as ex:
        futs = {ex.submit(_answer_files, ag, m): i for i, m in enumerate(scan)}
        done = 0
        for fu in as_completed(futs):
            try:
                streams[futs[fu]] = fu.result() or []
            except Exception:
                streams[futs[fu]] = []
            done += 1
            note('files', done, len(scan))
    for i, m in enumerate(scan):
        mtime = int(m.get('ctime') or m.get('query_time') or 0)
        for f in streams.get(i) or []:
            doc = str(f.get('doc_id') or '')
            url = str(f.get('url') or '')
            key = doc or url
            if not key:
                continue
            ft = str(f.get('file_type') or '').strip()
            nm = str(f.get('filename') or '').strip()
            full = nm
            if nm and ft and not nm.lower().endswith('.' + ft.lower()):
                full = nm + '.' + ft
            tmp = 1 if str(f.get('delivery_type') or '') == 'intermediate' else 0
            e = keys.get(key)
            if e is None:
                e = {'key': key, 'doc': doc, 'url': url, 'ext': (ft or ext_of(full, url)).lower(),
                     'kind': kind_of(full, url, ft), 'size': 0, 'time': int(mtime or 0), 'q': '',
                     'name': full, 'tmp': tmp}
                keys[key] = e
                entries.append(e)
            else:
                if not e.get('url'):
                    e['url'] = url
                if not e.get('name'):
                    e['name'] = full
                if not e.get('ext'):
                    e['ext'] = (ft or ext_of(full, url)).lower()
                    e['kind'] = kind_of(full, url, ft)
                if not e.get('time'):
                    e['time'] = int(mtime or 0)
                if tmp:
                    e['tmp'] = 1
    out, seen = [], set()
    for e in entries:
        k = e.get('doc') or e.get('url') or e.get('key')
        if k in seen:
            continue
        seen.add(k)
        url = str(e.get('url') or '')
        name = e.get('name') or (str(e.get('doc'))[:10] + '…' if e.get('doc') else 'файл')
        out.append({'name': name, 'ext': e.get('ext') or '', 'kind': e.get('kind') or 'other',
                    'size': int(e.get('size') or 0), 'time': int(e.get('time') or 0),
                    'doc': e.get('doc') or '', 'url': url, 'q': e.get('q') or '',
                    'temp': 1 if e.get('tmp') else 0,
                    'open': 1 if url.startswith('http') else 0})
    out.sort(key=lambda x: x.get('time') or 0, reverse=True)
    counts = {}
    for f in out:
        if not f['temp']:
            counts[f['kind']] = counts.get(f['kind'], 0) + 1
    return {'files': out, 'counts': counts, 'total': len([f for f in out if not f['temp']]),
            'drafts': len([f for f in out if f['temp']]), 'messages': len(msgs),
            'short': 1 if len(msgs) >= ART_PAGE_CAP * ART_PAGE_SIZE else 0}


def _art_key(account, chat):
    return str(account) + '|' + str(chat)


def _art_worker(key, account, chat):
    job = ART_JOBS.get(key) or {}
    try:
        res = artifacts_of(account, chat, job)
        res['at'] = int(time.time())
        job['res'] = res
        job['state'] = 'ready'
        _art_cache_put(key, res)
    except Exception as e:
        sys.stderr.write('артефакты: сбор не удался: %s\n' % str(e)[:150])
        job['state'] = 'error'
        job['error'] = 'не удалось собрать список файлов'
    job['ts'] = time.time()
    ART_JOBS[key] = job


def artifacts_state(account, chat, force=False):
    """Список файлов собираем в фоне и держим в кэше — окно не ждёт."""
    key = _art_key(account, chat)
    now = time.time()
    job = ART_JOBS.get(key)
    if job and job.get('state') == 'ready' and not force and now - float(job.get('ts') or 0) < ART_TTL:
        return dict({'status': 'ready'}, **job.get('res') or {})
    if job and job.get('state') == 'running' and now - float(job.get('started') or now) < 1800:
        return {'status': 'running', 'phase': job.get('phase') or 'list',
                'done': int(job.get('done') or 0), 'total': int(job.get('total') or 0)}
    if not force:
        cached = _art_cache_get(key)
        if cached:
            ART_JOBS[key] = {'state': 'ready', 'ts': float(cached.get('at') or now), 'res': cached}
            return dict({'status': 'ready'}, **cached)
    ART_JOBS[key] = {'state': 'running', 'started': now, 'done': 0, 'total': 0, 'phase': 'list'}
    threading.Thread(target=_art_worker, args=(key, account, chat), daemon=True).start()
    return {'status': 'running', 'phase': 'list', 'done': 0, 'total': 0}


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
.mini:disabled{opacity:.45}
.mini.wide{width:100%;margin-top:8px}
.mini.ghost{background:transparent}
.sw{position:relative;width:46px;height:28px;flex:none;display:inline-block}
.sw input{position:absolute;inset:0;width:100%;border:0;padding:0;margin:0;opacity:0;text-align:left;cursor:pointer}
.sw i{position:absolute;inset:0;border-radius:999px;background:var(--line);transition:.15s;pointer-events:none}
.sw i:after{content:'';position:absolute;top:3px;left:3px;width:22px;height:22px;border-radius:50%;background:#fff;transition:.15s}
.sw input:checked + i{background:var(--btn)}
.sw input:checked + i:after{left:21px}
.panel{position:fixed;inset:0;z-index:60;background:var(--bg);display:flex;flex-direction:column}
.panel .ph{display:flex;align-items:center;gap:10px;padding:12px 12px 9px;border-bottom:1px solid var(--line)}
.panel .ph .ttl{flex:1;min-width:0}
.panel .ph .ttl b{display:block;font-size:16px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.panel .ph .ttl span{color:var(--hint);font-size:12px}
.panel .ph button{border:1px solid var(--line);background:var(--bg);color:var(--text);border-radius:10px;
  width:36px;height:36px;font:inherit;font-size:16px;line-height:1;cursor:pointer;flex:none}
.panel .tabs{display:flex;gap:8px;overflow-x:auto;padding:10px 12px;border-bottom:1px solid var(--line)}
.panel .tabs button{flex:none;border:1px solid var(--line);background:transparent;color:var(--text);
  border-radius:999px;padding:7px 12px;font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}
.panel .tabs button.on{background:var(--btn);color:var(--btntx);border-color:var(--btn)}
.panel .pbody{flex:1;overflow-y:auto;padding:10px 12px 96px}
.panel .fitem{display:flex;align-items:center;gap:10px;padding:10px 8px;border-radius:10px;
  background:var(--card);margin-bottom:6px;cursor:pointer}
.panel .fitem.nolink{opacity:.62}
.panel .fitem .ic{width:36px;height:36px;border-radius:9px;background:var(--bg);flex:none;
  display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:600;
  color:var(--hint);text-transform:uppercase;overflow:hidden}
.panel .fitem .nm{flex:1;min-width:0}
.panel .fitem .nm b{display:block;font-size:14px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.panel .fitem .nm span{display:block;color:var(--hint);font-size:12px;margin-top:2px}
.panel .foot{position:absolute;left:0;right:0;bottom:0;display:flex;align-items:center;gap:12px;
  padding:10px 12px calc(10px + env(safe-area-inset-bottom));background:var(--bg);border-top:1px solid var(--line)}
.panel .foot .f1{flex:1;min-width:0;font-size:13px;color:var(--hint)}
.panel .prog{padding:14px 4px}
.panel .prog .pb{height:6px;border-radius:999px;background:var(--line);overflow:hidden}
.panel .prog .pb i{display:block;height:100%;width:0;background:var(--btn);transition:width .3s}
.panel .prog p{margin:10px 0 0;color:var(--hint);font-size:13px}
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
  var d = null;
  try { d = await r.json(); } catch (e) { d = null; }
  if (!r.ok) { if (d && d.error) return d; throw new Error('HTTP ' + r.status); }
  return d;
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

function artTarget() {
  var acc = '', chat = '', title = '';
  if (ST.linked && ST.current && ST.current.ai_chat_id) {
    acc = String(ST.current.account || ST.settings.account || '');
    chat = String(ST.current.ai_chat_id);
    title = String(ST.current.chat_title || '');
  } else if (ST.settings.account && ST.settings.default_chat) {
    acc = String(ST.settings.account);
    chat = String(ST.settings.default_chat);
    (ST.chats || []).forEach(function (c) { if (String(c.id) === chat) title = String(c.title || ''); });
  }
  return { account: acc, ai_chat_id: chat, title: title };
}
function renderArtifacts() {
  var s = section('Артефакты беседы');
  var t = artTarget();
  var have = !!t.ai_chat_id;
  if (have) {
    var who = t.title ? '«' + t.title + '»' : ('беседа ' + String(t.ai_chat_id).slice(0, 10) + '…');
    s.appendChild(el('div', 'muted', 'Файлы беседы ' + who + (t.account ? ' (аккаунт ' + t.account + ')' : '') +
      ': то, что присылала нейросеть, и вложения из переписки.'));
  } else {
    s.appendChild(el('div', 'muted', 'Выберите аккаунт и беседу в разделе «Беседа по умолчанию» ниже — тогда покажу файлы этой беседы.'));
  }
  var b = el('button', 'mini wide', 'Открыть файлы беседы');
  if (!have) b.disabled = true;
  b.addEventListener('click', function () { openArtifacts(false); });
  s.appendChild(b);
  if (have) s.appendChild(el('div', 'muted', 'Внутри — вкладки по типам файлов и порядок по дате, свежие сверху.'));
  return s;
}
var KIND_NAME = { doc: 'Документы', image: 'Изображения', video: 'Видео', audio: 'Аудио',
  archive: 'Архивы', other: 'Прочее' };
var KIND_ORDER = ['doc', 'image', 'video', 'audio', 'archive', 'other'];
var ART = { open: false, status: '', phase: '', done: 0, total: 0, files: [], tab: 'all',
  drafts: false, timer: 0, busy: false, title: '', err: '', at: 0, limit: 200 };

function plural(n, one, few, many) {
  n = Math.abs(Number(n) || 0);
  var n10 = n % 10, n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return one;
  if (n10 >= 2 && n10 <= 4 && (n100 < 10 || n100 >= 20)) return few;
  return many;
}
function fmtSize(v) {
  v = Number(v) || 0;
  if (!v) return '';
  var u = ['Б', 'КБ', 'МБ', 'ГБ'], i = 0;
  while (v >= 1024 && i < 3) { v /= 1024; i++; }
  return (i ? v.toFixed(1) : v) + ' ' + u[i];
}
function fmtDate(ts) {
  ts = Number(ts) || 0;
  if (!ts) return '';
  var d = new Date(ts * 1000);
  function p(x) { return (x < 10 ? '0' : '') + x; }
  return p(d.getDate()) + '.' + p(d.getMonth() + 1) + '.' + String(d.getFullYear()).slice(2) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function openArtifacts(force) {
  ART.open = true; ART.status = ''; ART.err = ''; ART.done = 0; ART.total = 0;
  ART.files = []; ART.tab = 'all'; ART.drafts = false; ART.phase = 'list'; ART.limit = 200;
  drawArtifacts();
  loadArtifacts(!!force);
}
function closeArtifacts() {
  ART.open = false;
  if (ART.timer) { clearTimeout(ART.timer); ART.timer = 0; }
  var p = document.getElementById('artPanel');
  if (p) p.remove();
}
async function loadArtifacts(force) {
  if (ART.timer) { clearTimeout(ART.timer); ART.timer = 0; }
  if (ART.busy) return;
  ART.busy = true;
  try {
    var t = artTarget();
    var opts = { account: t.account, ai_chat_id: t.ai_chat_id, title: t.title };
    if (force) opts.force = 1;
    var r = await api('api/artifacts', opts);
    if (!ART.open) { ART.busy = false; return; }
    if (r && r.error) { ART.err = r.error; ART.status = 'error'; drawArtifacts(); ART.busy = false; return; }
    ART.title = (r && r.title) || ART.title;
    if (r && r.status === 'ready') {
      ART.status = 'ready'; ART.files = r.files || []; ART.at = r.at || 0;
      ART.drafts = false; ART.limit = 200; drawArtifacts();
    } else {
      ART.status = 'running'; ART.phase = (r && r.phase) || 'list';
      ART.done = (r && r.done) || 0; ART.total = (r && r.total) || 0;
      drawArtifacts();
      ART.timer = setTimeout(function () { loadArtifacts(false); }, 2000);
    }
  } catch (e) {
    if (ART.open) { ART.err = 'Не удалось получить список файлов'; ART.status = 'error'; drawArtifacts(); }
  }
  ART.busy = false;
}
function artList() {
  var out = (ART.files || []).filter(function (f) { return ART.drafts || !f.temp; });
  out.sort(function (a, b) { return (Number(b.time) || 0) - (Number(a.time) || 0); });
  if (ART.tab !== 'all') out = out.filter(function (f) { return (f.kind || 'other') === ART.tab; });
  return out;
}
function artCounts() {
  var c = {};
  (ART.files || []).forEach(function (f) {
    if (f.temp && !ART.drafts) return;
    var k = f.kind || 'other';
    c[k] = (c[k] || 0) + 1;
  });
  return c;
}
function openArtifactFile(f) {
  if (f && f.open && f.url) {
    if (tg && tg.openLink) { tg.openLink(f.url); } else { window.open(f.url, '_blank'); }
    return;
  }
  toast('У этого файла нет ссылки для скачивания');
}
function drawArtifacts() {
  var old = document.getElementById('artPanel');
  if (old) old.remove();
  if (!ART.open) return;
  var p = el('div', 'panel'); p.id = 'artPanel';
  var ph = el('div', 'ph');
  var ttl = el('div', 'ttl');
  ttl.appendChild(el('b', null, 'Артефакты беседы'));
  var sub = ART.title ? '«' + ART.title + '»' : 'файлы этой беседы';
  if (ART.status === 'ready') {
    var shown = artList().length;
    sub += ' · ' + String(shown) + ' ' + plural(shown, 'файл', 'файла', 'файлов');
    if (ART.at) sub += ' · обновлён ' + fmtDate(ART.at);
  }
  ttl.appendChild(el('span', null, sub));
  ph.appendChild(ttl);
  var rb = el('button', null, '⟳');
  rb.title = 'Обновить список';
  rb.addEventListener('click', function () {
    ART.files = []; ART.status = ''; ART.err = ''; drawArtifacts(); loadArtifacts(true);
  });
  ph.appendChild(rb);
  var xb = el('button', null, '✕');
  xb.title = 'Закрыть';
  xb.addEventListener('click', closeArtifacts);
  ph.appendChild(xb);
  p.appendChild(ph);

  if (ART.status === 'ready' && ART.files.length) {
    var c = artCounts();
    var tabs = el('div', 'tabs');
    var all = el('button', ART.tab === 'all' ? 'on' : null, 'Все ' + String((ART.files || []).filter(function (f) { return ART.drafts || !f.temp; }).length));
    all.addEventListener('click', function () { ART.tab = 'all'; ART.limit = 200; drawArtifacts(); });
    tabs.appendChild(all);
    KIND_ORDER.forEach(function (k) {
      if (!c[k]) return;
      var b = el('button', ART.tab === k ? 'on' : null, (KIND_NAME[k] || 'Прочее') + ' ' + String(c[k]));
      b.addEventListener('click', function () { ART.tab = k; ART.limit = 200; drawArtifacts(); });
      tabs.appendChild(b);
    });
    p.appendChild(tabs);
  }

  var body = el('div', 'pbody');
  if (ART.status === 'error') {
    body.appendChild(el('div', 'note', ART.err || 'Что-то пошло не так'));
  } else if (ART.status !== 'ready') {
    var pr = el('div', 'prog');
    var pb = el('div', 'pb'); var pi = el('i');
    var pct = (ART.phase === 'files' && ART.total) ? Math.round(100 * ART.done / ART.total) : 8;
    pi.style.width = pct + '%';
    pb.appendChild(pi); pr.appendChild(pb);
    var txt = ART.phase === 'files'
      ? 'Просматриваю ответы беседы: ' + String(ART.done) + ' из ' + String(ART.total)
      : 'Читаю переписку беседы…';
    pr.appendChild(el('p', null, txt));
    pr.appendChild(el('p', null, 'Первый сбор идёт по всей беседе, поэтому может занять пару минут. Дальше список открывается сразу.'));
    body.appendChild(pr);
  } else if (!ART.files.length) {
    body.appendChild(el('div', 'note', 'В этой беседе файлов не нашлось'));
  } else {
    var items = artList();
    if (items.length) body.appendChild(el('div', 'muted', 'Сначала новые'));
    if (!items.length) body.appendChild(el('div', 'note', 'В этой вкладке пока пусто'));
    items.slice(0, ART.limit).forEach(function (f) {
      var it = el('div', 'fitem' + (f.open ? '' : ' nolink'));
      it.appendChild(el('div', 'ic', (f.ext || '?').slice(0, 4)));
      var nm = el('div', 'nm');
      nm.appendChild(el('b', null, f.name || 'файл'));
      var meta = fmtDate(f.time);
      var sz = fmtSize(f.size);
      if (sz) meta += (meta ? ' · ' : '') + sz;
      if (f.temp) meta += (meta ? ' · ' : '') + 'черновик';
      if (!f.open) meta += (meta ? ' · ' : '') + 'без ссылки';
      nm.appendChild(el('span', null, meta));
      it.appendChild(nm);
      it.addEventListener('click', function () { openArtifactFile(f); });
      body.appendChild(it);
    });
    if (items.length > ART.limit) {
      var more = el('button', 'mini wide', 'Показать ещё ' + String(Math.min(200, items.length - ART.limit)) + ' из ' + String(items.length - ART.limit));
      more.addEventListener('click', function () { ART.limit += 200; drawArtifacts(); });
      body.appendChild(more);
    }
  }
  p.appendChild(body);

  var foot = el('div', 'foot');
  var f1 = el('div', 'f1');
  f1.appendChild(el('div', null, ART.drafts ? 'Показаны черновики' : 'Показаны готовые файлы'));
  var lab = el('label', 'sw');
  var cb = el('input'); cb.type = 'checkbox'; cb.checked = !!ART.drafts;
  cb.addEventListener('change', function () { ART.drafts = cb.checked; ART.limit = 200; drawArtifacts(); });
  lab.appendChild(cb); lab.appendChild(el('i'));
  foot.appendChild(f1); foot.appendChild(lab);
  p.appendChild(foot);
  document.body.appendChild(p);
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
  var artBlock = renderArtifacts();
  if (artBlock) app.appendChild(artBlock);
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

BUILD = hashlib.sha1((CSS + JS).encode('utf-8')).hexdigest()[:8]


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
            page = (PAGE.replace('<link rel="stylesheet" href="app.css">',
                                 '<link rel="stylesheet" href="app.css?v=' + BUILD + '">')
                        .replace('<script src="app.js"></script>',
                                 '<script src="app.js?v=' + BUILD + '"></script>'))
            return self._send(200, page, 'text/html; charset=utf-8')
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
            if path == '/api/artifacts':
                secret = str(BOT.load_config().get('bot_token') or '')
                chat_id = BOT.check_app_token(secret, str((payload or {}).get('chat') or ''))
                cur = current_chat(chat_id) if chat_id else {}
                acc = str(cur.get('account') or (payload or {}).get('account') or '')
                aich = str(cur.get('ai_chat_id') or (payload or {}).get('ai_chat_id') or '')[:80]
                title = str(cur.get('chat_title') or (payload or {}).get('title') or '')[:120]
                ids = {str(a.get('id')) for a in accounts_list()}
                if not acc or (ids and acc not in ids):
                    acc = str(settings_view()['account'])
                if not aich:
                    return self._json({'error': 'беседа не выбрана — выберите её в разделе «Беседа по умолчанию» ниже'}, 400)
                res = artifacts_state(acc, aich, bool((payload or {}).get('force')))
                res['title'] = title
                return self._json(res)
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
