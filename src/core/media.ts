// Images and voice notes are turned into text on arrival, so the agent, the history,
// metrics and learning work exactly as they do with a typed message.
import { config } from "./config.js";
import { describeImage, transcribe } from "./llm.js";

export type Attachment = { file_type?: string; data_url?: string; extension?: string | null; file_size?: number };
export type MediaNote = { kind: "audio" | "image" | "other"; ok: boolean; error?: string };

const IMAGE_TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" };

async function download(url: string): Promise<{ bytes: Uint8Array; mediaType: string | null }> {
  const max = config.mediaMaxMb * 1024 * 1024;
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: "follow" });
  if (!res.ok) throw new Error(`download returned ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > max) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`the file is larger than ${config.mediaMaxMb} MB`);
  }
  const type = res.headers.get("content-type")?.split(";")[0].trim() || null;
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > max) throw new Error(`the file is larger than ${config.mediaMaxMb} MB`);
    return { bytes, mediaType: type };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        throw new Error(`the file is larger than ${config.mediaMaxMb} MB`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return { bytes: chunks[0], mediaType: type };
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return { bytes, mediaType: type };
}

function extensionOf(a: Attachment): string {
  const fromUrl = a.data_url ? new URL(a.data_url, "http://x").pathname.split(".").pop() : "";
  return String(a.extension ?? fromUrl ?? "").replace(/^\./, "").toLowerCase();
}

/** Turns an attachment into one line of bracketed text. */
export async function attachmentToText(a: Attachment): Promise<{ text: string; note: MediaNote }> {
  const type = a.file_type ?? "file";
  if (!a.data_url || (type !== "audio" && type !== "image")) {
    const label = { video: "a video", location: "a location", file: "a file" }[type] ?? "an attachment";
    return { text: `[The customer sent ${label} that I cannot see]`, note: { kind: "other", ok: false } };
  }
  try {
    const { bytes, mediaType } = await download(a.data_url);
    const ext = extensionOf(a);
    if (type === "audio") {
      const text = await transcribe(bytes);
      if (text === null) return { text: "[Voice note: transcription is turned off]", note: { kind: "audio", ok: false, error: "off" } };
      return { text: `[Voice note] ${text || "(no speech)"}`, note: { kind: "audio", ok: true } };
    }
    if (!config.images) return { text: "[The customer sent an image]", note: { kind: "image", ok: false, error: "off" } };
    const mt = mediaType?.startsWith("image/") ? mediaType : IMAGE_TYPES[ext] ?? "image/jpeg";
    return { text: `[Image] ${await describeImage(bytes, mt)}`, note: { kind: "image", ok: true } };
  } catch (e: any) {
    const what = type === "audio" ? "a voice note" : "an image";
    return { text: `[The customer sent ${what} that could not be processed]`, note: { kind: type as "audio" | "image", ok: false, error: String(e?.message ?? e) } };
  }
}

/** Full text of a Chatwoot message: what was typed plus its converted attachments. */
export async function messageText(payload: { content?: unknown; attachments?: Attachment[] }) {
  const attachments = payload.attachments ?? [];
  const results = attachments.length <= 1
    ? (attachments.length ? [await attachmentToText(attachments[0])] : [])
    : await Promise.all(attachments.map((a) => attachmentToText(a)));
  const parts = results.map((r) => r.text);
  const notes = results.map((r) => r.note);
  const written = String(payload.content ?? "").trim();
  if (written) parts.push(written);
  return { text: parts.join("\n"), notes };
}
