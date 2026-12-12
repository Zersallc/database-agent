/** Text out of an uploaded PDF, one string per page. */

import { extractText, getDocumentProxy } from "unpdf";

/** Pages read per file. A longer PDF is accepted, and its later pages are reported as not read. */
const MAX_PAGES = 500;

export type PdfText = {
  pageCount: number;
  /** Null when no page holds any text: a scan, or a file that is only pictures. */
  pages: string[] | null;
};

/**
 * Null when the bytes cannot be opened as a PDF: damaged, password-protected,
 * or never one.
 *
 * shortcut: this parses on the server's own thread, so a huge or hostile PDF
 * holds up other requests while it is read; move it to a worker thread if that
 * is ever noticed.
 */
export async function extractPdfPages(bytes: Uint8Array): Promise<PdfText | null> {
  try {
    // A copy, because PDF.js takes ownership of the buffer it is given.
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    try {
      const count = Math.min(pdf.numPages, MAX_PAGES);
      const { text } = await extractText(pdf, {
        pages: Array.from({ length: count }, (_, index) => index + 1),
      });
      // Postgres refuses NUL and unpaired surrogates in JSON, and PDFs hold both.
      const pages = text.map((page) => page.replaceAll("\0", "").toWellFormed().trim());
      return { pageCount: pdf.numPages, pages: pages.some(Boolean) ? pages : null };
    } finally {
      await pdf.loadingTask.destroy();
    }
  } catch (error) {
    console.warn("[pdf] could not read an uploaded PDF:", error instanceof Error ? error.message : error);
    return null;
  }
}
