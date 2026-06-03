import type { ContainerCreateOptions } from 'dockerode';

import { env } from '../../config/env.js';
import {
  APP_LABEL,
  CONTAINER_SECURITY_CAPS,
  containerName,
  docker,
  followPullStream,
  getHostPort,
  parseMemoryBytes,
  volumeName,
  type RuntimeInfo,
  type StartMinecraftInput,
  type StartTerrariaInput,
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

async function ensureVolume({
  name,
  serverId,
  userId,
  game = 'minecraft',
}: {
  name: string;
  serverId: string;
  userId: string;
  game?: 'minecraft' | 'terraria';
}) {
  const volume = docker.getVolume(name);

  try {
    await volume.inspect();
  } catch {
    await docker.createVolume({
      Labels: {
        'com.SpawnCtl.app': APP_LABEL,
        'com.SpawnCtl.game': game,
        'com.SpawnCtl.serverId': serverId,
        'com.SpawnCtl.userId': userId,
      },
      Name: name,
    });
  }
}

// ---------------------------------------------------------------------------
// Game Launcher Service
// ---------------------------------------------------------------------------

class GameLauncherService {
  async startMinecraftServer(input: StartMinecraftInput): Promise<RuntimeInfo> {
    await ensureImage(input.image);
    await ensureVolume({
      name: volumeName(input.serverId),
      serverId: input.serverId,
      userId: input.userId,
    });

    const cName = containerName(input.serverId);
    const existingContainer = docker.getContainer(cName);
    try {
      await existingContainer.inspect();
      await existingContainer.remove({ force: true });
    } catch {
      // Container doesn't exist, proceed
    }

    const envs = [
      `EULA=${input.eula}`,
      `MEMORY=${input.memory}`,
      'TYPE=PAPER',
      'ENABLE_RCON=false',
      'CREATE_CONSOLE_IN_PIPE=true',
      ...(input.version && input.version !== 'LATEST' ? [`VERSION=${input.version}`] : []),
      ...(input.gameMode ? [`MODE=${input.gameMode}`] : []),
      ...(input.difficulty ? [`DIFFICULTY=${input.difficulty}`] : []),
      ...(input.seed ? [`SEED=${input.seed}`] : []),
    ];

    const createOptions: ContainerCreateOptions = {
      Env: envs,
      ExposedPorts: {
        '25565/tcp': {},
      },
      HostConfig: {
        AutoRemove: false,
        ...CONTAINER_SECURITY_CAPS,
        Memory: parseMemoryBytes(input.memory) + 512 * 1024 * 1024, // JVM heap + 512MB overhead
        MemorySwap: parseMemoryBytes(input.memory) + 512 * 1024 * 1024, // No swap
        PidsLimit: 256,
        Mounts: [
          {
            Source: volumeName(input.serverId),
            Target: '/data',
            Type: 'volume',
          },
        ],
        PortBindings: {
          '25565/tcp': [{ HostPort: '' }],
        },
        Privileged: false,
        PublishAllPorts: true,
        RestartPolicy: {
          Name: 'no',
        },
      },
      Image: input.image,
      Labels: {
        'com.SpawnCtl.app': APP_LABEL,
        'com.SpawnCtl.game': 'minecraft',
        'com.SpawnCtl.serverId': input.serverId,
        'com.SpawnCtl.userId': input.userId,
      },
      name: cName,
    };

    const container = await docker.createContainer(createOptions);
    await container.start();

    const inspected = await container.inspect();

    return {
      containerId: container.id,
      hostPort: getHostPort(inspected),
    };
  }

  async startTerrariaServer(input: StartTerrariaInput): Promise<RuntimeInfo> {
    const game = 'terraria';
    const image = env.TERRARIA_IMAGE || 'beardedio/terraria:latest';
    await ensureImage(image);
    await ensureVolume({
      name: volumeName(input.serverId, game),
      serverId: input.serverId,
      userId: input.userId,
      game,
    });

    const cName = containerName(input.serverId, game);
    const existingContainer = docker.getContainer(cName);
    try {
      await existingContainer.inspect();
      await existingContainer.remove({ force: true });
    } catch {
      // Doesn't exist
    }

    let diffVal = '0';
    if (input.difficulty === 'expert' || input.difficulty === 'normal') diffVal = '1';
    else if (input.difficulty === 'master' || input.difficulty === 'hard') diffVal = '2';
    else if (input.difficulty === 'journey' || input.difficulty === 'peaceful') diffVal = '3';

    const cmd = [
      '-autocreate', '2',
      '-world', `/world/${input.name}.wld`,
      '-difficulty', diffVal,
      '-maxplayers', '8',
      '-port', '7777',
      '-rest',
      '-restport', '7878',
      '-restip', '0.0.0.0',
      ...(input.seed ? ['-seed', input.seed] : []),
    ];

    const createOptions: ContainerCreateOptions = {
      ExposedPorts: {
        '7777/tcp': {},
        '7878/tcp': {},
      },
      HostConfig: {
        AutoRemove: false,
        ...CONTAINER_SECURITY_CAPS,
        Memory: parseMemoryBytes(input.memory) + 256 * 1024 * 1024, // .NET runtime + 256MB overhead
        MemorySwap: parseMemoryBytes(input.memory) + 256 * 1024 * 1024, // No swap
        PidsLimit: 256,
        Mounts: [
          {
            Source: volumeName(input.serverId, game),
            Target: '/world',
            Type: 'volume',
          },
        ],
        PortBindings: {
          '7777/tcp': [{ HostPort: '' }],
          '7878/tcp': [{ HostPort: '' }],
        },
        Privileged: false,
        PublishAllPorts: true,
        RestartPolicy: {
          Name: 'no',
        },
      },
      Image: image,
      Cmd: cmd,
      OpenStdin: true,
      Tty: true,
      Labels: {
        'com.SpawnCtl.app': APP_LABEL,
        'com.SpawnCtl.game': game,
        'com.SpawnCtl.serverId': input.serverId,
        'com.SpawnCtl.userId': input.userId,
      },
      name: cName,
    };

    const container = await docker.createContainer(createOptions);
    await container.start();

    const inspected = await container.inspect();

    return {
      containerId: container.id,
      hostPort: getHostPort(inspected, '7777/tcp'),
    };
  }

  async startPlayitContainer(serverId: string, userId: string, secretKey: string, game: 'minecraft' | 'terraria' = 'minecraft') {
    const mcContainerName = containerName(serverId, game);
    const cName = `playit-${mcContainerName}`;

    const existingContainer = docker.getContainer(cName);
    try {
      await existingContainer.inspect();
      await existingContainer.remove({ force: true });
    } catch {
      // Doesn't exist
    }

    await ensureImage('ghcr.io/playit-cloud/playit-agent:0.15');

    const envs: string[] = [];
    if (secretKey) {
      envs.push(`SECRET_KEY=${secretKey}`);
    }

    const playitVolumeName = `playit-config-${serverId}`;

    const createOptions: ContainerCreateOptions = {
      Env: envs,
      HostConfig: {
        AutoRemove: false,
        CapDrop: ['ALL'],
        CapAdd: ['NET_BIND_SERVICE'],
        SecurityOpt: ['no-new-privileges:true'],
        Memory: 128 * 1024 * 1024,  // 128MB — lightweight tunnel agent
        MemorySwap: 128 * 1024 * 1024,
        PidsLimit: 64,
        Privileged: false,
        NetworkMode: `container:${mcContainerName}`,
        RestartPolicy: { Name: 'no' },
        Binds: [`${playitVolumeName}:/etc/playit`],
      },
      Image: 'ghcr.io/playit-cloud/playit-agent:0.15',
      Labels: {
        'com.SpawnCtl.app': APP_LABEL,
        'com.SpawnCtl.game': 'playit',
        'com.SpawnCtl.serverId': serverId,
        'com.SpawnCtl.userId': userId,
      },
      name: cName,
    };

    const container = await docker.createContainer(createOptions);
    await container.start();

    return container.id;
  }
}

export const gameLauncherService = new GameLauncherService();
