// test/queue.test.js
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import DownloadQueue from "../src/queue/DownloadQueue.js";
import Process from "../src/utils/Process.js";

describe("DownloadQueue", () => {
  it("el timeout aborta la señal y el handler lo observa", async () => {
    const q = new DownloadQueue(1, { defaultTimeoutMs: 50 });
    let sawAbort = false;
    const p = q.add(async (signal) => {
      await new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            sawAbort = true;
            resolve();
          },
          { once: true },
        );
      });
      return "nunca";
    });
    await assert.rejects(p, /Task timeout/);
    assert.equal(sawAbort, true);
  });

  it("una tarea rápida resuelve normal y no se aborta", async () => {
    const q = new DownloadQueue(1, { defaultTimeoutMs: 5000 });
    let aborted = false;
    const out = await q.add(async (signal) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      await new Promise((r) => setTimeout(r, 10));
      return 42;
    });
    assert.equal(out, 42);
    assert.equal(aborted, false);
  });

  it("respeta la concurrencia (máximo 2 a la vez)", async () => {
    const q = new DownloadQueue(2);
    let running = 0;
    let maxRunning = 0;
    const task = async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 30));
      running--;
    };
    await Promise.all([q.add(task), q.add(task), q.add(task), q.add(task)]);
    assert.equal(maxRunning, 2);
  });
});

describe("Process con AbortSignal", () => {
  it("mata al hijo cuando la señal se aborta", async () => {
    const proc = new Process("node", ["-e", "setTimeout(() => {}, 10000)"]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(
      proc.run({ timeoutMs: 5000, signal: controller.signal }),
      (err) => err.code === "PROCESS_ABORTED",
    );
  });

  it("rechaza de inmediato si la señal ya viene abortada", async () => {
    const proc = new Process("node", ["-e", "console.log(1)"]);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      proc.run({ timeoutMs: 5000, signal: controller.signal }),
      (err) => err.code === "PROCESS_ABORTED",
    );
  });

  it("un proceso normal resuelve sin señal", async () => {
    const proc = new Process("node", ["-e", "console.log('hola')"]);
    const { code, stdout } = await proc.run({ timeoutMs: 5000 });
    assert.equal(code, 0);
    assert.equal(stdout, "hola");
  });
});
