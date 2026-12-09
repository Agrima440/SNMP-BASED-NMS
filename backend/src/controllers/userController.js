export function createUserController(service) {
  return {
    list: async (_req, res, next) => { try { res.json(await service.list()); } catch (error) { next(error); } },
    create: async (req, res, next) => { try { res.status(201).json(await service.create(req.body, req.user.sub)); } catch (error) { next(error); } },
    update: async (req, res, next) => { try { res.json(await service.update(req.params.username, req.body, req.user.sub)); } catch (error) { next(error); } },
    remove: async (req, res, next) => { try { res.json(await service.remove(req.params.username, req.user.sub)); } catch (error) { next(error); } },
  };
}
