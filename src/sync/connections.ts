import type { WebSocket } from 'ws'

const POLICY_VIOLATION = 1008

const connectionsByUserId = new Map<string, Set<WebSocket>>()

export const trackConnection = (userId: string, webSocket: WebSocket) => {
  const connections = connectionsByUserId.get(userId) ?? new Set()
  connections.add(webSocket)
  connectionsByUserId.set(userId, connections)

  webSocket.once('close', () => {
    connections.delete(webSocket)
    if (connections.size === 0 && connectionsByUserId.get(userId) === connections)
      connectionsByUserId.delete(userId)
  })
}

export const closeUserConnections = (userId: string) => {
  for (const webSocket of connectionsByUserId.get(userId) ?? []) {
    webSocket.close(POLICY_VIOLATION, 'User deleted')
  }
}
