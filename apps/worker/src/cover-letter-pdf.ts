import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import type { Profile } from "@autoapply/db";

/** pdf-lib's standard fonts only cover WinAnsi; swap common typographic characters. */
function toWinAnsi(s: string) {
  return s
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/…/g, "...")
    .replace(/ /g, " ")
    .replace(/[^\x09\x0A\x0D\x20-\x7E¡-ÿ]/g, "");
}

/** A clean, single-column US-letter cover letter with the candidate's contact header. */
export async function coverLetterPdf(text: string, profile: Profile): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const name = [profile.firstName, profile.lastName].filter(Boolean).join(" ");
  doc.setTitle(`${name || "Cover"} - Cover Letter`);
  doc.setAuthor(name);

  const W = 612, H = 792, M = 72, size = 11, lead = 15.5;
  const maxW = W - 2 * M;
  let page = doc.addPage([W, H]);
  let y = H - M;

  const newPageIfNeeded = () => {
    if (y < M) {
      page = doc.addPage([W, H]);
      y = H - M;
    }
  };
  const line = (s: string, f = font, sz = size, color = rgb(0.1, 0.1, 0.1)) => {
    newPageIfNeeded();
    page.drawText(s, { x: M, y, size: sz, font: f, color });
    y -= sz === size ? lead : sz + 6;
  };

  // Header: name + contact line
  if (name) line(toWinAnsi(name), bold, 16);
  const contact = [profile.email, profile.phone, [profile.city, profile.region].filter(Boolean).join(", "), profile.linkedinUrl]
    .filter(Boolean)
    .join("  |  ");
  if (contact) line(toWinAnsi(contact), font, 9.5, rgb(0.35, 0.35, 0.35));
  y -= 10;
  line(new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" }));
  y -= 6;

  // Body: wrap each paragraph to the page width
  for (const para of toWinAnsi(text).split(/\n\s*\n|\r?\n/)) {
    const words = para.trim().split(/\s+/).filter(Boolean);
    if (!words.length) {
      y -= lead / 2;
      continue;
    }
    let cur = "";
    for (const w of words) {
      const next = cur ? `${cur} ${w}` : w;
      if (font.widthOfTextAtSize(next, size) > maxW && cur) {
        line(cur);
        cur = w;
      } else cur = next;
    }
    if (cur) line(cur);
    y -= lead / 2;
  }
  return Buffer.from(await doc.save());
}
