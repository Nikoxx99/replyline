/** Bound the work before masking personal data in stored summaries and FAQs. */
export const redact = (text: string) =>
  text.slice(0, 2_000)
    .replace(/[\w.+-]{1,64}@[\w-]{1,255}\.[\w.-]{1,255}/g, "[email]")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, "[number]");

/** Keep ordinary app references searchable, but distinguish masked contacts by internal chat number. */
export function conversationLabel(external: string | undefined | null, id: number) {
  if (!external) return "#" + Math.abs(id);
  const masked = redact(external);
  if (masked === external) return external;
  const suffix = masked.includes("[number]") && !external.includes("@")
    ? " ····" + external.replace(/\D/g, "").slice(-4) : "";
  return masked + suffix + " · #" + Math.abs(id);
}
