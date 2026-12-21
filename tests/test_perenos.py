# -*- coding: utf-8 -*-
"""Сторожевые проверки передатчика (tb-preview).

Передатчик ходит в интернет по просьбе нашей страницы: браузеру читать
ответ чужого сайта запрещено правилом «чужой источник», а службе — можно.
Здесь проверяется главное:

  1) наружные узлы пропускаются, внутренние, местные и НАШИ СОБСТВЕННЫЕ — нет;
  2) переходы по перенаправлениям проверяются теми же правилами;
  3) отказ по адресу и способу случается до похода в сеть;
  4) слово-ключ живёт в закрытом файле и сравнивается полностью;
  5) проходы передатчика объявлены и на приёме, и на выдаче слова.

Сервер не поднимаем: модуль грузим по пути к файлу.
"""

import importlib.util
import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]

for _d in (ROOT / "apps/api/server",):
    if _d.is_dir() and str(_d) not in sys.path:
        sys.path.insert(0, str(_d))


def _load(rel, name):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="session")
def preview():
    return _load("apps/api/server/tb-preview.py", "tb_preview_perenos")


PERENOS_OK = [
    "https://www.terabox.com/api/quota",
    "http://example.com/x",
    "https://api.github.com/repos/7EnKo/oblako",
    "https://1.1.1.1/",
]

PERENOS_NO = [
    "",
    "ftp://example.com/",              # не тот способ передачи
    "file:///etc/passwd",              # не сеть вовсе
    "http://127.0.0.1:8790/perenos",   # своя же служба
    "http://localhost/x",
    "http://[::1]/",
    "http://10.1.2.3/",                # местная сеть
    "http://192.168.0.1/",
    "http://172.20.3.4/",
    "http://169.254.169.254/latest/meta-data/",   # узел сведений о машине
    "http://100.64.0.9/",              # сеть оператора
    "http://svc/",                     # имя без точки
    "http://metadata.google.internal/",
    "https://ai.konstant.tech/tbview/perenos",    # наш же узел
    "https://files.konstant.tech/",
    "https://user:pass@example.com/",  # ключ внутри ссылки
]


@pytest.mark.parametrize("url", PERENOS_OK)
def test_perenos_url_ok_passes_public(preview, url):
    assert preview._perenos_url_ok(url)


@pytest.mark.parametrize("url", PERENOS_NO)
def test_perenos_url_ok_blocks_internal(preview, url):
    assert preview._perenos_url_ok(url) is False


def test_perenos_redirect_guard_refuses_internal(preview):
    """Переход по перенаправлению внутрь — отказ, а не тихий поход."""
    jump = preview._PerenosJump()
    with pytest.raises(ValueError):
        jump.redirect_request(None, None, 302, "Found", {}, "http://10.0.0.1/x")
    assert preview._perenos_url_ok("http://10.0.0.1/x") is False


def test_perenos_ask_refuses_before_network(preview):
    """Отказ по адресу и способу случается до всякого похода в сеть."""
    with pytest.raises(ValueError):
        preview._perenos_ask({"url": "http://127.0.0.1:8790/perenos"})
    with pytest.raises(ValueError):
        preview._perenos_ask({"url": "https://example.com/", "method": "TRACE"})
    with pytest.raises(ValueError):
        preview._perenos_ask({"url": "https://example.com/", "method": "PUT",
                              "body": "x" * (preview.PERENOS_IN_MAX + 1)})


def test_perenos_token_file_is_private(preview, tmp_path, monkeypatch):
    """Слово-ключ заводится один раз, лежит в закрытом файле и сравнивается
       полностью: чужое слово доступа не даёт."""
    key_file = tmp_path / "tb-perenos.token"
    monkeypatch.setattr(preview, "PERENOS_TOKEN_FILE", str(key_file))
    first = preview._perenos_token()
    second = preview._perenos_token()
    assert first == second
    assert len(first) > 20
    assert oct(os.stat(str(key_file)).st_mode & 0o777) in ("0o600", "0o700")

    class Ask:
        def __init__(self, value):
            self.headers = {"X-Tb-Perenos": value}

    assert preview._perenos_key_ok(Ask(first)) is True
    assert preview._perenos_key_ok(Ask("чужое")) is False
    assert preview._perenos_key_ok(Ask("")) is False
    assert preview._perenos_key_ok(Ask(first[:-1])) is False


def test_perenos_rate_limit(preview, monkeypatch):
    monkeypatch.setattr(preview, "PERENOS_PER_MIN", 3)
    preview.PERENOS_HITS.clear()
    got = [preview._perenos_rate_ok("тест") for _ in range(4)]
    assert got == [True, True, True, False]


def test_perenos_routes_present():
    """Проходы передатчика объявлены и на приёме, и на выдаче слова-ключа."""
    src = (ROOT / "apps/api/server/tb-preview.py").read_text(encoding="utf-8")
    assert '"/perenos"' in src
    assert '"/tbview/perenos"' in src
    assert '"/perenos/klyuch"' in src
    assert "X-Tb-Perenos" in src
