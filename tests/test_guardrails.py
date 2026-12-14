# -*- coding: utf-8 -*-
"""Сторожевые проверки проекта «Облако» (pytest).

Покрытие:
  1) allowed/_internal_host (tb-preview): пропуск только узлов хранилища,
     отказ внутренним/чужим/числовым адресам;
  2) _safe_ext/cache_path: путь копии ВСЕГДА внутри каталога копий;
  3) public_host (tb-share): чужой Host игнорируется;
  4) _storage_host (tb-bot): только узел хранилища и только https.

Сервер не поднимаем: модули грузим по пути к файлу через importlib.
"""

import hashlib
import importlib.util
import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]

for _d in (ROOT / "apps/api/server", ROOT / "apps/tg/server"):
    if _d.is_dir() and str(_d) not in sys.path:
        sys.path.insert(0, str(_d))


def _load(rel, name):
    """Грузим модуль по пути к файлу — без установки пакета и без запуска."""
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="session")
def preview():
    return _load("apps/api/server/tb-preview.py", "tb_preview_guard")


@pytest.fixture(scope="session")
def share():
    return _load("apps/api/server/tb-share.py", "tb_share_guard")


@pytest.fixture(scope="session")
def bot():
    return _load("apps/tg/server/tb-bot.py", "tb_bot_guard")


# --------------------------------------------------------------------------- #
# 1) tb-preview: _internal_host / allowed
# --------------------------------------------------------------------------- #

INTERNAL_HOSTS = [
    "",
    "localhost",
    "LOCALHOST.",
    "x.localhost",
    "127.0.0.1",
    "10.0.0.5",
    "172.16.3.4",
    "192.168.1.1",
    "169.254.0.1",
    "0.0.0.0",
    "255.255.255.255",
    "100.64.0.1",          # CGNAT
    "::1",
    "[::1]",
    "fe80::1",
    "::ffff:192.168.0.1",  # IPv4-mapped
]

PUBLIC_HOSTS = [
    "www.terabox.com",
    "8.8.8.8",
    "2606:4700:4700::1111",
]


@pytest.mark.parametrize("host", INTERNAL_HOSTS)
def test_preview_internal_host_blocks(preview, host):
    assert preview._internal_host(host) is True


@pytest.mark.parametrize("host", PUBLIC_HOSTS)
def test_preview_internal_host_passes_public(preview, host):
    assert preview._internal_host(host) is False


ALLOWED_URLS = [
    "https://www.terabox.com/s/abc",
    "http://cdn.terabox.app/f",
    "https://dubox.com/x",
    "https://www.1024terabox.com/x",
    "https://gs.terabox.best/f",
    "https://x.tv.terabox.com/z",
    "https://storage.googleapis.com/bucket/f",
]

BLOCKED_URLS = [
    "",
    "http://",
    "https://evil.com/x",
    "http://127.0.0.1/x",
    "http://10.0.0.1/x",
    "http://[::1]/x",
    "https://8.8.8.8/x",                # числовой внешний
    "https://2130706433/x",            # числовой в десятичной записи
    "ftp://www.terabox.com/x",
    "file:///etc/passwd",
    "https://www.terabox.com.evil.com/x",  # похоже на хранилище, но чужое
    "https://notterabox.com/x",
]


@pytest.mark.parametrize("url", ALLOWED_URLS)
def test_preview_allowed_accepts_storage(preview, url):
    assert preview.allowed(url) is True


@pytest.mark.parametrize("url", BLOCKED_URLS)
def test_preview_allowed_rejects(preview, url):
    assert preview.allowed(url) is False


# --------------------------------------------------------------------------- #
# 2) tb-preview: _safe_ext / cache_path
# --------------------------------------------------------------------------- #

@pytest.mark.parametrize("url,ext", [
    ("https://h/a.jpg", ".jpg"),
    ("https://h/a.JPG", ".jpg"),
    ("https://h/a.tar.gz", ".gz"),
    ("https://h/a.png?x=1&y=2", ".png"),
    ("https://h/", ".bin"),
    ("https://h/file", ".bin"),
    ("https://h/file.", ".bin"),
    ("https://h/file.averyverylongext", ".bin"),
    ("https://h/file.p n g", ".bin"),
])
def test_preview_safe_ext(preview, url, ext):
    got = preview._safe_ext(url)
    assert got == ext
    assert got.startswith(".") and "/" not in got and ".." not in got


CACHE_URLS = [
    "https://www.terabox.com/s/1.zip",
    "https://storage.googleapis.com/bucket/a.tar.gz",
    "https://h/a.tar.gz",
    "https://h/../../../root/secret",
    "https://h/f.gif",
    "https://h/no_ext",
]


@pytest.mark.parametrize("url", CACHE_URLS)
def test_preview_cache_path_stays_inside(preview, url):
    base = os.path.realpath(preview.CACHE)
    full = os.path.realpath(preview.cache_path(url, "cid=1"))
    assert os.path.dirname(full) == base
    assert full.startswith(base + os.sep)


def test_preview_cache_path_name_is_hash(preview):
    url, cookie = "https://www.terabox.com/f.zip", "cookie"
    key = hashlib.sha1((url + "|" + cookie).encode("utf-8")).hexdigest()
    assert os.path.basename(preview.cache_path(url, cookie)) == key + ".zip"


def test_preview_cache_path_differs_by_cookie(preview):
    url = "https://www.terabox.com/f.zip"
    assert preview.cache_path(url, "a") != preview.cache_path(url, "b")


# --------------------------------------------------------------------------- #
# 3) tb-share: public_host
# --------------------------------------------------------------------------- #

class _Req:
    def __init__(self, host=None):
        self.headers = {} if host is None else {"Host": host}


@pytest.mark.parametrize("host", [
    None,
    "",
    "evil.example.com",
    "EVIL.EXAMPLE.COM",
    "ai.konstant.tech.evil.com",
])
def test_share_public_host_ignores_foreign(share, host):
    assert share.public_host(_Req(host)) == share.SITE_HOST


def test_share_public_host_accepts_allowlisted(share):
    if not share.HOST_ALLOW:
        pytest.skip("список согласованных доменов пуст")
    host = sorted(share.HOST_ALLOW)[0]
    assert share.public_host(_Req(host + ":8443")) == host.lower()
    assert share.public_host(_Req(host.upper())) == host.lower()


# --------------------------------------------------------------------------- #
# 4) tb-bot: _storage_host / _host_matches_storage
# --------------------------------------------------------------------------- #

def _first_base(bot):
    if not bot.STORAGE_HOSTS:
        pytest.skip("список узлов хранилища пуст")
    return bot.STORAGE_HOSTS[0]


def test_bot_storage_host_accepts(bot):
    base = _first_base(bot)
    assert bot._storage_host("https://%s/way/1" % base) == base.lower()


def test_bot_storage_host_accepts_subdomain(bot):
    base = _first_base(bot)
    host = "cdn." + base
    assert bot._storage_host("https://%s/f" % host) == host.lower()


def test_bot_host_matches_storage_rejects_lookalike(bot):
    base = _first_base(bot)
    assert bot._host_matches_storage("evil" + base) is False
    assert bot._host_matches_storage(base + ".evil.com") is False
    assert bot._host_matches_storage("evil.example.com") is False


def test_bot_storage_host_rejects_bad(bot):
    base = _first_base(bot)
    bad = [
        "http://%s/f" % base,          # не https
        "https://%s:8443/f" % base,    # посторонний порт
        "https://%s:abc/f" % base,     # нечисловой порт
        "https://localhost/f",         # внутреннее имя
        "https://127.0.0.1/f",         # внутренний адрес
        "https://8.8.8.8/f",           # числовой, не узел хранилища
        "https://evil.example.com/f",  # чужой узел
        "/no/scheme",
        "",
        "https:///nohost",
    ]
    for url in bad:
        with pytest.raises(bot.TgError):
            bot._storage_host(url)
