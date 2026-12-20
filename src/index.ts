import { startServer } from "./server.js";
import { logger } from "./config/logger.js";

startServer().catch((err) => {
  logger.error({ err: err instanceof Error ? err.message : err }, "Failed to start Vira Music API");
  process.exit(1);
});
