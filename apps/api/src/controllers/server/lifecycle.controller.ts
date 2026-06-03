import type { FastifyReply, FastifyRequest } from 'fastify';

import { HttpError } from '../../lib/http-error.js';
import { logger } from '../../lib/logger.js';
import { supabaseAdmin } from '../../lib/supabase.js';
import { dockerService } from '../../services/docker.service.js';
import { redisConnection } from '../../services/shutdown.job.js';
import {
  getOwnedServer,
  mapServer,
  type ServerIdParams,
  type ServerRow,
} from './server.helpers.js';

// ---------------------------------------------------------------------------
// Stop Server
// ---------------------------------------------------------------------------

export async function stopServer(req: FastifyRequest, reply: FastifyReply) {
  const userId = req.authUser.id;
  const { id } = req.params as ServerIdParams;
  const server = await getOwnedServer(id, userId);

  if (server.status === 'offline') {
    reply.send({ server: mapServer(server) });
    return;
  }

  // Clear strike key when stopping
  const strikeKey = `idle_strike:${server.id}`;
  await redisConnection.del(strikeKey).catch((err) => {
    logger.error({ err, serverId: server.id }, 'Failed to clear idle strike key on stop');
  });

  await supabaseAdmin
    .from('servers')
    .update({ status: 'stopping' })
    .eq('id', server.id)
    .eq('user_id', userId);

  try {
    if (server.container_id) {
      await dockerService.stopManagedContainer(server.container_id, server.id);
    }
  } catch (err) {
    logger.error({ err, serverId: server.id }, 'Docker container stop failed or timed out during stopServer flow');
  }

  const { data: updated, error } = await supabaseAdmin
    .from('servers')
    .update({ status: 'offline' })
    .eq('id', server.id)
    .eq('user_id', userId)
    .select('*')
    .single<ServerRow>();

  if (error) {
    throw new HttpError(500, 'database_error', error.message);
  }

  reply.send({ server: mapServer(updated) });
}

// ---------------------------------------------------------------------------
// Delete Server
// ---------------------------------------------------------------------------

export async function deleteServer(req: FastifyRequest, reply: FastifyReply) {
  const userId = req.authUser.id;
  const { id } = req.params as ServerIdParams;
  const server = await getOwnedServer(id, userId);

  // Clear strike key when deleting
  const strikeKey = `idle_strike:${server.id}`;
  await redisConnection.del(strikeKey).catch((err) => {
    logger.error({ err, serverId: server.id }, 'Failed to clear idle strike key on delete');
  });

  // Stop + remove container and volumes
  if (server.container_id) {
    try {
      await dockerService.deleteManagedContainer(server.container_id, server.id);
    } catch (err) {
      logger.error(
        { err, serverId: server.id },
        'Failed to cleanup containers during server deletion',
      );
    }
  }

  // Delete the server record from the database
  const { error } = await supabaseAdmin
    .from('servers')
    .delete()
    .eq('id', server.id)
    .eq('user_id', userId);

  if (error) {
    throw new HttpError(500, 'database_error', error.message);
  }

  reply.code(204).send();
}

// ---------------------------------------------------------------------------
// Send Command
// ---------------------------------------------------------------------------

export async function sendCommand(req: FastifyRequest, reply: FastifyReply) {
  const userId = req.authUser.id;
  const { id } = req.params as ServerIdParams;
  const { command } = req.body as { command: string };

  const server = await getOwnedServer(id, userId);

  if ((server.status !== 'running' && server.status !== 'ready') || !server.container_id) {
    throw new HttpError(400, 'server_not_running', 'Server is not running or has no container.');
  }

  await dockerService.sendCommand(server.container_id, server.id, command);

  reply.send({ success: true });
}
