// Knowledge base per tenant: documents, chunks and hybrid search (vector + full text).
import { pool, query, toVector } from "./db.js";
import { embed } from "./llm.js";
import { config } from "./config.js";

export type Document = {
  id: string; title: string; content: string; source: string; source_ref: string | null;
  tags: string[]; active: boolean; version: number; created_at: Date; updated_at: Date;
};

export type SearchHit = { document_id: string; title: string; content: string; score: number };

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

async function writeChunks(client: any, tenantId: string, documentId: string, title: string, content: string) {
  await client.query("DELETE FROM chunks WHERE document_id = $1", [documentId]);
  const parts = chunkText(content);
  // The title goes into every chunk so search has context.
  const texts = parts.map((p) => `${title}\n${p}`);
  const vectors = await embed(texts);
  for (let i = 0; i < texts.length; i++) {
    await client.query(
      `INSERT INTO chunks (tenant_id, document_id, position, content, embedding, tsv)
       VALUES ($1,$2,$3,$4,$5, to_tsvector((SELECT search_language FROM tenants WHERE id = $1), $4))`,
      [tenantId, documentId, i, texts[i], toVector(vectors[i])],
    );
  }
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
    const n = await writeChunks(client, tenantId, rows[0].id, input.title, input.content);
    await client.query("COMMIT");
    return { id: rows[0].id, chunks: n };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export async function updateDocument(tenantId: string, id: string, patch: {
  title?: string; content?: string; tags?: string[]; active?: boolean;
}): Promise<Document> {
  const current = await getDocument(tenantId, id);
  const next = {
    title: patch.title ?? current.title,
    content: patch.content ?? current.content,
    tags: patch.tags ?? current.tags,
    active: patch.active ?? current.active,
  };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `UPDATE documents SET title=$3, content=$4, tags=$5, active=$6, version=version+1, updated_at=now()
       WHERE tenant_id=$1 AND id=$2 RETURNING *`,
      [tenantId, current.id, next.title, next.content, next.tags, next.active],
    );
    if (patch.title !== undefined || patch.content !== undefined) {
      await writeChunks(client, tenantId, current.id, next.title, next.content);
    }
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
    `SELECT d.*, (SELECT count(*)::int FROM chunks c WHERE c.document_id = d.id) AS chunks
     FROM documents d
     WHERE d.tenant_id=$1 AND ($2::text IS NULL OR $2 = ANY(d.tags)) AND ($3::text IS NULL OR d.source = $3)
     ORDER BY d.updated_at DESC`,
    [tenantId, opts.tag ?? null, opts.source ?? null],
  );
  return rows;
}

/**
 * Hybrid search: combines vector similarity and full-text search (in the tenant's search language)
 * with Reciprocal Rank Fusion. Only active documents count.
 */
export async function search(tenantId: string, text: string, k = config.topK): Promise<SearchHit[]> {
  const [vector] = await embed([text]);
  const { rows } = await query<SearchHit>(
    `WITH vec AS (
       SELECT c.id, row_number() OVER (ORDER BY c.embedding <=> $2::vector) AS r
       FROM chunks c JOIN documents d ON d.id = c.document_id
       WHERE c.tenant_id = $1 AND d.active
       ORDER BY c.embedding <=> $2::vector LIMIT 40
     ),
     txt AS (
       SELECT c.id, row_number() OVER (ORDER BY ts_rank(c.tsv, q) DESC) AS r
       FROM chunks c JOIN documents d ON d.id = c.document_id, websearch_to_tsquery((SELECT search_language FROM tenants WHERE id = $1), $3) q
       WHERE c.tenant_id = $1 AND d.active AND c.tsv @@ q
       ORDER BY ts_rank(c.tsv, q) DESC LIMIT 40
     ),
     fused AS (
       SELECT id, sum(1.0 / (60 + r)) AS score FROM (SELECT * FROM vec UNION ALL SELECT * FROM txt) u GROUP BY id
     )
     SELECT c.document_id, d.title, c.content, f.score::float AS score
     FROM fused f JOIN chunks c ON c.id = f.id JOIN documents d ON d.id = c.document_id
     ORDER BY f.score DESC LIMIT $4`,
    [tenantId, toVector(vector), text, k],
  );
  return rows;
}
