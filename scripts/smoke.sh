#!/usr/bin/env bash
# Prueba de punta a punta sin llaves de IA: usa los proveedores "fake" y un Chatwoot falso.
# Requiere una base de Postgres con pgvector en DATABASE_URL (por ejemplo: docker compose up -d db).
set -euo pipefail
cd "$(dirname "$0")/.."
export LLM_PROVIDER=fake EMBEDDING_PROVIDER=fake EMBEDDING_DIM=${EMBEDDING_DIM:-256}
export DATABASE_URL=${DATABASE_URL:-postgres://mostrador:mostrador@localhost:5432/mostrador_test}
SLUG="prueba-$RANDOM"
M="npx tsx src/cli/index.ts -e $SLUG"
WORK=$(mktemp -d)
CALLS="$WORK/calls.json"

node scripts/mock-chatwoot.mjs "$CALLS" 3999 & MOCK=$!
npx tsx src/cli/index.ts servir -p 3998 & SERVER=$!
cleanup() { kill $MOCK 2>/dev/null || true; pkill -f "index.ts servir -p 3998" 2>/dev/null || true; }
trap cleanup EXIT

npx tsx src/cli/index.ts db migrar
npx tsx src/cli/index.ts empresa crear "$SLUG" -n "Tienda Ejemplo" --chatwoot-url http://localhost:3999 --cuenta 1 --token-bot tok123 --instrucciones examples/instrucciones.md
$M kb importar examples/conocimiento --etiquetas ejemplo
$M kb agregar --texto "Aceptamos pagos con tarjeta, transferencia y Nequi." -t "Medios de pago" --etiquetas pagos
$M kb listar
$M kb buscar "cuánto cuesta el envío"
$M preguntar "¿Cuánto cuesta el envío en la ciudad?"
$M preguntar "Quiero poner una queja sobre un cobro"

ID=$($M kb listar --json | node -e 'const d=JSON.parse(require("fs").readFileSync(0));console.log(d.find(x=>x.title==="Medios de pago").id)')
$M kb editar "${ID:0:8}" --texto "Aceptamos pagos con tarjeta, transferencia, Nequi y Daviplata."
$M kb ver "${ID:0:8}"
$M kb desactivar "${ID:0:8}"
$M kb borrar "${ID:0:8}" --si
$M kb exportar "$WORK/export" && ls "$WORK/export"

URL=$(npx tsx src/cli/index.ts empresa webhook "$SLUG" --base-url http://localhost:3998)
sleep 1
post() { curl -s -X POST "$URL" -H 'Content-Type: application/json' -d "$1"; echo; }
# 1) El cliente pregunta y el bot responde.
post '{"event":"message_created","id":101,"message_type":"incoming","content":"¿Hacen envíos a otras ciudades?","conversation":{"id":7,"status":"pending"}}'
# 2) El cliente pide algo que no está en el conocimiento: pasa a humano.
post '{"event":"message_created","id":102,"message_type":"incoming","content":"Quiero devolver un producto dañado","conversation":{"id":7,"status":"pending"}}'
# 3) Un asesor humano responde.
post '{"event":"message_created","id":103,"message_type":"outgoing","content":"Las devoluciones se aceptan hasta 30 días después de la compra, con la factura.","sender":{"type":"user"},"conversation":{"id":7,"status":"open"}}'
# 4) Se resuelve la conversación: el agente propone una FAQ.
post '{"event":"conversation_status_changed","status":"resolved","conversation":{"id":7,"status":"resolved"}}'
# Secreto equivocado: debe rechazarse.
curl -s -o /dev/null -w "secreto malo -> %{http_code}\n" -X POST "${URL%secret=*}secret=malo" -H 'Content-Type: application/json' -d '{}'
sleep 3

echo "--- Llamadas que recibió el Chatwoot falso:"
node -e 'for (const c of JSON.parse(require("fs").readFileSync(process.argv[1]))) console.log(c.method, c.url, JSON.stringify(c.body))' "$CALLS"
$M faq pendientes
FAQ=$($M faq pendientes --json | node -e 'const d=JSON.parse(require("fs").readFileSync(0));console.log(d[0]?.id ?? "")')
test -n "$FAQ" || { echo "FALLO: no se propuso ninguna FAQ"; exit 1; }
$M faq aprobar "${FAQ:0:8}" --respuesta "Aceptamos devoluciones hasta 30 días después de la compra, presentando la factura."
$M kb buscar "devolución"
grep -q toggle_status "$CALLS" || { echo "FALLO: no hubo traspaso a humano"; exit 1; }
echo "OK: prueba completa"
