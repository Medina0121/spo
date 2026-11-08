// src/queue/DownloadQueue.js

// [#MEJORA-4] Default global de 20 min. Antes era 0 (sin timeout) →
// si un caller olvidaba pasar timeoutMs, la tarea podía colgarse
// indefinidamente ocupando un slot de concurrencia.
const DEFAULT_TIMEOUT_MS = 20 * 60_000;

export default class DownloadQueue {
  #queue = [];
  #running = 0;
  #concurrency;
  #defaultTimeoutMs;
  #aborted = false;

  constructor(
    concurrency = 1,
    { defaultTimeoutMs = DEFAULT_TIMEOUT_MS, signal = null } = {},
  ) {
    this.#concurrency = Math.max(1, concurrency);
    this.#defaultTimeoutMs = defaultTimeoutMs;

    if (signal) {
      signal.addEventListener("abort", () => {
        this.#aborted = true;
        while (this.#queue.length > 0) {
          const item = this.#queue.shift();
          item.reject(new Error("Queue aborted"));
        }
      });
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
        timeoutMs: opts.timeoutMs ?? this.#defaultTimeoutMs,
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
        let timer = null;
        try {
          let result;
          if (item.timeoutMs > 0) {
            const timeoutPromise = new Promise((_, rej) => {
              timer = setTimeout(() => {
                controller.abort();
                rej(new Error(`Task timeout ${item.timeoutMs}ms`));
              }, item.timeoutMs);
            });
            result = await Promise.race([
              item.handler(controller.signal),
              timeoutPromise,
            ]);
          } else {
            result = await item.handler(controller.signal);
          }
          item.resolve(result);
        } catch (error) {
          item.reject(error);
        } finally {
          if (timer) clearTimeout(timer);
          this.#running--;
          this.#next();
        }
      })();
    }
  }
}
