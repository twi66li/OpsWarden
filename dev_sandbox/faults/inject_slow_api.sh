#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker compose --env-file "${OPSPILOT_SANDBOX_ENV_FILE:-../data/v2-sandbox.env}" exec -T target-app sh -ec 'printf "2.5\n" > /app/data/slow.sec'
curl --fail --silent --show-error --max-time 10 http://127.0.0.1:8086/orders
