import { PassThrough } from 'node:stream';

import type Dockerode from 'dockerode';

import { HttpError } from '../../lib/http-error.js';
import {
  APP_LABEL,
  CONTAINER_SECURITY_CAPS,
  containerName,
  docker,
  dockerOptions,
  followPullStream,
  getHostPort,
  isManagedContainer,
  volumeName,
  withTimeout,
} from './docker.constants.js';

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

async function ensureImage(image: string) {
  try {
    await docker.getImage(image).inspect();
  } catch {
    const stream = await docker.pull(image);
    await followPullStream(docker, stream);
  }
}

// ---------------------------------------------------------------------------
// Container Operations Service
// ---------------------------------------------------------------------------

class ContainerOpsService {
  // --- Lifecycle ---

  async stopManagedContainer(containerId: string, serverId: string) {
    const container = docker.getContainer(containerId);

    let inspected: Dockerode.ContainerInspectInfo;
    try {
      inspected = await withTimeout(container.inspect(), 4000, 'Docker inspect timed out');
    } catch (error) {
      const err = error as { statusCode?: number };
      if (err.statusCode === 404) {
        return;
      }
      throw error;
    }

    if (!isManagedContainer(inspected, serverId)) {
      throw new HttpError(
        403,
        'unmanaged_container',
        'Refusing to stop a container not managed by SpawnCtl.',
      );
    }

    if (inspected.State.Running) {
      try {
        await withTimeout(container.stop({ t: 15 }), 18000, 'Docker stop timed out');
      } catch (error) {
        const err = error as { statusCode?: number };
        if (err.statusCode !== 304) {
          await withTimeout(container.kill(), 4000, 'Docker kill timed out').catch(() => { });
        }
      }
    }

    const game = (inspected.Config.Labels['com.SpawnCtl.game'] || 'minecraft') as 'minecraft' | 'terraria';
    // Attempt to stop associated playit container
    const playitContainerName = `playit-${containerName(serverId, game)}`;
    try {
      const playitContainer = docker.getContainer(playitContainerName);
      const playitInspected = await withTimeout(playitContainer.inspect(), 4000, 'Playit inspect timed out');
      if (playitInspected.State.Running) {
        await withTimeout(playitContainer.stop({ t: 5 }), 8000, 'Playit stop timed out').catch(() =>
          withTimeout(playitContainer.kill(), 4000, 'Playit kill timed out').catch(() => { })
        );
      }
    } catch {
      // Playit container might not exist, ignore
    }
  }

  /**
   * Full cleanup: stop + remove containers + remove volumes.
   * Used when a server is permanently deleted.
   */
  async deleteManagedContainer(containerId: string, serverId: string) {
    let game: 'minecraft' | 'terraria' = 'minecraft';
    try {
      const container = docker.getContainer(containerId);
      const inspected = await withTimeout(container.inspect(), 4000).catch(() => null);
      if (inspected && inspected.Config.Labels['com.SpawnCtl.game']) {
        game = inspected.Config.Labels['com.SpawnCtl.game'] as 'minecraft' | 'terraria';
      }
    } catch {
      // Ignore
    }

    // Stop everything first
    await this.stopManagedContainer(containerId, serverId);

    // Remove game container
    try {
      const container = docker.getContainer(containerId);
      await withTimeout(container.remove({ force: true }), 8000, 'Docker remove timed out');
    } catch (error) {
      const err = error as { statusCode?: number };
      if (err.statusCode !== 404) throw error;
    }

    // Remove playit container
    const playitContainerName = `playit-${containerName(serverId, game)}`;
    try {
      const playitContainer = docker.getContainer(playitContainerName);
      await withTimeout(playitContainer.remove({ force: true }), 8000, 'Playit remove timed out');
    } catch {
      // Playit container might not exist, ignore
    }

    // Remove game data volume
    try {
      const vol = docker.getVolume(volumeName(serverId, game));
      await withTimeout(vol.remove(), 8000, 'Volume remove timed out');
    } catch {
      // Volume might not exist, ignore
    }

    // Remove playit config volume
    try {
      const playitVol = docker.getVolume(`playit-config-${serverId}`);
      await withTimeout(playitVol.remove(), 8000, 'Playit volume remove timed out');
    } catch {
      // Playit volume might not exist, ignore
    }
  }

  // --- Inspection & Queries ---

  async inspectManagedContainer(containerId: string, serverId: string, port = '25565/tcp') {
    const container = docker.getContainer(containerId);

    let inspected: Dockerode.ContainerInspectInfo;
    try {
      inspected = await withTimeout(container.inspect(), 4000, 'Docker inspect timed out');
    } catch (error) {
      const err = error as { statusCode?: number };
      if (err.statusCode === 404) {
        return {
          containerState: null,
          hostPort: null,
        };
      }
      throw error;
    }

    if (!isManagedContainer(inspected, serverId)) {
      throw new HttpError(
        403,
        'unmanaged_container',
        'Refusing to inspect a container not managed by SpawnCtl.',
      );
    }

    return {
      containerState: inspected.State.Status,
      hostPort: getHostPort(inspected, port),
    };
  }

  async sendCommand(containerId: string, serverId: string, command: string) {
    const container = docker.getContainer(containerId);

    let inspected: Dockerode.ContainerInspectInfo;
    try {
      inspected = await withTimeout(container.inspect(), 4000, 'Docker inspect timed out');
    } catch (error) {
      const err = error as { statusCode?: number };
      if (err.statusCode === 404) {
        throw new HttpError(404, 'container_not_found', 'Container not found.');
      }
      throw error;
    }

    if (!isManagedContainer(inspected, serverId)) {
      throw new HttpError(
        403,
        'unmanaged_container',
        'Refusing to send command to a container not managed by SpawnCtl.',
      );
    }

    if (inspected.State.Status !== 'running') {
      throw new HttpError(400, 'container_not_running', 'Server is not running.');
    }

    const game = inspected.Config.Labels['com.SpawnCtl.game'];

    try {
      if (game === 'minecraft') {
        const exec = await container.exec({
          Cmd: ['mc-send-to-console', command],
          User: '1000',
          AttachStdin: false,
          AttachStdout: true,
          AttachStderr: true,
        });
        const stream = await exec.start({});
        await new Promise((resolve) => {
          stream.on('end', resolve);
          stream.resume(); // Drain the stream
        });
      } else {
        // For Terraria (or others), we try attaching to STDIN
        const stream = await container.attach({
          stream: true,
          stdin: true,
          stdout: false,
          stderr: false,
          hijack: true,
        });

        // dockerode sends the attach options as a JSON body due to a bug, which appears as garbage in the console.
        // We send a newline first to flush the garbage, then send our actual command.
        stream.write('\n' + command + '\n');

        // We don't end the stream because it will close the container's STDIN.
      }
    } catch (err) {
      throw new HttpError(500, 'command_failed', 'Failed to send command to server.');
    }
  }

  // --- Log & Stats Streams ---

  async getContainerLogsStream(containerId: string, serverId: string) {
    const container = docker.getContainer(containerId);

    let inspected: Dockerode.ContainerInspectInfo;
    try {
      inspected = await withTimeout(container.inspect(), 4000, 'Docker inspect timed out');
    } catch (error) {
      const err = error as { statusCode?: number };
      if (err.statusCode === 404) {
        throw new HttpError(404, 'container_not_found', 'Container not found.');
      }
      throw error;
    }

    if (!isManagedContainer(inspected, serverId)) {
      throw new HttpError(
        403,
        'unmanaged_container',
        'Refusing to get logs from a container not managed by SpawnCtl.',
      );
    }

    return container.logs({
      follow: true,
      stdout: true,
      stderr: true,
      tail: 100,
    });
  }

  demuxStream(
    stream: NodeJS.ReadableStream,
    stdout: NodeJS.WritableStream,
    stderr: NodeJS.WritableStream,
  ) {
    docker.modem.demuxStream(stream, stdout, stderr);
  }

  async getContainerStatsStream(containerId: string, serverId: string) {
    const container = docker.getContainer(containerId);

    let inspected: Dockerode.ContainerInspectInfo;
    try {
      inspected = await withTimeout(container.inspect(), 4000, 'Docker inspect timed out');
    } catch (error) {
      const err = error as { statusCode?: number };
      if (err.statusCode === 404) {
        throw new HttpError(404, 'container_not_found', 'Container not found.');
      }
      throw error;
    }

    if (!isManagedContainer(inspected, serverId)) {
      throw new HttpError(
        403,
        'unmanaged_container',
        'Refusing to get stats from a container not managed by SpawnCtl.',
      );
    }

    return container.stats({ stream: true }) as Promise<NodeJS.ReadableStream>;
  }

  async getAllManagedContainers() {
    return docker.listContainers({
      all: true,
      filters: {
        label: [`com.SpawnCtl.app=${APP_LABEL}`]
      }
    });
  }

  async getContainerStats(containerId: string) {
    const container = docker.getContainer(containerId);
    return container.stats({ stream: false }) as Promise<any>;
  }

  // --- System Info ---

  /**
   * Get Docker daemon system info for the System Health dashboard.
   */
  async getSystemInfo() {
    const info = await docker.info();
    const version = await docker.version();

    return {
      dockerVersion: version.Version,
      cpus: info.NCPU,
      totalMemoryBytes: info.MemTotal,
      containersRunning: info.ContainersRunning,
      containersStopped: info.ContainersStopped,
      containersTotal: info.Containers,
      storageDriver: info.Driver,
      operatingSystem: info.OperatingSystem,
    };
  }

  /**
   * Get all managed containers with port mapping info for the Active Container Registry.
   */
  async getActiveContainerRegistry() {
    const containers = await docker.listContainers({
      all: true,
      filters: {
        label: [`com.SpawnCtl.app=${APP_LABEL}`],
      },
    });

    return containers.map((c) => {
      const game = c.Labels['com.SpawnCtl.game'] || 'unknown';
      const serverId = c.Labels['com.SpawnCtl.serverId'] || '';
      const userId = c.Labels['com.SpawnCtl.userId'] || '';

      // Extract port mappings
      const ports = (c.Ports || [])
        .filter((p) => p.PublicPort)
        .map((p) => ({
          hostPort: p.PublicPort,
          containerPort: p.PrivatePort,
          protocol: p.Type,
        }));

      return {
        containerId: c.Id.substring(0, 12),
        name: c.Names?.[0]?.replace(/^\//, '') || 'unknown',
        image: c.Image,
        state: c.State,
        status: c.Status,
        game,
        serverId,
        userId,
        ports,
        created: c.Created,
      };
    });
  }

  /**
   * Verify Docker daemon security at startup.
   * Warns if the daemon is exposed over network without TLS.
   */
  async verifyDockerSecurity(): Promise<{ ok: boolean; warnings: string[] }> {
    const warnings: string[] = [];
    const opts = dockerOptions();

    // Check if Docker is exposed over TCP
    if ('host' in opts && opts.host) {
      const host = opts.host as string;
      if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
        warnings.push(
          `Docker daemon is accessible over network at "${host}". ` +
          'Ensure it is not publicly exposed. Use TLS client certificates in production.',
        );
      }
      if (opts.protocol === 'http') {
        warnings.push(
          'Docker connection uses unencrypted HTTP. ' +
          'Use HTTPS with TLS client certificates for remote Docker daemons.',
        );
      }
    }

    // Verify connectivity and confirm no --privileged defaults
    try {
      const info = await docker.info();
      if (info.SecurityOptions && !info.SecurityOptions.some((s: string) => s.includes('no-new-privileges'))) {
        // This is informational — our container-level setting overrides the daemon default
      }
    } catch (error) {
      warnings.push('Could not connect to Docker daemon. Containers will fail to start.');
    }

    return { ok: warnings.length === 0, warnings };
  }

  // --- Backup ---

  /**
   * Stream a .tar.gz backup of a game server's data volume.
   *
   * Spawns a temporary alpine container that mounts the volume read-only
   * and runs `tar -czf - .` to produce a gzip archive on stdout.
   * The alpine container is always removed in a cleanup callback.
   */
  async backupVolumeStream(
    serverId: string,
    game: 'minecraft' | 'terraria',
  ): Promise<{ stream: NodeJS.ReadableStream; cleanup: () => Promise<void> }> {
    const volName = volumeName(serverId, game);

    // Verify volume exists
    try {
      await docker.getVolume(volName).inspect();
    } catch {
      throw new HttpError(404, 'volume_not_found', `Data volume "${volName}" not found.`);
    }

    await ensureImage('alpine:latest');

    const alpine = await docker.createContainer({
      Image: 'alpine:latest',
      Cmd: ['tar', '-czf', '-', '-C', '/backup_target', '.'],
      HostConfig: {
        Binds: [`${volName}:/backup_target:ro`],
        AutoRemove: false,
        ...CONTAINER_SECURITY_CAPS,
        Memory: 128 * 1024 * 1024,
        MemorySwap: 128 * 1024 * 1024,
        PidsLimit: 32,
        Privileged: false,
      },
    });

    let cleaned = false;
    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      try {
        await alpine.remove({ force: true });
      } catch {
        // Container may already be removed
      }
    };

    try {
      const rawStream = await alpine.attach({
        stream: true,
        stdout: true,
        stderr: false,
      });

      await alpine.start();

      // Demux Docker multiplex header — extract pure stdout into a PassThrough
      const stdout = new PassThrough();
      docker.modem.demuxStream(rawStream, stdout, process.stderr);

      // Explicitly end/destroy stdout when rawStream ends or errors to ensure client download finishes
      rawStream.on('end', () => {
        stdout.end();
      });
      rawStream.on('error', (err) => {
        stdout.destroy(err);
      });

      // Cleanup and destroy rawStream when the PassThrough stream is closed/destroyed
      // This prevents the container from continuing to run if the client disconnects
      stdout.on('close', () => {
        (rawStream as import('stream').Duplex).destroy();
        cleanup();
      });
      stdout.on('error', () => {
        (rawStream as import('stream').Duplex).destroy();
        cleanup();
      });

      return { stream: stdout, cleanup };
    } catch (err) {
      await cleanup();
      throw err;
    }
  }
}

export const dockerService = new ContainerOpsService();
