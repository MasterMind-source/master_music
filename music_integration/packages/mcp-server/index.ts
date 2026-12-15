import { existsSync } from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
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
const server = new McpServer({ name: 'music-integration', version: '0.2.0' });

const descriptions: Record<string, string> = {
  music_project: 'Manage projects and timelines. On an empty Lite project, omit a tempo or meter map to preserve it, pass [] to clear it, or supply a replacement starting at beat 0.',
  music_inspect: 'Inspect a project. Use summary with include_clips=true for per-track clip geometry, or clips with track_ids for multiple tracks in project order.',
  music_mix: 'Update track or master mix. Lite supports attaching, setting and removing delay and stereo chorus. Automation merges by parameter lane. Empty points clear a lane. Gain and pan automation override static settings from their first point onward.',
  music_revise: 'Revise MIDI. Lite strum, velocity_curve, and groove_shift edit flat tracks and Clips through undoable note transactions.',
};

for (const name of activeToolNames) {
  server.registerTool(
    name,
    { description: descriptions[name] ?? `Music integration tool ${name}`, inputSchema: toolSchemas[name]! },
    async (args: any, extra: { signal?: AbortSignal }) => {
      try {
        const result = await service.invoke(name, args, extra.signal);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      } catch (e) {
        const result = service.errorResponse(e);
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      }
    },
  );
}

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
