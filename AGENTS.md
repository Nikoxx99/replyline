# Replyline

Agente de IA de código abierto (Apache 2.0) que atiende a los clientes de una empresa por WhatsApp, Instagram y Messenger a través de Chatwoot. Lo usan empresas que ya atienden en Chatwoot y quieren que un bot resuelva lo repetitivo y pase a sus asesores lo demás. Detalle técnico en `docs/arquitectura.md`; uso en `README.md`.

## Trabajar en el repo

- pnpm y Node 22+. `pnpm typecheck`, `pnpm test` (necesita `DATABASE_URL` con pgvector; por defecto `postgres://replyline:replyline@localhost:5432/replyline_test`), `pnpm build`.
- Las pruebas usan `LLM_PROVIDER=fake`: `src/core/fake-model.ts` implementa la interfaz del AI SDK, así que herramientas y flujo completo se prueban sin llaves. Si cambias un prompt o una marca (`TRANSFERIR: [categoría]`, `EXTRAER_FAQ`, `DESCRIBIR_IMAGEN`), actualiza también el modelo falso.
- Todo dato es por empresa: cada consulta filtra por `tenant_id`.
- Esquema: una migración nueva por cambio en `migrations/`, idempotente (`IF NOT EXISTS`). Lo nuevo nace apagado o con el comportamiento anterior para las empresas que ya existen.
- Textos de CLI, panel y documentación en español, tuteando.
