Made-up pages for `test/ocr*.test.js`, drawn with Pillow in the Liberation fonts:
the same five lines as a PNG, JPEG, JPEG 2000 and raw fax (CCITT group 4)
picture, a poor scan of them (`poor.jpg`: small, tilted, noisy and unevenly
lit) and one small table with and without lines.

`lines.png` (lines of a letter) and `figures.png` (words and amounts) are cut
up by `pages.js`, which puts the pieces on larger pages for the tests: tilted,
on a dark desk, in tables, forms and columns, beside a photo. `invoice.png`
(300 dpi) and `newsletter.png` (two columns) are clean pages, which the tests
also make paler, tint, stamp and draw on. `scan-pdf.js`
wraps pictures in small PDF files.
