import { Router } from 'express';

/** Placeholder until the real overview lands in phase 5. */
export function overviewRouter(): Router {
  const router = Router();
  router.get('/', (_req, res) => {
    res.render('home', { title: 'Overview', tab: 'overview' });
  });
  return router;
}
