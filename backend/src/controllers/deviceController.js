export function createDeviceController(service) {
  return {
    create: async (req, res, next) => {
      try { res.status(201).json(await service.create(req.body, req.user.sub)); } catch (error) { next(error); }
    },
    update: async (req, res, next) => {
      try { res.json(await service.update(req.params.id, req.body, req.user.sub)); } catch (error) { next(error); }
    },
    remove: async (req, res, next) => {
      try { res.json(await service.remove(req.params.id, req.user.sub)); } catch (error) { next(error); }
    },
  };
}
