# Mostrador

Agente de IA de código abierto para atender clientes por WhatsApp, Instagram y Messenger a través de [Chatwoot](https://www.chatwoot.com/), con:

- **Conocimiento propio por empresa** (RAG sobre Postgres + pgvector), separado por empresa desde el primer día.
- **Un CLI** para que cada empresa cargue, edite, consulte y borre su información sin tocar código.
- **Aprendizaje de los chats**: cuando se resuelve una conversación, Mostrador propone preguntas frecuentes a partir de lo que respondieron los asesores. Nada entra al conocimiento sin que una persona lo apruebe.
- **Paso a humano**: si no sabe, si el cliente pide una persona o si el tema es delicado, deja una nota interna y pasa la conversación a los asesores en Chatwoot.

Licencia: Apache 2.0.

> Estado: esqueleto funcional (v0.1). Responde, pasa a humano, aprende y se gestiona por CLI. Ver [la hoja de ruta](#hoja-de-ruta).

## Cómo encaja

```
WhatsApp / Instagram / Messenger
            │
         Chatwoot  ──(webhook del Agent Bot)──►  Mostrador  ──►  Postgres + pgvector
            ▲                                       │             (conocimiento, chats, FAQs)
            └──────── respuesta / paso a humano ────┘
                                                    ▲
                                       mostrador (CLI) — lo usa la empresa
```

Chatwoot ya unifica los canales (incluida la coexistencia de WhatsApp), así que Mostrador no habla con Meta directamente: solo recibe los eventos de Chatwoot y responde por su API. Más detalle en [docs/arquitectura.md](docs/arquitectura.md).

## Empezar en 5 minutos

Requisitos: Node 22+ y Postgres 16 con pgvector (o Docker).

```bash
git clone <este-repo> mostrador && cd mostrador
npm install
cp .env.example .env            # pon tu OPENAI_API_KEY (o ANTHROPIC_API_KEY + embeddings de OpenAI)
docker compose up -d db         # Postgres con pgvector
npm run mostrador -- db migrar
```

Crea tu empresa y carga conocimiento:

```bash
npm run mostrador -- empresa crear mi-tienda -n "Mi Tienda" \
  --chatwoot-url https://chat.mitienda.com --cuenta 1 --token-bot <TOKEN_DEL_AGENT_BOT> \
  --instrucciones examples/instrucciones.md

export MOSTRADOR_TENANT=mi-tienda
npm run mostrador -- kb importar examples/conocimiento
npm run mostrador -- kb buscar "cuánto cuesta el envío"
npm run mostrador -- preguntar "¿Hacen envíos a Medellín?"
```

Arranca el receptor de webhooks y conéctalo a Chatwoot:

```bash
npm run serve
npm run mostrador -- empresa webhook mi-tienda --base-url https://bot.mitienda.com
```

En Chatwoot: **Configuración → Bots → Agregar bot**, pega esa URL como *Webhook URL*, copia el token del bot al comando `empresa editar mi-tienda --token-bot ...` y asigna el bot a las bandejas (WhatsApp, Instagram, Messenger). Para que también aprenda al resolver conversaciones, crea en **Integraciones → Webhooks** un webhook con la misma URL y el evento *Conversation Status Changed*.

Las conversaciones en estado **Pendiente** las atiende Mostrador. Cuando pasa a humano, las cambia a **Abierta**. Un asesor puede devolverla al bot cambiándola otra vez a Pendiente.

Instalado como comando global (`npm run build && npm link`), todo lo anterior es simplemente `mostrador ...`.

## El CLI

Todos los comandos aceptan `-e <empresa>` o usan `MOSTRADOR_TENANT`. Casi todos tienen alias en inglés (`kb add`, `kb ls`, `faq approve`...) y `--json` para usarlos en scripts.

| Comando | Qué hace |
|---|---|
| `db migrar` | Crea o actualiza las tablas |
| `empresa crear <slug> -n <nombre>` | Nueva empresa con su conocimiento aparte |
| `empresa editar <slug>` | Cambia Chatwoot, token o instrucciones del agente |
| `empresa listar` | Lista empresas |
| `empresa webhook <slug>` | Muestra la URL para pegar en Chatwoot |
| `kb agregar [archivo] [--texto] [-t] [--etiquetas]` | Agrega un documento (archivo `.md`/`.txt` o texto directo) |
| `kb importar <carpeta>` | Agrega todos los `.md` y `.txt` de una carpeta |
| `kb listar [--etiqueta] [--origen]` | Lista documentos con versión y etiquetas |
| `kb ver <id>` | Muestra un documento (sirven los primeros 8 caracteres del id) |
| `kb editar <id>` | Lo abre en tu `$EDITOR`, o cámbialo con `--texto`, `--archivo`, `-t`, `--etiquetas` |
| `kb activar / desactivar <id>` | Deja de usar un documento sin borrarlo |
| `kb borrar <id>` | Lo borra (pide confirmación, o `--si`) |
| `kb buscar <consulta>` | Muestra lo que encontraría el agente |
| `kb exportar <carpeta>` | Guarda todo como `.md`, útil para respaldos o para versionarlo en git |
| `faq pendientes [--estado]` | FAQs aprendidas que esperan revisión |
| `faq aprobar <id> [--pregunta] [--respuesta]` | La corrige si hace falta y la pasa al conocimiento |
| `faq rechazar <id>` | La descarta |
| `faq aprender <conversación> [--desde-chatwoot]` | Propone FAQs de una conversación concreta |
| `preguntar <texto>` | Prueba al agente desde la terminal, con sus fuentes |
| `servir [-p puerto]` | Arranca el receptor de webhooks |

Un flujo típico de la empresa: exportar → editar los `.md` en git → volver a importar; y una vez al día, `faq pendientes` para aprobar lo que el agente aprendió.

## Modelos

Usa el [AI SDK](https://ai-sdk.dev) (Apache 2.0), así que el proveedor se cambia en `.env`:

- **OpenAI** para respuestas y embeddings (por defecto).
- **Anthropic** para respuestas (`LLM_PROVIDER=anthropic`), con embeddings de OpenAI.
- **Modelos locales** (Ollama, vLLM, LiteLLM) con `OPENAI_BASE_URL`.
- **fake**: sin llaves, para pruebas.

`EMBEDDING_DIM` debe coincidir con el modelo de embeddings y queda fijo al crear las tablas.

## Pruebas

```bash
DATABASE_URL=postgres://mostrador:mostrador@localhost:5432/mostrador_test npm test
```

Corre todo el flujo con modelos falsos y un Chatwoot falso: carga, edición y búsqueda de conocimiento, respuesta a un cliente, paso a humano, aprendizaje de una FAQ y su aprobación.

## Hoja de ruta

- [ ] Agrupar mensajes seguidos del cliente antes de responder (la gente escribe en ráfagas).
- [ ] Herramientas del agente: consultar pedidos o inventario por API de la empresa.
- [ ] Imágenes y notas de voz (transcripción) desde WhatsApp.
- [ ] Panel web sencillo para revisar FAQs, además del CLI.
- [ ] Métricas: tasa de resolución sin humano, motivos de traspaso, preguntas sin respuesta.
- [ ] Evaluaciones automáticas con preguntas de prueba por empresa.
- [ ] Ingesta de PDF, Word y páginas web.

## Contribuir

Issues y pull requests son bienvenidos. Antes de enviar cambios: `npm run typecheck && npm test`.
