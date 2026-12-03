import type { Server } from 'node:http'
import { fromNodeHeaders } from 'better-auth/node'
import { createMergeableStore } from 'tinybase'
import { createWsServer } from 'tinybase/synchronizers/synchronizer-ws-server'
import { WebSocketServer } from 'ws'

import { auth } from '#/auth/auth.ts'
import { env } from '#/config/env.ts'
import { logger } from '#/config/logger.ts'

import { trackConnection } from './connections.ts'
import { createHabitDataPersister } from './habit-data-persister.ts'

const MAX_PAYLOAD_BYTES = 5 * 1024 * 1024
const GOING_AWAY = 1001

const WRITABLE_CELL_IDS: Record<string, ReadonlySet<string>> = {
  habits: new Set(['name', 'notes', 'color', 'schedule', 'createdAt', 'updatedAt']),
  entries: new Set(['habitId', 'day', 'status', 'createdAt', 'updatedAt']),
}

/** Returns the User Id of a `sync/<userId>` path, or `undefined` for any other path. */
const getPathUserId = (pathId: string) => /^sync\/([\w-]+)$/.exec(pathId)?.[1]

const getRequestPathId = (url = '') => new URL(url, 'http://localhost').pathname.slice(1)

export const createSyncServer = (httpServer: Server) => {
  const webSocketServer = new WebSocketServer({
    server: httpServer,
    maxPayload: MAX_PAYLOAD_BYTES,
  })

  webSocketServer.on('connection', (webSocket, request) => {
    const userId = getPathUserId(getRequestPathId(request.url))
    if (userId) trackConnection(userId, webSocket)
  })

  const wsServer = createWsServer(webSocketServer, {
    authorize: async (pathId, request) => {
      const userId = getPathUserId(pathId)
      const origin = request.headers.origin
      if (!userId || !origin || !env.CORS_ORIGINS.includes(origin)) return undefined

      const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) })
      return session?.user.id === userId ? { context: { userId } } : undefined
    },

    canWriteCell: (_pathId, tableId, _rowId, cellId) =>
      WRITABLE_CELL_IDS[tableId]?.has(cellId) ?? false,

    canWriteValue: () => false,

    createPersisterForPath: (pathId) => {
      const userId = getPathUserId(pathId)
      return userId ? createHabitDataPersister(createMergeableStore(), userId) : undefined
    },

    onIgnoredError: (error) => logger.warn({ error }, 'Sync error ignored'),
  })

  wsServer.addClientIdsListener(null, (_wsServer, pathId, clientId, addedOrRemoved) => {
    logger.info(
      { pathId, clientId },
      addedOrRemoved === 1 ? 'Sync client joined' : 'Sync client left',
    )
  })

  const destroy = async () => {
    for (const webSocket of webSocketServer.clients)
      webSocket.close(GOING_AWAY, 'Server shutting down')
    await wsServer.destroy()
  }

  return { destroy }
}
