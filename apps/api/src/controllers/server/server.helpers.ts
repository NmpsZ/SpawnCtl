import type { ServerStatus } from '@deployquest/shared';

import { HttpError } from '../../lib/http-error.js';
import { supabaseAdmin } from '../../lib/supabase.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ServerRow = {
  id: string;
  user_id: string;
  name: string;
  game: 'minecraft' | 'terraria';
  status: ServerStatus;
  version: string;
  memory: string;
  game_mode: string;
  difficulty: string;
  seed: string | null;
  container_id: string | null;
  tunnel_ip: string | null;
  tunnel_port: number | null;
  created_at: string;
  updated_at: string;
};

export type ServerIdParams = {
  id: string;
};

export const activeStatuses: ServerStatus[] = ['starting', 'running', 'stopping'];

// ---------------------------------------------------------------------------
// Helper Functions
// ---------------------------------------------------------------------------

export function mapServer(row: ServerRow) {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    game: row.game,
    status: row.status,
    version: row.version,
    memory: row.memory,
    gameMode: row.game_mode,
    difficulty: row.difficulty,
    seed: row.seed,
    containerId: row.container_id,
    tunnelIp: row.tunnel_ip,
    tunnelPort: row.tunnel_port,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function getOwnedServer(serverId: string, userId: string) {
  const { data, error } = await supabaseAdmin
    .from('servers')
    .select('*')
    .eq('id', serverId)
    .eq('user_id', userId)
    .maybeSingle<ServerRow>();

  if (error) {
    throw new HttpError(500, 'database_error', error.message);
  }

  if (!data) {
    throw new HttpError(404, 'server_not_found', 'Server was not found for this user.');
  }

  return data;
}
