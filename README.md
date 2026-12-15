# Replyline

Agente de IA de código abierto para atender clientes por WhatsApp, Instagram y Messenger a través de [Chatwoot](https://www.chatwoot.com/), con:

- **Conocimiento propio por empresa** (RAG sobre Postgres + pgvector), separado por empresa desde el primer día. Se carga desde Markdown, texto, PDF, Word o páginas web.
- **Herramientas**: el agente consulta en vivo la API de la empresa (pedidos, inventario, citas) cuando la pregunta lo necesita.
- **Mensajes como los escribe la gente**: espera a que el cliente termine su ráfaga de mensajes y responde todo junto; entiende notas de voz (transcripción) e imágenes.
- **Aprendizaje de los chats**: cuando se resuelve una conversación, Replyline propone preguntas frecuentes a partir de lo que respondieron los asesores. Nada entra al conocimiento sin que una persona lo apruebe, desde el CLI o el panel web.
- **Paso a humano**: si no sabe, si el cliente pide una persona o si el tema es delicado, deja una nota interna con el motivo y pasa la conversación a los asesores en Chatwoot.
- **Métricas y pruebas**: tasa de resolución sin humano, motivos de traspaso, preguntas sin respuesta y evaluaciones automáticas con preguntas de prueba por empresa.
- **Un CLI y un panel web** para que cada empresa gestione todo sin tocar código.

Licencia: Apache 2.0.

## Cómo encaja

```
WhatsApp / Instagram / Messenger
            │
         Chatwoot  ──(webhook del Agent Bot)──►  Replyline  ──►  Postgres + pgvector
            ▲                                    │    │          (conocimiento, chats, FAQs, métricas)
            └──────── respuesta / paso a humano ─┘    └──► API de la empresa (herramientas)
                                                 ▲
                               replyline (CLI) y panel web — los usa la empresa
```

Chatwoot ya unifica los canales (incluida la coexistencia de WhatsApp), así que Replyline no habla con Meta directamente: solo recibe los eventos de Chatwoot y responde por su API. Más detalle en [docs/arquitectura.md](docs/arquitectura.md).

## Empezar en 5 minutos

Requisitos: Node 22+, pnpm y Postgres 16 con pgvector (o Docker).

```bash
git clone <este-repo> replyline && cd replyline
pnpm install
cp .env.example .env            # pon tu OPENAI_API_KEY (o ANTHROPIC_API_KEY + embeddings de OpenAI)
docker compose up -d db         # Postgres con pgvector
pnpm replyline db migrar
```

Crea tu empresa y carga conocimiento:

```bash
pnpm replyline empresa crear mi-tienda -n "Mi Tienda" \
  --chatwoot-url https://chat.mitienda.com --cuenta 1 --token-bot <TOKEN_DEL_AGENT_BOT> \
  --instrucciones examples/instrucciones.md

export REPLYLINE_TENANT=mi-tienda
pnpm replyline kb importar examples/conocimiento      # .md .txt .pdf .docx .html
pnpm replyline kb web https://mitienda.com/envios --paginas 20
pnpm replyline kb buscar "cuánto cuesta el envío"
pnpm replyline preguntar "¿Hacen envíos a Medellín?"
```

Arranca el servidor (webhooks y panel) y conéctalo a Chatwoot:

```bash
pnpm serve
pnpm replyline empresa webhook mi-tienda --base-url https://bot.mitienda.com
```

En Chatwoot: **Configuración → Bots → Agregar bot**, pega esa URL como *Webhook URL*, copia el token del bot al comando `empresa editar mi-tienda --token-bot ...` y asigna el bot a las bandejas (WhatsApp, Instagram, Messenger). Para que también aprenda al resolver conversaciones, crea en **Integraciones → Webhooks** un webhook con la misma URL y el evento *Conversation Status Changed*.

Las conversaciones en estado **Pendiente** las atiende Replyline. Cuando pasa a humano, las cambia a **Abierta**. Un asesor puede devolverla al bot cambiándola otra vez a Pendiente.

Instalado como comando global (`pnpm build && pnpm link --global`), todo lo anterior es simplemente `replyline ...`.

## Lo que hace con cada mensaje

- **Ráfagas.** La gente escribe «hola», «una pregunta», «¿cuánto vale el envío?» en tres mensajes. Replyline espera `BURST_SECONDS` (4 por defecto) desde el último y responde todo en un solo mensaje. Cada empresa lo ajusta con `empresa editar <slug> --espera-rafaga 6`; con `0` responde a cada mensaje.
- **Notas de voz.** Las transcribe (OpenAI `gpt-4o-mini-transcribe` por defecto) y las trata como texto: `[Nota de voz] ...`.
- **Imágenes.** El mismo modelo que responde las describe (comprobantes, fotos de producto, daños) y copia los datos útiles: `[Imagen] ...`. Si un adjunto no se puede leer, le pide al cliente que lo escriba.
- **Herramientas.** Si la empresa definió herramientas, el agente las usa cuando la pregunta lo pide (p. ej. «¿dónde va mi pedido 4521?») y responde con lo que devuelve la API.
- **Paso a humano** con categoría: `sin_informacion`, `pide_persona`, `reclamo`, `pago`, `molesto` u `otro`. La nota privada en Chatwoot dice la categoría y el motivo.

## Herramientas: consultar la API de la empresa

Cada herramienta es una llamada HTTP con parámetros que el agente llena a partir de la conversación:

```bash
pnpm replyline herramienta agregar consultar_pedido \
  -d "Estado y número de guía de un pedido. Úsala cuando el cliente pregunte por su pedido y dé el número." \
  --url "https://api.mitienda.com/pedidos/{numero}" \
  --param "numero:string:Número del pedido" \
  --encabezado "Authorization: Bearer <TOKEN>"

pnpm replyline herramienta probar consultar_pedido --param numero=4521
pnpm replyline herramienta importar examples/herramientas.json
```

En `GET`, los parámetros que no van en la URL se envían como query string; en `POST`, como JSON. La respuesta se recorta a 4.000 caracteres. Los encabezados se guardan en la base y el CLI los muestra enmascarados. Si la API falla o tarda más de `TOOL_TIMEOUT_MS`, el agente recibe el error y decide (normalmente, pedir el dato o pasar a humano).

## Panel web

```bash
pnpm replyline empresa panel mi-tienda --base-url https://bot.mitienda.com
```

Imprime un enlace privado para la empresa. Al abrirlo queda una sesión de 30 días en ese navegador. Generar otro enlace invalida el anterior y cierra las sesiones abiertas. El panel tiene:

- **FAQs**: las aprendidas, para corregirlas y aprobarlas o rechazarlas una por una o en lote.
- **Métricas**: conversaciones, resueltas sin humano, motivos de traspaso, documentos más usados y **preguntas sin respuesta**, que se pueden responder ahí mismo para que el agente las use desde ese momento.
- **Pruebas**: el resultado de la última evaluación y un botón para correrla.

## Pruebas del agente (evaluaciones)

Preguntas de prueba por empresa con lo que se espera: que responda (y mencione ciertas palabras, sin mencionar otras, usando cierto documento) o que pase a humano.

```bash
pnpm replyline eval agregar "¿Cuánto cuesta el envío en la ciudad?" --debe-incluir "8.000" --fuente "Envíos y entregas"
pnpm replyline eval agregar "Quiero poner una queja" --espera humano
pnpm replyline eval importar examples/pruebas.json
pnpm replyline eval correr --minimo 0.9     # código de salida 1 si pasan menos del 90 %
pnpm replyline eval historial
```

Úsalas antes de cambiar el modelo, las instrucciones o el conocimiento, o en el CI de la empresa.

## El CLI

Todos los comandos aceptan `-e <empresa>` o usan `REPLYLINE_TENANT`. Casi todos tienen alias en inglés (`kb add`, `tool ls`, `eval run`, `faq approve`...) y `--json` para usarlos en scripts.

| Comando | Qué hace |
|---|---|
| `db migrar` | Crea o actualiza las tablas |
| `empresa crear <slug> -n <nombre>` | Nueva empresa con su conocimiento aparte |
| `empresa editar <slug>` | Cambia Chatwoot, token, instrucciones, `--espera-rafaga` o `--mensaje-traspaso` |
| `empresa listar` | Lista empresas |
| `empresa webhook <slug>` | Muestra la URL para pegar en Chatwoot |
| `empresa panel <slug>` | Crea un enlace privado al panel web |
| `kb agregar [archivo o URL] [--texto] [-t] [--etiquetas]` | Agrega un documento: `.md` `.txt` `.pdf` `.docx` `.html`, una página web o texto directo |
| `kb importar <carpeta>` | Agrega o actualiza todos los archivos soportados de una carpeta; volver a importar no duplica |
| `kb web <url> [--paginas N]` | Agrega una página y, con `--paginas`, recorre el sitio sin salir del dominio |
| `kb refrescar` | Vuelve a descargar las páginas web y actualiza las que cambiaron |
| `kb listar [--etiqueta] [--origen]` | Lista documentos con versión y etiquetas |
| `kb ver <id>` | Muestra un documento (sirven los primeros 8 caracteres del id) |
| `kb editar <id>` | Lo abre en tu `$EDITOR`, o cámbialo con `--texto`, `--archivo`, `-t`, `--etiquetas` |
| `kb activar / desactivar <id>` | Deja de usar un documento sin borrarlo |
| `kb borrar <id>` | Lo borra (pide confirmación, o `--si`) |
| `kb buscar <consulta>` | Muestra lo que encontraría el agente |
| `kb exportar <carpeta>` | Guarda todo como `.md`, útil para respaldos o para versionarlo en git |
| `herramienta agregar <nombre> -d --url [--metodo] [--param] [--encabezado]` | Crea o reemplaza una consulta a la API de la empresa |
| `herramienta importar <archivo.json>` | Crea varias desde un JSON |
| `herramienta listar / ver / probar / activar / desactivar / borrar` | Gestiona las herramientas |
| `faq pendientes [--estado]` | FAQs aprendidas que esperan revisión |
| `faq aprobar <id> [--pregunta] [--respuesta]` | La corrige si hace falta y la pasa al conocimiento |
| `faq rechazar <id>` | La descarta |
| `faq aprender <conversación> [--desde-chatwoot]` | Propone FAQs de una conversación concreta |
| `eval agregar / importar / exportar / listar / borrar` | Gestiona las preguntas de prueba |
| `eval correr [--minimo 0.9]` | Corre las pruebas y guarda el resultado |
| `eval historial` | Resultados de las últimas corridas |
| `metricas [--dias 30]` | Resolución sin humano, motivos de traspaso y preguntas sin respuesta |
| `preguntar <texto>` | Prueba al agente desde la terminal, con sus fuentes y herramientas |
| `servir [-p puerto]` | Arranca el receptor de webhooks y el panel web |

Un flujo típico de la empresa: exportar → editar los `.md` en git → volver a importar (actualiza los mismos documentos); una vez al día, revisar las FAQs pendientes y las preguntas sin respuesta en el panel; y antes de cada cambio grande, `eval correr`.

## Modelos

Usa el [AI SDK](https://ai-sdk.dev) (Apache 2.0), así que el proveedor se cambia en `.env`:

- **OpenAI** para respuestas, embeddings y notas de voz (por defecto).
- **Anthropic** para respuestas (`LLM_PROVIDER=anthropic`), con embeddings y transcripción de OpenAI.
- **Modelos locales** (Ollama, vLLM, LiteLLM) con `OPENAI_BASE_URL`.
- **fake**: sin llaves, para pruebas. Es un modelo determinista que pasa por el mismo camino que los reales, herramientas incluidas.

`EMBEDDING_DIM` debe coincidir con el modelo de embeddings y queda fijo al crear las tablas. Para describir imágenes, el modelo que responde debe aceptarlas (`gpt-5-mini` y los modelos de Claude lo hacen); si no, pon `IMAGES=false`.

## Pruebas

```bash
DATABASE_URL=postgres://replyline:replyline@localhost:5432/replyline_test pnpm test
```

Corre todo con modelos falsos, Postgres real y un servidor falso que hace de Chatwoot, de API de la empresa y de sitio web: carga de Markdown, Word, PDF y web sin duplicados; respuesta, paso a humano y webhooks repetidos; herramientas; ráfagas; notas de voz e imágenes; aprendizaje de una FAQ y su aprobación desde el panel; evaluaciones y métricas. El CI de GitHub corre lo mismo en cada PR.

## Hoja de ruta

Hecho en v0.2:

- [x] Agrupar mensajes seguidos del cliente antes de responder (la gente escribe en ráfagas).
- [x] Herramientas del agente: consultar pedidos o inventario por API de la empresa.
- [x] Imágenes y notas de voz (transcripción) desde WhatsApp.
- [x] Panel web sencillo para revisar FAQs, además del CLI.
- [x] Métricas: tasa de resolución sin humano, motivos de traspaso, preguntas sin respuesta.
- [x] Evaluaciones automáticas con preguntas de prueba por empresa.
- [x] Ingesta de PDF, Word y páginas web.

Siguiente:

- [ ] Cifrar en la base los tokens de Chatwoot y los encabezados de las herramientas.
- [ ] Refrescar las páginas web de forma programada, no solo con `kb refrescar`.
- [ ] OCR para PDF escaneados.
- [ ] Herramientas que modifican datos (agendar, crear pedidos) con confirmación del cliente.

## Contribuir

Issues y pull requests son bienvenidos. Antes de enviar cambios: `pnpm typecheck && pnpm test`.
