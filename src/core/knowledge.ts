// Knowledge base per tenant: documents, chunks and hybrid search (vector + full text).
import { pool, query, toVector } from "./db.js";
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
const EMBED_CACHE_TTL_MS = 10 * 60 * 1000;
const queryEmbedCache = new Map<string, { vecText: string; at: number }>();

async function embedQueryCached(tenantId: string, text: string): Promise<string> {
  if (EMBED_CACHE_MAX <= 0) {
    const [vector] = await embed([text]);
    return toVector(vector);
  }
  const normalized = text.trim().replace(/\s+/g, " ").toLowerCase();
  const key = `${tenantId}\0${config.embeddingProvider}\0${config.embeddingModel}\0${config.embeddingDim}\0${normalized}`;
  const now = Date.now();
  const hit = queryEmbedCache.get(key);
  if (hit && now - hit.at < EMBED_CACHE_TTL_MS) {
    // Refresh recency for LRU.
    queryEmbedCache.delete(key);
    queryEmbedCache.set(key, hit);
    return hit.vecText;
  }
  if (hit) queryEmbedCache.delete(key);

  const [vector] = await embed([text]);
  const vecText = toVector(vector);
  queryEmbedCache.set(key, { vecText, at: now });
  if (queryEmbedCache.size > EMBED_CACHE_MAX) {
    const oldest = queryEmbedCache.keys().next().value;
    if (oldest !== undefined) queryEmbedCache.delete(oldest);
  }
  return vecText;
}

/** Splits text into chunks of ~maxChars along paragraphs, with some overlap. */
export function chunkText(text: string, maxChars = 900, overlap = 150): string[] {
  const paragraphs = text.replace(/\r\n/g, "\n").split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let current = "";
  for (const p of paragraphs) {
    if ((current + "\n\n" + p).length > maxChars && current) {
      chunks.push(current);
      current = current.slice(-overlap) + "\n\n" + p;
    } else {
      current = current ? current + "\n\n" + p : p;
    }
    while (current.length > maxChars * 1.5) {
      chunks.push(current.slice(0, maxChars));
      current = current.slice(maxChars - overlap);
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Rebuilds chunks for a document in minimal DB round trips.
 * On updates (`isNew = false`), keeps unchanged chunks in place (avoiding HNSW/GIN churn),
 * reuses stored vectors for moved chunks, and only embeds + inserts chunks that actually changed.
 */
async function writeChunks(client: any, tenantId: string, documentId: string, title: string, content: string, isNew = false) {
  const parts = chunkText(content);
  // The title goes into every chunk so search has context.
  const texts = parts.map((p) => `${title}\n${p}`);

  const vecByContent = new Map<string, string>();
  const toInsert: { pos: number; content: string }[] = [];
  const toDeleteIds: string[] = [];

  if (!isNew) {
    const prev = await client.query(
      "SELECT id, position, content, embedding::text AS vec FROM chunks WHERE tenant_id = $1 AND document_id = $2",
      [tenantId, documentId],
    );
    const existingRows = prev.rows as { id: string; position: number; content: string; vec: string }[];
    // Index existing rows by (position, content) for exact in-place reuse, and by content for embedding reuse.
    const exactByKey = new Map<string, string[]>();
    for (const r of existingRows) {
      vecByContent.set(r.content, r.vec);
      const k = `${r.position}\0${r.content}`;
      const list = exactByKey.get(k);
      if (list) list.push(r.id);
      else exactByKey.set(k, [r.id]);
    }

    const keptIds = new Set<string>();
    for (let i = 0; i < texts.length; i++) {
      const k = `${i}\0${texts[i]}`;
      const bucket = exactByKey.get(k);
      const matchedId = bucket?.pop();
      if (matchedId) {
        keptIds.add(matchedId);
      } else {
        toInsert.push({ pos: i, content: texts[i] });
      }
    }
    for (const r of existingRows) {
      if (!keptIds.has(r.id)) toDeleteIds.push(r.id);
    }
    if (toDeleteIds.length > 0) {
      await client.query("DELETE FROM chunks WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [tenantId, toDeleteIds]);
    }
  } else {
    for (let i = 0; i < texts.length; i++) toInsert.push({ pos: i, content: texts[i] });
  }

  if (toInsert.length === 0) return parts.length;

  // Only embed chunks whose text is not already stored on this document.
  const missingTexts: string[] = [];
  const missingSet = new Set<string>();
  for (const item of toInsert) {
    if (!vecByContent.has(item.content) && !missingSet.has(item.content)) {
      missingSet.add(item.content);
      missingTexts.push(item.content);
    }
  }
  if (missingTexts.length > 0) {
    const vectors = await embed(missingTexts);
    for (let i = 0; i < missingTexts.length; i++) {
      vecByContent.set(missingTexts[i], toVector(vectors[i]));
    }
  }

  const positions = toInsert.map((x) => x.pos);
  const contents = toInsert.map((x) => x.content);
  const vecTexts = toInsert.map((x) => vecByContent.get(x.content)!);

  await client.query(
    `INSERT INTO chunks (tenant_id, document_id, position, content, embedding, tsv)
     SELECT $1, $2, u.pos, u.content, u.vec::vector, to_tsvector(t.search_language, u.content)
     FROM tenants t
     CROSS JOIN unnest($3::int[], $4::text[], $5::text[]) AS u(pos, content, vec)
     WHERE t.id = $1`,
    [tenantId, documentId, positions, contents, vecTexts],
  );
  return parts.length;
}

export async function addDocument(tenantId: string, input: {
  title: string; content: string; source?: string; sourceRef?: string; tags?: string[];
}): Promise<{ id: string; chunks: number }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO documents (tenant_id, title, content, source, source_ref, tags) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [tenantId, input.title, input.content, input.source ?? "manual", input.sourceRef ?? null, input.tags ?? []],
    );
    const n = await writeChunks(client, tenantId, rows[0].id, input.title, input.content, true);
    await client.query("COMMIT");
    return { id: rows[0].id, chunks: n };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function updateDocument(tenantId: string, id: string, patch: {
  title?: string; content?: string; tags?: string[]; active?: boolean;
}): Promise<Document> {
  const fullId = UUID_RE.test(id) ? id : (await getDocument(tenantId, id)).id;
  const needsReindex = patch.title !== undefined || patch.content !== undefined;
  const updateSql = `UPDATE documents
     SET title = COALESCE($3, title), content = COALESCE($4, content),
         tags = COALESCE($5, tags), active = COALESCE($6, active),
         version = version + 1, updated_at = now()
     WHERE tenant_id = $1 AND id = $2 RETURNING *`;
  const updateParams = [tenantId, fullId, patch.title ?? null, patch.content ?? null, patch.tags ?? null, patch.active ?? null];

  if (!needsReindex) {
    const { rows } = await query<Document>(updateSql, updateParams);
    if (!rows[0]) throw new Error(`Document ${id} not found.`);
    return rows[0];
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<Document>(updateSql, updateParams);
    if (!rows[0]) throw new Error(`Document ${id} not found.`);
    await writeChunks(client, tenantId, rows[0].id, rows[0].title, rows[0].content, false);
    await client.query("COMMIT");
    return rows[0];
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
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
  const { rows } = await query<Document & { by_id: boolean }>(
    `SELECT *, ($2::text IS NOT NULL AND id::text LIKE $2 || '%') AS by_id FROM documents
     WHERE tenant_id=$1 AND (($2::text IS NOT NULL AND id::text LIKE $2 || '%') OR (source=$3 AND source_ref=$4))
     ORDER BY by_id DESC, updated_at DESC LIMIT 1`,
    [tenantId, input.idPrefix ?? null, input.source, input.sourceRef],
  );
  const current = rows[0];
  if (!current) return { ...(await addDocument(tenantId, input)), status: "created" };
  const tagsChanged = input.tags !== undefined && input.tags.join(",") !== current.tags.join(",");
  if (current.title === input.title && current.content === input.content && !tagsChanged) {
    return { id: current.id, chunks: 0, status: "unchanged" };
  }
  await updateDocument(tenantId, current.id, { title: input.title, content: input.content, tags: input.tags });
  return { id: current.id, chunks: chunkText(input.content).length, status: "updated" };
}

/** Accepts the full id or its first characters (like git). */
export async function getDocument(tenantId: string, idOrPrefix: string): Promise<Document> {
  const { rows } = await query<Document>(
    "SELECT * FROM documents WHERE tenant_id=$1 AND id::text LIKE $2 || '%' LIMIT 2",
    [tenantId, idOrPrefix],
  );
  if (rows.length === 0) throw new Error(`Document ${idOrPrefix} not found.`);
  if (rows.length > 1) throw new Error(`The prefix ${idOrPrefix} matches several documents; use more characters.`);
  return rows[0];
}

export async function deleteDocument(tenantId: string, idOrPrefix: string): Promise<Document> {
  const doc = await getDocument(tenantId, idOrPrefix);
  await query("DELETE FROM documents WHERE tenant_id=$1 AND id=$2", [tenantId, doc.id]);
  return doc;
}

export async function listDocuments(tenantId: string, opts: { tag?: string; source?: string } = {}) {
  const { rows } = await query<Document & { chunks: number }>(
    `SELECT d.*, (SELECT count(*)::int FROM chunks c WHERE c.tenant_id = d.tenant_id AND c.document_id = d.id) AS chunks
     FROM documents d
     WHERE d.tenant_id=$1 AND ($2::text IS NULL OR $2 = ANY(d.tags)) AND ($3::text IS NULL OR d.source = $3)
     ORDER BY d.updated_at DESC`,
    [tenantId, opts.tag ?? null, opts.source ?? null],
  );
  return rows;
}

const HYBRID_SEARCH_SQL = `WITH vec AS (
       SELECT c.id, row_number() OVER (ORDER BY c.embedding <=> $2::vector) AS r
       FROM chunks c JOIN documents d ON d.id = c.document_id AND d.tenant_id = $1
       WHERE c.tenant_id = $1 AND d.active
       ORDER BY c.embedding <=> $2::vector LIMIT 40
     ),
     txt AS (
       SELECT c.id, row_number() OVER (ORDER BY ts_rank(c.tsv, q) DESC) AS r
       FROM chunks c JOIN documents d ON d.id = c.document_id AND d.tenant_id = $1,
            LATERAL (SELECT websearch_to_tsquery((SELECT search_language FROM tenants WHERE id = $1), $3) AS q) tsq
       WHERE c.tenant_id = $1 AND d.active AND c.tsv @@ q
       ORDER BY ts_rank(c.tsv, q) DESC LIMIT 40
     ),
     fused AS (
       SELECT id, sum(1.0 / (60 + r)) AS score FROM (SELECT * FROM vec UNION ALL SELECT * FROM txt) u GROUP BY id
     )
     SELECT c.document_id, d.title, c.content, f.score::float AS score
     FROM fused f
     JOIN chunks c ON c.id = f.id AND c.tenant_id = $1
     JOIN documents d ON d.id = c.document_id AND d.tenant_id = $1
     ORDER BY f.score DESC LIMIT $4`;

/**
 * Hybrid search: combines vector similarity and full-text search (in the tenant's search language)
 * with Reciprocal Rank Fusion. Only active documents count.
 */
export async function search(tenantId: string, text: string, k = config.topK): Promise<SearchHit[]> {
  const vecText = await embedQueryCached(tenantId, text);
  const { rows } = await pool.query<SearchHit>({
    name: "replyline_hybrid_search_v1",
    text: HYBRID_SEARCH_SQL,
    values: [tenantId, vecText, text, k],
  });
  // Strip redundant leading "<title>\n" stored for indexing so the prompt does not repeat each title twice.
  return rows.map((h) => {
    const prefix = `${h.title}\n`;
    return h.content.startsWith(prefix) ? { ...h, content: h.content.slice(prefix.length) } : h;
  });
}
