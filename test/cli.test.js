"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const zlib = require("node:zlib");

const cli = path.resolve(__dirname, "..", "bin", "chat-takeout-md.js");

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

function makeZip(files, compress = false) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, input] of Object.entries(files)) {
    const fileName = Buffer.from(name);
    const content = Buffer.isBuffer(input) ? input : Buffer.from(input);
    const archivedContent = compress ? zlib.deflateRawSync(content) : content;
    const method = compress ? 8 : 0;
    const checksum = crc32(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(archivedContent.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(fileName.length, 26);
    locals.push(local, fileName, archivedContent);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(checksum, 16);
    entry.writeUInt32LE(archivedContent.length, 20);
    entry.writeUInt32LE(content.length, 24);
    entry.writeUInt16LE(fileName.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, fileName);
    offset += local.length + fileName.length + archivedContent.length;
  }
  const centralBuffer = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, end]);
}

function claudeJson() {
  return JSON.stringify([{
    uuid: "12345678-1234-1234-1234-123456789abc",
    name: "Example Claude chat",
    created_at: "2026-01-02T03:04:05.000000Z",
    updated_at: "2026-01-02T03:05:05.000000Z",
    chat_messages: [{
      sender: "human",
      created_at: "2026-01-02T03:04:05.000000Z",
      content: [{ type: "text", text: "Hello" }],
      files: [],
      attachments: [],
    }, {
      sender: "assistant",
      created_at: "2026-01-02T03:05:05.000000Z",
      content: [{ type: "text", text: "Hello back" }],
      files: [],
      attachments: [],
    }],
  }]);
}

function geminiHtml() {
  return `<html><body><div class="outer-cell x"><div class="mdl-grid"><div class="header-cell">Gemini-Apps</div><div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">Eingegebener Prompt: Test image<br>1 Datei angehaengt.<br>- <a href="diagram-aabbccddeeff0011.png">diagram.png</a><br>03.01.2026, 10:11:12 MEZ<br><p>Here is it: <img alt="Diagram" src="diagram-aabbccddeeff0011.png"></p></div><div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right"></div></div></div></body></html>`;
}

function fakePng() {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
}

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

test("detects nested Claude and Gemini directories and links an asset", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "chat-takeout-md-test-"));
  const source = path.join(temporary, "source");
  const output = path.join(temporary, "output");
  fs.mkdirSync(path.join(source, "Export", "Claude"), { recursive: true });
  fs.mkdirSync(path.join(source, "Takeout", "My Activity", "Gemini Apps"), { recursive: true });
  fs.writeFileSync(path.join(source, "Export", "Claude", "conversations.json"), claudeJson());
  const gemini = path.join(source, "Takeout", "My Activity", "Gemini Apps");
  fs.writeFileSync(path.join(gemini, "MeineAktivitaeten.html"), geminiHtml());
  fs.writeFileSync(path.join(gemini, "diagram-aabbccddeeff0011.png"), fakePng());

  const result = run([source, "--output", output]);
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(fs.readFileSync(path.join(output, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.sources.map((entry) => entry.count), [1, 1]);
  assert.equal(manifest.copiedAssets, 1);
  const geminiMarkdown = fs.readFileSync(path.join(output, "gemini", manifest.sources[1].files[0].file.split(path.sep).pop()), "utf8");
  assert.match(geminiMarkdown, /!\[Diagram\]\(\.\.\/assets\/gemini\/diagram-aabbccddeeff0011\.png\)/);
});

test("reads a ZIP archive and supports dry-run without output", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "chat-takeout-md-zip-test-"));
  const archive = path.join(temporary, "takeout.zip");
  const output = path.join(temporary, "output");
  fs.writeFileSync(archive, makeZip({
    "Takeout/Claude/conversations.json": claudeJson(),
    "Takeout/Gemini/MeineAktivitaeten.html": geminiHtml(),
    "Takeout/Gemini/diagram-aabbccddeeff0011.png": fakePng(),
  }, true));

  const dryRun = run([archive, "--dry-run", "--output", output]);
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.match(dryRun.stdout, /Claude: 1 conversations/);
  assert.match(dryRun.stdout, /Gemini: 1 activity entries/);
  assert.equal(fs.existsSync(output), false);

  const converted = run([archive, "--output", output]);
  assert.equal(converted.status, 0, converted.stderr);
  assert.equal(fs.existsSync(path.join(output, "index.md")), true);
});

test("converts a ZIP archive containing only Gemini data", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "chat-takeout-md-gemini-only-"));
  const archive = path.join(temporary, "gemini.zip");
  const output = path.join(temporary, "output");
  fs.writeFileSync(archive, makeZip({
    "Takeout/Gemini/MeineAktivitaeten.html": geminiHtml(),
    "Takeout/Gemini/diagram-aabbccddeeff0011.png": fakePng(),
  }, true));

  const result = run([archive, "--output", output]);
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(fs.readFileSync(path.join(output, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.sources.map((entry) => entry.count), [0, 1]);
});

test("converts a ZIP archive containing only Claude data", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "chat-takeout-md-claude-only-"));
  const archive = path.join(temporary, "claude.zip");
  const output = path.join(temporary, "output");
  fs.writeFileSync(archive, makeZip({
    "Takeout/Claude/conversations.json": claudeJson(),
  }, true));

  const result = run([archive, "--output", output]);
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(fs.readFileSync(path.join(output, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.sources.map((entry) => entry.count), [1, 0]);
});

test("requires --overwrite for a non-empty output directory", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "chat-takeout-md-output-test-"));
  const source = path.join(temporary, "source");
  const output = path.join(temporary, "output");
  fs.mkdirSync(path.join(source, "Claude"), { recursive: true });
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(source, "Claude", "conversations.json"), claudeJson());
  fs.writeFileSync(path.join(output, "keep.txt"), "keep");

  const refused = run([source, "--output", output]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /--overwrite/);

  const overwritten = run([source, "--output", output, "--overwrite"]);
  assert.equal(overwritten.status, 0, overwritten.stderr);
  assert.equal(fs.readFileSync(path.join(output, "keep.txt"), "utf8"), "keep");
  assert.equal(fs.existsSync(path.join(output, "index.md")), true);
});
