import { call } from './api'
import { HubCopy } from './hubCopy'
import type { SpaceView } from './model'

// The binders as the hub lists them (GET /api/spaces), for the settings and Delivery. Every section of the settings asked
// for the list on its own as it mounted: two or three of the same request on opening them, and a change made in one
// section reached only that section's copy. The store keeps one list for the visit (hubCopy.ts); a screen that mounts
// shows it at once and asks again, one request for everyone, and whoever changes a binder hands the hub's answer to all.

export interface SpacesView {
  spaces: SpaceView[]
  mayCreate: boolean
}

export const spacesCopy = () => new HubCopy<SpacesView>(async () => {
  const found = await call<SpacesView>('GET', '/api/spaces')
  return Array.isArray(found?.spaces) ? found : undefined
})
