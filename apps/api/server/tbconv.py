"""Служба преобразования документов на нашей стороне.

Берёт исходник либо из облака по его пути, либо прямо из присланных
браузером байтов, преобразует офисным конвертером и отдаёт готовый файл
одним ответом. Служба облака в этой дороге не участвует, поэтому отказ
приёма файлов облачной службы делу больше не мешает.
"""
import json
import os
import re
import shutil
import subprocess
import tempfile
import urllib.parse
import urllib.request

from flask import Flask, Response, jsonify, request

SOFFICE = '/usr/bin/soffice'
ACC_JSON = '/etc/nginx/tb-accounts.json'
STORE_HOST = 'c-jp.terabox.best'
APP_ID = 250528
MAXSIZE = 150 * 1024 * 1024
RUN_TIMEOUT = 240

# Какие направления умеет офисный конвертер. Для входа PDF нужен отдельный
# фильтр чтения: обычное чтение открывает PDF как рисунок и в документ
# Word его уже не переводит.
DIRECTIONS = {
    ('docx', 'pdf'): [],
    ('doc', 'pdf'): [],
    ('xlsx', 'pdf'): [],
    ('xls', 'pdf'): [],
    ('pptx', 'pdf'): [],
    ('ppt', 'pdf'): [],
    ('pdf', 'docx'): ['--infilter=writer_pdf_import'],
}

app = Flask(__name__)


def _accounts():
    try:
        with open(ACC_JSON, encoding='utf-8') as fh:
            return json.load(fh) or {}
    except Exception:
        return {}


def _cookie(pick=''):
    """Набор печенек аккаунта: выбранного браузером, иначе основного."""
    d = _accounts()
    accs = d.get('accounts') or []
    if not accs:
        return ''
    want = str(pick or d.get('active') or '')
    for a in accs:
        if str(a.get('id')) == want:
            return str(a.get('cookies') or '')
    return str(accs[0].get('cookies') or '')


def _cloud_bytes(path, cookie):
    """Содержимое личного файла из облака. Служба хранилища отвечает
    перенаправлением на подписанный адрес — обычное чтение по адресу этот
    переход проходит и возвращает сам файл."""
    q = urllib.parse.urlencode({'method': 'download', 'app_id': APP_ID, 'path': path})
    req = urllib.request.Request(
        'https://%s/rest/2.0/pcs/file?%s' % (STORE_HOST, q),
        headers={'Cookie': cookie, 'User-Agent': 'Mozilla/5.0',
                 'Referer': 'https://www.terabox.best/'})
    with urllib.request.urlopen(req, timeout=300) as resp:
        return resp.read()


def _ext(name):
    return (os.path.splitext(str(name or ''))[1] or '').lstrip('.').lower()


def _safe(name):
    out = re.sub(r'[/\\:*?"<>|\r\n]+', '_', str(name or '')).strip()
    return out or 'документ'


@app.get('/ping')
def ping():
    return jsonify(ok=True, directions=sorted('%s2%s' % (a, b) for a, b in DIRECTIONS))


@app.post('/convert')
def convert():
    target = (request.form.get('target') or '').strip().lower()
    name = _safe(request.form.get('name'))
    cloud_path = (request.form.get('path') or '').strip()

    if target not in ('pdf', 'docx', 'xlsx', 'pptx'):
        return jsonify(ok=False, err='такой формат не поддержан'), 400

    if cloud_path:
        try:
            data = _cloud_bytes(cloud_path, _cookie(request.headers.get('X-Tb-Acc', '')))
        except Exception:
            return jsonify(ok=False, err='не удалось прочитать файл из облака'), 502
        ext = _ext(cloud_path)
    else:
        got = request.files.get('file')
        if got is None:
            return jsonify(ok=False, err='файл не приложен'), 400
        data = got.read()
        ext = _ext(got.filename)

    if not data:
        return jsonify(ok=False, err='файл пуст'), 400
    if len(data) > MAXSIZE:
        return jsonify(ok=False, err='файл слишком большой'), 400

    args = DIRECTIONS.get((ext, target))
    if args is None:
        return jsonify(ok=False, err='направление «%s → %s» здесь не поддержано' % (ext or 'файл', target)), 501

    work = tempfile.mkdtemp(prefix='tbconv-')
    try:
        src = os.path.join(work, 'in.' + (ext or 'bin'))
        with open(src, 'wb') as fh:
            fh.write(data)
        cmd = [SOFFICE, '--headless', '--norestore',
               '-env:UserInstallation=file://' + work + '/lo'] + args + [
               '--convert-to', target, '--outdir', work, src]
        subprocess.run(cmd, timeout=RUN_TIMEOUT, check=False,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        out = ''
        for f in sorted(os.listdir(work)):
            if f.lower().endswith('.' + target):
                out = os.path.join(work, f)
                break
        if not out:
            return jsonify(ok=False, err='преобразовать этот файл не удалось'), 500
        with open(out, 'rb') as fh:
            res = fh.read()
        return Response(res, mimetype='application/octet-stream', headers={
            'X-Result-Name': name + '.' + target,
            'X-Result-Size': str(len(res)),
            'Content-Length': str(len(res)),
        })
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == '__main__':
    app.run(host='127.0.0.1', port=8793)
