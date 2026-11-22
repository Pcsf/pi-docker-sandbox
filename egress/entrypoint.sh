#!/bin/sh
# Entrypoint for pi-docker --egress-allowlist: starts the relay that is this
# network-less container's only way out, then runs the image's own entrypoint
# with the same arguments.
set -eu

ready=/tmp/pi-egress-relay.ready
log=/tmp/pi-egress-relay.log
rm -f "$ready"
PI_EGRESS_READY="$ready" /opt/pi-agent/bin/bun /opt/pi-egress/relay.ts serve >"$log" 2>&1 &
relay=$!

tries=0
until [ -e "$ready" ]; do
    if ! kill -0 "$relay" 2>/dev/null; then
        echo "pi-docker: the network relay failed to start:" >&2
        cat "$log" >&2
        exit 1
    fi
    tries=$((tries + 1))
    if [ "$tries" -gt 200 ]; then
        echo "pi-docker: the network relay was not ready after 10 s; its log is $log" >&2
        exit 1
    fi
    sleep 0.05
done

exec /pi-entrypoint.sh "$@"
