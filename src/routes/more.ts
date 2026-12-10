import { Router } from 'express';

export function moreRouter(): Router {
  const router = Router();
  router.get('/more', (_req, res) => {
    res.render('more', { title: 'More', tab: 'more' });
  });
  return router;
}
