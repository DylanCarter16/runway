import { PDFDocument, StandardFonts } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { readPdf } from '@/lib/files/pdf';
import { pgText } from '@/lib/files/pg-text';
import { MIN_FILE_STEPS, afterLastTry, fileStep, maxFileSteps, processFileStep, withDownloadCache, type FileDoc } from '@/lib/files/process';
import { MemoryFileStore } from './memory-store';

// The STAT 230 course notes looped for two months (Oct to Dec 2026): their text layer held a
// NUL character, Postgres refused every save of the planned pages, and after three tries each
// job queued the next step without a page to mark failed. Every try downloaded the whole PDF.

vi.setConfig({ testTimeout: 30_000 });

// Some fonts map a glyph to U+0000. pdf-lib's standard fonts can't draw one, so the first
// page's text layer gets one added the way pdf.js would return it.
vi.mock('unpdf', async (importOriginal) => {
  const real = await importOriginal<typeof import('unpdf')>();
  return {
    ...real,
    extractText: (async (...args: Parameters<typeof real.extractText>) => {
      const out = await real.extractText(...args);
      const text = out.text as unknown as string[];
      return { ...out, text: text.map((t, i) => (i === 0 ? `${t}\u0000 end` : t)) };
    }) as typeof real.extractText,
  };
});

const USER = 'u1';
const STAT = 'course-stat230';
const COURSES = [{ id: STAT, code: 'STAT 230', title: 'Probability', ai_allowed: true }];

function doc(id: string, over: Partial<FileDoc> = {}): FileDoc {
  return {
    id,
    user_id: USER,
    course_id: STAT,
    kind: 'upload',
    title: `${id}.pdf`,
    storage_path: `${USER}/${id}/${id}.pdf`,
    file_name: `${id}.pdf`,
    file_type: 'application/pdf',
    file_size: 1000,
    meta: { purpose: 'library', status: 'queued' },
    ...over,
  };
}

async function textPdf(pages: string[]): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const text of pages) pdf.addPage([612, 792]).drawText(text, { x: 72, y: 700, size: 12, font });
  return pdf.save();
}

const PAGES = ['Chapter 1 Probability models and sample spaces', 'Chapter 2 Counting techniques and combinations'];

describe('pgText', () => {
  it('drops NUL, replaces unpaired surrogates, and keeps everything else', () => {
    expect(pgText('a\u0000b')).toBe('ab');
    expect(pgText('x\uD835y')).toBe('x�y');
    expect(pgText('x\uDC00y')).toBe('x�y');
    expect(pgText('𝑃(A) = ½ é')).toBe('𝑃(A) = ½ é');
  });
});

describe('a PDF whose text layer holds a NUL character', () => {
  it('reads without the NUL', async () => {
    const info = await readPdf(await textPdf(PAGES));
    expect(info.pages[0].text).toContain('Chapter 1');
    expect(info.pages[0].text).not.toContain('\u0000');
  });

  it('is planned, saved, and finished in one step', async () => {
    const store = new MemoryFileStore(COURSES);
    store.addFile(doc('notes'), await textPdf(PAGES));
    const r = await processFileStep(store, { deps: null, unavailableReason: null }, 'notes', USER);
    expect(r.state).toBe('finished');
    const rows = await store.pages('notes');
    expect(rows).toHaveLength(2);
    expect(rows.every((p) => p.status === 'done' && p.method === 'pdf_text')).toBe(true);
  });
});

describe('a file step that keeps failing', () => {
  it('stops the file when it was never planned, instead of queueing another step', async () => {
    const store = new MemoryFileStore(COURSES);
    // No bytes stored at this path, so every try fails before a page is saved.
    store.docs.set('gone', doc('gone'));
    await expect(processFileStep(store, { deps: null, unavailableReason: null }, 'gone', USER)).rejects.toThrow();

    expect(await afterLastTry(store, 'gone', USER, 'No file at that path')).toBe('stopped');
    const after = await store.document('gone', USER);
    expect(after?.meta.status).toBe('failed');
    expect(after?.meta.summary).toBe('Could not read this file: No file at that path');
  });

  it('moves past a waiting page when there is one', async () => {
    const store = new MemoryFileStore(COURSES);
    const d = doc('scan');
    store.addFile(d, await textPdf(PAGES));
    await store.savePages(d, [{ page: 1, status: 'pending', method: null, text: null, reason: null, fingerprint: null, same_as: null }]);
    expect(await afterLastTry(store, 'scan', USER, 'Claude timed out')).toBe('next');
    const [row] = await store.pages('scan');
    expect(row).toMatchObject({ status: 'failed', reason: 'Could not read this page: Claude timed out' });
    expect((await store.document('scan', USER))?.meta.status).toBe('queued');
  });

  it('has a step limit that grows with the page count', () => {
    expect(maxFileSteps(undefined)).toBe(MIN_FILE_STEPS);
    expect(maxFileSteps(0)).toBe(MIN_FILE_STEPS);
    expect(maxFileSteps(300)).toBe(MIN_FILE_STEPS + 600);
    // The stuck job was on step 4,901 of a file whose pages were never counted.
    expect(4901).toBeGreaterThanOrEqual(maxFileSteps(undefined));
  });
});

describe('downloads per step', () => {
  it('a step downloads the file once, even when it plans and outlines it', async () => {
    const plain = new MemoryFileStore(COURSES);
    plain.addFile(doc('a'), await textPdf(PAGES));
    await fileStep(plain, { deps: null, unavailableReason: null }, 'a', USER);
    expect(plain.downloads).toBeGreaterThan(1);

    const cached = new MemoryFileStore(COURSES);
    cached.addFile(doc('a'), await textPdf(PAGES));
    const r = await fileStep(withDownloadCache(cached), { deps: null, unavailableReason: null }, 'a', USER);
    expect(r.state).toBe('finished');
    expect(cached.downloads).toBe(1);
  });
});
