const net = require('net');
const fs = require('fs');
const path = require('path');

const HOST = '0.0.0.0';
const PORT = 9100;
const OUTPUT_DIR = path.join(__dirname, 'mock_printer_output');

if (!fs.existsSync(OUTPUT_DIR)) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
}

let jobCounter = 0;

function toHex(buffer) {
  return [...buffer]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join(' ');
}

function escapeHtml(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function decodeByte(byte) {
  if (byte >= 32 && byte <= 126) {
    return String.fromCharCode(byte);
  }

  if (byte >= 160 && byte <= 255) {
    return Buffer.from([byte]).toString('latin1');
  }

  return '';
}

function cloneStyle(style) {
  return {
    align: style.align,
    bold: style.bold,
    underline: style.underline,
    invert: style.invert,
    widthMul: style.widthMul,
    heightMul: style.heightMul,
    font: style.font,
  };
}

function createDefaultStyle() {
  return {
    align: 'left',
    bold: false,
    underline: false,
    invert: false,
    widthMul: 1,
    heightMul: 1,
    font: 'A',
  };
}

function createTextNode(style, text = '') {
  return {
    type: 'text',
    text,
    style: cloneStyle(style),
  };
}

function createLine(style) {
  return {
    align: style.align,
    hasAbsolutePositioning: false,
    renderedDots: 0,
    segments: [],
  };
}

function stylesEqual(left, right) {
  return (
    left.align === right.align &&
    left.bold === right.bold &&
    left.underline === right.underline &&
    left.invert === right.invert &&
    left.widthMul === right.widthMul &&
    left.heightMul === right.heightMul &&
    left.font === right.font
  );
}

function getCharWidthDots(style) {
  const baseWidth = style.font === 'B' ? 9 : 12;
  return baseWidth * style.widthMul;
}

function lineHasText(line) {
  return line.segments.some((segment) => segment.type === 'text' && segment.text.length > 0);
}

function lineHasNonTextSegments(line) {
  return line.segments.some((segment) => segment.type !== 'text');
}

function isLineEmpty(line) {
  return !line || (!lineHasText(line) && !lineHasNonTextSegments(line));
}

function compressBlankLines(lines) {
  const result = [];
  let previousBlank = false;

  for (const line of lines) {
    const isBlank =
      !line ||
      line.segments.length === 0 ||
      line.segments.every(
        (segment) => segment.type === 'text' && segment.text.trim().length === 0
      );

    if (isBlank) {
      if (!previousBlank) {
        result.push(line);
      }
      previousBlank = true;
      continue;
    }

    result.push(line);
    previousBlank = false;
  }

  return result;
}

function normalizeTextPreview(text) {
  return (
    text
      .split('\n')
      .map((line) => line.replace(/\r/g, ''))
      .map((line) => line.trimEnd())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trimEnd() + '\n'
  );
}

function classifyLine(lineText) {
  const trimmed = lineText.trim();

  if (!trimmed) return 'blank';
  if (/^pedido\b|^order\b/i.test(trimmed)) return 'order';
  if (/subtotal|sub total/i.test(trimmed)) return 'subtotal';
  if (/^total\b/i.test(trimmed)) return 'total';
  if (/obrigado|thanks|volte sempre/i.test(trimmed)) return 'footer';
  if (/^\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}/.test(trimmed)) return 'datetime';
  if (/^\d{1,2}:\d{2}/.test(trimmed)) return 'datetime';
  if (/^-{10,}$/.test(trimmed)) return 'separator';
  if (/\d/.test(trimmed) && /[a-zA-ZÀ-ÿ]/.test(trimmed)) return 'item_or_value';

  return 'text';
}

function lineToPlainText(line) {
  return line.segments
    .filter((segment) => segment.type === 'text')
    .map((segment) => segment.text)
    .join('')
    .trimEnd();
}

function parseEscPos(buffer) {
  const events = [];
  const lines = [];

  let style = createDefaultStyle();
  let currentLine = createLine(style);
  let cursorDots = 0;

  function ensureTextSegment() {
    const last = currentLine.segments[currentLine.segments.length - 1];

    if (last && last.type === 'text' && stylesEqual(last.style, style)) {
      return last;
    }

    const node = createTextNode(style, '');
    currentLine.segments.push(node);
    return node;
  }

  function flushLine() {
    lines.push(currentLine);
    currentLine = createLine(style);
    cursorDots = 0;
  }

  function applyLineAlignment(align) {
    style.align = align;

    if (!lineHasText(currentLine) && currentLine.segments.length === 0) {
      currentLine.align = align;
    }
  }

  function moveToAbsolutePosition(positionDots) {
    cursorDots = positionDots;

    if (positionDots > 0) {
      currentLine.hasAbsolutePositioning = true;
    }

    if (lineHasText(currentLine)) {
      currentLine.align = 'left';
    }
  }

  function padToCursorPosition() {
    if (cursorDots <= currentLine.renderedDots) {
      return;
    }

    const charWidth = getCharWidthDots(style);
    const missingDots = cursorDots - currentLine.renderedDots;
    const spaceCount = Math.ceil(missingDots / charWidth);

    if (spaceCount <= 0) {
      return;
    }

    const node = ensureTextSegment();
    node.text += ' '.repeat(spaceCount);
    currentLine.renderedDots += spaceCount * charWidth;
  }

  function appendText(text) {
    if (!text) return;

    padToCursorPosition();

    const node = ensureTextSegment();
    node.text += text;
    currentLine.renderedDots += [...text].length * getCharWidthDots(style);
    cursorDots = currentLine.renderedDots;
  }

  for (let i = 0; i < buffer.length; i++) {
    const byte = buffer[i];

    if (byte === 0x0a) {
      events.push(`line_feed @ byte ${i}`);
      flushLine();
      continue;
    }

    if (byte === 0x0d) {
      continue;
    }

    if (byte === 0x09) {
      appendText('    ');
      continue;
    }

    if (byte === 0x1b) {
      const n1 = buffer[i + 1];

      if (n1 === 0x40) {
        style = createDefaultStyle();
        applyLineAlignment(style.align);
        cursorDots = 0;
        events.push(`init @ byte ${i}`);
        i += 1;
        continue;
      }

      if (
        n1 === 0x24 &&
        typeof buffer[i + 2] !== 'undefined' &&
        typeof buffer[i + 3] !== 'undefined'
      ) {
        const positionDots = buffer[i + 2] + (buffer[i + 3] << 8);
        moveToAbsolutePosition(positionDots);
        events.push(`absolute_position=${positionDots} @ byte ${i}`);
        i += 3;
        continue;
      }

      if (n1 === 0x61 && typeof buffer[i + 2] !== 'undefined') {
        const raw = buffer[i + 2];
        const normalized =
          raw === 48 ? 0 :
          raw === 49 ? 1 :
          raw === 50 ? 2 :
          raw;

        const align =
          normalized === 0 ? 'left' :
          normalized === 1 ? 'center' :
          normalized === 2 ? 'right' :
          'left';

        applyLineAlignment(align);
        events.push(`align=${style.align} @ byte ${i}`);
        i += 2;
        continue;
      }

      if (n1 === 0x45 && typeof buffer[i + 2] !== 'undefined') {
        style.bold = buffer[i + 2] !== 0;
        events.push(`bold=${style.bold} @ byte ${i}`);
        i += 2;
        continue;
      }

      if (n1 === 0x2d && typeof buffer[i + 2] !== 'undefined') {
        style.underline = buffer[i + 2] !== 0;
        events.push(`underline=${style.underline} @ byte ${i}`);
        i += 2;
        continue;
      }

      if (n1 === 0x21 && typeof buffer[i + 2] !== 'undefined') {
        const mode = buffer[i + 2];
        style.bold = (mode & 0x08) !== 0;
        style.underline = (mode & 0x80) !== 0;
        style.font = (mode & 0x01) !== 0 ? 'B' : 'A';
        events.push(`mode=0x${mode.toString(16).padStart(2, '0')} @ byte ${i}`);
        i += 2;
        continue;
      }

      if (n1 === 0x4d && typeof buffer[i + 2] !== 'undefined') {
        style.font = buffer[i + 2] === 1 ? 'B' : 'A';
        events.push(`font=${style.font} @ byte ${i}`);
        i += 2;
        continue;
      }

      if (n1 === 0x64 && typeof buffer[i + 2] !== 'undefined') {
        const feedLines = buffer[i + 2];
        events.push(`feed_lines=${feedLines} @ byte ${i}`);
        flushLine();
        for (let feedIndex = 0; feedIndex < feedLines; feedIndex++) {
          lines.push(createLine(style));
        }
        i += 2;
        continue;
      }

      events.push(`unknown_ESC_0x${(n1 ?? 0).toString(16).padStart(2, '0')} @ byte ${i}`);
      if (typeof n1 !== 'undefined') {
        i += 1;
      }
      continue;
    }

    if (byte === 0x1d) {
      const n1 = buffer[i + 1];

      if (n1 === 0x21 && typeof buffer[i + 2] !== 'undefined') {
        const size = buffer[i + 2];
        style.widthMul = ((size >> 4) & 0x07) + 1;
        style.heightMul = (size & 0x07) + 1;
        events.push(
          `size width=${style.widthMul} height=${style.heightMul} @ byte ${i}`
        );
        i += 2;
        continue;
      }

      if (n1 === 0x42 && typeof buffer[i + 2] !== 'undefined') {
        style.invert = buffer[i + 2] !== 0;
        events.push(`invert=${style.invert} @ byte ${i}`);
        i += 2;
        continue;
      }

      if (n1 === 0x56 && typeof buffer[i + 2] !== 'undefined') {
        const cutMode = buffer[i + 2];
        events.push(`cut mode=${cutMode} @ byte ${i}`);
        currentLine.segments.push({ type: 'cut' });
        flushLine();
        i += 2;
        continue;
      }

      events.push(`unknown_GS_0x${(n1 ?? 0).toString(16).padStart(2, '0')} @ byte ${i}`);
      if (typeof n1 !== 'undefined') {
        i += 1;
      }
      continue;
    }

    if (byte === 0x1c) {
      const n1 = buffer[i + 1];
      events.push(`fs_command=0x${(n1 ?? 0).toString(16).padStart(2, '0')} @ byte ${i}`);
      if (typeof n1 !== 'undefined') {
        i += 1;
      }
      continue;
    }

    const decoded = decodeByte(byte);
    if (decoded) {
      appendText(decoded);
    }
  }

  if (!isLineEmpty(currentLine)) {
    lines.push(currentLine);
  }

  return {
    lines: compressBlankLines(lines),
    events,
  };
}

function buildPrintableTextFromLines(lines) {
  const parts = [];

  for (const line of lines) {
    const hasCut = line.segments.some((segment) => segment.type === 'cut');
    const text = lineToPlainText(line);

    if (text.length > 0) {
      parts.push(text);
    } else if (!hasCut) {
      parts.push('');
    }

    if (hasCut) {
      parts.push('[CUT]');
    }
  }

  return parts.join('\n');
}

function buildCleanPreviewText(lines) {
  const text = buildPrintableTextFromLines(lines);
  return normalizeTextPreview(text);
}

function renderConsoleReceipt(lines) {
  const rendered = [];
  rendered.push('+----------------------------------------+');
  rendered.push('|         PREVIEW FORMATADO              |');
  rendered.push('+----------------------------------------+');

  for (const line of lines) {
    const hasCut = line.segments.some((segment) => segment.type === 'cut');
    const plain = lineToPlainText(line);
    const type = classifyLine(plain);

    let prefix = '  ';
    if (type === 'subtotal') prefix = '= ';
    else if (type === 'total') prefix = '* ';
    else if (type === 'order') prefix = '# ';
    else if (type === 'datetime') prefix = '@ ';
    else if (type === 'footer') prefix = '> ';
    else if (type === 'item_or_value') prefix = '- ';
    else if (type === 'separator') prefix = '- ';

    const text = plain.length > 0 ? `${prefix}${plain}` : '';
    const content = text.slice(0, 38);
    rendered.push(`| ${content.padEnd(38, ' ')} |`);

    if (hasCut) {
      rendered.push(`| ${'[CUT]'.padEnd(38, ' ')} |`);
    }
  }

  rendered.push('+----------------------------------------+');
  return rendered.join('\n');
}

function segmentStyleToCss(segmentStyle) {
  const fontScale = Math.max(segmentStyle.widthMul, segmentStyle.heightMul);
  const baseFont = segmentStyle.font === 'B' ? 13 : 14;
  const fontSize = baseFont + (fontScale - 1) * 3;

  const css = [
    `font-weight:${segmentStyle.bold ? '700' : '400'}`,
    `text-decoration:${segmentStyle.underline ? 'underline' : 'none'}`,
    `font-size:${fontSize}px`,
    `transform:scaleX(${segmentStyle.widthMul}) scaleY(${segmentStyle.heightMul})`,
    'transform-origin:left top',
    'display:inline-block',
    'white-space:pre',
  ];

  if (segmentStyle.invert) {
    css.push('background:#111');
    css.push('color:#fff');
    css.push('padding:0 2px');
  }

  return css.join(';');
}

function lineClassFromText(text) {
  const type = classifyLine(text);
  if (type === 'blank') return 'line blank';
  if (type === 'order') return 'line order';
  if (type === 'subtotal') return 'line subtotal';
  if (type === 'total') return 'line total';
  if (type === 'datetime') return 'line datetime';
  if (type === 'footer') return 'line footer';
  if (type === 'separator') return 'line separator';
  if (type === 'item_or_value') return 'line item';
  return 'line';
}

function buildHtmlPreview(lines, jobId) {
  const htmlLines = lines
    .map((line) => {
      const plain = lineToPlainText(line);
      const className = lineClassFromText(plain);
      const lineAlign = line.hasAbsolutePositioning ? 'left' : (line.align || 'left');

      const textParts = [];
      const extraParts = [];

      for (const segment of line.segments) {
        if (segment.type === 'cut') {
          extraParts.push('<div class="cut-line">corte</div>');
          continue;
        }

        if (segment.type === 'text' && segment.text.length > 0) {
          textParts.push(
            `<span class="seg" style="${segmentStyleToCss(segment.style)}">${escapeHtml(segment.text)}</span>`
          );
        }
      }

      const lineHtml =
        textParts.length === 0
          ? `<div class="${className}" style="text-align:${lineAlign};">&nbsp;</div>`
          : `<div class="${className}" style="text-align:${lineAlign};">${textParts.join('')}</div>`;

      if (extraParts.length === 0) {
        return lineHtml;
      }

      if (textParts.length === 0) {
        return extraParts.join('\n');
      }

      return [lineHtml, ...extraParts].join('\n');
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <title>Preview Recibo ${jobId}</title>
  <style>
    * {
      box-sizing: border-box;
    }

    body {
      background: #ececec;
      margin: 0;
      padding: 24px;
      font-family: Arial, sans-serif;
      color: #111;
    }

    .page {
      max-width: 460px;
      margin: 0 auto;
    }

    .title {
      font-size: 14px;
      color: #666;
      margin-bottom: 12px;
    }

    .receipt-shell {
      background: #dcdcdc;
      border-radius: 16px;
      padding: 16px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.08);
    }

    .receipt {
      background: #fff;
      color: #111;
      border: 1px solid #d7d7d7;
      border-radius: 6px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.05);
      padding: 18px 14px 24px;
      font-family: "Courier New", Courier, monospace;
      white-space: normal;
      overflow-x: auto;
      position: relative;
    }

    .receipt::after {
      content: "";
      position: absolute;
      left: 0;
      right: 0;
      bottom: -12px;
      height: 12px;
      background:
        linear-gradient(-45deg, transparent 8px, #fff 0) 0 0/16px 16px,
        linear-gradient(45deg, transparent 8px, #fff 0) 8px 0/16px 16px;
    }

    .line {
      min-height: 1.25em;
      margin: 0;
      white-space: pre;
    }

    .line.blank {
      min-height: 1em;
    }

    .line.order {
      font-weight: 700;
      margin: 6px 0;
    }

    .line.datetime {
      color: #444;
      margin-bottom: 4px;
    }

    .line.subtotal {
      font-weight: 700;
      margin-top: 8px;
    }

    .line.total {
      font-weight: 700;
      font-size: 16px;
      margin-top: 4px;
    }

    .line.footer {
      margin-top: 10px;
      color: #444;
    }

    .line.separator {
      color: #666;
    }

    .cut-line {
      margin: 10px 0;
      padding-top: 8px;
      border-top: 1px dashed #999;
      text-align: center;
      font-family: Arial, sans-serif;
      font-size: 12px;
      color: #666;
      white-space: normal;
      text-transform: uppercase;
      letter-spacing: 0.08em;
    }

    .legend {
      margin-top: 14px;
      font-size: 12px;
      color: #666;
      font-family: Arial, sans-serif;
    }

    .legend code {
      background: #f5f5f5;
      border: 1px solid #e2e2e2;
      border-radius: 4px;
      padding: 1px 4px;
      font-size: 11px;
    }
  </style>
</head>
<body>
  <div class="page">
    <div class="title">Preview renderizado do job ${jobId}</div>

    <div class="receipt-shell">
      <div class="receipt">
${htmlLines}
      </div>
    </div>

    <div class="legend">
      Emulador visual ESC/POS: interpreta <code>align</code>, <code>bold</code>,
      <code>font mode</code>, <code>size</code>, <code>absolute position</code> e <code>cut</code>.
    </div>
  </div>
</body>
</html>`;
}

function summarizeJob(buffer, jobId) {
  const hex = toHex(buffer);
  const parsed = parseEscPos(buffer);
  const printableText = buildPrintableTextFromLines(parsed.lines);
  const cleanPreviewText = buildCleanPreviewText(parsed.lines);
  const consoleReceipt = renderConsoleReceipt(parsed.lines);
  const htmlPreview = buildHtmlPreview(parsed.lines, jobId);

  const summary = [
    `JOB ${jobId}`,
    `Timestamp: ${new Date().toISOString()}`,
    `Bytes: ${buffer.length}`,
    '',
    '=== ESC/POS EVENTS ===',
    parsed.events.length ? parsed.events.join('\n') : '(none detected)',
    '',
    '=== PRINTABLE TEXT PREVIEW ===',
    printableText || '(empty)',
    '',
    '=== CONSOLE RECEIPT PREVIEW ===',
    consoleReceipt,
    '',
    '=== CLEAN TEXT PREVIEW ===',
    cleanPreviewText,
    '',
    '=== HEX DUMP ===',
    hex,
    '',
  ].join('\n');

  return {
    summary,
    hex,
    printableText,
    escPosEvents: parsed.events,
    consoleReceipt,
    cleanPreviewText,
    htmlPreview,
  };
}

function writeJobArtifacts(buffer, jobId) {
  const {
    summary,
    printableText,
    escPosEvents,
    consoleReceipt,
    cleanPreviewText,
    htmlPreview,
  } = summarizeJob(buffer, jobId);

  const binPath = path.join(OUTPUT_DIR, `job_${jobId}.bin`);
  const txtPath = path.join(OUTPUT_DIR, `job_${jobId}.txt`);
  const cleanTxtPath = path.join(OUTPUT_DIR, `job_${jobId}_clean.txt`);
  const htmlPath = path.join(OUTPUT_DIR, `job_${jobId}_preview.html`);

  fs.writeFileSync(binPath, buffer);
  fs.writeFileSync(txtPath, summary, 'utf8');
  fs.writeFileSync(cleanTxtPath, cleanPreviewText, 'utf8');
  fs.writeFileSync(htmlPath, htmlPreview, 'utf8');

  return {
    summary,
    printableText,
    escPosEvents,
    consoleReceipt,
    cleanPreviewText,
    htmlPreview,
    paths: {
      binPath,
      txtPath,
      cleanTxtPath,
      htmlPath,
    },
  };
}

function replayJobFile(filePath, forcedJobId) {
  const fullBuffer = fs.readFileSync(filePath);
  const inferredJobId =
    path.basename(filePath).match(/^job_(\d+)/)?.[1] ||
    forcedJobId ||
    '0001';
  const jobId = String(inferredJobId).padStart(4, '0');
  const result = writeJobArtifacts(fullBuffer, jobId);

  console.log(`[REPLAY] ${filePath}`);
  console.log(`[JOB ${jobId}] total bytes: ${fullBuffer.length}`);
  console.log(`[SAVED] bruto: ${result.paths.binPath}`);
  console.log(`[SAVED] resumo: ${result.paths.txtPath}`);
  console.log(`[SAVED] preview txt limpo: ${result.paths.cleanTxtPath}`);
  console.log(`[SAVED] preview html: ${result.paths.htmlPath}`);
  console.log('');
  console.log(result.summary);
}

function getCliValue(flagName) {
  const args = process.argv.slice(2);
  const index = args.indexOf(flagName);
  if (index === -1) {
    return null;
  }
  return args[index + 1] || null;
}

if (process.argv.includes('--replay')) {
  const replayPath = getCliValue('--replay');

  if (!replayPath) {
    console.error('Uso: node mock_printer.js --replay <arquivo.bin> [--job-id 0001]');
    process.exit(1);
  }

  const absoluteReplayPath = path.resolve(replayPath);
  replayJobFile(absoluteReplayPath, getCliValue('--job-id'));
  process.exit(0);
}

const server = net.createServer((socket) => {
  const client = `${socket.remoteAddress}:${socket.remotePort}`;
  console.log(`\n[CLIENT CONNECTED] ${client}`);

  const chunks = [];

  socket.on('data', (data) => {
    chunks.push(data);
    console.log(`[DATA] ${data.length} bytes recebidos de ${client}`);
  });

  socket.on('end', () => {
    console.log(`[CLIENT ENDED] ${client}`);
  });

  socket.on('close', () => {
    const fullBuffer = Buffer.concat(chunks);
    jobCounter += 1;
    const jobId = String(jobCounter).padStart(4, '0');

    console.log(`[CLIENT CLOSED] ${client}`);
    console.log(`[JOB ${jobId}] total bytes: ${fullBuffer.length}`);

    const result = writeJobArtifacts(fullBuffer, jobId);

    console.log('\n==================== JOB SUMMARY ====================');
    console.log(result.summary);
    console.log('=====================================================\n');

    console.log('[QUICK RECEIPT VIEW]');
    console.log(result.consoleReceipt);

    console.log(`\n[SAVED] bruto: ${result.paths.binPath}`);
    console.log(`[SAVED] resumo: ${result.paths.txtPath}`);
    console.log(`[SAVED] preview txt limpo: ${result.paths.cleanTxtPath}`);
    console.log(`[SAVED] preview html: ${result.paths.htmlPath}`);

    console.log('\n[CHECKS]');
    console.log(`- Texto visivel detectado: ${result.printableText.trim().length > 0 ? 'SIM' : 'NAO'}`);
    console.log(`- Comandos ESC/POS detectados: ${result.escPosEvents.length > 0 ? 'SIM' : 'NAO'}`);
    console.log(`- Buffer vazio: ${fullBuffer.length === 0 ? 'SIM' : 'NAO'}`);
  });

  socket.on('error', (err) => {
    console.error(`[SOCKET ERROR] ${client}`, err);
  });
});

server.on('error', (err) => {
  console.error('[SERVER ERROR]', err);
});

server.listen(PORT, HOST, () => {
  console.log(`Mock printer TCP v3 rodando em ${HOST}:${PORT}`);
  console.log(`Saidas salvas em: ${OUTPUT_DIR}`);
});
