const assert = require("node:assert/strict");
const test = require("node:test");

test("curated sound catalog contains the 28 curated assets with valid download metadata", async () => {
  const { catalogSound, soundLibraryCatalog } = await import("../src/sound-library.ts");
  const sounds = soundLibraryCatalog();
  const ids = new Set(sounds.map(({ id }) => id));
  assert.equal(sounds.length, 28);
  assert.equal(ids.size, sounds.length);

  for (const { id, source, size } of sounds) {
    const asset = catalogSound(id);
    assert.ok(asset, id);
    assert.equal(new URL(source).protocol, "https:", id);
    assert.equal(new URL(asset.url).protocol, "https:", id);
    assert.match(asset.sha256, /^[a-f0-9]{64}$/u, id);
    assert.ok(Number.isSafeInteger(size) && size > 0, id);
    assert.equal(asset.size, size, id);
  }

  assert.deepEqual(sounds.map(({ id }) => id), [
    "timgm6mb", "generaluser-gs", "musescore-general", "opl3-fm", "avl-black-pearl",
    "avl-red-zeppelin", "avl-blonde-bop", "avl-buskmans-holiday", "freepats-steel-guitar",
    "freepats-concert-harp", "freepats-clarinet", "freepats-kalimba",
    "vcsl-dance-piano", "freepats-steel-guitar-full", "guitarra-clasica", "neo-orchestra-cc0",
    "pts-qudi", "pts-beixiao", "pts-khim", "hs-tr808-drums", "italo-disco-drums",
    "italo-basses", "mortiflix-deep-bass", "galaxy-pad", "midi-grand-pad", "fantasy-bells",
    "future-prospect-2027", "pts-taisho-koto",
  ].map((id) => "library." + id));

  assert.equal(catalogSound("library.vcsl-dance-piano").category, "电子合成");
  assert.equal(catalogSound("library.hs-tr808-drums").drumPreset, undefined);
  assert.equal(catalogSound("library.italo-disco-drums").drumPreset, undefined);
});
