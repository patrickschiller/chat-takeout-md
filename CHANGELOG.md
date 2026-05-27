# Changelog

## 0.1.2 - 2026-05-27

- Fix conversion when a ZIP archive contains only Gemini or only Claude exports.

## 0.1.1 - 2026-05-27

- Correct the npm executable metadata so `npx chat-takeout-md` installs the CLI command.

## 0.1.0 - 2026-05-27

- Convert Claude `conversations.json` exports to Markdown.
- Convert Gemini Apps Google Takeout HTML activity exports to Markdown.
- Copy and link locally included attachments and embed images.
- Detect exports recursively from directories and ZIP archives.
- Provide dry-run and overwrite controls for terminal usage.
