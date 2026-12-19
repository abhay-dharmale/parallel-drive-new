import app from './app';
import { startScheduledCleanup } from './services/sessionCleanupService';

// Safety net for long-running hosts: a stray rejection in a background
// task is logged instead of taking the process (and every drive) down.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', (reason as Error)?.message ?? String(reason));
});

const PORT = parseInt(process.env.PORT || '3000', 10);

app.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ Parallel Drive backend running on port ${PORT}`);
  startScheduledCleanup(60000); // Server-side cleanup every 60s
});
