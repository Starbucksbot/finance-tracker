import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Category, EntrySearch } from '../db/repo.js';
import { centsToInput, parseAmount } from '../money.js';
import { isDate } from '../months.js';
import { isHtmx, renderSheet, safeBack, type RouteCtx } from './ctx.js';
import { groupByDay } from './entries.js';
import { str } from './form.js';

/** Results per page ("Show more" appends the next ones). */
export const SEARCH_PAGE = 50;
const MAX_TEXT = 100;
const MAX_YEARS = 20;
const MAX_PAGE = 10_000;

/** What the search URL carries, as typed (kept for the form and the links). */
interface SearchValues {
  q: string;
  kind: string;
  cat: string[];
  min: string;
  max: string;
  from: string;
  to: string;
}

const optAmount = z.string().trim().transform((s, c) => {
  if (s === '') return null;
  const cents = parseAmount(s);
  if (cents === null) {
    c.addIssue({ code: 'custom', message: 'Enter amounts like 12.50.' });
    return z.NEVER;
  }
  return cents;
});
const optDate = z.string().trim().refine((s) => s === '' || isDate(s), 'Pick real dates.').transform((s) => s || null);

const searchSchema = z.object({
  q: z.string().trim().max(MAX_TEXT, `Keep the search under ${MAX_TEXT} characters.`),
  kind: z.enum(['', 'all', 'expense', 'income', 'refund']).transform((k) => (k === 'expense' || k === 'income' || k === 'refund' ? k : null)),
  cat: z.array(z.string().regex(/^\d{1,9}$/)).max(50).transform((a) => [...new Set(a.map(Number))]),
  min: optAmount,
  max: optAmount,
  from: optDate,
  to: optDate,
})
  .refine((f) => f.min === null || f.max === null || f.min <= f.max, { message: 'The smallest amount is bigger than the largest.' })
  .refine((f) => f.from === null || f.to === null || f.from <= f.to, { message: 'The start date is after the end date.' })
  .refine((f) => f.from === null || f.to === null || f.to <= `${Number(f.from.slice(0, 4)) + MAX_YEARS}${f.from.slice(4)}`,
    { message: `Pick dates at most ${MAX_YEARS} years apart.` });


function readQuery(req: Request): SearchValues {
  const q = req.query;
  const cat = q['cat'];
  return {
    q: str(q['q']),
    kind: str(q['kind']),
    cat: Array.isArray(cat) ? cat.slice(0, 60).map(str) : typeof cat === 'string' && cat !== '' ? [cat] : [],
    min: str(q['min']),
    max: str(q['max']),
    from: str(q['from']),
    to: str(q['to']),
  };
}

/** The canonical query string for these values (empty fields left out), without '?'. */
function queryOf(v: SearchValues): string {
  const p = new URLSearchParams();
  if (v.q.trim()) p.set('q', v.q.trim());
  if (v.kind === 'expense' || v.kind === 'income' || v.kind === 'refund') p.set('kind', v.kind);
  for (const c of v.cat) p.append('cat', c);
  for (const k of ['min', 'max', 'from', 'to'] as const) if (v[k].trim()) p.set(k, v[k].trim());
  return p.toString();
}

/**
 * GET /entries/search: text (note or category name), type, categories, amount and date range;
 * newest first, SEARCH_PAGE at a time. The URL holds the whole query, so Back and a reload keep it.
 */
export function searchRouter(ctx: RouteCtx): Router {
  const { repo } = ctx;
  const router = Router();

  /** All the person's categories for the filter chips (hidden ones too: old entries use them). */
  const filterCategories = (): Category[] => {
    const all = repo.listCategories({ includeArchived: true });
    return all.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'expense' ? -1 : 1) || Number(a.archived) - Number(b.archived));
  };

  const filterCount = (v: SearchValues): number =>
    (v.kind === 'expense' || v.kind === 'income' || v.kind === 'refund' ? 1 : 0) + (v.cat.length ? 1 : 0)
    + (v.min.trim() || v.max.trim() ? 1 : 0) + (v.from.trim() || v.to.trim() ? 1 : 0);

  function render(req: Request, res: Response, values: SearchValues, f: EntrySearch | null, error: string, page: number): void {
    const qs = queryOf(values);
    const url = `/entries/search${qs ? `?${qs}` : ''}`;
    // The edit sheet comes back here (no JavaScript: a redirect; htmx: this list reloads).
    const back = safeBack(url) ?? '/entries/search';
    const offset = (page - 1) * SEARCH_PAGE;
    const rows = f ? repo.searchEntries(f, SEARCH_PAGE + 1, offset) : [];
    const more = rows.length > SEARCH_PAGE;
    const shown = rows.slice(0, SEARCH_PAGE);
    // Appending a page: a day that carries on from the page before keeps its one heading.
    const prevDate = f && page > 1 && isHtmx(req) ? repo.searchEntries(f, 1, offset - 1)[0]?.date ?? '' : '';
    const locals = {
      title: 'Search',
      tab: 'entries',
      values,
      url,
      filtersUrl: `/entries/search/filters${qs ? `?${qs}` : ''}`,
      nextUrl: more ? `/entries/search?${qs ? `${qs}&` : ''}page=${page + 1}` : '',
      editQuery: `back=${encodeURIComponent(back)}`,
      filterCount: filterCount(values),
      error,
      summary: f ? repo.searchSummary(f) : null,
      groups: groupByDay(shown, ctx.today(), prevDate),
      page,
    };
    res.status(error ? 400 : 200);
    if (isHtmx(req) && page > 1) {
      // the next page starts with a focus target, so keyboard and TalkBack users carry on from there
      res.render('partials/search-more', { ...locals, moreStart: true });
    } else if (isHtmx(req)) {
      res.set('HX-Replace-Url', url);
      res.render('partials/search-results', locals);
    } else {
      res.render('search', locals);
    }
  }

  router.get('/entries/search', (req, res) => {
    const values = readQuery(req);
    const rawPage = str(req.query['page']);
    const page = /^\d{1,5}$/.test(rawPage) && Number(rawPage) >= 1 && Number(rawPage) <= MAX_PAGE ? Number(rawPage) : 1;
    const p = searchSchema.safeParse(values);
    if (!p.success) {
      render(req, res, values, null, p.error.issues[0]?.message ?? 'Check the search.', 1);
      return;
    }
    // A filters form sends every field, empty ones too: show the tidy URL instead.
    const qs = queryOf(values);
    const canonical = [qs, page > 1 ? `page=${page}` : ''].filter(Boolean).join('&');
    const raw = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?') + 1) : '';
    if (!isHtmx(req) && raw !== canonical) {
      res.redirect(302, `/entries/search${canonical ? `?${canonical}` : ''}`);
      return;
    }
    const d = p.data;
    render(req, res, values, {
      text: d.q, kind: d.kind, categoryIds: d.cat, minCents: d.min, maxCents: d.max, from: d.from, to: d.to,
    }, '', page);
  });

  /** The filters sheet (a plain GET form: applying it loads the results page). */
  router.get('/entries/search/filters', (req, res) => {
    const values = readQuery(req);
    const tidy = (s: string): string => {
      const c = parseAmount(s);
      return c === null ? s : centsToInput(c);
    };
    renderSheet(req, res, 'search-filters', {
      title: 'Filters',
      tab: 'entries',
      values: { ...values, min: values.min && tidy(values.min), max: values.max && tidy(values.max) },
      categories: filterCategories(),
      clearUrl: `/entries/search${values.q.trim() ? `?${new URLSearchParams({ q: values.q.trim() }).toString()}` : ''}`,
      closeHref: `/entries/search${queryOf(values) ? `?${queryOf(values)}` : ''}`,
    });
  });

  return router;
}
