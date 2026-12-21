// server/lib/sse.js
//
// Server-Sent Events del job: replay + vivo + heartbeat.
//
// Al conectar, el cliente recibe primero todo lo ya ocurrido
// (líneas de terminal bufferadas, pistas, status actual) y después
// los eventos en vivo. Heartbeat con comentarios cada 15 s para que
// proxies y navegadores no cierren la conexión en jobs largos. Cuando
// el job termina se envía `done` y se cierra el stream.

import { isTerminal } from "./jobStore.js";

const HEARTBEAT_MS = 15_000;

export function sendSse(res, type, data) {
  res.write(`event: ${type}\ndata: ${JSON.stringify(data ?? null)}\n\n`);
}

export function attachJobStream(req, res, jobStore, job) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  // Replay: líneas, pistas y estado actual.
  for (const line of job.terminalLines ?? []) {
    sendSse(res, "line", line);
  }
  for (const track of job.tracks ?? []) {
    sendSse(res, "track", { track });
  }
  // [#SPLAY-PROGRESO] Colección ya conocida al conectar tarde.
  if (job.collection) {
    sendSse(res, "collection", { collection: job.collection });
  }
  // [#MEJORAS-1] Último progreso de metadata + causa estructurada del
  // fallo, también en el replay (un cliente que conecta tarde no se
  // pierde ni el progreso ni el motivo).
  if (job.metadataProgress) {
    sendSse(res, "metadata", job.metadataProgress);
  }
  // API v2: operación y plan ya conocidos al conectar tarde.
  if (job.operation) {
    sendSse(res, "operation", { operation: job.operation });
    if (job.operation.plan) {
      sendSse(res, "plan", { plan: job.operation.plan, operation: job.operation });
    }
  }
  sendSse(res, "status", {
    status: job.status,
    summary: job.summary ?? null,
    error: job.error ?? null,
    errorCode: job.errorCode ?? null,
    errorDetail: job.errorDetail ?? null,
    operation: job.operation ?? null,
  });

  if (isTerminal(job.status)) {
    if (job.errorCode) {
      sendSse(res, "error", {
        status: job.status,
        error: job.error ?? null,
        errorCode: job.errorCode,
        errorDetail: job.errorDetail ?? null,
        operation: job.operation ?? null,
      });
    }
    sendSse(res, "done", {
      status: job.status,
      summary: job.summary ?? null,
      error: job.error ?? null,
      errorCode: job.errorCode ?? null,
      errorDetail: job.errorDetail ?? null,
      operation: job.operation ?? null,
    });
    res.end();
    return;
  }

  const heartbeat = setInterval(() => {
    res.write(": ping\n\n");
  }, HEARTBEAT_MS);

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    jobStore.unsubscribe(job.id, onEvent);
  };

  const onEvent = (event) => {
    if (closed) return;
    if (event.type === "done") {
      if (event.data?.errorCode) sendSse(res, "error", event.data);
      sendSse(res, "done", event.data);
      cleanup();
      res.end();
      return;
    }
    sendSse(res, event.type, event.data);
  };

  jobStore.subscribe(job.id, onEvent);
  req.on("close", cleanup);
  res.on("close", cleanup);
}
