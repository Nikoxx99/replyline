// Images and voice notes are turned into text on arrival, so the agent, the history,
// metrics and learning work exactly as they do with a typed message.
import { config } from "./config.js";
import { describeImage, transcribe } from "./llm.js";
import { readCappedBytes } from "./tools.js";

export type Attachment = { file_type?: string; data_url?: string; extension?: string | null; file_size?: number };
export type MediaNote = { kind: "audio" | "image" | "other"; ok: boolean; error?: string };

const IMAGE_TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" };

/** Turns an attachment into one line of bracketed text. */
export async function attachmentToText(a: Attachment): Promise<{ text: string; note: MediaNote }> {
  const type = a.file_type ?? "file";
  if (!a.data_url || (type !== "audio" && type !== "image")) {
    const label = { video: "a video", location: "a location", file: "a file" }[type] ?? "an attachment";
    return { text: `[The customer sent ${label} that I cannot see]`, note: { kind: "other", ok: false } };
  }
  try {
    const res = await fetch(a.data_url, { signal: AbortSignal.timeout(30_000), redirect: "follow" });
    if (!res.ok) throw new Error(`download returned ${res.status}`);
    const bytes = await readCappedBytes(res, config.mediaMaxMb * 1024 * 1024, true);
    if (type === "audio") {
      const text = await transcribe(bytes);
      return text === null
        ? { text: "[Voice note: transcription is turned off]", note: { kind: "audio", ok: false, error: "off" } }
        : { text: `[Voice note] ${text || "(no speech)"}`, note: { kind: "audio", ok: true } };
    }
    if (!config.images) return { text: "[The customer sent an image]", note: { kind: "image", ok: false, error: "off" } };
    const mediaType = res.headers.get("content-type")?.split(";")[0].trim() || null;
    const ext = String(a.extension ?? new URL(a.data_url, "http://x").pathname.split(".").pop() ?? "").replace(/^\./, "").toLowerCase();
    return { text: `[Image] ${await describeImage(bytes, mediaType?.startsWith("image/") ? mediaType : IMAGE_TYPES[ext] ?? "image/jpeg")}`, note: { kind: "image", ok: true } };
  } catch (e: any) {
    return {
      text: `[The customer sent ${type === "audio" ? "a voice note" : "an image"} that could not be processed]`,
      note: { kind: type as "audio" | "image", ok: false, error: String(e?.message ?? e) },
    };
  }
}

/** Full text of a Chatwoot message: what was typed plus its converted attachments. */
export async function messageText(payload: { content?: unknown; attachments?: Attachment[] }) {
  const atts = payload.attachments ?? [];
  const results = atts.length <= 1 ? (atts.length ? [await attachmentToText(atts[0])] : []) : await Promise.all(atts.map(attachmentToText));
  const parts = results.map((r) => r.text);
  const written = String(payload.content ?? "").trim();
  if (written) parts.push(written);
  return { text: parts.join("\n"), notes: results.map((r) => r.note) };
}
