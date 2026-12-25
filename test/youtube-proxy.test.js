import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseYoutubeProxyUrl, youtubeProxyArgs, youtubeProxyStatus, assertYoutubeProxyAvailable } from "../src/utils/youtubeProxy.js";
import { buildSearchArgs, buildProbeArgs } from "../src/spotify/YtDlpFallback.js";
import { buildCapabilities } from "../server/lib/apiV2.js";

test("proxy vacío = directo exacto; válido loopback", () => {
  assert.equal(parseYoutubeProxyUrl(""), null);
  assert.deepEqual(youtubeProxyArgs(""), []);
  assert.deepEqual(youtubeProxyArgs("socks5h://127.0.0.1:40000"), ["--proxy", "socks5h://127.0.0.1:40000"]);
});
test("rechaza remoto, credenciales, sin puerto y ruta", () => {
  for (const u of ["socks5://8.8.8.8:40000", "socks5://u:p@127.0.0.1:40000", "socks5://127.0.0.1", "http://127.0.0.1:40000/x", "ftp://127.0.0.1:21"]) assert.equal(parseYoutubeProxyUrl(u).invalid, true, u);
});
test("search y probe llevan --proxy", () => {
  const p = "socks5h://127.0.0.1:40000";
  assert.ok(buildSearchArgs("x", 5, { proxyUrl: p }).join(" ").includes(`--proxy ${p}`));
  assert.ok(buildProbeArgs("https://youtu.be/x", { proxyUrl: p }).join(" ").includes(`--proxy ${p}`));
});
test("proxy caído error explícito sin fallback", async () => {
  const s = await youtubeProxyStatus("socks5h://127.0.0.1:40000", { connectFn: async () => false });
  assert.equal(s.reasonCode, "YOUTUBE_PROXY_UNAVAILABLE");
  await assert.rejects(() => assertYoutubeProxyAvailable("socks5h://127.0.0.1:40000", { connectFn: async () => false }), /no cayó a conexión directa/);
});
test("capabilities redacta proxy y config prohíbe --proxy suelto", () => {
  const caps = buildCapabilities({ maxPlaylistTracks: 300, jobTimeoutMs: 1, maxJobMb: 1, minFreeDiskMb: 1, authConfigured: true, youtubeProxy: { configured: true, available: true, scheme: "socks5h", host: "127.0.0.1", port: 40000 } });
  assert.deepEqual(caps.youtube.proxy, { configured: true, available: true, scheme: "socks5h", host: "127.0.0.1", port: 40000, reasonCode: null, checkedAt: null });
  assert.match(fs.readFileSync(new URL("../src/config.js", import.meta.url), "utf8"), /"--proxy"/);
  const installer = fs.readFileSync(new URL("../scripts/install-warp-proxy-debian.sh", import.meta.url), "utf8");
  assert.ok(installer.indexOf("mode proxy") < installer.indexOf("warp-cli --accept-tos connect"));
  assert.match(installer, /ruta por defecto cambió/);
});
