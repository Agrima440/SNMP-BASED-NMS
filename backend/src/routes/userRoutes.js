import express from 'express';

export function createUserRouter({ controller, requireRole }) {
  const router = express.Router();
  router.get('/', requireRole('admin'), controller.list);
  router.post('/', requireRole('admin'), controller.create);
  router.put('/:username', requireRole('admin'), controller.update);
  router.delete('/:username', requireRole('admin'), controller.remove);
  return router;
}
