#!/usr/bin/env bash
# QUORUM standalone deploy to the owner's Cloudflare account. Idempotent.
# Required env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, QUORUM_ADMIN_EMAIL
# Optional env: QUORUM_ALLOWED_EMAILS (comma list), CF_ACCESS_TEAM_DOMAIN, CF_ACCESS_AUD, OPENAI_MODEL
# Never echoes secret values.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${CLOUDFLARE_API_TOKEN:?missing}"; : "${CLOUDFLARE_ACCOUNT_ID:?missing}"; : "${QUORUM_ADMIN_EMAIL:?missing}"
WRANGLER="node node_modules/wrangler/bin/wrangler.js"
export QUORUM_WORKER_NAME="${QUORUM_WORKER_NAME:-quorum-football-lab}"
export QUORUM_D1_NAME="${QUORUM_D1_NAME:-quorum-football-lab-db}"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

echo "== 1. Database D1 =="
find_d1() { $WRANGLER d1 list --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const l=JSON.parse(s);const x=l.find(d=>d.name===process.argv[1]);process.stdout.write(x?x.uuid:"")})' "$QUORUM_D1_NAME"; }
QUORUM_D1_ID="$(find_d1)"
if [ -z "$QUORUM_D1_ID" ]; then
  $WRANGLER d1 create "$QUORUM_D1_NAME" --location weur >/dev/null
  QUORUM_D1_ID="$(find_d1)"
fi
[ -n "$QUORUM_D1_ID" ] || { echo "D1 non creato"; exit 1; }
export QUORUM_D1_ID
echo "D1 $QUORUM_D1_NAME pronto"

echo "== 2. Migrazioni =="
cat > "$TMP/migrations.json" <<JSON
{"name":"$QUORUM_WORKER_NAME","compatibility_date":"2026-05-15","d1_databases":[{"binding":"DB","database_name":"$QUORUM_D1_NAME","database_id":"$QUORUM_D1_ID","migrations_dir":"$(pwd)/drizzle"}]}
JSON
$WRANGLER d1 migrations apply DB --remote --config "$TMP/migrations.json"

echo "== 3. Segreti (prima del deploy, così la versione pubblicata li contiene insieme al database) =="
# The secret list must be read successfully: a failed read must never be mistaken for "first run",
# otherwise the vault would be regenerated and every saved key would become unreadable.
EXISTING=""
for attempt in 1 2 3 4 5; do
  if OUT="$($WRANGLER secret list --name "$QUORUM_WORKER_NAME" --format json 2>/dev/null)" && echo "$OUT" | grep -q '\['; then EXISTING="$OUT"; break; fi
  sleep $((attempt * 3))
done
if [ -z "$EXISTING" ]; then
  echo "Elenco segreti non leggibile: salto l'aggiornamento dei segreti, la cassaforte resta intatta."
else
  has() { echo "$EXISTING" | grep -q "\"$1\""; }
  if ! has QUORUM_KEY_PRIVATE_JWK && ! has QUORUM_KEY_PUBLIC_JWK && ! has QUORUM_KEY_RECIPIENT_ID; then
    # First run only, and only when no encrypted credential is stored in D1.
    SAVED="$($WRANGLER d1 execute DB --remote --config "$TMP/migrations.json" --json --command "SELECT COUNT(*) AS n FROM service_credentials" 2>/dev/null | grep -o '"n": *[0-9]*' | grep -o '[0-9]*$' || true)"
    if [ "$SAVED" = "0" ]; then
      node scripts/quorum-generate-vault.mjs "$TMP/vault.json"
      $WRANGLER secret bulk "$TMP/vault.json" --name "$QUORUM_WORKER_NAME" >/dev/null
    else
      echo "Cassaforte assente ma chiavi salvate presenti o conteggio non leggibile: nessuna rigenerazione automatica."
    fi
  fi

  node -e '
const o={QUORUM_ADMIN_EMAIL:process.env.QUORUM_ADMIN_EMAIL,OPENAI_MODEL:process.env.OPENAI_MODEL||"gpt-6.1-sol"};
for(const k of ["QUORUM_ALLOWED_EMAILS","CF_ACCESS_TEAM_DOMAIN","CF_ACCESS_AUD"]) if(process.env[k]) o[k]=process.env[k];
require("fs").writeFileSync(process.argv[1],JSON.stringify(o),{mode:0o600});' "$TMP/settings.json"
  $WRANGLER secret bulk "$TMP/settings.json" --name "$QUORUM_WORKER_NAME" >/dev/null
  echo "Segreti aggiornati (valori non mostrati)."
fi

echo "== 4. Build e deploy =="
npm run build
$WRANGLER deploy --config dist/server/wrangler.json


echo "== 5. Verifica collegamenti =="
# The live version must have the D1 binding DB: if a secret update created a version without it, deploy again.
check_db() { curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$QUORUM_WORKER_NAME/settings" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write((j.result?.bindings||[]).some(b=>b.type==="d1"&&b.name==="DB")?"ok":"missing")}catch{process.stdout.write("unknown")}})'; }
DBSTATE="$(check_db)"
if [ "$DBSTATE" = "missing" ]; then
  echo "Database non collegato alla versione attiva: ripubblico."
  $WRANGLER deploy --config dist/server/wrangler.json
  DBSTATE="$(check_db)"
fi
echo "Database collegato: $DBSTATE"
[ "$DBSTATE" != "missing" ] || { echo "ERRORE: database ancora non collegato"; exit 1; }

if [ -z "${CF_ACCESS_TEAM_DOMAIN:-}" ] || [ -z "${CF_ACCESS_AUD:-}" ]; then
  echo "ATTENZIONE: Cloudflare Access non configurato. L'app resta chiusa a tutti finché non lo è (fail-closed)."
fi
echo "Deploy completato."

echo "== Diagnostica giocate (ultime 48 ore) =="
$WRANGLER d1 execute DB --remote --config "$TMP/migrations.json" --json --command "SELECT COALESCE(author,'?') AS author, created_at, status, stake_cents, substr(market_label,1,60) AS label FROM bets WHERE created_at > datetime('now','-2 days') ORDER BY created_at DESC LIMIT 30" 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const r=JSON.parse(s)[0].results;for(const x of r)console.log([x.author,x.created_at,x.status,x.stake_cents,x.label].join(" | "))}catch{console.log("non leggibile")}})' || true
$WRANGLER d1 execute DB --remote --config "$TMP/migrations.json" --json --command "SELECT payload FROM model_state WHERE id='save-errors'" 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const r=JSON.parse(s)[0].results;const l=r[0]?JSON.parse(r[0].payload):[];console.log("Errori di salvataggio registrati: "+l.length);for(const x of l.slice(0,15))console.log([x.at,x.user,x.action,x.status,x.error,x.legs,x.stakeCents].join(" | "))}catch{console.log("nessun errore registrato")}})' || true
