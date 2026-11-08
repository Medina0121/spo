// src/test/test-deezer.js
import "dotenv/config";
import {
  createSession,
  getTrackInfo,
  downloadTrackBuffer,
  decryptDownload,
} from "gerdur-core";
import fs from "node:fs";

const ARL = process.env.CLAVE_ARL;
const TEST_ID = "3135556";

// [#22] Envolvemos en try/catch y hacemos process.exit(1) en fallo.
// Antes, un rechazo no manejado podía no verse reflejado en el código
// de salida y en CI el test "pasaba" incorrectamente.
(async () => {
  try {
    if (!ARL) {
      throw new Error("Falta CLAVE_ARL en el entorno (.env).");
    }

    const session = await createSession(ARL);
    console.log("✅ Sesión");

    const track = await getTrackInfo(TEST_ID);
    console.log("✅ Info:", track.SNG_TITLE, "-", track.ART_NAME);
    console.log("   SNG_ID:", track.SNG_ID);

    const buf = await downloadTrackBuffer(track, 1, { session });
    if (!buf || buf.length === 0) {
      throw new Error("Buffer vacío");
    }
    console.log("✅ Buffer cifrado:", buf.length, "bytes");

    const decrypted = decryptDownload(buf, track.SNG_ID);
    console.log("✅ Buffer descifrado:", decrypted.length, "bytes");

    fs.writeFileSync("test-deezer.mp3", decrypted);
    console.log("✅ test-deezer.mp3 guardado");

    process.exit(0);
  } catch (err) {
    console.error("❌ Error:", err.message);
    if (err.stack) console.error(err.stack);
    process.exit(1);
  }
})();
