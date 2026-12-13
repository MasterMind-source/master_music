// Shared intent only. Tool arguments and numerical analysis live at the capability boundary.
export const COMPOSITION_GUIDANCE = [
  "空白原创未指定材料时，先单独用 music_analyze(mode=gestures) 构思各案。从委托出发，让各案有自己的起句、呼吸和声部推动力。对照轮廓、共同留白和交接，再由乐句决定音程、拍感和分段。再按 gesture_ref 写 origins，依据实际差异用 develop 同等推演各案。",
  "独立评选看委托和音乐发展，若曲式或配器趋同，考虑哪些声部能换一种方式发展。place 传入推演后的引用和所选主题完整 choice_intervals。根据声部的奏法与进退选择编制和节拍。",
  "先只写首段，程序到此返回。用 music_analyze(mode=realization, sketch_ref, sections) 联合核实主题和配器，依据偏差调整并继续写到收束。收尾用 form_audit 带 sketch_ref 和各段主奏复核全曲 coverage、path_check 和 arrival，补写缺段或说明改构。保存片段不代表完成整曲。",
].join("\n");

export const ARRANGEMENT_GUIDANCE = [
  "按乐句组织各声部，保留伴奏存在感。区分句内连贯、断奏和换气，避免每音必断或逐小节收口。让实际声部关系推动曲式。",
  "每个主要乐段或主奏交接后用 music_analyze(mode=midi, phrase_roles) 联合回读，依据证据决定保留、局部修订或待听，并影响后文。检查 connection 的实际空隙。若与连贯意图冲突，对明确范围用 music_revise(connect_phrase)。每段最多一次自动局改，改后用 phrase_intent=verify 复查。",
  "核实转折、终止和界外音符。按证据混音，保存最新版本，分别报告技术复核和试听状态。",
].join("\n");
