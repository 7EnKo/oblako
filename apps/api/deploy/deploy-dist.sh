set -e
rm -rf /var/www/agent-dark/cloud/*
tar xzf /root/dist188.tgz -C /var/www/agent-dark/cloud
ls /var/www/agent-dark/cloud/assets
printf 'страница: '; curl -sk -u $SITE_USER:$SITE_PASS -H 'Host: ai.konstant.tech' -o /dev/null -w '%{http_code}\n' https://127.0.0.1/cloud/
