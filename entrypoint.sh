#!/bin/sh
# Fix ownership of the bind-mounted volume so the node user can write to it.
# This runs as root (no USER directive before ENTRYPOINT), then drops
# privileges to 'node' via su-exec before starting the application.
set -e

chown -R node:node /app/mail-data

exec su-exec node "$@"
