import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Category } from '../db/repo.js';
import { COLOR_RE, PALETTE } from '../palette.js';
import { isHtmx, renderSheet, type RouteCtx } from './ctx.js';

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

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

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

  /** Per-category colours as classes, because the CSP forbids inline style attributes. */
  router.get('/categories.css', (_req, res) => {
    const rules = repo
      .listCategories({ includeArchived: true })
      .filter((c) => COLOR_RE.test(c.color))
      .map((c) => `.cat-${c.id}{--cat:${c.color}}`);
    PALETTE.forEach((hex, i) => rules.push(`.pc-${i}{--cat:${hex}}`));
    res.type('text/css').send(rules.join('\n'));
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

  const done = (req: Request, res: Response): void => {
    if (isHtmx(req)) {
      res.set('HX-Trigger', 'closeSheet');
      res.render('partials/categories-view', listLocals());
    } else {
      res.redirect(303, '/categories');
    }
  };

  const fail = (
    req: Request,
    res: Response,
    values: { name: string; kind: string; color: string },
    errors: Partial<Record<Field | 'form', string>>,
    cat?: Category,
  ): void => {
    if (isHtmx(req)) res.set({ 'HX-Retarget': '#sheet-body', 'HX-Reswap': 'innerHTML' });
    renderSheet(req, res, 'category-form', formLocals(values, errors, cat), 400);
  };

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
    const body = (req.body ?? {}) as Record<string, unknown>;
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
    if (!cat) {
      res.status(404).render('error', { title: 'Not found', message: "We couldn't find that category." });
    }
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
    const body = (req.body ?? {}) as Record<string, unknown>;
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
    repo.setArchived(cat.id, true);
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
