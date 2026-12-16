// Knowledge base per tenant: documents, incremental chunking, and hybrid search (vector + FTS with RRF).
import type { PoolClient } from "pg";
import { getByPrefix, query, toVector, withTx } from "./db.js";
import { BudgetExceededError } from "./budget.js";
import { embed } from "./llm.js";
import { config } from "./config.js";

export type Document = {
  id: string; title: string; content: string; source: string; source_ref: string | null;
  tags: string[]; active: boolean; version: number; created_at: Date; updated_at: Date;
};
export type SearchHit = { document_id: string; title: string; content: string; score: number };

// Small per-tenant LRU cache of query embeddings (pre-formatted as pgvector text) so repeated
// customer questions skip redundant embedding API calls and vector serialization.
const EMBED_CACHE_MAX = Math.max(0, Number(process.env.EMBEDDING_CACHE_MAX ?? 512));
const queryEmbedCache = new Map<string, { vecText: string; at: number }>();

async function embedQueryCached(tenantId: string, text: string): Promise<string> {
  if (EMBED_CACHE_MAX <= 0) return toVector((await embed([text]))[0]);
  const key = `${tenantId}\0${config.embeddingProvider}\0${config.embeddingModel}\0${config.embeddingDim}\0${text.trim().replace(/\s+/g, " ").toLowerCase()}`;
  const now = Date.now(), hit = queryEmbedCache.get(key);
  // Refresh recency for LRU.
  if (hit && now - hit.at < 600_000) { queryEmbedCache.delete(key); queryEmbedCache.set(key, hit); return hit.vecText; }
  queryEmbedCache.delete(key);
  const vecText = toVector((await embed([text]))[0]);
  queryEmbedCache.set(key, { vecText, at: now });
  if (queryEmbedCache.size > EMBED_CACHE_MAX) queryEmbedCache.delete(queryEmbedCache.keys().next().value!);
  return vecText;
}

/** Splits text into chunks of ~maxChars along paragraphs, with some overlap. */
export function chunkText(text: string, maxChars = 900, overlap = 150): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const p of text.replace(/\r\n/g, "\n").split(/\n{2,}/).map((x) => x.trim()).filter(Boolean)) {
    if (current && current.length + 2 + p.length > maxChars) {
      chunks.push(current);
      current = `${current.slice(-overlap)}\n\n${p}`;
    } else current = current ? `${current}\n\n${p}` : p;
    while (current.length > maxChars * 1.5) {
      chunks.push(current.slice(0, maxChars));
      current = current.slice(maxChars - overlap);
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/** Reuse unchanged vectors and finish all remote calls before checking out a transaction client. */
async function prepareChunks(tenantId: string, title: string, content: string, documentId?: string) {
  // The title goes into every chunk so search has context.
  const texts = chunkText(content).map((p) => `${title}\n${p}`);
  const vecByContent = new Map<string, string>();
  const toInsert: { pos: number; content: string }[] = [];

  let toDelete: string[] = [];
  if (documentId) {
    const existing = (await query<{ id: string; position: number; content: string; vec: string }>(
      "SELECT id, position, content, embedding::text AS vec FROM chunks WHERE tenant_id=$1 AND document_id=$2",
      [tenantId, documentId],
    )).rows;
    const exact = new Map<string, string[]>();
    for (const r of existing) {
      vecByContent.set(r.content, r.vec);
      const k = `${r.position}\0${r.content}`;
      (exact.get(k) ?? exact.set(k, []).get(k)!).push(r.id);
    }
    const kept = new Set<string>();
    texts.forEach((c, i) => {
      const id = exact.get(`${i}\0${c}`)?.pop();
      if (id) kept.add(id); else toInsert.push({ pos: i, content: c });
    });
    toDelete = existing.filter((r) => !kept.has(r.id)).map((r) => r.id);
  } else {
    texts.forEach((c, i) => toInsert.push({ pos: i, content: c }));
  }

  // Only embed chunks whose text is not already stored on this document.
  const missing = [...new Set(toInsert.map((x) => x.content).filter((c) => !vecByContent.has(c)))];
  if (missing.length) {
    const vecs = await embed(missing);
    missing.forEach((c, i) => vecByContent.set(c, toVector(vecs[i])));
  }
  return { count: texts.length, toDelete, toInsert, vectors: toInsert.map((x) => vecByContent.get(x.content)!) };
}

async function writeChunks(client: PoolClient, tenantId: string, documentId: string, plan: Awaited<ReturnType<typeof prepareChunks>>) {
  const { toDelete, toInsert, vectors } = plan;
  if (toDelete.length) await client.query("DELETE FROM chunks WHERE tenant_id=$1 AND document_id=$2 AND id = ANY($3::uuid[])", [tenantId, documentId, toDelete]);
  if (!toInsert.length) return;
  await client.query(
    `INSERT INTO chunks (tenant_id, document_id, position, content, embedding, tsv)
     SELECT $1, $2, u.pos, u.content, u.vec::vector, to_tsvector(t.search_language, u.content)
     FROM tenants t CROSS JOIN unnest($3::int[], $4::text[], $5::text[]) AS u(pos, content, vec) WHERE t.id=$1`,
    [tenantId, documentId, toInsert.map((x) => x.pos), toInsert.map((x) => x.content), vectors],
  );
}

export async function addDocument(tenantId: string, input: { title: string; content: string; source?: string; sourceRef?: string; tags?: string[] }) {
  const plan = await prepareChunks(tenantId, input.title, input.content);
  return withTx(async (c) => {
    const { rows } = await c.query(
      "INSERT INTO documents (tenant_id, title, content, source, source_ref, tags) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
      [tenantId, input.title, input.content, input.source ?? "manual", input.sourceRef ?? null, input.tags ?? []],
    );
    await writeChunks(c, tenantId, rows[0].id, plan);
    return { id: rows[0].id as string, chunks: plan.count };
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function updateDocument(tenantId: string, id: string, patch: { title?: string; content?: string; tags?: string[]; active?: boolean }): Promise<Document> {
  const reindex = patch.title !== undefined || patch.content !== undefined;
  const doc = reindex || !UUID_RE.test(id) ? await getDocument(tenantId, id) : undefined;
  const fullId = doc?.id ?? id;
  const sql = `UPDATE documents SET title=COALESCE($3,title), content=COALESCE($4,content), tags=COALESCE($5,tags),
     active=COALESCE($6,active), version=version+1, updated_at=now() WHERE tenant_id=$1 AND id=$2`;
  const params = [tenantId, fullId, patch.title ?? null, patch.content ?? null, patch.tags ?? null, patch.active ?? null];
  if (!reindex || !doc) {
    const { rows } = await query<Document>(sql + " RETURNING *", params);
    if (!rows[0]) throw new Error(`Document ${id} not found.`);
    return rows[0];
  }
  const plan = await prepareChunks(tenantId, patch.title ?? doc.title, patch.content ?? doc.content, doc.id);
  return withTx(async (c) => {
    // A concurrent edit invalidates both the reused vectors and the list of chunks to remove.
    const { rows } = await c.query<Document>(sql + " AND version=$7 RETURNING *", [...params, doc.version]);
    if (!rows[0]) throw new Error(`Document ${id} changed during indexing. Reload it and try again.`);
    await writeChunks(c, tenantId, doc.id, plan);
    return rows[0];
  });
}

/**
 * Adds or updates by origin: importing the same file or page again updates its document instead of
 * duplicating it. If nothing changed, the vectors are left alone.
 */
export async function upsertDocument(tenantId: string, input: {
  title: string; content: string; source: string; sourceRef: string; tags?: string[];
  /** First characters of the id, as carried by the name of an exported file. */
  idPrefix?: string;
}): Promise<{ id: string; chunks: number; status: "created" | "updated" | "unchanged" }> {
  const { rows: [cur] } = await query<Document>(
    `SELECT * FROM documents WHERE tenant_id=$1 AND (($2::text IS NOT NULL AND id::text LIKE $2 || '%') OR (source=$3 AND source_ref=$4))
     ORDER BY ($2::text IS NOT NULL AND id::text LIKE $2 || '%') DESC, updated_at DESC LIMIT 1`,
    [tenantId, input.idPrefix ?? null, input.source, input.sourceRef],
  );
  if (!cur) return { ...(await addDocument(tenantId, input)), status: "created" };
  const tagsChanged = input.tags !== undefined && input.tags.join(",") !== cur.tags.join(",");
  if (cur.title === input.title && cur.content === input.content && !tagsChanged) return { id: cur.id, chunks: 0, status: "unchanged" };
  await updateDocument(tenantId, cur.id, { title: input.title, content: input.content, tags: input.tags });
  return { id: cur.id, chunks: chunkText(input.content).length, status: "updated" };
}

/** Accepts the full id or its first characters (like git). */
export const getDocument = (tenantId: string, idOrPrefix: string) => getByPrefix<Document>("documents", tenantId, idOrPrefix, "Document");

export async function deleteDocument(tenantId: string, idOrPrefix: string): Promise<Document> {
  const doc = await getDocument(tenantId, idOrPrefix);
  await query("DELETE FROM documents WHERE tenant_id=$1 AND id=$2", [tenantId, doc.id]);
  return doc;
}

export async function listDocuments(tenantId: string, opts: { tag?: string; source?: string } = {}) {
  return (await query<Document & { chunks: number }>(
    `SELECT d.*, (SELECT count(*)::int FROM chunks c WHERE c.tenant_id=d.tenant_id AND c.document_id=d.id) AS chunks
     FROM documents d WHERE d.tenant_id=$1 AND ($2::text IS NULL OR $2=ANY(d.tags)) AND ($3::text IS NULL OR d.source=$3) ORDER BY d.updated_at DESC`,
    [tenantId, opts.tag ?? null, opts.source ?? null],
  )).rows;
}

// Adding zero keeps the same order but prevents an approximate index scan on older pgvector.
const hybridSearchSql = (distance: string) => `WITH vec AS (
  SELECT c.id, row_number() OVER (ORDER BY ${distance}) AS r
  FROM chunks c JOIN documents d ON d.id=c.document_id AND d.tenant_id=$1
  WHERE $2::vector IS NOT NULL AND c.tenant_id=$1 AND d.active
  ORDER BY ${distance} LIMIT 40
), txt AS (
  SELECT c.id, row_number() OVER (ORDER BY ts_rank(c.tsv, q) DESC) AS r
  FROM chunks c JOIN documents d ON d.id=c.document_id AND d.tenant_id=$1,
       LATERAL (SELECT websearch_to_tsquery((SELECT search_language FROM tenants WHERE id=$1), $3) AS q) tsq
  WHERE c.tenant_id=$1 AND d.active AND c.tsv @@ q ORDER BY ts_rank(c.tsv, q) DESC LIMIT 40
), fused AS (
  SELECT id, sum(1.0 / (60 + r)) AS score FROM (SELECT * FROM vec UNION ALL SELECT * FROM txt) u GROUP BY id
)
SELECT c.document_id, d.title, c.content, f.score::float AS score
FROM fused f JOIN chunks c ON c.id=f.id AND c.tenant_id=$1 JOIN documents d ON d.id=c.document_id AND d.tenant_id=$1
ORDER BY f.score DESC LIMIT $4`;

const ITERATIVE_SEARCH = hybridSearchSql("c.embedding <=> $2::vector");
const EXACT_SEARCH = hybridSearchSql("(c.embedding <=> $2::vector) + 0");
let iterativeScan: boolean | undefined;

async function supportsIterativeScan(c: PoolClient) {
  if (iterativeScan === undefined) {
    const { rows } = await c.query<{ extversion: string }>("SELECT extversion FROM pg_extension WHERE extname='vector'");
    const [major, minor] = rows[0].extversion.split(".").map(Number);
    iterativeScan = major > 0 || minor >= 8;
  }
  return iterativeScan;
}

/**
 * Hybrid search: combines vector similarity and full-text search (in the tenant's search language)
 * with Reciprocal Rank Fusion. Only active documents count.
 */
export async function search(tenantId: string, text: string, k = config.topK): Promise<SearchHit[]> {
  const vecText = await embedQueryCached(tenantId, text.slice(-8_000)).catch((e) => {
    if (e instanceof BudgetExceededError) throw e;
    console.warn("[search] embedding unavailable, using full text:", e.name);
    return null;
  });
  const values = [tenantId, vecText, text, k];
  const { rows } = vecText === null
    ? await query<SearchHit>(EXACT_SEARCH, values)
    : await withTx(async (c) => {
      const iterative = await supportsIterativeScan(c);
      if (iterative) {
        // The first candidates may all belong to other tenants. Continue until 40 survive filtering.
        await c.query("SET LOCAL hnsw.iterative_scan = strict_order; SET LOCAL hnsw.ef_search = 100");
      }
      return c.query<SearchHit>({
        name: iterative ? "replyline_hybrid_iterative" : "replyline_hybrid_exact",
        text: iterative ? ITERATIVE_SEARCH : EXACT_SEARCH, values,
      });
    });
  // Strip redundant leading "<title>\n" stored for indexing so the prompt does not repeat each title twice.
  return rows.map((h) => h.content.startsWith(`${h.title}\n`) ? { ...h, content: h.content.slice(h.title.length + 1) } : h);
}
