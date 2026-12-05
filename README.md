# PDF Ink

Handwrite on PDFs in VS Code with a pen display.

![PDF Ink: writing, highlighting, erasing, lasso, find and table of contents](images/demo.gif)

## Getting started
Right-click a PDF → **Open with PDF Ink**.

Tested with an iPad and Apple Pencil as a pen display for a Mac (via Sidecar).

## Tools
| Tool | Key |
|---|---|
| Pen (pressure-sensitive) | `P` |
| Highlighter | `H` |
| Eraser (whole stroke or partial) | `E` |
| Lasso (move, delete, recolor) | `L` |
| Pan | `V` or hold `Space` |
| Select text (copy with `⌘C`) | `I` |
| Text box | `T` |
| Edit PDF text | `R` |
| Signature | `G` |

## Text
- **Select text** (`I`): drag over the PDF's text and copy it with `⌘C` / `Ctrl+C` or right-click → **Copy**.
- **Text box** (`T`): click empty space and type. Long lines wrap. Click a box to select it (Delete removes it, color and font size apply to it), drag it to move it, click it again to edit. While typing, drag the small ✥ handle to move the box.
- **Edit PDF text** (`R`): click a line of the PDF's own text and change it. PDF Ink covers the original line in its background color and draws your text on top, in a similar standard font (Helvetica, Times or Courier) squeezed to the original width. Set it back to the original text to remove the edit. Your PDF stays unchanged; the edit is baked in only when you **Export**.

## Navigation
- **Table of contents** (☰ button, top left): the PDF's own outline as a dropdown. Type to filter, click an entry to jump.
- **Find** (`⌘F` / `Ctrl+F` or 🔍): highlights every match. `Enter` / `⇧Enter` for next / previous, `Esc` closes.

Undo with `⌘Z`, redo with `⇧⌘Z`. Zoom by pinching or with `⌘` + scroll.

**Pen only** makes your finger scroll while only the pen draws. **Smooth** evens out shaky handwriting.

## Signature
Tool `G`. The first time, choose an image of your signature: a PNG with a transparent background, or a photo/scan on white paper (the paper is made transparent automatically). It's remembered for all PDFs; **Change…** in the toolbar picks another one.
Click to place it, drag to move, drag the corner handle to resize, Delete removes it. It's baked into the PDF on **Export**.

## Your ink
Ink and text save automatically to `yourfile.pdf.ink.json`, by default next to the PDF. The PDF itself is never changed. Keep the two files together when you move or rename them.

To keep the ink files elsewhere, click **⚙** (left of Export) and pick a place: next to the PDF, a folder inside the project, or one fixed folder, for this project or all projects. The open PDF's ink file moves there right away; other PDFs' files move when you next open them.

The same setting is **PDF Ink: Ink Folder** (`pdfInk.inkFolder`) in VS Code's settings:
- a relative path such as `.pdf-ink` puts them in that folder of the workspace, mirroring the PDF's sub-folders (`.pdf-ink/lectures/01.pdf.ink.json`),
- an absolute path puts them in that folder for all your projects.

Set it under **Workspace** settings (`.vscode/settings.json`) to use a different folder per repository, or under **User** settings as the default.

**Export** creates a copy of the PDF with your ink in it, for example to share.

## Privacy
Everything runs locally. No data leaves your computer.

---
MIT License. Third-party licenses are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Build from source: `npm install && npm run package`.
