// test/python-executable.test.js
//
// Tests de la Fase 1 (A11): resolución del ejecutable de Python.
// No dependen de que Python esté instalado: usan process.execPath (node,
// que también responde a `--version`) como ejecutable existente, y
// nombres inexistentes para el fallback y el error.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  resolvePythonExecutable,
  PYTHON_CANDIDATES,
} from "../src/utils/python.js";

describe("resolvePythonExecutable", () => {
  it("usa el ejecutable configurado cuando existe", () => {
    assert.equal(
      resolvePythonExecutable(process.execPath, { candidates: [] }),
      process.execPath,
    );
  });

  it("hace fallback al siguiente candidato si el configurado no existe", () => {
    assert.equal(
      resolvePythonExecutable("spo-binario-que-no-existe", {
        candidates: [process.execPath],
      }),
      process.execPath,
    );
  });

  it("lanza PYTHON_NOT_FOUND si ningún candidato existe", () => {
    assert.throws(
      () =>
        resolvePythonExecutable("spo-binario-que-no-existe", {
          candidates: ["spo-tampoco-existe"],
        }),
      (err) => err.code === "PYTHON_NOT_FOUND",
    );
  });

  it("los candidatos por defecto cubren python3, python y py", () => {
    assert.deepEqual(PYTHON_CANDIDATES, ["python3", "python", "py"]);
  });
});
