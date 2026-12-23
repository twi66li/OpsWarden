#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker compose --env-file "${OPSPILOT_SANDBOX_ENV_FILE:-../data/v2-sandbox.env}" stop target-app
