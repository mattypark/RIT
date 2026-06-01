#!/bin/bash
set -e
cd "$(dirname "$0")"
rm -f repo.json
node server.js > /tmp/gitvid.log 2>&1 &
SPID=$!
sleep 1

echo "=== boot log ==="
cat /tmp/gitvid.log
echo
echo "=== health ==="
curl -s http://localhost:3000/api/health
echo
echo "=== invalid schema (bad id + bad color) ==="
curl -s -X POST http://localhost:3000/api/commit -H 'Content-Type: application/json' \
  -d '{"author":"alice","timeline":[{"id":"BAD","name":"x","start_sec":0,"duration_sec":1,"color":"notacolor","owner":"a"}]}'
echo
echo "=== valid commit ==="
curl -s -X POST http://localhost:3000/api/commit -H 'Content-Type: application/json' \
  -d '{"author":"alice","message":"intro","timeline":[{"id":"ad65cb6f","name":"Cold","start_sec":0,"duration_sec":30,"color":"#ff6b6b","owner":"alice"}]}'
echo
echo "=== wrong content-type rejected ==="
curl -s -X POST http://localhost:3000/api/commit -H 'Content-Type: text/plain' -d 'hi'
echo
echo "=== extra field rejected (strict zod) ==="
curl -s -X POST http://localhost:3000/api/commit -H 'Content-Type: application/json' \
  -d '{"author":"a","timeline":[],"sneaky":"x"}'
echo
echo "=== rate limit headers ==="
curl -s -D - http://localhost:3000/api/health -o /dev/null | grep -i ratelimit
echo "=== 404 ==="
curl -s http://localhost:3000/api/nope
echo
kill $SPID 2>/dev/null
echo "done"
