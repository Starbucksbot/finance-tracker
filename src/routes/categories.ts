import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Category, Repo } from '../db/repo.js';
import { shortHash } from '../assets.js';
import { nextMonth } from '../months.js';
import { COLOR_RE, PALETTE } from '../palette.js';
import { notFound, renderSheet, sheetDone, sheetFail, type RouteCtx } from './ctx.js';
import { body as formBody, str } from './form.js';

const createSchema = z.object({
  name: z.string().trim().min(1).max(40),
  kind: z.enum(['expense', 'income']),
  color: z.string().regex(COLOR_RE),
});
const editSchema = createSchema.omit({ kind: true });

const MSG = {
  name: 'Enter a name (up to 40 characters).',
  kind: 'Choose Expense or Income.',
  color: 'Pick a color.',
  duplicate: 'You already have a category with that name.',
} as const;
type Field = 'name' | 'kind' | 'color';

/** The signed-in person's colour classes, because the CSP forbids inline style attributes. */
export function categoriesCss(repo: Repo): string {
  const rules = repo
    .listCategories({ includeArchived: true })
    .filter((c) => COLOR_RE.test(c.color))
    .map((c) => `.cat-${c.id}{--cat:${c.color}}`);
  PALETTE.forEach((hex, i) => rules.push(`.pc-${i}{--cat:${hex}}`));
  return rules.join('\n');
}

/**
 * '/categories.css?v=<hash of that person's CSS>': a new colour, category or palette gives a
 * new address on the next page, so the old copy can be cached for good.
 */
export const categoriesCssUrl = (repo: Repo): string => `/categories.css?v=${shortHash(categoriesCss(repo))}`;


export function categoriesRouter(ctx: RouteCtx): Router {
  const { repo } = ctx;
  const router = Router();

  const listLocals = (): Record<string, unknown> => {
    const all = repo.listCategories({ includeArchived: true });
    return {
      spending: all.filter((c) => c.kind === 'expense' && !c.archived),
      income: all.filter((c) => c.kind === 'income' && !c.archived),
      hidden: all.filter((c) => c.archived),
    };
  };

  /**
   * Per-category colours as classes. Only colours (no names, no money): with the current v it
   * may be kept by this browser for a year (private: never by a shared cache); without v, or
   * with an old one, it stays no-store like every signed-in response.
   */
  router.get('/categories.css', (req, res) => {
    const css = categoriesCss(repo);
    if (req.query['v'] === shortHash(css)) res.set('Cache-Control', 'private, max-age=31536000, immutable');
    res.type('text/css').send(css);
  });

  router.get('/categories', (_req, res) => {
    res.render('categories', { title: 'Categories', tab: 'more', ...listLocals() });
  });

  const formLocals = (
    values: { name: string; kind: string; color: string },
    errors: Partial<Record<Field | 'form', string>>,
    cat?: Category,
  ): Record<string, unknown> => ({
    title: cat ? 'Edit category' : 'Add category',
    tab: 'more',
    cat,
    action: cat ? `/categories/${cat.id}` : '/categories',
    values,
    errors,
    palette: PALETTE,
  });

  const done = (req: Request, res: Response): void =>
    sheetDone(req, res, { view: 'categories-view', locals: listLocals(), url: '/categories' });

  const fail = (
    req: Request,
    res: Response,
    values: { name: string; kind: string; color: string },
    errors: Partial<Record<Field | 'form', string>>,
    cat?: Category,
  ): void => sheetFail(req, res, 'category-form', formLocals(values, errors, cat));

  const fieldErrors = (issues: Array<{ path: PropertyKey[] }>): Partial<Record<Field, string>> => {
    const errors: Partial<Record<Field, string>> = {};
    for (const i of issues) {
      const f = i.path[0] as Field | undefined;
      if (f && f in MSG) errors[f] = MSG[f];
    }
    return errors;
  };

  router.get('/categories/new', (req, res) => {
    renderSheet(req, res, 'category-form', formLocals({ name: '', kind: 'expense', color: PALETTE[1] }, {}));
  });

  router.post('/categories', (req, res) => {
    const body = formBody(req);
    const values = { name: str(body['name']), kind: str(body['kind']), color: str(body['color']) };
    const parsed = createSchema.safeParse(values);
    if (!parsed.success) return fail(req, res, values, fieldErrors(parsed.error.issues));
    const r = repo.createCategory(parsed.data);
    if (!r.ok) return fail(req, res, values, { name: MSG.duplicate });
    done(req, res);
  });

  const catOr404 = (req: Request, res: Response): Category | undefined => {
    const id = Number(req.params['id']);
    const cat = Number.isInteger(id) ? repo.getCategory(id) : undefined;
    if (!cat) notFound(res, 'category');
    return cat;
  };

  router.get('/categories/:id/edit', (req, res) => {
    const cat = catOr404(req, res);
    if (!cat) return;
    renderSheet(req, res, 'category-form', formLocals({ name: cat.name, kind: cat.kind, color: cat.color }, {}, cat));
  });

  router.post('/categories/:id', (req, res) => {
    const cat = catOr404(req, res);
    if (!cat) return;
    const body = formBody(req);
    const values = { name: str(body['name']), kind: cat.kind, color: str(body['color']) };
    const parsed = editSchema.safeParse(values);
    if (!parsed.success) return fail(req, res, values, fieldErrors(parsed.error.issues), cat);
    const r = repo.updateCategory(cat.id, parsed.data);
    if (!r.ok) return fail(req, res, values, { name: MSG.duplicate }, cat);
    done(req, res);
  });

  router.post('/categories/:id/archive', (req, res) => {
    const cat = catOr404(req, res);
    if (!cat) return;
    // its limit ends after this month (this month's budget stays as it is)
    repo.setArchived(cat.id, true, nextMonth(ctx.thisMonth()));
    done(req, res);
  });

  router.post('/categories/:id/restore', (req, res) => {
    const cat = catOr404(req, res);
    if (!cat) return;
    repo.setArchived(cat.id, false);
    done(req, res);
  });

  return router;
}
