Use `read` for static web; browser only if needed.

Line ranges go inside `path`, on every ranged call; there is no offset or limit parameter, and repeating a bare path does not advance:
- `{"path":"notes.txt:450-455"}` reads lines 450-455.
- :50 line 50; :50- from line 50 on; :50+150 counts lines; :-60 last 60; commas join them (:5-16,960-973).
- A single non-raw range also shows 1 line before and 3 after; non-raw reads may add the open/close line of a cut block.
{% if IS_HL_MODE %}
- :raw exact text without anchors/prefixes or the display-width limit; combine as :raw:2-4.
{% elif HAS_LINE_NUMBERS %}
- :raw exact text without line prefixes or the display-width limit; combine as :raw:2-4.
{% else %}
- :raw exact text without the display-width limit; combine as :raw:2-4.
{% endif %}

Sources:
- Bare code: declarations only; re-read only the omissions its footer names, never guess what `..`/`…` hides.
{% if IS_HL_MODE %}
- Selected file: `[foo.ts#1A2B]` snapshot+lines. Copy `[FILENAME#TAG]` for anchored edits; NEVER invent tag.
{% endif %}
<<<<<<< cc2623e2b6422cba892b123909ea0dfaf7b59ac6
- Directory: child listings cap at 12 (`… N more`); read the child, or page via :N-M.
- URLs: reader text/markdown, :raw original HTML; bare host:port needs a trailing slash.
- PDF, Office files and EPUB give text, notebooks editable cells; images are decoded inline.
- SQLite, archives, JSON/JSONL by jq filter, executable metadata, video, SVG as image, merge conflicts: read help://read/sources first for the selectors.
=======
- Directory: complete root; child listings cap at 12 (`… N more`), read child; page via :N-M/:-N.
- URLs: reader text/markdown, :raw original HTML; bare host:port needs trailing slash.
- PDF/DOCX/PPTX/XLSX/EPUB: extracted text; notebooks: editable cells; images: decoded inline.
- Also, with selectors in help://read/sources (read it before first use):
  - SQLite, archives (ZIP, TAR, 7z, RAR and more), JSON/JSONL by jq filter, executable metadata, audio, video (whole or a :start-end clip), SVG as image, merge conflicts.
>>>>>>> 104132af441ab8eeff2c08f724d4a9b84228667e
