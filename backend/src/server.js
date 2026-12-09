import { startApi } from './app.js';

startApi().catch((error) => {
  console.error(`API startup failed: ${error.message}`);
  process.exitCode = 1;
});
