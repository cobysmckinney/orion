// A workbook and a Word document made for the edit_document tests, small but
// with the parts a real one has: styles, formulas, a table, a chart, a pivot
// table, comments, printer settings and a part Gizmo does not know.
import { docxZip } from './docx-package.js';

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKGREL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const OOXML = 'application/vnd.openxmlformats-officedocument.';
const HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';
export const relationships = (entries) => `${HEADER}<Relationships xmlns="${PKGREL}">${entries.map(([id, type, target, mode]) =>
  `<Relationship Id="${id}" Type="${type.includes(':') ? type : `${REL}/${type}`}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`).join('')}</Relationships>`;
const types = (defaults, overrides) => `${HEADER}<Types xmlns="${TYPES}">${Object.entries({ rels: 'application/vnd.openxmlformats-package.relationships+xml',
  xml: 'application/xml', ...defaults }).map(([extension, type]) => `<Default Extension="${extension}" ContentType="${type}"/>`).join('')}${
  Object.entries(overrides).map(([part, type]) => `<Override PartName="/${part}" ContentType="${type}"/>`).join('')}</Types>`;

const PRICE_SHEET = `${HEADER}<worksheet xmlns="${MAIN}" xmlns:r="${REL}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="x14ac" xmlns:x14ac="http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac">` +
  '<sheetPr><tabColor rgb="FFFF0000"/></sheetPr><dimension ref="A1:D9"/><sheetViews><sheetView tabSelected="1" workbookViewId="0"/></sheetViews><sheetFormatPr defaultRowHeight="15" x14ac:dyDescent="0.25"/>' +
  '<cols><col min="1" max="1" width="20" customWidth="1"/><col min="6" max="6" width="12" style="2" customWidth="1"/></cols><sheetData>' +
  '<row r="1" spans="1:4" ht="30" customHeight="1" x14ac:dyDescent="0.25"><c r="A1" s="1" t="s"><v>0</v></c><c r="B1" s="1"/><c r="C1" s="1"/></row>' +
  '<row r="2" spans="1:4"><c r="A2" t="s"><v>1</v></c><c r="B2" s="2"><v>46000</v></c><c r="D2" t="s"><v>1</v></c></row>' +
  '<row r="3" spans="1:4"><c r="A3" t="s"><v>2</v></c><c r="B3" s="3"><v>0.2</v></c></row>' +
  '<row r="4" spans="1:4"><c r="A4" t="b"><v>1</v></c><c r="B4" s="4"><f>SUM(C7:C8)*B3</f><v>70</v></c></row>' +
  '<row r="6" spans="1:4"><c r="A6" s="1" t="s"><v>3</v></c><c r="B6" s="1" t="s"><v>4</v></c><c r="C6" s="1" t="s"><v>5</v></c><c r="D6" s="1" t="s"><v>6</v></c></row>' +
  '<row r="7" spans="1:4"><c r="A7" s="5" t="s"><v>7</v></c><c r="B7" s="4"><v>10</v></c><c r="C7" s="4"><v>15</v></c><c r="D7" s="4"><f>Orders[[#This Row],[Qty]]*Orders[[#This Row],[Price]]</f><v>150</v></c></row>' +
  '<row r="8" spans="1:4"><c r="A8" s="5" t="s"><v>8</v></c><c r="B8" s="4"><v>20</v></c><c r="C8" s="4"><v>10</v></c><c r="D8" s="4"><f>Orders[[#This Row],[Qty]]*Orders[[#This Row],[Price]]</f><v>200</v></c></row>' +
  '</sheetData><mergeCells count="1"><mergeCell ref="A1:C1"/></mergeCells>' +
  '<conditionalFormatting sqref="B7:B8"><cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan"><formula>15</formula></cfRule></conditionalFormatting>' +
  '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/><drawing r:id="rId1"/><legacyDrawing r:id="rId2"/><tableParts count="1"><tablePart r:id="rId3"/></tableParts></worksheet>';

const LOG_SHEET = `<x:worksheet xmlns:x="${MAIN}"><x:sheetData><x:row r="1"><x:c r="A1" t="inlineStr" s="1"><x:is><x:t>Day</x:t></x:is></x:c><x:c r="B1" t="inlineStr" s="1"><x:is><x:t>Hours</x:t></x:is></x:c></x:row>` +
  '<x:row r="2"><x:c r="A2" s="2"><x:v>46001</x:v></x:c><x:c r="B2" s="4"><x:v>7</x:v></x:c></x:row>' +
  '<x:row r="3"><x:c r="A3" s="2"><x:v>46002</x:v></x:c><x:c r="B3" s="4"><x:f t="shared" ref="B3:B4" si="0">B2+1</x:f><x:v>8</x:v></x:c></x:row>' +
  '<x:row r="4"><x:c r="A4" s="2"><x:v>46003</x:v></x:c><x:c r="B4" s="4"><x:f t="shared" si="0"/><x:v>9</x:v></x:c></x:row></x:sheetData></x:worksheet>';

const PIVOT_SHEET = `<worksheet xmlns="${MAIN}"><sheetData><row r="3"><c r="A3" t="inlineStr"><is><t>Row Labels</t></is></c><c r="B3" t="inlineStr"><is><t>Sum of Qty</t></is></c></row>` +
  '<row r="4"><c r="A4" t="inlineStr"><is><t>Bolt</t></is></c><c r="B4"><v>10</v></c></row></sheetData></worksheet>';

const STRINGS = ['Order form', 'Shared text', 'Tax', 'Item', 'Qty', 'Price', 'Total', 'Bolt', 'Nut'];

export function workbookParts() {
  const sheet = `${OOXML}spreadsheetml.`;
  return {
    '[Content_Types].xml': types({ vml: `${OOXML}vmlDrawing`, bin: `${sheet}printerSettings` }, {
      'xl/workbook.xml': `${sheet}sheet.main+xml`, 'xl/worksheets/sheet1.xml': `${sheet}worksheet+xml`, 'xl/worksheets/sheet2.xml': `${sheet}worksheet+xml`,
      'xl/worksheets/sheet3.xml': `${sheet}worksheet+xml`, 'xl/styles.xml': `${sheet}styles+xml`, 'xl/sharedStrings.xml': `${sheet}sharedStrings+xml`,
      'xl/calcChain.xml': `${sheet}calcChain+xml`, 'xl/tables/table1.xml': `${sheet}table+xml`, 'xl/comments1.xml': `${sheet}comments+xml`,
      'xl/drawings/drawing1.xml': `${OOXML}drawing+xml`, 'xl/charts/chart1.xml': `${OOXML}drawingml.chart+xml`,
      'xl/pivotTables/pivotTable1.xml': `${sheet}pivotTable+xml`, 'xl/pivotCache/pivotCacheDefinition1.xml': `${sheet}pivotCacheDefinition+xml`,
    }),
    '_rels/.rels': relationships([['rId1', 'officeDocument', 'xl/workbook.xml']]),
    'xl/workbook.xml': `${HEADER}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><workbookPr/><bookViews><workbookView/></bookViews><sheets><sheet name="Order" sheetId="1" r:id="rId1"/><sheet name="Work log" sheetId="2" r:id="rId2"/><sheet name="Pivot" sheetId="3" r:id="rId3"/></sheets>` +
      '<definedNames><definedName name="Order_date">Order!$B$2</definedName><definedName name="Quantities">Order!$B$7:$B$8</definedName><definedName name="Title">Order!$A$1:$C$1</definedName></definedNames>' +
      '<calcPr calcId="191029"/><pivotCaches><pivotCache cacheId="1" r:id="rId8"/></pivotCaches></workbook>',
    'xl/_rels/workbook.xml.rels': relationships([['rId1', 'worksheet', 'worksheets/sheet1.xml'], ['rId2', 'worksheet', 'worksheets/sheet2.xml'], ['rId3', 'worksheet', 'worksheets/sheet3.xml'],
      ['rId4', 'styles', 'styles.xml'], ['rId5', 'sharedStrings', 'sharedStrings.xml'], ['rId6', 'calcChain', 'calcChain.xml'], ['rId8', 'pivotCacheDefinition', 'pivotCache/pivotCacheDefinition1.xml'],
      ['rId9', 'http://example.test/unknown', 'extras/unknown.dat'], ['rId10', 'externalLinkPath', 'file:///C:/other/book.xlsx', 'External']]),
    'xl/worksheets/sheet1.xml': PRICE_SHEET,
    'xl/worksheets/_rels/sheet1.xml.rels': relationships([['rId1', 'drawing', '../drawings/drawing1.xml'], ['rId2', 'vmlDrawing', '../drawings/vmlDrawing1.vml'], ['rId3', 'table', '../tables/table1.xml'], ['rId4', 'comments', '../comments1.xml']]),
    'xl/worksheets/sheet2.xml': LOG_SHEET,
    'xl/worksheets/sheet3.xml': PIVOT_SHEET,
    'xl/worksheets/_rels/sheet3.xml.rels': relationships([['rId1', 'pivotTable', '../pivotTables/pivotTable1.xml']]),
    'xl/styles.xml': `${HEADER}<styleSheet xmlns="${MAIN}"><numFmts count="1"><numFmt numFmtId="164" formatCode="&quot;Day&quot;\\ 0.0"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="14"/><name val="Calibri"/></font></fonts>` +
      '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="6"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
      '<xf numFmtId="9" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles><dxfs count="1"><dxf><font><color rgb="FF9C0006"/></font></dxf></dxfs></styleSheet>',
    'xl/sharedStrings.xml': `${HEADER}<sst xmlns="${MAIN}" count="11" uniqueCount="9">${STRINGS.map((text, index) => (index === 1
      ? '<si><r><rPr><b/></rPr><t>Shared</t></r><r><t xml:space="preserve"> text</t></r></si>' : `<si><t>${text}</t></si>`)).join('')}</sst>`,
    'xl/calcChain.xml': `${HEADER}<calcChain xmlns="${MAIN}"><c r="B4" i="1"/><c r="D7"/><c r="D8"/><c r="B3" i="2"/><c r="B4"/></calcChain>`,
    'xl/tables/table1.xml': `${HEADER}<table xmlns="${MAIN}" id="1" name="Orders" displayName="Orders" ref="A6:D8" totalsRowShown="0"><autoFilter ref="A6:D8"/><tableColumns count="4"><tableColumn id="1" name="Item"/><tableColumn id="2" name="Qty"/><tableColumn id="3" name="Price"/>` +
      '<tableColumn id="4" name="Total"><calculatedColumnFormula>Orders[[#This Row],[Qty]]*Orders[[#This Row],[Price]]</calculatedColumnFormula></tableColumn></tableColumns><tableStyleInfo name="TableStyleMedium2" showRowStripes="1"/></table>',
    'xl/comments1.xml': `${HEADER}<comments xmlns="${MAIN}"><authors><author>Ana</author></authors><commentList><comment ref="B7" authorId="0"><text><r><t>Check with stock</t></r></text></comment></commentList></comments>`,
    'xl/drawings/vmlDrawing1.vml': '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe"/>' +
      '<v:shape id="_x0000_s1025" type="#_x0000_t202" style="position:absolute;visibility:hidden"><v:textbox/><x:ClientData ObjectType="Note"><x:Anchor>2, 15, 6, 10, 4, 15, 9, 4</x:Anchor><x:Row>6</x:Row><x:Column>1</x:Column></x:ClientData></v:shape></xml>',
    'xl/drawings/drawing1.xml': `${HEADER}<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><xdr:twoCellAnchor><xdr:from><xdr:col>5</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>5</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>11</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>18</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
      `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="Chart 1"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="${REL}" r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>`,
    'xl/drawings/_rels/drawing1.xml.rels': relationships([['rId1', 'chart', '../charts/chart1.xml']]),
    'xl/charts/chart1.xml': `${HEADER}<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:plotArea><c:layout/><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/><c:ser><c:idx val="0"/><c:order val="0"/><c:val><c:numRef><c:f>Order!$B$7:$B$8</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="2"/><c:pt idx="0"><c:v>10</c:v></c:pt><c:pt idx="1"><c:v>20</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser><c:axId val="1"/><c:axId val="2"/></c:barChart>` +
      '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:crossAx val="1"/></c:valAx></c:plotArea><c:plotVisOnly val="1"/></c:chart></c:chartSpace>',
    'xl/pivotTables/pivotTable1.xml': `${HEADER}<pivotTableDefinition xmlns="${MAIN}" name="PivotTable1" cacheId="1" dataCaption="Values"><location ref="A3:B4" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/><pivotFields count="1"><pivotField/></pivotFields></pivotTableDefinition>`,
    'xl/pivotTables/_rels/pivotTable1.xml.rels': relationships([['rId1', 'pivotCacheDefinition', '../pivotCache/pivotCacheDefinition1.xml']]),
    'xl/pivotCache/pivotCacheDefinition1.xml': `${HEADER}<pivotCacheDefinition xmlns="${MAIN}" saveData="0" refreshOnLoad="1"><cacheSource type="worksheet"><worksheetSource name="Orders"/></cacheSource><cacheFields count="1"><cacheField name="Item"/></cacheFields></pivotCacheDefinition>`,
    'xl/extras/unknown.dat': Buffer.from([0, 255, 1, 254, 80, 75, 3, 4, 0]),
  };
}

const run = (text, properties = '') => `<w:r>${properties && `<w:rPr>${properties}</w:rPr>`}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const paragraph = (...content) => `<w:p>${content.join('')}</w:p>`;
export { run as wordRun, paragraph as wordParagraph };
export const control = (properties, content) => `<w:sdt><w:sdtPr>${properties}</w:sdtPr><w:sdtContent>${content}</w:sdtContent></w:sdt>`;
const cell = (...content) => `<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>${content.join('')}</w:tc>`;

// "{{Client}}" is split over three runs, as Word does after spelling checks.
const SPLIT = paragraph(run('Dear {{'), '<w:proofErr w:type="spellStart"/>', run('Cli', '<w:b/><w:color w:val="FF0000"/>'), '<w:bookmarkStart w:id="0" w:name="here"/><w:bookmarkEnd w:id="0"/>', run('ent}}, hello', '<w:i/>'));

export const WORD_BODY = [
  `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>${run('Offer for {{Client}}')}</w:p>`,
  SPLIT,
  paragraph(run('Commented {{Amount}}'), '<w:commentRangeStart w:id="1"/>', run(' here'), '<w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r>'),
  paragraph(run('Contact: '), control('<w:rPr><w:b/></w:rPr><w:alias w:val="Contact name"/><w:tag w:val="contact"/><w:id w:val="5"/><w:showingPlcHdr/><w:text/>', run('Click to enter a name', '<w:rStyle w:val="PlaceholderText"/>'))),
  control('<w:tag w:val="terms"/>', paragraph(run('Old terms, first', '<w:u w:val="single"/>')) + paragraph(run('Old terms, second'))),
  `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid><w:tr>${cell(paragraph(run('Item', '<w:b/>')))}${cell(paragraph(run('Price', '<w:b/>')))}</w:tr>` +
    `<w:tr>${cell(paragraph(run('Con', '<w:i/>'), run('sulting')))}${cell('<w:p><w:pPr><w:jc w:val="right"/><w:rPr><w:b/></w:rPr></w:pPr></w:p>')}</w:tr></w:tbl>`,
  paragraph('<w:ins w:id="9" w:author="Ana" w:date="2026-01-01T00:00:00Z">' + run('Tracked {{Later}}') + '</w:ins>'),
  paragraph('<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> REF title </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>', run('Offer for {{Client}}, {{Field}}'), '<w:r><w:fldChar w:fldCharType="end"/></w:r>'),
  paragraph(run('Closing line')),
].join('');

export function wordParts(body = WORD_BODY, settings = '') {
  const word = `${OOXML}wordprocessingml.`;
  const root = (name, content) => `${HEADER}<w:${name} xmlns:w="${WORD}" xmlns:r="${REL}">${content}</w:${name}>`;
  return {
    '[Content_Types].xml': types({ png: 'image/png' }, { 'word/document.xml': `${word}document.main+xml`, 'word/styles.xml': `${word}styles+xml`, 'word/settings.xml': `${word}settings+xml`,
      'word/header1.xml': `${word}header+xml`, 'word/comments.xml': `${word}comments+xml` }),
    '_rels/.rels': relationships([['rId1', 'officeDocument', 'word/document.xml']]),
    'word/document.xml': root('document', `<w:body>${body}<w:sectPr><w:headerReference w:type="default" r:id="rId3"/><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body>`),
    'word/_rels/document.xml.rels': relationships([['rId1', 'styles', 'styles.xml'], ['rId2', 'settings', 'settings.xml'], ['rId3', 'header', 'header1.xml'], ['rId4', 'comments', 'comments.xml'],
      ['rId5', 'hyperlink', 'https://example.test/', 'External'], ['rId6', 'image', 'https://example.test/linked.png', 'External']]),
    'word/styles.xml': root('styles', '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/></w:rPr></w:style>' +
      '<w:style w:type="character" w:styleId="PlaceholderText"><w:name w:val="Placeholder Text"/><w:rPr><w:color w:val="808080"/></w:rPr></w:style><w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/></w:style>'),
    'word/settings.xml': root('settings', settings),
    'word/header1.xml': root('hdr', paragraph(run('For {{Client}}'))),
    'word/comments.xml': root('comments', `<w:comment w:id="1" w:author="Ana" w:initials="A">${paragraph(run('Is {{Client}} right?'))}</w:comment>`),
    'word/media/image1.png': Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]),
    'customXml/item1.xml': '<data xmlns="urn:example"><unknown attr="1"/></data>',
  };
}

// The parts with one text replaced, which must be there.
export function altered(parts, name, from, to) {
  if (!parts[name].includes(from)) throw new Error(`${name} does not hold ${from}`);
  return { ...parts, [name]: parts[name].replace(from, () => to) };
}
export const packed = (parts, options) => docxZip(parts, options);
