#!/usr/bin/env bash
# One command before every push or deploy:
#   typecheck · lint · tests · npm audit · build · Docker image · smoke test of the running container.
# The smoke test uses a throwaway password, secret and data folder, on port 5071 under its own
# container name, so it never touches .env, ./data or a running "finance" container.
# Usage: npm run verify            (everything)
#        npm run verify -- --no-docker   (skip the image and container checks)
set -euo pipefail
cd "$(dirname "$0")/.."

DOCKER=1
[[ "${1:-}" == "--no-docker" ]] && DOCKER=0

step() { printf '\n\033[1m▸ %s\033[0m\n' "$1"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$1"; }
die()  { printf '  \033[31m✗ %s\033[0m\n' "$1"; exit 1; }

step "Typecheck";         npm run -s typecheck && ok "tsc clean"
step "Lint";              npm run -s lint && ok "eslint clean"
step "Tests";             npm test --silent -- --reporter=dot && ok "all tests pass"
step "Security audit";    npm audit --audit-level=high && ok "no high/critical advisories"
step "Build";             npm run -s build && ok "dist/ built"

if [[ "$DOCKER" == 0 ]]; then
  printf '\nDocker checks skipped (--no-docker).\n'
  exit 0
fi

command -v docker >/dev/null || die "docker not found (or run with --no-docker)"
docker info >/dev/null 2>&1 || die "Docker is not running"

NAME=finance-verify
PORT=5071
TAG=finance-tracker:verify
TMP="$(mktemp -d)"
cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker rmi "$TAG" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

step "Compose file";      docker compose config --quiet 2>/dev/null || [[ ! -f .env ]] || die "docker-compose.yml is invalid"
grep -q "'127.0.0.1:5070:5070'" docker-compose.yml || die "port must stay published on 127.0.0.1 only"
ok "valid, loopback-only port"

step "Docker image";      docker build -q -t "$TAG" . >/dev/null && ok "image built"

step "Run container (production settings, read-only, no capabilities)"
PASS="$(openssl rand -hex 12)"
HASH="$(node -e "process.stdout.write(require('bcryptjs').hashSync(process.argv[1], 4))" "$PASS")"
HASH2="$(node -e "process.stdout.write(require('bcryptjs').hashSync(process.argv[1], 4))" "$PASS-2")"
mkdir -p "$TMP/data/backups"
chmod -R 777 "$TMP/data"
cat > "$TMP/env" <<EOF
NODE_ENV=production
PORT=5070
DB_PATH=/app/data/finance.db
BACKUP_DIR=/app/data/backups
SESSION_SECRET=$(openssl rand -hex 32)
CURRENCY=USD
TZ=America/New_York
EOF
docker run -d --name "$NAME" --env-file "$TMP/env" -p "127.0.0.1:$PORT:5070" \
  -v "$TMP/data:/app/data" --init --read-only --tmpfs /tmp \
  --security-opt no-new-privileges:true --cap-drop ALL --pids-limit 100 --memory 256m \
  "$TAG" >/dev/null
for _ in $(seq 1 30); do
  [[ "$(docker inspect -f '{{.State.Health.Status}}' "$NAME")" == healthy ]] && break
  sleep 2
done
[[ "$(docker inspect -f '{{.State.Health.Status}}' "$NAME")" == healthy ]] || { docker logs "$NAME"; die "container never became healthy"; }
ok "healthy"
# Two throwaway accounts (the real ones are made with tools/users.js, which needs a terminal).
docker exec "$NAME" node --input-type=module -e "
  import { openDb } from '/app/dist/src/db/index.js';
  import { createAuthRepo } from '/app/dist/src/db/repo.js';
  const r = createAuthRepo(openDb('/app/data/finance.db'));
  r.createUser({ username: 'alice', displayName: 'Alice', passwordHash: process.argv[1] });
  r.createUser({ username: 'bob', displayName: 'Bob', passwordHash: process.argv[2] });
" "$HASH" "$HASH2" || die "creating test accounts"
[[ "$(docker exec "$NAME" node dist/tools/users.js list | wc -l | tr -d ' ')" == 2 ]] || die "users list"
ok "accounts created; users tool works"

step "Smoke test"
B="http://127.0.0.1:$PORT"
H=(-H 'X-Forwarded-Proto: https' -H 'X-Forwarded-For: 198.51.100.7')
JAR="$TMP/jar"
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

[[ "$(curl -s "$B/healthz")" == ok ]] || die "/healthz"
ok "/healthz → ok"

HDRS="$(curl -s -D - -o "$TMP/login.html" "${H[@]}" -c "$JAR" "$B/login")"
for h in "content-security-policy: default-src 'self'" "strict-transport-security" "cache-control: no-store" \
         "x-content-type-options: nosniff" "x-robots-tag: noindex" "x-frame-options: deny"; do
  grep -qi "^$h" <<<"$HDRS" || die "missing header: $h"
done
# the login page gets a signed CSRF cookie, never a session
grep -qi '^set-cookie: __Host-finance-tracker\.sid=' <<<"$HDRS" && die "the login page must not make a session"
cookie_flags() { grep -i "^set-cookie: __Host-finance-tracker\.$1=" | grep -i 'Path=/' | grep -i 'HttpOnly' | grep -i 'Secure' | grep -qi 'SameSite=Strict'; }
cookie_flags login <<<"$HDRS" || die "login cookie flags"
ok "security headers and cookie flags"

TOKEN="$(grep -o 'name="_csrf" value="[0-9a-f]*"' "$TMP/login.html" | head -1 | sed 's/.*value="//;s/"//')"
[[ -n "$TOKEN" ]] || die "no CSRF token on login page"
[[ "$(code "${H[@]}" -b "$JAR" -c "$JAR" --data-urlencode "username=alice" --data-urlencode "password=nope" "$B/login")" == 403 ]] || die "POST without CSRF must be 403"
[[ "$(code "${H[@]}" -b "$JAR" -c "$JAR" --data-urlencode "_csrf=$TOKEN" --data-urlencode "username=alice" --data-urlencode "password=nope" "$B/login")" == 401 ]] || die "wrong password must be 401"
[[ "$(code "${H[@]}" -b "$JAR" -c "$JAR" --data-urlencode "_csrf=$TOKEN" --data-urlencode "username=bob" --data-urlencode "password=$PASS" "$B/login")" == 401 ]] || die "someone else's password must be 401"
SIGNIN="$(curl -s -o /dev/null -D - "${H[@]}" -b "$JAR" -c "$JAR" --data-urlencode "_csrf=$TOKEN" --data-urlencode "username=alice" --data-urlencode "password=$PASS" "$B/login")"
grep -q '^HTTP/[0-9.]* 302' <<<"$SIGNIN" || die "right password must redirect"
cookie_flags sid <<<"$SIGNIN" || die "session cookie flags"
ok "CSRF, wrong password, someone else's password, right password, session cookie flags"

for p in / /entries /budgets /categories /export /more "/?month=0000-01"; do
  [[ "$(code "${H[@]}" -b "$JAR" "$B$p")" == 200 ]] || die "GET $p"
done
ok "every page renders signed in"

for p in /app.css /app.js /vendor/htmx.min.js /manifest.webmanifest /icon-512.png /robots.txt; do
  [[ "$(code "$B$p")" == 200 ]] || die "GET $p"
done
ok "static files, vendored htmx, manifest"

APP="$(curl -s "${H[@]}" -b "$JAR" "$B/more")"
T2="$(grep -o 'name="_csrf" value="[0-9a-f]*"' <<<"$APP" | head -1 | sed 's/.*value="//;s/"//')"
CAT="$(curl -s "${H[@]}" -b "$JAR" "$B/entries/new" | grep -o 'name="categoryId" value="[0-9]*"' | head -1 | tr -dc '0-9')"
TODAY="$(TZ=America/New_York date +%Y-%m-%d)"
ADD="$(code "${H[@]}" -b "$JAR" --data-urlencode "_csrf=$T2" --data-urlencode type=expense --data-urlencode "amount=12.50" \
      --data-urlencode "date=$TODAY" --data-urlencode "categoryId=$CAT" --data-urlencode "note==HYPERLINK(1)" "$B/entries")"
[[ "$ADD" == 303 ]] || die "adding an entry (HTTP $ADD, token=${T2:0:6}…, category=$CAT)"
CSV="$(curl -s -D "$TMP/csvh" "${H[@]}" -b "$JAR" "$B/export.csv?from=${TODAY:0:7}&to=${TODAY:0:7}")"
grep -qi 'content-disposition: attachment; filename="finance-' "$TMP/csvh" || die "CSV download header"
grep -q "12.50,'=HYPERLINK(1)" <<<"$CSV" || die "CSV formula guard"
ok "add entry → CSV export with formula guard"

JAR2="$TMP/jar2"
curl -s "${H[@]}" -c "$JAR2" -o "$TMP/login2.html" "$B/login"
TOKB="$(grep -o 'name="_csrf" value="[0-9a-f]*"' "$TMP/login2.html" | head -1 | sed 's/.*value="//;s/"//')"
[[ "$(code "${H[@]}" -b "$JAR2" -c "$JAR2" --data-urlencode "_csrf=$TOKB" --data-urlencode "username=bob" --data-urlencode "password=$PASS-2" "$B/login")" == 302 ]] || die "second account sign-in"
BOBCSV="$(curl -s "${H[@]}" -b "$JAR2" "$B/export.csv?from=${TODAY:0:7}&to=${TODAY:0:7}")"
[[ "$(tr -d '\r' <<<"$BOBCSV")" == "date,type,category,amount,note" ]] || die "second account's CSV should be empty, got: $BOBCSV"
curl -s "${H[@]}" -b "$JAR2" "$B/entries" | grep -q 'HYPERLINK' && die "second account sees the first account's entry"
ok "accounts are private to each other"

docker exec "$NAME" sh -c 'touch /app/x' 2>/dev/null && die "filesystem should be read-only"
[[ "$(docker exec "$NAME" id -u)" == 1000 ]] || die "should run as uid 1000"
ls "$TMP/data/backups"/finance-*.db >/dev/null 2>&1 || die "startup backup missing"
[[ "$(docker exec "$NAME" node dist/tools/clear-sessions.js)" == "Signed out "* ]] || die "clear-sessions tool"
ok "read-only, non-root, startup backup, tools work"

START=$(date +%s)
docker stop -t 10 "$NAME" >/dev/null
(( $(date +%s) - START < 9 )) || die "stop took too long"
docker logs "$NAME" 2>&1 | grep -q "SIGTERM received" || die "no graceful shutdown"
ok "graceful stop"

printf '\n\033[32m\033[1mAll checks passed.\033[0m Ready to deploy.\n'
