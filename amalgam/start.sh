#!/bin/sh
# Amalgam launcher — starts the local server and opens the app.
cd "$(dirname "$0")"
node server.js &
PID=$!
sleep 1
( xdg-open http://localhost:5199 2>/dev/null || open http://localhost:5199 2>/dev/null ) &
echo "Amalgam: http://localhost:5199  (Ctrl-C here to stop)"
wait $PID
