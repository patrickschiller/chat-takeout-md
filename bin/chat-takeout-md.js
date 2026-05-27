#!/usr/bin/env node

"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif"]);
const RESERVED_INPUT_FILES = new Set(["conversations.json", "users.json", "memories.json", ".DS_Store"]);

function printHelp() {
  console.log(`chat-takeout-md - Claude and Gemini data exports to Markdown

Usage:
  chat-takeout-md <export-directory-or-zip> [options]
  npx chat-takeout-md ./takeout.zip --output ./chat-archive

Options:
  -i, --input <path>      Export directory or ZIP archive (default: current directory)
  -o, --output <path>     Output directory (default: ./markdown-export)
      --claude <path>     Explicit Claude directory containing conversations.json
      --gemini <path>     Explicit Gemini directory containing MyActivity HTML
      --no-assets         Do not copy located attachments into the output
      --dry-run           Detect exports and report item counts without writing output
      --overwrite         Replace generated content in an existing output directory
  -h, --help              Show this help

Output:
  index.md                Index of all generated Markdown files
  manifest.json           Machine-readable conversion report
  claude/*.md             One file per Claude conversation
  gemini/*.md             One file per Gemini activity entry
  assets/<provider>/      Linked images and documents included in the export`);
}

function parseArgs(argv) {
  const options = {
    input: process.cwd(),
    output: null,
    claude: null,
    gemini: null,
    copyAssets: true,
    dryRun: false,
    overwrite: false,
  };
  let positionalInput = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg === "--no-assets") {
      options.copyAssets = false;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--overwrite") {
      options.overwrite = true;
    } else if (arg === "-i" || arg === "--input" || arg === "-o" || arg === "--output" ||
      arg === "--claude" || arg === "--gemini") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for ${arg}.`);
      }
      index += 1;
      if (arg === "-i" || arg === "--input") options.input = value;
      if (arg === "-o" || arg === "--output") options.output = value;
      if (arg === "--claude") options.claude = value;
      if (arg === "--gemini") options.gemini = value;
    } else if (!arg.startsWith("-") && !positionalInput) {
      options.input = arg;
      positionalInput = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  options.input = path.resolve(options.input);
  options.output = path.resolve(options.output || path.join(process.cwd(), "markdown-export"));
  if (options.claude) options.claude = path.resolve(options.claude);
  if (options.gemini) options.gemini = path.resolve(options.gemini);
  return options;
}

function exists(filePath) {
  try {
    fs.accessSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function ensureDir(directory) {
  fs.mkdirSync(directory, { recursive: true });
}

function escapeYaml(value) {
  return JSON.stringify(String(value == null ? "" : value));
}

function escapeMarkdownLabel(value) {
  return String(value).replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
}

function markdownPath(filePath) {
  return filePath.split(path.sep).map((segment) => encodeURIComponent(segment)).join("/");
}

function decodeEntities(value) {
  const entities = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: "\"",
    ndash: "-",
    mdash: "-",
    hellip: "...",
    rsquo: "'",
    lsquo: "'",
    rdquo: "\"",
    ldquo: "\"",
    bull: "*",
    emsp: "  ",
  };
  return String(value).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === "#") {
      const base = entity[1].toLowerCase() === "x" ? 16 : 10;
      const raw = base === 16 ? entity.slice(2) : entity.slice(1);
      const codePoint = Number.parseInt(raw, base);
      return Number.isNaN(codePoint) ? match : String.fromCodePoint(codePoint);
    }
    return entities[entity.toLowerCase()] ?? match;
  }).replace(/\u00a0/g, " ");
}

function stripTags(html) {
  return decodeEntities(String(html).replace(/<[^>]*>/g, ""));
}

function slugify(value, fallback) {
  const slug = String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72)
    .replace(/-+$/g, "");
  return slug || fallback;
}

function formatTimestamp(value) {
  return value ? String(value).replace(/\.\d{3,6}Z$/, "Z") : "";
}

function parseGeminiTimestamp(value) {
  const match = String(value).match(
    /(\d{2})\.(\d{2})\.(\d{4}),\s*(\d{2}):(\d{2}):(\d{2})\s*(MESZ|MEZ)/,
  );
  if (!match) return "";
  const [, day, month, year, hour, minute, second, zone] = match;
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${zone === "MESZ" ? "+02:00" : "+01:00"}`;
}

function datePrefix(value) {
  return value ? value.slice(0, 10) : "no-date";
}

function findGeminiHtml(directory) {
  if (!exists(directory)) return null;
  const candidates = fs.readdirSync(directory).filter((file) => /\.html?$/i.test(file));
  return candidates.find((file) => /meineaktivit/i.test(file.normalize("NFD").replace(/[\u0300-\u036f]/g, "")))
    || candidates[0]
    || null;
}

function walkFiles(directory, excludedDirectory) {
  if (!exists(directory)) return [];
  const results = [];
  for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
    const filePath = path.join(directory, dirent.name);
    if (excludedDirectory && (filePath === excludedDirectory || filePath.startsWith(`${excludedDirectory}${path.sep}`))) {
      continue;
    }
    if (dirent.isDirectory()) {
      results.push(...walkFiles(filePath, excludedDirectory));
    } else {
      results.push(filePath);
    }
  }
  return results;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const value of buffer) {
    crc ^= value;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function extractZipArchive(archive, targetDirectory) {
  const data = fs.readFileSync(archive);
  let eocd = -1;
  for (let index = Math.max(0, data.length - 65557); index <= data.length - 22; index += 1) {
    if (data.readUInt32LE(index) === 0x06054b50) eocd = index;
  }
  if (eocd < 0) throw new Error("ZIP archive has no readable central directory.");

  const count = data.readUInt16LE(eocd + 10);
  let offset = data.readUInt32LE(eocd + 16);
  for (let entry = 0; entry < count; entry += 1) {
    if (data.readUInt32LE(offset) !== 0x02014b50) throw new Error("Invalid ZIP central directory entry.");
    const method = data.readUInt16LE(offset + 10);
    const expectedCrc = data.readUInt32LE(offset + 16);
    const compressedSize = data.readUInt32LE(offset + 20);
    const uncompressedSize = data.readUInt32LE(offset + 24);
    const fileNameLength = data.readUInt16LE(offset + 28);
    const extraLength = data.readUInt16LE(offset + 30);
    const commentLength = data.readUInt16LE(offset + 32);
    const localOffset = data.readUInt32LE(offset + 42);
    const fileName = data.toString("utf8", offset + 46, offset + 46 + fileNameLength);
    offset += 46 + fileNameLength + extraLength + commentLength;

    const normalized = path.normalize(fileName.replaceAll("\\", "/"));
    if (path.isAbsolute(normalized) || normalized === ".." || normalized.startsWith(`..${path.sep}`)) {
      throw new Error(`Unsafe ZIP entry path: ${fileName}`);
    }
    const destination = path.join(targetDirectory, normalized);
    if (fileName.endsWith("/")) {
      ensureDir(destination);
      continue;
    }
    if (data.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("Invalid ZIP local file entry.");
    const localNameLength = data.readUInt16LE(localOffset + 26);
    const localExtraLength = data.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const content = data.subarray(start, start + compressedSize);
    let extracted;
    if (method === 0) extracted = content;
    else if (method === 8) extracted = zlib.inflateRawSync(content);
    else throw new Error(`Unsupported ZIP compression method ${method}: ${fileName}`);
    if (extracted.length !== uncompressedSize || crc32(extracted) !== expectedCrc) {
      throw new Error(`ZIP integrity check failed: ${fileName}`);
    }
    ensureDir(path.dirname(destination));
    fs.writeFileSync(destination, extracted);
  }
}

function prepareInput(options) {
  if (!exists(options.input)) throw new Error(`Input not found: ${options.input}`);
  const stats = fs.statSync(options.input);
  if (stats.isDirectory()) return { directory: options.input, cleanup: null, zipped: false };
  if (!/\.zip$/i.test(options.input)) throw new Error("Input must be a directory or .zip archive.");
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "chat-takeout-md-"));
  extractZipArchive(options.input, temporaryDirectory);
  return {
    directory: temporaryDirectory,
    cleanup: () => fs.rmSync(temporaryDirectory, { recursive: true, force: true }),
    zipped: true,
  };
}

function detectSources(options, inputDirectory) {
  const files = walkFiles(inputDirectory, options.output);
  const claude = options.claude || files.find((file) => path.basename(file) === "conversations.json");
  const htmlFiles = files.filter((file) => /\.html?$/i.test(path.basename(file)));
  const geminiHtml = htmlFiles.find((file) =>
    /meineaktivit|myactivity/i.test(path.basename(file).normalize("NFD").replace(/[\u0300-\u036f]/g, "")))
    || htmlFiles.find((file) => /gemini/i.test(file))
    || htmlFiles[0];
  return {
    claude: options.claude || (claude ? path.dirname(claude) : null),
    gemini: options.gemini || (geminiHtml ? path.dirname(geminiHtml) : null),
  };
}

function prepareOutput(options) {
  if (!exists(options.output)) {
    ensureDir(options.output);
    return;
  }
  const entries = fs.readdirSync(options.output);
  if (!entries.length) return;
  if (!options.overwrite) {
    throw new Error(`Output directory is not empty: ${options.output}. Use --overwrite to replace generated output.`);
  }
  for (const generated of ["index.md", "manifest.json", "claude", "gemini", "assets"]) {
    fs.rmSync(path.join(options.output, generated), { recursive: true, force: true });
  }
}

function assetIndex(directory, outputDirectory) {
  const files = walkFiles(directory, outputDirectory);
  const exact = new Map();
  const stems = new Map();
  const logicalNames = new Map();
  for (const filePath of files) {
    const name = path.basename(filePath);
    if (RESERVED_INPUT_FILES.has(name) || /\.html?$/i.test(name)) continue;
    exact.set(name, filePath);
    const stem = path.parse(name).name;
    if (!stems.has(stem)) stems.set(stem, []);
    stems.get(stem).push(filePath);
    if (path.extname(name) === "") {
      stems.set(name, [filePath, ...(stems.get(name) || []).filter((item) => item !== filePath)]);
    }
    const logicalName = name.replace(/-[0-9a-f]{16}(?=\.[^.]+$|$)/i, "");
    if (!logicalNames.has(logicalName)) logicalNames.set(logicalName, []);
    logicalNames.get(logicalName).push(filePath);
  }
  return { exact, stems, logicalNames };
}

function safeDecodeUri(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function localAssetReference(value) {
  return value && !/^(?:[a-z]+:|#|\/)/i.test(value);
}

function resolveAsset(reference, index) {
  if (!localAssetReference(reference)) return null;
  const decodedName = path.basename(safeDecodeUri(reference));
  if (index.exact.has(decodedName)) return index.exact.get(decodedName);
  const stem = path.parse(decodedName).name;
  const candidates = index.stems.get(stem);
  if (candidates && candidates[0]) return candidates[0];
  const logicalName = decodedName.replace(/-[0-9a-f]{16}(?=\.[^.]+$|$)/i, "");
  const logicalCandidates = index.logicalNames.get(logicalName);
  return logicalCandidates && logicalCandidates.length === 1 ? logicalCandidates[0] : null;
}

function sniffAssetType(filePath) {
  const buffer = fs.readFileSync(filePath).subarray(0, 16);
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { image: true, extension: ".png" };
  }
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return { image: true, extension: ".jpg" };
  }
  if (buffer.toString("ascii", 0, 4) === "GIF8") return { image: true, extension: ".gif" };
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    return { image: true, extension: ".webp" };
  }
  const extension = path.extname(filePath).toLowerCase();
  return { image: IMAGE_EXTENSIONS.has(extension), extension };
}

function createAssetManager(options) {
  const copied = new Map();
  const usedDestinations = new Map();

  function add(source, provider) {
    if (!source) return null;
    const key = path.resolve(source);
    if (copied.has(key)) return copied.get(key);

    const type = sniffAssetType(source);
    const original = path.basename(source);
    const originalExtension = path.extname(original);
    const normalizedName = type.image && type.extension && originalExtension.toLowerCase() !== type.extension
      ? `${original.slice(0, original.length - originalExtension.length)}${type.extension}`
      : (type.image && type.extension && !originalExtension ? `${original}${type.extension}` : original);
    const targetDirectory = path.join(options.output, "assets", provider);
    let targetName = normalizedName;
    let sequence = 2;
    while (usedDestinations.has(path.join(provider, targetName)) &&
      usedDestinations.get(path.join(provider, targetName)) !== key) {
      const parsed = path.parse(normalizedName);
      targetName = `${parsed.name}-${sequence}${parsed.ext}`;
      sequence += 1;
    }

    usedDestinations.set(path.join(provider, targetName), key);
    const target = path.join(targetDirectory, targetName);
    if (options.copyAssets) {
      ensureDir(targetDirectory);
      fs.copyFileSync(source, target);
    }
    const result = { source, target, targetName, provider, image: type.image };
    copied.set(key, result);
    return result;
  }

  function link(asset, markdownDirectory) {
    if (!asset) return null;
    if (!options.copyAssets) return markdownPath(path.relative(markdownDirectory, asset.source));
    return markdownPath(path.relative(markdownDirectory, asset.target));
  }

  return { add, link, copied };
}

function renderHtml(html, context) {
  const codeBlocks = [];
  let output = String(html || "").replace(/<pre[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_, content) => {
    const marker = `\n\n@@CODEBLOCK_${codeBlocks.length}@@\n\n`;
    codeBlocks.push(decodeEntities(content).replace(/^\n+|\n+$/g, ""));
    return marker;
  });

  output = output
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<img\b([^>]*)>/gi, (_, attributes) => {
      const src = attributes.match(/\bsrc="([^"]+)"/i)?.[1] || "";
      const alt = decodeEntities(attributes.match(/\balt="([^"]*)"/i)?.[1] || "Bild");
      const link = context.resolveLink(src);
      return link ? `![${escapeMarkdownLabel(alt || "Bild")}](${link})` : "";
    })
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_, attributes, labelHtml) => {
      const href = attributes.match(/\bhref="([^"]+)"/i)?.[1] || "";
      const label = stripTags(labelHtml).trim() || safeDecodeUri(path.basename(href)) || href;
      const link = context.resolveLink(href);
      return link ? `[${escapeMarkdownLabel(label)}](${link})` : label;
    })
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, content) =>
      `\n\n${"#".repeat(Number(level) + 1)} ${stripTags(content).trim()}\n\n`)
    .replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, "**$2**")
    .replace(/<(em|i)>([\s\S]*?)<\/\1>/gi, "*$2*")
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, content) => {
      const text = decodeEntities(content);
      const ticks = text.includes("`") ? "``" : "`";
      return `${ticks}${text}${ticks}`;
    })
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, content) => `\n- ${content.trim()}`)
    .replace(/<\/?(?:ul|ol)[^>]*>/gi, "\n")
    .replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, content) =>
      `\n\n> ${stripTags(content).trim().replace(/\n/g, "\n> ")}\n\n`)
    .replace(/<hr\s*\/?>/gi, "\n\n---\n\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(?:p|div|section|article|table|thead|tbody|tr)[^>]*>/gi, "\n\n")
    .replace(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi, (_, content) => `${stripTags(content).trim()} | `)
    .replace(/<[^>]*>/g, "");

  output = decodeEntities(output);
  for (let index = 0; index < codeBlocks.length; index += 1) {
    output = output.replace(`@@CODEBLOCK_${index}@@`, `\`\`\`\n${codeBlocks[index]}\n\`\`\``);
  }
  return output
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function jsonFence(value) {
  return `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
}

function markdownLinkForAttachment(name, filePath, provider, markdownDirectory, assets) {
  const asset = assets.add(filePath, provider);
  if (!asset) return null;
  const href = assets.link(asset, markdownDirectory);
  return asset.image
    ? `![${escapeMarkdownLabel(name || asset.targetName)}](${href})`
    : `[${escapeMarkdownLabel(name || asset.targetName)}](${href})`;
}

function renderClaudePart(part) {
  if (part.type === "text") return part.text || "";
  if (part.type === "thinking") {
    return `<details>\n<summary>Internal reasoning</summary>\n\n${part.thinking || ""}\n\n</details>`;
  }
  if (part.type === "tool_use") {
    return `#### Tool call: ${part.name || "Tool"}\n\n${jsonFence(part.input || {})}`;
  }
  if (part.type === "tool_result") {
    const result = Array.isArray(part.content)
      ? part.content.map((item) => item.text || JSON.stringify(item, null, 2)).join("\n\n")
      : JSON.stringify(part.content || {}, null, 2);
    return `#### Tool result: ${part.name || "Tool"}\n\n${result}`;
  }
  if (part.type === "token_budget") return "";
  if (part.type === "voice_note") return part.text || "_Sprachnachricht_";
  return `#### Content: ${part.type || "unknown"}\n\n${jsonFence(part)}`;
}

function convertClaude(options, assets) {
  if (!options.claude) return { provider: "claude", count: 0, files: [], unavailableAssets: 0 };
  const sourceFile = path.join(options.claude, "conversations.json");
  if (!exists(sourceFile)) return { provider: "claude", count: 0, files: [], unavailableAssets: 0 };
  const conversations = JSON.parse(fs.readFileSync(sourceFile, "utf8"));
  const outputDirectory = path.join(options.output, "claude");
  ensureDir(outputDirectory);
  const index = assetIndex(options.claude, options.output);
  const generatedFiles = [];
  let unavailableAssets = 0;

  for (const conversation of conversations) {
    const createdAt = formatTimestamp(conversation.created_at);
    const title = conversation.name || "Untitled conversation";
    const name = `${datePrefix(createdAt)}_${slugify(title, "chat")}_${conversation.uuid.slice(0, 8)}.md`;
    const destination = path.join(outputDirectory, name);
    const lines = [
      "---",
      "source: claude",
      `conversation_id: ${escapeYaml(conversation.uuid)}`,
      `title: ${escapeYaml(title)}`,
      `created_at: ${escapeYaml(createdAt)}`,
      `updated_at: ${escapeYaml(formatTimestamp(conversation.updated_at))}`,
      "---",
      "",
      `# ${title}`,
      "",
    ];

    if (conversation.summary) {
      lines.push("## Summary", "", conversation.summary.trim(), "");
    }
    lines.push("## Conversation", "");

    for (const message of conversation.chat_messages || []) {
      const author = message.sender === "human" ? "User" : "Claude";
      const timestamp = formatTimestamp(message.created_at);
      lines.push(`### ${author}${timestamp ? ` - ${timestamp}` : ""}`, "");
      const content = (message.content || []).map(renderClaudePart).filter(Boolean).join("\n\n").trim()
        || String(message.text || "").trim();
      lines.push(content || "_No text output present in export._", "");

      const references = [...(message.files || []), ...(message.attachments || [])];
      if (references.length) {
        lines.push("#### Attachments", "");
        for (const attachment of references) {
          const attachmentName = attachment.file_name || "File";
          const source = resolveAsset(attachmentName, index);
          const link = markdownLinkForAttachment(attachmentName, source, "claude", outputDirectory, assets);
          if (link) {
            lines.push(`- ${link}`);
          } else {
            unavailableAssets += 1;
            lines.push(`- ${attachmentName} _(binary file not included in export)_`);
          }
          if (attachment.extracted_content) {
            lines.push("", `<details>`, `<summary>Extracted content: ${attachmentName}</summary>`, "",
              "```text", attachment.extracted_content, "```", "", "</details>");
          }
        }
        lines.push("");
      }
    }
    fs.writeFileSync(destination, `${lines.join("\n").trimEnd()}\n`, "utf8");
    generatedFiles.push({ title, createdAt, file: path.relative(options.output, destination) });
  }
  return { provider: "claude", count: generatedFiles.length, files: generatedFiles, unavailableAssets };
}

function extractGeminiEntries(html) {
  const starts = [...html.matchAll(/<div class="outer-cell\b/g)].map((match) => match.index);
  return starts.map((start, index) => html.slice(start, starts[index + 1] || html.length));
}

function extractLocalReferences(html) {
  const references = [];
  for (const match of html.matchAll(/(?:href|src)="([^"]+)"/gi)) {
    if (localAssetReference(match[1]) && !references.includes(match[1])) references.push(match[1]);
  }
  return references;
}

function convertGemini(options, assets) {
  if (!options.gemini) return { provider: "gemini", count: 0, files: [], unavailableAssets: 0 };
  const htmlName = findGeminiHtml(options.gemini);
  if (!htmlName) return { provider: "gemini", count: 0, files: [], unavailableAssets: 0 };
  const html = fs.readFileSync(path.join(options.gemini, htmlName), "utf8");
  const entries = extractGeminiEntries(html);
  const outputDirectory = path.join(options.output, "gemini");
  ensureDir(outputDirectory);
  const index = assetIndex(options.gemini, options.output);
  const generatedFiles = [];
  let unavailableAssets = 0;

  entries.forEach((entry, entryIndex) => {
    const primary = entry.match(
      /<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">([\s\S]*?)<\/div><div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right">/i,
    )?.[1] || "";
    const timestampMatch = primary.match(/(\d{2}\.\d{2}\.\d{4},\s*\d{2}:\d{2}:\d{2}\s*(?:MESZ|MEZ))<br\s*\/?>/i);
    const timestampText = timestampMatch?.[1] || "";
    const createdAt = parseGeminiTimestamp(timestampText);
    const splitAt = timestampMatch ? timestampMatch.index : primary.length;
    const beforeTimestamp = primary.slice(0, splitAt);
    const responseHtml = timestampMatch ? primary.slice(splitAt + timestampMatch[0].length) : "";
    const firstBreak = beforeTimestamp.search(/<br\s*\/?>/i);
    const promptHtml = firstBreak >= 0 ? beforeTimestamp.slice(0, firstBreak) : beforeTimestamp;
    const noteHtml = firstBreak >= 0 ? beforeTimestamp.slice(firstBreak + beforeTimestamp.match(/<br\s*\/?>/i)[0].length) : "";
    const rawPrompt = stripTags(promptHtml)
      .replace(/^\s*(?:Eingegebener Prompt:|Aufforderung)\s*/i, "")
      .trim() || "Activity without prompt";
    const title = rawPrompt.length > 120 ? `${rawPrompt.slice(0, 117)}...` : rawPrompt;
    const localReferences = extractLocalReferences(entry);
    const localMap = new Map();
    for (const reference of localReferences) {
      const source = resolveAsset(reference, index);
      const asset = assets.add(source, "gemini");
      if (asset) localMap.set(reference, asset);
      else unavailableAssets += 1;
    }
    const resolveLink = (href) => {
      if (!href) return null;
      if (localMap.has(href)) return assets.link(localMap.get(href), outputDirectory);
      if (/^(?:javascript:|about:)/i.test(href)) return null;
      return localAssetReference(href) ? null : href;
    };
    const name = `${datePrefix(createdAt)}_${slugify(rawPrompt, "aktivitaet")}_${String(entryIndex + 1).padStart(4, "0")}.md`;
    const destination = path.join(outputDirectory, name);
    const lines = [
      "---",
      "source: gemini",
      `activity_entry: ${entryIndex + 1}`,
      `title: ${escapeYaml(title)}`,
      `created_at: ${escapeYaml(createdAt || timestampText)}`,
      "---",
      "",
      `# ${title}`,
      "",
      "## User",
      "",
      rawPrompt,
      "",
    ];
    const note = renderHtml(noteHtml, { resolveLink });
    if (note) lines.push("### Export notes", "", note, "");
    lines.push("## Gemini", "", renderHtml(responseHtml, { resolveLink }) || "_No response present in the activity export._", "");
    if (localMap.size) {
      lines.push("## Files", "");
      for (const [reference, asset] of localMap.entries()) {
        const href = assets.link(asset, outputDirectory);
        lines.push(`- [${escapeMarkdownLabel(safeDecodeUri(path.basename(reference)))}](${href})`);
      }
      lines.push("");
    } else if (localReferences.length) {
      lines.push("## Files", "", "_Referenced files were not included in the export._", "");
    }
    fs.writeFileSync(destination, `${lines.join("\n").trimEnd()}\n`, "utf8");
    generatedFiles.push({ title, createdAt: createdAt || timestampText, file: path.relative(options.output, destination) });
  });
  return { provider: "gemini", count: generatedFiles.length, files: generatedFiles, unavailableAssets };
}

function writeIndex(options, results, assets) {
  const lines = [
    "# Chat Markdown Archive",
    "",
    `Created: ${new Date().toISOString()}`,
    "",
    "## Overview",
    "",
  ];
  for (const result of results) {
    lines.push(`- ${result.provider === "claude" ? "Claude" : "Gemini"}: ${result.count} Markdown files`);
  }
  lines.push(`- Copied assets: ${options.copyAssets ? assets.copied.size : 0}`, "");
  const missing = results.reduce((total, result) => total + result.unavailableAssets, 0);
  if (missing) {
    lines.push(`Note: ${missing} attachment references could not be located as local files. Claude data exports frequently contain only file metadata.`, "");
  }
  lines.push("Gemini activity HTML exports provide prompt/response entries without a reliable conversation ID; each entry is therefore stored as a separate Markdown file.", "");
  for (const result of results) {
    lines.push(`## ${result.provider === "claude" ? "Claude" : "Gemini"}`, "");
    for (const item of result.files) {
      const displayTitle = item.title.replace(/\s+/g, " ").trim();
      lines.push(`- ${item.createdAt || "No date"} - [${escapeMarkdownLabel(displayTitle)}](${markdownPath(item.file)})`);
    }
    lines.push("");
  }
  fs.writeFileSync(path.join(options.output, "index.md"), `${lines.join("\n").trimEnd()}\n`, "utf8");
  fs.writeFileSync(path.join(options.output, "manifest.json"), `${JSON.stringify({
    createdAt: new Date().toISOString(),
    sources: results.map((result) => ({
      provider: result.provider,
      count: result.count,
      unavailableAssets: result.unavailableAssets,
      files: result.files,
    })),
    copiedAssets: options.copyAssets ? assets.copied.size : 0,
  }, null, 2)}\n`, "utf8");
}

function inspectSources(options) {
  let claudeCount = 0;
  let geminiCount = 0;
  if (options.claude && exists(path.join(options.claude, "conversations.json"))) {
    claudeCount = JSON.parse(fs.readFileSync(path.join(options.claude, "conversations.json"), "utf8")).length;
  }
  if (options.gemini) {
    const htmlName = findGeminiHtml(options.gemini);
    if (htmlName) geminiCount = extractGeminiEntries(fs.readFileSync(path.join(options.gemini, htmlName), "utf8")).length;
  }
  return { claudeCount, geminiCount };
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error.message}`);
    printHelp();
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    printHelp();
    return;
  }
  const preparedInput = prepareInput(options);
  try {
    const detected = detectSources(options, preparedInput.directory);
    options.claude = detected.claude;
    options.gemini = detected.gemini;
    const inspected = inspectSources(options);
    if (inspected.claudeCount === 0 && inspected.geminiCount === 0) {
      throw new Error("No Claude conversations.json or Gemini activity HTML export found.");
    }
    if (options.dryRun) {
      console.log(`Claude: ${inspected.claudeCount} conversations${options.claude ? ` (${options.claude})` : ""}`);
      console.log(`Gemini: ${inspected.geminiCount} activity entries${options.gemini ? ` (${options.gemini})` : ""}`);
      console.log("Dry run: no files written.");
      return;
    }
    prepareOutput(options);
    const assets = createAssetManager(options);
    const results = [convertClaude(options, assets), convertGemini(options, assets)];
    writeIndex(options, results, assets);
    for (const result of results) {
      console.log(`${result.provider === "claude" ? "Claude" : "Gemini"}: ${result.count} Markdown files`);
    }
    console.log(`Assets: ${options.copyAssets ? assets.copied.size : "not copied"}`);
    console.log(`Output: ${options.output}`);
  } finally {
    if (preparedInput.cleanup) preparedInput.cleanup();
  }
}

try {
  main();
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
}
