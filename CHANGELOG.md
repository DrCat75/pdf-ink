# Changelog

## 0.4.0
- Select text (`I`, next to Pan): select the PDF's text and copy it with ⌘C / Ctrl+C or right-click → Copy.
- Text boxes (`T`): type notes anywhere on the page. Click to select (recolor, font size, Delete), drag to move, click again to edit; lasso them together with ink.
- Edit PDF text (`R`): click a line of the PDF and change it (cover & replace, kept in the sidecar, baked in on Export).
- Signature (`G`): upload your signature once (transparent PNG, or a photo on white paper, which is made transparent), then place, move and resize it on any PDF.
- Where the `.ink.json` files are stored is now configurable, per workspace/repository or globally: ⚙ Settings panel in the toolbar, or the `pdfInk.inkFolder` setting. The ink file moves along when the setting changes.
- A failed save no longer blocks later saves.

## 0.3.1
- README: demo animation (writing, lasso, eraser, find, table of contents next to code).

## 0.3.0
- Table of contents: dropdown from the PDF's outline (bookmarks), collapsible, with a filter box and page numbers. Opens at the current section.
- Find in PDF (⌘F / Ctrl+F): highlights all matches, Enter / ⇧Enter (or ⌘G / ⇧⌘G) steps through them, "Aa" toggles match case. Phrases that wrap across lines are found too.

## 0.2.1
- Added GitHub repository and issue tracker links. Simpler README.

## 0.2.0
First public release.
- Pressure-sensitive pen with adjustable stroke smoothing, multiply-blend highlighter
- Eraser: whole stroke or partial (cuts strokes)
- Lasso: select, move, delete, recolor
- Undo/redo, zoom (pinch / ⌘-scroll), pan (Space or hand tool), "pen only" palm rejection
- Ink autosaves to a `<file>.pdf.ink.json` sidecar. The PDF itself is never modified
- Export a copy of the PDF with the ink as vector paths
