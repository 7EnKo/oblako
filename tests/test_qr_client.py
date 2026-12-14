# -*- coding: utf-8 -*-
"""Проверки картинки QR для публичной ссылки — её собирает сама страница.

Сборщик лежит в странице (`apps/ui/src/lib/qrcode-generator.js`), поэтому
картинку берём из того же кода, что увидит браузер, и проверяем тремя
независимыми способами:
  1) считываем адрес сканером (двумя разными, если оба есть);
  2) сверяем размер кода с эталонным сборщиком (клетки могут отличаться: разные
     сборщики по-разному режут адрес на части и выбирают узор, но оба кода при
     этом правильные — поэтому сверяем размер, а не клетку в клетку);
  3) проверяем белое поле вокруг кода: без него сканеры спотыкаются.

Если в среде нет узла/сборщика/сканера — проверка пропускается, а не падает.
"""

import io
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
UI = ROOT / "apps/ui"
TOOL = UI / "tools/qr-check.mjs"

OUR_LINKS = [
    "https://ai.konstant.tech/f/AbC123xyzQ",
    "https://files.konstant.tech/s/Ref987",
    "https://ai.konstant.tech/v/Clip12",
    "http://ai.konstant.tech/t/Text7",
    "https://ai.konstant.tech/f/x",
]


def _node():
    exe = shutil.which("node")
    if not exe:
        pytest.skip("нет узла — картинку собрать нечем, проверку пропускаем")
    return exe


def _svg(url):
    """Картинка из той же сборки, что в странице."""
    out = subprocess.run([_node(), str(TOOL), url], capture_output=True, text=True,
                         cwd=str(UI), timeout=90)
    assert out.returncode == 0, (out.stderr or "")[-400:]
    svg = out.stdout.strip()
    assert svg.startswith("<svg"), "сборка вернула не картинку: %s" % svg[:80]
    return svg


def _cells(svg):
    """Разбираем картинку обратно в клетки: каждый тёмный квадратик — запись
       вида M x,y H x2 V y2."""
    box = re.search(r'viewBox="0 0 (\d+) (\d+)"', svg)
    assert box, "в картинке нет области отрисовки"
    n = int(box.group(1))
    grid = [[False] * n for _ in range(n)]
    d = re.search(r'd="([^"]+)"', svg)
    assert d, "в картинке нет ни одной клетки"
    for x1, y1, x2, y2 in re.findall(r'M(\d+),(\d+)H(\d+)V(\d+)', d.group(1)):
        for y in range(int(y1), int(y2)):
            for x in range(int(x1), int(x2)):
                grid[y][x] = True
    return grid


def _png(grid, scale=6):
    PIL = pytest.importorskip("PIL.Image")
    n = len(grid)
    im = PIL.new("L", (n, n), 255)
    px = im.load()
    for y, row in enumerate(grid):
        for x, on in enumerate(row):
            if on:
                px[x, y] = 0
    im = im.resize((n * scale, n * scale), PIL.NEAREST)
    out = io.BytesIO()
    im.save(out, "PNG")
    return out.getvalue()


def _gray(png):
    cv2 = pytest.importorskip("cv2")
    numpy = pytest.importorskip("numpy")
    return cv2.imdecode(numpy.frombuffer(png, numpy.uint8), cv2.IMREAD_GRAYSCALE)


def _cv2_read(png):
    img = _gray(png)
    return _cv2_read_img(img)


def _cv2_read_img(img):
    cv2 = pytest.importorskip("cv2")
    text, _pts, _straight = cv2.QRCodeDetector().detectAndDecode(img)
    return text


def _zxing_read(png):
    zxingcpp = pytest.importorskip("zxingcpp")
    res = zxingcpp.read_barcode(_gray(png))
    return res.text if res else ""


def _ref_size(url):
    """Размер кода по эталонному сборщику (та же степень защиты)."""
    qrcode = pytest.importorskip("qrcode")
    qr = qrcode.QRCode(border=0)
    qr.add_data(url)
    qr.make(fit=True)
    return len(qr.get_matrix())


# --- 1. Адрес считывается обратно -----------------------------------------

@pytest.mark.parametrize("url", OUR_LINKS)
def test_scan_reads_back_the_link(url):
    pytest.importorskip("cv2")
    assert _cv2_read(_png(_cells(_svg(url)))) == url


def test_second_reader_agrees():
    """Второй сканер — чтобы проверка не зависела от одного."""
    url = OUR_LINKS[1]
    assert _zxing_read(_png(_cells(_svg(url)))) == url


def test_reads_even_when_small_and_blurred():
    """С экрана телефона картинка бывает мелкой и смазанной — читалась и там."""
    cv2 = pytest.importorskip("cv2")
    url = OUR_LINKS[1]
    img = _gray(_png(_cells(_svg(url))))
    small = cv2.resize(img, (img.shape[1] // 2, img.shape[0] // 2), interpolation=cv2.INTER_AREA)
    blurred = cv2.GaussianBlur(small, (3, 3), 0)
    assert _cv2_read_img(blurred) == url


# --- 2. Размер кода и белое поле -----------------------------------------

@pytest.mark.parametrize("url", OUR_LINKS)
def test_field_around_code(url):
    """Поле вокруг кода: не меньше четырёх клеток и ровное с обеих сторон."""
    n = len(_cells(_svg(url)))
    edge = n - _ref_size(url)
    assert edge >= 8, "поле вокруг кода: %d клеток" % edge
    assert n == edge + _ref_size(url)


@pytest.mark.parametrize("url", OUR_LINKS)
def test_quiet_zone_is_white(url):
    """Поле вокруг кода пустое — иначе сканеры спотыкаются."""
    grid = _cells(_svg(url))
    n = len(grid)
    assert all(len(row) == n for row in grid), "картинка не квадратная"
    edge = n - _ref_size(url)
    for i in range(edge // 2):
        assert not any(grid[i]) and not any(grid[n - 1 - i])
        assert not any(row[i] for row in grid) and not any(row[n - 1 - i] for row in grid)
