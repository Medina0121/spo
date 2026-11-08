// test/deep-merge.test.js
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { deepMerge } from "../src/utils/deepMerge.js";

describe("deepMerge", () => {
  it("mergea objetos anidados sin tocar el resto", () => {
    const out = deepMerge(
      { a: 1, nested: { x: 1, y: 2 } },
      { nested: { y: 99, z: 3 } },
    );
    assert.deepEqual(out, { a: 1, nested: { x: 1, y: 99, z: 3 } });
  });

  it("reemplaza arrays, no los concatena", () => {
    const out = deepMerge({ list: [1, 2] }, { list: [3] });
    assert.deepEqual(out.list, [3]);
  });

  it("ignora undefined pero acepta null y false", () => {
    const out = deepMerge({ a: 1, b: 2 }, { a: undefined, b: null });
    assert.equal(out.a, 1);
    assert.equal(out.b, null);
  });

  it("no muta la base ni el override", () => {
    const base = { nested: { x: 1 } };
    const over = { nested: { y: 2 } };
    const out = deepMerge(base, over);
    assert.deepEqual(base, { nested: { x: 1 } });
    assert.deepEqual(over, { nested: { y: 2 } });
    assert.deepEqual(out, { nested: { x: 1, y: 2 } });
  });

  it("acepta overrides vacíos o nulos", () => {
    assert.deepEqual(deepMerge({ a: 1 }, null), { a: 1 });
    assert.deepEqual(deepMerge({ a: 1 }, undefined), { a: 1 });
    assert.deepEqual(deepMerge({ a: 1 }, {}), { a: 1 });
  });
});
