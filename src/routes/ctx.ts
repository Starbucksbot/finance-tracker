import type { Request, Response } from 'express';
import type { Config } from '../config.js';
import type { Repo } from '../db/repo.js';

export interface RouteCtx {
  config: Config;
  repo: Repo;
  /** Current time in ms (injectable for tests). */
  now: () => number;
}

export const isHtmx = (req: Request): boolean => req.get('HX-Request') === 'true';

/**
 * Render a sheet body: a bare fragment for htmx, or a full page (progressive fallback) otherwise.
 */
export function renderSheet(
  req: Request,
  res: Response,
  partial: string,
  locals: Record<string, unknown>,
  status = 200,
): void {
  res.status(status);
  if (isHtmx(req)) {
    res.render(`partials/${partial}`, locals);
  } else {
    res.render('sheet-page', { ...locals, partial, title: locals['title'] ?? 'Money' });
  }
}
