#!/bin/sh
# Выкладка собранной страницы на сервер.
# Архив сборки уже лежит на сервере (/root/cloud-dist.tgz), скрипт запускается
# на самом сервере. Доступы к странице передаются снаружи, в файле их нет:
#
#   SITE_USER=<имя> SITE_PASS=<пароль> sh deploy-dist.sh [архив]
#
# Архив — содержимое папки build/ (после переезда на SvelteKit это index.html,
# каталог _app/ и значки), а не прежний dist/ с каталогом assets/.
#
# Порядок: проверка раздачи -> снимок прежней сборки -> разворот новой ->
# проверка, что страница отдаётся и что в сборке есть ожидаемые признаки.
set -e

ARCHIVE=${1:-/root/cloud-dist.tgz}
SITE=/var/www/agent-dark/cloud
URL=https://127.0.0.1

# Раздача должна отдавать оболочку на любой путь внутри /cloud/: разделы стали
# обычными адресами страниц, и файлов на такие адреса на диске нет. Проверяем до
# того, как что-то менять, — иначе прямая ссылка на папку упрётся в 404 уже
# после выкладки. Настройка описана в conf/README.txt клиентского репозитория.
printf 'оболочка на вложенном пути: '
code=$(curl -sk -u "$SITE_USER:$SITE_PASS" -H 'Host: ai.konstant.tech' \
  -o /dev/null -w '%{http_code}' "$URL/cloud/proverka-glubokoj-ssylki")
echo "$code"
if [ "$code" != "200" ]; then
  echo "раздача не отдаёт оболочку на неизвестный путь — нужна настройка try_files" >&2
  exit 1
fi

mkdir -p /root/work
ts=$(date +%Y%m%d-%H%M)
tar czf /root/work/cloud-do-nomerov-$ts.tgz -C "$SITE" . 2>/dev/null || true
echo "снимок прежней сборки: /root/work/cloud-do-nomerov-$ts.tgz"

# Сборку раскладываем сначала в отдельную папку и проверяем её там: неполная
# сборка (например, без раздела агента) не должна попасть в раздачу — иначе
# раздел отвечает служебной страницей «404 Not Found».
STAGE=/root/work/newdist
rm -rf "$STAGE"
mkdir -p "$STAGE"
tar xzf "$ARCHIVE" -C "$STAGE"

route_check() {
  printf '%s: ' "$1"
  n=$(grep -rlF --exclude='*.map' -- "$2" "$STAGE" 2>/dev/null | wc -l)
  echo "$n"
  if [ "$n" -eq 0 ]; then
    echo "в сборке нет раздела: $2 — выкладка отменена" >&2
    exit 1
  fi
}

route_check 'раздел агента в сборке' '/ai/[...chat]'

rm -rf "$SITE"/*
cp -a "$STAGE"/. "$SITE"/
ls "$SITE/_app/immutable/entry"

printf 'страница: '
curl -sk -u "$SITE_USER:$SITE_PASS" -H 'Host: ai.konstant.tech' -o /tmp/ix.html -w '%{http_code}\n' "$URL/cloud/"
grep -o '_app/immutable/entry/[a-zA-Z0-9._-]*\.js' /tmp/ix.html | head -3

# Код разложен по кускам, поэтому признаки ищем по всему дереву сборки,
# а не в одном общем файле. Ищем буквальные строки: в образцах есть скобки.
check() {
  printf '%s: ' "$1"
  n=$(grep -rlF --exclude='*.map' -- "$2" "$SITE" 2>/dev/null | wc -l)
  echo "$n"
  if [ "$n" -eq 0 ]; then
    echo "признак не найден: $2" >&2
    exit 1
  fi
}

# Обратная проверка: чего в странице быть НЕ должно.
checknone() {
  printf '%s: ' "$1"
  n=$(grep -rlE --exclude='*.map' -- "$2" "$SITE" 2>/dev/null | wc -l)
  echo "$n"
  if [ "$n" -ne 0 ]; then
    echo "лишнее в странице: $2" >&2
    exit 1
  fi
}

checkre() {
  printf '%s: ' "$1"
  n=$(grep -rlE --exclude='*.map' -- "$2" "$SITE" 2>/dev/null | wc -l)
  echo "$n"
  if [ "$n" -eq 0 ]; then
    echo "признак не найден: $2" >&2
    exit 1
  fi
}

check 'номера строк' 'docx-ln'
check 'разделитель сносок' 'background-size:25% 2px'
check 'заполнитель оглавления' 'linear-gradient(to right, currentColor 0 2px'
check 'ровный шрифт кода' 'consolas|courier'
check 'переносы запрещены' 'hyphens'
check 'особый колонтитул первой страницы' 'titlePg'
# Здесь образец с точками вместо кавычек: их вид после сжатия зависит от сборщика,
# поэтому проверяем образцом, а не буквальной строкой.
checkre 'основание степени' 'mathvariant=.normal.'
check 'правки рецензента' 'D13438'
check 'примечания' 'docx-comment'
# Наши добавки: картинка QR для публичной ссылки, а адресов хранилища в самой
# странице быть не должно: и снимки, и чтение файлов идут через наш сервер,
# поэтому здесь проверяется обратное — что узлов раздачи в сборке нет.
check 'картинка QR собирается страницей' 'crispEdges'
checknone 'адреса хранилища в странице' '(terabox|dubox)\.(best|com|net|app)'
check 'чтение файлов через нашу службу' 'tbview'
