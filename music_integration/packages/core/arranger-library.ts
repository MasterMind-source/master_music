import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { IntegrationError } from './contracts.js';
import { ArrangerPatternSpec, validateArrangerPatternSpec } from './arranger-pattern-spec.js';
import { GENERIC_SEAM_ARRANGER_ID } from './arrangement-spec.js';

export const BUILTIN_ARRANGER_IDS = ['jazz_combo', 'acoustic_folk', 'light_orchestral', GENERIC_SEAM_ARRANGER_ID] as const;

const queues = new Map<string, Promise<void>>();

export class ArrangerLibrary {
  private readonly filePath: string;

  constructor(workspaceRoot: string) {
    this.filePath = path.join(path.resolve(workspaceRoot), 'arrangers', 'library.json');
  }

  private isBuiltin(id: string) {
    return BUILTIN_ARRANGER_IDS.some((builtin) => builtin === id);
  }

  private async readLatest(): Promise<Map<string, ArrangerPatternSpec>> {
    const arrangers = new Map<string, ArrangerPatternSpec>();
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return arrangers;
      throw error;
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.schema_version !== 1 || !Array.isArray(parsed.arrangers)) throw new Error('invalid_arranger_library');
      for (const entry of parsed.arrangers) {
        const spec = validateArrangerPatternSpec(entry);
        if (spec.builtin || this.isBuiltin(spec.arranger_id) || arrangers.has(spec.arranger_id)) {
          throw new Error('invalid_arranger_library_entry');
        }
        arrangers.set(spec.arranger_id, spec);
      }
      return arrangers;
    } catch {
      await fs.rename(this.filePath, `${this.filePath}.corrupt.${randomUUID()}`);
      process.emitWarning('Quarantined an invalid arranger library', { code: 'INVALID_ARRANGER_LIBRARY' });
      return new Map();
    }
  }

  private async transaction<T>(apply: (arrangers: Map<string, ArrangerPatternSpec>) => T, write = false): Promise<T> {
    const run = (queues.get(this.filePath) ?? Promise.resolve()).then(async () => {
      const arrangers = await this.readLatest();
      const result = apply(arrangers);
      if (write) {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true });
        const tmp = `${this.filePath}.tmp.${randomUUID()}`;
        try {
          const body = JSON.stringify({ schema_version: 1, arrangers: [...arrangers.values()] }, null, 2);
          await fs.writeFile(tmp, body + '\n', { flag: 'wx' });
          await fs.rename(tmp, this.filePath);
        } finally {
          await fs.rm(tmp, { force: true }).catch(() => undefined);
        }
      }
      return result;
    });
    const settled = run.then(() => undefined, () => undefined);
    queues.set(this.filePath, settled);
    try {
      return await run;
    } finally {
      if (queues.get(this.filePath) === settled) queues.delete(this.filePath);
    }
  }

  list() {
    return this.transaction((arrangers) => [...arrangers.values()]);
  }

  get(id: string) {
    return this.transaction((arrangers) => arrangers.get(id));
  }

  async save(input: ArrangerPatternSpec, overwrite = false) {
    const spec = validateArrangerPatternSpec(input);
    if (spec.builtin || this.isBuiltin(spec.arranger_id)) {
      throw new IntegrationError('invalid_input', 'builtin_arranger_protected');
    }
    return this.transaction((arrangers) => {
      if (arrangers.has(spec.arranger_id) && !overwrite) throw new IntegrationError('conflict', 'arranger_exists');
      arrangers.set(spec.arranger_id, spec);
      return spec;
    }, true);
  }

  async delete(id: string) {
    if (this.isBuiltin(id)) throw new IntegrationError('invalid_input', 'builtin_arranger_protected');
    return this.transaction((arrangers) => {
      if (!arrangers.delete(id)) throw new IntegrationError('invalid_input', 'arranger_not_found');
      return { removed: true, arranger_id: id };
    }, true);
  }
}
