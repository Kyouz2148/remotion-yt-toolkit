#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  applyYouTubeThumbnailDefaults,
  generateYouTubePack,
  indexFootageDirectory,
  loadFootageIndex,
  parseSubtitleFile,
  searchFootageIndex,
} from "../src/index.js";

function printHelp() {
  console.log(`
remotion-yt-toolkit v1.0.0
Automação para YouTube integrada ao Remotion:
  1) yt-pack: gera capítulos (00:00), descrição, títulos e variações de YouTubeThumbnail
  2) index / search / insert: indexa vídeos brutos e busca trechos falados para TimelineEditor

SUBCOMANDOS:
  yt-pack   Lê timeline.json (e opcionalmente .srt/.vtt) e gera pacote de publicação
  index     Indexa vídeos brutos de uma pasta (duração, resolução, keyframes e transcrições)
  search    Pesquisa trechos no índice por assunto (ex: "onde eu falei sobre MCP?")
  insert    Encontra o melhor trecho e adiciona diretamente no timeline.json

USO:
  remotion-yt-toolkit yt-pack --studio ./studio [--topic "Meu Setup"] [--apply-thumb 0]
  remotion-yt-toolkit index --dir ./studio/public --index ./studio/src/data/footage-index.json
  remotion-yt-toolkit search --index ./studio/src/data/footage-index.json --query "onde eu falei sobre MCP?"
  remotion-yt-toolkit insert --studio ./studio --index ./studio/src/data/footage-index.json --query "MCP"
`.trim());
}

async function main() {
  const parsed = parseArgs({
    allowPositionals: true,
    options: {
      studio: { type: "string", short: "s", default: "." },
      dir: { type: "string", short: "d" },
      index: { type: "string", short: "i" },
      query: { type: "string", short: "q" },
      topic: { type: "string", short: "t" },
      channel: { type: "string", short: "c" },
      subtitle: { type: "string" },
      "apply-thumb": { type: "string" },
      "no-keyframes": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      out: { type: "string", short: "o" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  const { values, positionals } = parsed;
  const subcommand = positionals[0];
  if (values.help || !subcommand) {
    printHelp();
    return;
  }

  const studioDir = path.resolve(values.studio);
  const timelinePath = path.join(studioDir, "src", "data", "timeline.json");
  const indexPath = path.resolve(
    values.index || path.join(studioDir, "src", "data", "footage-index.json"),
  );

  if (subcommand === "yt-pack") {
    const timeline = JSON.parse(await fs.readFile(timelinePath, "utf8"));
    let extraCaptions = [];
    if (values.subtitle) {
      const rawSub = await fs.readFile(path.resolve(values.subtitle), "utf8");
      extraCaptions = parseSubtitleFile(rawSub, timeline.fps || 60);
    }

    const pack = generateYouTubePack(timeline, {
      topic: values.topic || "",
      channelName: values.channel || "",
      extraCaptions,
    });

    if (values["apply-thumb"] !== undefined) {
      const idx = Math.max(0, Math.min(2, Number(values["apply-thumb"]) || 0));
      const tsxPath = path.join(studioDir, "src", "components", "presets", "YouTubeThumbnail.tsx");
      await applyYouTubeThumbnailDefaults(tsxPath, pack.thumbnailVariations[idx].props);
    }

    if (values.out) {
      await fs.mkdir(path.dirname(path.resolve(values.out)), { recursive: true });
      await fs.writeFile(path.resolve(values.out), `${pack.markdown}\n`, "utf8");
    }

    console.log(values.json ? JSON.stringify(pack, null, 2) : pack.markdown);
    return;
  }

  if (subcommand === "index") {
    const scanDir = path.resolve(values.dir || path.join(studioDir, "public"));
    const keyframesDir = path.join(studioDir, "out", "footage-keyframes");
    let timeline = { clips: [], captions: [] };
    try {
      timeline = JSON.parse(await fs.readFile(timelinePath, "utf8"));
    } catch {
      // Standalone folder without studio/src/data/timeline.json is fine
    }

    const indexed = await indexFootageDirectory({
      scanDirs: [{ dir: scanDir, source: "public" }],
      indexPath,
      keyframesDir: values["no-keyframes"] ? null : keyframesDir,
      forceReindex: values.force,
      extractKeyframes: !values["no-keyframes"],
      timelineCaptions: timeline.captions || [],
      timelineClipSrc: (timeline.clips || [])[0]?.src || null,
    });

    console.log(
      values.json
        ? JSON.stringify(indexed, null, 2)
        : `✔ Indexados ${indexed.count} vídeo(s) em ${indexed.indexPath} (novos: ${indexed.reindexedCount}, em cache: ${indexed.reusedCount})`,
    );
    return;
  }

  if (subcommand === "search") {
    if (!values.query) {
      console.error("Informe --query \"seu assunto\"");
      process.exitCode = 1;
      return;
    }
    const indexData = await loadFootageIndex(indexPath);
    const res = searchFootageIndex(indexData, values.query);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (subcommand === "insert") {
    if (!values.query) {
      console.error("Informe --query \"trecho para inserir\"");
      process.exitCode = 1;
      return;
    }
    const timeline = JSON.parse(await fs.readFile(timelinePath, "utf8"));
    const indexData = await loadFootageIndex(indexPath);
    const res = searchFootageIndex(indexData, values.query, {
      limit: 1,
      targetFps: timeline.fps || 60,
    });
    const best = res.matches[0];
    if (!best) {
      console.error(`Nenhum trecho encontrado para "${values.query}".`);
      process.exitCode = 1;
      return;
    }

    timeline.clips = timeline.clips || [];
    timeline.clips.push({
      ...best.clipPayload,
      transition: timeline.clips.length === 0 ? "none" : "fade",
      transitionDurationFrames: timeline.clips.length === 0 ? 0 : 14,
    });

    await fs.writeFile(timelinePath, `${JSON.stringify(timeline, null, 2)}\n`, "utf8");
    console.log(`✔ Trecho "${best.matchedText}" (${best.timestamp}) inserido em ${timelinePath}`);
    return;
  }

  console.error(`Subcomando inválido: ${subcommand}`);
  process.exitCode = 1;
}

await main();
