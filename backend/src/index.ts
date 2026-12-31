import { startPartyClock } from './services/partyClock';
import 'dotenv/config';
import { createServer } from 'http';
import { createApp } from './app';
import { createSocketServer } from './realtime/socketServer';
import {
  startTableCleanupSchedule,
  startChatCleanupSchedule,
  startTrailerPlaylistCleanupSchedule,
  startTrailerScanSchedule,
  startDebugCaptureCleanupSchedule,
} from './services/scheduler';
import { DEMO_MODE } from './config/demoMode';
import { assertDemoSafeToManage, startDemoResetSchedule } from './services/demoReset';
import { initializeDebugLogging } from './services/debugLogging';

const port = Number(process.env.PORT ?? 4000);

async function main(): Promise<void> {
  await initializeDebugLogging();
  if (DEMO_MODE) {
    // Fail closed: refuse to start rather than risk periodically wiping a
    // database that turns out not to be a fresh demo instance (see
    // assertDemoSafeToManage's own comment).
    await assertDemoSafeToManage();
    startDemoResetSchedule();
    console.log('[demo-reset] DEMO_MODE is active - destructive admin actions are blocked, see middleware/demoBlock.ts');
  }

  const app = createApp();
  const httpServer = createServer(app);
  createSocketServer(httpServer);
  startPartyClock();
  startTrailerScanSchedule();
  startTableCleanupSchedule();
  startChatCleanupSchedule();
  startTrailerPlaylistCleanupSchedule();
  startDebugCaptureCleanupSchedule();

  httpServer.listen(port, () => {
    console.log(`bloeki backend listening on port ${port}`);
  });
}

main().catch((err) => {
  console.error('fatal startup error', err);
  process.exit(1);
});
