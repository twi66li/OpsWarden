#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker compose --env-file "${OPSPILOT_SANDBOX_ENV_FILE:-../data/v2-sandbox.env}" exec -T target-nginx sh -ec '
  sed -i "s/target-app:8001/target-app:8000/g" /etc/nginx/conf.d/site.conf
  nginx -t
  nginx -s reload
'
