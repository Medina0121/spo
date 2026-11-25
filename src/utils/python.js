// src/utils/python.js
//
// Resolución del ejecutable de Python (Fase 1, A11).
//
// Antes, cada spawn usaba "python" hardcodeado y `spotify.python_executable`
// era config muerta. En Fedora `python` no siempre existe (a menudo solo
// `python3` o solo dentro de `.venv/bin`); en Windows es `py`.
// Ahora el ejecutable configurado manda, y si no existe se prueba el
// fallback `python3 → python → py`. La resolución se cachea por
// (configurado + candidatos): un `--version` por valor distinto, no uno
// por spawn.
import { spawnSync } from "node:child_process";
import AppError from "../errors/AppError.js";

export const PYTHON_CANDIDATES = ["python3", "python", "py"];

const resolvedCache = new Map();

export const resolvePythonExecutable = (
  configured,
  { logger = null, candidates = PYTHON_CANDIDATES } = {},
) => {
  const wanted = [];
  for (const name of [configured, ...candidates]) {
    if (typeof name === "string" && name.trim() && !wanted.includes(name.trim())) {
      wanted.push(name.trim());
    }
  }
  const cacheKey = wanted.join("\n");
  if (resolvedCache.has(cacheKey)) return resolvedCache.get(cacheKey);
  for (const candidate of wanted) {
    const probe = spawnSync(candidate, ["--version"], {
      stdio: "pipe",
      timeout: 5_000,
    });
    if (!probe.error && probe.status === 0) {
      resolvedCache.set(cacheKey, candidate);
      logger?.debug?.(`Python: usando "${candidate}"`);
      return candidate;
    }
  }
  throw new AppError(
    `No se encontró Python (probado: ${wanted.join(", ")}). Instálalo o ajusta spotify.python_executable en config.json`,
    "PYTHON_NOT_FOUND",
  );
};
