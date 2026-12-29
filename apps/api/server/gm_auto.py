#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Автоматизация игры Gem Merge в приложении TeraBox (через эмулятор).

Читает состояние сцены через webview devtools, кликает по координатам.
Пишет прогресс в /var/lib/tb-gold/gemmerge.json, лог — в stdout.
"""

import json, os, re, time, urllib.request, sys, subprocess
import websocket

ADB = "/opt/android/sdk/platform-tools/adb"
PORT = "9225"
S = 1080.0 / 640.0          # design px -> device px
WIN_H = 1307.6844783715014  # visible design height
STATE_FILE = "/var/lib/tb-gold/gemmerge.json"
WANT_FILE = "/var/lib/tb-gold/gemmerge.want"
FILL_AFTER = 5              # столько уровней обычной игрой, потом сыпать в центр до Game Over
DAILY_FILE = "/var/lib/tb-gold/gm_daily.json"
LIMIT_FILE = "/var/lib/tb-gold/gm_daily_limit"
FLAGS_FILE = "/var/lib/tb-gold/gm_flags.json"
DAILY_LIMIT = 11            # партий в день: дальше игра платит не 3 Gold за уровень, а 1

def sh(args):
    return subprocess.run(args, capture_output=True, text=True, timeout=90).stdout

def adb(*a):
    return sh([ADB] + list(a))

def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)

def save_state(**kw):
    kw.setdefault("ts", int(time.time()))
    try:
        tmp = STATE_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(kw, f, ensure_ascii=False)
        os.replace(tmp, STATE_FILE)
    except Exception:
        pass

def want_mode():
    try:
        with open(WANT_FILE, encoding="utf-8") as f:
            v = f.read().strip()
        return v if v in ("play", "fill") else "auto"
    except Exception:
        return "auto"


def set_want(mode):
    try:
        with open(WANT_FILE, "w", encoding="utf-8") as f:
            f.write(mode)
    except Exception:
        pass


def flags_read():
    """Два независимых выключателя: играть уровни и запускать новые партии."""
    try:
        with open(FLAGS_FILE, encoding="utf-8") as f:
            d = json.load(f)
        return bool(d.get("play", True)), bool(d.get("start", True))
    except Exception:
        return True, True

def today_key():
    return time.strftime("%Y-%m-%d")

def daily_load():
    d = None
    try:
        with open(DAILY_FILE, encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        d = None
    if not isinstance(d, dict) or d.get("date") != today_key():
        d = {"date": today_key(), "games": 0, "gold": 0, "levels": 0, "cut": False, "low": 0}
    return d

def daily_save(d):
    try:
        tmp = DAILY_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False)
        os.replace(tmp, DAILY_FILE)
    except Exception:
        pass

def daily_limit():
    try:
        with open(LIMIT_FILE, encoding="utf-8") as f:
            v = int(f.read().strip())
        return v if 1 <= v <= 200 else DAILY_LIMIT
    except Exception:
        return DAILY_LIMIT

def daily_full(d=None):
    d = d or daily_load()
    return bool(d.get("cut")) or int(d.get("games") or 0) >= daily_limit()

def game_gold(texts):
    for t in texts:
        m = re.search(r"\+(\d+)\s*Gold", t or "", re.I)
        if m:
            return int(m.group(1))
    return None

def forward():
    pid = adb("shell", "pidof", "com.dubox.drive").strip()
    if not pid:
        return None
    adb("forward", "tcp:" + PORT, "localabstract:webview_devtools_remote_" + pid)
    return pid

def targets():
    try:
        return json.load(urllib.request.urlopen("http://127.0.0.1:%s/json/list" % PORT, timeout=10))
    except Exception as e:
        return []

def connect(match):
    for t in targets():
        if t.get("type") == "page" and match in (t.get("url") or ""):
            ws = websocket.create_connection(t["webSocketDebuggerUrl"], timeout=40)
            return Cdp(ws)
    return None

class Cdp:
    def __init__(self, ws):
        self.ws = ws
        self.mid = 0
    def ev(self, expr):
        self.mid += 1
        self.ws.send(json.dumps({"id": self.mid, "method": "Runtime.evaluate", "params": {"expression": expr, "returnByValue": True}}))
        while True:
            m = json.loads(self.ws.recv())
            if m.get("id") == self.mid:
                return m.get("result", {}).get("result", {}).get("value")

STATE_JS = """(() => { try {
  const scene = cc.director.getScene();
  const canvas = scene.getChildByName('Canvas');
  const gm = canvas.getChildByName('GameMain');
  const cb = gm.getChildByName('colliderBox');
  const comp = (cb._components || []).find(c => 'currentLevel' in c);
  const fs = [];
  cb.children.forEach(n => { const fc = (n._components || []).find(c => 'id' in c); if (fc) fs.push({x: Math.round(n.x), y: Math.round(n.y), id: fc.id}); });
  const labels = [];
  const walk = (n) => { const lbl = (n._components || []).find(c => c && typeof c.string === 'string'); if (lbl && lbl.string.trim() && n.activeInHierarchy) { const wp = n.convertToWorldSpaceAR(cc.v2(0, 0)); labels.push({t: lbl.string.trim().slice(0, 40), n: n.name, x: Math.round(wp.x), y: Math.round(wp.y)}); } n.children.forEach(walk); };
  walk(canvas);
  const cur = comp.currentFruit;
  let curId = null;
  if (cur) { const fc = (cur._components || []).find(c => 'id' in c); curId = fc ? fc.id : null; }
  return JSON.stringify({score: comp.score, cur: cur ? {x: Math.round(cur.x), id: curId} : null, creating: !!comp.isCreating, fruits: fs, labels: labels.slice(0, 60), failed: !!comp.isGameFailed});
} catch (e) { return JSON.stringify({err: String(e)}); } })()"""

LIGHT_JS = """(() => { try {
  const scene = cc.director.getScene();
  const canvas = scene.getChildByName('Canvas');
  const gm = canvas.getChildByName('GameMain');
  const cb = gm.getChildByName('colliderBox');
  const comp = (cb._components || []).find(c => 'currentLevel' in c);
  return JSON.stringify({cur: comp.currentFruit ? 1 : 0, creating: !!comp.isCreating, score: comp.score});
} catch (e) { return JSON.stringify({err: String(e)}); } })()"""

def state(c):
    v = c.ev(STATE_JS)
    try:
        return json.loads(v)
    except Exception:
        return {"err": v}

def light_state(c):
    """Быстрое чтение: только «камешек в руке / идёт бросок», без обхода сцены."""
    v = c.ev(LIGHT_JS)
    try:
        return json.loads(v)
    except Exception:
        return {}

def tap_world(c, wx, wy):
    px = int(round(wx * S))
    py = int(round((WIN_H - wy) * S))
    adb("shell", "input", "tap", str(px), str(py))
    return px, py

def ad_on_top():
    out = adb("shell", "dumpsys", "activity", "activities")
    for line in out.splitlines():
        if "mResumedActivity" in line:
            return "AppLovin" in line
    return False

def resume():
    log("реклама поверх игры — перезапускаем приложение")
    adb("shell", "am", "force-stop", "com.dubox.drive")
    time.sleep(1)
    adb("shell", "am", "start", "-a", "android.intent.action.VIEW", "-d",
        "terabox://h5?url=https%3A%2F%2Fwww.terabox.com%2Fwap%2Fcommercial%2Ftaskcenter", "com.dubox.drive")
    time.sleep(16)
    forward()
    time.sleep(2)
    c = connect("taskcenter")
    if not c:
        log("после перезапуска не нашли список заданий")
        return None
    js = "(() => { const b=[...document.querySelectorAll('button')].filter(x=>x.textContent.trim()==='Play'); if(b[1]){b[1].click(); return 'ok';} return 'nobtn'; })()"
    log("снова открываем игру:", c.ev(js))
    time.sleep(14)
    g = connect("gemmerge")
    if not g:
        log("после перезапуска игра не открылась")
        return None
    return g

def pick(st):
    cur = st.get("cur") or {}
    cid = cur.get("id")
    fs = st.get("fruits") or []
    cands = [-180, -135, -90, -45, 0, 45, 90, 135, 180]
    best, bestv = 0, 1e9
    for cx in cands:
        v = 0.0
        for f in fs:
            d = abs(f["x"] - cx)
            if f["id"] == cid:
                v -= 1000 - d
            else:
                v += max(0, 110 - d)
        if v < bestv:
            best, bestv = cx, v
    return best

DROP_JS = """(tx) => { try {
  const scene = cc.director.getScene();
  const canvas = scene.getChildByName('Canvas');
  const gm = canvas.getChildByName('GameMain');
  const cb = gm.getChildByName('colliderBox');
  const comp = (cb._components || []).find(c => 'currentLevel' in c);
  if (comp.isCreating) return 'busy';
  // 1) пока на экране окно (уровень пройден, настройки, конец партии) — физика
  //    выключена: брошенный камешек так и висит в точке появления, а на него
  //    через 0.3 с ложится следующий. После закрытия окна они «выстреливают»
  //    друг из друга, камешек остаётся в верхней зоне и через секунду игра
  //    объявляет GAME OVER при почти пустом поле.
  if (!cc.director.getPhysicsManager().enabled) return 'paused';
  const dl = cc.find('Canvas/DialogLayer/root');
  if (dl && dl.children.some(n => n.name === 'maskNode')) return 'paused';
  // 2) не бросаем, если камешек в руке — это на самом деле уже летящий
  if (!comp.currentFruit || comp.currentFruit === comp.fallingFruit) return 'busy';
  const ev = { getLocation: () => cc.v2(tx + 320, 500) };
  comp.onTouchStart(ev);
  comp.onTouchEnd(ev);
  return 'ok';
} catch (e) { return 'err ' + e; } }"""

def drop_at(tx, c=None):
    """Отпускаем камешек: зовём тот же обработчик касания, что и палец,
    только без полусекундной задержки на ввод в эмуляторе."""
    if c is not None:
        try:
            r = c.ev('(%s)(%d)' % (DROP_JS, int(tx)))
            if r == 'ok':
                return 'js'
            if r in ('paused', 'busy'):
                return r
        except Exception:
            pass
    px = int(round((tx + 320.0) * S))
    adb("shell", "input", "tap", str(px), "1100")
    return 'adb'

def level_no(labels):
    for l in labels:
        if l.get("n") == "levelFrom":
            try:
                return int(l.get("t"))
            except Exception:
                pass
    return None

def main():
    rounds = int(sys.argv[1]) if len(sys.argv) > 1 else 100000
    forward()
    cdp = connect("gemmerge")
    if not cdp:
        cdp = resume()
    if not cdp:
        log("не удалось подключиться к игре")
        save_state(status="нет связи с игрой", running=False)
        return
    cleared = 0          # сколько уровней пройдено в этом забеге
    drops = 0            # сколько камней брошено в этом забеге
    last_wait_log = 0.0
    last_report = 0.0
    last_drop_at = 0.0
    pause_logged = False
    err_seen = 0
    prev_score = None    # счёт на прошлом круге: по нему видно начало новой партии
    day_counted = False  # эта партия уже учтена в дневном счёте
    mode = "play"        # play | fill
    save_state(status="запуск", cleared=0, mode=mode, score=None, level=None, fruits=0)
    for i in range(rounds):
        if ad_on_top():
            save_state(status="реклама — перезапуск приложения", cleared=cleared, mode=mode)
            cdp = resume()
            if not cdp:
                log("перезапуск приложения не помог")
                time.sleep(10)
                cdp = None
                continue
            continue
        if cdp is None:
            forward()
            cdp = connect("gemmerge") or resume()
            if not cdp:
                time.sleep(5)
                continue
        try:
            st = state(cdp)
        except Exception as e:
            log("обрыв связи с игрой:", str(e)[:60])
            try:
                cdp.ws.close()
            except Exception:
                pass
            cdp = None
            time.sleep(3)
            continue
        if "err" in st:
            err_seen += 1
            if err_seen % 10 == 1:
                log("состояние сцены не прочиталось:", str(st["err"])[:80])
            time.sleep(0.3)
            continue
        labels = {l["t"]: l for l in st.get("labels", [])}
        lv = level_no(st.get("labels", []))
        fruits = len(st.get("fruits") or [])
        sc = st.get("score")
        if prev_score is not None and sc is not None and (prev_score - sc) > 50:
            cleared = 0
            drops = 0
            if want_mode() != "auto":
                set_want("auto")
            log("новая партия — счёт уровней с нуля")
        prev_score = sc
        want = want_mode()
        new_mode = want if want != "auto" else ("fill" if cleared >= FILL_AFTER else "play")
        if new_mode != mode:
            log("режим:", "наполняем поле" if new_mode == "fill" else "играем",
                "— выбран вручную" if want != "auto" else "— по счёту уровней")
            mode = new_mode

        def report(status="идёт", **kw):
            nonlocal last_report
            now = time.time()
            if status == "идёт" and now - last_report < 0.4:
                return
            last_report = now
            d = dict(status=status, score=st.get("score"), level=lv, fruits=fruits,
                     cleared=cleared, mode=mode, want=want_mode(),
                     daily=daily_load(), limit=daily_limit())
            d.update(kw)
            save_state(**d)

        play_on, start_on = flags_read()
        if not play_on and not start_on:
            log("оба выключателя выключены — останавливаемся")
            save_state(status="остановлено", score=None, level=None, fruits=0,
                       cleared=cleared, mode=mode, running=False)
            return
        # окна запуска новой партии — только при включённом автозапуске игр
        if (("Confirm" in labels or "OK" in labels or "Start Game" in labels
             or "Restart" in labels) and not start_on):
            report(status="пауза: автозапуск новых игр выключен")
            time.sleep(0.4)
            continue
        # прохождение уровней — только при включённой автоматизации уровней
        if "Next Level" in labels and not play_on:
            report(status="пауза: уровни выключены")
            time.sleep(0.4)
            continue

        if "Confirm" in labels or "OK" in labels:
            key = "Confirm" if "Confirm" in labels else "OK"
            l = labels[key]
            log("окно на экране: нажимаем", key, tap_world(cdp, l["x"], l["y"]))
            day_counted = False
            report(status="диалог: " + key)
            time.sleep(1.5)
            continue
        if "Start Game" in labels:
            if daily_full():
                log("дневной предел: %d партий за день — больше не начинаем" % daily_load().get("games", 0))
                save_state(status="дневной предел", score=st.get("score"), level=lv, fruits=fruits,
                           cleared=0, mode=mode, want=want_mode(),
                           daily=daily_load(), limit=daily_limit(), running=False)
                return
            l = labels["Start Game"]
            log("начинаем партию", tap_world(cdp, l["x"], l["y"]))
            cleared = 0
            drops = 0
            day_counted = False
            mode = "play"
            set_want("auto")
            report(status="новая игра")
            time.sleep(3)
            continue
        if "Next Level" in labels:
            l = labels["Next Level"]
            log("уровень пройден, идём дальше", tap_world(cdp, l["x"], l["y"]))
            cleared += 1
            report(status="уровень пройден")
            time.sleep(1.5)
            continue
        if "Restart" in labels:
            l = labels["Restart"]
            texts = [x["t"] for x in st.get("labels", [])]
            log("окно конца партии:", "; ".join(texts[:24]))
            if not day_counted:
                day_counted = True
                g = game_gold(texts)
                d = daily_load()
                d["games"] = int(d.get("games") or 0) + 1
                d["levels"] = int(d.get("levels") or 0) + cleared
                if g is not None:
                    d["gold"] = int(d.get("gold") or 0) + g
                    # после нескольких партий игра платит 1 Gold за уровень вместо 3
                    if cleared >= 4 and g <= cleared * 1.2:
                        d["low"] = int(d.get("low") or 0) + 1
                        if d["low"] >= 2 and not d.get("cut"):
                            d["cut"] = True
                            log("ставка упала: за %d уровней всего %d Gold — на сегодня заканчиваем" % (cleared, g))
                    else:
                        d["low"] = 0
                daily_save(d)
                log("дневной счёт: партий %d из %d, Gold за день %d" % (d["games"], daily_limit(), d["gold"]))
                if daily_full(d):
                    log("дневной предел достигнут — останавливаемся до завтра")
                    save_state(status="дневной предел: %d партий, %d Gold" % (d["games"], d["gold"]),
                               score=st.get("score"), level=lv, fruits=fruits, cleared=cleared,
                               mode=mode, want=want_mode(), daily=d, limit=daily_limit(), running=False)
                    return
            log("окно на экране: перезапускаем партию", tap_world(cdp, l["x"], l["y"]))
            cleared = 0
            drops = 0
            set_want("auto")
            report(status="партия окончена")
            time.sleep(3)
            continue
        if not st.get("cur") or st.get("creating"):
            # ждём следующий камешек частыми лёгкими опросами — бросаем, как только он появился
            ready = False
            for _ in range(24):
                time.sleep(0.05)
                l = light_state(cdp)
                if l.get("err"):
                    break
                if l.get("cur") and not l.get("creating"):
                    ready = True
                    break
            if not ready and time.time() - last_drop_at > 3 and time.time() - last_wait_log > 4:
                last_wait_log = time.time()
                log("ждём новый камешек")
            report(status="ждём камешек")
            continue
        if not play_on:
            report(status="пауза: уровни выключены")
            time.sleep(0.4)
            continue
        tx = pick(st) if mode == "play" else 0
        how = drop_at(tx, cdp)
        if how in ("paused", "busy"):
            # окно на экране / камешек ещё в руке — не бросаем, ждём
            if how == "paused" and not pause_logged:
                pause_logged = True
                log("игра на паузе (открыто окно) — не бросаем, пока оно не закроется")
            report(status="пауза в игре" if how == "paused" else "ждём камешек")
            time.sleep(0.2)
            continue
        pause_logged = False
        drops += 1
        last_drop_at = time.time()
        if drops % 10 == 0:
            log("бросок %d · счёт %s · камней %s · в точку %s · режим %s · пройдено %d · способ %s" % (drops, st.get("score"), fruits, tx, "наполняем" if mode == "fill" else "играем", cleared, how))
        report()
        time.sleep(0.05)
    log("круги закончились")
    save_state(status="остановлено", score=None, level=None, fruits=0, cleared=cleared, mode=mode, running=False)

if __name__ == "__main__":
    main()
