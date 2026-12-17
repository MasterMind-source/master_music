const test = require("node:test");
const assert = require("node:assert/strict");
const { hz, cases } = require("../../contracts/engine-integration/eq-response.json");

test("EQ responses match Rust Eq::new and the normalized biquad cascade", async t => {
  const { eqCurve } = await import("../src/eq-curve.ts");
  let max = 0;
  for (const { rate, effect, bypass, db } of cases) {
    const curve = eqCurve(effect, rate, bypass);
    assert.equal(hz.length, db.length);
    hz.forEach((f, i) => {
      const actual = curve(f);
      const error = Math.abs(actual - db[i]);
      assert.ok(error < 1e-6, JSON.stringify({ rate, effect, f, actual, expected: db[i] }));
      max = Math.max(max, error);
    });
  }
  t.diagnostic(cases.length * hz.length + " comparisons, maximum error " + max + " dB");
});
