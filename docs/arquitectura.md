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
| Aprendizaje | Cola de FAQs con aprobación humana | Aprender solo de chats sin revisión mete errores y datos personales al RAG. Aquí una persona aprueba, corrige o rechaza desde el CLI. |

## Flujo de un mensaje

1. El cliente escribe por WhatsApp. Chatwoot crea o actualiza la conversación en estado **Pendiente** (la atiende el bot) y llama al webhook `POST /webhooks/chatwoot/<empresa>?secret=...`.
2. Replyline responde de inmediato a Chatwoot y procesa en segundo plano.
3. Guarda el mensaje, busca en el conocimiento de esa empresa (pregunta + últimos mensajes del cliente) y arma el prompt con las instrucciones de la empresa y los fragmentos encontrados.
4. Si el modelo responde, envía la respuesta por la API de Chatwoot.
5. Si el modelo marca `TRANSFERIR:`, envía un mensaje de espera al cliente, deja una nota privada con el motivo para los asesores y cambia la conversación a **Abierta**.
6. Los mensajes de los asesores también llegan por webhook y se guardan.
7. Cuando la conversación se marca **Resuelta**, el modelo extrae preguntas y respuestas reutilizables, se quitan correos y teléfonos, y quedan como FAQs **pendientes**.
8. Alguien de la empresa corre `replyline faq pendientes` y aprueba, corrige o rechaza. Las aprobadas se vuelven documentos del conocimiento.

## Tablas

- `tenants`: empresas, datos de Chatwoot, secreto del webhook e instrucciones del agente.
- `documents`: conocimiento editable, con versión, etiquetas, origen y estado activo.
- `chunks`: fragmentos con su vector y su índice de texto en español; se regeneran al editar.
- `messages`: copia de las conversaciones (cliente, bot, asesor).
- `learned_faqs`: lo aprendido, con estado `pending`, `approved` o `rejected`.
- `agent_events`: registro de respuestas, traspasos, aprendizajes y errores.

## Código

```
src/
  cli/index.ts          comandos del CLI
  channels/webhook.ts   receptor de webhooks y lógica de cada evento
  channels/chatwoot.ts  cliente de la API de Chatwoot
  core/agent.ts         prompt, RAG y decisión de pasar a humano
  core/knowledge.ts     documentos, fragmentación y búsqueda híbrida
  core/learning.ts      extracción y revisión de FAQs
  core/conversations.ts historial y registro de eventos
  core/llm.ts           proveedores de modelos y modo de prueba
  core/tenants.ts       empresas
  core/db.ts            conexión y migraciones
migrations/             esquema SQL
scripts/smoke.sh        prueba de punta a punta sin llaves
```

## Seguridad

- Cada empresa tiene su propia URL de webhook con un secreto aleatorio; se compara en tiempo constante.
- Todas las consultas filtran por `tenant_id`.
- Los tokens de Chatwoot se guardan en la base; en producción conviene cifrar la columna o usar un gestor de secretos.
- Las FAQs pasan por un filtro de datos personales y por revisión humana antes de usarse.
