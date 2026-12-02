#!/bin/sh
# Выкладка собранной страницы на сервер.
# Архив сборки уже лежит на сервере (/root/cloud-dist.tgz), скрипт запускается
# на самом сервере. Доступы к странице передаются снаружи, в файле их нет:
#
#   SITE_USER=<имя> SITE_PASS=<пароль> sh deploy-dist.sh
#
# Порядок: снимок прежней сборки -> разворот новой -> проверка, что страница
# отдаётся и что в сборке есть ожидаемые признаки.
set -e

mkdir -p /root/work
ts=$(date +%Y%m%d-%H%M)
tar czf /root/work/cloud-do-nomerov-$ts.tgz -C /var/www/agent-dark/cloud . 2>/dev/null || true
echo "снимок прежней сборки: /root/work/cloud-do-nomerov-$ts.tgz"

rm -rf /var/www/agent-dark/cloud/*
tar xzf /root/cloud-dist.tgz -C /var/www/agent-dark/cloud
ls /var/www/agent-dark/cloud/assets

printf 'страница: '
curl -sk -u "$SITE_USER:$SITE_PASS" -H 'Host: ai.konstant.tech' -o /tmp/ix.html -w '%{http_code}\n' https://127.0.0.1/cloud/
grep -o 'assets/index-[a-z0-9]*\.js' /tmp/ix.html
f=$(ls /var/www/agent-dark/cloud/assets/index-*.js)
echo "bundle: $f"

printf 'номера строк: '; grep -c 'docx-ln' "$f"
printf 'разделитель сносок: '; grep -c 'background-size:25% 2px' "$f"
printf 'заполнитель оглавления: '; grep -c 'linear-gradient(to right, currentColor 0 2px' "$f"
printf 'ровный шрифт кода: '; grep -c 'consolas|courier' "$f"
printf 'переносы запрещены: '; grep -c 'hyphens' "$f"
printf 'особый колонтитул первой страницы: '; grep -c 'titlePg' "$f"
printf 'основание степени: '; grep -c 'mathvariant=.normal.' "$f"
printf 'правки рецензента: '; grep -c 'D13438' "$f"
printf 'примечания: '; grep -c 'docx-comment' "$f"
