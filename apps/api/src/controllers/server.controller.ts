/**
 * Barrel file — re-exports from the server/ subdirectory so that
 * existing imports like `from '../controllers/server.controller.js'` keep working.
 */
export { createServer, startMinecraftServer, startTerrariaServer } from './server/start.controller.js';
export { stopServer, deleteServer, sendCommand } from './server/lifecycle.controller.js';
export { getServerStatus } from './server/status.controller.js';
export { generateBackupTicket, downloadBackup } from './server/backup.controller.js';
