// The HTTP side of the server without the listening socket, so the tests can
// start the same app on a spare port.
import express, { type NextFunction, type Request, type Response } from "express";
import { createServer } from "node:http";
import { registerRoutes } from "./routes";

export function log(message: string, source = "express") {
  const time = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true });
  console.log(`${time} [${source}] ${message}`);
}

export async function buildApp({ quiet = false } = {}) {
  const app = express();
  const httpServer = createServer(app);
  app.use(express.json({ limit: "2mb" }));

  // One line per API call. Status polls are left out so the log stays readable.
  if (!quiet)
    app.use((req, res, next) => {
      const start = Date.now();
      res.on("finish", () => {
        const poll = req.method === "GET" && res.statusCode < 400;
        if (req.path.startsWith("/api") && !poll) log(`${req.method} ${req.path} ${res.statusCode} in ${Date.now() - start}ms`);
      });
      next();
    });

  await registerRoutes(httpServer, app);

  // Anything else under /api is a mistake in the address, not a page of the app.
  app.use("/api", (_req, res) => res.status(404).json({ message: "There is nothing at this address." }));

  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err?.type === "entity.parse.failed") return res.status(400).json({ message: "The request is not valid JSON." });
    if (err?.type === "entity.too.large") return res.status(413).json({ message: "The request is too large." });
    if (!quiet) console.error("Internal Server Error:", err);
    res.status(err.status || err.statusCode || 500).json({ message: "Something went wrong on the server." });
  });

  return { app, httpServer };
}
