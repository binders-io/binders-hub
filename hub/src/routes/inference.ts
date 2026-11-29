import type { FastifyInstance, FastifyRequest } from 'fastify'
import { Refused } from '../hub.ts'
import type { Context } from './context.ts'

// Settings → Inference providers (inference/catalogue.ts): every provider of models the hub has and their models, as
// the asking person's Binder may use them; adding, changing and removing a provider and its models, for the hub's
// admins (hub-wide) and a Binder's owners and admins (that Binder's own).

export async function inferenceRoutes(app: FastifyInstance, context: Context) {
  const { spaces, sp, login, isAdmin, act, param, inference } = context
  const catalogue = () => {
    if (!inference) throw new Refused('This hub keeps no inference providers.')
    return inference
  }
  const who = (request: FastifyRequest) => {
    const me = login(request)
    const admin = isAdmin(me)
    const binder = request.space?.id
    return { admin, binder, manager: !!binder && spaces.mayManage(binder, me, admin) }
  }
  const limited = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }

  app.get('/api/inference', act(async (request) => catalogue().list({ admin: isAdmin(login(request)), binder: sp(request).id })))
  app.post('/api/inference/providers', limited, act(async (request) => ({ provider: await catalogue().add(login(request), (request.body ?? {}) as Record<string, unknown>, who(request)) })))
  app.patch('/api/inference/providers/:id', limited, act(async (request) => ({ provider: await catalogue().change(param(request, 'id'), (request.body ?? {}) as Record<string, unknown>, who(request)) })))
  app.delete('/api/inference/providers/:id', act(async (request) => {
    await catalogue().remove(param(request, 'id'), who(request))
    return { ok: true }
  }))
  app.post('/api/inference/providers/:id/refresh', limited, act(async (request) => ({ provider: await catalogue().refresh(param(request, 'id'), who(request)) })))
  app.post('/api/inference/providers/:id/share', act(async (request) => ({ provider: await catalogue().share(param(request, 'id'), who(request)) })))
  app.post('/api/inference/providers/:id/models', limited, act(async (request) => ({ model: await catalogue().addModel(param(request, 'id'), (request.body ?? {}) as Record<string, unknown>, who(request)) })))
  app.delete('/api/inference/providers/:id/models/:name', act(async (request) => {
    await catalogue().removeModel(param(request, 'id'), decodeURIComponent(param(request, 'name')), who(request))
    return { ok: true }
  }))
}
