# Music Integration

Integration 是工作台与音频引擎之间的 TypeScript 服务。它管理可复用的风格、曲式、参考曲资产和编曲流程，通过 JSONL 适配器操作 Lite 工程。

- [MCP 服务入口](packages/mcp-server/index.ts)负责 stdio 连接和工具注册。设置 `MUSIC_MCP_TOOL_PROFILE=v2` 可使用工作台的 10 个工具，默认配置还提供兼容接口。
- [工具分发](packages/mcp-server/tools.ts)定义各工具的参数和动作。[核心实现](packages/core/)包含音频阅读、扒谱、风格学习、编曲与混音。
- 在本目录执行 `npm ci`、`npm run build`。随后可用 `node build/packages/mcp-server/index.js` 启动服务，`HME_BINARY` 可指定已构建的引擎。
- 当前工作流与回归入口见[日常使用手册](../docs/DAILY_USAGE_GUIDE.md)。跨层变更请先读[开发约定](AGENTS.md)和[共享契约](../contracts/README.md)。
