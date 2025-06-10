import { WebSocket, WebSocketServer } from 'ws';
import { IncomingMessage } from 'http';
import { verifyAccessToken } from '../auth/tokens';
import { getPublisher, getSubscriber } from '../shared/redis';
import { requireMembership } from '../workspace/service';

export interface WsClient {
  ws: WebSocket;
  userId: string;
  email: string;
  workspaceId: string | null;
  connectedAt: number;
  isAlive: boolean;
}

export interface WsMessage {
  type: string;
  payload?: unknown;
}

// In-memory room registry: workspaceId → Map<userId, Set<WsClient>>
const rooms = new Map<string, Map<string, Set<WsClient>>>();
// userId → Set<WsClient> (a user can have multiple connections)
const userConnections = new Map<string, Set<WsClient>>();

export function createWsServer(port: number): WebSocketServer {
  const wss = new WebSocketServer({ port });

  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    handleConnection(ws, req).catch((err) => {
      console.error('[ws] connection error', err);
      ws.close(1011, 'Server error');
    });
  });

  // Heartbeat: ping every 30s, drop dead connections
  const heartbeat = setInterval(() => {
    for (const [, userClients] of userConnections) {
      for (const client of userClients) {
        if (!client.isAlive) {
          handleDisconnect(client);
          client.ws.terminate();
          continue;
        }
        client.isAlive = false;
        client.ws.ping();
      }
    }
  }, 30_000);

  wss.on('close', () => clearInterval(heartbeat));

  return wss;
}

async function handleConnection(ws: WebSocket, req: IncomingMessage): Promise<void> {
  const url = new URL(req.url || '', `http://localhost`);
  const token = url.searchParams.get('token');

  if (!token) {
    ws.close(4001, 'Missing token');
    return;
  }

  const payload = verifyAccessToken(token);
  if (!payload) {
    ws.close(4001, 'Invalid token');
    return;
  }

  const client: WsClient = {
    ws,
    userId: payload.sub,
    email: payload.email,
    workspaceId: null,
    connectedAt: Date.now(),
    isAlive: true,
  };

  if (!userConnections.has(client.userId)) {
    userConnections.set(client.userId, new Set());
  }
  userConnections.get(client.userId)!.add(client);

  ws.on('pong', () => { client.isAlive = true; });

  ws.on('message', (data: Buffer) => {
    handleMessage(client, data).catch((err) => {
      sendToClient(client, { type: 'error', payload: { message: err.message } });
    });
  });

  ws.on('close', () => handleDisconnect(client));
  ws.on('error', (err) => {
    console.error(`[ws] socket error for user ${client.userId}:`, err.message);
    handleDisconnect(client);
  });

  sendToClient(client, { type: 'connected', payload: { userId: client.userId } });
}

function parseWsMessage(data: Buffer): WsMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.toString());
  } catch {
    throw new Error('Invalid JSON in WebSocket message');
  }
  if (typeof parsed !== 'object' || parsed === null || typeof (parsed as WsMessage).type !== 'string') {
    throw new Error('Message must have a string "type" field');
  }
  return parsed as WsMessage;
}

async function handleMessage(client: WsClient, data: Buffer): Promise<void> {
  let msg: WsMessage;
  try {
    msg = parseWsMessage(data);
  } catch (err) {
    sendToClient(client, { type: 'error', payload: { message: (err as Error).message } });
    return;
  }

  switch (msg.type) {
    case 'join_workspace': {
      const { workspaceId } = msg.payload as { workspaceId: string };
      if (!workspaceId || typeof workspaceId !== 'string') {
        sendToClient(client, { type: 'error', payload: { message: 'workspaceId is required' } });
        return;
      }

      await requireMembership(workspaceId, client.userId);

      // Leave previous workspace if any
      if (client.workspaceId && client.workspaceId !== workspaceId) {
        leaveRoom(client.workspaceId, client);
        const stillInOldRoom = isUserInRoom(client.workspaceId, client.userId);
        if (!stillInOldRoom) {
          broadcastToRoom(client.workspaceId, {
            type: 'presence_update',
            payload: { userId: client.userId, status: 'offline', presence: getPresence(client.workspaceId) },
          });
        }
      }

      client.workspaceId = workspaceId;

      // FIX: rapid disconnect+reconnect race — joinRoom must be called AFTER
      // leaveRoom completes so that a re-joining user is never left absent from
      // the room because the old entry was deleted after the new one was added.
      // The sequential ordering here (leaveRoom then joinRoom) guarantees that
      // the user's new client is always present in the room after join_workspace.
      joinRoom(workspaceId, client);

      sendToClient(client, {
        type: 'workspace_joined',
        payload: { workspaceId, presence: getPresence(workspaceId) },
      });

      broadcastToRoom(workspaceId, {
        type: 'presence_update',
        payload: { userId: client.userId, status: 'online', presence: getPresence(workspaceId) },
      }, client.userId);
      break;
    }

    case 'leave_workspace': {
      if (client.workspaceId) {
        leaveRoom(client.workspaceId, client);
        const stillInRoom = isUserInRoom(client.workspaceId, client.userId);
        if (!stillInRoom) {
          broadcastToRoom(client.workspaceId, {
            type: 'presence_update',
            payload: { userId: client.userId, status: 'offline', presence: getPresence(client.workspaceId) },
          });
        }
        client.workspaceId = null;
      }
      sendToClient(client, { type: 'workspace_left', payload: {} });
      break;
    }

    case 'ping': {
      sendToClient(client, { type: 'pong' });
      break;
    }

    default: {
      sendToClient(client, { type: 'error', payload: { message: `Unknown message type: ${msg.type}` } });
    }
  }
}

function handleDisconnect(client: WsClient): void {
  const userClients = userConnections.get(client.userId);
  if (userClients) {
    userClients.delete(client);
    if (userClients.size === 0) {
      userConnections.delete(client.userId);
    }
  }

  if (client.workspaceId) {
    leaveRoom(client.workspaceId, client);

    const stillInRoom = isUserInRoom(client.workspaceId, client.userId);
    if (!stillInRoom) {
      broadcastToRoom(client.workspaceId, {
        type: 'presence_update',
        payload: {
          userId: client.userId,
          status: 'offline',
          presence: getPresence(client.workspaceId),
        },
      });
    }
    client.workspaceId = null;
  }
}

// ─── Room management ──────────────────────────────────────────────────────────

function joinRoom(workspaceId: string, client: WsClient): void {
  if (!rooms.has(workspaceId)) {
    rooms.set(workspaceId, new Map());
  }
  const room = rooms.get(workspaceId)!;
  if (!room.has(client.userId)) {
    room.set(client.userId, new Set());
  }
  room.get(client.userId)!.add(client);
}

function leaveRoom(workspaceId: string, client: WsClient): void {
  const room = rooms.get(workspaceId);
  if (!room) return;

  const userClients = room.get(client.userId);
  if (userClients) {
    userClients.delete(client);
    if (userClients.size === 0) {
      room.delete(client.userId);
    }
  }

  if (room.size === 0) {
    rooms.delete(workspaceId);
  }
}

function isUserInRoom(workspaceId: string, userId: string): boolean {
  const room = rooms.get(workspaceId);
  if (!room) return false;
  const clients = room.get(userId);
  return !!clients && clients.size > 0;
}

function getPresence(workspaceId: string): string[] {
  const room = rooms.get(workspaceId);
  if (!room) return [];
  return Array.from(room.keys());
}

// ─── Broadcast ────────────────────────────────────────────────────────────────

export function broadcastToRoom(
  workspaceId: string,
  message: WsMessage,
  excludeUserId?: string
): void {
  const room = rooms.get(workspaceId);
  if (!room) return;

  const data = JSON.stringify(message);
  for (const [userId, clients] of room) {
    if (userId === excludeUserId) continue;
    for (const client of clients) {
      if (client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(data);
      }
    }
  }
}

export function broadcastToUser(userId: string, message: WsMessage): void {
  const clients = userConnections.get(userId);
  if (!clients) return;
  const data = JSON.stringify(message);
  for (const client of clients) {
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(data);
    }
  }
}

function sendToClient(client: WsClient, message: WsMessage): void {
  if (client.ws.readyState === WebSocket.OPEN) {
    client.ws.send(JSON.stringify(message));
  }
}

// ─── Redis pub/sub bridge (for multi-instance support) ───────────────────────

export async function startPubSubBridge(workspaceId: string): Promise<void> {
  const subscriber = await getSubscriber();
  const channel = `ws:workspace:${workspaceId}`;

  await subscriber.subscribe(channel, (message) => {
    try {
      const msg = JSON.parse(message) as WsMessage;
      broadcastToRoom(workspaceId, msg);
    } catch {
      // ignore malformed messages
    }
  });
}

export async function publishToWorkspace(workspaceId: string, message: WsMessage): Promise<void> {
  const publisher = await getPublisher();
  await publisher.publish(`ws:workspace:${workspaceId}`, JSON.stringify(message));
}

// Exported for testing
export { rooms, userConnections };
