// server/routes/jobs.js
//
// Endpoints de jobs (el frontend los consume tal cual):
//   POST   /api/jobs                  → 201 { id, status: 'queued', url, createdAt, position }
//   GET    /api/jobs                  → [{ id, url, status, createdAt, summary|null }]
//   GET    /api/jobs/:id              → detalle con tracks[] y summary
//   GET    /api/jobs/:id/events       → SSE (line/track/status/done/error)
//   GET    /api/jobs/:id/download     → ZIP con audio + .lrc + report.json
//   GET    /api/jobs/:id/files/:name  → archivo individual
//
// Decisiones:
// - Solo se aceptan URLs de playlist o track de Spotify (album/artist
//   → 400): son los dos tipos que el motor descarga.
// - download/files con el job en queued/running → 409. Con el job en
//   done/failed/error se sirve lo que haya en disco (parcial si el job
//   falló a medias); el ZIP siempre incluye report.json con el estado.
// - files/ solo sirve audio y .lrc. state.json, config.json y el resto
//   de archivos internos nunca se exponen (404). El nombre debe
//   resolver dentro del dir del job (sin path traversal).

import express from "express";
import fs from "node:fs";
import path from "node:path";
import { ZipArchive } from "archiver";
import SpotifyUrl from "../../src/spotify/SpotifyUrl.js";
import { attachJobStream } from "../lib/sse.js";
import { isTerminal } from "../lib/jobStore.js";

const AUDIO_EXTS = new Set([".opus", ".mp3", ".m4a", ".ogg", ".flac"]);
const SERVABLE_EXTS = new Set([...AUDIO_EXTS, ".lrc"]);

const CONTENT_TYPES = {
  ".opus": "audio/ogg",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".lrc": "text/plain; charset=utf-8",
};

function jobSummaryView(job) {
  return {
    id: job.id,
    url: job.url,
    status: job.status,
    createdAt: job.createdAt,
    summary: job.summary ?? null,
  };
}

function jobDetailView(job) {
  return {
    id: job.id,
    url: job.url,
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    tracks: job.tracks ?? [],
    summary: job.summary ?? null,
    error: job.error ?? null,
  };
}

export function createJobsRouter({ jobStore, runner }) {
  const router = express.Router();

  function loadJob(req, res) {
    const job = jobStore.get(req.params.id);
    if (!job) {
      res.status(404).json({ error: "Job no encontrado." });
      return null;
    }
    return job;
  }

  router.post("/", (req, res) => {
    const url = req.body?.url;
    if (typeof url !== "string" || !url.trim()) {
      return res.status(400).json({ error: "Falta 'url' (string)." });
    }
    let canonical;
    try {
      const parsed = new SpotifyUrl(url.trim());
      if (parsed.type !== "playlist" && parsed.type !== "track") {
        return res.status(400).json({
          error: `Solo se aceptan playlists y tracks de Spotify (recibido: ${parsed.type}).`,
        });
      }
      canonical = parsed.canonical();
    } catch (err) {
      return res.status(400).json({ error: err?.message ?? "URL de Spotify inválida." });
    }

    const job = jobStore.create(canonical);
    const position = runner.enqueue(job.id);
    return res.status(201).json({
      id: job.id,
      status: "queued",
      url: job.url,
      createdAt: job.createdAt,
      position,
    });
  });

  router.get("/", (req, res) => {
    res.json(jobStore.list().map(jobSummaryView));
  });

  router.get("/:id", (req, res) => {
    const job = loadJob(req, res);
    if (!job) return;
    res.json(jobDetailView(job));
  });

  router.get("/:id/events", (req, res) => {
    const job = loadJob(req, res);
    if (!job) return;
    attachJobStream(req, res, jobStore, job);
  });

  router.get("/:id/download", async (req, res) => {
    const job = loadJob(req, res);
    if (!job) return;
    if (!isTerminal(job.status)) {
      return res.status(409).json({
        error: `El job aún no terminó (status: ${job.status}).`,
        status: job.status,
      });
    }
    const jobDir = jobStore.dirFor(job.id);
    let entries;
    try {
      entries = fs.readdirSync(jobDir, { withFileTypes: true });
    } catch {
      return res.status(500).json({ error: "No se pudo leer el directorio del job." });
    }

    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="spo-${job.id}.zip"`,
    );
    // archiver 8 no tiene export default ni `create()`: se instancia
    // la clase del formato.
    const archive = new ZipArchive({ zlib: { level: 9 } });
    archive.on("error", (err) => {
      if (!res.headersSent) {
        res.status(500).json({ error: `No se pudo crear el ZIP: ${err.message}` });
      } else {
        res.end();
      }
    });
    archive.pipe(res);
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!SERVABLE_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
      archive.file(path.join(jobDir, entry.name), { name: entry.name });
    }
    const report = {
      id: job.id,
      url: job.url,
      status: job.status,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      summary: job.summary ?? null,
      tracks: job.tracks ?? [],
      error: job.error ?? null,
    };
    archive.append(JSON.stringify(report, null, 2), { name: "report.json" });
    await archive.finalize();
  });

  router.get("/:id/files/:name", (req, res) => {
    const job = loadJob(req, res);
    if (!job) return;
    if (!isTerminal(job.status)) {
      return res.status(409).json({
        error: `El job aún no terminó (status: ${job.status}).`,
        status: job.status,
      });
    }
    const name = req.params.name;
    const ext = path.extname(name ?? "").toLowerCase();
    if (
      !name ||
      name.includes("/") ||
      name.includes("\\") ||
      name === "." ||
      name === ".." ||
      !SERVABLE_EXTS.has(ext)
    ) {
      return res.status(404).json({ error: "Archivo no encontrado." });
    }
    const jobDir = jobStore.dirFor(job.id);
    const full = path.resolve(jobDir, name);
    if (!full.startsWith(jobDir + path.sep)) {
      return res.status(400).json({ error: "Nombre de archivo inválido." });
    }
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      return res.status(404).json({ error: "Archivo no encontrado." });
    }
    if (!stat.isFile()) {
      return res.status(404).json({ error: "Archivo no encontrado." });
    }
    res.setHeader("Content-Type", CONTENT_TYPES[ext] ?? "application/octet-stream");
    return res.sendFile(full);
  });

  return router;
}
