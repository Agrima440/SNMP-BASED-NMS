export function createOrganizationController(service) {
  return {
    management: async (_req, res, next) => { try { res.json(await service.managementData()); } catch (error) { next(error); } },
    list: async (_req, res, next) => {
      try { res.json(await service.listOrganizations()); } catch (error) { next(error); }
    },
    create: async (req, res, next) => {
      try { res.status(201).json(await service.createOrganization(req.body?.name)); } catch (error) { next(error); }
    },
    branches: async (req, res, next) => {
      try { res.json(await service.listBranches(req.params.organizationId)); } catch (error) { next(error); }
    },
    createBranch: async (req, res, next) => {
      try { res.status(201).json(await service.createBranch(req.params.organizationId, req.body?.name, req.body)); } catch (error) { next(error); }
    },
    update: async (req, res, next) => {
      try { res.json(await service.updateOrganization(req.params.organizationId, req.body?.name)); } catch (error) { next(error); }
    },
    remove: async (req, res, next) => {
      try { res.json(await service.deleteOrganization(req.params.organizationId)); } catch (error) { next(error); }
    },
    updateBranch: async (req, res, next) => {
      try { res.json(await service.updateBranch(req.params.branchId, req.body?.name, req.body)); } catch (error) { next(error); }
    },
    removeBranch: async (req, res, next) => {
      try { res.json(await service.deleteBranch(req.params.branchId)); } catch (error) { next(error); }
    },
  };
}
