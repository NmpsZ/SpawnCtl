import crypto from 'node:crypto';

import type { FastifyReply, FastifyRequest } from 'fastify';

import { HttpError } from '../../lib/http-error.js';
import { logger } from '../../lib/logger.js';
import { dockerService } from '../../services/docker.service.js';
import { redisConnection } from '../../services/shutdown.job.js';
import {
  getOwnedServer,
  type ServerIdParams,
} from './server.helpers.js';

// ---------------------------------------------------------------------------
// Generate Backup Ticket
// ---------------------------------------------------------------------------

export async function generateBackupTicket(req: FastifyRequest, reply: FastifyReply) {
  const userId = req.authUser.id;
  const { id } = req.params as ServerIdParams;

  const server = await getOwnedServer(id, userId);

  if (server.status !== 'offline') {
    throw new HttpError(
      409,
      'server_must_be_offline',
      'Please stop the server before downloading a backup.',
    );
  }

  // Create one-time use ticket (TTL 60 seconds)
  const ticket = crypto.randomUUID();
  await redisConnection.set(
    `backup_ticket:${ticket}`,
    JSON.stringify({ userId, serverId: server.id, game: server.game }),
    'EX',
    60,
  );

  reply.send({ ticket });
}

// ---------------------------------------------------------------------------
// Download Backup
// ---------------------------------------------------------------------------

export async function downloadBackup(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as ServerIdParams;
  const { ticket } = req.query as { ticket?: string };

  if (!ticket) {
    throw new HttpError(401, 'missing_ticket', 'Missing backup ticket.');
  }

  // Retrieve and immediately delete ticket (one-time use)
  const ticketKey = `backup_ticket:${ticket}`;
  const raw = await redisConnection.get(ticketKey);
  if (!raw) {
    throw new HttpError(401, 'invalid_ticket', 'Ticket expired or invalid.');
  }
  await redisConnection.del(ticketKey);

  const { userId, serverId, game } = JSON.parse(raw) as {
    userId: string;
    serverId: string;
    game: 'minecraft' | 'terraria';
  };

  // Verify ticket matches the URL param
  if (serverId !== id) {
    throw new HttpError(403, 'ticket_mismatch', 'Ticket does not match this server.');
  }

  // Re-verify ownership and offline status (guard against race conditions)
  const server = await getOwnedServer(serverId, userId);

  if (server.status !== 'offline') {
    throw new HttpError(
      409,
      'server_must_be_offline',
      'Please stop the server before downloading a backup.',
    );
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `backup-${game}-${serverId.slice(0, 8)}-${timestamp}.tar.gz`;

  let backupCleanup: (() => Promise<void>) | undefined;

  try {
    const backup = await dockerService.backupVolumeStream(serverId, game);
    backupCleanup = backup.cleanup;
    const backupStream = backup.stream as import('stream').Readable;

    reply.header('Content-Type', 'application/gzip');
    reply.header('Content-Disposition', `attachment; filename="${filename}"`);

    // Cleanup if client disconnects mid-download
    req.raw.on('close', () => {
      backupStream.destroy();
      backup.cleanup();
    });

    return reply.send(backupStream);
  } catch (err) {
    if (backupCleanup) await backupCleanup();

    if (err instanceof HttpError) throw err;
    logger.error({ err, serverId }, 'Failed to stream backup');
    throw new HttpError(500, 'backup_failed', 'Failed to create backup archive.');
  }
}
