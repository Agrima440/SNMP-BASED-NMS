import express from 'express';

export function createOrganizationRouter({ controller, requireRole }) {
  const router = express.Router();
  router.get('/management', requireRole('admin'), controller.management);
  router.get('/', requireRole('viewer', 'operator', 'admin'), controller.list);
  router.post('/', requireRole('admin'), controller.create);
  router.put('/:organizationId', requireRole('admin'), controller.update);
  router.delete('/:organizationId', requireRole('admin'), controller.remove);
  router.get('/:organizationId/branches', requireRole('viewer', 'operator', 'admin'), controller.branches);
  router.post('/:organizationId/branches', requireRole('admin'), controller.createBranch);
  router.put('/branches/:branchId', requireRole('admin'), controller.updateBranch);
  router.delete('/branches/:branchId', requireRole('admin'), controller.removeBranch);
  return router;
}
