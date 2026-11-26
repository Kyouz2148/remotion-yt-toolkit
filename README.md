<div align="center">

# remotion-yt-toolkit

**Automação completa de pós-produção para YouTube integrada ao Remotion (`TimelineEditor`, `YouTubeThumbnail` e `remotion-studio-mcp`): gere capítulos, descrição SEO, variações de capa e pesquise trechos falados nos seus vídeos brutos.**

</div>

---

## Recursos Principais

### 1. `yt-pack-generator` (`generate_youtube_pack`)
- Lê `timeline.json` (`clips`, `texts`, `captions`, `fps`) e legendas Whisper / `.srt` / `.vtt`.
- Gera automaticamente:
  - **Capítulos do YouTube** começando em `00:00`, combinando cards/títulos de cena, legendas e transições de clipe.
  - **Descrição pronta** + **hashtags** e **tags SEO**.
  - **5 ideias de títulos** em diferentes ângulos para teste.
  - **3 variações (`A`, `B`, `C`) de `defaultProps` para `YouTubeThumbnail`** (`videoSrc`, `previewFrame`, `kicker`, `headline`, `subheadline`, `accentColor`, `overlayOpacity`), podendo gravar direto no `YouTubeThumbnailDefaults` para ajuste ao vivo no Remotion Studio.

### 2. `footage-indexer` (`index_footage`, `search_footage`, `insert_footage_to_timeline`)
- Escaneia vídeos brutos em `studio/public/` e diretórios extras (ex.: pasta sincronizada do Google Drive no servidor), extraindo via `ffprobe`/`ffmpeg`:
  - Duração, resolução, FPS, codecs e keyframes com timestamps (`footage-keyframes/`).
  - Transcrições via sidecar (`.json`, `.srt`, `.vtt`), legendas da timeline ou Whisper (`@remotion/install-whisper-cpp`).
- Permite consultas em linguagem natural como **`"onde eu falei sobre MCP?"`**, retornando o timestamp exato, texto correspondente, frame mais próximo e payload pronto para corte.
- Insere o trecho exato diretamente no `timeline.json` da `TimelineEditor` (com transição e padding configuráveis).

---

## Fluxo no Remotion + Antigravity

```mermaid
flowchart LR
    A["Vídeos Brutos (public / Drive)"] -->|index_footage| B["footage-index.json + Keyframes"]
    B -->|search_footage| C["Trecho Exato (timestamp & frames)"]
    C -->|insert_footage_to_timeline| D["TimelineEditor (timeline.json)"]
    D -->|generate_youtube_pack| E["Capítulos + Descrição + Títulos"]
    D -->|generate_youtube_pack| F["YouTubeThumbnailDefaults (A/B/C)"]
```

---

## Instalação & Uso como CLI

```bash
git clone https://github.com/Kyouz2148/remotion-yt-toolkit.git
cd remotion-yt-toolkit
npm link
```

### Exemplos via CLI

```bash
# 1. Indexar vídeos da pasta public/ do seu Remotion Studio
remotion-yt-toolkit index --studio ./studio

# 2. Pesquisar um trecho falado nos vídeos indexados
remotion-yt-toolkit search --studio ./studio --query "onde eu falei sobre MCP?"

# 3. Inserir o trecho encontrado direto na TimelineEditor
remotion-yt-toolkit insert --studio ./studio --query "MCP"

# 4. Gerar YouTube Pack + aplicar variação A/B/C na YouTubeThumbnail
remotion-yt-toolkit yt-pack --studio ./studio --topic "Meu Setup Remotion" --apply-thumb 0 --out ./studio/out/YOUTUBE_PACK.md
```

---

## Ferramentas MCP adicionadas ao `remotion-studio-mcp`

Quando integrado ao servidor MCP (`src/server.js`), expõe diretamente para o Antigravity:
- `generate_youtube_pack`
- `index_footage`
- `search_footage`
- `insert_footage_to_timeline`

---

## Desenvolvimento e Testes

```bash
npm run check
npm test
```

## Licença

MIT — veja [LICENSE](./LICENSE).
