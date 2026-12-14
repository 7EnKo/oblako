# -*- coding: utf-8 -*-
"""Проверки QR-кода публичной ссылки (tb-preview).

Покрытие:
  1) пускаем только наши публичные ссылки (ai.konstant.tech, files.konstant.tech
     и свой же сайт из заголовка Host), чужой адрес и не-ссылки — от ворот поворот;
  2) длинная или пустая ссылка не собирается;
  3) картинка — это в самом деле QR нужного адреса: рисуем её из самого файла
     и разбираем обратно в клетки, сверяем с набором клеток проверенного
     сборщика и считываем сканером (если он есть) — должен вернуться тот же адрес.

Сервер не поднимаем: модуль грузим по пути к файлу через importlib.
"""

import importlib.util
import io
import re
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
VENDOR = ROOT / "apps/api/server/vendor"
_n = 0

OUR_LINK = "https://ai.konstant.tech/f/AbC123xyzQ"


def _load():
    """Свежий модуль на каждый опыт — без переживания состояния между опытами."""
    global _n
    _n += 1
    spec = importlib.util.spec_from_file_location("tb_preview_qr_%d" % _n,
                                                  ROOT / "apps/api/server/tb-preview.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _ref_render(url, border=4):
    """Независимая сборка: клетки кода по проверенному сборщику из папки vendor."""
    if str(VENDOR) not in sys.path:
        sys.path.insert(0, str(VENDOR))
    if "qrcode" in sys.modules and str(VENDOR) not in getattr(sys.modules["qrcode"], "__file__", ""):
        del sys.modules["qrcode"]
    import qrcode
    assert str(VENDOR) in qrcode.__file__, "сборщик взят не из папки vendor"
    qr = qrcode.QRCode(border=border)
    qr.add_data(url)
    qr.make(fit=True)
    return qr.get_matrix()


def _svg_cells(svg):
    """Разбираем картинку обратно в клетки: у нас каждый тёмный квадратик —
       отдельная запись вида M x,y H x2 V y2."""
    box = re.search(r'viewBox="0 0 (\d+) (\d+)"', svg)
    assert box, "в картинке нет области отрисовки"
    n = int(box.group(1))
    grid = [[False] * n for _ in range(n)]
    marks = re.findall(r'M(\d+),(\d+)H(\d+)V(\d+)', re.search(r'd="([^"]+)"', svg).group(1))
    for x1, y1, x2, y2 in marks:
        for y in range(int(y1), int(y2)):
            for x in range(int(x1), int(x2)):
                grid[y][x] = True
    return grid


def _png(grid):
    PIL = pytest.importorskip("PIL.Image")
    n = len(grid)
    im = PIL.new("L", (n, n), 255)
    px = im.load()
    for y, row in enumerate(grid):
        for x, on in enumerate(row):
            if on:
                px[x, y] = 0
    im = im.resize((n * 8, n * 8), PIL.NEAREST)
    out = io.BytesIO()
    im.save(out, "PNG")
    return out.getvalue()


def _scan(png):
    cv2 = pytest.importorskip("cv2")
    numpy = pytest.importorskip("numpy")
    img = cv2.imdecode(numpy.frombuffer(png, numpy.uint8), cv2.IMREAD_GRAYSCALE)
    text, _pts, _straight = cv2.QRCodeDetector().detectAndDecode(img)
    return text


# --- 1. Кому можно, а кому нельзя -----------------------------------------

@pytest.mark.parametrize("url", [
    "https://ai.konstant.tech/f/AbC123xyzQ",
    "https://files.konstant.tech/s/Ref987",
    "https://ai.konstant.tech/v/Clip12",
    "http://files.konstant.tech/t/Text7",
])
def test_only_our_links(url):
    m = _load()
    assert m.qr_host_ok(url) is True
    assert m.make_qr_svg(url) and m.make_qr_svg(url).startswith('<svg')


@pytest.mark.parametrize("url", [
    "https://evil.example/f/AbC123",
    "https://ai.konstant.tech.evil.example/f/x",
    "ftp://ai.konstant.tech/f/AbC",
    "javascript:alert(1)",
    "ai.konstant.tech/f/AbC",
    "",
])
def test_foreign_links_refused(url):
    m = _load()
    assert m.qr_host_ok(url) is False
    assert m.make_qr_svg(url) is None


def test_own_site_by_host_header():
    """Свою же страницу пускаем: адрес ссылки совпал с адресом запроса."""
    m = _load()
    assert m.qr_host_ok("https://ai.konstant.tech/f/AbC", "ai.konstant.tech") is True
    assert m.qr_host_ok("https://ai.konstant.tech:443/f/AbC", "ai.konstant.tech:443") is True
    assert m.qr_host_ok("https://other.example/f/AbC", "ai.konstant.tech") is False


def test_too_long_and_empty():
    m = _load()
    long_link = "https://ai.konstant.tech/f/" + "x" * (m.QR_MAX + 10)
    assert m.make_qr_svg(long_link) is None
    assert m.make_qr_svg("   ") is None
    assert m.make_qr_svg(None) is None


# --- 2. Картинка = правильный и читаемый код ------------------------------

@pytest.mark.parametrize("url", [
    OUR_LINK,
    "https://files.konstant.tech/f/2fQ8sLmNpR7tVwXyZ",
    "https://ai.konstant.tech/v/Short",
])
def test_cells_match_verified_builder(url):
    """Клетки из нашей картинки совпадают с клетками проверенного сборщика."""
    m = _load()
    svg = m.make_qr_svg(url)
    ours = _svg_cells(svg)
    ref = _ref_render(url)
    assert len(ours) == len(ref), "размер кода не совпал"
    diff = [(y, x) for y, row in enumerate(ref) for x, on in enumerate(row) if bool(on) != ours[y][x]]
    assert diff == [], "клетки расходятся: %d" % len(diff)


def test_scan_reads_back_the_link():
    """Сканер по нашей картинке возвращает ровно тот адрес, что мы закодировали."""
    m = _load()
    got = _scan(_png(_svg_cells(m.make_qr_svg(OUR_LINK))))
    assert got == OUR_LINK


def test_border_keeps_quiet_zone():
    """Белое поле вокруг кода не меньше четырёх клеток — иначе сканеры спотыкаются."""
    m = _load()
    svg = m.make_qr_svg(OUR_LINK)
    grid = _svg_cells(svg)
    n = len(grid)
    code = _ref_render(OUR_LINK, border=0)     # только сам код, без поля
    edge = n - len(code)
    assert edge >= 8, "поле вокруг кода: %d клеток" % edge
    assert n // 2 - len(code) // 2 == edge // 2, "код стоит не по центру картинки"
    for i in range(edge // 2):
        assert not any(grid[i]) and not any(grid[n - 1 - i]), "в белом поле есть тёмные клетки"
        assert not any(row[i] for row in grid) and not any(row[n - 1 - i] for row in grid)


# --- 3. Сам адрес картинки: отдаём SVG, чужое — отказываем -----------------

class _Live:
    """Коротко поднятый сервер на свободном порту — чтобы проверить сам адрес."""

    def __init__(self, mod):
        self.srv = mod.ThreadingHTTPServer(("127.0.0.1", 0), mod.H)
        self.port = self.srv.server_address[1]
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *a):
        self.srv.shutdown()
        self.srv.server_close()

    def get(self, link, host=None):
        url = "http://127.0.0.1:%d/qr?u=%s" % (self.port, urllib.parse.quote(link, safe=""))
        req = urllib.request.Request(url)
        if host:
            req.add_header("Host", host)
        return urllib.request.urlopen(req, timeout=15)


def test_route_gives_picture():
    m = _load()
    with _Live(m) as srv:
        with srv.get(OUR_LINK) as r:
            assert r.status == 200
            assert r.headers.get("Content-Type", "").startswith("image/svg+xml")
            body = r.read().decode("utf-8")
            assert body.startswith("<svg") and "<path" in body
            # Картинка должна быть тем же кодом, что разбирали выше.
            assert _svg_cells(body) == _svg_cells(m.make_qr_svg(OUR_LINK))


def test_route_refuses_foreign():
    m = _load()
    with _Live(m) as srv:
        try:
            srv.get("https://evil.example/f/AbC")
            raise AssertionError("чужую ссылку приняли")
        except urllib.error.HTTPError as e:
            assert e.code == 400
            assert "error" in e.read().decode("utf-8")


def test_route_serves_own_host_from_header():
    """Ссылку на наш же сайт подтверждаем по адресу самого запроса."""
    m = _load()
    with _Live(m) as srv:
        with srv.get("https://ai.konstant.tech/f/AbC123", host="ai.konstant.tech") as r:
            assert r.status == 200
        try:
            srv.get("https://other.example/f/AbC123", host="ai.konstant.tech")
            raise AssertionError("чужой хост приняли")
        except urllib.error.HTTPError as e:
            assert e.code == 400
