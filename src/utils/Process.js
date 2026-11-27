// src/utils/Process.js
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import AppError from "../errors/AppError.js";

// [#13] Registro global de procesos hijos activos.
const ACTIVE_CHILDREN = new Set();

// [#13] Helper exportado para matar todos los hijos en el apagado.
// [#FASE4-M20] Escalado interno a SIGKILL: antes, un hijo que
// ignorara SIGTERM quedaba vivo tras cancelar un job web, porque el
// reintento dependía de cada llamador (index.js lo hacía, runner.js
// no). Ahora el propio helper lo garantiza para todos: SIGTERM y,
// si a los `escalateMs` sigue vivo, SIGKILL. El timer es unref para
// no mantener vivo el proceso por sí solo.
export function killAllChildren(signal = "SIGTERM", { escalateMs = 2000 } = {}) {
  const targets = [...ACTIVE_CHILDREN];
  for (const child of targets) {
    try {
      child.kill(signal);
    } catch {
      /* ignorar */
    }
  }
  if (signal !== "SIGKILL" && escalateMs > 0 && targets.length > 0) {
    const timer = setTimeout(() => {
      for (const child of ACTIVE_CHILDREN) {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignorar */
        }
      }
    }, escalateMs);
    timer.unref?.();
  }
}

// [#4] Límites de memoria.
const MAX_STREAM_CHARS = 5_000_000; // 5 MB por stream

export default class Process extends EventEmitter {
  #command;
  #args;
  #options;

  constructor(command, args = [], options = {}) {
    super();
    this.#command = command;
    this.#args = args;
    this.#options = options;
  }

  run({ timeoutMs = 600_000, signal = null } = {}) {
    // [#FASE4-M19] Piso efectivo de timeout: timeoutMs <= 0 o no
    // numérico ya no significa "sin timeout" (colgar para siempre).
    // Mínimo 1 s; el default sigue siendo 10 min.
    const _t = Number(timeoutMs);
    const effectiveTimeoutMs =
      Number.isFinite(_t) && _t > 0 ? _t : 1000;
    return new Promise((resolve, reject) => {
      // [#FIX-ABORT] Si la señal ya viene abortada, no spawnear nada.
      if (signal?.aborted) {
        reject(new AppError("Proceso abortado antes de arrancar", "PROCESS_ABORTED"));
        return;
      }

      const child = spawn(this.#command, this.#args, {
        shell: false,
        windowsHide: true,
        ...this.#options,
      });

      // [#MEJORA-5-FIX] Cerramos stdin inmediatamente tras spawn (no en
      // el timer). Si el subproceso (ffmpeg, yt-dlp, python) lee stdin,
      // quedaría esperando EOF eternamente. Cerramos siempre: no
      // inyectamos datos por stdin.
      try {
        child.stdin?.end();
      } catch {
        /* ignorar */
      }

      ACTIVE_CHILDREN.add(child);

      let stdout = "";
      let stderr = "";
      let buffer = "";
      let timedOut = false;
      let aborted = false;
      let killTimer = null;

      const killChild = () => {
        // [#26] SIGTERM primero (permite cleanup), SIGKILL tras 2s.
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignorar */
        }
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignorar */
          }
        }, 2000);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, effectiveTimeoutMs);

      // [#FIX-ABORT] AbortSignal externo (lo dispara DownloadQueue
      // cuando el timeout de la tarea gana): matar al hijo de inmediato
      // en vez de dejarlo escribiendo en disco después del reporte.
      const onAbort = () => {
        aborted = true;
        killChild();
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      const onChunk = (stream) => (data) => {
        const text = data.toString();
        if (stream === "stdout") {
          stdout += text;
          if (stdout.length > MAX_STREAM_CHARS)
            stdout = stdout.slice(-MAX_STREAM_CHARS);
        } else {
          stderr += text;
          if (stderr.length > MAX_STREAM_CHARS)
            stderr = stderr.slice(-MAX_STREAM_CHARS);
        }

        buffer += text;
        if (buffer.length > 1_000_000) buffer = buffer.slice(-500_000);

        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed) this.emit("line", trimmed, stream);
        }
      };

      child.stdout.on("data", onChunk("stdout"));
      child.stderr.on("data", onChunk("stderr"));

      const cleanup = () => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (signal) signal.removeEventListener("abort", onAbort);
        ACTIVE_CHILDREN.delete(child);
      };

      child.on("error", (error) => {
        cleanup();
        reject(new AppError(error.message, "PROCESS_ERROR"));
      });

      child.on("close", (code) => {
        cleanup();

        if (aborted) {
          reject(
            new AppError("Proceso abortado (timeout de la cola)", "PROCESS_ABORTED"),
          );
          return;
        }

        if (timedOut) {
          reject(
            new AppError(
              `Proceso excedió ${effectiveTimeoutMs}ms y fue terminado`,
              "PROCESS_TIMEOUT",
            ),
          );
          return;
        }

        if (code !== 0) {
          const err = new AppError(
            stderr.trim() || `Proceso terminó con código ${code}`,
            "PROCESS_EXIT_ERROR",
          );
          err.stdout = stdout.trim();
          err.stderr = stderr.trim();
          err.exitCode = code;
          reject(err);
          return;
        }
        resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
      });
    });
  }
}
