# -*- coding: utf-8 -*-
"""Проверки шага 2 (приём ответа ИИ-агента на сервере), tb-preview.

Покрытие:
  1) разбор строк ответа: обёртка события, текст по id (delta/замена), файлы,
     завершающая отметка object=="response";
  2) чтение ТОЛЬКО новыми байтами: недобранная строка держится в памяти,
     смещение считается по последней целой строке, дублей нет;
  3) окончание: готов / оборван / отменён (is_canceled==2) / ещё идёт;
  4) журнал переживает перезапуск (чтение-запись), старое чистится;
  5) история беседы: свежий адрес, answer_time, метка отмены — за одно чтение;
  6) честные исходы работника: готов, оборван, отменён, «ответ не пришёл»,
     «нужно обновить доступ», обновление адреса из истории;
  7) маршруты задания: проверка аккаунта/беседы/адреса, разделение по аккаунтам.

Сервер не поднимаем: модуль грузим по пути к файлу через importlib.
"""

import importlib.util
import json
import sys
import time as _time
import types
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
_n = 0


def _b(s):
    return s.encode('utf-8')


def _load():
    """Свежий модуль на каждый опыт — без переживания состояния между опытами."""
    global _n
    _n += 1
    spec = importlib.util.spec_from_file_location("tb_preview_step2_%d" % _n,
                                                  ROOT / "apps/api/server/tb-preview.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def preview(tmp_path, monkeypatch):
    mod = _load()
    mod.JOBS_FILE = str(tmp_path / "jobs.json")
    # Время и сеть подменяем: опыты идут молниеносно и без настоящих запросов.
    fake = types.SimpleNamespace(time=_time.time, sleep=lambda *_: None,
                                 strftime=_time.strftime)
    monkeypatch.setattr(mod, "time", fake)
    monkeypatch.setattr(mod, "_acct_cookie", lambda *a, **k: "cid=1")
    monkeypatch.setattr(mod, "_log", lambda *a, **k: None)
    return mod


ANSWER = "https://www.terabox.com/resp/a"
HIST = "https://www.terabox.com/chatlog/h"


def _mk_job(**kw):
    job = {'acc': '2', 'chat': 'c1', 'answer': 'm1', 'state': 'идёт',
           'url': ANSWER, 'hist': '', 'off': 0, 'parts': {}, 'text': '',
           'think': '', 'files': [], 'ready': False, 'answer_time': 0,
           'cancel': 0, 'since': _time.time(), 'seen': _time.time(), 'at_end': 0}
    job.update(kw)
    return job


# --------------------------------------------------------------------------- #
# 1) разбор строк ответа
# --------------------------------------------------------------------------- #

def test_payload_and_endmark(preview):
    p = preview
    assert p._is_end_mark('response') is True
    assert p._is_end_mark({'object': 'response', 'status': 'completed'}) is True
    assert p._is_end_mark({'data': {'object': 'response', 'status': 'completed'}}) is True
    assert p._is_end_mark({'object': 'response'}) is False          # без состояния — не отметка
    assert p._is_end_mark({'object': 'response', 'status': 'running'}) is False
    assert p._is_end_mark({'object': 'message'}) is False
    # строка с event_type отдаётся как есть
    assert p._payload_of({'event_type': 'x'}) == {'event_type': 'x'}
    # обёртка с result-строкой разворачивается
    got = p._payload_of({'result': json.dumps({'type': 'text', 'text': 'a'})})
    assert got == {'type': 'text', 'text': 'a'}
    assert p._payload_of({'a': 1}) == {'a': 1}


def test_job_event_text_delta_then_replace(preview):
    job = {}
    preview._job_event(job, _b('{"type":"text","object":"message","id":"m1","delta":true,"text":"прив"}'))
    preview._job_event(job, _b('{"type":"text","object":"message","id":"m1","delta":true,"text":"ет"}'))
    assert job['text'] == 'привет'
    # не-delta, длиннее — заменяем
    preview._job_event(job, _b('{"type":"text","object":"message","id":"m1","text":"привет!"}'))
    assert job['text'] == 'привет!'
    # не-delta, короче — оставляем прежнее
    preview._job_event(job, _b('{"type":"text","object":"message","id":"m1","text":"пр"}'))
    assert job['text'] == 'привет!'


def test_job_event_files_only_completed(preview):
    job = {}
    preview._job_event(job, b'{"type":"file","status":"running","name":"a.txt","url":"https://www.terabox.com/a"}')
    assert job.get('files') in (None, [])            # идущий файл не берём
    preview._job_event(job, b'{"type":"file","name":"a.txt","url":"https://www.terabox.com/a"}')
    assert len(job['files']) == 1                    # без status — считаем готовым
    preview._job_event(job, b'{"type":"file","status":"completed","id":"f2","name":"b.txt"}')
    assert len(job['files']) == 2


def test_job_event_end_mark(preview):
    job = {}
    preview._job_event(job, _b('{"object":"response","status":"completed"}'))
    assert job.get('ready') is True
    # без состояния — ещё не готово (иначе ответ обрывался бы на полуслове)
    job2 = {}
    preview._job_event(job2, b'{"object":"response"}')
    assert job2.get('ready') is None


def test_job_event_bad_line_ignored(preview):
    job = {}
    preview._job_event(job, b'not json at all')
    assert job.get('ready') is None and job.get('text') in (None, '')


# --------------------------------------------------------------------------- #
# 2) чтение только новыми байтами
# --------------------------------------------------------------------------- #

def test_job_ingest_partial_line_kept(preview):
    key, job = 'k', {}
    n1 = preview._job_ingest(key, job, b'a\nb_partial')
    assert n1 == len(b'a\n')                          # приняли только целую строку
    assert preview.JOB_IO[key]['tail'] == b'b_partial'   # хвост в памяти
    n2 = preview._job_ingest(key, job, b'_rest\nc\n')
    assert n2 == len(b'b_partial_rest\nc\n')          # достроили и приняли
    assert preview.JOB_IO[key]['tail'] == b''


def test_job_ingest_no_duplicates(preview):
    key, job = 'k', {}
    body = b'{"type":"text","object":"message","id":"m1","delta":true,"text":"X"}\n'
    assert preview._job_ingest(key, job, body) == len(body)
    assert job['text'] == 'X'
    # повторно те же байты не читаются: смещение растёт только на len(good)
    assert preview._job_ingest(key, job, b'') == 0
    assert job['text'] == 'X'


# --------------------------------------------------------------------------- #
# 3) окончание
# --------------------------------------------------------------------------- #

@pytest.mark.parametrize("job,want", [
    ({'ready': True}, 'готов'),
    ({'ready': True, 'answer_time': 5, 'cancel': 2}, 'готов'),
    ({'answer_time': 123, 'cancel': 2}, 'отменён'),
    ({'answer_time': 123, 'cancel': 1}, 'оборван'),
    ({'answer_time': 123, 'cancel': 0}, 'оборван'),
    ({'cancel': 2}, ''),                              # нет времени окончания
    ({}, ''),
])
def test_job_decide_states(preview, job, want):
    assert preview._job_decide(job) == want


# --------------------------------------------------------------------------- #
# 4) журнал
# --------------------------------------------------------------------------- #

def test_journal_roundtrip(preview):
    preview._jobs_save({'2:c1': _mk_job()})
    got = preview._jobs_load()
    assert got['2:c1']['chat'] == 'c1'
    assert got['2:c1']['state'] == 'идёт'


def test_journal_prunes_old_finished(preview):
    preview._jobs_save({'2:c1': {'state': 'готов', 'since': 1, 'at_end': 1}})
    assert preview._jobs_load() == {}                 # старое оконченное убрано
    preview._jobs_save({'2:c2': {'state': 'готов', 'since': _time.time(),
                                 'at_end': _time.time()}})
    assert '2:c2' in preview._jobs_load()             # свежее держим


def test_journal_keeps_running(preview):
    preview._jobs_save({'2:c9': {'state': 'идёт', 'since': 1, 'at_end': 0}})
    assert '2:c9' in preview._jobs_load()             # идущее не чистим даже старым


# --------------------------------------------------------------------------- #
# 5) история беседы
# --------------------------------------------------------------------------- #

def _hist_line(**kw):
    d = {'id': 'm1', 'object': 'message'}
    d.update(kw)
    return (json.dumps(d, ensure_ascii=False) + '\n').encode('utf-8')


def test_job_history_updates_url_time_cancel(preview, monkeypatch):
    key = '2:c1'
    preview._jobs_save({key: _mk_job(hist=HIST, url='')})
    body = _hist_line(answer_time=999, is_canceled=2, url=ANSWER)
    monkeypatch.setattr(preview, 'read_span', lambda u, ck, off, size: (body, len(body)))
    preview._job_history(key)
    j = preview._jobs_load()[key]
    assert j['url'] == ANSWER
    assert j['answer_time'] == 999
    assert j['cancel'] == 2


def test_job_history_skips_other_message(preview, monkeypatch):
    key = '2:c1'
    preview._jobs_save({key: _mk_job(hist=HIST, answer='m1', answer_time=0)})
    body = _hist_line(id='m9', answer_time=999)       # чужое сообщение
    monkeypatch.setattr(preview, 'read_span', lambda u, ck, off, size: (body, len(body)))
    preview._job_history(key)
    assert preview._jobs_load()[key]['answer_time'] == 0


def test_job_history_ignores_foreign_url(preview, monkeypatch):
    key = '2:c1'
    preview._jobs_save({key: _mk_job(hist=HIST, url='')})
    body = _hist_line(url='https://evil.example.com/x')
    monkeypatch.setattr(preview, 'read_span', lambda u, ck, off, size: (body, len(body)))
    preview._job_history(key)
    assert preview._jobs_load()[key]['url'] == ''      # чужой адрес не берём


# --------------------------------------------------------------------------- #
# 6) работник: честные исходы
# --------------------------------------------------------------------------- #

def _run_worker(preview, monkeypatch, job, responses):
    """Прогнать работника синхронно на поддельных чтениях файла."""
    preview.JOB_POLL_MIN = 0
    preview.JOB_POLL_MAX = 0
    preview.JOB_SILENT = 0.05
    preview.JOB_STEP = 4096
    key = job['acc'] + ':' + job['chat']
    preview._jobs_save({key: job})

    def fake(u, ck, off, size):
        b = responses.get(u, b'')
        if isinstance(b, Exception):
            raise b
        return b[off:off + size], len(b)

    monkeypatch.setattr(preview, 'read_span', fake)
    preview._job_worker(key)
    return preview._jobs_load()[key]


def test_worker_ready(preview, monkeypatch):
    data = (_b('{"type":"text","object":"message","id":"m1","delta":true,"text":"прив"}\n')
            + _b('{"object":"response","status":"completed"}\n'))
    j = _run_worker(preview, monkeypatch, _mk_job(), {ANSWER: data})
    assert j['state'] == 'готов'
    assert 'прив' in j['text']


def test_worker_interrupted(preview, monkeypatch):
    hist = _hist_line(answer_time=123, is_canceled=1)
    j = _run_worker(preview, monkeypatch, _mk_job(hist=HIST),
                    {HIST: hist, ANSWER: b'"partial"\n'})
    assert j['state'] == 'оборван'


def test_worker_canceled(preview, monkeypatch):
    hist = _hist_line(answer_time=123, is_canceled=2)
    j = _run_worker(preview, monkeypatch, _mk_job(hist=HIST),
                    {HIST: hist, ANSWER: b'"partial"\n'})
    assert j['state'] == 'отменён'


def test_worker_silent_gives_up(preview, monkeypatch):
    j = _run_worker(preview, monkeypatch, _mk_job(), {ANSWER: b''})
    assert j['state'] == 'ответ не пришёл'


def test_worker_expired_access(preview, monkeypatch):
    j = _run_worker(preview, monkeypatch, _mk_job(),
                    {ANSWER: RuntimeError('HTTP 401 unauthorized')})
    assert j['state'] == 'нужно обновить доступ'


def test_worker_refreshes_url_from_history(preview, monkeypatch):
    hist = _hist_line(url=ANSWER)                     # адрес без времени/отмены
    data = _b('{"object":"response","status":"completed"}\n')
    j = _run_worker(preview, monkeypatch, _mk_job(hist=HIST, url=''),
                    {HIST: hist, ANSWER: data})
    assert j['url'] == ANSWER
    assert j['state'] == 'готов'


# --------------------------------------------------------------------------- #
# 7) маршруты задания
# --------------------------------------------------------------------------- #

class _Dummy:
    def __init__(self, acc):
        self.headers = {'X-Tb-Account': acc} if acc is not None else {}
        self.client_address = ('127.0.0.1', 12345)
        self.out = []

    def _local_ok(self):
        return True

    def js(self, obj, code=200):
        self.out.append((code, obj))
        return obj


def _call_start(preview, monkeypatch, acc, d):
    monkeypatch.setattr(preview, '_job_spawn', lambda key: None)
    h = _Dummy(acc)
    preview.H._job_start(h, d)
    return h


def test_start_requires_account_and_chat(preview, monkeypatch):
    monkeypatch.setattr(preview, '_job_spawn', lambda key: None)
    h = _Dummy(None)
    preview.H._job_start(h, {'chat': 'c1'})
    assert h.out[-1][0] == 400
    h2 = _Dummy('2')
    preview.H._job_start(h2, {'chat': ''})
    assert h2.out[-1][0] == 400


def test_start_rejects_foreign_url(preview, monkeypatch):
    h = _call_start(preview, monkeypatch, '2', {'chat': 'c1', 'url': 'https://evil.example.com/x'})
    assert h.out[-1][0] == 400


def test_start_creates_job(preview, monkeypatch):
    h = _call_start(preview, monkeypatch, '2',
                    {'chat': 'c1', 'url': ANSWER, 'hist': HIST, 'answer': 'm1'})
    assert h.out[-1][0] == 200
    pub = h.out[-1][1]
    assert pub['state'] == 'идёт' and pub['chat'] == 'c1'
    assert preview._jobs_load()['2:c1']['url'] == ANSWER


def test_start_merges_running_job(preview, monkeypatch):
    _call_start(preview, monkeypatch, '2', {'chat': 'c1', 'url': ANSWER, 'answer': 'm1'})
    h = _call_start(preview, monkeypatch, '2',
                    {'chat': 'c1', 'url': ANSWER, 'answer': 'm2', 'hist': HIST})
    assert h.out[-1][1]['state'] == 'идёт'
    j = preview._jobs_load()['2:c1']
    assert j['answer'] == 'm2' and j['hist'] == HIST


def test_start_separates_accounts(preview, monkeypatch):
    _call_start(preview, monkeypatch, '2', {'chat': 'c1', 'url': ANSWER, 'answer': 'm1'})
    _call_start(preview, monkeypatch, '3', {'chat': 'c1', 'url': ANSWER, 'answer': 'm1'})
    store = preview._jobs_load()
    assert '2:c1' in store and '3:c1' in store


def test_state_and_stop(preview, monkeypatch):
    _call_start(preview, monkeypatch, '2', {'chat': 'c1', 'url': ANSWER, 'answer': 'm1'})
    monkeypatch.setattr(preview, '_job_spawn', lambda key: None)
    h = _Dummy('2')
    preview.H._job_state(h, {'chat': 'c1'})
    assert h.out[-1][0] == 200 and h.out[-1][1]['ok'] is True
    h2 = _Dummy('2')
    preview.H._job_state(h2, {'chat': 'нет'})
    assert h2.out[-1][0] == 404
    h3 = _Dummy('2')
    preview.H._job_stop(h3, {'chat': 'c1'})
    assert h3.out[-1][1]['ok'] is True
    assert preview._jobs_load() == {}
