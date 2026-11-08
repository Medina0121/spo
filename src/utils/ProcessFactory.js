import Process from "./Process.js";

export default class ProcessFactory {
  #binary;
  #prefixArgs;

  constructor(binary = "python", prefixArgs = ["-m", "spotdl"]) {
    this.#binary = binary;
    this.#prefixArgs = prefixArgs;
  }

  create(args = [], options = {}) {
    return new Process(this.#binary, [...this.#prefixArgs, ...args], options);
  }
}