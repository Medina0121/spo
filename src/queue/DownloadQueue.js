// src/queue/DownloadQueue.js

// [#MEJORA-4] Default global de 20 min. Antes era 0 (sin timeout) →
// si un caller olvidaba pasar timeoutMs, la tarea podía colgarse
// indefinidamente ocupando un slot de concurrencia.
//
// [#FASE4-A17] El signal externo ahora aborta también las tareas en
// curso (no solo las encoladas): cada tarea en ejecución registra su
// AbortController en #runningControllers y el listener de abort los
// aborta a todos. Antes, cancelar un job dejaba los hijos en curso
// corriendo hasta su timeout.
// [#FASE4-M19] timeoutMs: 0 ya no significa "sin timeout": cualquier
// valor <= 0 o no numérico cae al default (20 min), en add() y en el
// constructor.
const DEFAULT_TIMEOUT_MS = 20 * 60_000;

export default class DownloadQueue {
  #queue = [];
  #running = 0;
  #concurrency;
  #defaultTimeoutMs;
  #aborted = false;
  #runningControllers = new Set();

  constructor(
    concurrency = 1,
    { defaultTimeoutMs = DEFAULT_TIMEOUT_MS, signal = null } = {},
  ) {
    this.#concurrency = Math.max(1, concurrency);
    // [#FASE4-M19] Un default <= 0 o no numérico sería "sin timeout":
    // cae al default global en vez de dejar colgar tareas.
    const dt = Number(defaultTimeoutMs);
    this.#defaultTimeoutMs =
      Number.isFinite(dt) && dt > 0 ? dt : DEFAULT_TIMEOUT_MS;

    if (signal) {
      const onAbort = () => {
        this.#aborted = true;
        while (this.#queue.length > 0) {
          const item = this.#queue.shift();
          item.reject(new Error("Queue aborted"));
        }
        // [#FASE4-A17] Abortar también lo que ya corre: cada tarea
        // recibe su signal de este controller y lo pasa a Process.run,
        // así que el hijo muere de verdad, no solo se libera el slot.
        for (const c of this.#runningControllers) c.abort();
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }
  }

  add(handler, opts = {}) {
    if (this.#aborted) return Promise.reject(new Error("Queue aborted"));

    return new Promise((resolve, reject) => {
      const item = {
        handler,
        resolve,
        reject,
        priority: opts.priority ?? 0,
        // [#FASE4-M19] timeoutMs <= 0 o no numérico → default. Antes
        // 0 desactivaba el timeout y la tarea podía colgarse.
        timeoutMs: (() => {
          const t = Number(opts.timeoutMs ?? this.#defaultTimeoutMs);
          return Number.isFinite(t) && t > 0 ? t : this.#defaultTimeoutMs;
        })(),
      };

      let i = this.#queue.length;
      while (i > 0 && this.#queue[i - 1].priority < item.priority) i--;
      this.#queue.splice(i, 0, item);

      this.#next();
    });
  }

  async #next() {
    while (
      this.#running < this.#concurrency &&
      this.#queue.length > 0 &&
      !this.#aborted
    ) {
      const item = this.#queue.shift();
      this.#running++;

      (async () => {
        // [#FIX-ABORT] Cada tarea tiene su propio AbortController. El
        // handler lo recibe como argumento y debe pasarlo a Process.run
        // (spotdl / yt-dlp). Cuando el timeout gana, abortamos la señal
        // y el hijo muere de verdad: antes el Promise.race solo
        // liberaba el slot y el proceso fantasma seguía vivo, pudiendo
        // escribir el archivo DESPUÉS de que el reporte ya dijera que
        // la pista faltaba.
        const controller = new AbortController();
        // [#FASE4-A17] Registrarlo para que el abort externo lo alcance.
        this.#runningControllers.add(controller);
        let timer = null;
        try {
          // [#FASE4-M19] timeoutMs siempre > 0 aquí (normalizado en
          // add()): ya no existe la rama "sin timeout".
          const timeoutPromise = new Promise((_, rej) => {
            timer = setTimeout(() => {
              controller.abort();
              rej(new Error(`Task timeout ${item.timeoutMs}ms`));
            }, item.timeoutMs);
          });
          const result = await Promise.race([
            item.handler(controller.signal),
            timeoutPromise,
          ]);
          item.resolve(result);
        } catch (error) {
          item.reject(error);
        } finally {
          if (timer) clearTimeout(timer);
          this.#runningControllers.delete(controller);
          this.#running--;
          this.#next();
        }
      })();
    }
  }
}
