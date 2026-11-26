import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyYouTubeThumbnailDefaults,
  buildYouTubeChapters,
  formatYouTubeTimestamp,
  generateYouTubePack,
  indexFootageDirectory,
  loadFootageIndex,
  parseSubtitleFile,
  searchFootageIndex,
} from "../src/index.js";

test("formatYouTubeTimestamp and parseSubtitleFile handle MM:SS, HH:MM:SS, and SRT blocks", () => {
  assert.equal(formatYouTubeTimestamp(0), "00:00");
  assert.equal(formatYouTubeTimestamp(75), "01:15");
  assert.equal(formatYouTubeTimestamp(3665), "1:01:05");

  const srt = `1
00:00:02,500 --> 00:00:06,000
Hoje eu vou mostrar como conectei o MCP no meu Remotion.

2
00:00:18,000 --> 00:00:22,500
Agora vamos ver o corte automático de silêncios com FFmpeg.
`;
  const captions = parseSubtitleFile(srt, 60);
  assert.equal(captions.length, 2);
  assert.equal(captions[0].startFrame, 150);
  assert.equal(captions[1].startFrame, 1080);
});

test("generateYouTubePack generates 00:00 chapters, SEO description, titles, and updates YouTubeThumbnail.tsx", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "remotion-yt-pack-"));
  try {
    const timeline = {
      title: "Setup MCP Remotion",
      fps: 60,
      clips: [
        {
          id: "clip-1",
          src: "setup-mcp.mp4",
          trimBeforeFrames: 0,
          durationInFrames: 7200,
        },
      ],
      texts: [
        { id: "t1", kicker: "INTRO", text: "Abrindo meu projeto Remotion", startFrame: 60, durationInFrames: 180 },
        { id: "t2", kicker: "ETAPA 2", text: "Configurando MCP Streamable HTTP", startFrame: 3600, durationInFrames: 180 },
      ],
      captions: [
        { id: "c1", text: "Fala pessoal, nesse vídeo vou configurar o servidor MCP.", startFrame: 120, durationInFrames: 180 },
        { id: "c2", text: "Com isso a timeline fica toda nomeada e editável.", startFrame: 3900, durationInFrames: 180 },
      ],
    };

    const chapters = buildYouTubeChapters(timeline, timeline.captions);
    assert.equal(chapters[0].timestamp, "00:00");
    assert.ok(chapters.some((c) => c.timestamp === "01:00"));

    const pack = generateYouTubePack(timeline, { topic: "Remotion MCP" });
    assert.equal(pack.titleIdeas.length, 5);
    assert.equal(pack.thumbnailVariations.length, 3);
    assert.match(pack.description, /00:00/);
    assert.equal(pack.thumbnailVariations[0].props.videoSrc, "setup-mcp.mp4");

    const tsxPath = path.join(tempDir, "YouTubeThumbnail.tsx");
    writeFileSync(
      tsxPath,
      `export const YouTubeThumbnailDefaults: YouTubeThumbnailProps = {\n  videoSrc: "old.mp4",\n  previewFrame: 0,\n  kicker: "OLD",\n  headline: "OLD",\n  subheadline: "OLD",\n  accentColor: "#000",\n  overlayOpacity: 0.5,\n};\n`,
      "utf8",
    );

    await applyYouTubeThumbnailDefaults(tsxPath, pack.thumbnailVariations[1].props);
    const updated = readFileSync(tsxPath, "utf8");
    assert.match(updated, /"videoSrc": "setup-mcp\.mp4"/);
    assert.match(updated, /#F59E0B/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("indexFootageDirectory indexes sidecar SRT transcripts and searchFootageIndex resolves 'onde eu falei sobre MCP?'", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "remotion-footage-"));
  try {
    const publicDir = path.join(tempDir, "public");
    const indexPath = path.join(tempDir, "footage-index.json");
    const videoFile = path.join(publicDir, "aula-automacao.mp4");
    const srtFile = path.join(publicDir, "aula-automacao.srt");

    // Create dummy video + companion SRT sidecar
    await import("node:fs/promises").then(async (fs) => {
      await fs.mkdir(publicDir, { recursive: true });
      await fs.writeFile(videoFile, "fake-mp4-bytes");
      await fs.writeFile(
        srtFile,
        `1
00:00:05,000 --> 00:00:09,000
Aqui estou abrindo o editor de código.

2
00:01:12,000 --> 00:01:18,000
Agora vou mostrar como o MCP conecta o Antigravity ao servidor Remotion.
`,
        "utf8",
      );
    });

    const res = await indexFootageDirectory({
      scanDirs: [{ dir: publicDir, source: "public" }],
      indexPath,
      extractKeyframes: false,
    });

    assert.equal(res.count, 1);
    assert.equal(res.items[0].transcriptSource, "sidecar");
    assert.equal(res.items[0].segments.length, 2);

    const loaded = await loadFootageIndex(indexPath);
    const search = searchFootageIndex(loaded, "onde eu falei sobre MCP?", {
      targetFps: 60,
      paddingMs: 500,
    });

    assert.equal(search.count, 1);
    assert.equal(search.matches[0].src, "aula-automacao.mp4");
    assert.equal(search.matches[0].startSec, 71.5);
    assert.equal(search.matches[0].endSec, 78.5);
    assert.equal(search.matches[0].clipPayload.trimBeforeFrames, 4290);
    assert.equal(search.matches[0].clipPayload.durationInFrames, 420);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
