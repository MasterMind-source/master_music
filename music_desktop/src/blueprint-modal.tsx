import { useLayoutEffect, useRef, useState } from "react";
import {
  BLUEPRINT_KEY_MODES, BLUEPRINT_KEY_ROOTS, BLUEPRINT_METERS,
  blueprintAdvancedFieldKeys, blueprintBasicFieldKeys, blueprintEntries, blueprintFields, blueprintPlaceholders,
  formatBlueprintKey, parseBlueprintKey, parseBlueprintMeter, type BlueprintDraft,
} from "./composer-options";

export function BlueprintModal({ initial, enabled, save, close }: {
  initial?: BlueprintDraft;
  enabled: boolean;
  save(draft: BlueprintDraft, enabled: boolean): void;
  close(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(initial ?? {});
  const [active, setActive] = useState(enabled);
  const [customKey, setCustomKey] = useState(false);
  const [customMeter, setCustomMeter] = useState(false);
  const filled = blueprintEntries(draft);
  const advancedCount = filled.filter(([field]) => blueprintAdvancedFieldKeys.includes(field)).length;
  const key = parseBlueprintKey(draft.key);
  const meter = parseBlueprintMeter(draft.meter);
  const showCustomKey = customKey || key.isCustom;
  const showCustomMeter = customMeter || meter.isCustom;

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  function update(field: keyof BlueprintDraft, value: string) {
    setDraft(current => ({ ...current, [field]: value }));
  }

  function renderField(field: keyof BlueprintDraft) {
    if (field === "key") return <div key={field} className="blueprint-field-group">
      <span>{blueprintFields.key}</span>
      <div className="blueprint-split">
        <select aria-label="主音" value={showCustomKey ? "" : key.root} onChange={event => {
          setCustomKey(false);
          update("key", formatBlueprintKey(event.target.value, showCustomKey ? "" : key.mode));
        }}>
          <option value="">自动主音</option>
          {BLUEPRINT_KEY_ROOTS.map(root => <option key={root}>{root}</option>)}
        </select>
        <select aria-label="调式" value={showCustomKey ? "__custom__" : key.mode} onChange={event => {
          const value = event.target.value;
          setCustomKey(value === "__custom__");
          if (value !== "__custom__") update("key", formatBlueprintKey(showCustomKey ? "" : key.root, value));
        }}>
          <option value="">自动调式</option>
          {BLUEPRINT_KEY_MODES.map(mode => <option key={mode}>{mode}</option>)}
          <option value="__custom__">自定义…</option>
        </select>
      </div>
      {showCustomKey && <input aria-label="自定义调式与主音" value={draft.key ?? ""}
        placeholder={blueprintPlaceholders.key} onChange={event => update("key", event.target.value)} />}
    </div>;
    if (field === "meter") return <div key={field} className="blueprint-field-group">
      <span>{blueprintFields.meter}</span>
      <select aria-label="拍号" value={showCustomMeter ? "__custom__" : meter.preset} onChange={event => {
        const value = event.target.value;
        setCustomMeter(value === "__custom__");
        if (value !== "__custom__") update("meter", value);
      }}>
        <option value="">自动拍号</option>
        {BLUEPRINT_METERS.map(option => <option key={option}>{option}</option>)}
        <option value="__custom__">自定义…</option>
      </select>
      {showCustomMeter && <input aria-label="自定义拍号" value={draft.meter ?? ""}
        placeholder={blueprintPlaceholders.meter} onChange={event => update("meter", event.target.value)} />}
    </div>;
    return <label key={field} className={field === "structure" || field === "constraints" ? "blueprint-wide" : undefined}>
      <span>{blueprintFields[field]}</span>
      <input autoFocus={field === "style"} value={draft[field] ?? ""} placeholder={blueprintPlaceholders[field]}
        onChange={event => update(field, event.target.value)} />
    </label>;
  }

  return <dialog ref={dialog} className="workbench-dialog blueprint-dialog" aria-labelledby="blueprint-title"
    onCancel={event => { event.preventDefault(); close(); }}>
    <form onSubmit={event => {
      event.preventDefault();
      save(Object.fromEntries(filled), active && filled.length > 0);
    }} onKeyDown={event => {
      if (event.key === "Enter" && event.target instanceof HTMLInputElement && event.target.type === "text" &&
          !event.nativeEvent.isComposing && event.keyCode !== 229) event.preventDefault();
    }}>
      <header><h2 id="blueprint-title">创作蓝图</h2><button type="button" aria-label="关闭蓝图" onClick={close}>×</button></header>
      <fieldset className="blueprint-fields">
        <legend className="sr-only">蓝图选项</legend>
        {blueprintBasicFieldKeys.map(renderField)}
        <details className="blueprint-advanced" style={{ gridColumn: "1 / -1" }}>
          <summary style={{ cursor: "pointer" }}>更多选项 · 已填 {advancedCount} 项</summary>
          <fieldset className="blueprint-fields" style={{ maxHeight: "none", padding: "8px 0 0" }}>
            <legend className="sr-only">蓝图更多选项</legend>
            {blueprintAdvancedFieldKeys.map(renderField)}
          </fieldset>
        </details>
      </fieldset>
      <footer>
        <label className="blueprint-enable"><input type="checkbox" role="switch" checked={active}
          onChange={event => setActive(event.target.checked)} />启用蓝图</label>
        <button type="button" disabled={!filled.length && !active} onClick={() => {
          setDraft({}); setActive(false); setCustomKey(false); setCustomMeter(false);
        }}>清空</button>
        <button type="button" onClick={close}>取消</button>
        <button type="submit" className="dialog-primary">完成</button>
      </footer>
    </form>
  </dialog>;
}
