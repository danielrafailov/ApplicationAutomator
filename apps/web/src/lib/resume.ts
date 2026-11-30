import "server-only";

export const RESUME_MAX_BYTES = 5 * 1024 * 1024;
export const RESUME_TYPES: Record<string, string> = {
  "application/pdf": "pdf",
  "text/plain": "txt",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
};

/** Extract plain text so the AI can read the resume. PDF and TXT for now. */
export async function extractResumeText(buf: Buffer, mimeType: string): Promise<string | null> {
  if (mimeType === "text/plain") return buf.toString("utf8");
  if (mimeType === "application/pdf") {
    const { extractText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    const { text } = await extractText(pdf, { mergePages: true });
    return text;
  }
  return null; // docx: stored and uploaded to forms, but the AI only sees the profile summary
}
