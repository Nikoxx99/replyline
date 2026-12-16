/** Bound the work before masking personal data in stored summaries and FAQs. */
export const redact = (text: string) =>
  text.slice(0, 2_000)
    .replace(/[\w.+-]{1,64}@[\w-]{1,255}\.[\w.-]{1,255}/g, "[email]")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, "[number]");
