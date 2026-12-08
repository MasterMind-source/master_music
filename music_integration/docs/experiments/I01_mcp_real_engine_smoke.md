# I01 real MCP engine smoke

Command: `npm run typecheck && npm test`; demo: `npm run demo` with `HME_BINARY` pointing to the prebuilt Engine and `HME_AUDIO_BACKEND=dummy`.

The demo uses the standard MCP `Client` and `StdioClientTransport`, creates a 110 BPM 4/4 project, writes piano/bass MIDI, binds FluidR3 GM, exports `i01_v1.wav`, replaces piano bars `[2,4)`, then exports `i01_v2.wav`, closes/reopens and verifies both tracks. The script prints 11 discovered capabilities, 5 catalog resources, 48 kHz WAV metadata, SHA-256, peak/RMS and non-silent status. Paths in MCP payloads are relative and the response scanner rejects host paths or `route_pbd_id`.

Dummy playback is intentionally reported as unavailable with the offline WAV hint. Shutdown is graceful and the test checks no child Engine remains.

Latest smoke evidence (`build/i01_demo`):

- `i01_v1.wav`: 48,000 Hz, 2 channels, 418,909 frames, 8.727270833 s, RMS 0.0202239360, peak 0.1744689941, SHA-256 `ec644a13057bc5f35ac77c9391e5b67e79f726a46dbee547ce78051a00a6418c`.
- `i01_v2.wav`: 48,000 Hz, 2 channels, 418,909 frames, 8.727270833 s, RMS 0.0201212269, peak 0.1713867188, SHA-256 `31d9c1d8bfe9b4cf6436d80aad010356543a8b9cc3e4c1222ad235ab504c84d3`.

Both files were non-silent; hashes differ and v1 remains present after v2 export. The protection result contained seven scopes, all passed. The MCP client closed cleanly after reopening the same opaque session.
