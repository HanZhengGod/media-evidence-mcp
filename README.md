# Media Evidence MCP

**Inspect local media, cite actual decoded timestamps, and keep evidence reproducible.**

A small read-only MCP stdio server for maintainers, QA, designers, and anyone reviewing image, video or audio artifacts. It does not analyze media with a model. Instead it gives a compatible MCP client bounded, verifiable media evidence from explicitly configured directories.

## Why this tool?

Sampling a few thumbnails or asking a model for a transcript is not enough to verify a frame-level glitch, animation timing, or an audio cut. Media Evidence MCP reports source SHA-256, requested vs measured times, and output hashes, so you can repeat and compare a local inspection. For example, ask a coding agent to inspect a render at 0.35 seconds, then compare the measured decoded frame time after a rebuild.

## Prerequisites and install

- Node.js 24 or newer; no runtime npm dependencies.
- A trusted FFmpeg and ffprobe installation accessible on PATH (FFmpeg 9.1 tested on Windows; current versions on other platforms are expected but not yet tested here).
- An MCP client that supports stdio and the returned image/audio types. Some hosts omit or cannot reason about audio.

```sh
git clone https://github.com/HanZhengGod/media-evidence-mcp.git
cd media-evidence-mcp
node bin/server.mjs --help
npm test
```

Use absolute paths to the server and a narrowly scoped media directory. The server starts without network access and uses newline-delimited JSON-RPC on stdin/stdout. You can also install locally with `npm install -g .`; this repository is not published to npm.

### Codex CLI

```sh
codex mcp add media-evidence -- node /absolute/path/media-evidence-mcp/bin/server.mjs --root /absolute/path/review-media
```

### Claude Code

```sh
claude mcp add --transport stdio media-evidence -- node /absolute/path/media-evidence-mcp/bin/server.mjs --root /absolute/path/review-media
```

On Windows, use quoted absolute paths such as `"C:/tools/media-evidence-mcp/bin/server.mjs"` and `"C:/review-media"`. Restart or refresh your client as needed. These setup examples use typical current CLI syntax; actual live model/host behavior is not tested by this project. Check your installed CLI's MCP help if syntax differs.

Generic MCP client config:

```json
{
  "mcpServers": {
    "media-evidence": {
      "command": "node",
      "args": ["/absolute/path/media-evidence-mcp/bin/server.mjs", "--root", "/absolute/path/review-media"]
    }
  }
}
```

Repeat `--root` for additional directories (maximum 16). Each receives an ID, `r1`, `r2`, and so on; tool paths are relative to that root and use forward slashes.

## Tools

| Tool | Example arguments | Evidence returned |
| --- | --- | --- |
| `list_roots` | `{}` | Root IDs, limits (no absolute path disclosure) |
| `list_media` | `{"root":"r1","path":"","limit":30}` | Immediate directories and media names, bounded |
| `probe_media` | `{"root":"r1","path":"clip.mp4"}` | Source hash, duration, technical stream/codec/timebase data |
| `read_frame` | `{"root":"r1","path":"clip.mp4","at":0.35,"maxEdge":768}` | First eligible decoded frame in a two-second search window, measured PTS and PNG + SHA-256 |
| `read_audio` | `{"root":"r1","path":"clip.mp4","start":0.35,"duration":0.4,"sampleRate":48000,"channels":1}` | Actual decoded sample count, timeline coverage, discontinuities, WAV and PCM hashes + inline WAV |

Use `inline:false` on frame/audio calls for metadata and hashes only, for hosts that cannot display a content type. Frame and audio calls are independent; confirm source SHA-256 matches before comparing. Returned times are relative to the reported container (or stream) timeline origin. Frame selection is **first eligible decoded frame**, not nearest frame; actual time is reported separately from request. Still images accept `at:0` and have no video timeline. Seek and decoder behavior vary; the server fails when timing is missing or inconsistent rather than fabricating it.

Audio is decoded PCM16 at 16, 24, or 48 kHz, mono or stereo. It is resampled and can be downmixed/upmixed, with actual first/last decoded PTS and sample count reported. Timeline gaps may differ from continuous playback of the WAV; discontinuity count helps distinguish them. No guarantee of sample-exact cuts across every codec/resampling rate; fixture tests measure a synthetic PCM window and one muxed AAC case. No video playback, speech recognition, scene detection, model calls, or remote URL support.

Supported demuxers are explicit: MP4/MOV/M4A/M4V, MKV/WebM, WAV, MP3, Ogg/Opus, FLAC, PNG, JPEG and WebP. No playlists or arbitrary FFmpeg options. Some valid files will be rejected due to unknown duration, unsupported codec, malformed timing, or bounds.

## Security and limits

- Roots must be explicitly passed at launch; no discovery of the rest of the filesystem. Tool input rejects absolute paths, `..`, backslashes, drive prefixes, URL syntax, direct symbolic links/junctions, and hard-linked files. Canonical path containment is checked per component and again after opening/reading.
- Each call reads a bounded source into a temporary private snapshot, verifies stable file identity and metadata, hashes the exact bytes, invokes only fixed FFmpeg/ffprobe options with no shell, then removes the temporary copy. No source writes. There is no upload, telemetry, or network client in this server. FFmpeg is restricted to file/pipe protocols, explicit demuxers, and MOV external references disabled.
- Defaults: 128 MiB source, ten-minute media, ten-second audio window, two-second frame search, 1024px output edge and 2 MiB decoder output buffer, 25-second deadline per FFmpeg/ffprobe operation. Input frame dimension/stream limits and bounded immediate directory enumeration apply. CPU/memory caps are best-effort decoder guards, not OS isolation.
- This is **not a security sandbox**. Use trusted roots, trusted current FFmpeg binaries, and trusted media or run in an appropriate OS sandbox for hostile media. Filesystem races/reparse points, mapped network drives, malformed media or decoder vulnerabilities are outside a portable Node server's security guarantee. Do not grant other users write access to approved roots. A client may forward returned media to its configured model provider; only approve data you want that client to access.
- The server returns content only to its connected MCP client. No remote HTTP server. It supports the 2025-06-18 and 2025-11-25 stdio initialization and tools/list/tools/call subset; it does not implement the later stateless protocol or resources/prompts. Incompatible clients should fail negotiation; image/audio rendering depends on the host.

## Tests

`npm test` generates disposable, synthetic FFmpeg video, still-image and fixed-frequency audio fixtures locally. It checks measured frame PTS, WAV sample counts and concatenation, hashes, bounded seek/EOF, unsupported sources, symlink/junction and hardlink escape, malformed input and actual MCP stdio initialize/list/call with inline image/audio. No private media or API keys required. Real provider clients were not connected during tests.

MIT licensed. Contributions, compatibility reports, and reproducible issue reports are welcome.

**Directory pagination.** Call `list_media` again with the same root/path and its
`nextCursor` until that value is null. An empty page with `scanning:true`
is progress, not end-of-list. Each call reads at most 500 directory entries
and checks at most 500 candidate paths; results are sorted by filename
(JavaScript code-unit order, not locale). The server holds at most eight
listings of 8,192 candidate names each; a larger directory returns an explicit
capacity error rather than a partial success. Cursors are single use, expire
after 60 seconds of inactivity and do not survive a restart. If a directory
changes, restart the listing; detection uses filesystem metadata and is best
effort. Entries are rechecked against the configured root before being returned.
