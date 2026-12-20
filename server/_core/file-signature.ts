export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export type DocumentMime = "image/jpeg" | "image/png" | "application/pdf";

/** Identifies an upload from its leading bytes; the client-declared MIME is not trusted. */
export function detectDocumentMime(bytes: Uint8Array): DocumentMime | null {
  const starts = (signature: number[]) => bytes.length >= signature.length && signature.every((byte, index) => bytes[index] === byte);
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf"; // %PDF-
  return null;
}

/** Throws unless the decoded bytes are non-empty, within the size limit and really of the declared type. */
export function assertDocumentContent(bytes: Uint8Array, declaredMime: string): void {
  if (bytes.length === 0 || bytes.length > MAX_DOCUMENT_BYTES) throw new Error("حجم ملف المستند غير مسموح (الحد الأقصى 10 ميجابايت)");
  const detected = detectDocumentMime(bytes);
  if (!detected || detected !== declaredMime) throw new Error("محتوى الملف لا يطابق نوعه. المسموح: JPEG أو PNG أو PDF");
}
