#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
TeraBox Gold collector.

Заходит на веб-страницу «Центра Gold» под cookie аккаунта, проходит
доступные веб-задания (Play video, View image, Share files и т.д.)
и забирает награды. Задания с наградой в приложении (Invite friends,
Watch videos) пропускаются: их API требует параметров мобильного
клиента.

Запуск:
    tb-gold.py                # аккаунт по умолчанию ("Основной")
    tb-gold.py --account "Основной"
    tb-gold.py --dry-run      # только показать, что доступно
    tb-gold.py --info         # отдать состояние в виде JSON (без действий)
    tb-gold.py --cron         # пройти по аккаунтам, у которых включён автосбор
"""

import argparse
import base64
import hashlib
import json
import os
import re
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

ACCOUNTS_FILE = '/etc/nginx/tb-accounts.json'
LOG_FILE = '/var/log/tb-gold.log'
STATE_DIR = '/var/lib/tb-gold'
AUTO_FILE = '/etc/nginx/tb-gold-auto.json'
BASE = 'https://www.terabox.com'
UA = ('Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36')
CTX = ssl._create_unverified_context()

# Задания, которые нельзя выполнить через веб (нужны параметры приложения)
SKIP_KINDS = {
    48: 'Invite friends (только приложение)',
    39: 'Watch videos (нужен id видео из приложения)',
}
TASK_ACT = 'goldwall_task'
DAILY_FILE = '/etc/nginx/tb-gold-daily.json'

# Состояние задания в ответе службы: 2 — доступно, 3 — награда готова,
# 6 — уже получено, 7 — недоступно (нужно приложение или особые условия).
TASK_STATE = {2: 'available', 3: 'ready', 6: 'done', 7: 'locked'}


class Session:
    def __init__(self, cookies, verbose=False):
        self.cookies = cookies
        self.verbose = verbose
        self.bdstoken = ''
        self.jstoken = ''

    def _request(self, url, post=None, referer='https://www.terabox.com/wap/commercial/taskcenter'):
        headers = {
            'User-Agent': UA,
            'Cookie': self.cookies,
            'Accept': 'application/json, text/plain, */*',
            'Referer': referer,
            'X-Requested-With': 'XMLHttpRequest',
        }
        data = None
        if post is not None:
            data = json.dumps(post).encode()
            headers['Content-Type'] = 'application/json'
        req = urllib.request.Request(url, data=data, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=30, context=CTX) as resp:
                return resp.read().decode('utf-8', 'replace')
        except urllib.error.HTTPError as e:
            return 'HTTP %d %s' % (e.code, e.read().decode('utf-8', 'replace')[:200])
        except Exception as e:
            return 'ERR %s' % str(e)[:150]

    def load_tokens(self):
        html = self._request(BASE + '/wap/commercial/taskcenter')
        m = re.search(r'bdstoken":"([a-f0-9]+)"', html)
        if not m:
            raise RuntimeError('не удалось получить bdstoken (сессия истекла?)')
        self.bdstoken = m.group(1)
        m2 = re.search(r'jsToken":"(function[^"]+)"', html)
        if m2:
            raw = urllib.parse.unquote(m2.group(1))
            m3 = re.search(r'fn\("([A-F0-9]+)"\)', raw)
            if m3:
                self.jstoken = m3.group(1)

    def common(self):
        return {
            'app_id': '250528', 'web': '1', 'channel': 'dubox', 'clienttype': '5',
            'jsToken': self.jstoken, 'dp-logid': '1', 'bdstoken': self.bdstoken,
        }

    def api(self, path, params, post=None):
        url = BASE + path + '?' + urllib.parse.urlencode(params)
        txt = self._request(url, post=post)
        try:
            return json.loads(txt)
        except Exception:
            return {'errno': -1, 'errmsg': txt[:200]}

    def tasks(self):
        r = self.api('/rest/1.0/task/new/act/querybyname',
                     dict(self.common(), act_name=TASK_ACT))
        return {t['task_id']: t for t in (r.get('data') or {}).get('group', [])}

    def balance(self):
        r = self.api('/rest/1.0/inte/system/getrecord', self.common())
        return (r.get('data') or {}).get('can_used_cnt')

    def shop(self):
        r = self.api('/rest/1.0/inte/mall/list', self.common())
        out = []
        for it in (r.get('data') or {}).get('group', []):
            try:
                price = int(it.get('price') or 0)
            except Exception:
                price = 0
            if price <= 0:
                continue
            out.append({'id': it.get('id'), 'title': it.get('title') or '',
                        'price': price, 'kind': it.get('item_kind')})
        out.sort(key=lambda x: x['price'])
        return out

    def report(self, task):
        cfg = task['task_config_id']
        tid = task['task_id']
        kind = task['task_kind']
        now = int(time.time() * 1000)
        rid = 'FE_%d_%d' % (tid, now)
        src = '%s%d%d%d%d%s' % (self.bdstoken, cfg, tid, kind, now, rid)
        sign = base64.b64encode(hashlib.md5(src.encode()).hexdigest().encode()).decode()
        return self.api('/rest/1.0/task/common/report',
                        dict(self.common(), task_config_id=cfg, task_id=tid, task_kind=kind,
                             bdstoken=self.bdstoken, report_time=now, report_id=rid, sign=sign),
                        post={})

    def receive(self, task):
        return self.api('/rest/1.0/task/common/receive',
                        dict(self.common(), task_config_id=task['task_config_id'],
                             task_id=task['task_id']), post={})

    # ---------- ежедневные задания (тот же центр заданий, что в приложении) ----------
    DAILY_ACTS = 'newerv3,ad_tasks,daily_tasks_v2,newerv3_graduation_task'
    DAILY_APP = {'clienttype': '1', 'version': '4.31.0',
                 'channel': 'android_11_sdk_gphone_x86_64_bd-dubox_1024074a',
                 'devuid': '27F528610844DAD38E18F02C893B0F84|VMGAW2MKB',
                 'lang': 'en_US'}

    def daily_tasks(self):
        p = dict(self.common(), act_names=self.DAILY_ACTS, signin_remind_status='1')
        p.update(self.DAILY_APP)
        r = self.api('/rest/1.0/task/new/act/newdailytasks', p)
        d = r.get('data') or {}
        return ((d.get('newer_tasks') or []) + (d.get('daily_tasks') or [])
                + (d.get('ad_tasks') or []))

    def report_once(self, task):
        r = self.report(task)
        grp = ((r.get('data') or {}).get('group') or [])
        for x in grp:
            if x.get('task_id') == task.get('task_id'):
                return r, x
        return r, None

    # ---------- ежедневная отметка (check-in) ----------
    SIGNIN_CFG = 17

    def signin_info(self):
        r = self.api('/rest/1.0/task/signin/querybymonth',
                     dict(self.common(), task_config_id=self.SIGNIN_CFG, month=0))
        d = r.get('data') or {}
        if not d:
            return {}
        today = d.get('today_reward') or {}
        basic = today.get('basic_reward') or {}
        cont = today.get('continuous_reward') or {}
        reward = 0
        if basic.get('reward_kind') == 9:
            reward += int(basic.get('reward_size') or 0)
        if cont.get('reward_kind') == 9:
            reward += int(cont.get('reward_size') or 0)
        return {'signed': int(d.get('have_signed') or 0) == 1,
                'days': int(d.get('continuous_days') or 0),
                'reward': reward}

    def signin_do(self):
        st = self.signin_info()
        if not st:
            return None, 'нет ответа службы отметки'
        if st['signed']:
            return st, 'уже отмечено'
        r = self.api('/rest/1.0/task/signin/receive',
                     dict(self.common(), task_config_id=self.SIGNIN_CFG), post={})
        if r.get('errno') != 0:
            return st, 'отметка не принята: %s %s' % (r.get('errno'), r.get('errmsg'))
        return st, 'ok'


# ---------- память о прошлых сборах ----------

def read_state():
    try:
        with open(os.path.join(STATE_DIR, 'state.json'), encoding='utf-8') as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def write_state(acc_id, rec):
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        st = read_state()
        st[str(acc_id)] = rec
        tmp = os.path.join(STATE_DIR, 'state.json.tmp')
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(st, f, ensure_ascii=False, indent=1)
        os.replace(tmp, os.path.join(STATE_DIR, 'state.json'))
    except Exception:
        pass


def read_auto():
    try:
        with open(AUTO_FILE, encoding='utf-8') as f:
            d = json.load(f)
        return {str(k): bool(v) for k, v in d.items()} if isinstance(d, dict) else {}
    except Exception:
        return {}


def read_daily():
    """Включён ли автосбор заданий приложения для каждого аккаунта.
    Про кого ничего не записано — считаем, что включён."""
    try:
        with open(DAILY_FILE, encoding='utf-8') as f:
            d = json.load(f)
        return {str(k): bool(v) for k, v in d.items()} if isinstance(d, dict) else {}
    except Exception:
        return {}


def write_daily(flags):
    tmp = DAILY_FILE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(flags, f, ensure_ascii=False, indent=1)
    os.replace(tmp, DAILY_FILE)


def run_file(acc_id):
    return os.path.join(STATE_DIR, '%s.run' % acc_id)


def is_running(acc_id):
    """Идёт ли сейчас сбор по этому аккаунту (по свежести отметки)."""
    try:
        age = time.time() - os.path.getmtime(run_file(acc_id))
        return age < 600
    except Exception:
        return False


# ---------- сведения для страницы ----------

def info(sess):
    """Баланс, задания и магазин одним ответом. Ничего не меняет."""
    bal = sess.balance()
    tasks = []
    for t in sess.tasks().values():
        qs = t.get('query_status')
        try:
            reward = int(json.loads(t.get('reward_info') or '{}').get('size', 0))
        except Exception:
            reward = 0
        title = (t.get('text') or {}).get('title') or ('task %s' % t.get('task_id'))
        sub = (t.get('text') or {}).get('sub_title') or ''
        kind = t.get('task_kind')
        tasks.append({
            'id': t.get('task_id'),
            'kind': kind,
            'title': title,
            'sub': sub,
            'reward': reward,
            'cur': t.get('cur_val') or 0,
            'target': t.get('target_val') or 1,
            'state': TASK_STATE.get(qs, 'other'),
            'app_only': kind in SKIP_KINDS,
            'url': (t.get('extra_info') or {}).get('url') or '',
        })
    try:
        st = sess.signin_info()
    except Exception:
        st = {}
    if st:
        tasks.insert(0, {
            'id': 0, 'kind': 'signin',
            'title': 'Ежедневная отметка',
            'sub': 'подряд дней: %s' % st.get('days', 0),
            'reward': st.get('reward', 0),
            'cur': 1 if st.get('signed') else 0, 'target': 1,
            'state': 'done' if st.get('signed') else 'available',
            'app_only': False, 'url': '',
        })
    order = {'ready': 0, 'available': 1, 'locked': 2, 'done': 3, 'other': 4}
    tasks.sort(key=lambda x: (order.get(x['state'], 9), -x['reward'], x['id'] or 0))
    return {'balance': bal, 'tasks': tasks, 'shop': sess.shop()}


JOURNAL_FILE = os.path.join(STATE_DIR, 'journal.jsonl')


def _journal(acc_id, t, reward):
    """Запись о полученной награде: по ней потом видно, что и сколько раз
    повторяется и сколько Gold приносит."""
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        rec = {'ts': int(time.time()), 'acc': str(acc_id or ''),
               'task_id': t.get('task_id'), 'kind': t.get('task_kind'),
               'title': (t.get('text') or {}).get('title') or '',
               'reward': reward}
        with open(JOURNAL_FILE, 'a', encoding='utf-8') as f:
            f.write(json.dumps(rec, ensure_ascii=False) + '\n')
    except Exception:
        pass


def _do_daily_task(sess, t, reward, details, acc_id, title):
    """Проходит задание приложения до конца: отчитывается о каждом шаге и
    забирает награду, потом, если задание снова доступно (можно повторить),
    продолжает — пока не кончится лимит max_rec_cnt или прогресс не встанет.
    Возвращает, сколько Gold получилось забрать."""
    got = 0
    cur = t
    steps = 0
    while steps < 260:
        st = cur.get('query_status')
        if st == 3:
            rr = sess.receive(cur)
            if rr.get('errno') != 0:
                details.append('  ! %-28s награда не получена: %s %s' %
                               (title[:28], rr.get('errno'), rr.get('errmsg')))
                break
            got += reward
            steps += 1
            _journal(acc_id, cur, reward)
            try:
                max_rec = int(cur.get('max_rec_cnt') or 1)
                has_rec = int(cur.get('has_rec_cnt') or 0) + 1
            except Exception:
                max_rec, has_rec = 1, 1
            if has_rec >= max_rec:
                break
            nxt = None
            try:
                for x in sess.daily_tasks():
                    if x.get('task_id') == cur.get('task_id'):
                        nxt = x
                        break
            except Exception:
                nxt = None
            if not nxt or nxt.get('query_status') != 2:
                break
            cur = nxt
            time.sleep(0.35)
            continue
        if st != 2:
            break
        try:
            target = int(cur.get('target_val') or 1)
            has_rec = int(cur.get('has_rec_cnt') or 0)
            cur_val = int(cur.get('cur_val') or 0)
            max_rec = int(cur.get('max_rec_cnt') or 1)
        except Exception:
            target, has_rec, cur_val, max_rec = 1, 0, 0, 1
        # у повторяемых заданий счётчик идёт накопительно: 60, 120, 180...
        goal = target * (has_rec + 1) if max_rec > 1 else target
        need = goal - cur_val
        if need <= 0:
            need = 1
        moved = False
        for _ in range(min(need, 130)):
            r, x = sess.report_once(cur)
            if r.get('errno') != 0 or x is None:
                details.append('  - %-28s пропуск: нужны доп. параметры (%s)' %
                               (title[:28], r.get('errmsg') or r.get('errno')))
                steps = 260
                break
            steps += 1
            if x.get('query_status') == 3:
                cur = x
                moved = True
                break
            if (x.get('cur_val') or 0) <= (cur.get('cur_val') or 0):
                break  # отчёт не двигает прогресс — задание не сделать запросами
            cur = x
            moved = True
            time.sleep(0.35)
        if not moved:
            break
    if got:
        details.append('  + %-28s +%s Gold' % (title[:28], got))
    return got


def repeat_stats(days=7):
    """Что повторяется: сколько раз и сколько Gold принесло за период."""
    now = time.time()
    lim = now - days * 86400
    agg = {}
    try:
        with open(JOURNAL_FILE, encoding='utf-8') as f:
            for line in f:
                try:
                    r = json.loads(line)
                except Exception:
                    continue
                if (r.get('ts') or 0) < lim:
                    continue
                key = (r.get('title') or '?')
                a = agg.setdefault(key, {'title': key, 'times': 0, 'gold': 0, 'accs': {}})
                a['times'] += 1
                a['gold'] += int(r.get('reward') or 0)
                acc = str(r.get('acc') or '')
                a['accs'][acc] = a['accs'].get(acc, 0) + 1
    except Exception:
        pass
    out = sorted(agg.values(), key=lambda x: (-x['gold'], -x['times']))
    return out


def collect(sess, dry_run=False, verbose=False, daily=True, only_daily=False, acc_id=''):
    """Проходит задания и забирает награды. Возвращает (before, after, details).

    daily=False — не трогать задания приложения, only_daily=True — сделать
    только их (веб-задания пропускаются)."""
    before = sess.balance()
    details = []
    earned = 0
    if before is None:
        raise RuntimeError('не удалось получить баланс Gold')

    if not only_daily:
        # забираем всё, что уже накопилось
        if not dry_run:
            sess.api('/rest/1.0/task/common/autoreceive', sess.common())

        # ежедневная отметка
        if dry_run:
            st = sess.signin_info()
            if st and not st['signed']:
                details.append('  + %-28s %s Gold (доступно)' % ('Ежедневная отметка', st['reward']))
        else:
            st, res = sess.signin_do()
            if res == 'ok':
                earned += (st or {}).get('reward', 0)
                details.append('  + %-28s +%s Gold' % ('Ежедневная отметка', (st or {}).get('reward', 0)))
            elif res != 'уже отмечено':
                details.append('  ! %-28s %s' % ('Ежедневная отметка', res))

        tasks = sess.tasks()
        for tid, t in sorted(tasks.items()):
            title = (t.get('text') or {}).get('title') or ('task %s' % tid)
            kind = t.get('task_kind')
            status = t.get('query_status')
            reward = json.loads(t.get('reward_info') or '{}').get('size', 0)
            target = t.get('target_val') or 1

            if status != 2:
                continue  # уже получено / недельное / неактивно
            if kind in SKIP_KINDS:
                details.append('  - %-28s пропуск: %s' % (title[:28], SKIP_KINDS[kind]))
                continue

            if dry_run:
                details.append('  + %-28s %s Gold (доступно)' % (title[:28], reward))
                continue

            ok = False
            for _ in range(max(1, target)):
                r = sess.report(t)
                if r.get('errno') != 0:
                    details.append('  - %-28s пропуск: нужны доп. параметры (%s)' %
                                   (title[:28], r.get('errmsg') or r.get('errno')))
                    break
                cur = sess.tasks().get(tid) or {}
                if cur.get('query_status') == 3:
                    rr = sess.receive(t)
                    if rr.get('errno') == 0:
                        ok = True
                    else:
                        details.append('  ! %-28s награда не получена: %s %s' %
                                       (title[:28], rr.get('errno'), rr.get('errmsg')))
                    break
                time.sleep(0.7)
            if ok:
                earned += reward
                details.append('  + %-28s +%s Gold' % (title[:28], reward))

    if daily:
        # ежедневные задания приложения (отчёт о выполнении + награда)
        try:
            dts = sess.daily_tasks()
        except Exception as e:
            dts = []
            details.append('  ! ежедневные задания: %s' % str(e)[:80])
        for t in dts:
            title = (t.get('text') or {}).get('title') or ('задание %s' % t.get('task_id'))
            status = t.get('query_status')
            try:
                reward = int(json.loads(t.get('reward_info') or '{}').get('size', 0))
            except Exception:
                reward = 0
            if status == 3:
                if dry_run:
                    details.append('  + %-28s %s Gold (награда готова)' % (title[:28], reward))
                else:
                    rr = sess.receive(t)
                    if rr.get('errno') == 0:
                        earned += reward
                        details.append('  + %-28s +%s Gold' % (title[:28], reward))
                        _journal(acc_id, t, reward)
                    else:
                        details.append('  ! %-28s награда не получена: %s %s' %
                                       (title[:28], rr.get('errno'), rr.get('errmsg')))
                continue
            if status != 2:
                continue
            # задание можно пройти несколько раз за день — идём до конца
            try:
                max_rec = int(t.get('max_rec_cnt') or 1)
                has_rec = int(t.get('has_rec_cnt') or 0)
            except Exception:
                max_rec, has_rec = 1, 0
            if max_rec > 1 and has_rec >= max_rec:
                continue
            if dry_run:
                details.append('  + %-28s %s Gold (ежедневное)' % (title[:28], reward))
                continue
            got = _do_daily_task(sess, t, reward, details, acc_id, title)
            earned += got

    # баланс на сервере обновляется с задержкой — читаем несколько раз
    after = None
    for _ in range(4):
        time.sleep(3)
        after = sess.balance()
        if after is not None and before is not None and after - before >= earned:
            break
    return before, after, details


def find_account(accounts, key):
    return next((a for a in accounts
                 if str(key) in (str(a.get('label')), str(a.get('name')), str(a.get('id')))), None)


def do_collect(acc, quiet=False, daily=None, only_daily=False):
    """Один прогон по аккаунту. Возвращает (код, строки для показа)."""
    acc_id = str(acc.get('id') or '')
    acc_name = acc.get('label') or acc.get('name') or acc_id
    stamp = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    out = []
    code = 0
    before = after = None
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        with open(run_file(acc_id), 'w') as f:
            f.write(stamp)
    except Exception:
        pass
    try:
        sess = Session(acc['cookies'])
        sess.load_tokens()
        if daily is None:
            daily = read_daily().get(acc_id, True)
        before, after, details = collect(sess, False, False, daily, only_daily, acc_id)
        gained = (after or 0) - (before or 0)
        out = ['%s  %s  Gold %s -> %s (+%s)' % (stamp, acc_name, before, after, gained)] + details
    except Exception as e:
        code = 1
        out = ['%s  %s  ОШИБКА: %s' % (stamp, acc_name, e)]
    finally:
        try:
            os.remove(run_file(acc_id))
        except Exception:
            pass
    write_state(acc_id, {
        'at': int(time.time()),
        'before': before,
        'after': after,
        'gained': (after or 0) - (before or 0) if before is not None and after is not None else None,
        'ok': code == 0,
        'lines': out[-14:],
    })
    if not quiet:
        print('\n'.join(out))
    _log('\n'.join(out))
    return code, out


def main():
    ap = argparse.ArgumentParser(description='TeraBox Gold collector')
    ap.add_argument('--account', default='Основной',
                    help='метка, имя или id аккаунта из tb-accounts.json')
    ap.add_argument('--dry-run', action='store_true', help='только показать доступные задания')
    ap.add_argument('--info', action='store_true', help='отдать состояние в JSON и выйти')
    ap.add_argument('--cron', action='store_true', help='пройти по аккаунтам с включённым автосбором')
    ap.add_argument('--daily', action='store_true', help='собрать только задания приложения')
    ap.add_argument('--daily-on', action='store_true', help='включить автосбор заданий приложения')
    ap.add_argument('--daily-off', action='store_true', help='выключить автосбор заданий приложения')
    ap.add_argument('--stats', type=int, nargs='?', const=7, default=None,
                    help='что повторялось за N дней (по умолчанию 7)')
    ap.add_argument('--verbose', action='store_true')
    args = ap.parse_args()

    accounts = json.load(open(ACCOUNTS_FILE))['accounts']

    if args.stats is not None:
        rows = repeat_stats(args.stats)
        for r in rows:
            print('%-28s раз %3d  Gold %4d' % (r['title'][:28], r['times'], r['gold']))
        return 0

    if args.cron:
        flags = read_auto()
        dflags = read_daily()
        rc = 0
        for acc in accounts:
            aid = str(acc.get('id'))
            auto = flags.get(aid, False)
            daily = dflags.get(aid, True)
            if not auto and not daily:
                continue
            c, _ = do_collect(acc, quiet=False, daily=daily, only_daily=not auto)
            rc = rc or c
        return rc

    acc = find_account(accounts, args.account)
    if acc is None:
        print('аккаунт %r не найден' % args.account, file=sys.stderr)
        return 2
    acc_id = str(acc.get('id') or '')

    if args.daily_on or args.daily_off:
        dflags = read_daily()
        dflags[acc_id] = bool(args.daily_on)
        write_daily(dflags)
        print('%s: автосбор заданий приложения %s' %
              (acc.get('label') or acc_id, 'включён' if args.daily_on else 'выключен'))
        return 0

    if args.info:
        out = {'ok': False, 'id': acc_id,
               'name': acc.get('label') or acc.get('name') or acc_id,
               'auto': read_auto().get(acc_id, False),
               'daily_auto': read_daily().get(acc_id, True),
               'running': is_running(acc_id),
               'last': read_state().get(acc_id)}
        try:
            sess = Session(acc['cookies'])
            sess.load_tokens()
            out.update(info(sess))
            out['ok'] = True
        except Exception as e:
            out['error'] = str(e)
        print(json.dumps(out, ensure_ascii=False))
        return 0 if out['ok'] else 1

    if args.dry_run:
        sess = Session(acc['cookies'], args.verbose)
        try:
            sess.load_tokens()
            before, after, details = collect(sess, True, args.verbose,
                                             read_daily().get(acc_id, True), args.daily, acc_id)
        except Exception as e:
            print('ОШИБКА: %s' % e)
            return 1
        print('\n'.join(['%s  Gold %s' % (acc.get('label'), before)] + details))
        return 0

    if args.daily:
        return do_collect(acc, quiet=False, daily=True, only_daily=True)[0]
    code, _ = do_collect(acc, quiet=False, daily=read_daily().get(acc_id, True))
    return code


def _log(text):
    try:
        with open(LOG_FILE, 'a', encoding='utf-8') as f:
            f.write(text + '\n')
    except Exception:
        pass


if __name__ == '__main__':
    sys.exit(main())
