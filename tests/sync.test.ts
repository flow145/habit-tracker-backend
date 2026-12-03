import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { toNodeHandler } from 'better-auth/node'
import request from 'supertest'
import { createMergeableStore, type MergeableStore } from 'tinybase'
import {
  createWsSynchronizer,
  type WsSynchronizer,
} from 'tinybase/synchronizers/synchronizer-ws-client'
import { WebSocket } from 'ws'

import { createApp } from '#/app.ts'
import { env } from '#/config/env.ts'
import { db } from '#/db/connection.ts'
import { createHabitDataPersister } from '#/sync/habit-data-persister.ts'
import { createSyncServer } from '#/sync/sync-server.ts'

import { authTest, testAuth } from './utils.ts'

const ALLOWED_ORIGIN = env.CORS_ORIGINS[0] as string
const POLICY_VIOLATION = 1008

type Headers = Record<string, string>
type SyncUser = { userId: string; headers: { cookie: string; origin: string } }

const app = createApp(toNodeHandler(testAuth))

let server: Server
let syncServer: ReturnType<typeof createSyncServer>
let baseUrl: string
let userIds: Set<string>
let synchronizers: WsSynchronizer<WebSocket>[]

const createSyncUser = async (): Promise<SyncUser> => {
  const user = await authTest.saveUser(
    authTest.createUser({ email: `sync-${randomUUID()}@example.com` }),
  )
  userIds.add(user.id)

  const cookie = (await authTest.getAuthHeaders({ userId: user.id })).get('cookie')

  if (!cookie) {
    throw new Error(`Better Auth did not create a session cookie for ${user.id}`)
  }

  return { userId: user.id, headers: { cookie, origin: ALLOWED_ORIGIN } }
}

const openWebSocket = (pathId: string, headers: Headers) =>
  new WebSocket(`${baseUrl}/${pathId}`, { headers })

const waitForClose = async (webSocket: WebSocket) => {
  const [code, reason] = (await once(webSocket, 'close')) as [number, Buffer]
  return { code, reason: reason.toString() }
}

const connectDevice = async ({ userId, headers }: SyncUser, store = createMergeableStore()) => {
  const synchronizer = await createWsSynchronizer(store, openWebSocket(`sync/${userId}`, headers))
  synchronizers.push(synchronizer)
  await synchronizer.startSync()
  return { store, synchronizer }
}

const getStoredHabitData = async (userId: string) => {
  const { rows } = await db.query<{ data: unknown }>(
    'SELECT data FROM habit_data WHERE user_id = $1',
    [userId],
  )
  return rows[0]?.data
}

// The server saves an empty row as soon as a User's path starts, so wait for the content itself.
const waitForStoredTables = (userId: string, tables: object) =>
  vi.waitFor(async () => {
    const store = createMergeableStore()
    await createHabitDataPersister(store, userId).load()
    expect(store.getTables()).toEqual(tables)
  })

describe('Sync server', () => {
  beforeAll(async () => {
    server = createServer(app)
    syncServer = createSyncServer(server)
    server.listen(0)
    await once(server, 'listening')
    baseUrl = `ws://localhost:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await syncServer.destroy()
    await new Promise((resolve) => server.close(resolve))
  })

  beforeEach(() => {
    userIds = new Set()
    synchronizers = []
  })

  afterEach(async () => {
    await Promise.all(synchronizers.map((synchronizer) => synchronizer.destroy()))
    await Promise.all([...userIds].map((userId) => authTest.deleteUser(userId)))
  })

  describe('authorization', () => {
    it('refuses a WebSocket without a session', async () => {
      const { userId } = await createSyncUser()
      const webSocket = openWebSocket(`sync/${userId}`, { origin: ALLOWED_ORIGIN })

      expect((await waitForClose(webSocket)).code).toBe(POLICY_VIOLATION)
    })

    it("refuses a User's session on another User's path", async () => {
      const user = await createSyncUser()
      const otherUser = await createSyncUser()
      const webSocket = openWebSocket(`sync/${otherUser.userId}`, user.headers)

      expect((await waitForClose(webSocket)).code).toBe(POLICY_VIOLATION)
    })

    it('refuses a WebSocket from an origin that is not allowed', async () => {
      const { userId, headers } = await createSyncUser()
      const webSocket = openWebSocket(`sync/${userId}`, {
        ...headers,
        origin: 'http://evil.example',
      })

      expect((await waitForClose(webSocket)).code).toBe(POLICY_VIOLATION)
    })

    it('refuses a WebSocket without an origin', async () => {
      const { userId, headers } = await createSyncUser()
      const webSocket = openWebSocket(`sync/${userId}`, { cookie: headers.cookie })

      expect((await waitForClose(webSocket)).code).toBe(POLICY_VIOLATION)
    })

    it.each([
      ['a path without the sync prefix', (userId: string) => userId],
      ['a nested path', (userId: string) => `sync/${userId}/habits`],
    ])('refuses %s', async (_name, getPathId) => {
      const { userId, headers } = await createSyncUser()
      const webSocket = openWebSocket(getPathId(userId), headers)

      expect((await waitForClose(webSocket)).code).toBe(POLICY_VIOLATION)
    })

    it("syncs a User's data between their own devices", async () => {
      const user = await createSyncUser()
      const laptop = await connectDevice(user)
      const phone = await connectDevice(user)

      laptop.store.setRow('habits', 'h1', { name: 'Read' })

      await vi.waitFor(() =>
        expect(phone.store.getTables()).toEqual({ habits: { h1: { name: 'Read' } } }),
      )
    })
  })

  describe('write permissions', () => {
    it('drops Cells and Values outside the habit schema and reverts them on the client', async () => {
      const user = await createSyncUser()
      const laptop = await connectDevice(user)
      const phone = await connectDevice(user)
      const allowedTables = { habits: { h1: { name: 'Read' } } }

      laptop.store
        .setCell('habits', 'h1', 'name', 'Read')
        .setCell('habits', 'h1', 'isAdmin', true)
        .setCell('secrets', 's1', 'value', 'x')
        .setValue('theme', 'dark')

      await vi.waitFor(() => expect(phone.store.getTables()).toEqual(allowedTables))
      expect(phone.store.getValues()).toEqual({})

      await vi.waitFor(() => {
        expect(laptop.store.getTables()).toEqual(allowedTables)
        expect(laptop.store.getValues()).toEqual({})
      })
    })
  })

  describe('persistence', () => {
    it("keeps a User's data after all their devices disconnect", async () => {
      const user = await createSyncUser()
      const laptop = await connectDevice(user)

      laptop.store.setRow('habits', 'h1', { name: 'Read' })
      await waitForStoredTables(user.userId, { habits: { h1: { name: 'Read' } } })
      await laptop.synchronizer.destroy()

      const phone = await connectDevice(user)

      await vi.waitFor(() =>
        expect(phone.store.getTables()).toEqual({ habits: { h1: { name: 'Read' } } }),
      )
    })

    it('keeps deleted Cells and Rows deleted after a reload', async () => {
      const { userId } = await createSyncUser()
      const store = createMergeableStore()
        .setRow('habits', 'h1', { name: 'Read', notes: 'Before bed' })
        .setRow('habits', 'h2', { name: 'Walk' })
      const staleContent = store.getMergeableContent()

      store.delCell('habits', 'h1', 'notes').delRow('habits', 'h2')
      await createHabitDataPersister(store, userId).save()

      const reloaded: MergeableStore = createMergeableStore()
      await createHabitDataPersister(reloaded, userId).load()
      // A device that missed the deletions syncs its older copy.
      reloaded.applyMergeableChanges(staleContent)

      expect(reloaded.getTables()).toEqual({ habits: { h1: { name: 'Read' } } })
    })
  })

  describe('User deletion', () => {
    it("closes the User's sync connections and deletes their data", async () => {
      const user = await createSyncUser()
      const otherUser = await createSyncUser()
      const laptop = await connectDevice(user)
      const otherLaptop = await connectDevice(otherUser)

      laptop.store.setRow('habits', 'h1', { name: 'Read' })
      await waitForStoredTables(user.userId, { habits: { h1: { name: 'Read' } } })

      const closed = waitForClose(laptop.synchronizer.getWebSocket())

      await request(app)
        .post('/api/auth/delete-user')
        .set('Cookie', user.headers.cookie)
        .send({})
        .expect(200)

      expect(await closed).toEqual({ code: POLICY_VIOLATION, reason: 'User deleted' })
      expect(otherLaptop.synchronizer.getWebSocket().readyState).toBe(WebSocket.OPEN)
      expect(await getStoredHabitData(user.userId)).toBeUndefined()
    })
  })
})
