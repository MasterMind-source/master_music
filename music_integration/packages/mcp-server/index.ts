import { existsSync } from 'node:fs';
import { z } from 'zod';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { engineLifecycle } from '../core/engine-adapter.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { MusicService, toolSchemas, ALL_TOOL_NAMES, V2_TOOL_NAMES, redactErrorData, redactErrorPaths } from './tools.js';

const packageRoot = path.resolve(import.meta.dirname, '../..');
const integrationRoot = existsSync(path.join(packageRoot, 'package.json')) ? packageRoot : path.dirname(packageRoot);
const binary = process.env.HME_BINARY ?? path.resolve(integrationRoot, '../music_engine/target/release',
  process.platform === 'win32' ? 'music-engine.exe' : 'music-engine');
const workspace =
  process.env.WORKSPACE ?? process.env.MUSIC_INTEGRATION_WORKSPACE ?? '/tmp/music-integration-workspace';
const profile = (process.env.MUSIC_MCP_TOOL_PROFILE ?? 'compat').toLowerCase();
const activeToolNames = profile === 'v2' ? V2_TOOL_NAMES : ALL_TOOL_NAMES;

const service = new MusicService({
  binary,
  workspace,
  explicitCopyTargets: process.argv.includes('--explicit-copy-targets'),
  backend: (process.env.HME_AUDIO_BACKEND as any) ?? 'dummy',
});
const server = new Server({ name: 'music-integration', version: '0.2.0' }, { capabilities: { tools: {} } });

const descriptions: Record<string, string> = {
  music_project: 'Manage projects and timelines. On an empty Lite project, omit a tempo or meter map to preserve it, pass [] to clear it, or supply a replacement starting at beat 0.',
  music_inspect: 'Inspect a project. Use summary with include_clips=true for per-track clip geometry, or clips with track_ids for multiple tracks in project order. Read vocal_edits with optional track_id and region_id filters for edit specs and source-to-project timing.',
  music_mix: 'Update track or master mix. With desktop_edit.mix_buses_v1 use mix_composite for one atomic patch of tracks, groups, sends, returns, sidechains, send_automation and master. With mix_v025_bus_auto_v1 use effect_query/attach/set/remove by node_id and slot. Omitted fields stay unchanged and supplied routing lists replace previous lists. Automation merges by parameter lane. Empty points clear a lane. Gain and pan automation override static settings from their first point onward.',
  music_style: 'Reference bundles: learn_reference_bundle accepts staged_ref with source_sha256 for MIDI. Recompute from preview_id or bundle_id with midi_overrides. Import via import_reference_tracks outside batches.',
  music_arrange: 'Arrange tracks. Outside batches, preview_midi accepts only a task staged_ref and source_sha256 as source. Echo selection, options, preview_id and expected_revision with a new UUID v4 import_id for import_midi. Retry lost responses unchanged.',
  music_revise: 'Revise MIDI. Lite strum, velocity_curve, and groove_shift edit flat tracks and Clips through undoable note transactions. For vocal_patch use an active non-mix candidate, track_id, region_id, expected_source_sha256 from vocal_notes, expected_revision, operation_id and patch. Use only native source frames inside patch. No batch or live writes.',
  music_analyze: 'Analyze music. Read vocal_notes by track_id and region_id, optional half-open native start_frame/end_frame and max_notes (1–64). Continue at next_start_frame. Returns numeric notes and source_sha256 only, without audio.',
  music_audition_render: 'Audition or render music. In a non-mix candidate use preview_vocal with operation_id and half-open project start_samples/end_samples. Optional track_ids and bypass_vocal_edit for A/B. No output path.',
};

// Advertise the full schemas but parse arguments only inside MusicService.
// SDK registration would parse nested fields before host session binding,
// alias conflict detection and candidate retry accounting.
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: activeToolNames.map(name => {
    const schema = toolSchemas[name]!;
    const inputSchema = toJsonSchemaCompat(schema instanceof z.ZodObject ? schema.passthrough() : schema,
      { strictUnions: true, pipeStrategy: 'input' });
    return { name, description: descriptions[name] ?? `Music integration tool ${name}`, inputSchema: { ...inputSchema, type: 'object' as const } };
  }),
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
  const { name, arguments: args = {} } = params;
  if (!activeToolNames.includes(name)) throw new McpError(ErrorCode.MethodNotFound, 'Unknown music tool');
  const binding = params._meta?.desktop;
  const event: Record<string, unknown> = {};
  const started = Date.now();
  const meta = (status: string) => binding ? { _meta: { integration: {
    ...event, stage: 'integration', status, duration_ms: Date.now() - started,
  } } } : {};
  try {
    const result = await service.invoke(name, args, extra.signal, binding && typeof binding === 'object'
      ? { binding: { ...binding, midi_receipt_only: params._meta?.midi_receipt_only === true }, event } : undefined, params._meta?.locked_tracks);
    return { ...meta(result?.status ?? 'succeeded'), content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  } catch (e) {
    const result = service.errorResponse(e);
    return { ...meta(result.error_category === 'uncertain' ? 'uncertain' : 'failed'), isError: true, content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  }
});

class ErrorRedactingTransport extends StdioServerTransport {
  override send(message: JSONRPCMessage): Promise<void> {
    if ('error' in message || ('result' in message && message.result.isError === true)) {
      return super.send(redactErrorData(message));
    }
    return super.send(message);
  }
}

let stopping = false;
engineLifecycle('mcp-started');
process.on('exit', code => engineLifecycle('mcp-exited', { code }));
async function main() {
  await service.start();
  const transport = new ErrorRedactingTransport();
  transport.onclose = () => stop('transport_closed');
  await server.connect(transport);
  process.stderr.write(`music-integration MCP server ready (profile=${profile}, tools=${activeToolNames.length})\n`);
}
function stop(reason: string) {
  if (stopping) return;
  stopping = true;
  engineLifecycle('mcp-stopping', { reason });
  void service.close().then(() => process.exit(0), () => process.exit(1));
}
process.stdin.once('end', () => stop('stdin_end'));
process.once('SIGINT', () => stop('SIGINT'));
process.once('SIGTERM', () => stop('SIGTERM'));
main().catch(async (e) => {
  process.stderr.write(redactErrorPaths(String(e)) + '\n');
  await service.close();
  process.exit(1);
});
