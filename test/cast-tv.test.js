import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.js";
import { lrcToVtt } from "../server/routes/cast.js";

test("cast sirve audio y letra VTT sin traversal", async () => {
  const musicDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-cast-"));
  fs.mkdirSync(path.join(musicDir, "Banda"));
  fs.writeFileSync(path.join(musicDir, "Banda", "A - B.opus"), "audio");
  fs.writeFileSync(path.join(musicDir, "Banda", "A - B.lrc"), "[00:01.00]Hola\n[00:03.50]Mundo\n");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-data-"));
  const { app } = createApp({ dataDir, musicDir, engine: async () => {} });
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const q = "collection=Banda&file=" + encodeURIComponent("A - B.opus");
    assert.equal(await (await fetch(`${base}/api/cast/media?${q}`)).text(), "audio");
    const vtt = await (await fetch(`${base}/api/cast/lyrics.vtt?${q}`)).text();
    assert.match(vtt, /WEBVTT[\s\S]*00:00:01\.000 --> 00:00:03\.500\nHola/);
    assert.equal((await fetch(`${base}/api/cast/media?collection=..&file=x.opus`)).status, 404);
  } finally { server.close(); }
  assert.match(lrcToVtt("[01:02.25]Línea"), /00:01:02\.250/);
});
