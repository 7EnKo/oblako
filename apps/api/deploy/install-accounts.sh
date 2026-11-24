#!/bin/bash
# Установка учёта аккаунтов: служба, карта для nginx, список на странице.
set -u
TAG=ai82
SITE=/etc/nginx/sites-available/ai.konstant.tech
SNIP="/etc/nginx/tb-cookie.conf /etc/nginx/tb-stream.conf /etc/nginx/tb-upstream.conf"

echo '--- 1. копии прежних настроек'
for f in $SNIP $SITE; do
  [ -f "$f.prev-$TAG" ] || cp -a "$f" "$f.prev-$TAG"
done

echo '--- 2. служба'
install -m 755 /root/tb-accounts.py /usr/local/bin/tb-accounts.py
install -m 644 /root/tb-accounts.service /etc/systemd/system/tb-accounts.service
systemctl daemon-reload

if [ ! -f /etc/nginx/tb-accounts.json ]; then
  echo '--- 3. заводим нынешний аккаунт из настройки'
  python3 /usr/local/bin/tb-accounts.py seed-from-nginx /etc/nginx/tb-cookie.conf 'Основной' --active || true
  if [ -s /root/acc-test-cookie.txt ]; then
    echo '--- 4. заводим тестовый аккаунт'
    python3 /usr/local/bin/tb-accounts.py add 'Тестовый' "$(cat /root/acc-test-cookie.txt)" || true
  fi
else
  echo '--- 3. аккаунты уже заведены'
fi

echo '--- 5. подстановка выбранного набора вместо зашитого'
python3 - <<'PY'
import re
for p in ('/etc/nginx/tb-cookie.conf', '/etc/nginx/tb-stream.conf', '/etc/nginx/tb-upstream.conf'):
    s = open(p, encoding='utf-8').read()
    s2 = re.sub(r'proxy_set_header Cookie "[^"]*";', 'proxy_set_header Cookie $tb_account_cookie;', s, count=1)
    if s2 != s:
        open(p, 'w', encoding='utf-8').write(s2)
        print('правка:', p)
PY

echo '--- 6. раздел для списка аккаунтов'
python3 - <<'PY'
p = '/etc/nginx/sites-available/ai.konstant.tech'
s = open(p, encoding='utf-8').read()
if '/tbaccounts/' not in s:
    block = ('    location ^~ /tbaccounts/ {\n'
             '        auth_basic "Oblako";\n'
             '        auth_basic_user_file /etc/nginx/.htpasswd-cloud;\n'
             '        proxy_pass http://127.0.0.1:8792/;\n'
             '        proxy_http_version 1.1;\n'
             '        proxy_set_header Host $host;\n'
             '        proxy_read_timeout 60s;\n'
             '    }\n')
    old = '    location / {\n        try_files $uri $uri/ =404;\n    }\n'
    s = s.replace(old, block + old)
    open(p, 'w', encoding='utf-8').write(s)
    print('добавлен раздел /tbaccounts/')
PY

echo '--- 7. проверка настройки'
if ! nginx -t; then
  echo 'НАСТРОЙКА НЕ ПРИНЯТА — возвращаю прежний вид'
  for f in $SNIP $SITE; do
    [ -f "$f.prev-$TAG" ] && cp -a "$f.prev-$TAG" "$f"
  done
  rm -f /etc/nginx/conf.d/tb-accounts.conf
  nginx -t
  exit 1
fi
systemctl reload nginx

echo '--- 8. запуск службы'
systemctl enable --now tb-accounts.service >/dev/null 2>&1
sleep 1
systemctl is-active tb-accounts.service
echo '--- 9. список аккаунтов'
curl -s --max-time 8 http://127.0.0.1:8792/list | head -c 600
echo
echo '--- 10. печеньки в настройках (проверка подстановки):'
grep -c 'tb_account_cookie' /etc/nginx/tb-cookie.conf /etc/nginx/tb-stream.conf /etc/nginx/tb-upstream.conf
