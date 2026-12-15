# Arquitectura de Replyline

## Decisiones

| Tema | Elección | Por qué |
|---|---|---|
| Canales | Chatwoot (Agent Bot + webhooks) | Ya unifica WhatsApp (con coexistencia), Instagram y Messenger, y tiene la bandeja para los asesores humanos. Replyline no reimplementa nada de Meta. |
| Lenguaje | TypeScript sobre Node 22 | Mismo ecosistema que VoltAgent y Mastra; un solo paquete para CLI y servidor. |
| Modelos | AI SDK (Apache 2.0) | Cambiar de OpenAI a Anthropic o a un modelo local es una variable de entorno. Se dejó fuera un framework de agentes completo (Mastra, VoltAgent) para no depender de sus planes ni de su almacenamiento; se puede sumar después si hace falta orquestar varios agentes. |
| Conocimiento | Postgres + pgvector | Una sola base para conocimiento, conversaciones y FAQs; fácil de respaldar y de alojar. |
| Búsqueda | Híbrida: vectores + texto completo en español, fusionadas con RRF | Los vectores entienden el sentido; el texto completo acierta en nombres propios, códigos y precios. |
| Varias empresas | Columna `tenant_id` en todas las tablas y URL de webhook por empresa con secreto | Una instalación sirve a varias empresas sin mezclar información. |
| Aprendizaje | Cola de FAQs con aprobación humana | Aprender solo de chats sin revisión mete errores y datos personales al RAG. Aquí una persona aprueba, corrige o rechaza desde el CLI o el panel. |
| Ráfagas | Espera corta por conversación + bloqueo consultivo de Postgres | Responde una vez por ráfaga aunque haya varias instancias de Replyline, sin colas ni Redis. |
| Imágenes y audio | Se convierten en texto al llegar | El historial, la búsqueda, las métricas y el aprendizaje siguen trabajando con texto; el modelo que responde no necesita ver archivos. |
| Herramientas | HTTP declarativo (URL, método, parámetros, encabezados) | La empresa conecta su API sin escribir código; el AI SDK decide cuándo llamarla. |
| Modo de prueba | Un modelo falso que implementa la interfaz del AI SDK | Las pruebas recorren el mismo `generateText` que producción, herramientas incluidas. |
| Panel web | HTML del servidor con Hono, sin framework de interfaz | Cero build y cero dependencias de front; un enlace privado por empresa. |

## Flujo de un mensaje

1. El cliente escribe por WhatsApp. Chatwoot crea o actualiza la conversación en estado **Pendiente** (la atiende el bot) y llama al webhook `POST /webhooks/chatwoot/<empresa>?secret=...`.
2. Replyline responde de inmediato a Chatwoot y procesa en segundo plano.
3. Si trae adjuntos, descarga las notas de voz y las transcribe, y describe las imágenes con el modelo. Todo queda como texto.
4. Guarda el mensaje como «sin atender». Si Chatwoot reenvía el mismo mensaje, lo ignora.
5. Espera `BURST_SECONDS`. Si en ese tiempo llegó otro mensaje del cliente, este turno termina y responde el último.
6. Toma el bloqueo de la conversación, junta los mensajes sin atender (la ráfaga) y busca en el conocimiento de esa empresa (ráfaga + últimos mensajes del cliente).
7. Arma el prompt con las instrucciones de la empresa, los fragmentos encontrados y sus herramientas. El modelo puede llamar herramientas durante unos pasos (`MAX_TOOL_STEPS`).
8. Si el modelo responde, envía la respuesta por la API de Chatwoot y marca la ráfaga como atendida.
9. Si el modelo marca `TRANSFERIR: [categoría] motivo`, envía un mensaje de espera al cliente, deja una nota privada con la categoría y el motivo y cambia la conversación a **Abierta**.
10. Los mensajes de los asesores también llegan por webhook, se guardan y cierran lo que el cliente había escrito.
11. Cuando la conversación se marca **Resuelta**, el modelo extrae preguntas y respuestas reutilizables, se quitan correos y teléfonos, y quedan como FAQs **pendientes**.
12. Alguien de la empresa las revisa en el panel o con `replyline faq pendientes`. Las aprobadas se vuelven documentos del conocimiento.

## Tablas

- `tenants`: empresas, datos de Chatwoot, secreto del webhook, hash del token del panel, instrucciones y ajustes (`settings`: `burst_seconds`, `handoff_message`).
- `documents`: conocimiento editable, con versión, etiquetas, origen (`manual`, `file`, `web`, `faq`) y estado activo.
- `chunks`: fragmentos con su vector y su índice de texto en español; se regeneran al editar.
- `messages`: copia de las conversaciones (cliente, bot, asesor), con `handled` para saber qué falta responder.
- `learned_faqs`: lo aprendido, con estado `pending`, `approved` o `rejected`.
- `agent_tools`: herramientas de cada empresa (URL, método, parámetros, encabezados).
- `eval_cases` y `eval_runs`: preguntas de prueba y resultados de cada corrida.
- `agent_events`: registro de respuestas, traspasos (con categoría y pregunta), adjuntos, conversaciones resueltas, aprendizajes y errores. Las métricas salen de aquí.

## Código

```
src/
  cli/index.ts          comandos del CLI
  channels/webhook.ts   receptor de webhooks, ráfagas y lógica de cada evento
  channels/chatwoot.ts  cliente de la API de Chatwoot
  panel/                panel web (FAQs, métricas, pruebas)
  core/agent.ts         prompt, RAG, herramientas y decisión de pasar a humano
  core/knowledge.ts     documentos, fragmentación y búsqueda híbrida
  core/ingest.ts        PDF, Word, HTML y páginas web a texto
  core/media.ts         notas de voz e imágenes a texto
  core/tools.ts         herramientas HTTP de cada empresa
  core/learning.ts      extracción y revisión de FAQs
  core/metrics.ts       métricas por empresa
  core/evals.ts         preguntas de prueba y su calificación
  core/conversations.ts historial, turnos por conversación y registro de eventos
  core/llm.ts           proveedores de modelos, transcripción y descripción de imágenes
  core/fake-model.ts    modelo determinista para pruebas
  core/tenants.ts       empresas, ajustes y acceso al panel
  core/db.ts            conexión y migraciones
migrations/             esquema SQL
test/                   pruebas unitarias y de punta a punta (node:test)
```

## Seguridad

- Cada empresa tiene su propia URL de webhook con un secreto aleatorio; se compara en tiempo constante.
- Todas las consultas filtran por `tenant_id`.
- Los tokens de Chatwoot se guardan en la base; en producción conviene cifrar la columna o usar un gestor de secretos.
- Las FAQs pasan por un filtro de datos personales y por revisión humana antes de usarse.
- Panel web: el enlace lleva un token aleatorio del que solo se guarda el hash. La sesión es una cookie `HttpOnly` y `SameSite=Strict` limitada a la ruta de la empresa; los formularios llevan un token anti-CSRF y se rechaza un `Origin` ajeno. Generar un enlace nuevo invalida todas las sesiones.
- Herramientas: los encabezados (llaves de la API de la empresa) se guardan en la base como los tokens de Chatwoot y el CLI los muestra enmascarados. Las llamadas tienen tiempo máximo y la respuesta se recorta antes de llegar al modelo.
- Adjuntos: se descargan con tiempo y tamaño máximos (`MEDIA_MAX_MB`).
