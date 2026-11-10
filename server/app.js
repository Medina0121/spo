// server/app.js
//
// Factoriza la app Express para que los tests puedan levantarla en un
// puerto efímero con un dataDir temporal y un engine falso, sin tocar
// el servidor real.
//
// En producción sirve `web/dist` (el frontend Vite) + la API. Si
// `web/dist` no existe (aún sin construir), sirve solo la API y un
// mensaje claro en `/`.

import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJobStore } from "./lib/jobStore.js";
import { createRunner } from "./lib/runner.js";
import { createJobsRouter } from "./routes/jobs.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");

export function createApp({ dataDir, engine } = {}) {
  const resolvedDataDir = dataDir ?? path.join(__dirname, "data");
  fs.mkdirSync(resolvedDataDir, { recursive: true });

  const jobStore = createJobStore(resolvedDataDir);
  const runner = createRunner({ jobStore, engine });

  const app = express();
  app.use(express.json({ limit: "64kb" }));

  app.use("/api/jobs", createJobsRouter({ jobStore, runner }));

  const distDir = path.join(REPO_ROOT, "web", "dist");
  if (fs.existsSync(path.join(distDir, "index.html"))) {
    app.use(express.static(distDir));
    // SPA fallback: todo lo que no sea API ni asset sirve index.html.
    app.get("/{*splat}", (req, res, next) => {
      if (req.path.startsWith("/api/")) return next();
      res.sendFile(path.join(distDir, "index.html"));
    });
  } else {
    app.get("/", (req, res) =>
      res.json({
        message:
          "spo web API — el frontend (web/dist) aún no está construido. Ejecuta `pnpm web:build`.",
        api: "/api/jobs",
      }),
    );
  }

  app.use((req, res) => res.status(404).json({ error: "Ruta no encontrada." }));

  // Middleware de errores real: sin stack traces en las respuestas.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err?.type === "entity.parse.failed") {
      return res.status(400).json({ error: "JSON inválido." });
    }
    console.error(err);
    res.status(500).json({ error: "Error interno del servidor." });
  });

  return { app, jobStore, runner };
}
