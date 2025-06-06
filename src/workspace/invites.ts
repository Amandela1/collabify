import crypto from 'crypto';
import { pool } from '../shared/db';
import { requireRole } from './service';
import { NotFoundError, ConflictError, ValidationError, ForbiddenError } from '../shared/errors';

const INVITE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export interface WorkspaceInvite {
  id: string;
  workspace_id: string;
  invited_by: string;
  email: string;
  role: string;
  expires_at: Date;
  accepted_at: Date | null;
  created_at: Date;
}

export async function createInvite(
  workspaceId: string,
  requesterId: string,
  email: string,
  role: 'admin' | 'member' | 'viewer'
): Promise<{ invite: WorkspaceInvite; token: string }> {
  await requireRole(workspaceId, requesterId, ['owner', 'admin']);
  if (!email || !email.includes('@')) throw new ValidationError('Invalid email address');

  // Check not already a member
  const memberCheck = await pool.query(
    `SELECT u.id FROM users u
     JOIN workspace_members wm ON wm.user_id = u.id
     WHERE wm.workspace_id = $1 AND LOWER(u.email) = LOWER($2)`,
    [workspaceId, email]
  );
  if (memberCheck.rows.length > 0) {
    throw new ConflictError('User is already a member of this workspace');
  }

  // Revoke any existing pending invite for this email+workspace
  await pool.query(
    `DELETE FROM workspace_invites WHERE workspace_id = $1 AND email = LOWER($2) AND accepted_at IS NULL`,
    [workspaceId, email]
  );

  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const expiresAt = new Date(Date.now() + INVITE_EXPIRY_MS);

  const result = await pool.query(
    `INSERT INTO workspace_invites (workspace_id, invited_by, email, role, token_hash, expires_at)
     VALUES ($1, $2, LOWER($3), $4, $5, $6)
     RETURNING *`,
    [workspaceId, requesterId, email, role, tokenHash, expiresAt]
  );

  return { invite: result.rows[0] as WorkspaceInvite, token: rawToken };
}

export async function acceptInvite(
  rawToken: string,
  userId: string
): Promise<void> {
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

  const result = await pool.query(
    `SELECT * FROM workspace_invites WHERE token_hash = $1`,
    [tokenHash]
  );

  if (result.rows.length === 0) throw new NotFoundError('Invite');
  const invite = result.rows[0] as WorkspaceInvite;

  if (invite.accepted_at) throw new ConflictError('Invite has already been accepted');
  if (new Date(invite.expires_at) < new Date()) {
    throw new ValidationError('Invite has expired');
  }

  // Verify user email matches invite
  const userResult = await pool.query('SELECT email FROM users WHERE id = $1', [userId]);
  if (userResult.rows.length === 0) throw new NotFoundError('User', userId);
  if (userResult.rows[0].email.toLowerCase() !== invite.email.toLowerCase()) {
    throw new ForbiddenError('This invite was sent to a different email address');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Check if already a member
    const existing = await client.query(
      'SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
      [invite.workspace_id, userId]
    );
    if (existing.rows.length === 0) {
      await client.query(
        `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)`,
        [invite.workspace_id, userId, invite.role]
      );
    }

    await client.query(
      `UPDATE workspace_invites SET accepted_at = NOW() WHERE id = $1`,
      [invite.id]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function listInvites(
  workspaceId: string,
  requesterId: string
): Promise<WorkspaceInvite[]> {
  await requireRole(workspaceId, requesterId, ['owner', 'admin']);
  const result = await pool.query(
    `SELECT id, workspace_id, invited_by, email, role, expires_at, accepted_at, created_at
     FROM workspace_invites
     WHERE workspace_id = $1
     ORDER BY created_at DESC`,
    [workspaceId]
  );
  return result.rows as WorkspaceInvite[];
}

export async function revokeInvite(
  inviteId: string,
  workspaceId: string,
  requesterId: string
): Promise<void> {
  await requireRole(workspaceId, requesterId, ['owner', 'admin']);
  const result = await pool.query(
    `DELETE FROM workspace_invites WHERE id = $1 AND workspace_id = $2 AND accepted_at IS NULL RETURNING id`,
    [inviteId, workspaceId]
  );
  if (result.rows.length === 0) throw new NotFoundError('Invite', inviteId);
}
