import { describe, expect, it } from "vitest";
import { assertDocumentContent, detectDocumentMime, MAX_DOCUMENT_BYTES } from "../server/_core/file-signature";

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const pdf = Buffer.from("%PDF-1.7\n");

describe("driver document content checks", () => {
  it("detects JPEG, PNG and PDF from their bytes", () => {
    expect(detectDocumentMime(jpeg)).toBe("image/jpeg");
    expect(detectDocumentMime(png)).toBe("image/png");
    expect(detectDocumentMime(pdf)).toBe("application/pdf");
    expect(detectDocumentMime(Buffer.from("<html>"))).toBeNull();
  });

  it("accepts a file whose bytes match its declared type", () => {
    expect(() => assertDocumentContent(pdf, "application/pdf")).not.toThrow();
  });

  it("rejects a renamed file whose bytes do not match the declared type", () => {
    expect(() => assertDocumentContent(Buffer.from("MZ executable"), "image/jpeg")).toThrow();
    expect(() => assertDocumentContent(png, "application/pdf")).toThrow();
  });

  it("rejects empty and oversized files", () => {
    expect(() => assertDocumentContent(Buffer.alloc(0), "image/png")).toThrow();
    const big = Buffer.alloc(MAX_DOCUMENT_BYTES + 1); jpeg.copy(big);
    expect(() => assertDocumentContent(big, "image/jpeg")).toThrow();
  });
});
