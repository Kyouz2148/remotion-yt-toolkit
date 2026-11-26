import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  formatYouTubeTimestamp,
  normalizeForSearch,
  parseSubtitleFile,
} from "./ytPackGenerator.js";

const execFileAsync = promisify(execFile);

const VIDEO_EXTS = new Set([".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi"]);
const SEARCH_STOPWORDS = new Set([
  "onde", "eu", "falei", "sobre", "fala", "falando", "sobre", "qual", "quais",
  "como", "quando", "trecho", "parte", "video", "clipe", "no", "na", "do", "da",
  "dos", "das", "de", "em", "um", "uma", "o", "a", "os", "as", "que", "e", "ou",
  "com", "para", "pra", "por", "me", "mostra", "acha", "buscar", "procura",
]);

function parseFps(rateStr) {
  if (!rateStr || !rateStr.includes("/")) return Number(rateStr) || 60;
  const [n, d] = rateStr.split("/").map(Number);
  return d ? Math.round(n / d) || 60 : Math.round(n) || 60;
}

/**
 * Recursively scan directories for raw video files.
 * @param {string} dir
 * @param {string} baseDir
 */
async function scanVideoFiles(dir, baseDir = dir) {
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const results = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isDirectory() && (entry.name === "node_modules" || entry.name === "out")) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await scanVideoFiles(fullPath, baseDir)));
    } else if (entry.isFile() && VIDEO_EXTS.has(path.extname(entry.name).toLowerCase())) {
      const stat = await fs.stat(fullPath);
      results.push({
        fullPath,
        relPath: path.relative(baseDir, fullPath).replace(/\\/g, "/"),
        fileName: entry.name,
        sizeBytes: stat.size,
        mtimeMs: Math.round(stat.mtimeMs),
      });
    }
  }
  return results;
}

/**
 * Probe video metadata with ffprobe. Falls back gracefully if ffprobe is unavailable.
 * @param {string} filePath
 */
export async function probeVideoMetadata(filePath) {
  const { stdout } = await execFileAsync(
    "ffprobe",
    ["-v", "error", "-show_format", "-show_streams", "-of", "json", filePath],
    { maxBuffer: 5 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout);
  const video = parsed.streams?.find((s) => s.codec_type === "video");
  const audio = parsed.streams?.find((s) => s.codec_type === "audio");

  return {
    durationSec: parsed.format?.duration ? Number(Number(parsed.format.duration).toFixed(2)) : 0,
    width: video?.width || 1920,
    height: video?.height || 1080,
    fps: parseFps(video?.r_frame_rate || video?.avg_frame_rate),
    videoCodec: video?.codec_name || null,
    audioCodec: audio?.codec_name || null,
  };
}

/**
 * Extract keyframe metadata + JPG thumbnails into `keyframesDir` using ffmpeg.
 * @param {object} params
 */
export async function extractKeyframesForVideo({
  filePath,
  slug,
  durationSec,
  fps,
  keyframesDir,
  intervalSec = 10,
  maxFrames = 12,
}) {
  if (!keyframesDir || durationSec <= 0) {
    return [];
  }

  const targetDir = path.join(keyframesDir, slug);
  await fs.mkdir(targetDir, { recursive: true });

  const effectiveInterval = Math.max(
    intervalSec,
    Math.ceil(durationSec / Math.max(1, maxFrames)),
  );
  const pattern = path.join(targetDir, "kf_%03d.jpg");

  await execFileAsync(
    "ffmpeg",
    [
      "-y",
      "-i",
      filePath,
      "-vf",
      `fps=1/${effectiveInterval},scale=384:216:force_original_aspect_ratio=decrease`,
      "-frames:v",
      String(maxFrames),
      pattern,
    ],
    { maxBuffer: 10 * 1024 * 1024 },
  );

  const generated = (await fs.readdir(targetDir))
    .filter((f) => f.endsWith(".jpg"))
    .sort();

  return generated.map((name, idx) => {
    const timeSec = Math.min(durationSec, idx * effectiveInterval);
    return {
      timeSec: Number(timeSec.toFixed(2)),
      timestamp: formatYouTubeTimestamp(timeSec),
      frame: Math.round(timeSec * fps),
      imagePath: path.join(targetDir, name),
    };
  });
}

/**
 * Load transcript segments from companion `.json`, `.srt`, or `.vtt` sidecar files if present.
 * @param {string} videoFilePath
 * @param {number} fps
 */
async function loadSidecarTranscript(videoFilePath, fps) {
  const base = videoFilePath.slice(0, -path.extname(videoFilePath).length);
  for (const ext of [".json", ".srt", ".vtt"]) {
    const candidate = `${base}${ext}`;
    try {
      const raw = await fs.readFile(candidate, "utf8");
      if (ext === ".json") {
        const parsed = JSON.parse(raw);
        const list = Array.isArray(parsed) ? parsed : parsed.segments || parsed.captions || [];
        return list.map((item) => {
          const startSec =
            typeof item.startSec === "number"
              ? item.startSec
              : typeof item.startMs === "number"
                ? item.startMs / 1000
                : (item.startFrame || 0) / fps;
          const endSec =
            typeof item.endSec === "number"
              ? item.endSec
              : typeof item.endMs === "number"
                ? item.endMs / 1000
                : startSec + (item.durationInFrames ? item.durationInFrames / fps : 3);
          return {
            startSec: Number(startSec.toFixed(2)),
            endSec: Number(Math.max(startSec + 0.5, endSec).toFixed(2)),
            text: String(item.text || "").trim(),
          };
        }).filter((s) => s.text);
      }

      return parseSubtitleFile(raw, fps).map((cap) => ({
        startSec: Number((cap.startFrame / fps).toFixed(2)),
        endSec: Number(((cap.startFrame + cap.durationInFrames) / fps).toFixed(2)),
        text: cap.text,
      }));
    } catch {
      // Sidecar not found; try next extension
    }
  }
  return null;
}

/**
 * Build or update a persistent footage index JSON file scanning `scanDirs`.
 * @param {object} options
 */
export async function indexFootageDirectory({
  scanDirs,
  indexPath,
  keyframesDir = null,
  forceReindex = false,
  extractKeyframes = true,
  keyframeIntervalSec = 10,
  timelineCaptions = [],
  timelineClipSrc = null,
  whisperRunner = null,
}) {
  let existingIndex = { updatedAt: null, items: [] };
  try {
    existingIndex = JSON.parse(await fs.readFile(indexPath, "utf8"));
  } catch {
    // Fresh index
  }

  const prevByPath = new Map((existingIndex.items || []).map((item) => [item.fullPath, item]));
  const discovered = [];
  for (const entry of scanDirs) {
    const dir = typeof entry === "string" ? entry : entry.dir;
    const sourceLabel = typeof entry === "string" ? "local" : entry.source || "local";
    const files = await scanVideoFiles(dir, dir);
    for (const f of files) {
      discovered.push({ ...f, sourceLabel });
    }
  }

  const items = [];
  let reindexedCount = 0;
  let reusedCount = 0;

  for (const file of discovered) {
    const prev = prevByPath.get(file.fullPath);
    if (
      !forceReindex &&
      prev &&
      prev.sizeBytes === file.sizeBytes &&
      prev.mtimeMs === file.mtimeMs
    ) {
      items.push(prev);
      reusedCount += 1;
      continue;
    }

    reindexedCount += 1;
    let meta = {
      durationSec: 0,
      width: 1920,
      height: 1080,
      fps: 60,
      videoCodec: null,
      audioCodec: null,
    };
    try {
      meta = await probeVideoMetadata(file.fullPath);
    } catch {
      // Allow graceful indexing even if ffprobe fails on a file
    }

    const slug = file.fileName.replace(/[^a-zA-Z0-9._-]+/g, "_");
    let keyframes = [];
    if (extractKeyframes && keyframesDir && meta.durationSec > 0) {
      try {
        keyframes = await extractKeyframesForVideo({
          filePath: file.fullPath,
          slug,
          durationSec: meta.durationSec,
          fps: meta.fps,
          keyframesDir,
          intervalSec: keyframeIntervalSec,
        });
      } catch {
        keyframes = [];
      }
    }

    let segments = await loadSidecarTranscript(file.fullPath, meta.fps);
    let transcriptSource = segments ? "sidecar" : "none";

    if (!segments && whisperRunner) {
      try {
        segments = await whisperRunner(file.fullPath, meta.fps);
        if (segments && segments.length > 0) {
          transcriptSource = "whisper";
        }
      } catch {
        segments = null;
      }
    }

    if (
      (!segments || segments.length === 0) &&
      timelineCaptions.length > 0 &&
      (!timelineClipSrc || file.relPath === timelineClipSrc || file.fileName === path.basename(timelineClipSrc))
    ) {
      segments = timelineCaptions.map((c) => ({
        startSec: Number(((c.startFrame || 0) / meta.fps).toFixed(2)),
        endSec: Number((((c.startFrame || 0) + (c.durationInFrames || 60)) / meta.fps).toFixed(2)),
        text: c.text,
      }));
      transcriptSource = "timeline";
    }

    items.push({
      id: `${file.sourceLabel}:${file.relPath}`,
      source: file.sourceLabel,
      src: file.relPath,
      fileName: file.fileName,
      fullPath: file.fullPath,
      sizeBytes: file.sizeBytes,
      mtimeMs: file.mtimeMs,
      ...meta,
      transcriptSource,
      segments: segments || [],
      keyframes,
    });
  }

  const output = {
    version: 1,
    updatedAt: new Date().toISOString(),
    count: items.length,
    items,
  };

  await fs.mkdir(path.dirname(indexPath), { recursive: true });
  const tmpPath = `${indexPath}.tmp-${randomUUID()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  await fs.rename(tmpPath, indexPath);

  return {
    ...output,
    reindexedCount,
    reusedCount,
    indexPath,
  };
}

/**
 * Extract clean search terms from a natural-language Portuguese/English query
 * (e.g. `"onde eu falei sobre MCP?"` -> `["mcp"]`).
 * @param {string} query
 */
export function tokenizeQuery(query) {
  const norm = normalizeForSearch(query).replace(/[^a-z0-9\s]/g, " ");
  const rawTokens = norm.split(/\s+/).filter(Boolean);
  const filtered = rawTokens.filter((t) => t.length >= 2 && !SEARCH_STOPWORDS.has(t));
  return filtered.length > 0 ? filtered : rawTokens;
}

/**
 * Search indexed footage transcripts, filenames, and keyframes by natural language query.
 * @param {object} indexData
 * @param {string} query
 * @param {object} [options]
 */
export function searchFootageIndex(indexData, query, options = {}) {
  const tokens = tokenizeQuery(query);
  const maxResults = options.limit || 10;
  const paddingSec = (options.paddingMs ?? 400) / 1000;
  const targetFps = options.targetFps || 60;
  const matches = [];

  for (const item of indexData.items || []) {
    const fileHaystack = normalizeForSearch(`${item.fileName} ${item.src}`);
    const fileHits = tokens.filter((t) => fileHaystack.includes(t)).length;

    const segments = item.segments || [];
    if (segments.length > 0) {
      for (const seg of segments) {
        const textNorm = normalizeForSearch(seg.text);
        let score = 0;
        for (const tok of tokens) {
          if (textNorm.includes(tok)) {
            score += 10;
          }
        }
        if (score === 0) continue;
        score += fileHits * 2;

        const startSec = Math.max(0, Number((seg.startSec - paddingSec).toFixed(2)));
        const endSec = Math.min(
          item.durationSec || seg.endSec + paddingSec,
          Number((seg.endSec + paddingSec).toFixed(2)),
        );
        const trimBeforeFrames = Math.max(0, Math.round(startSec * targetFps));
        const durationInFrames = Math.max(1, Math.round((endSec - startSec) * targetFps));

        const nearestKeyframe = (item.keyframes || []).reduce((best, kf) => {
          if (!best) return kf;
          return Math.abs(kf.timeSec - seg.startSec) < Math.abs(best.timeSec - seg.startSec) ? kf : best;
        }, null);

        matches.push({
          score,
          id: item.id,
          source: item.source,
          src: item.src,
          fullPath: item.fullPath,
          fileName: item.fileName,
          matchedText: seg.text,
          startSec,
          endSec,
          timestamp: formatYouTubeTimestamp(startSec),
          nearestKeyframe,
          clipPayload: {
            id: `clip-${normalizeForSearch(tokens[0] || "match").replace(/[^a-z0-9]/g, "")}-${trimBeforeFrames}`,
            src: item.src,
            trimBeforeFrames,
            durationInFrames,
            volume: 1,
            muted: false,
            playbackRate: 1,
          },
        });
      }
    } else if (fileHits > 0) {
      const trimBeforeFrames = 0;
      const durationInFrames = Math.max(1, Math.round((item.durationSec || 5) * targetFps));
      matches.push({
        score: fileHits * 5,
        id: item.id,
        source: item.source,
        src: item.src,
        fullPath: item.fullPath,
        fileName: item.fileName,
        matchedText: `(match por nome do arquivo: ${item.fileName})`,
        startSec: 0,
        endSec: item.durationSec || 5,
        timestamp: "00:00",
        nearestKeyframe: (item.keyframes || [])[0] || null,
        clipPayload: {
          id: `clip-${normalizeForSearch(tokens[0] || "file").replace(/[^a-z0-9]/g, "")}-0`,
          src: item.src,
          trimBeforeFrames,
          durationInFrames,
          volume: 1,
          muted: false,
          playbackRate: 1,
        },
      });
    }
  }

  return {
    query,
    tokens,
    count: Math.min(maxResults, matches.length),
    matches: matches
      .sort((a, b) => b.score - a.score || a.startSec - b.startSec)
      .slice(0, maxResults),
  };
}

export async function loadFootageIndex(indexPath) {
  const raw = await fs.readFile(indexPath, "utf8");
  return JSON.parse(raw);
}
