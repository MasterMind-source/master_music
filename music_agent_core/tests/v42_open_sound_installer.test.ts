import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import test from "node:test";
import type { OpenSoundAsset, OpenSoundIndex, OpenSoundPack } from "@master-music/sound-registry";
import type { SoundDownloadTransport } from "../packages/pi-core/src/sound-download.ts";
import { SoundInstaller, loadOpenSoundIndex, prepareHqPacksRoot } from "../packages/pi-core/src/sound-installer.ts";
import { installBuiltinCommandOverrides } from "../packages/pi-core/src/slash-commands.ts";
import { WorkbenchCommands } from "../packages/pi-core/src/workbench-commands.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import type { CapabilityOperation } from "../packages/integration-port/src/index.ts";
import { V2_MUSIC_TOOL_NAMES } from "../packages/pi-core/src/v2-tools-contract.ts";
import { connectTuiMcp } from "../scripts/tui-workbench.ts";
import { musicEngineEnv } from "../scripts/music-engine-env.ts";

const host = "sound.example.com";
const fixedPath = "/sounds/" + "a".repeat(40) + "/";
const pinned = { address: "93.184.216.34", family: 4 };
const bytes = Buffer.from("local mock asset");
const hash = (body: Buffer) => createHash("sha256").update(body).digest("hex");
const license = { name: "Fixture License", spdx: "CC0-1.0", url: "https://" + host + "/license",
  attribution: "Test generator", terms: "Public domain" };
const asset = (payload: Buffer, filename = "fixture.sf2"): OpenSoundAsset => ({
  asset_id: "fixture", kind: "single_file", url: "https://" + host + fixedPath + filename, sha256: hash(payload),
  size_bytes: payload.length, filename, license,
});
const pack = (download = asset(bytes), id = "test_pack"): OpenSoundPack => ({
  pack_id: id, version: "1.0.0", name: "Fixture Sound Pack", genres: ["test"], confidence: 1,
  assets: [download], sounds: [{ sound_id: id + ".instrument", format: "sf2", asset_id: download.asset_id, path: download.filename }],
  roles: { lead: { sound_id: id + ".instrument", preset_id: "sf2.b0.p0", midi_channel: 0, timbre_tags: ["piano"] } },
});
const index = (...packs: OpenSoundPack[]): OpenSoundIndex => ({ schema_version: 1, allowed_hosts: [host], packs });
const stream = (payload: Buffer) => Readable.from([payload]);
const transport = (request: SoundDownloadTransport["request"] = async () => ({ status: 200, body: stream(bytes) })): SoundDownloadTransport =>
  ({ resolve: async () => [pinned], request });

async function fixture(t: test.TestContext, registry = index(pack())) {
  const dir = await mkdtemp(join(tmpdir(), "music-v42-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "packs");
  const indexPath = join(dir, "registry.json");
  await writeFile(indexPath, JSON.stringify(registry));
  return { dir, root, indexPath };
}

async function install(installer: SoundInstaller, id = "test_pack", signal?: AbortSignal) {
  const preview = await installer.preview("tui", id);
  return installer.confirm("tui", id, preview.token, signal);
}

test("preview is read-only and confirmation binds session, pack, index, version and root with expiry and replay rejection", async (t) => {
  const registry = index(pack(), pack(asset(bytes), "other_pack"));
  const f = await fixture(t, registry);
  let requests = 0;
  let now = 0;
  const options = { ...f, test: { indexPath: f.indexPath, now: () => now,
    transport: transport(async () => { requests++; return { status: 200, body: stream(bytes) }; }) } };
  const installer = new SoundInstaller(options);
  const preview = () => installer.preview("tui", "test_pack");
  const first = await preview();
  assert.equal(first.totalSize, bytes.length);
  assert.equal(first.target, join(f.root, "test_pack/sound_pack.json"));
  assert.deepEqual(await readdir(f.dir), ["registry.json"]);
  assert.equal(requests, 0);
  await assert.rejects(installer.confirm("another-session", "test_pack", first.token), /binding_mismatch/);
  await assert.rejects(installer.confirm("tui", "test_pack", first.token), /invalid_or_expired/);
  await assert.rejects(installer.confirm("tui", "other_pack", (await preview()).token), /binding_mismatch/);
  await assert.rejects(new SoundInstaller({ ...options, root: join(f.dir, "other-root") }).confirm("tui", "test_pack", (await preview()).token), /invalid_or_expired/);
  const staleIndex = (await preview()).token;
  await writeFile(f.indexPath, JSON.stringify(registry, null, 2));
  await assert.rejects(installer.confirm("tui", "test_pack", staleIndex), /binding_mismatch/);
  const staleVersion = (await preview()).token;
  registry.packs[0].version = "1.0.1";
  await writeFile(f.indexPath, JSON.stringify(registry));
  await assert.rejects(installer.confirm("tui", "test_pack", staleVersion), /binding_mismatch/);
  const expired = (await preview()).token;
  now += 120_000;
  await assert.rejects(installer.confirm("tui", "test_pack", expired), /invalid_or_expired/);
  const valid = await preview();
  assert.equal((await installer.confirm("tui", "test_pack", valid.token)).status, "local_ready");
  await assert.rejects(installer.confirm("tui", "test_pack", valid.token), /invalid_or_expired/);
  assert.equal(requests, 1);
});

test("only the editor submission callback handles install commands", async (t) => {
  const f = await fixture(t);
  const installer = new SoundInstaller({ root: f.root, test: { indexPath: f.indexPath, transport: transport() } });
  const memory = new MusicInvariantsMemory();
  const workbench = new WorkbenchCommands({ taskId: "test", engineKind: "lite", memory, packInstaller: installer,
    invoke: async () => assert.fail("unexpected tool call") });
  const notices: string[] = [];
  const notify = (value: string) => notices.push(value);
  class Editor {
    onSubmit?: (value: string) => void;
    handleInput(value: string) { this.onSubmit?.(value); }
  }
  let createEditor: (() => Editor) | undefined;
  const submitted: Array<Promise<void>> = [];
  installBuiltinCommandOverrides(Editor, { ui: { setEditorComponent: (create: () => Editor) => { createEditor = create; } } },
    new Map(), (args) => { submitted.push(workbench.installFromTui(args, "interactive", notify)); });
  const editor = createEditor!();
  editor.handleInput("/pack install test_pack");
  await submitted[0];
  const command = notices[0].split("\n").at(-1)!.split("直接提交 ")[1];
  await workbench.run("pack", command.slice("/pack ".length), notify);
  assert.match(notices.at(-1)!, /TUI/u);
  assert.equal(existsSync(f.root), false);
  editor.handleInput(command);
  await submitted[1];
  assert.match(notices.at(-1)!, /local_ready/u);
});

test("root authorization rejects symlinked roots and ancestors before creating directories", async (t) => {
  const f = await fixture(t);
  const link = join(f.dir, "alias");
  await symlink(f.dir, link);
  await assert.rejects(prepareHqPacksRoot(link), /unsafe_pack_directory/);
  await assert.rejects(prepareHqPacksRoot(join(link, "redirected/packs")), /unsafe_pack_directory/);
  assert.equal(existsSync(join(f.dir, "redirected")), false);
});

test("network guards validate every host and pin only public DNS results", async (t) => {
  const cases: Array<[string, SoundDownloadTransport, RegExp, string?]> = [
    ["invalid host", transport(async () => assert.fail("must not request")), /allowlisted/, "evil.example.com"],
    ["redirect", transport(async (_url, ip) => {
      assert.deepEqual(ip, pinned);
      return { status: 302, location: "https://evil.example.com/foo", body: stream(bytes) };
    }), /download_url_not_allowed/],
    ["redirect to non-443 port", transport(async () => ({ status: 307, location: "https://" + host + ":444/foo", body: stream(bytes) })), /download_url_not_allowed/],
    ["redirect limit", transport(async () => ({ status: 308, location: "/again", body: stream(bytes) })), /redirect_limit/],
    ...["127.0.0.1", "169.254.1.1", "10.20.30.40", "100.64.0.1", "::ffff:127.0.0.1", "fc00::1", "fe80::1"].map((address):
    [string, SoundDownloadTransport, RegExp] => [address, {
      resolve: async () => [pinned, { address, family: address.includes(":") ? 6 : 4 }],
      request: async () => assert.fail("non-public DNS answer must prevent a request"),
    }, /download_non_public_address/]),
  ];
  for (const [name, network, reason, invalidHost] of cases) await t.test(name, async (t) => {
    const entry = pack();
    if (invalidHost) entry.assets[0].url = entry.assets[0].url.replace(host, invalidHost);
    const f = await fixture(t, index(entry));
    const installer = new SoundInstaller({ root: f.root, test: { indexPath: f.indexPath, transport: network } });
    await assert.rejects(install(installer), reason);
    if (existsSync(f.root)) assert.deepEqual(await readdir(f.root), []);
  });
});

test("size, digest failures and cancelled transfers leave no residue and can retry", async (t) => {
  const f = await fixture(t);
  let payload = Buffer.from("too short");
  const installer = new SoundInstaller({ root: f.root, test: { indexPath: f.indexPath,
    transport: transport(async () => ({ status: 200, body: stream(payload) })) } });
  await assert.rejects(install(installer), /asset_size_mismatch/);
  assert.deepEqual(await readdir(f.root), []);
  payload = Buffer.alloc(bytes.length, 42);
  await assert.rejects(install(installer), /asset_sha256_mismatch/);
  assert.deepEqual(await readdir(f.root), []);
  const cancel = new AbortController();
  const cancelled = new SoundInstaller({ root: f.root, test: { indexPath: f.indexPath,
    transport: transport(async () => {
      const body = new Readable({ read() {} });
      setTimeout(() => cancel.abort(), 25);
      return { status: 200, body };
    }) } });
  await assert.rejects(install(cancelled, "test_pack", cancel.signal));
  assert.deepEqual(await readdir(f.root), []);
  payload = bytes;
  assert.equal((await install(installer)).status, "local_ready");
});

test("shared cache survives concurrent publication and is verified on every reuse", async (t) => {
  const f = await fixture(t, index(pack(), pack(asset(bytes), "second")));
  const options = { root: f.root, test: { indexPath: f.indexPath, transport: transport() } };
  const a = new SoundInstaller(options);
  const b = new SoundInstaller(options);
  const results = await Promise.all([install(a), install(b), install(a, "second")]);
  assert.deepEqual(results.map(({ status }) => status), ["local_ready", "local_ready", "local_ready"]);
  assert.deepEqual(await readdir(join(f.root, "registry_blobs")), [hash(bytes)]);
  const blob = join(f.root, "registry_blobs", hash(bytes), "payload.sf2");
  const first = await lstat(blob);
  const noNetwork = new SoundInstaller({ root: f.root, test: { indexPath: f.indexPath,
    transport: transport(async () => assert.fail("cache hit downloaded again")) } });
  await install(noNetwork);
  assert.equal((await lstat(blob)).ino, first.ino);
  await writeFile(blob, Buffer.alloc(bytes.length));
  await assert.rejects(install(noNetwork), /asset_sha256_mismatch/);
  assert.equal((await noNetwork.catalog("test"))[0].status, "recovery_needed");
  assert.deepEqual((await readdir(f.root)).sort(), ["registry_blobs", "second", "test_pack"]);
});

function tar(members: Array<{ path: string; body?: Buffer; type?: string }>) {
  const chunks: Buffer[] = [];
  for (const { path, body = Buffer.alloc(0), type = "0" } of members) {
    const header = Buffer.alloc(512);
    header.write(path);
    header.write("0000600\0", 100);
    header.write(body.length.toString(8).padStart(11, "0") + "\0", 124);
    header.write("        ", 148);
    header.write(type, 156);
    if (type === "1" || type === "2") header.write("kit.json", 157);
    header.write("ustar\0", 257);
    header.write(header.reduce((sum, b) => sum + b, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    chunks.push(header, body, Buffer.alloc((512 - body.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]));
}

function zip(members: Array<{ path: string; body: Buffer; mode?: number }>) {
  const local: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  let directorySize = 0;
  for (const { path, body, mode = 0o100600 } of members) {
    const name = Buffer.from(path);
    const packed = deflateRawSync(body);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc32(body), 14);
    header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(body.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, packed);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(0x0314, 4);
    header.copy(record, 6, 4);
    record.writeUInt32LE((mode << 16) >>> 0, 38);
    record.writeUInt32LE(offset, 42);
    directory.push(record, name);
    directorySize += record.length + name.length;
    offset += header.length + name.length + packed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...directory, end]);
}

function archivePack(payload: Buffer, maxTotal = 128_000, filename = "fixtures.tar.gz"): OpenSoundPack {
  const download: OpenSoundAsset = { ...asset(payload, filename), kind: "archive",
    entry_relpath: "drums/kit.json", extraction: { max_total_bytes: maxTotal, max_file_bytes: maxTotal, max_entries: 16 } };
  return { ...pack(download, "fixture_archive"), sounds: [
    { sound_id: "fixture.kit", format: "wavkit", path: "drums/kit.json", asset_id: "fixture" },
    { sound_id: "fixture.sfz", format: "sfz", path: "keys/keys.sfz", asset_id: "fixture" },
  ], roles: {
    drums: { sound_id: "fixture.kit", preset_id: "wavkit.default", midi_channel: 9, timbre_tags: ["kit"] },
    harmony: { sound_id: "fixture.sfz", preset_id: "sfz.default", midi_channel: 0, timbre_tags: ["keys"] },
  } };
}

test("archive traversal, duplicates, link entries and expansion bombs leave no blobs", async (t) => {
  for (const [name, members, max, reason] of [
    ["traversal", [{ path: "../outside" }], 1024, /archive_unsafe/],
    ["duplicates", [{ path: "drums/kit.json" }, { path: "drums/kit.json" }], 1024, /duplicate/],
    ["symlink", [{ path: "drums/kit.json", type: "2" }], 1024, /member_type/],
    ["hardlink", [{ path: "drums/kit.json", type: "1" }], 1024, /member_type/],
    ["special file", [{ path: "fifo", type: "6" }], 1024, /member_type/],
    ["bomb", [{ path: "drums/kit.json", body: Buffer.alloc(8192) }], 128, /budget_exceeded/],
  ] as const) await t.test(name, async (t) => {
    const payload = tar([...members]);
    const entry = archivePack(payload, max);
    const f = await fixture(t, index(entry));
    const installer = new SoundInstaller({ root: f.root, test: { indexPath: f.indexPath,
      transport: transport(async () => ({ status: 200, body: stream(payload) })) } });
    await assert.rejects(install(installer, entry.pack_id), reason);
    assert.deepEqual(await readdir(f.root), []);
  });
});

test("ZIP extraction rejects unsafe entries and checks the extracted cache against the original archive", async (t) => {
  const kit = { path: "drums/kit.json", body: Buffer.from("{}") };
  const keys = { path: "keys/keys.sfz", body: Buffer.from("<region> sample=keys.wav") };
  const cases = [
    { label: "unsafe path", entries: [kit, { ...keys, path: "../outside" }], reason: /relative path|unsafe/u },
    { label: "symlink", entries: [kit, { ...keys, mode: 0o120777 }], reason: /member_type/u },
    { label: "budget", entries: [kit, { ...keys, body: Buffer.alloc(8192) }], reason: /budget_exceeded/u },
    { label: "valid", entries: [kit, keys] },
  ];
  for (const { label, entries, reason } of cases) await t.test(label, async (t) => {
    const payload = zip(entries);
    const entry = archivePack(payload, 1024, "kit.zip");
    const f = await fixture(t, index(entry));
    let requests = 0;
    const installer = new SoundInstaller({ root: f.root, test: { indexPath: f.indexPath,
      transport: transport(async () => { requests++; return { status: 200, body: stream(payload) }; }) } });
    if (reason) {
      await assert.rejects(install(installer, entry.pack_id), reason);
      assert.deepEqual(await readdir(f.root), []);
      return;
    }
    assert.equal((await install(installer, entry.pack_id)).status, "local_ready");
    assert.equal((await install(installer, entry.pack_id)).status, "local_ready");
    const cached = join(f.root, "registry_blobs", hash(payload), "files", keys.path);
    await writeFile(cached, Buffer.alloc(keys.body.length));
    await assert.rejects(install(installer, entry.pack_id), /archive_cache_mismatch/);
    assert.equal(requests, 1);
  });
});

test("uncertain registration and timeout reconcile bindings, presets and verified resource identity", async (t) => {
  const f = await fixture(t);
  const actions: unknown[] = [];
  let registered: any;
  let error: string | undefined = "partial_import_commit_uncertain";
  let mismatch = false;
  const installer = new SoundInstaller({ root: f.root, test: { indexPath: f.indexPath, transport: transport() },
    registration: { mode: "mcp", engine: "lite", call: async ({ action, path }) => {
      actions.push(action);
      if (action === "pack_import") {
        registered = JSON.parse(await readFile(String(path), "utf8"));
        if (!error) throw new Error("MCP timeout");
        return { status: "uncertain", error_code: error };
      }
      if (action === "pack_get") return { status: "succeeded", result: { pack: registered } };
      const [sound] = registered.sounds;
      return { status: "succeeded", result: { resources: [{ ...sound, availability: "available",
        tags: mismatch ? [] : sound.tags, presets: [{ preset_id: "sf2.b0.p0" }] }] } };
    } },
  });
  for (const outcome of [error, "pack_exists", undefined]) {
    actions.length = 0;
    error = outcome;
    assert.equal((await install(installer)).status, "registered");
    assert.deepEqual(actions, ["pack_import", "pack_get", "catalog"]);
  }
  mismatch = true;
  assert.equal((await install(installer)).status, "recovery_needed");
  assert.equal(existsSync(join(f.root, "registry_blobs", hash(bytes), "payload.sf2")), true);
});

function sampleWav() {
  const frames = 12000;
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(48000, 24);
  wav.writeUInt32LE(96000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) wav.writeInt16LE(Math.round(Math.sin(i * 0.04) * 12000 * (1 - i / frames)), 44 + i * 2);
  return wav;
}

test("cold-start Lite authorizes a fresh pack root and renders installed SF2, WavKit and SFZ", { timeout: 90_000 }, async (t) => {
  const { index: curated } = await loadOpenSoundIndex();
  const generalUserPath = resolve(import.meta.dirname, "../build/hq_sound_packs/assets/sf2/GeneralUser-GS.sf2");
  const generalUserSha = existsSync(generalUserPath) ? hash(await readFile(generalUserPath)) : "";
  const curatedGeneralUserPacks = curated.packs.filter((entry) => entry.assets.every((item) => item.sha256 === generalUserSha));
  const haveCurated = curatedGeneralUserPacks.length >= 2;
  const sf2Path = haveCurated ? generalUserPath : "/usr/share/soundfonts/FluidR3_GM.sf2";
  const sf2Packs = haveCurated ? curatedGeneralUserPacks : [pack(asset(await readFile(sf2Path)))];
  const payload = tar([
    { path: "drums/kit.json", body: Buffer.from(JSON.stringify({ name: "Test kit", version: 1, zones: [{ note: 36, sample: "kick.wav" }] })) },
    { path: "drums/kick.wav", body: sampleWav() },
    { path: "keys/keys.sfz", body: Buffer.from("#include \"region.sfz\"\n") },
    { path: "keys/region.sfz", body: Buffer.from("<region> sample=note.wav lokey=36 hikey=84 pitch_keycenter=c4\n") },
    { path: "keys/note.wav", body: sampleWav() },
  ]);
  const archive = archivePack(payload);
  const f = await fixture(t, { ...index(...sf2Packs, archive), allowed_hosts: [...curated.allowed_hosts, host] });
  assert.equal(existsSync(f.root), false);
  const engine = musicEngineEnv({ ...process.env, HME_ENGINE_KIND: "lite" });
  const { port } = await connectTuiMcp(f.dir, { kind: "lite", backend: "dummy", binary: engine.HME_BINARY }, "v2", undefined, [], {}, f.root);
  t.after(() => port.close());
  assert.deepEqual([...await port.connect()].sort(), [...V2_MUSIC_TOOL_NAMES].sort());
  assert.deepEqual(await readdir(f.root), []);
  let downloaded = 0;
  let sequence = 0;
  const invoke = (operation: CapabilityOperation, input: Record<string, unknown>) =>
    port.invoke({ operation, operation_id: "v42:" + ++sequence, input });
  const call = async (operation: CapabilityOperation, input: Record<string, unknown>) => {
    const response = await invoke(operation, input);
    assert.equal(response.status, "succeeded", JSON.stringify({ operation, input, response }));
    return response.result as any;
  };
  const memory = new MusicInvariantsMemory();
  const before = memory.snapshot();
  const installer = new SoundInstaller({ root: f.root, test: { indexPath: f.indexPath,
    transport: transport(async (url) => { downloaded++; return { status: 200,
      body: url.pathname.endsWith(".sf2") ? createReadStream(sf2Path) : stream(payload) }; }) },
    registration: { mode: "mcp", engine: "lite", call: (input) => invoke("sound", input) },
  });
  for (const entry of [...sf2Packs, archive]) {
    assert.equal((await install(installer, entry.pack_id)).status, "registered", entry.pack_id);
    assert.equal((await install(installer, entry.pack_id)).status, "registered", "idempotent " + entry.pack_id);
  }
  assert.equal(downloaded, 2);
  assert.ok((await installer.catalog("")).every(({ status }) => status === "registered"));
  assert.deepEqual(memory.snapshot(), before);
  assert.equal(existsSync(join(f.root, "assets")), false);
  if (haveCurated) {
    const resources = (await call("sound", { action: "catalog" })).resources;
    const presets = resources.find(({ sound_id }: { sound_id: string }) => sound_id === "oss.rock.sf2").presets;
    for (const preset of ["sf2.b128.p16", "sf2.b128.p0", "sf2.b0.p29", "sf2.b0.p30", "sf2.b0.p34", "sf2.b0.p18", "sf2.b0.p0"]) {
      assert.ok(presets.some(({ preset_id }: { preset_id: string }) => preset_id === preset), preset);
    }
  }
  await call("project", { action: "create", name: "Installer E2E" });
  for (const entry of [sf2Packs[0], archive]) {
    const tracks: Record<string, string> = {};
    for (const [role, binding] of Object.entries(entry.roles)) {
      const { track_id } = await call("arrange", { action: "create_track", name: entry.pack_id + "_" + role, kind: "midi" });
      tracks[track_id] = role;
      await call("arrange", { action: "edit_midi", track_id, notes: [{ start: 0, length: 0.75, pitch: role === "drums" ? 36 : 60,
        velocity: 86, channel: binding.midi_channel }] });
    }
    await call("sound", { action: "pack_apply", pack_id: entry.pack_id, track_role_map: tracks, apply_default_mix: false });
    for (const [track_id, role] of Object.entries(tracks)) {
      const artifact = "artifacts/" + entry.pack_id + "_" + role + ".wav";
      await call("audition_render", { action: "export_stem", track_id, artifact, start_bar: 0, end_bar: 1 });
      const rendered = await call("analyze", { mode: "audio", artifact });
      assert.equal(rendered.non_silent, true, artifact);
      assert.equal(rendered.clipped_samples, 0, artifact);
    }
  }
});
