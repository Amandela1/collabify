import { pool } from '../shared/db';
import { NotFoundError } from '../shared/errors';

export type NotificationChannel = 'in_app' | 'email';

export interface NotificationPreference {
  user_id: string;
  workspace_id: string;
  event_type: string;
  channel: NotificationChannel;
  enabled: boolean;
}

export interface Notification {
  id: string;
  user_id: string;
  workspace_id: string;
  event_type: string;
  title: string;
  body: string;
  read_at: Date | null;
  created_at: Date;
}

// ─── Preferences ──────────────────────────────────────────────────────────────

export async function setPreference(
  userId: string,
  workspaceId: string,
  eventType: string,
  channel: NotificationChannel,
  enabled: boolean
): Promise<void> {
  await pool.query(
    `INSERT INTO notification_preferences (user_id, workspace_id, event_type, channel, enabled)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, workspace_id, event_type, channel)
     DO UPDATE SET enabled = $5`,
    [userId, workspaceId, eventType, channel, enabled]
  );
}

export async function getPreferences(
  userId: string,
  workspaceId: string
): Promise<NotificationPreference[]> {
  const result = await pool.query(
    `SELECT * FROM notification_preferences WHERE user_id = $1 AND workspace_id = $2`,
    [userId, workspaceId]
  );
  return result.rows as NotificationPreference[];
}

export async function isChannelEnabled(
  userId: string,
  workspaceId: string,
  eventType: string,
  channel: NotificationChannel
): Promise<boolean> {
  const result = await pool.query(
    `SELECT enabled FROM notification_preferences
     WHERE user_id = $1 AND workspace_id = $2 AND event_type = $3 AND channel = $4`,
    [userId, workspaceId, eventType, channel]
  );
  // Default: enabled if no preference set
  if (result.rows.length === 0) return true;
  return result.rows[0].enabled as boolean;
}

// ─── Dispatch ─────────────────────────────────────────────────────────────────

export async function dispatchNotification(params: {
  recipientIds: string[];
  workspaceId: string;
  eventType: string;
  title: string;
  body: string;
  channel?: NotificationChannel;
}): Promise<void> {
  const { recipientIds, workspaceId, eventType, title, body, channel = 'in_app' } = params;

  const eligible: string[] = [];
  for (const userId of recipientIds) {
    const enabled = await isChannelEnabled(userId, workspaceId, eventType, channel);
    if (enabled) {
      eligible.push(userId);
    }
  }

  if (eligible.length === 0) return;

  // Batch insert
  const values = eligible.map((_, i) => `($${i * 5 + 1}, $${i * 5 + 2}, $${i * 5 + 3}, $${i * 5 + 4}, $${i * 5 + 5})`).join(', ');
  const params2: unknown[] = eligible.flatMap((userId) => [userId, workspaceId, eventType, title, body]);

  await pool.query(
    `INSERT INTO notifications (user_id, workspace_id, event_type, title, body) VALUES ${values}`,
    params2
  );
}

// ─── Reading ──────────────────────────────────────────────────────────────────

export async function listNotifications(
  userId: string,
  workspaceId: string,
  options: { unreadOnly?: boolean; limit?: number } = {}
): Promise<Notification[]> {
  const limit = Math.min(options.limit || 50, 100);
  const unreadOnly = options.unreadOnly || false;

  const result = await pool.query(
    `SELECT * FROM notifications
     WHERE user_id = $1 AND workspace_id = $2
     ${unreadOnly ? 'AND read_at IS NULL' : ''}
     ORDER BY created_at DESC
     LIMIT $3`,
    [userId, workspaceId, limit]
  );
  return result.rows as Notification[];
}

export async function markRead(
  notificationId: string,
  userId: string
): Promise<void> {
  const result = await pool.query(
    `UPDATE notifications SET read_at = NOW()
     WHERE id = $1 AND user_id = $2 AND read_at IS NULL
     RETURNING id`,
    [notificationId, userId]
  );
  if (result.rows.length === 0) throw new NotFoundError('Notification', notificationId);
}

export async function markAllRead(userId: string, workspaceId: string): Promise<number> {
  const result = await pool.query(
    `UPDATE notifications SET read_at = NOW()
     WHERE user_id = $1 AND workspace_id = $2 AND read_at IS NULL`,
    [userId, workspaceId]
  );
  return result.rowCount ?? 0;
}

// ─── Digest ───────────────────────────────────────────────────────────────────

export async function buildDigest(
  userId: string,
  workspaceId: string,
  sinceMs: number
): Promise<{ eventType: string; count: number }[]> {
  const since = new Date(Date.now() - sinceMs);

  // Only include event types the user has email digest enabled for
  const result = await pool.query(
    `SELECT n.event_type, COUNT(*) as count
     FROM notifications n
     LEFT JOIN notification_preferences np
       ON np.user_id = n.user_id
       AND np.workspace_id = n.workspace_id
       AND np.event_type = n.event_type
       AND np.channel = 'email'
     WHERE n.user_id = $1
       AND n.workspace_id = $2
       AND n.created_at >= $3
       AND (np.enabled IS NULL OR np.enabled = true)
     GROUP BY n.event_type
     ORDER BY count DESC`,
    [userId, workspaceId, since]
  );

  return result.rows.map((r) => ({
    eventType: r.event_type as string,
    count: parseInt(r.count, 10),
  }));
}

// list: supports unreadOnly flag for notification badge counts

// digest: aggregates event counts for email digest batching

// fix: i * 5 + offset was wrong for recipient index > 1

/** @param sinceMs look-back window in ms; e.g. 86_400_000 for 24h email digest */

// BUG: LEFT JOIN treats NULL preference row as enabled=true correctly,
// but explicit enabled=false rows are filtered out incorrectly when
// the WHERE clause is (np.enabled IS NULL OR np.enabled = true).

// fix: empty array produced malformed 'INSERT INTO ... VALUES' with no rows
