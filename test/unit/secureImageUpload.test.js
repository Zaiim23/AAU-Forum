'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const { startTestHttpServer } = require('../helpers/httpServer');
const {
  validateImageBuffer,
  writeValidatedImage,
  secureImageUpload,
  safeUploadsStatic
} = require('../../services/secureImageUpload');

const repositoryRoot = path.resolve(__dirname, '../..');
const validPng = fs.readFileSync(path.join(repositoryRoot, 'public/images/default.png'));
const validJpeg = fs.readFileSync(path.join(repositoryRoot, 'public/images/Person1.jpg'));
const validGif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const validWebp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');

const FORMATS = [
  { name: 'png', buffer: validPng, mimetype: 'image/png', originalname: 'photo.png', extension: '.png', generatedExtension: '.png', outputMime: 'image/png' },
  { name: 'jpeg', buffer: validJpeg, mimetype: 'image/jpeg', originalname: 'photo.jpeg', extension: '.jpeg', generatedExtension: '.jpg', outputMime: 'image/jpeg' },
  { name: 'gif', buffer: validGif, mimetype: 'image/gif', originalname: 'photo.GIF', extension: '.GIF', generatedExtension: '.gif', outputMime: 'image/gif' },
  { name: 'webp', buffer: validWebp, mimetype: 'image/webp', originalname: 'photo.webp', extension: '.webp', generatedExtension: '.webp', outputMime: 'image/webp' }
];

async function temporaryDirectory() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'aau-forum-upload-test-'));
}

function rejectsInvalidImage(buffer, file = {}) {
  assert.throws(() => validateImageBuffer(buffer, {
    mimetype: 'image/png',
    originalname: 'photo.png',
    ...file
  }));
}

test('valid supported raster image signatures and structure are accepted with canonical server-controlled output type', () => {
  for (const format of FORMATS) {
    const result = validateImageBuffer(format.buffer, { mimetype: format.mimetype, originalname: format.originalname });
    assert.deepEqual(result, {
      name: format.name,
      mime: format.outputMime,
      extension: format.generatedExtension
    });
    // The canonical output type never depends on the original extension.
    assert.equal(result.extension, format.generatedExtension);
  }

  // Alias extension for JPEG is accepted only as input; output remains .jpg.
  const jpegAlias = validateImageBuffer(validJpeg, { mimetype: 'image/jpeg', originalname: 'photo.jpeg' });
  assert.equal(jpegAlias.extension, '.jpg');
});

test('HTML renamed to .png and sent with image/png is rejected', () => {
  const html = Buffer.from('<!doctype html><html><script>alert(1)</script></html>');
  rejectsInvalidImage(html, { mimetype: 'image/png', originalname: 'evil.png' });
  rejectsInvalidImage(html, { mimetype: 'image/png', originalname: 'evil.html' });
});

test('MIME type and extension mismatches are rejected, including claimed vs actual type', () => {
  rejectsInvalidImage(validPng, { mimetype: 'image/png', originalname: 'photo.html' });
  rejectsInvalidImage(validPng, { mimetype: 'image/png', originalname: 'photo.txt' });
  rejectsInvalidImage(validPng, { mimetype: 'image/png', originalname: 'photo.jpg' });
  rejectsInvalidImage(validPng, { mimetype: 'image/jpeg', originalname: 'photo.png' });
  rejectsInvalidImage(validPng, { mimetype: 'image/svg+xml', originalname: 'photo.png' });
  rejectsInvalidImage(validPng, { mimetype: 'image/png', originalname: 'photo.png.html' });
});

test('SVG, XML, scripts, executables, unknown formats, and prohibited image formats are rejected', () => {
  const prohibited = [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<?xml version="1.0"?><svg><script>alert(1)</script></svg>',
    '<script>alert(1)</script>',
    '<!doctype html><html><script>alert(1)</script></html>',
    'MZ fake executable',
    '\x7fELF fake executable',
    'not an image',
    'BMfake-bitmap'
  ];
  for (const value of prohibited) rejectsInvalidImage(Buffer.from(value));
  rejectsInvalidImage(validPng, { mimetype: 'image/png', originalname: 'photo.svg' });
  rejectsInvalidImage(validPng, { mimetype: 'image/png', originalname: 'photo.ico' });
});

test('malformed and truncated supported-image files are rejected', () => {
  for (const format of FORMATS) {
    const truncated = format.buffer.subarray(0, Math.max(1, Math.floor(format.buffer.length / 2)));
    rejectsInvalidImage(truncated, { mimetype: format.mimetype, originalname: format.originalname });

    const malformed = Buffer.from(format.buffer);
    if (format.name === 'png') malformed[12] ^= 0xff; // first chunk type no longer says IHDR
    else if (format.name === 'jpeg') malformed[3] ^= 0xff; // invalid JPEG marker
    else if (format.name === 'gif') malformed[6] = 0; // invalid logical-screen width
    else if (format.name === 'webp') malformed[12] ^= 0xff; // invalid first RIFF chunk type
    rejectsInvalidImage(malformed, { mimetype: format.mimetype, originalname: format.originalname });
  }

  rejectsInvalidImage(Buffer.alloc(0));
  rejectsInvalidImage(Buffer.from('not complete'));
});

test('appended HTML / arbitrary trailing payloads are rejected for PNG, GIF, WebP, and JPEG', () => {
  const payload = Buffer.from('<html><script>alert(1)</script></html>');
  const formats = [
    { name: 'png', buffer: validPng, mimetype: 'image/png', originalname: 'photo.png' },
    { name: 'gif', buffer: validGif, mimetype: 'image/gif', originalname: 'photo.gif' },
    { name: 'webp', buffer: validWebp, mimetype: 'image/webp', originalname: 'photo.webp' },
    { name: 'jpeg', buffer: validJpeg, mimetype: 'image/jpeg', originalname: 'photo.jpg' }
  ];

  for (const format of formats) {
    rejectsInvalidImage(Buffer.concat([format.buffer, payload]), { mimetype: format.mimetype, originalname: format.originalname });
    rejectsInvalidImage(Buffer.concat([format.buffer, Buffer.from('trailing payload')]), { mimetype: format.mimetype, originalname: format.originalname });
  }
});

test('JPEG entropy scans accept escaped FF bytes and correctly ordered restart markers', () => {
  function segment(marker, data) {
    const length = data.length + 2;
    return Buffer.concat([Buffer.from([0xff, marker, (length >> 8) & 0xff, length & 0xff]), Buffer.from(data)]);
  }
  const startOfFrame = segment(0xc0, [8, 0, 1, 0, 1, 1, 1, 0x11, 0]);
  const startOfScan = segment(0xda, [1, 1, 0, 0, 0x3f, 0]);
  function synthetic(scan) {
    return Buffer.concat([Buffer.from([0xff, 0xd8]), startOfFrame, startOfScan, Buffer.from(scan), Buffer.from([0xff, 0xd9])]);
  }
  const validate = require('../../services/secureImageUpload').FORMATS.find(format => format.name === 'jpeg').validate;

  assert.equal(validate(synthetic([0x00, 0xff, 0x00])), true); // escaped FF byte
  const restartOnly = [];
  for (let marker = 0xd0; marker <= 0xd7; marker += 1) restartOnly.push(0xff, marker);
  assert.equal(validate(synthetic(restartOnly)), true); // RST0..RST7 in order
});

test('malformed JPEG marker and entropy-scan sequences are rejected', () => {
  let sos = -1;
  for (let i = 0; i < validJpeg.length - 1; i += 1) {
    if (validJpeg[i] === 0xff && validJpeg[i + 1] === 0xda) { sos = i; break; }
  }
  assert.ok(sos >= 0);
  const scanStart = sos + 2 + validJpeg.readUInt16BE(sos + 2);

  const malformedMarker = Buffer.from(validJpeg);
  malformedMarker[3] = 0x00; // invalid marker after SOI
  rejectsInvalidImage(malformedMarker, { mimetype: 'image/jpeg', originalname: 'malformed.jpg' });

  const invalidScanMarker = Buffer.from(validJpeg);
  invalidScanMarker[scanStart] = 0xff;
  invalidScanMarker[scanStart + 1] = 0xd8; // SOI inside scan is invalid
  rejectsInvalidImage(invalidScanMarker, { mimetype: 'image/jpeg', originalname: 'malformed.jpg' });

  const invalidRestart = Buffer.from(validJpeg);
  invalidRestart[scanStart] = 0xff;
  invalidRestart[scanStart + 1] = 0xd7; // first restart marker must not be RST7
  rejectsInvalidImage(invalidRestart, { mimetype: 'image/jpeg', originalname: 'malformed.jpg' });

  const invalidEscape = Buffer.from(validJpeg);
  // Locate a real FF00 escape inside entropy scan and replace 00 with invalid marker.
  let escaped = -1;
  for (let i = scanStart; i < validJpeg.length - 2; i += 1) {
    if (validJpeg[i] === 0xff && validJpeg[i + 1] === 0x00) { escaped = i; break; }
  }
  assert.ok(escaped >= 0);
  invalidEscape[escaped + 1] = 0x02; // FF 02 inside scan is invalid
  rejectsInvalidImage(invalidEscape, { mimetype: 'image/jpeg', originalname: 'malformed.jpg' });
});

test('unsafe original filenames and path traversal attempts cannot influence stored filename', async () => {
  const directory = await temporaryDirectory();
  try {
    for (const originalname of ['../../evil.png', '..\\evil.png', '..\\..\\evil.png', '../../evil.png', '/etc/passwd', 'C:\\Windows\\evil.png']) {
      const checked = validateImageBuffer(validPng, { mimetype: 'image/png', originalname });
      // Unsafe trailing extension forms fail validation; unsafe names with safe
      // image extension are accepted only after checking actual bytes, but output
      // is independently random and extension-derived.
      const result = await writeValidatedImage(validPng, checked.extension, directory);
      assert.match(result.filename, /^[a-f0-9]{32}\.png$/);
      assert.equal(result.filename.includes('evil'), false);
      assert.equal(result.filename.includes('..'), false);
      assert.equal(result.filename.includes('/'), false);
      assert.equal(result.filename.includes('\\'), false);
      assert.equal(path.basename(result.filename), result.filename);
      assert.equal(result.destination, path.join(directory, result.filename));
    }
  } finally {
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('unsafe original name path traversal attempts with prohibited extensions are rejected', () => {
  rejectsInvalidImage(validPng, { originalname: '../../evil.html' });
  rejectsInvalidImage(validPng, { originalname: '..\\evil.html' });
  rejectsInvalidImage(validPng, { originalname: 'evil.html' });
  rejectsInvalidImage(validPng, { originalname: 'evil.php' });
});

test('stored output uses random collision-safe names with validated extension, never original name/extension', async () => {
  const directory = await temporaryDirectory();
  try {
    const first = await writeValidatedImage(validPng, '.png', directory);
    const second = await writeValidatedImage(validPng, '.png', directory);
    assert.notEqual(first.filename, second.filename);
    assert.equal(first.filename.endsWith('.png'), true);
    assert.equal(second.filename.endsWith('.png'), true);
    assert.match(first.filename, /^[a-f0-9]{32}\.png$/);
    assert.match(second.filename, /^[a-f0-9]{32}\.png$/);

    assert.equal(fs.readFileSync(path.join(directory, first.filename)).equals(validPng), true);
  } finally {
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('writeValidatedImage does not overwrite an existing destination when a generated name collides', async t => {
  const directory = await temporaryDirectory();
  try {
    let generatedName = 'a'.repeat(32) + '.png';
    // Mock only randomness; use real atomic create.
    const originalRandomBytes = require('node:crypto').randomBytes;
    require('node:crypto').randomBytes = size => Buffer.alloc(size, 0xaa);
    t.after(() => { require('node:crypto').randomBytes = originalRandomBytes; });

    const existing = path.join(directory, generatedName);
    await fsp.writeFile(existing, Buffer.from('existing'));
    // `writeValidatedImage` calls randomBytes(16).toString('hex'); aa repeated.
    generatedName = Buffer.alloc(16, 0xaa).toString('hex') + '.png';
    const existingGenerated = path.join(directory, generatedName);
    await fsp.writeFile(existingGenerated, Buffer.from('existing'));
    await assert.rejects(() => writeValidatedImage(validPng, '.png', directory));
    assert.equal(fs.readFileSync(existingGenerated).toString(), 'existing');
  } finally {
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('secureImageUpload rejected uploads leave no partial/rejected files; valid uploads are stored safely', async () => {
  const directory = await temporaryDirectory();
  let testServer;
  try {
    const app = express();
    app.post('/upload', secureImageUpload('file', { uploadsDirectory: directory }), (req, res) => {
      res.status(200).json({
        filename: req.file?.filename,
        mimetype: req.file?.mimetype,
        originalname: req.file?.originalname,
        // Do not expose path in this test response; inspect server-side only separately.
        leakedPath: req.file?.path
      });
    });
    app.use((error, req, res, next) => {
      // Clients receive only a generic invalid-upload response.
      res.status(400).send('Only image files are allowed');
    });
    testServer = await startTestHttpServer(app);

    async function post(buffer, type, name, field = 'file') {
      const form = new FormData();
      form.append(field, new Blob([buffer], { type }), name);
      return fetch(`${testServer.url}/upload`, { method: 'POST', body: form });
    }

    // Rejected HTML renamed to .png + image/png
    let response = await post(Buffer.from('<html><script>alert(1)</script></html>'), 'image/png', 'evil.png');
    assert.equal(response.status, 400);
    assert.equal(await response.text(), 'Only image files are allowed');
    assert.deepEqual(fs.readdirSync(directory), []);

    // Rejected SVG / unsafe original / extension mismatches / truncated
    for (const attempt of [
      { buffer: Buffer.from('<svg><script>alert(1)</script></svg>'), type: 'image/png', name: 'evil.svg' },
      { buffer: validPng, type: 'image/png', name: 'evil.html' },
      { buffer: validPng, type: 'image/jpeg', name: 'evil.png' },
      { buffer: validPng.subarray(0, 20), type: 'image/png', name: 'truncated.png' }
    ]) {
      response = await post(attempt.buffer, attempt.type, attempt.name);
      assert.equal(response.status, 400);
      assert.equal(await response.text(), 'Only image files are allowed');
      assert.deepEqual(fs.readdirSync(directory), []);
    }

    // Rejected oversized file leaves no output.
    response = await post(Buffer.alloc(5 * 1024 * 1024 + 1, 1), 'image/png', 'big.png');
    // This request may fail at transport? Node accepts; secureImageUpload enforces.
    if (response.status !== 400) assert.fail(`oversized upload status ${response.status}`);
    assert.deepEqual(fs.readdirSync(directory), []);

    // Wrong field name leaves no output.
    response = await post(validPng, 'image/png', 'photo.png', 'wrong');
    assert.equal(response.status, 400);
    assert.deepEqual(fs.readdirSync(directory), []);

    // Valid legitimate PNG
    response = await post(validPng, 'image/png', '../../original-name.png');
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.match(payload.filename, /^[a-f0-9]{32}\.png$/);
    assert.equal(payload.mimetype, 'image/png');
    assert.equal(payload.filename.includes('original-name'), false);
    assert.equal(payload.filename.includes('..'), false);
    const stored = fs.readdirSync(directory);
    assert.deepEqual(stored, [payload.filename]);
    assert.equal(fs.readFileSync(path.join(directory, payload.filename)).equals(validPng), true);
  } finally {
    await testServer?.close();
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('cleanup after rejected uploads removes any partially written file', async () => {
  const directory = await temporaryDirectory();
  try {
    // Invalid content never enters disk output. Rejected output is absent.
    let testServer;
    try {
      const app = express();
      app.post('/upload', secureImageUpload('file', { uploadsDirectory: directory }), (req, res) => res.sendStatus(200));
      app.use((error, req, res, next) => res.sendStatus(400));
      testServer = await startTestHttpServer(app);
      const form = new FormData();
      form.append('file', new Blob([Buffer.from('not an image')], { type: 'image/png' }), 'evil.png');
      const response = await fetch(`${testServer.url}/upload`, { method: 'POST', body: form });
      assert.equal(response.status, 400);
      assert.deepEqual(fs.readdirSync(directory), []);
    } finally { await testServer?.close(); }
  } finally {
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('safeUploadsStatic serves only exact generated filenames with server Content-Type and nosniff; active/other formats are not served', async () => {
  const directory = await temporaryDirectory();
  let testServer;
  try {
    const pngName = `${'a'.repeat(32)}.png`;
    const jpgName = `${'b'.repeat(32)}.jpg`;
    const gifName = `${'c'.repeat(32)}.gif`;
    const webpName = `${'d'.repeat(32)}.webp`;

    await fsp.writeFile(path.join(directory, pngName), validPng);
    await fsp.writeFile(path.join(directory, jpgName), validJpeg);
    await fsp.writeFile(path.join(directory, gifName), validGif);
    await fsp.writeFile(path.join(directory, webpName), validWebp);
    await fsp.writeFile(path.join(directory, 'evil.html'), '<script>alert(1)</script>');
    await fsp.writeFile(path.join(directory, 'evil.svg'), '<svg><script>alert(1)</script></svg>');
    await fsp.writeFile(path.join(directory, 'evil.js'), 'alert(1)');
    await fsp.writeFile(path.join(directory, 'evil.png'), '<html><script>alert(1)</script></html>');
    await fsp.writeFile(path.join(directory, 'safe.png'), validPng); // arbitrary name, valid extension
    await fsp.writeFile(path.join(directory, `${'a'.repeat(31)}.png`), validPng); // wrong length
    await fsp.writeFile(path.join(directory, `${'A'.repeat(32)}.png`), validPng); // uppercase hex
    await fsp.writeFile(path.join(directory, `${'g'.repeat(32)}.png`), validPng); // non-hex
    await fsp.writeFile(path.join(directory, `${'a'.repeat(32)}.jpeg`), validJpeg); // not canonical generated output
    await fsp.writeFile(path.join(directory, `${'a'.repeat(32)}.pngx`), validPng); // wrong extension

    const app = express();
    app.use('/uploads', safeUploadsStatic(directory));
    testServer = await startTestHttpServer(app);

    let response = await fetch(`${testServer.url}/uploads/${pngName}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('content-disposition'), 'inline');
    assert.equal(Buffer.from(await response.arrayBuffer()).equals(validPng), true);

    for (const [name, type] of [[jpgName, 'image/jpeg'], [gifName, 'image/gif'], [webpName, 'image/webp']]) {
      response = await fetch(`${testServer.url}/uploads/${name}`);
      assert.equal(response.status, 200, name);
      assert.equal(response.headers.get('content-type'), type);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    }

    for (const name of [
      'evil.html', 'evil.svg', 'evil.js', 'evil.txt', 'evil.png.html',
      'safe.png', `${'a'.repeat(31)}.png`, `${'A'.repeat(32)}.png`, `${'g'.repeat(32)}.png`,
      `${'a'.repeat(32)}.jpeg`, `${'a'.repeat(32)}.pngx`, 'evil.png'
    ]) {
      response = await fetch(`${testServer.url}/uploads/${name}`);
      assert.equal(response.status, 404, name);
    }
  } finally {
    await testServer?.close();
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('safeUploadsStatic rejects path traversal and unsafe paths', async () => {
  const directory = await temporaryDirectory();
  let testServer;
  try {
    await fsp.writeFile(path.join(directory, `${'a'.repeat(32)}.png`), validPng);
    const app = express();
    app.use('/uploads', safeUploadsStatic(directory));
    testServer = await startTestHttpServer(app);

    for (const name of ['%2e%2e%2fsecret.png', '%2e%2e%5csecret.png', '%5cevil.png', 'subdir/safe.png', 'safe.png%00.html', '.safe.png', 'safe.html']) {
      const response = await fetch(`${testServer.url}/uploads/${name}`);
      assert.equal(response.status, 404, name);
    }
  } finally {
    await testServer?.close();
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

function testCrc32(buffer, start, end) {
  let crc = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function testPngChunk(type, data = Buffer.alloc(0)) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuffer, data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(testCrc32(body, 0, body.length), 0);
  return Buffer.concat([length, body, checksum]);
}

function testPngChunks(buffer) {
  const chunks = [];
  let offset = 8;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    chunks.push({ type, data: Buffer.from(buffer.subarray(dataStart, dataEnd)) });
    offset = dataEnd + 4;
  }
  return chunks;
}

test('PNG strict chunk syntax, ordering, required chunks, and validated IHDR/IDAT/PLTE structure', () => {
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const original = testPngChunks(validPng);
  const ihdr = original.find(chunk => chunk.type === 'IHDR').data;
  const idat = original.filter(chunk => chunk.type === 'IDAT').map(chunk => chunk.data);
  const iend = testPngChunk('IEND');
  const rebuild = (middle, header = ihdr) => Buffer.concat([
    pngSignature,
    testPngChunk('IHDR', header),
    ...original.filter(chunk => chunk.type === 'PLTE').map(chunk => testPngChunk('PLTE', chunk.data)),
    ...middle,
    iend
  ]);
  const idatChunks = idat.map(data => testPngChunk('IDAT', data));

  // Valid contiguous split IDAT ordering remains supported; pixel content need not be re-inflated.
  const originalIdatData = idat[0] || Buffer.alloc(0);
  const splitAt = Math.max(1, Math.floor(originalIdatData.length / 2));
  const splitIdat = rebuild([
    testPngChunk('IDAT', originalIdatData.subarray(0, splitAt)),
    testPngChunk('IDAT', originalIdatData.subarray(splitAt))
  ]);
  assert.equal(validateImageBuffer(splitIdat, { mimetype: 'image/png', originalname: 'x.png' }).name, 'png');
  assert.equal(validateImageBuffer(rebuild(idatChunks), { mimetype: 'image/png', originalname: 'x.png' }).name, 'png');

  const simpleIhdr = Buffer.from(ihdr);
  simpleIhdr[9] = 0; // grayscale avoids PLTE interference in generic ordering checks
  const plainPng = middle => Buffer.concat([pngSignature, testPngChunk('IHDR', simpleIhdr), ...middle, iend]);
  const rejectsPlainPng = middle => rejectsInvalidImage(plainPng(middle), { mimetype: 'image/png', originalname: 'x.png' });
  const acceptsPlainPng = middle => assert.equal(validateImageBuffer(plainPng(middle), { mimetype: 'image/png', originalname: 'x.png' }).name, 'png');
  const simpleIdat = testPngChunk('IDAT', Buffer.from([1])); // pixel stream validity is intentionally not checked

  rejectsInvalidImage(Buffer.concat([
    pngSignature, testPngChunk('IHDR', simpleIhdr), testPngChunk('IHDR', simpleIhdr), simpleIdat, iend
  ]), { mimetype: 'image/png', originalname: 'x.png' }); // duplicate IHDR
  rejectsInvalidImage(Buffer.concat([
    pngSignature, testPngChunk('IHDR', simpleIhdr), simpleIdat, testPngChunk('IHDR', simpleIhdr), iend
  ]), { mimetype: 'image/png', originalname: 'x.png' }); // misplaced IHDR
  rejectsInvalidImage(Buffer.concat([
    pngSignature, testPngChunk('IHD1', ihdr), ...idatChunks, iend
  ]), { mimetype: 'image/png', originalname: 'x.png' }); // malformed type
  rejectsInvalidImage(Buffer.concat([
    pngSignature, testPngChunk('aBcD', Buffer.alloc(0)), ...idatChunks, iend
  ]), { mimetype: 'image/png', originalname: 'x.png' }); // reserved chunk-type bit
  rejectsInvalidImage(Buffer.concat([
    pngSignature, testPngChunk('IHDR', simpleIhdr), testPngChunk('ABCD', Buffer.alloc(0)), simpleIdat, iend
  ]), { mimetype: 'image/png', originalname: 'x.png' }); // unknown critical

  rejectsPlainPng([]); // required IDAT absent
  rejectsPlainPng([testPngChunk('IDAT', Buffer.alloc(0))]); // one empty IDAT + no combined payload
  rejectsPlainPng([testPngChunk('IDAT', Buffer.alloc(0)), testPngChunk('IDAT', Buffer.alloc(0))]); // all IDAT chunks empty
  acceptsPlainPng([testPngChunk('IDAT', Buffer.alloc(0)), testPngChunk('IDAT', Buffer.from([1]))]); // combined IDAT nonempty
  acceptsPlainPng([testPngChunk('IDAT', Buffer.from([1])), testPngChunk('IDAT', Buffer.alloc(0))]); // trailing empty chunk
  rejectsPlainPng([
    simpleIdat,
    testPngChunk('anCx', Buffer.alloc(0)),
    testPngChunk('IDAT', Buffer.from([1]))
  ]); // non-contiguous IDAT

  // PLTE: required for indexed color, optional ordered palette for truecolor/alpha-truecolor, never duplicate/after-IDAT.
  const paletteHeader = Buffer.from(ihdr);
  paletteHeader[9] = 3;
  paletteHeader[8] = 1;
  const palette = testPngChunk('PLTE', Buffer.from([0, 0, 0, 255, 255, 255]));
  const paletteIdat = testPngChunk('IDAT', Buffer.from([1]));
  const palettePng = (middle, headerData = paletteHeader) => Buffer.concat([
    pngSignature, testPngChunk('IHDR', headerData), ...middle, iend
  ]);
  const rejectsPalettePng = middle => rejectsInvalidImage(palettePng(middle), { mimetype: 'image/png', originalname: 'x.png' });

  rejectsPalettePng([paletteIdat]); // PLTE required
  assert.equal(validateImageBuffer(palettePng([palette, paletteIdat]), { mimetype: 'image/png', originalname: 'x.png' }).name, 'png');
  rejectsPalettePng([paletteIdat, palette]); // PLTE after IDAT
  rejectsPalettePng([palette, palette, paletteIdat]); // duplicate PLTE
  rejectsPalettePng([palette, paletteIdat, palette]); // PLTE between/after IDAT
  rejectsPalettePng([testPngChunk('PLTE', Buffer.alloc(0)), paletteIdat]); // empty palette
  rejectsPalettePng([testPngChunk('PLTE', Buffer.from([1, 2])), paletteIdat]); // malformed palette length
  rejectsPalettePng([testPngChunk('PLTE', Buffer.alloc(4, 0)), paletteIdat]); // malformed palette length
  rejectsPalettePng([testPngChunk('PLTE', Buffer.alloc(9, 0)), paletteIdat]); // entries exceed 2^bitDepth
  rejectsPalettePng([testPngChunk('PLTE', Buffer.alloc(771, 0)), paletteIdat]); // oversized palette
  rejectsPlainPng([palette, simpleIdat]); // PLTE forbidden for grayscale

  // Full IHDR field validation with correctly recomputed CRCs.
  const invalidFields = [[8, 3], [9, 99], [10, 1], [11, 1], [12, 2]];
  for (const [index, value] of invalidFields) {
    const invalidHeader = Buffer.from(simpleIhdr);
    invalidHeader[index] = value;
    rejectsInvalidImage(Buffer.concat([
      pngSignature, testPngChunk('IHDR', invalidHeader), simpleIdat, iend
    ]), { mimetype: 'image/png', originalname: 'x.png' });
  }
  for (const [index, value] of [[0, 0], [0, 0x80000000], [4, 0], [4, 0x80000000]]) {
    const invalidHeader = Buffer.from(simpleIhdr);
    invalidHeader.writeUInt32BE(value, index);
    rejectsInvalidImage(Buffer.concat([
      pngSignature, testPngChunk('IHDR', invalidHeader), simpleIdat, iend
    ]), { mimetype: 'image/png', originalname: 'x.png' });
  }
  rejectsInvalidImage(Buffer.concat([
    pngSignature, testPngChunk('IHDR', simpleIhdr.subarray(0, 12)), simpleIdat, iend
  ]), { mimetype: 'image/png', originalname: 'x.png' }); // IHDR length

  const badCrc = Buffer.from(simpleIdat);
  badCrc[badCrc.length - 1] ^= 1;
  rejectsPlainPng([badCrc]); // chunk CRC32
  rejectsInvalidImage(Buffer.concat([
    pngSignature, testPngChunk('IHDR', simpleIhdr), simpleIdat, testPngChunk('IEND', Buffer.alloc(1))
  ]), { mimetype: 'image/png', originalname: 'x.png' }); // IEND must have length 0
});

test('GIF strict logical-screen/image bounds, LZW minimum code size, and color-table structure', () => {
  const validateGif = require('../../services/secureImageUpload').FORMATS.find(format => format.name === 'gif').validate;
  const check = (options, expected) => assert.equal(validateGif(makeGif(options)), expected);

  function makeGif(options = {}) {
    const screenWidth = options.screenWidth ?? 1;
    const screenHeight = options.screenHeight ?? 1;
    const imageLeft = options.imageLeft ?? 0;
    const imageTop = options.imageTop ?? 0;
    const imageWidth = options.imageWidth ?? 1;
    const imageHeight = options.imageHeight ?? 1;
    const globalColor = options.globalColor ?? true;
    const localColor = options.localColor ?? false;
    const globalTableSize = options.globalTableSize ?? 0;
    const localTableSize = options.localTableSize ?? 0;
    const globalTableBytes = globalColor ? 3 * (1 << (globalTableSize + 1)) : 0;
    const localTableBytes = localColor ? 3 * (1 << (localTableSize + 1)) : 0;

    const header = Buffer.alloc(13);
    header.write('GIF89a', 0, 'ascii');
    header.writeUInt16LE(screenWidth, 6);
    header.writeUInt16LE(screenHeight, 8);
    header[10] = (globalColor ? 0x80 : 0) | (globalTableSize & 0x07);
    const descriptor = Buffer.alloc(9);
    descriptor.writeUInt16LE(imageLeft, 0);
    descriptor.writeUInt16LE(imageTop, 2);
    descriptor.writeUInt16LE(imageWidth, 4);
    descriptor.writeUInt16LE(imageHeight, 6);
    descriptor[8] = (localColor ? 0x80 : 0) | (localTableSize & 0x07);

    return Buffer.concat([
      header,
      Buffer.alloc(globalTableBytes),
      Buffer.from([0x2c]), descriptor, Buffer.alloc(localTableBytes),
      Buffer.from([options.lzwMinimumCodeSize ?? 2, 0x00]), // empty data sub-blocks + terminator
      Buffer.from([0x3b])
    ]);
  }

  check({}, true);
  check({ globalColor: false, localColor: false }, true); // tables are optional
  check({ globalColor: false, localColor: true }, true); // local table
  check({ globalColor: true, localColor: true }, true); // local supersedes global
  check({ globalColor: true, globalTableSize: 1 }, true); // four-entry global table
  check({ localColor: true, localTableSize: 1 }, true); // four-entry local table

  for (const lzwMinimumCodeSize of [0, 1, 9, 255]) check({ lzwMinimumCodeSize }, false);
  check({ lzwMinimumCodeSize: 2 }, true);
  check({ lzwMinimumCodeSize: 8 }, true); // no claim of LZW pixel decompression

  check({ screenWidth: 0 }, false);
  check({ screenHeight: 0 }, false);
  check({ imageWidth: 0 }, false);
  check({ imageHeight: 0 }, false);
  check({ imageLeft: 1 }, false); // left + width exceeds screen
  check({ imageTop: 1 }, false); // top + height exceeds screen
  check({ imageLeft: 1, screenWidth: 2 }, true);
  check({ imageTop: 1, screenHeight: 2 }, true);
  check({ imageLeft: 1, imageWidth: 1, screenWidth: 1 }, false);
  check({ imageWidth: 2, screenWidth: 1 }, false);
  check({ imageHeight: 2, screenHeight: 1 }, false);

  const validGlobal = makeGif();
  const globalImageOffset = 13 + 3 * (1 << ((validGlobal[10] & 7) + 1));
  const truncatedGlobal = Buffer.concat([
    validGlobal.subarray(0, globalImageOffset - 1), validGlobal.subarray(globalImageOffset)
  ]); // remove one GCT byte
  assert.equal(validateGif(truncatedGlobal), false);

  const localValid = makeGif({ localColor: true });
  const imageOffset = 13 + (localValid[10] & 0x80 ? 3 * (1 << ((localValid[10] & 7) + 1)) : 0);
  const localSize = 3 * (1 << ((localValid[imageOffset + 9] & 7) + 1));
  const lastLocalByte = imageOffset + 10 + localSize - 1;
  const truncatedLocal = Buffer.concat([localValid.subarray(0, lastLocalByte), localValid.subarray(lastLocalByte + 1)]);
  assert.equal(validateGif(truncatedLocal), false);

  const reserved = makeGif();
  const reservedImageOffset = 13 + (reserved[10] & 0x80 ? 3 * (1 << ((reserved[10] & 7) + 1)) : 0);
  reserved[reservedImageOffset + 9] |= 0x18;
  assert.equal(validateGif(reserved), false);
});

test('GIF Graphic Control Extensions require block size 4, valid reserved bits, and zero terminator', () => {
  const validateGif = require('../../services/secureImageUpload').FORMATS.find(format => format.name === 'gif').validate;
  const base = validGif;
  const globalTableSize = base[10] & 0x80 ? 3 * (1 << ((base[10] & 7) + 1)) : 0;
  const imageOffset = 13 + globalTableSize;
  const insertGce = extension => Buffer.concat([base.subarray(0, imageOffset), extension, base.subarray(imageOffset)]);
  const gce = Buffer.from([0x21, 0xf9, 4, 0x0f, 0x34, 0x12, 0xff, 0x00]); // disposal/user/transparency valid; reserved clear

  acceptsGif(insertGce(gce));
  rejectsGif(insertGce(gce.subarray(0, gce.length - 1))); // truncated terminator
  rejectsGif(insertGce(Buffer.concat([gce.subarray(0, gce.length - 1), Buffer.from([1])]))); // nonzero terminator
  for (const blockSize of [0, 1, 3, 5, 255]) rejectsGif(insertGce(Buffer.concat([gce.subarray(0, 2), Buffer.from([blockSize]), gce.subarray(3)])));
  for (const reservedBit of [0x20, 0x40, 0x80, 0xe0]) rejectsGif(insertGce(Buffer.concat([gce.subarray(0, 3), Buffer.from([reservedBit]), gce.subarray(4)])));
  rejectsGif(insertGce(Buffer.concat([gce, Buffer.from([0])]))); // no extra zero-length block; terminator was already consumed

  function acceptsGif(buffer) { assert.equal(validateGif(buffer), true); }
  function rejectsGif(buffer) { assert.equal(validateGif(buffer), false); }
});

test('GIF strict data sub-block termination for image data', () => {
  const validateGif = require('../../services/secureImageUpload').FORMATS.find(format => format.name === 'gif').validate;
  const base = validGif;
  const globalTableSize = base[10] & 0x80 ? 3 * (1 << ((base[10] & 7) + 1)) : 0;
  const imageOffset = 13 + globalTableSize;
  let terminatorOffset = imageOffset + 10 + 1; // first image-data sub-block length
  while (base[terminatorOffset] !== 0x00) {
    const blockLength = base[terminatorOffset];
    terminatorOffset += 1 + blockLength;
  }

  assert.equal(validateGif(base), true);
  const missingTerminator = Buffer.concat([base.subarray(0, terminatorOffset), base.subarray(terminatorOffset + 1)]);
  assert.equal(validateGif(missingTerminator), false); // trailer cannot stand in for block terminator
});
test('GIF ordering checks retain extensions but require Graphic Control Extension targets', () => {
  const validateGif = require('../../services/secureImageUpload').FORMATS.find(format => format.name === 'gif').validate;
  const base = validGif;
  const globalTableSize = base[10] & 0x80 ? 3 * (1 << ((base[10] & 7) + 1)) : 0;
  const imageOffset = 13 + globalTableSize;
  const gce = Buffer.from([0x21, 0xf9, 4, 0, 0, 0, 0, 0]); // 4-byte sub-block + terminator
  const comment = Buffer.from([0x21, 0xfe, 0x00]); // empty comment + terminator

  acceptsGif(Buffer.concat([base.subarray(0, imageOffset), gce, base.subarray(imageOffset)]));
  acceptsGif(Buffer.concat([base.subarray(0, imageOffset), gce, comment, base.subarray(imageOffset)])); // comments may intervene
  rejectsGif(Buffer.concat([base.subarray(0, imageOffset), gce, gce, base.subarray(imageOffset)])); // at most one
  rejectsGif(Buffer.concat([base.subarray(0, base.length - 1), gce, Buffer.from([0x3b])])); // no target
  const withoutGceTerminator = Buffer.concat([
    base.subarray(0, imageOffset), gce.subarray(0, gce.length - 1), base.subarray(imageOffset)
  ]); // final image byte cannot stand in for GCE block terminator
  rejectsGif(withoutGceTerminator);

  function acceptsGif(buffer) { assert.equal(validateGif(buffer), true); }
  function rejectsGif(buffer) { assert.equal(validateGif(buffer), false); }
});

function testRiffChunk(type, data = Buffer.alloc(0)) {
  const header = Buffer.alloc(8);
  header.write(type, 0, 'ascii');
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data, Buffer.alloc(data.length & 1)]);
}

function testWebp(chunks) {
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

function testVp8x(width = 1, height = 1, flags = 0) {
  const data = Buffer.alloc(10);
  data[0] = flags;
  data.writeUIntLE(width - 1, 4, 3);
  data.writeUIntLE(height - 1, 7, 3);
  return testRiffChunk('VP8X', data);
}

function testVp8l(width = 1, height = 1, hasAlpha = false) {
  const data = Buffer.alloc(6); // five-byte header + at least one image-stream byte; no pixel decoding
  data[0] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14) | (hasAlpha ? 0x10000000 : 0);
  data.writeUInt32LE(packed >>> 0, 1);
  return testRiffChunk('VP8L', data); // minimum structure + stream presence, not pixel-stream validity
}

function testVp8lHeaderOnly(width = 1, height = 1) {
  const data = Buffer.alloc(5);
  data[0] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  data.writeUInt32LE(packed >>> 0, 1);
  return testRiffChunk('VP8L', data);
}

function testAlph(width = 1, height = 1, compression = 0) {
  if (compression === 1) return testRiffChunk('ALPH', Buffer.from([0x01, 0x00])); // one stream byte; not full alpha decode
  const data = Buffer.alloc(1 + width * height); // control=raw + exactly width*height scan-order bytes
  return testRiffChunk('ALPH', data);
}

test('WebP strict VP8X/VP8/VP8L structure, RIFF padding/size, ordering, dimensions, and combinations', () => {
  const validateWebp = require('../../services/secureImageUpload').FORMATS.find(format => format.name === 'webp').validate;
  const rejects = buffer => assert.equal(validateWebp(buffer), false);
  const accepts = buffer => assert.equal(validateWebp(buffer), true);
  const vp8Chunk = validWebp.subarray(12); // complete VP8 chunk from valid 1x1 WebP
  const vp8x = testVp8x(1, 1);

  accepts(validWebp);
  accepts(testWebp([vp8x, vp8Chunk]));
  accepts(testWebp([testVp8x(1, 1), testVp8l(1, 1)]));
  accepts(testWebp([testRiffChunk('Xodd', Buffer.from([1])), vp8Chunk])); // padded unknown

  // Header-only and obviously incomplete payloads are rejected without attempting pixel decoding.
  const vp8Payload = vp8Chunk.subarray(8); // chunk header removed; actual VP8 bitstream
  for (const length of [0, 1, 5, 9, 10]) {
    rejects(testWebp([testRiffChunk('VP8 ', vp8Payload.subarray(0, length))]));
  }
  const frameTag = vp8Payload[0] | (vp8Payload[1] << 8) | (vp8Payload[2] << 16);
  const firstPartitionSize = frameTag >> 5;
  rejects(testWebp([testRiffChunk('VP8 ', vp8Payload.subarray(0, 10 + firstPartitionSize - 1))])); // incomplete first partition
  rejects(testWebp([testVp8x(1, 1), testVp8lHeaderOnly(1, 1)])); // VP8L header without image stream
  rejects(testWebp([testRiffChunk('VP8L', Buffer.alloc(0))]));
  rejects(testWebp([testRiffChunk('VP8L', Buffer.alloc(4))]));
  rejects(testWebp([testRiffChunk('VP8L', Buffer.alloc(5))])); // signature+dimensions header only

  const alphaVp8x = testVp8x(1, 1, 0x10);
  rejects(testWebp([alphaVp8x, testRiffChunk('ALPH', Buffer.alloc(0)), vp8Chunk])); // no control byte
  const headerOnlyAlpha = testRiffChunk('ALPH', Buffer.from([0x00])); // raw + no alpha bytes
  rejects(testWebp([alphaVp8x, headerOnlyAlpha, vp8Chunk]));
  rejects(testWebp([alphaVp8x, testRiffChunk('ALPH', Buffer.from([0x01])), vp8Chunk])); // compressed + no stream
  const rawAlpha = testRiffChunk('ALPH', Buffer.from([0x00, 0x00])); // one raw pixel + control
  accepts(testWebp([alphaVp8x, rawAlpha, vp8Chunk]));
  accepts(testWebp([alphaVp8x, testAlph(1, 1, 0), vp8Chunk])); // valid raw
  accepts(testWebp([alphaVp8x, testAlph(1, 1, 1), vp8Chunk])); // presence check only for compressed stream
  rejects(testWebp([alphaVp8x, testRiffChunk('ALPH', Buffer.alloc(3)), vp8Chunk])); // raw byte count too large
  rejects(testWebp([vp8x, vp8Chunk, testVp8l(1, 1)]));
  rejects(testWebp([vp8x, vp8Chunk, vp8Chunk]));
  rejects(testWebp([vp8x, testRiffChunk('ALPH', Buffer.alloc(1)), testVp8l(1, 1)])); // VP8L + ALPH
  rejects(testWebp([vp8x, testRiffChunk('ALPH', Buffer.alloc(1)), vp8Chunk, testVp8l(1, 1)]));

  rejects(testWebp([vp8Chunk, vp8x])); // VP8X first
  rejects(testWebp([vp8x, testRiffChunk('VP8X', Buffer.alloc(10)), vp8Chunk])); // duplicate
  const reservedFlag = testVp8x(); reservedFlag[8] |= 0x01; rejects(testWebp([reservedFlag, vp8Chunk]));
  const reservedByte = testVp8x(); reservedByte[9] = 1; rejects(testWebp([reservedByte, vp8Chunk]));
  rejects(testWebp([testVp8x(2, 1), vp8Chunk])); // inner/canvas dimensions
  rejects(testWebp([testVp8x(1, 2), vp8Chunk]));
  rejects(testWebp([testVp8x(1, 1), testVp8l(1, 1), vp8Chunk]));

  accepts(testWebp([testVp8x(4, 4), testVp8l(4, 4)]));
  rejects(testWebp([testVp8x(4, 4), testVp8l(3, 4)]));
  rejects(testWebp([testVp8x(4, 4), testVp8l(4, 3)]));
  accepts(testWebp([testVp8x(1, 1, 0x10), testVp8l(1, 1, true)])); // alpha flag + actual alpha
  rejects(testWebp([testVp8x(1, 1), testVp8l(1, 1, true)])); // actual alpha requires flag

  const iccpFlag = testVp8x(1, 1, 0x20);
  accepts(testWebp([iccpFlag, testRiffChunk('ICCP', Buffer.from([1])), vp8Chunk]));
  rejects(testWebp([iccpFlag, vp8Chunk, testRiffChunk('ICCP', Buffer.from([1]))])); // order
  rejects(testWebp([testVp8x(1, 1, 0x20), vp8Chunk])); // flag without chunk
  rejects(testWebp([testVp8x(), testRiffChunk('ICCP', Buffer.from([1])), vp8Chunk])); // chunk without flag
  rejects(testWebp([testRiffChunk('ICCP', Buffer.from([1])), vp8Chunk])); // no VP8X

  const exifFlag = testVp8x(1, 1, 0x08);
  accepts(testWebp([exifFlag, vp8Chunk, testRiffChunk('EXIF', Buffer.alloc(1))])); // metadata can be late
  rejects(testWebp([exifFlag, vp8Chunk]));
  rejects(testWebp([testVp8x(), vp8Chunk, testRiffChunk('EXIF', Buffer.alloc(1))]));
  const xmpFlag = testVp8x(1, 1, 0x04);
  accepts(testWebp([xmpFlag, vp8Chunk, testRiffChunk('XMP ', Buffer.alloc(1))]));
  rejects(testWebp([xmpFlag, vp8Chunk]));
  rejects(testWebp([testVp8x(), vp8Chunk, testRiffChunk('XMP ', Buffer.alloc(1))]));

  // RIFF pad byte + exact outer/chunk sizes + no appended bytes.
  const odd = testWebp([testRiffChunk('Xodd', Buffer.from([1])), vp8Chunk]);
  odd[21] = 1; rejects(odd); // FourCC + size + payload at 20; pad at 21
  const badRiffSize = testWebp([vp8x, vp8Chunk]); badRiffSize.writeUInt32LE(badRiffSize.readUInt32LE(4) + 1, 4); rejects(badRiffSize);
  const shortRiffSize = testWebp([vp8x, vp8Chunk]); shortRiffSize.writeUInt32LE(shortRiffSize.readUInt32LE(4) - 1, 4); rejects(shortRiffSize);
  rejects(Buffer.concat([testWebp([vp8x, vp8Chunk]), Buffer.from([0])]));
  rejects(testWebp([vp8x, vp8Chunk]).subarray(0, 30));
  const badChunkSize = testWebp([vp8x, vp8Chunk]); badChunkSize.writeUInt32LE(badChunkSize.readUInt32LE(16) + 1, 16); rejects(badChunkSize);
});

test('WebP strict ANMF frames, inner chunk ordering, dimensions, flags, and animation combinations', () => {
  const validateWebp = require('../../services/secureImageUpload').FORMATS.find(format => format.name === 'webp').validate;
  const rejects = buffer => assert.equal(validateWebp(buffer), false);
  const accepts = buffer => assert.equal(validateWebp(buffer), true);
  const vp8Chunk = validWebp.subarray(12);

  function testAnmf(options = {}) {
    const data = Buffer.alloc(16);
    data.writeUIntLE(options.frameX ?? 0, 0, 3);
    data.writeUIntLE(options.frameY ?? 0, 3, 3);
    data.writeUIntLE((options.frameWidth ?? 1) - 1, 6, 3);
    data.writeUIntLE((options.frameHeight ?? 1) - 1, 9, 3);
    data[15] = options.flags ?? 0; // duration bytes stay zero; final byte has reserved + B/D
    return testRiffChunk('ANMF', Buffer.concat([data, ...(options.inner ?? [vp8Chunk])]));
  }

  const anim = testRiffChunk('ANIM', Buffer.alloc(6));
  const animationVp8x = testVp8x(4, 4, 0x02);
  accepts(testWebp([animationVp8x, anim, testAnmf()]));
  accepts(testWebp([animationVp8x, anim, testAnmf(), testAnmf({ frameX: 1 })])); // X is in 2-pixel units
  accepts(testWebp([animationVp8x, anim, testAnmf({ inner: [testVp8l(1, 1)] })])); // partial frame
  accepts(testWebp([testVp8x(4, 4, 0x12), anim, testAnmf({ inner: [testAlph(), vp8Chunk] })])); // animation + raw alpha
  accepts(testWebp([animationVp8x, anim, testAnmf({ inner: [testRiffChunk('Xodd', Buffer.alloc(1)), vp8Chunk] })])); // unknown at end

  rejects(testWebp([animationVp8x, testAnmf()])); // ANIM required
  rejects(testWebp([testVp8x(4, 4), anim, testAnmf()])); // animation flag required
  rejects(testWebp([animationVp8x, testRiffChunk('ANIM', Buffer.alloc(5)), testAnmf()])); // ANIM size
  rejects(testWebp([animationVp8x, anim])); // at least one frame
  rejects(testWebp([animationVp8x, anim, testAnmf(), vp8Chunk])); // no still + animation
  rejects(testWebp([animationVp8x, anim, testAnmf(), testRiffChunk('ALPH', Buffer.alloc(1))]));
  rejects(testWebp([animationVp8x, anim, testAnmf({ inner: [testRiffChunk('ALPH', Buffer.alloc(1)), testVp8l(1, 1)] })])); // VP8L + ALPH
  rejects(testWebp([animationVp8x, anim, testAnmf({ inner: [vp8Chunk, testRiffChunk('Xx', Buffer.alloc(0)), vp8Chunk] })])); // duplicate bitstream
  rejects(testWebp([animationVp8x, anim, testAnmf({ inner: [] })])); // required bitstream
  rejects(testWebp([animationVp8x, anim, testAnmf({ inner: [vp8Chunk, testRiffChunk('ANIM', Buffer.alloc(0))] })])); // known inside ANMF
  rejects(testWebp([animationVp8x, anim, testAnmf({ inner: [testRiffChunk('ALPH', Buffer.alloc(1)), vp8Chunk] , flags: 0xfc })]));
  rejects(testWebp([animationVp8x, anim, testAnmf({ flags: 0xfc })])); // reserved frame bits
  rejects(testWebp([animationVp8x, anim, testAnmf({ frameX: 1, frameWidth: 3 })])); // 2*X + width > canvas
  rejects(testWebp([testVp8x(1, 1, 0x02), anim, testAnmf({ frameWidth: 2 })])); // boundary exceeds canvas
  rejects(testWebp([testVp8x(2, 2, 0x02), anim, testAnmf({ frameX: 1 })])); // actual X=2, width would exceed
  rejects(testWebp([testVp8x(2, 2, 0x02), anim, testAnmf({ frameY: 1 })]));
  rejects(testWebp([animationVp8x, anim, testAnmf({ frameWidth: 5 })]));
  rejects(testWebp([animationVp8x, anim, testAnmf({ frameHeight: 5 })]));
});

function jpegSegment(marker, data) {
  const length = data.length + 2;
  return Buffer.concat([Buffer.from([0xff, marker, (length >> 8) & 0xff, length & 0xff]), Buffer.from(data)]);
}

function syntheticJpeg(scans, sofMarker = 0xc0, frameComponents = null) {
  const components = frameComponents || [[1, 0x11, 0]];
  const sofData = [8, 0, 1, 0, 1, components.length, ...components.flat()];
  const frame = jpegSegment(sofMarker, sofData);
  const body = scans.map(scan => Buffer.concat([jpegSegment(0xda, scan.data), Buffer.from(scan.entropy || [])]));
  return Buffer.concat([Buffer.from([0xff, 0xd8]), frame, ...body, Buffer.from([0xff, 0xd9])]);
}

test('JPEG strict SOS length/components, frame/scan consistency, ordering, and malformed scans', () => {
  const validateJpeg = require('../../services/secureImageUpload').FORMATS.find(format => format.name === 'jpeg').validate;
  const rejects = buffer => assert.equal(validateJpeg(buffer), false);
  const accepts = buffer => assert.equal(validateJpeg(buffer), true);
  const scan = [1, 1, 0, 0, 63, 0];

  accepts(syntheticJpeg([{ data: scan }]));
  accepts(syntheticJpeg([{ data: scan, entropy: [0xff, 0x00] }])); // escaped FF

  const invalidSos = [
    [], [1], [1, 1, 0, 0, 63], [1, 1, 0, 0, 63, 0, 0], // short + long Ls
    [0, 0, 63, 0], // Ns=0
    [1, 1, 0, 0, 63, 0, 0], // incomplete scan shape + wrong Ls
    [2, 1, 0, 0, 63, 0], [2, 1, 0, 0, 63, 0, 0], // incomplete second component
    [2, 1, 0, 1, 0, 0, 63, 0], // unknown second component
    [1, 1, 0x44, 0, 63, 0], [1, 1, 4, 0, 63, 0], [1, 1, 0x14, 0, 63, 0], // tables
    [1, 9, 0, 0, 63, 0], // component must match frame
    [1, 1, 0, 1, 63, 0], [1, 1, 0, 0, 62, 0], [1, 1, 0, 0, 63, 1], [1, 1, 0, 0, 63, 0x0f] // spectral/approx
  ];
  for (const data of invalidSos) rejects(syntheticJpeg([{ data }]));

  const twoComponents = [[1, 0x11, 0], [2, 0x11, 0]];
  accepts(syntheticJpeg([{ data: [2, 1, 0, 2, 0, 0, 63, 0] }], 0xc0, twoComponents));
  accepts(syntheticJpeg([{ data: [2, 2, 0, 1, 0, 0, 63, 0] }], 0xc0, twoComponents)); // valid alternative component ordering
  rejects(syntheticJpeg([{ data: [2, 1, 0, 1, 0, 0, 63, 0] }], 0xc0, twoComponents)); // duplicate component
  rejects(syntheticJpeg([{ data: scan }], 0xc0, twoComponents)); // incomplete sequential scan: component 2 missing
  rejects(syntheticJpeg([{ data: [1, 1, 0, 0, 63, 0] }, { data: [1, 1, 0, 0, 63, 0] }, { data: [1, 2, 0, 0, 63, 0] }], 0xc0, twoComponents)); // component sent twice
  accepts(syntheticJpeg([{ data: scan }, { data: [1, 2, 0, 0, 63, 0] }], 0xc0, twoComponents)); // disjoint sequential scans
  rejects(syntheticJpeg([{ data: scan }, { data: scan }]));

  rejects(Buffer.concat([Buffer.from([0xff, 0xd8]), jpegSegment(0xda, scan), Buffer.from([0xff, 0xd9])])); // SOS before SOF
  const frame = jpegSegment(0xc0, [8, 0, 1, 0, 1, 1, 1, 0x11, 0]);
  rejects(Buffer.concat([
    Buffer.from([0xff, 0xd8]), frame, jpegSegment(0xda, scan), jpegSegment(0xc0, [8, 0, 1, 0, 1, 1, 1, 0x11, 0]), Buffer.from([0xff, 0xd9])
  ])); // repeated frame
  rejects(Buffer.concat([
    Buffer.from([0xff, 0xd8]), frame, jpegSegment(0xda, scan), jpegSegment(0xc2, [8, 0, 1, 0, 1, 1, 1, 0x11, 0]), Buffer.from([0xff, 0xd9])
  ])); // type change

  const valid = syntheticJpeg([{ data: scan }]);
  rejects(valid.subarray(0, valid.length - 1));
  rejects(valid.subarray(0, valid.length - 2));
  rejects(Buffer.concat([valid, Buffer.from([0])]));
  rejects(Buffer.concat([valid, Buffer.from('<html>')]));
  rejects(Buffer.concat([valid.subarray(0, valid.length - 2), Buffer.from([0xff, 0xd9, 0xff, 0xd9])]));
});

test('JPEG progressive scan syntax, frame/scan transitions, restart-safe entropy, and real progressive fixture', () => {
  const validateJpeg = require('../../services/secureImageUpload').FORMATS.find(format => format.name === 'jpeg').validate;
  const rejects = buffer => assert.equal(validateJpeg(buffer), false);
  const accepts = buffer => assert.equal(validateJpeg(buffer), true);
  const progressiveScan = (Ss, Se, Ah, Al) => [1, 1, 0, Ss, Se, (Ah << 4) | Al];

  const progressiveScans = [
    progressiveScan(0, 0, 0, 1),
    progressiveScan(0, 0, 1, 0),
    progressiveScan(1, 63, 0, 1),
    progressiveScan(1, 63, 1, 0)
  ].map(data => ({ data }));
  accepts(syntheticJpeg(progressiveScans, 0xc2));

  const dcComplete = { data: progressiveScan(0, 0, 0, 0) };
  // Restart markers are checked in scan order; escaped FF remains data.
  accepts(syntheticJpeg([dcComplete, { data: progressiveScan(1, 63, 0, 0), entropy: [0xff, 0xd0, 0xff, 0xd1, 0xff, 0x00, 0xff, 0xd2] }], 0xc2));
  // Correctly ordered short restart sequence + escaped FF.
  rejects(syntheticJpeg([dcComplete, { data: progressiveScan(1, 63, 0, 0), entropy: [0xff, 0xd1, 0xff, 0x00] }], 0xc2)); // RST1 before RST0
  accepts(syntheticJpeg([dcComplete, { data: progressiveScan(1, 63, 0, 0), entropy: [0xff, 0xd0, 0xff, 0xd1, 0xff, 0x00] }], 0xc2));

  const twoComponents = [[1, 0x11, 0], [2, 0x11, 0]];
  accepts(syntheticJpeg([{ data: [2, 1, 0, 2, 0, 0, 0, 1], }], 0xc2, twoComponents)); // multi-component DC first scan
  rejects(syntheticJpeg([{ data: [2, 1, 0, 2, 0, 1, 63, 0] }], 0xc2, twoComponents)); // AC scans single-component

  // Per-coefficient contradictions in otherwise syntactically valid scans.
  const dcFirst = { data: progressiveScan(0, 0, 0, 2) }; // first DC scan leaves Ah=2 for refinement
  rejects(syntheticJpeg([dcFirst, { data: progressiveScan(0, 0, 1, 0) }], 0xc2)); // Ah contradicts last scan
  rejects(syntheticJpeg([dcFirst, { data: progressiveScan(0, 0, 2, 0) }], 0xc2)); // Al must be Ah - 1
  rejects(syntheticJpeg([dcFirst, { data: progressiveScan(0, 0, 1, 0) }, { data: progressiveScan(0, 0, 1, 0) }], 0xc2)); // no repeated level
  rejects(syntheticJpeg([dcFirst, { data: progressiveScan(0, 0, 1, 0) }, { data: progressiveScan(0, 0, 0, 0) }], 0xc2)); // no restart at Ah=0
  accepts(syntheticJpeg([
    dcFirst,
    { data: progressiveScan(0, 0, 2, 1) },
    { data: progressiveScan(0, 0, 1, 0) }
  ], 0xc2)); // full multi-step refinement
  rejects(syntheticJpeg([{ data: progressiveScan(1, 63, 0, 0) }], 0xc2)); // AC requires prior DC

  // Spectral bands may change between refinements; coefficient transitions remain constrained.
  rejects(syntheticJpeg([
    dcComplete,
    { data: [1, 1, 0, 1, 5, 0x01] },
    { data: [1, 1, 0, 1, 63, 0x10] }
  ], 0xc2)); // coefficients 6-63 have no first scan before Ah=1
  accepts(syntheticJpeg([
    dcComplete,
    { data: [1, 1, 0, 1, 5, 0x01] },
    { data: [1, 1, 0, 6, 63, 0x01] },
    { data: [1, 1, 0, 1, 63, 0x10] }
  ], 0xc2)); // disjoint first scans + changing band on refinement

  for (const invalid of [
    progressiveScan(0, 1, 0, 0), // DC scan Se=0
    progressiveScan(1, 0, 0, 0), // AC Ss <= Se
    progressiveScan(1, 64, 0, 0), // Se max 63
    progressiveScan(64, 64, 0, 0), // Ss max 63
    progressiveScan(1, 63, 14, 0), // Ah max 13
    progressiveScan(1, 63, 0, 14), // Al max 13
    progressiveScan(1, 63, 0xff, 0xff)
  ]) rejects(syntheticJpeg([{ data: invalid }], 0xc2));
  rejects(syntheticJpeg([{ data: progressiveScan(1, 63, 0, 0).slice(0, 5) }], 0xc2)); // short progressive SOS

  // Real valid progressive JPEG, not only synthetic scan headers.
  const validProgressiveJpeg = fs.readFileSync(path.join(repositoryRoot, 'public/images/Person2.jpg'));
  let hasSof2 = false;
  for (let i = 0; i < validProgressiveJpeg.length - 1; i += 1) {
    if (validProgressiveJpeg[i] === 0xff && validProgressiveJpeg[i + 1] === 0xc2) { hasSof2 = true; break; }
  }
  assert.equal(hasSof2, true);
  assert.equal(validateImageBuffer(validProgressiveJpeg, { mimetype: 'image/jpeg', originalname: 'progressive.jpg' }).name, 'jpeg');
});

test('event-picture is the only protected upload route; no legacy diskStorage/multer upload path remains', () => {
  const source = fs.readFileSync(path.join(repositoryRoot, 'routes/noteRoutes.js'), 'utf8');
  assert.equal(source.includes('multer.diskStorage'), false);
  assert.equal(source.includes('.originalname.replace'), false);
  assert.equal(source.includes('imageUpload.single'), false);

  assert.ok(source.includes("router.post('/register', registrationRateLimiter.middleware, registrationEmailRateLimiter.middleware, noteController.createUser);"));
  assert.ok(source.includes("router.post('/settings/update', requireLogin, authenticatedWriteRateLimiter.middleware, noteController.updateSettings);"));
  assert.ok(source.includes("router.post('/createEvent', requireLogin, eventCreationRateLimiter.middleware, imageUpload('picture'), noteController.createEvent);"));
  assert.equal(source.includes("imageUpload('profilePic')"), false);

  const appSource = fs.readFileSync(path.join(repositoryRoot, 'appFactory.js'), 'utf8');
  assert.equal(appSource.includes("express.static(path.join(__dirname, 'uploads'))"), false);
  assert.ok(appSource.includes("app.use('/uploads', safeUploadsStatic(path.join(__dirname, 'uploads')));"));
});
