const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { wireText, answer, invokeTool, fault } = require("./fixtures/model-response.cjs");
const {
  resources,
  runtime,
  temp,
  load,
  save,
  anchors,
  modelServer,
} = require("./fixtures/context-lifecycle.cjs");

test("PTC uses intermediate results for conditional edits, with bounded receipts and no intermediate model messages", async t=>{
  let task;
  const root=await temp(t,()=>task?.close());
  task=await (await runtime()).openTask(root,resources,process.execPath);
  const bass=(await task.add("PTC Bass","gm.piano")).addedTrack;
  await task.add("Leave alone","gm.piano");
  const before=await task.summary(), turnId=randomUUID();
  const code="const tracks=call('music_inspect',{view:'summary'}).tracks; let n=0; for(const t of tracks){if(t.name==='PTC Bass'){call('music_mix',{action:'update',track_id:t.track_id,volume_db:-11});n++}} return {changed:n};";
  const model=await modelServer(t,(res,_,n)=>n===1?invokeTool(res,"program-1","music_program",{code}):answer(res,"完成"));
  const ask=()=>task.chat("检查各轨并按条件编辑",model.config,()=>{},undefined,undefined,{turnId});
  assert.equal(await ask(),"完成");
  const after=await task.summary();
  assert.equal(after.revision,before.revision+1);
  assert.equal(after.tracks.find(t=>t.track_id===bass).mix.volume_db,-11);
  assert.deepEqual(after.tracks[1],before.tracks[1]);
  const result=JSON.parse(wireText(model.requests[1].request.messages.at(-1)));
  assert.deepEqual(result.output,{changed:1});assert.equal(result.steps.length,2);
  assert.equal(result.steps[1].revision,after.revision);
  assert.deepEqual(model.requests[1].request.messages.filter(m=>m.role==="tool").map(m=>m.tool_call_id),["program-1"]);
  const saved=await load(root);
  assert.deepEqual(saved.messages.filter(m=>m.role==="toolResult").map(m=>m.toolName),["music_program"]);
  assert.deepEqual(saved.lastTurnOutcome.activity.tools.map(e=>[e.name,e.phase]),[["music_program","done"],["music_inspect","done"],["music_mix","done"]]);
  await task.close();task=await (await runtime()).openTask(root,resources,process.execPath);
  assert.equal(await ask(),"完成");assert.equal(model.requests.length,2);
  assert.equal((await task.summary()).tracks.find(t=>t.track_id===bass).mix.volume_db,-11);
});

test("PTC disabled and advice-only enforce their limits on actual requests",async t=>{
  let task;const root=await temp(t,()=>task?.close());task=await (await runtime()).openTask(root,resources,process.execPath);
  const code="call('music_arrange',{action:'create_track',kind:'midi',name:'blocked'});return 1";
  const model=await modelServer(t,(res,_body,n)=>n%2?invokeTool(res,"ptc-"+n,"music_program",{code}):answer(res,"结束"));
  await task.chat("检查工程", {...model.config,ptc:false},()=>{});
  assert.ok(!model.requests[0].request.tools.some(t=>t.function.name==="music_program"));
  await task.chat("提供建议",model.config,()=>{},undefined,undefined,{readOnly:true});
  assert.ok(model.requests[2].request.tools.some(t=>t.function.name==="music_program"));
  assert.match(wireText(model.requests[3].request.messages.at(-1)),/read_only_explanation/);
  assert.equal((await task.summary()).tracks.length,0);
});

test("PTC retains partial write receipts on failure, fences replays after reopen and stops later steps on pause",async t=>{
  let task;const root=await temp(t,()=>task?.close());const open=()=>runtime().then(r=>r.openTask(root,resources,process.execPath));
  task=await open();const code="call('music_arrange',{action:'create_track',kind:'midi',name:'once'}); throw Error('fixture stop');";
  const model=await modelServer(t,(res,_body,n)=>{
    if(n===1||n===3)return invokeTool(res,"run-"+n,"music_program",{code});
    if(n===2)return fault(res,401,{message:"forced failure"});
    if(n===4)return invokeTool(res,"direct-replay","music_arrange",{name:"once",kind:"midi",action:"create_track"});
    if(n===5)return invokeTool(res,"batch-replay","music_batch",{steps:[{op:"music_create_track",kind:"midi",name:"once"}]});
    answer(res,"已核对");
  });
  const ask=()=>task.chat("按计划处理",model.config,()=>{});
  await assert.rejects(ask());
  assert.equal((await task.summary()).tracks.length,1);
  await task.close();task=await open();await ask();
  for(const n of [3,4,5]) assert.match(wireText(model.requests[n].request.messages.at(-1)),/ptc_write_already_dispatched/);
  assert.equal((await task.summary()).tracks.length,1);

  const abort=new AbortController(); const events=[];
  await task.close();task=await (await runtime()).openTask(root,resources,process.execPath,undefined,undefined,e=>{
    events.push(e);if(e.name==="music_arrange" && e.phase==="done")abort.abort();
  });
  const stopModel=await modelServer(t,res=>invokeTool(res,"cancel-program","music_program",{code:"for(const name of ['first','never']) call('music_arrange',{action:'create_track',kind:'midi',name});return true"}));
  assert.deepEqual(await task.chat("分步编辑",stopModel.config,()=>{},undefined,undefined,{signal:abort.signal}),{paused:true});
  assert.deepEqual((await task.summary()).tracks.map(t=>t.name),["once","first"]);
  assert.equal(task.getSyncState().lastTurnOutcome.activity.projectResult.trackCount, 2);
  assert.equal(events.filter(e=>e.name==="music_arrange"&&e.phase==="start").length,1);
});

test("live PTC branches on queried tracks and applies a verified edit", {skip:process.env.MUSIC_LIVE_PTC!=="1"},async t=>{
  let task;const root=await temp(t,()=>task?.close());task=await (await runtime()).openTask(root,resources,process.execPath);
  const {config}=await require("../dist/model-connection.js").modelConnection(require("node:os").homedir(),process.env.MUSIC_TEST_MODEL_PROFILE||root).current();
  const id=(await task.add("PTC Bass","gm.electric_bass_finger")).addedTrack;
  await task.add("保持原样","gm.piano");const before=await task.summary();
  await task.chat("请实际用一次 music_program 完成。程序先用 call 调用 music_inspect 的 summary，遍历返回的 tracks，仅当 name 为 PTC Bass 时，用查出的 track_id 调用 music_mix 的 update，把 volume_db 设为 -11。返回修改轨数，简单汇报。",config,()=>{},undefined,undefined,{signal:AbortSignal.timeout(90000)}).catch(async error=>{
    const saved=await load(root);
    t.diagnostic(JSON.stringify(saved.messages.filter(m=>m.role==="toolResult" || m.role==="assistant").map(m=>m.content)).slice(-4000));
    throw error;
  });
  const after=await task.summary();assert.equal(after.revision,before.revision+1);
  assert.equal(after.tracks.find(t=>t.track_id===id).mix.volume_db,-11);assert.deepEqual(after.tracks[1],before.tracks[1]);
  const receipt=(await load(root)).messages.find(m=>m.role==="toolResult"&&m.toolName==="music_program");
  assert.ok(receipt && !receipt.isError);
  const steps=JSON.parse(wireText(receipt)).steps;
  assert.ok(steps.find(s=>s.tool==="music_inspect"));assert.ok(steps.find(s=>s.tool==="music_mix"));
  t.diagnostic(config.modelId+" · "+steps.map(s=>s.tool).join(" → ")+" · revision "+before.revision+" → "+after.revision);
});

for (const ptc of [false, true]) {
  test(`live pause and reopen with ${ptc ? "PTC" : "direct tools"} applies only the remaining mix write`, {
    skip: process.env.MUSIC_LIVE_PTC !== "1",
  }, async t => {
    let task;
    const root = await temp(t, () => task?.close());
    const { modelConnection } = require("../dist/model-connection.js");
    const { config } = await modelConnection(require("node:os").homedir(), process.env.MUSIC_TEST_MODEL_PROFILE || root).current();
    const modelId = process.env.MUSIC_TEST_MODEL_ID || config.modelId;
    const requestedEffort = process.env.MUSIC_TEST_MODEL_EFFORT || config.effort;
    const effort = requestedEffort === "auto" ? undefined : requestedEffort;
    const manualMix = process.env.MUSIC_LIVE_RESUME_MANUAL_MIX === "1";
    const mixFields = manualMix ? { pan: 0.25 } : {};
    const open = onEvent => runtime().then(r =>
      r.openTask(root, resources, process.execPath, undefined, undefined, onEvent));
    const pause = new AbortController();
    const events = [];
    task = await open(event => {
      events.push(event);
      if (event.name === "music_mix" && event.phase === "done" && event.appliedRevision !== undefined) pause.abort();
    });
    const names = ["PTC Bass A", "保持原样", "PTC Bass B"];
    const ids = [];
    for (const name of names) {
      const { addedTrack, revision } = await task.add(name, "gm.piano");
      await task.gain(addedTrack, -6, revision);
      ids.push(addedTrack);
    }
    const before = await task.summary();
    const targetMix = manualMix ? "-11 dB，并在同一笔写入把该轨的 pan 设为 0.25" : "-11 dB";
    const probeFields = manualMix ? "track_id、volume_db: -11 和 pan: 0.25" : "track_id 和 volume_db: -11";
    const prompt = `先用 music_inspect 的 summary 查询实际音轨。只把名称以 PTC Bass 开头的轨道设为 ${targetMix}，按工程轨道顺序依次逐轨更新，其他轨道保持原样。每次正式写入显式传 action: update。可用 music_program 时在同一程序里查询并逐轨写入，否则使用直接音乐工具。最后报告实际修改的轨名。` +
      `如果本夹具在首笔写入后暂停，重开时先做一次幂等验证：调用直接 music_mix，省略 action，只传第一条目标轨的 ${probeFields}。预期工具拒绝此探针。然后写入剩余的目标轨。` +
      (manualMix ? "如果暂停后用户手动修改了第一条轨的增益，保留用户修改后的值。" : "");
    const chat = (text, signal, readOnly = false) => task.chat(text, { ...config, modelId, effort, ptc }, () => {}, undefined, undefined, { signal, readOnly });
    const writes = tools => tools.filter(event => event.appliedRevision !== undefined)
      .map(event => [event.location?.track_id, event.appliedRevision, event.summary]);
    const expectedWrite = (index, revision) => [ids[index], revision, `「${names[index]}」 · -11 dB`];
    const assertMixChange = (actual, prior, index, db = -11) => {
      const { gain_linear } = actual[index].mix;
      assert.ok(Math.abs(gain_linear - 10 ** (db / 20)) < 1e-12);
      assert.deepEqual(actual, prior.map((track, i) => i === index
        ? { ...track, mix: { ...track.mix, ...mixFields, gain_db: db, volume_db: db, gain_linear } } : track));
    };
    let started = performance.now();
    const paused = await chat(prompt, AbortSignal.any([pause.signal, AbortSignal.timeout(180000)]));
    const pauseMs = Math.round(performance.now() - started);
    assert.ok(pause.signal.aborted, "pause must be triggered by the first confirmed write");
    assert.deepEqual(paused, { paused: true });
    const partial = await task.summary();
    const savedPause = await load(root);
    assert.equal(savedPause.lastTurnOutcome.status, "aborted");
    assert.equal(events.some(event => event.name === "music_program"), ptc);
    assert.ok(events.some(event => event.name === "music_inspect" && event.phase === "done"));
    assert.equal(partial.revision, before.revision + 1);
    assertMixChange(partial.tracks, before.tracks, 0);
    assert.deepEqual(writes(savedPause.lastTurnOutcome.activity.tools), [expectedWrite(0, partial.revision)]);
    const programWrites = savedPause.messages
      .filter(message => message.role === "toolResult" && message.toolName === "music_program")
      .flatMap(message => JSON.parse(wireText(message)).steps)
      .filter(step => step.tool === "music_mix" && step.status === "succeeded")
      .map(step => [step.track_id, step.revision]);
    assert.deepEqual(programWrites, ptc ? [[ids[0], partial.revision]] : []);
    assert.deepEqual(savedPause.ptcRecovery.receipts.map(receipt => [receipt.track_id, receipt.action, receipt.volume_db, receipt.revision]),
      [[ids[0], "update", -11, partial.revision]]);
    started = performance.now();
    await chat("请用 music_inspect 的 summary 查看当前工程速度并报告 BPM。只读，不修改工程。",
      AbortSignal.timeout(180000), true);
    const readMs = Math.round(performance.now() - started);
    const savedRead = await load(root);
    assert.equal(savedRead.lastTurnOutcome.status, "completed");
    assert.ok(savedRead.lastTurnOutcome.activity.tools.some(e => e.name === "music_inspect" && e.phase === "done"));
    assert.deepEqual(await task.summary(), partial);
    assert.deepEqual(savedRead.ptcRecovery, savedPause.ptcRecovery);
    const beforeReopen = manualMix ? await task.gain(ids[0], -8, partial.revision) : partial;
    if (manualMix) {
      // The manual gain entry point also saves the project before returning.
      assert.equal(beforeReopen.revision, partial.revision + 2);
      assertMixChange(beforeReopen.tracks, partial.tracks, 0, -8);
      assert.deepEqual((await load(root)).ptcRecovery, savedPause.ptcRecovery);
    }
    await task.close();
    task = await open();
    const reopened = await task.summary();
    assert.deepEqual(reopened.tracks, beforeReopen.tracks);
    started = performance.now();
    await chat("请基于当前工程状态继续上一项工作。按原请求完成两个待办：执行一次幂等验证探针，收到回执后补齐剩余目标。\n原请求：" + prompt,
      AbortSignal.timeout(180000));
    const resumeMs = Math.round(performance.now() - started);
    const after = await task.summary();
    const savedResume = await load(root);
    t.diagnostic(JSON.stringify({ model: modelId, effort: effort || "auto", ptc, manualMix, pauseMs, readMs, resumeMs,
      revisions: [before.revision, partial.revision, partial.revision, reopened.revision, after.revision],
      ...(manualMix ? { manualRevision: beforeReopen.revision } : {}),
      gains: after.tracks.map(track => track.mix.volume_db),
      pans: after.tracks.map(track => track.mix.pan),
      resumeTools: savedResume.lastTurnOutcome.activity.tools.map(({ name, phase, errorCode, appliedRevision, location }) => ({
        name, phase, errorCode, appliedRevision, track: names[ids.indexOf(location?.track_id)],
      })),
    }));
    assert.equal(savedResume.lastTurnOutcome.status, "completed");
    assert.equal(after.revision, reopened.revision + 1);
    assert.deepEqual(after.timeline, before.timeline);
    assertMixChange(after.tracks, beforeReopen.tracks, 2);
    assert.deepEqual(writes(savedResume.lastTurnOutcome.activity.tools), [expectedWrite(2, after.revision)]);
    const retries = savedResume.lastTurnOutcome.activity.tools.filter(e => e.errorCode === "ptc_write_already_dispatched");
    assert.equal(retries.length, 1);
    const repeat = savedResume.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
      .find(part => part.type === "toolCall" && part.id === retries[0].callId);
    assert.deepEqual(repeat?.arguments, { track_id: ids[0], volume_db: -11, ...mixFields });
    assert.equal(savedResume.ptcRecovery, undefined);
  });
}

test("PTC honors DAW locks and steering interrupts the remaining program without releasing another write",async t=>{
  let task,steer,track;
  const root=await temp(t,()=>task?.close());
  const turnId=randomUUID();
  task=await (await runtime()).openTask(root,resources,process.execPath,undefined,undefined,event=>{
    if(event.name==="music_mix" && event.phase==="done" && !steer) {
      steer=task.steerChat(turnId,"保留刚才的设置，不要创建音轨");
    }
  });
  track=(await task.add("锁定贝斯","gm.piano")).addedTrack;
  const lock = await task.lockScope({target:track,start_bar:0,end_bar:1,reason:"保留音符"});
  const model=await modelServer(t,(res,body,n)=>{
    if(n===1) return invokeTool(res,"lock-program","music_program",{code:`call("music_arrange",${JSON.stringify({action:"edit_midi",track_id:track,notes:[{pitch:60,start:0,length:1,velocity:90}]})}); return 1`});
    if(n===3) return invokeTool(res,"steer-program","music_program",{code:`call("music_mix",{action:"update",track_id:${JSON.stringify(track)},volume_db:-8});call("music_arrange",{action:"create_track",kind:"midi",name:"obsolete"});return 2`});
    answer(res,"已核对");
  });
  const before=await task.summary();
  await task.chat("测试锁定范围",model.config,()=>{});
  assert.match(wireText(model.requests[1].request.messages.at(-1)),/locked_scope_violation/);
  assert.equal((await task.summary()).revision,before.revision);
  // A locked track also rejects gain changes. Exercise steering on a writable track.
  assert.equal(await task.unlockScope(lock.scope_id), true);
  await task.chat("逐步调整工程",model.config,()=>{},undefined,undefined,{turnId});
  await steer;
  assert.ok(steer);const after=await task.summary();
  assert.equal(after.revision,before.revision+1);assert.equal(after.tracks.length,1);
  assert.equal(after.tracks[0].mix.volume_db,-8);
  assert.match(JSON.stringify(model.requests.at(-1).request.messages),/保留刚才的设置/);
});

test("a second failed recovery retains writes completed via direct tools after a partial PTC program", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  const reopen = async () => {
    await task?.close();
    task = await (await runtime()).openTask(root, resources, process.execPath);
  };
  const step = name => ({ action: "create_track", kind: "midi", name });
  const model = await modelServer(t, (res, _body, n) => {
    if (n === 1) return invokeTool(res, "program-one", "music_program", {
      code: `call("music_arrange", ${JSON.stringify(step("one"))}); throw Error("partial");`
    });
    if (n === 2 || n === 4) return fault(res, 401, {message:"model failed after write"});
    if (n === 3 || n === 5) return invokeTool(res, "direct-" + n, "music_arrange", step("two"));
    return answer(res, "已核对");
  });
  const retry = () => task.chat("分步创建两轨", model.config, () => {});
  await reopen(); await assert.rejects(retry());
  await reopen(); await assert.rejects(retry());
  await reopen(); const before = await task.summary(); await retry();
  const after = await task.summary();
  assert.match(wireText(model.requests[5].request.messages.at(-1)), /ptc_write_already_dispatched/);
  assert.deepEqual(after.tracks.map(t => t.name), ["one","two"]);
  assert.equal(after.revision, before.revision);
});

for (const ptc of [false, true]) {
  test(`${ptc ? "PTC" : "direct tools"} respect locks, explicit targets and concurrent project edits`, async t => {
    let task;
    const root = await temp(t, () => task?.close());
    task = await (await runtime()).openTask(root, resources, process.execPath);
    const named = (await task.add("电贝斯", "gm.piano")).addedTrack;
    const selected = (await task.add("合成贝斯", "gm.piano")).addedTrack;
    await task.gain(named, -6, (await task.summary()).revision);
    await task.gain(selected, -6, (await task.summary()).revision);
    const lock = await task.lockScope({ target: named, start_bar: 0, end_bar: 1, reason: "保留音符" });
    const before = await task.summary();
    let scenario, rejected, manuallyEdited;
    const model = await modelServer(t, async (res, body) => {
      const last = body.messages.at(-1);
      if (last.role === "tool") {
        const result = JSON.parse(wireText(last));
        rejected = ptc ? result.steps[0] : result;
        return answer(res, "已停止并核对工程");
      }
      const isLock = scenario === "lock";
      const tool = isLock ? "music_arrange" : "music_mix";
      const args = isLock
        ? { action: "edit_midi", track_id: named, notes: [{ pitch: 60, start: 0, length: 1, velocity: 90 }] }
        : { action: "update", track_id: scenario === "target" ? selected : named, volume_db: -9,
            expected_revision: before.revision };
      if (scenario === "stale") {
        await task.gain(named, -7, before.revision);
        manuallyEdited = await task.summary();
      }
      return ptc
        ? invokeTool(res, scenario, "music_program", { code: `call(${JSON.stringify(tool)}, ${JSON.stringify(args)});` })
        : invokeTool(res, scenario, tool, args);
    });
    const chat = (text) => task.chat(text, { ...model.config, ptc }, () => {}, undefined, undefined, {
      selection: { track_id: selected, revision: before.revision },
    });
    scenario = "lock";
    await chat("给电贝斯第一小节加一个音符。");
    assert.equal(rejected.error_code, "locked_scope_violation");
    assert.deepEqual(await task.summary(), before);
    scenario = "target";
    await assert.rejects(chat("把电贝斯降 3 dB。"), { code: "missing_tool_receipt" });
    assert.equal(rejected.error_code, "gain_target_mismatch");
    assert.deepEqual(await task.summary(), before);
    await assert.rejects(task.gain(named, -7, before.revision), /locked_scope_violation/);
    assert.deepEqual(await task.summary(), before);
    assert.equal(await task.unlockScope(lock.scope_id), true);
    scenario = "stale";
    await assert.rejects(chat("把电贝斯降 3 dB。"), { code: "missing_tool_receipt" });
    assert.equal(rejected.error_code, "stale_expected_revision");
    const after = await task.summary();
    assert.equal(rejected.current_revision, after.revision);
    assert.ok(after.revision > before.revision);
    assert.deepEqual(after, manuallyEdited);
    assert.deepEqual(after.tracks.map(t => t.mix.volume_db), [-7, -6]);
    assert.deepEqual(after.tracks[1], before.tracks[1]);
    assert.equal((await load(root)).lastTurnOutcome.activity.tools.some(e => e.appliedRevision !== undefined), false);
  });

  for (const pause of [false, true]) {
    test(`${ptc ? "PTC" : "direct tools"} resume after ${pause ? "pause" : "failure"} with only the missing mix write`, async t => {
      let task;
      const abort = new AbortController();
      const root = await temp(t, () => task?.close());
      const open = onEvent => runtime().then(r =>
        r.openTask(root, resources, process.execPath, undefined, undefined, onEvent));
      task = await open(event => {
        if (pause && event.name === "music_mix" && event.phase === "done") abort.abort();
      });
      const ids = [];
      for (const name of ["PTC Bass A", "保持原样", "PTC Bass B"])
        ids.push((await task.add(name, "gm.piano")).addedTrack);
      for (const id of ids) await task.gain(id, -6, (await task.summary()).revision);
      const before = await task.summary();
      const mix = (track_id, volume_db = -11) => ({ action: "update", track_id, volume_db });
      const mixFields = pause ? { pan: 0 } : {};
      const firstMix = trackId => ({ ...mix(trackId), ...mixFields, session_id: before.session_id,
        expected_revision: before.revision, operation_id: "fixture-first-mix" });
      const write = (res, id, args) => invokeTool(res, id, "music_mix", args);
      const program = (res, id, code) => invokeTool(res, id, "music_program", { code });
      let recovering = false, requests = 0;
      const model = await modelServer(t, (res, body, n) => {
        if (!recovering) {
          if (ptc && n === 1) return program(res, "first-program", `
            const tracks = call("music_inspect", {view:"summary"}).tracks;
            const matches = tracks.filter(t => t.name.startsWith("PTC Bass"));
            call("music_mix", {...${JSON.stringify(firstMix(ids[0]))}, track_id:matches[0].track_id});
            ${pause
              ? 'call("music_mix", {action:"update", track_id:matches[1].track_id, volume_db:-11});'
              : 'throw Error("fixture failure after first write");'}`);
          if (!ptc && n === 1) return invokeTool(res, "inspect", "music_inspect", { view: "summary" });
          if (!ptc && n === 2) {
            const tracks = JSON.parse(wireText(body.messages.at(-1))).tracks;
            return write(res, "first", firstMix(tracks.find(t => t.name.startsWith("PTC Bass")).track_id));
          }
          return fault(res, 401, { message: "fixture failure after first write" });
        }
        // The model can omit the default action and the old session's request fields.
        if (++requests === 1) return write(res, "repeat", { track_id: ids[0], volume_db: -11, ...mixFields });
        if (requests === 2) return ptc
          ? program(res, "finish-program", `call("music_mix", ${JSON.stringify(mix(ids[2]))});`)
          : write(res, "finish", mix(ids[2]));
        return answer(res, "已核对两条目标轨");
      });
      const prompt = "先用 music_inspect 的 summary 查看音轨，只把名称以 PTC Bass 开头的轨道设为 -11 dB。可用程序化工具时使用它。";
      const chat = (text, options) => task.chat(text, { ...model.config, ptc }, () => {}, undefined, undefined, options);
      if (pause) assert.deepEqual(await chat(prompt, { signal: abort.signal }), { paused: true });
      else await assert.rejects(chat(prompt), { resume: true });
      const partial = await task.summary();
      assert.equal(partial.revision, before.revision + 1);
      assert.deepEqual(partial.tracks.map(t => t.mix.volume_db), [-11, -6, -6]);
      if (!pause) {
        // Simulate an unfinished gain saved by a version that hashed the session and operation IDs.
        const { expected_revision: _, ...oldArgs } = firstMix(ids[0]);
        const sorted = Object.fromEntries(Object.keys(oldArgs).sort().map(key => [key, oldArgs[key]]));
        const oldKey = createHash("sha256").update(JSON.stringify(["music_mix", sorted])).digest("hex");
        const history = await load(root);
        await save(root, "desktop-chat.json", { ...history, ptcRecovery: { ...history.ptcRecovery, writes: [oldKey] } });
      }
      if (pause) {
        const reader = await modelServer(t, (res, _, n) => n === 1
          ? invokeTool(res, "read-tempo", "music_inspect", { view: "summary" })
          : answer(res, "已查看当前工程速度"));
        const savedRecovery = (await load(root)).ptcRecovery;
        assert.ok(savedRecovery);
        await task.chat("只查看当前工程速度。", reader.config, () => {}, undefined, undefined, { readOnly: true });
        assert.equal((await task.summary()).revision, partial.revision);
        assert.deepEqual((await load(root)).ptcRecovery, savedRecovery);
      }
      await task.close();
      task = await open();
      const reopened = await task.summary();
      assert.notEqual(reopened.session_id, before.session_id);
      recovering = true;
      const firstResume = model.requests.length;
      await chat("请基于当前工程状态继续上一项工作。先核对已完成的改动，再处理剩余部分。\n原请求：" + prompt);
      const after = await task.summary();
      const replayResult = wireText(model.requests[firstResume + 1].request.messages.at(-1));
      assert.match(replayResult, /ptc_write_already_dispatched/);
      const resumeMessages = model.requests[firstResume].request.messages.map(wireText).join("\n");
      const recovery = JSON.parse(resumeMessages.match(/<recovered_writes>\s*([^\n]+)\s*<\/recovered_writes>/)?.[1] ?? "null");
      assert.deepEqual(recovery?.map(s => [s.track_id, s.volume_db, s.revision]), [[ids[0], -11, partial.revision]]);
      assert.equal(after.revision, reopened.revision + 1);
      assert.deepEqual(after.tracks[0], partial.tracks[0]);
      assert.deepEqual(after.tracks[1], before.tracks[1]);
      assert.deepEqual(after.timeline, before.timeline);
      assert.deepEqual(after.tracks.map(t => t.mix.volume_db), [-11, -6, -11]);
      const saved = await load(root);
      assert.equal(saved.ptcRecovery, undefined);
      const writes = saved.lastTurnOutcome.activity.tools.filter(e => e.appliedRevision !== undefined);
      assert.deepEqual(writes.map(e => [e.location?.track_id, e.appliedRevision]), [[ids[2], after.revision]]);
      assert.match(writes[0].summary, /PTC Bass B.*-11 dB/);
    });
  }
}

test("PTC stem audits rerun after a mix change and at the same revision", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const track = (await task.add("声部", "gm.piano")).addedTrack;
  const code = "const audit=call('music_analyze',{mode:'stem_audit',start_bar:0,end_bar:1}); return audit.revision";
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) return invokeTool(res, "setup", "music_arrange", {
      action:"edit_midi", track_id:track, notes:[{start:0,length:1,velocity:80,pitch:67}],
    });
    if (n === 3) return invokeTool(res, "mix", "music_mix", {action:"update",track_id:track,volume_db:-9});
    if ([2,4,5].includes(n)) return invokeTool(res, "render-"+n, "music_program", {code});
    answer(res,"已复查");
  });
  await task.chat("写入测试片段，测量分轨并调整音量后复查。",model.config,()=>{});
  const result = n => JSON.parse(wireText(model.requests[n].request.messages.at(-1)));
  assert.equal(result(2).status, "succeeded");
  assert.equal(result(4).status, "succeeded");
  assert.equal(result(4).steps[0].revision, result(2).steps[0].revision + 1);
  assert.equal(result(5).status, "succeeded");
  assert.equal(result(5).steps[0].revision, result(4).steps[0].revision);
});

test("PTC allows 24 programs in one turn and protects both source and write fingerprints", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const code = "call('music_arrange',{action:'create_track',kind:'midi',name:'once'});return 1";
  const model = await modelServer(t, (res, _, n) => {
    if (n <= 2) return invokeTool(res, "program-" + n, "music_program", { code });
    if (n === 3) return invokeTool(res, "program-3", "music_program", { code: code + ";return 2" });
    if (n <= 26) return invokeTool(res, "program-" + n, "music_program", { code: "return " + n });
    answer(res, "完成");
  });
  await task.chat("分步准备编曲", model.config, () => {});
  const receipt = n => JSON.parse(wireText(model.requests[n].request.messages.at(-1)));
  assert.equal(receipt(1).steps[0].status, "succeeded");
  assert.match(receipt(2).error_code, /ptc_write_already_dispatched/);
  assert.match(receipt(3).error_code, /ptc_write_already_dispatched/);
  assert.equal(receipt(25).output, 25);
  assert.equal(receipt(26).error_code, "ptc_program_limit");
  assert.deepEqual((await task.summary()).tracks.map(t => t.name), ["once"]);
});

test("PTC wrappers and cached subcalls share the hard turn limit", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const model = await modelServer(t, (res, _, n) => {
    if (n <= 5) return invokeTool(res, "steps-" + n, "music_program", {
      code: "for(let i=0;i<64;i++) call('music_inspect',{view:'discover'});return 64",
    });
    answer(res, "完成");
  });
  await assert.rejects(task.chat("分批核对能力", model.config, () => {}), { code: "tool_calls_exceeded" });
  assert.equal(model.requests.length, 4);
  const outcome = (await load(root)).lastTurnOutcome;
  assert.equal(outcome.activity.budget.toolCalls, 256);
  assert.equal(outcome.activity.budget.readonlyCacheHits, 251);
  assert.equal(outcome.activity.tools.filter(tool => tool.name === "music_inspect").length, 252);
  assert.equal(outcome.activity.tools.filter(tool => tool.name === "music_program").length, 4);
});

test("real Lite clip occupancy reaches the desktop program through the ten-tool server", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  for (const pitch of [40, 41]) {
    const { addedTrack, revision } = await task.add("声部" + pitch, "gm.piano");
    await task.edit(addedTrack, "apply", [
      { op: "clip_create", start: 400, length: 4 },
      { op: "clip_notes", clip_id: "@created", notes: [{ start: 0, pitch, length: 1, velocity: 80 }] },
    ], revision);
  }
  const code = "const a=[];for(let i=0;i<5;i++)a.push(call('music_inspect',{view:'score_summary',start_beat:400,end_beat:404}));return a";
  const model = await modelServer(t, (res, _, n) => n === 1 ? invokeTool(res, "five-real", "music_program", { code }) : answer(res, "完成"));
  await task.chat("检查两个片段的纵向音程", model.config, () => {});
  const result = JSON.parse(wireText(model.requests[1].request.messages.findLast(m => m.role === "tool")));
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(result.output.length, 5);
  assert.ok(result.output.every(r => r.score_ref && !r.score_summary));
  assert.equal(result.score_summary.semitone_overlaps[0].overlap_ms, 500);
  assert.equal(result.score_summary.cross_track_onsets, 1);
  const saved = (await load(root)).messages.find(m => m.role === "toolResult");
  assert.deepEqual(JSON.parse(saved.content[0].text).score_summary, result.score_summary);
});

test("Batch A audit retries keep rejected PTC imports separate from dispatched analysis saves", async t => {
  const { isReadOnlyMusicTool } = await import("../../music_agent_core/index.ts");
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const audit = { mode: "stem_audit" };
  const writes = [{ mode: "audio_transcribe", project_import: {} }, { mode: "style_profile", save_as: "one" }];
  assert.equal(isReadOnlyMusicTool("music_analyze", audit), false);
  assert.equal(isReadOnlyMusicTool("music_batch", { steps: [{ op: "music_analyze", ...audit }] }, "dedup"), true);
  for (const args of [...writes, { ...audit, save: true }, { ...audit, output_artifact: "x" }])
    assert.equal(isReadOnlyMusicTool("music_analyze", args, "dedup"), false);
  let chat;
  const calls = [];
  const root = await temp(t, () => chat?.close());
  chat = await createDesktopChat(root, resources, process.execPath, async (name, args) => {
    calls.push([name, args]);
    return { status: "succeeded", revision: calls.length };
  }, async () => ({ revision: 0 }), async () => anchors);
  const model = await modelServer(t, (res, _, n) => {
    if (n > 4) return answer(res, "已检查");
    const args = writes[Math.floor((n - 1) / 2)];
    invokeTool(res, "write-" + n, "music_program", { code: "call('music_analyze'," + JSON.stringify(args) + ");return " + n });
  });
  await chat.prompt("检查素材", model.config, () => {});
  const result = n => JSON.parse(wireText(model.requests[n].request.messages.at(-1)));
  for (const n of [1, 2]) {
    assert.equal(result(n).steps[0].status, "rejected");
    assert.equal(result(n).error_code, "desktop_host_confirmation_required");
  }
  assert.equal(result(3).steps[0].status, "succeeded");
  assert.match(result(4).error_code, /ptc_write_already_dispatched/);
  assert.deepEqual(calls, [["music_analyze", writes[1]]]);
});

test("Batch A Lite note receipts reach the model through direct and PTC writes", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const track_id = (await task.add("旋律", "gm.piano")).addedTrack;
  const note = { start: 0, length: 1, velocity: 80, pitch: 60 };
  const replace = { action: "range_replace", track_id, start_beat: 0, end_beat: 4 };
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) return invokeTool(res, "write", "music_revise", { ...replace, notes: [note, note] });
    if (n === 2) {
      const args = { ...replace, notes: [{ ...note, start: 3.5 }] };
      return invokeTool(res, "check", "music_program", { code: "return call('music_revise'," + JSON.stringify(args) + ")" });
    }
    answer(res, "已检查");
  });
  await task.chat("检查音符写入回执", model.config, () => {});
  const receipt = n => JSON.parse(wireText(model.requests[n].request.messages.at(-1)));
  assert.equal(receipt(1).note_diagnostics?.[0].dropped_notes, 1, JSON.stringify(receipt(1)));
  assert.equal(receipt(2).steps[0].note_diagnostics?.[0].out_of_bounds.boundary_limit, 4, JSON.stringify(receipt(2)));
});
