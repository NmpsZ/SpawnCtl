import Dockerode from 'dockerode';
import type { DockerOptions } from 'dockerode';

import { env } from '../../config/env.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const APP_LABEL = 'SpawnCtl';

/**
 * Security defaults applied to all managed containers.
 * - CapDrop: remove dangerous capabilities that game servers never need
 * - SecurityOpt: prevent processes inside container from gaining new privileges
 */
export const CONTAINER_SECURITY_CAPS = {
  CapDrop: ['AUDIT_WRITE', 'MKNOD', 'NET_RAW', 'SETFCAP', 'SETPCAP', 'SYS_CHROOT'],
  SecurityOpt: ['no-new-privileges:true'],
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type StartMinecraftInput = {
  eula: 'TRUE';
  image: string;
  memory: string;
  version?: string;
  gameMode?: string;
  difficulty?: string;
  seed?: string | null;
  serverId: string;
  userId: string;
};

export type StartTerrariaInput = {
  serverId: string;
  userId: string;
  name: string;
  memory: string;
  version?: string;
  difficulty?: string;
  seed?: string | null;
};

export type RuntimeInfo = {
  containerId: string;
  hostPort: number | null;
};

// ---------------------------------------------------------------------------
// Helper Functions
// ---------------------------------------------------------------------------

export function withTimeout<T>(promise: Promise<T>, ms: number, errorMessage = 'Docker operation timed out'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(errorMessage));
    }, ms);

    promise
      .then((res) => {
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

/** Parse memory strings like "2G", "512M" into bytes. */
export function parseMemoryBytes(memory: string): number {
  const match = memory.match(/^(\d+(?:\.\d+)?)\s*([GMK])?$/i);
  if (!match) return 512 * 1024 * 1024; // Default 512MB
  const value = parseFloat(match[1]!);
  const unit = (match[2] ?? 'M').toUpperCase();
  switch (unit) {
    case 'G': return Math.floor(value * 1024 * 1024 * 1024);
    case 'M': return Math.floor(value * 1024 * 1024);
    case 'K': return Math.floor(value * 1024);
    default: return Math.floor(value * 1024 * 1024);
  }
}

function parseDockerHost(host: string): DockerOptions {
  if (host.startsWith('unix://')) {
    return { socketPath: host.replace('unix://', '') };
  }

  if (host.startsWith('npipe://')) {
    return { socketPath: host.replace('npipe://', '//') };
  }

  const url = new URL(host);
  const protocol = url.protocol === 'tcp:' ? 'http' : url.protocol.replace(':', '');

  return {
    host: url.hostname,
    port: Number(url.port),
    protocol: protocol as DockerOptions['protocol'],
  };
}

export function dockerOptions(): DockerOptions {
  if (env.DOCKER_HOST) {
    return parseDockerHost(env.DOCKER_HOST);
  }

  if (env.DOCKER_SOCKET_PATH) {
    return { socketPath: env.DOCKER_SOCKET_PATH };
  }

  if (process.platform === 'win32') {
    return { socketPath: '//./pipe/docker_engine' };
  }

  return { socketPath: '/var/run/docker.sock' };
}

export function containerName(serverId: string, game: 'minecraft' | 'terraria' = 'minecraft') {
  return `SpawnCtl-${game}-${serverId}`;
}

export function volumeName(serverId: string, game: 'minecraft' | 'terraria' = 'minecraft') {
  return `SpawnCtl-${game}-${serverId}-data`;
}

export function getHostPort(container: Dockerode.ContainerInspectInfo, port = '25565/tcp') {
  const mapping = container.NetworkSettings.Ports?.[port]?.[0]?.HostPort;
  return mapping ? Number(mapping) : null;
}

export function isManagedContainer(container: Dockerode.ContainerInspectInfo, expectedServerId: string) {
  const labels = container.Config.Labels ?? {};

  const isAppMatch =
    labels['com.SpawnCtl.app'] === APP_LABEL ||
    labels['com.deployquest.app'] === 'DeployQuest';

  const isServerMatch =
    labels['com.SpawnCtl.serverId'] === expectedServerId ||
    labels['com.deployquest.serverId'] === expectedServerId;

  return isAppMatch && isServerMatch;
}

export async function followPullStream(docker: Dockerode, stream: NodeJS.ReadableStream) {
  await new Promise<void>((resolve, reject) => {
    docker.modem.followProgress(stream, (error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

// ---------------------------------------------------------------------------
// Shared Docker instance
// ---------------------------------------------------------------------------

export const docker = new Dockerode(dockerOptions());
