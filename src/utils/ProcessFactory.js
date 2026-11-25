import Process from "./Process.js";
import { resolvePythonExecutable } from "./python.js";

export default class ProcessFactory {
  #binary;
  #prefixArgs;

  // [#FASE1-A11] Sin binario explícito se resuelve el de la config
  // (fallback python3 → python → py) en vez de asumir "python".
  constructor(binary = null, prefixArgs = ["-m", "spotdl"]) {
    this.#binary = binary || resolvePythonExecutable(null);
    this.#prefixArgs = prefixArgs;
  }

  create(args = [], options = {}) {
    return new Process(this.#binary, [...this.#prefixArgs, ...args], options);
  }
}