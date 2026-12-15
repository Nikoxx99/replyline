// Imágenes y notas de voz: se convierten en texto al llegar, para que el agente, el historial,
// las métricas y el aprendizaje trabajen igual que con un mensaje escrito.
import { config } from "./config.js";
import { describeImage, transcribe } from "./llm.js";

export type Attachment = { file_type?: string; data_url?: string; extension?: string | null; file_size?: number };
export type MediaNote = { kind: "audio" | "image" | "other"; ok: boolean; error?: string };

const IMAGE_TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" };

async function download(url: string): Promise<{ bytes: Uint8Array; mediaType: string | null }> {
  const max = config.mediaMaxMb * 1024 * 1024;
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: "follow" });
  if (!res.ok) throw new Error(`descarga respondió ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > max) throw new Error(`el archivo pesa más de ${config.mediaMaxMb} MB`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > max) throw new Error(`el archivo pesa más de ${config.mediaMaxMb} MB`);
  const type = res.headers.get("content-type")?.split(";")[0].trim() || null;
  return { bytes, mediaType: type };
}

function extensionOf(a: Attachment): string {
  const fromUrl = a.data_url ? new URL(a.data_url, "http://x").pathname.split(".").pop() : "";
  return String(a.extension ?? fromUrl ?? "").replace(/^\./, "").toLowerCase();
}

/** Convierte un adjunto en una línea de texto entre corchetes. */
export async function attachmentToText(a: Attachment): Promise<{ text: string; note: MediaNote }> {
  const type = a.file_type ?? "file";
  if (!a.data_url || (type !== "audio" && type !== "image")) {
    const label = { video: "un video", location: "una ubicación", file: "un archivo" }[type] ?? "un adjunto";
    return { text: `[El cliente envió ${label} que no puedo ver]`, note: { kind: "other", ok: false } };
  }
  try {
    const { bytes, mediaType } = await download(a.data_url);
    const ext = extensionOf(a);
    if (type === "audio") {
      const text = await transcribe(bytes);
      if (text === null) return { text: "[Nota de voz: la transcripción está apagada]", note: { kind: "audio", ok: false, error: "apagada" } };
      return { text: `[Nota de voz] ${text || "(sin voz)"}`, note: { kind: "audio", ok: true } };
    }
    if (!config.images) return { text: "[El cliente envió una imagen]", note: { kind: "image", ok: false, error: "apagado" } };
    const mt = mediaType?.startsWith("image/") ? mediaType : IMAGE_TYPES[ext] ?? "image/jpeg";
    return { text: `[Imagen] ${await describeImage(bytes, mt)}`, note: { kind: "image", ok: true } };
  } catch (e: any) {
    const what = type === "audio" ? "una nota de voz" : "una imagen";
    return { text: `[El cliente envió ${what} que no se pudo procesar]`, note: { kind: type as "audio" | "image", ok: false, error: String(e?.message ?? e) } };
  }
}

/** Texto completo de un mensaje de Chatwoot: lo escrito más sus adjuntos convertidos. */
export async function messageText(payload: { content?: unknown; attachments?: Attachment[] }) {
  const parts: string[] = [];
  const notes: MediaNote[] = [];
  const written = String(payload.content ?? "").trim();
  for (const a of payload.attachments ?? []) {
    const r = await attachmentToText(a);
    parts.push(r.text);
    notes.push(r.note);
  }
  if (written) parts.push(written);
  return { text: parts.join("\n"), notes };
}
