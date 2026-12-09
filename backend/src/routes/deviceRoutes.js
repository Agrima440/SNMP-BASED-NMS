import express from 'express';

export function createDeviceRouter({ controller, requireRole }) {
  const router = express.Router();
  router.post('/', requireRole('operator', 'admin'), controller.create);
  router.put('/:id', requireRole('operator', 'admin'), controller.update);
  router.delete('/:id', requireRole('admin'), controller.remove);
  return router;
}
