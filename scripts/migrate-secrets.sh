#!/usr/bin/env bash
# One-time migration: the old deployment baked .env into its image. This copies
# the values the app still needs from that .env into Fly secrets, straight from
# the running machine to `fly secrets import`, without printing them.
# --stage means they take effect on the next `fly deploy`.
set -euo pipefail
APP="${APP:-voice-chatgpt}"
KEYS='TWILIO_ACCOUNT_SID|TWILIO_AUTH_TOKEN|OPENAI_API_KEY|MONGO_DATABASE_NAME'

fly ssh console -a "$APP" -q -C "grep -E '^(${KEYS})=' /workspace/.env" 2>/dev/null \
    | tr -d '\r' \
    | sed -E "s/^([A-Z_]+)=[\"'](.*)[\"'][[:space:]]*$/\1=\2/" \
    | fly secrets import -a "$APP" --stage

fly secrets list -a "$APP"
