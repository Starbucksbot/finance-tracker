/**
 * Import from bank: a CSV file read on the phone (FileReader) and posted as text, a preview to
 * check, then one transaction that makes the entries. The file is parsed by src/csvimport.ts
 * (pure); this file decides categories and flags against the person's own data and runs the
 * pages. Nothing leaves the server, and every batch is checked to be the signed-in person's.
 *
 *   GET  /import                 upload page
 *   POST /import                 read the file → a batch (preview, or the columns step) → 303
 *   GET  /import/:id             columns step / preview / done
 *   GET  /import/:id/columns     pick the columns yourself
 *   POST /import/:id/columns     read the file again with those columns
 *   POST /import/:id/options     keep the ticks and categories, flip date order or sign, read again
 *   POST /import/:id/confirm     keep the ticks and categories, import the ticked rows
 *   POST /import/:id/cancel      drop the batch
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  analyse,
  columnMappingSchema,
  isSalary,
  matchRule,
  merchantKey,
  MAX_IMPORT_CHARS,
  MAX_IMPORT_LABEL,
  MAX_IMPORT_ROWS,
  parseImport,
  rowHash,
  type Analysis,
  type ColumnInfo,
  type ColumnMapping,
  type DateOrder,
  type ImportRow,
  type ParsedCsv,
  type SpendingSign,
} from '../csvimport.js';
import type { Category, ImportBatch, ImportEdit, ImportFlag, ImportRowRecord, Kind, LearnedRule, Repo } from '../db/repo.js';
import { dayLabel, shiftDay, sqlTime } from '../months.js';
import { notFound, type RouteCtx } from './ctx.js';
import { body as formBody } from './form.js';

/** The phone refuses bigger files (the server's own body limit for /import is 3 MB). */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** A preview not imported within this long is dropped. */
export const IMPORT_TTL_MS = 24 * 60 * 60 * 1000;
/** An existing entry this many days either side of a row, same type and amount, is a likely duplicate. */
export const DUPLICATE_DAYS = 3;

const dateOrderSchema = z.enum(['MDY', 'DMY']);
const signSchema = z.enum(['negative', 'positive']);

/** How a batch's file was read (import_batches.options). */
const optionsSchema = z.object({
  currency: z.string().max(3),
  signature: z.string().max(2000),
  mapping: columnMappingSchema.nullable(),
  needsMapping: z.boolean(),
  dateOrder: dateOrderSchema,
  /** The file doesn't settle day/month order: the preview offers to flip it. */
  orderChoosable: z.boolean(),
  orderChosen: z.boolean(),
  spendingSign: signSchema,
  /** Every amount is positive: the preview asks which way spending goes. */
  askSign: z.boolean(),
  signChosen: z.boolean(),
  errors: z.array(z.string().max(300)).max(5),
  imported: z.number().int().min(0).optional(),
});
export type ImportOptions = z.infer<typeof optionsSchema>;

/** A bank's saved reading (import_profiles.mapping): the columns, and a date order or sign the person chose. */
const profileSchema = z.object({
  mapping: columnMappingSchema,
  dateOrder: dateOrderSchema.optional(),
  spendingSign: signSchema.optional(),
});
type Profile = z.infer<typeof profileSchema>;

const parseJson = (s: string): unknown => {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return undefined;
  }
};

/** A saved profile, or null when it's missing or doesn't validate (then the file is read afresh). */
export function readProfile(repo: Repo, signature: string): Profile | null {
  if (!signature) return null;
  const raw = repo.getImportProfile(signature);
  const p = raw === undefined ? null : profileSchema.safeParse(parseJson(raw));
  return p?.success ? p.data : null;
}

function readOptions(batch: ImportBatch): ImportOptions | null {
  const p = optionsSchema.safeParse(parseJson(batch.options));
  return p.success ? p.data : null;
}

interface Choices {
  mapping?: ColumnMapping | undefined;
  dateOrder?: DateOrder | undefined;
  spendingSign?: SpendingSign | undefined;
}

/**
 * Read the file. A chosen date order applies only when the file doesn't settle it, and a chosen
 * sign only to files with one amount column; otherwise what the data says wins.
 */
export function readFile(
  text: string,
  currency: string,
  choices: Choices,
  parsed: ParsedCsv | null = parseImport(text),
): { analysis: Analysis; options: ImportOptions } {
  const rows = parsed ?? undefined; // over the size limit: analyse refuses it without parsing
  let a = analyse(text, { currency, mapping: choices.mapping }, rows);
  const orderChoosable = a.dateOrderGuessed;
  const signChoosable = a.mapping?.amount !== undefined;
  const dateOrder = choices.dateOrder && orderChoosable ? choices.dateOrder : undefined;
  const spendingSign = choices.spendingSign && signChoosable ? choices.spendingSign : undefined;
  if ((dateOrder && dateOrder !== a.dateOrder) || (spendingSign && spendingSign !== a.spendingSign)) {
    a = analyse(text, { currency, mapping: choices.mapping, dateOrder, spendingSign }, rows);
  }
  return {
    analysis: a,
    options: {
      currency,
      signature: a.signature,
      mapping: a.mapping,
      needsMapping: a.needsMapping,
      dateOrder: a.dateOrder,
      orderChoosable,
      orderChosen: dateOrder !== undefined,
      spendingSign: a.spendingSign,
      askSign: a.askSign,
      signChosen: spendingSign !== undefined,
      errors: a.errors.slice(0, 5).map((e) => e.slice(0, 300)),
    },
  };
}

const dayNo = (date: string): number => Date.parse(`${date}T00:00:00Z`) / 86_400_000;

/**
 * Category for an imported line, in this order: a learned rule (exact merchant, else the longest
 * pattern it contains) → the category last used with that merchant as a note → payroll / direct
 * deposit / salary → the Salary category → none. Active categories of the row's type only.
 */
export function makeSuggester(repo: Repo): (row: Pick<ImportRow, 'kind' | 'merchantKey' | 'description'>) => number | null {
  const active = repo.listCategories();
  const activeIds = new Set(active.map((c) => `${c.kind}|${c.id}`));
  const rules = repo.categoryRules();
  const rulesOf = { expense: rules.filter((r) => r.kind === 'expense'), income: rules.filter((r) => r.kind === 'income') };
  const notes = new Map<string, number>();
  for (const n of repo.recentNotes()) {
    const key = `${n.kind}|${merchantKey(n.note)}`;
    if (!notes.has(key) && !key.endsWith('|')) notes.set(key, n.categoryId); // newest first: the latest use wins
  }
  const salary = active.find((c) => c.kind === 'income' && c.name.toLowerCase() === 'salary');
  return (row) => {
    const rule = matchRule(row.merchantKey, rulesOf[row.kind]);
    if (rule) return rule.categoryId;
    const fromNote = row.merchantKey ? notes.get(`${row.kind}|${row.merchantKey}`) : undefined;
    if (fromNote !== undefined && activeIds.has(`${row.kind}|${fromNote}`)) return fromNote;
    if (row.kind === 'income' && salary && isSalary(row.description)) return salary.id;
    return null;
  };
}

/** What the person had picked for a row before the file was read again. */
export interface KeptRow {
  kind: Kind | null;
  /** A category the person picked (undefined: they kept the suggestion). */
  categoryId?: number | null | undefined;
  /** Their tick, and the flag the row had when they set it. */
  include?: boolean | undefined;
  flag?: ImportFlag | null | undefined;
}

/**
 * The preview rows for a read file: hash, flag (already imported > likely duplicate > pending at
 * the bank > transfer), category and tick. `keep` carries what the person picked before the file
 * was read again: a category (kept when the row's type didn't change) and a tick (kept while the
 * row's flag is the same as when they set it).
 */
export function previewRows(
  repo: Repo,
  userId: number,
  analysis: Analysis,
  keep: ReadonlyMap<number, KeptRow> = new Map(),
): ImportRowRecord[] {
  const good = analysis.rows.filter((r): r is ImportRow & { date: string; amountCents: number; hashBase: string } =>
    !r.error && r.date !== null && r.amountCents !== null && r.hashBase !== null);
  const hashOf = new Map(good.map((r) => [r.rowNo, rowHash(userId, r.hashBase)]));
  const imported = repo.importedHashes([...hashOf.values()]);

  // Likely duplicates: an entry of the same type and amount within ±3 days, each entry matched
  // to one row at most (the closest date first). Entries this file already made are matched to
  // their own rows (already imported) and can't be anyone's duplicate.
  const dupOf = new Set<number>();
  if (good.length > 0) {
    const dates = good.map((r) => r.date).sort();
    const pool = new Map<string, Array<{ id: number; day: number }>>();
    for (const e of repo.entriesNear(shiftDay(dates[0] as string, -DUPLICATE_DAYS), shiftDay(dates[dates.length - 1] as string, DUPLICATE_DAYS))) {
      if (e.importHash !== null && imported.has(e.importHash)) continue;
      const key = `${e.kind}|${e.amountCents}`;
      const list = pool.get(key) ?? [];
      list.push({ id: e.id, day: dayNo(e.date) });
      pool.set(key, list);
    }
    // Every (row, entry) pair close enough, closest first (then earlier row, lower id): each
    // pair is taken when neither side is taken yet.
    const pairs: Array<{ rowNo: number; id: number; dist: number; date: string }> = [];
    for (const r of good) {
      if (imported.has(hashOf.get(r.rowNo) ?? '')) continue;
      const day = dayNo(r.date);
      for (const e of pool.get(`${r.kind}|${r.amountCents}`) ?? []) {
        const dist = Math.abs(e.day - day);
        if (dist <= DUPLICATE_DAYS) pairs.push({ rowNo: r.rowNo, id: e.id, dist, date: r.date });
      }
    }
    pairs.sort((a, b) => a.dist - b.dist || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || a.rowNo - b.rowNo || a.id - b.id);
    const used = new Set<number>();
    for (const p of pairs) {
      if (used.has(p.id) || dupOf.has(p.rowNo)) continue;
      used.add(p.id);
      dupOf.add(p.rowNo);
    }
  }

  const suggest = makeSuggester(repo);
  return analysis.rows.map((r): ImportRowRecord => {
    const hash = hashOf.get(r.rowNo);
    if (r.error || hash === undefined || r.date === null || r.amountCents === null) {
      return {
        rowNo: r.rowNo, date: null, amountCents: null, kind: null, description: r.description,
        categoryId: null, suggestedId: null, include: false, flag: 'error', error: (r.error ?? 'Couldn’t read this line').slice(0, 200), hash: null,
      };
    }
    const flag: ImportFlag | null = imported.has(hash) ? 'already_imported' : dupOf.has(r.rowNo) ? 'duplicate'
      : r.pending ? 'pending' : r.transfer ? 'transfer' : null;
    const suggestedId = suggest(r);
    const kept = keep.get(r.rowNo);
    return {
      rowNo: r.rowNo,
      date: r.date,
      amountCents: r.amountCents,
      kind: r.kind,
      description: r.description,
      categoryId: kept && kept.kind === r.kind && kept.categoryId !== undefined ? kept.categoryId : suggestedId,
      suggestedId,
      include: kept?.include !== undefined && kept.flag === flag ? kept.include : flag === null,
      flag,
      error: null,
      hash,
    };
  });
}

/** Rules to learn on import: each ticked row whose category the person changed, by merchant (latest date wins). */
export function learnedRules(rows: readonly ImportRowRecord[]): LearnedRule[] {
  const byPattern = new Map<string, LearnedRule & { date: string }>();
  for (const r of rows) {
    if (!r.include || r.flag === 'error' || r.categoryId === null || r.categoryId === r.suggestedId || r.date === null) continue;
    const pattern = merchantKey(r.description);
    if (!pattern) continue;
    const had = byPattern.get(pattern);
    if (!had || had.date <= r.date) byPattern.set(pattern, { pattern, categoryId: r.categoryId, date: r.date });
  }
  return [...byPattern.values()].map(({ pattern, categoryId }) => ({ pattern, categoryId }));
}

/** 'YYYY-MM-DD HH:MM:SS' in UTC, like SQLite's datetime('now'). */

/** A file name for showing: the last part, one line, at most 120 characters. */
function cleanFileName(v: unknown): string {
  if (typeof v !== 'string') return '';
  const base = v.split(/[\\/]/).pop() ?? '';
  return Array.from(base.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 120).join('').trim();
}

const uploadSchema = z.object({
  csv: z.string()
    .max(MAX_IMPORT_CHARS, `That file is too big to import in one go (${MAX_IMPORT_LABEL} at most). Export a shorter date range and try again.`)
    .refine((s) => s.trim() !== '', 'Choose your bank’s CSV file first.'),
  fileName: z.string().max(1000).optional(),
});

const colField = z.string().regex(/^\d{0,3}$/, 'Pick columns from the lists.');
const columnsSchema = z.object({
  date: colField,
  description: colField,
  description2: colField.optional(),
  amount: colField.optional(),
  debit: colField.optional(),
  credit: colField.optional(),
  type: colField.optional(),
});
const COLUMN_FIELDS = ['date', 'description', 'description2', 'amount', 'debit', 'credit', 'type'] as const;

const optionChoiceSchema = z.object({
  dateOrder: dateOrderSchema.optional(),
  spendingSign: signSchema.optional(),
});

const includeValue = z.literal('1').optional();
const categoryValue = z.string().regex(/^\d{0,9}$/).optional();

export function importRouter(ctx: RouteCtx): Router {
  const { repo } = ctx;
  const router = Router();

  const tidy = (): void => {
    repo.clearOldImports(sqlTime(ctx.now() - IMPORT_TTL_MS));
  };
  const batchId = (v: unknown): number | null =>
    typeof v === 'string' && /^\d{1,12}$/.test(v) && Number(v) <= Number.MAX_SAFE_INTEGER ? Number(v) : null;

  /** The signed-in person's batch from :id, or a 404 already sent. */
  function loadBatch(req: Request, res: Response): { batch: ImportBatch; options: ImportOptions } | null {
    const id = batchId(req.params['id']);
    const batch = id === null ? undefined : repo.getImportBatch(id);
    const options = batch ? readOptions(batch) : null;
    if (!batch || !options || batch.status === 'cancelled') {
      notFound(res, 'import');
      return null;
    }
    return { batch, options };
  }
  /** loadBatch, for a batch still waiting for review with its file. */
  function loadOpen(req: Request, res: Response): { batch: ImportBatch & { source: string }; options: ImportOptions } | null {
    const b = loadBatch(req, res);
    if (!b) return null;
    if (b.batch.status !== 'preview' || b.batch.source === null) {
      notFound(res, 'import');
      return null;
    }
    return b as { batch: ImportBatch & { source: string }; options: ImportOptions };
  }

  function renderUpload(res: Response, status: number, error: string, notice = ''): void {
    res.status(status).render('import', {
      title: 'Import from bank',
      tab: 'more',
      error,
      notice,
      maxBytes: MAX_FILE_BYTES,
      maxRows: MAX_IMPORT_ROWS,
    });
  }

  function renderColumns(res: Response, b: { batch: ImportBatch & { source: string }; options: ImportOptions }, status: number, error: string, values?: Record<string, string>): void {
    const a = analyse(b.batch.source, { currency: b.options.currency });
    const m = b.options.mapping;
    const current: Record<string, string> = values ?? Object.fromEntries(
      COLUMN_FIELDS.map((f) => [f, m && m[f] !== undefined ? String(m[f]) : '']),
    );
    res.status(status).render('import-columns', {
      title: 'Pick the columns',
      tab: 'more',
      batch: b.batch,
      columns: a.columns satisfies ColumnInfo[],
      current,
      error: error || (b.options.needsMapping ? b.options.errors[b.options.errors.length - 1] ?? '' : ''),
      firstTime: b.options.needsMapping,
    });
  }

  function renderPreview(res: Response, b: { batch: ImportBatch; options: ImportOptions }, status: number, error: string): void {
    const rows = repo.importRows(b.batch.id);
    const categories = repo.listCategories({ includeArchived: true });
    const byId = new Map(categories.map((c) => [c.id, c]));
    const choices = (kind: Kind, current: number | null): Category[] =>
      categories.filter((c) => c.kind === kind && (!c.archived || c.id === current));
    const errors = rows.filter((r) => r.flag === 'error');
    const good = rows.filter((r) => r.flag !== 'error');
    const groups: Array<{ date: string; label: string; rows: ImportRowRecord[] }> = [];
    const today = ctx.today();
    for (const r of good) {
      const g = groups[groups.length - 1];
      if (g && g.date === r.date) g.rows.push(r);
      else groups.push({ date: r.date ?? '', label: dayLabel(r.date ?? '', today), rows: [r] });
    }
    const included = good.filter((r) => r.include);
    res.status(status).render('import-preview', {
      title: 'Check the import',
      tab: 'more',
      batch: b.batch,
      options: b.options,
      groups,
      errorRows: errors,
      choices,
      categoryName: (id: number | null) => (id === null ? '' : byId.get(id)?.name ?? ''),
      counts: {
        include: included.length,
        flagged: good.filter((r) => r.flag !== null).length,
        needCategory: included.filter((r) => r.categoryId === null).length,
        unreadable: errors.length,
        total: rows.length,
      },
      flagText: FLAG_TEXT,
      duplicateDays: DUPLICATE_DAYS,
      error,
    });
  }

  /**
   * The ticks and categories from the preview form, one pair per row that can be imported
   * (an unticked box sends nothing). Null when a value isn't one the page offers.
   */
  function readEdits(req: Request, batch: ImportBatch): ImportEdit[] | null {
    const body = formBody(req);
    const rows = repo.importRows(batch.id).filter((r) => r.flag !== 'error' && r.kind !== null);
    const active = repo.listCategories();
    const edits: ImportEdit[] = [];
    for (const r of rows) {
      const inc = includeValue.safeParse(body[`i${r.rowNo}`]);
      const cat = categoryValue.safeParse(body[`c${r.rowNo}`]);
      if (!inc.success || !cat.success) return null;
      let categoryId = r.categoryId;
      if (cat.data !== undefined) {
        categoryId = cat.data === '' ? null : Number(cat.data);
        // money in may go to a spending category: it's imported as a refund
        const allowed = categoryId === null || categoryId === r.categoryId
          || active.some((c) => c.id === categoryId && (c.kind === r.kind || (r.kind === 'income' && c.kind === 'expense')));
        if (!allowed) return null;
      }
      edits.push({ rowNo: r.rowNo, include: inc.data === '1', categoryId });
    }
    return edits;
  }

  router.get('/import', (req, res) => {
    tidy();
    renderUpload(res, 200, '', req.query['cancelled'] === '1' ? 'Import cancelled. Nothing was added.' : '');
  });

  router.post('/import', (req, res) => {
    tidy();
    const p = uploadSchema.safeParse(req.body ?? {});
    if (!p.success) {
      const issue = p.error.issues[0];
      const tooBig = issue?.code === 'too_big';
      renderUpload(res, tooBig ? 413 : 400, issue?.path[0] === 'csv' ? issue.message : 'Choose your bank’s CSV file first.');
      return;
    }
    const currency = ctx.prefs().currency;
    const parsed = parseImport(p.data.csv); // once per request: every reading below reuses it
    let read = readFile(p.data.csv, currency, {}, parsed);
    const profile = readProfile(repo, read.analysis.signature);
    if (profile) {
      // A saved sign is only an answer to "every amount is positive: which way is spending?";
      // a file whose amounts settle it reads by its own data (many banks share a header).
      const askSign = profile.mapping.amount !== undefined
        && analyse(p.data.csv, { currency, mapping: profile.mapping }, parsed ?? undefined).askSign;
      const withProfile = readFile(p.data.csv, currency, {
        mapping: profile.mapping,
        dateOrder: profile.dateOrder,
        spendingSign: askSign ? profile.spendingSign : undefined,
      }, parsed);
      if (!withProfile.analysis.needsMapping) read = withProfile;
    }
    const { analysis, options } = read;
    if (!analysis.needsMapping && analysis.rows.length === 0) {
      renderUpload(res, 400, analysis.errors[analysis.errors.length - 1] ?? 'That file has no transactions in it.');
      return;
    }
    const rows = analysis.needsMapping ? [] : previewRows(repo, ctx.userId(), analysis);
    const id = repo.createImportBatch(
      { fileName: cleanFileName(p.data.fileName), source: p.data.csv, options: JSON.stringify(options), createdAt: sqlTime(ctx.now()) },
      rows,
    );
    res.redirect(303, `/import/${id}`);
  });

  router.get('/import/:id', (req, res) => {
    tidy();
    const b = loadBatch(req, res);
    if (!b) return;
    if (b.batch.status === 'done') {
      res.render('import-done', {
        title: 'Imported',
        tab: 'more',
        imported: b.options.imported ?? 0,
        toast: req.query['done'] === '1',
      });
      return;
    }
    if (b.options.needsMapping && b.batch.source !== null) {
      renderColumns(res, b as { batch: ImportBatch & { source: string }; options: ImportOptions }, 200, '');
      return;
    }
    renderPreview(res, b, 200, '');
  });

  router.get('/import/:id/columns', (req, res) => {
    const b = loadOpen(req, res);
    if (b) renderColumns(res, b, 200, '');
  });

  router.post('/import/:id/columns', (req, res) => {
    const b = loadOpen(req, res);
    if (!b) return;
    const p = columnsSchema.safeParse(req.body ?? {});
    if (!p.success) {
      renderColumns(res, b, 400, 'Pick columns from the lists.');
      return;
    }
    const values = Object.fromEntries(COLUMN_FIELDS.map((f) => [f, p.data[f] ?? '']));
    const mapping = Object.fromEntries(
      COLUMN_FIELDS.filter((f) => values[f] !== '').map((f) => [f, Number(values[f])]),
    );
    const m = columnMappingSchema.safeParse(mapping);
    if (!m.success) {
      const missing = values['date'] === '' || values['description'] === '';
      renderColumns(res, b, 400, missing ? 'Pick the date and description columns.' : (m.error.issues[0]?.message ?? 'Check the columns.'), values);
      return;
    }
    const read = readFile(b.batch.source, b.options.currency, {
      mapping: m.data,
      dateOrder: b.options.orderChosen ? b.options.dateOrder : undefined,
      spendingSign: b.options.signChosen ? b.options.spendingSign : undefined,
    });
    if (read.analysis.needsMapping) {
      renderColumns(res, b, 400, read.analysis.errors[read.analysis.errors.length - 1] ?? 'Those columns don’t fit this file.', values);
      return;
    }
    if (!repo.replaceImportRows(b.batch.id, JSON.stringify(read.options), previewRows(repo, ctx.userId(), read.analysis))) {
      notFound(res, 'import');
      return;
    }
    res.redirect(303, `/import/${b.batch.id}`);
  });

  router.post('/import/:id/options', (req, res) => {
    const b = loadOpen(req, res);
    if (!b || b.options.needsMapping) {
      if (b) notFound(res, 'import');
      return;
    }
    const edits = readEdits(req, b.batch);
    const choice = optionChoiceSchema.safeParse({ dateOrder: req.body?.dateOrder, spendingSign: req.body?.spendingSign });
    if (!edits || !choice.success || !repo.saveImportEdits(b.batch.id, edits)) {
      renderPreview(res, b, 400, 'Something on the page didn’t look right. Check the rows and try again.');
      return;
    }
    const keep = new Map<number, KeptRow>(repo.importRows(b.batch.id)
      .filter((r) => r.flag !== 'error')
      .map((r) => [r.rowNo, {
        kind: r.kind,
        categoryId: r.categoryId !== r.suggestedId ? r.categoryId : undefined,
        include: r.include,
        flag: r.flag,
      }]));
    const dateOrder = choice.data.dateOrder ?? (b.options.orderChosen ? b.options.dateOrder : undefined);
    const spendingSign = choice.data.spendingSign ?? (b.options.signChosen ? b.options.spendingSign : undefined);
    const read = readFile(b.batch.source, b.options.currency, { mapping: b.options.mapping ?? undefined, dateOrder, spendingSign });
    if (read.analysis.needsMapping) {
      renderPreview(res, b, 400, 'Couldn’t read the file that way.');
      return;
    }
    if (!repo.replaceImportRows(b.batch.id, JSON.stringify(read.options), previewRows(repo, ctx.userId(), read.analysis, keep))) {
      notFound(res, 'import');
      return;
    }
    res.redirect(303, `/import/${b.batch.id}`);
  });

  router.post('/import/:id/confirm', (req, res) => {
    const b = loadOpen(req, res);
    if (!b || b.options.needsMapping) {
      if (b) notFound(res, 'import');
      return;
    }
    const edits = readEdits(req, b.batch);
    if (!edits || !repo.saveImportEdits(b.batch.id, edits)) {
      renderPreview(res, b, 400, 'Something on the page didn’t look right. Check the rows and try again.');
      return;
    }
    if (b.options.askSign && !b.options.signChosen) {
      renderPreview(res, b, 400, 'First answer the question at the top: are these amounts spending or money coming in?');
      return;
    }
    const rows = repo.importRows(b.batch.id);
    if (!rows.some((r) => r.include)) {
      renderPreview(res, b, 400, 'Tick at least one line to import, or cancel the import.');
      return;
    }
    const profile = b.options.mapping && b.options.signature
      ? {
        signature: b.options.signature,
        mapping: JSON.stringify({
          mapping: b.options.mapping,
          ...(b.options.orderChosen ? { dateOrder: b.options.dateOrder } : {}),
          ...(b.options.signChosen && b.options.askSign ? { spendingSign: b.options.spendingSign } : {}),
        } satisfies Profile),
      }
      : null;
    const result = repo.confirmImport(b.batch.id, { rules: learnedRules(rows), profile, at: sqlTime(ctx.now()) });
    if (!result.ok) {
      if (result.error === 'not_found') {
        notFound(res, 'import');
        return;
      }
      const n = result.count;
      if (result.error === 'imported_meanwhile') {
        renderPreview(res, b, 409, `${n === 1 ? 'One ticked line was' : `${n} ticked lines were`} imported meanwhile (another import of this file), so ${n === 1 ? 'it is' : 'they are'} now unticked. Check the list and import again.`);
        return;
      }
      renderPreview(res, b, 400, `Pick a category for ${n === 1 ? 'the ticked row that has none' : `the ${n} ticked rows that have none`}, or untick ${n === 1 ? 'it' : 'them'}.`);
      return;
    }
    res.redirect(303, `/import/${b.batch.id}?done=1`);
  });

  router.post('/import/:id/cancel', (req, res) => {
    const id = batchId(req.params['id']);
    if (id === null || !repo.deleteImportBatch(id)) {
      notFound(res, 'import');
      return;
    }
    res.redirect(303, '/import?cancelled=1');
  });

  return router;
}

export const FLAG_TEXT: Record<ImportFlag, string> = {
  already_imported: 'Already imported',
  pending: 'Still pending at the bank',
  duplicate: 'Looks like an entry you have',
  transfer: 'Looks like a transfer',
  error: 'Couldn’t read',
};
