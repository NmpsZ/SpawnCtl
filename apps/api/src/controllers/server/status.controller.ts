import type { FastifyReply, FastifyRequest } from 'fastify';

import { dockerService } from '../../services/docker.service.js';
import { resourceService } from '../../services/resource.service.js';
import { redisConnection } from '../../services/shutdown.job.js';
import {
  getOwnedServer,
  mapServer,
  type ServerIdParams,
} from './server.helpers.js';

// ---------------------------------------------------------------------------
// Get Server Status
// ---------------------------------------------------------------------------

export async function getServerStatus(req: FastifyRequest, reply: FastifyReply) {
  const userId = req.authUser.id;
  const { id } = req.params as ServerIdParams;
  const server = await getOwnedServer(id, userId);

  const runtime = server.container_id
    ? await dockerService.inspectManagedContainer(server.container_id, server.id)
    : { containerState: null, hostPort: null };

  const stats = server.container_id && (server.status === 'running' || server.status === 'ready')
    ? await resourceService.getContainerStats(server.container_id)
    : null;

  let idleTimeRemaining: number | null = null;
  if (server.status === 'running' || server.status === 'ready') {
    const strikeKey = `idle_strike:${server.id}`;
    const strikesStr = await redisConnection.get(strikeKey);
    if (strikesStr !== null) {
      // Strike key exists → server has been detected as idle at least once
      const strikes = parseInt(strikesStr, 10);
      idleTimeRemaining = Math.max(0, (2 - strikes) * 5);
    }
  }

  reply.send({
    server: mapServer(server),
    runtime,
    stats,
    idleTimeRemaining,
  });
}
