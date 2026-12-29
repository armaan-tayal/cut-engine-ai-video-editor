import "dotenv/config";
import { buildApp, log } from "./http";
import { resumeIndexing, stopIndexing } from "./media";
import { resumeRenders, stopRenders } from "./render";
import { serveStatic } from "./static";

(async () => {
  const { app, httpServer } = await buildApp();

  // Vite goes last in development so its catch-all does not shadow the API.
  if (process.env.NODE_ENV === "production") serveStatic(app);
  else await (await import("./vite")).setupVite(httpServer, app);

  const port = parseInt(process.env.PORT || "5000", 10);
  // No reusePort: Windows does not support it.
  httpServer.listen({ port, host: "0.0.0.0" }, () => log(`serving on port ${port}`));

  // Go on with the analysis and the exports the last run left unfinished.
  resumeIndexing();
  resumeRenders();

  // Take the encoders and the speech worker down with the server. Their work
  // is on record and continues at the next start.
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      stopRenders();
      stopIndexing();
      process.exit(0);
    });
})();
