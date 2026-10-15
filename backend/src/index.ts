import app from './app';
import { startScheduledCleanup } from './services/sessionCleanupService';

const PORT = parseInt(process.env.PORT || '3000', 10);

app.listen(PORT, () => {
  console.log(`✅ Parallel Drive backend running on port ${PORT}`);
  startScheduledCleanup(60000); // Server-side cleanup every 60s
});
