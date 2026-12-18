// Turns any uploaded file into plain-text files the server can match by call ID:
// .zip (each file inside), .docx (Word text), .xlsx/.xls/.ods (each sheet as CSV), text formats as they are.
import * as XLSX from "xlsx";

export type TextFile = { name: string; text: string };
const TEXT = /\.(txt|vtt|srt|csv|tsv|json|md|log|text)$/i;
const SHEET = /\.(xlsx|xlsm|xls|ods)$/i;

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** Minimal ZIP reader (stored and deflated entries), enough for .zip and .docx. */
export async function unzip(buf: ArrayBuffer): Promise<{ name: string; data: Uint8Array }[]> {
  const u = new Uint8Array(buf), v = new DataView(buf);
  let e = u.length - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error("Not a valid zip file");
  const n = v.getUint16(e + 10, true);
  let p = v.getUint32(e + 16, true);
  const out: { name: string; data: Uint8Array }[] = [];
  for (let i = 0; i < n; i++) {
    const method = v.getUint16(p + 10, true), csize = v.getUint32(p + 20, true);
    const nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), off = v.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u.subarray(p + 46, p + 46 + nl));
    p += 46 + nl + xl + cl;
    if (name.endsWith("/")) continue;
    const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
    const raw = u.subarray(start, start + csize);
    if (method === 0) out.push({ name, data: raw });
    else if (method === 8) out.push({ name, data: await inflate(raw) });
  }
  return out;
}

const decode = (d: Uint8Array) => new TextDecoder("utf-8").decode(d).replace(/^\uFEFF/, "");

async function docxText(buf: ArrayBuffer): Promise<string> {
  const doc = (await unzip(buf)).find((f) => f.name === "word/document.xml");
  if (!doc) throw new Error("No text found in this Word file");
  return decode(doc.data).replace(/<w:tab\/>/g, "\t").replace(/<\/w:p>/g, "\n").replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").trim();
}

function sheetsAsCsv(buf: ArrayBuffer, name: string): TextFile[] {
  const wb = XLSX.read(buf, { type: "array" });
  return wb.SheetNames.map((s) => ({ name: `${name} · ${s}.csv`, text: XLSX.utils.sheet_to_csv(wb.Sheets[s]) }));
}

/** Expand one file into text files. Unsupported files come back with an error instead. */
export async function toText(name: string, buf: ArrayBuffer): Promise<{ files: TextFile[]; error?: string }> {
  try {
    if (/\.zip$/i.test(name)) {
      const files: TextFile[] = [];
      for (const f of await unzip(buf)) {
        if (f.name.startsWith("__MACOSX/")) continue;
        const ab = f.data.slice().buffer as ArrayBuffer;
        files.push(...(await toText(f.name, ab)).files);
      }
      return { files };
    }
    if (/\.docx$/i.test(name)) return { files: [{ name: `${name}.txt`, text: await docxText(buf) }] };
    if (SHEET.test(name)) return { files: sheetsAsCsv(buf, name) };
    if (TEXT.test(name)) {
      const text = decode(new Uint8Array(buf));
      return { files: [{ name: /\.(tsv|log|text)$/i.test(name) ? `${name}.txt` : name, text }] };
    }
    if (/\.(pdf|doc|rtf)$/i.test(name)) return { files: [], error: "Save it as .docx or .txt first (PDF and old Word files can't be read in the browser yet)" };
    return { files: [], error: "This file type can't be read" };
  } catch (e: any) { return { files: [], error: e?.message || "Could not read this file" }; }
}

/** A spreadsheet of leads (not transcripts): no rc… call IDs and no transcript column. */
export function looksLikeLeadReport(f: TextFile): boolean {
  if (!/\.csv$/i.test(f.name)) return false;
  const head = f.text.slice(0, 3000).toLowerCase();
  return !/transcript|rc\d{6,}/.test(head) && /(lead|email|phone|owner|stage|status)/.test(head.split(/\r?\n/)[0] || "");
}
