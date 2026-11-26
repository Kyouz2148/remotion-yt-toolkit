import fs from "node:fs/promises";
import path from "node:path";

const PT_STOPWORDS = new Set([
  "a", "o", "as", "os", "um", "uma", "uns", "umas", "de", "do", "da", "dos", "das",
  "em", "no", "na", "nos", "nas", "por", "para", "pra", "com", "sem", "sob", "sobre",
  "e", "ou", "mas", "que", "se", "ao", "aos", "a", "é", "ser", "foi", "sao", "são",
  "como", "onde", "quando", "porque", "por", "eu", "voce", "você", "ele", "ela",
  "nos", "meu", "minha", "seu", "sua", "esse", "essa", "isso", "isto", "aqui", "ali",
  "the", "and", "for", "with", "this", "that", "from", "into", "your", "are",
]);

/**
 * Format seconds into YouTube chapter timestamps (`MM:SS` or `H:MM:SS`).
 * @param {number} totalSeconds
 * @returns {string}
 */
export function formatYouTubeTimestamp(totalSeconds) {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const pad = (n) => String(n).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${pad(minutes)}:${pad(seconds)}`;
}

/**
 * Normalize text for keyword scoring (removes diacritics and punctuation).
 * @param {string} value
 */
export function normalizeForSearch(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

/**
 * Compute clip start placements matching Remotion's `computeClipPlacements`.
 * @param {Array<object>} clips
 */
export function computeTimelineClipPlacements(clips = []) {
  const placements = [];
  let cursor = 0;

  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    const transition = i === 0 ? "none" : (clip.transition ?? "none");
    const rawOverlap = transition === "none" ? 0 : (clip.transitionDurationFrames ?? 18);
    const prevDuration = i > 0 ? clips[i - 1].durationInFrames : 0;
    const overlap = Math.min(
      rawOverlap,
      Math.floor(clip.durationInFrames / 2),
      Math.floor(prevDuration / 2),
    );
    const startFrame = Math.max(0, cursor - overlap);
    placements.push({
      clip,
      startFrame,
      transition,
      transitionDurationFrames: overlap,
    });
    cursor = startFrame + clip.durationInFrames;
  }

  return placements;
}

/**
 * Parse SRT or VTT transcript string into frame-aligned caption objects.
 * @param {string} content
 * @param {number} [fps=60]
 */
export function parseSubtitleFile(content, fps = 60) {
  const blocks = String(content || "")
    .replace(/\r\n/g, "\n")
    .replace(/^WEBVTT[^\n]*\n+/, "")
    .split(/\n{2,}/);

  const captions = [];
  const timeRe = /(?:(\d{1,2}):)?(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})[,.](\d{3})/;

  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    const timeLineIdx = lines.findIndex((l) => timeRe.test(l));
    if (timeLineIdx === -1) continue;
    const match = lines[timeLineIdx].match(timeRe);
    if (!match) continue;

    const toSec = (h, m, s, ms) =>
      Number(h || 0) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;

    const startSec = toSec(match[1], match[2], match[3], match[4]);
    const endSec = toSec(match[5], match[6], match[7], match[8]);
    const text = lines
      .slice(timeLineIdx + 1)
      .join(" ")
      .replace(/<[^>]+>/g, "")
      .trim();

    if (!text) continue;
    const startFrame = Math.max(0, Math.round(startSec * fps));
    const endFrame = Math.max(startFrame + 1, Math.round(endSec * fps));
    captions.push({
      id: `sub-${captions.length + 1}`,
      text,
      startFrame,
      durationInFrames: endFrame - startFrame,
    });
  }

  return captions;
}

/**
 * Extract top relevant keywords from timeline overlays, filenames, and captions.
 * @param {object} timeline
 * @param {Array<object>} captions
 * @param {string} [topicHint=""]
 */
export function extractKeywords(timeline, captions = [], topicHint = "") {
  const counts = new Map();

  const pushTokens = (text, weight = 1) => {
    const clean = normalizeForSearch(text).replace(/[^a-z0-9\s]/g, " ");
    for (const token of clean.split(/\s+/)) {
      if (token.length < 3 || PT_STOPWORDS.has(token) || /^\d+$/.test(token)) {
        continue;
      }
      counts.set(token, (counts.get(token) || 0) + weight);
    }
  };

  if (topicHint) pushTokens(topicHint, 5);
  if (timeline.title && timeline.title !== "Timeline Editor") pushTokens(timeline.title, 3);
  for (const t of timeline.texts || []) {
    pushTokens(`${t.kicker || ""} ${t.text || ""}`, 3);
  }
  for (const c of timeline.clips || []) {
    const base = path.basename(c.src || "", path.extname(c.src || ""));
    pushTokens(base, 1);
  }
  for (const cap of captions) {
    pushTokens(cap.text || "", 1);
  }

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([word]) => word);
}

/**
 * Derive clean YouTube chapters starting at 00:00 from texts, captions, and clips.
 * @param {object} timeline
 * @param {Array<object>} captions
 * @param {object} [options]
 */
export function buildYouTubeChapters(timeline, captions = [], options = {}) {
  const fps = timeline.fps || 60;
  const minGapSec = options.minChapterGapSec ?? 12;
  const candidates = [];

  for (const item of timeline.texts || []) {
    const sec = Math.max(0, Math.round((item.startFrame || 0) / fps));
    const label = item.kicker && item.text && item.text.length < 18
      ? `${item.text} — ${item.kicker}`
      : item.text;
    candidates.push({
      sec,
      title: String(label || "Capítulo").replace(/\s+/g, " ").trim(),
      priority: 3,
    });
  }

  const sortedCaptions = [...captions].sort((a, b) => (a.startFrame || 0) - (b.startFrame || 0));
  if (sortedCaptions.length > 0) {
    let lastBucketSec = -60;
    const bucketSizeSec = options.captionBucketSec ?? 45;
    for (const cap of sortedCaptions) {
      const sec = Math.max(0, Math.round((cap.startFrame || 0) / fps));
      if (sec - lastBucketSec < bucketSizeSec) continue;
      const snippet = String(cap.text || "")
        .replace(/[.!?]+$/, "")
        .trim()
        .split(/\s+/)
        .slice(0, 7)
        .join(" ");
      if (snippet.length >= 6) {
        candidates.push({
          sec,
          title: snippet.charAt(0).toUpperCase() + snippet.slice(1),
          priority: 2,
        });
        lastBucketSec = sec;
      }
    }
  }

  const placements = computeTimelineClipPlacements(timeline.clips || []);
  for (let i = 0; i < placements.length; i++) {
    const p = placements[i];
    const sec = Math.max(0, Math.round(p.startFrame / fps));
    const baseName = path.basename(p.clip.src || "", path.extname(p.clip.src || ""));
    candidates.push({
      sec,
      title: i === 0 ? "Introdução" : `Parte ${i + 1}: ${baseName}`,
      priority: 1,
    });
  }

  candidates.sort((a, b) => a.sec - b.sec || b.priority - a.priority);

  const chapters = [];
  for (const item of candidates) {
    const prev = chapters[chapters.length - 1];
    if (prev && Math.abs(item.sec - prev.sec) < minGapSec) {
      if (item.priority > prev.priority) {
        prev.title = item.title;
        prev.priority = item.priority;
      }
      continue;
    }
    chapters.push({ ...item });
  }

  if (chapters.length === 0) {
    chapters.push({ sec: 0, title: "Introdução", priority: 3 });
  } else if (chapters[0].sec > 5) {
    chapters.unshift({ sec: 0, title: "Introdução", priority: 3 });
  } else {
    chapters[0].sec = 0;
  }

  return chapters.map((ch) => ({
    seconds: ch.sec,
    timestamp: formatYouTubeTimestamp(ch.sec),
    title: ch.title,
    line: `${formatYouTubeTimestamp(ch.sec)} ${ch.title}`,
  }));
}

/**
 * Generate title ideas and A/B/C YouTubeThumbnail props variations matching YouTubeThumbnailSchema.
 * @param {object} timeline
 * @param {object} params
 */
export function buildTitleAndThumbnailPack(timeline, { keywords = [], chapters = [], topic = "", channelName = "" }) {
  const fps = timeline.fps || 60;
  const mainClip = (timeline.clips || [])[0];
  const videoSrc = mainClip?.src || "video.mp4";
  const clipDuration = mainClip?.durationInFrames || 300;
  const trimOffset = mainClip?.trimBeforeFrames || 0;

  const baseFrameA = trimOffset + Math.min(Math.max(10, Math.floor(clipDuration * 0.25)), clipDuration - 1);
  const baseFrameB = trimOffset + Math.min(Math.max(10, Math.floor(clipDuration * 0.55)), clipDuration - 1);
  const baseFrameC = trimOffset + Math.min(Math.max(10, Math.floor(clipDuration * 0.78)), clipDuration - 1);

  const primaryText =
    topic ||
    (timeline.texts && timeline.texts[0]?.text) ||
    keywords.slice(0, 3).join(" ") ||
    "Novo Projeto";
  const niceTopic =
    primaryText.charAt(0).toUpperCase() + primaryText.slice(1);
  const kickerBase =
    (timeline.texts && timeline.texts[0]?.kicker) ||
    (channelName ? `${channelName.toUpperCase()} · GUIA` : "BASTIDORES · 2026");

  const kw1 = keywords[0] ? keywords[0].toUpperCase() : "DEV";
  const kw2 = keywords[1] || "fluxo completo";
  const kw3 = keywords[2] || "na prática";

  const titleIdeas = [
    `${niceTopic}: Como Organizei Tudo na Prática`,
    `Meu Fluxo com ${kw1} + ${kw2} (Passo a Passo Real)`,
    `Por Que Mudei Meu Setup de ${niceTopic} (${chapters.length} Etapas)`,
    `${niceTopic} do Zero ao Ar: O Que Realmente Funciona`,
    `${niceTopic} — Bastidores, Ferramentas e Dicas (${kw3})`,
  ];

  const year = new Date().getFullYear();

  const thumbnailVariations = [
    {
      label: "A · Direto & Limpo (Azul)",
      props: {
        videoSrc,
        previewFrame: Math.max(0, Math.round(baseFrameA)),
        kicker: kickerBase,
        headline: niceTopic.length > 34 ? `${niceTopic.slice(0, 31)}...` : niceTopic,
        subheadline: `${keywords.slice(0, 3).join(" · ") || "Workflow completo na prática"}`,
        accentColor: "#38BDF8",
        overlayOpacity: 0.62,
      },
    },
    {
      label: "B · Curiosidade & Bastidores (Âmbar)",
      props: {
        videoSrc,
        previewFrame: Math.max(0, Math.round(baseFrameB)),
        kicker: `NOVO FLUXO · ${year}`,
        headline: `Como Uso ${kw1} no Dia a Dia`,
        subheadline: chapters[1]?.title || "Do bruto ao vídeo publicado",
        accentColor: "#F59E0B",
        overlayOpacity: 0.68,
      },
    },
    {
      label: "C · Técnico & Contrastado (Esmeralda)",
      props: {
        videoSrc,
        previewFrame: Math.max(0, Math.round(baseFrameC)),
        kicker: `${kw1} · NA PRÁTICA`,
        headline: `${niceTopic} Sem Complicação`,
        subheadline: `${chapters.length} capítulos · direto ao ponto`,
        accentColor: "#10B981",
        overlayOpacity: 0.65,
      },
    },
  ];

  // Note estimated second for preview frames for quick visual inspection
  const frameNotes = thumbnailVariations.map((v) => ({
    ...v,
    estimatedTime: formatYouTubeTimestamp(Math.round(v.props.previewFrame / fps)),
  }));

  return {
    titleIdeas,
    thumbnailVariations: frameNotes,
  };
}

/**
 * Generate a complete YouTube publishing pack (chapters, description, tags, title ideas, and thumbnail variations)
 * from Remotion's `timeline.json` and Whisper/timeline captions.
 * @param {object} timeline
 * @param {object} [options]
 */
export function generateYouTubePack(timeline, options = {}) {
  const captions = [
    ...(timeline.captions || []),
    ...(options.extraCaptions || []),
  ];
  const keywords = extractKeywords(timeline, captions, options.topic || "");
  const chapters = buildYouTubeChapters(timeline, captions, options);
  const { titleIdeas, thumbnailVariations } = buildTitleAndThumbnailPack(timeline, {
    keywords,
    chapters,
    topic: options.topic || "",
    channelName: options.channelName || "",
  });

  const hashtags = keywords
    .slice(0, 5)
    .map((kw) => `#${kw.replace(/[^a-zA-Z0-9]/g, "")}`)
    .filter((tag) => tag.length > 1);

  const transcriptPreview = captions
    .slice(0, 4)
    .map((c) => c.text)
    .join(" ")
    .trim();

  const descriptionLines = [
    options.topic
      ? `Neste vídeo você acompanha tudo sobre ${options.topic}, com foco em fluxo prático, ferramentas e resultados reais.`
      : `Neste vídeo mostro os detalhes práticos do fluxo apresentado em ${timeline.title || "nosso projeto"}.`,
    "",
  ];

  if (transcriptPreview) {
    descriptionLines.push(`Resumo da fala: "${transcriptPreview.slice(0, 200)}${transcriptPreview.length > 200 ? "..." : ""}"`, "");
  }

  descriptionLines.push("📌 Capítulos:");
  for (const ch of chapters) {
    descriptionLines.push(ch.line);
  }
  descriptionLines.push("");

  if (hashtags.length > 0) {
    descriptionLines.push(hashtags.join(" "));
  }

  const description = `${descriptionLines.join("\n").trimEnd()}\n`;

  const markdown = [
    `# YouTube Pack — ${titleIdeas[0]}`,
    "",
    "## Ideias de Título",
    ...titleIdeas.map((t, idx) => `${idx + 1}. ${t}`),
    "",
    "## Descrição Pronta",
    "```text",
    description.trimEnd(),
    "```",
    "",
    "## Tags SEO Sugeridas",
    keywords.join(", "),
    "",
    "## Variações de YouTubeThumbnail (`defaultProps`)",
    ...thumbnailVariations.flatMap((v) => [
      `### ${v.label} (frame ${v.props.previewFrame} · ~${v.estimatedTime})`,
      "```json",
      JSON.stringify(v.props, null, 2),
      "```",
      "",
    ]),
  ].join("\n");

  return {
    titleIdeas,
    chapters,
    description,
    tags: keywords,
    hashtags,
    thumbnailVariations,
    markdown,
  };
}

/**
 * Update `YouTubeThumbnailDefaults` inside `YouTubeThumbnail.tsx` safely so it becomes immediately active in Studio Props ({}).
 * @param {string} tsxFilePath
 * @param {object} props
 */
export async function applyYouTubeThumbnailDefaults(tsxFilePath, props) {
  const original = await fs.readFile(tsxFilePath, "utf8");
  const pattern = /export const YouTubeThumbnailDefaults:\s*YouTubeThumbnailProps\s*=\s*\{[\s\S]*?\};/;
  if (!pattern.test(original)) {
    throw new Error(`Não foi possível localizar YouTubeThumbnailDefaults em ${path.basename(tsxFilePath)}`);
  }
  const formatted = `export const YouTubeThumbnailDefaults: YouTubeThumbnailProps = ${JSON.stringify(props, null, 2)};`;
  const updated = original.replace(pattern, formatted);
  await fs.writeFile(tsxFilePath, updated, "utf8");
  return updated;
}
