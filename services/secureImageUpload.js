'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const multer = require('multer');

const INVALID_UPLOAD_MESSAGE = 'Only image files are allowed';
const MAX_FILE_SIZE = 5 * 1024 * 1024;
const MAX_NAME_ATTEMPTS = 10;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF87A_SIGNATURE = Buffer.from('GIF87a', 'ascii');
const GIF89A_SIGNATURE = Buffer.from('GIF89a', 'ascii');

const FORMATS = Object.freeze([
  Object.freeze({
    name: 'jpeg',
    mime: 'image/jpeg',
    extension: '.jpg',
    originalExtensions: Object.freeze(['.jpg', '.jpeg']),
    validate: isCompleteJpeg
  }),
  Object.freeze({
    name: 'png',
    mime: 'image/png',
    extension: '.png',
    originalExtensions: Object.freeze(['.png']),
    validate: isCompletePng
  }),
  Object.freeze({
    name: 'gif',
    mime: 'image/gif',
    extension: '.gif',
    originalExtensions: Object.freeze(['.gif']),
    validate: isCompleteGif
  }),
  Object.freeze({
    name: 'webp',
    mime: 'image/webp',
    extension: '.webp',
    originalExtensions: Object.freeze(['.webp']),
    validate: isCompleteWebp
  })
]);

const ALLOWED_CLAIMED_MIMES = new Set(FORMATS.map(format => format.mime));
const UPLOAD_CONTENT_TYPES = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
});
const GENERATED_IMAGE_CONTENT_TYPES = Object.freeze({
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
});
const GENERATED_FILENAME_PATTERN = /^[a-f0-9]{32}\.(?:jpg|png|gif|webp)$/;

function invalidUploadError() {
  const error = new Error(INVALID_UPLOAD_MESSAGE);
  error.code = 'INVALID_IMAGE_UPLOAD';
  return error;
}

function startsWith(buffer, prefix) {
  return buffer.length >= prefix.length && buffer.subarray(0, prefix.length).equals(prefix);
}

function readJpegMarker(buffer, offset) {
  let markerPos = offset + 1;
  // JPEG fill bytes may precede a marker.
  while (markerPos < buffer.length && buffer[markerPos] === 0xff) markerPos += 1;
  if (markerPos >= buffer.length) return null;
  return { marker: buffer[markerPos], markerPos, offset };
}

function scanJpegEntropy(buffer, start) {
  let pos = start;
  let restartCounter = 0;

  while (pos < buffer.length) {
    if (buffer[pos] !== 0xff) { pos += 1; continue; }

    const found = readJpegMarker(buffer, pos);
    if (!found) return null;
    const { marker, markerPos } = found;

    if (marker === 0x00) { pos = markerPos + 1; continue; } // escaped FF byte
    if (marker === 0xd0 || marker === 0xd1 || marker === 0xd2 || marker === 0xd3 ||
        marker === 0xd4 || marker === 0xd5 || marker === 0xd6 || marker === 0xd7) {
      const restartIndex = marker - 0xd0;
      if (restartIndex !== restartCounter % 8) return null;
      restartCounter += 1;
      pos = markerPos + 1;
      continue;
    }

    // Any other marker terminates entropy-coded scan.
    return { marker, markerPos, offset: pos };
  }
  return null;
}

const JPEG_START_OF_FRAME = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const JPEG_PROGRESSIVE_FRAME = new Set([0xc2, 0xc6, 0xca, 0xce]);
const JPEG_LOSSLESS_FRAME = new Set([0xc3, 0xc7, 0xcb, 0xcf]);
const JPEG_SEQUENTIAL_FRAME = new Set([...JPEG_START_OF_FRAME].filter(
  type => !JPEG_PROGRESSIVE_FRAME.has(type) && !JPEG_LOSSLESS_FRAME.has(type)
));
const JPEG_FORBIDDEN_SCAN_MARKERS = new Set([0xd8, 0x00, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0x01]);

function readJpegSof(buffer, markerPos, marker, segmentLength, segmentEnd) {
  if (segmentLength < 8) return null;
  const dataStart = markerPos + 3;
  const precision = buffer[dataStart];
  const height = buffer.readUInt16BE(dataStart + 1);
  const width = buffer.readUInt16BE(dataStart + 3);
  const componentCount = buffer[dataStart + 5];
  const losslessFrame = JPEG_LOSSLESS_FRAME.has(marker);
  const validPrecision = losslessFrame
    ? precision >= 2 && precision <= 16
    : precision === 8 || precision === 12;
  if (!validPrecision || width === 0) return null;
  if (componentCount < 1 || componentCount > 4) return null;
  if (segmentLength !== 8 + 3 * componentCount) return null;
  if (segmentEnd > buffer.length) return null;

  const components = [];
  for (let i = 0; i < componentCount; i += 1) {
    const componentStart = dataStart + 6 + i * 3;
    const id = buffer[componentStart];
    const sampling = buffer[componentStart + 1];
    const horizontalSampling = (sampling >> 4) & 0x0f;
    const verticalSampling = sampling & 0x0f;
    const quantizationTable = buffer[componentStart + 2];
    if (horizontalSampling < 1 || horizontalSampling > 4 || verticalSampling < 1 || verticalSampling > 4) return null;
    if (quantizationTable > 3 || marker === 0xc0 && quantizationTable > 1) return null;
    if (components.some(component => component.id === id)) return null;
    components.push({ id, horizontalSampling, verticalSampling, quantizationTable });
  }
  return { type: marker, width, height, components, precision };
}

function createJpegScanState(frame) {
  let progressive = null;
  if (JPEG_PROGRESSIVE_FRAME.has(frame.type)) {
    progressive = new Map(frame.components.map(component => [component.id, Array.from({ length: 64 }, () => ({
      started: false,
      completed: false,
      expectedAh: 0
    }))]));
  }
  return { scannedComponents: new Set(), progressive };
}

function validateJpegScan(buffer, markerPos, segmentLength, frame, scanCount, scanState) {
  if (!frame || segmentLength < 8) return false;
  const dataStart = markerPos + 3;
  const componentCount = buffer[dataStart];
  if (componentCount < 1 || componentCount > 4 || componentCount > frame.components.length) return false;
  if (segmentLength !== 6 + 2 * componentCount) return false;

  const componentStart = dataStart + 1;
  const paramsStart = componentStart + 2 * componentCount;
  const selected = [];
  for (let i = 0; i < componentCount; i += 1) {
    const selector = buffer[componentStart + i * 2];
    const tableSelectors = buffer[componentStart + i * 2 + 1];
    if (!frame.components.some(component => component.id === selector)) return false; // component must exist in frame
    if (selected.includes(selector)) return false; // duplicate scan component reference
    if ((tableSelectors & 0x0f) > 3 || (tableSelectors >> 4) > 3) return false;
    if (frame.type === 0xc0 && ((tableSelectors & 0x0f) > 1 || (tableSelectors >> 4) > 1)) return false; // baseline tables 0-1
    if (JPEG_LOSSLESS_FRAME.has(frame.type) && (tableSelectors & 0x0f) !== 0) return false; // lossless uses no AC table
    selected.push(selector); // scan-component order need not match SOF declaration order
  }

  const Ss = buffer[paramsStart];
  const Se = buffer[paramsStart + 1];
  const AhAl = buffer[paramsStart + 2];
  const Ah = AhAl >> 4;
  const Al = AhAl & 0x0f;
  const progressive = JPEG_PROGRESSIVE_FRAME.has(frame.type);
  if (progressive && Ss > 0 && componentCount !== 1) return false; // progressive AC scans are non-interleaved

  if (JPEG_LOSSLESS_FRAME.has(frame.type)) {
    if (scanCount > 0) return false;
    const differentialLossless = frame.type === 0xc7 || frame.type === 0xcf;
    const minimumPredictor = differentialLossless ? 0 : 1;
    return Ss >= minimumPredictor && Ss <= 7 && Se === 0 && Ah === 0 && Al <= 15; // predictor + point transform
  }
  if (!progressive) {
    if (Ss !== 0 || Se !== 63 || AhAl !== 0) return false;
    if (JPEG_SEQUENTIAL_FRAME.has(frame.type)) {
      for (const selector of selected) if (scanState.scannedComponents.has(selector)) return false; // no component twice
      for (const selector of selected) scanState.scannedComponents.add(selector);
    }
    return true;
  }

  if (Ss === 0) { if (Se !== 0) return false; }
  else if (Ss > Se || Se > 63) return false;
  if (Ss > 63 || Se > 63) return false;
  if (Ah > 13 || Al > 13) return false; // successive-approximation bit positions

  // Validate contradictory spectral/successive-approximation transitions per component + coefficient.
  const firstCoefficient = Ss;
  const lastCoefficient = Ss === 0 ? 0 : Se;
  for (const selector of selected) {
    const componentStates = scanState.progressive.get(selector);
    if (Ss !== 0 && !componentStates[0].started) return false; // AC scans require prior DC
    for (let coefficient = firstCoefficient; coefficient <= lastCoefficient; coefficient += 1) {
      const state = componentStates[coefficient];
      if (!state.started) {
        if (Ah !== 0) return false; // first scan for a coefficient cannot be a refinement
        state.started = true;
        state.completed = Al === 0;
        state.expectedAh = Al; // a later scan, if any, starts at this bit position
      } else {
        if (state.completed) return false; // no scans after the final refinement
        if (Ah !== state.expectedAh || Al !== Ah - 1) return false; // Ah=k refinement followed by Ah-1=Al
        state.completed = Al === 0;
        state.expectedAh = Al;
      }
    }
  }
  return true;
}

function isCompleteJpeg(buffer) {
  if (buffer.length < 4) return false;
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) return false;

  let offset = 2;
  let frame = null;
  let scanState = null;
  let scanCount = 0;
  let sawEnd = false;
  let endMarkerPos = -1;

  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) return false;
    const found = readJpegMarker(buffer, offset);
    if (!found) return false;
    const { marker, markerPos } = found;

    if (marker === 0xd9) { sawEnd = true; endMarkerPos = markerPos; break; } // EOI
    if (JPEG_FORBIDDEN_SCAN_MARKERS.has(marker) || marker === 0xd0 || marker === 0xd1 ||
        marker === 0xd2 || marker === 0xd3 || marker === 0xd4 || marker === 0xd5 ||
        marker === 0xd6 || marker === 0xd7) return false;
    if (marker < 0xc0) return false;
    if (markerPos + 4 > buffer.length) return false;

    const segmentLength = buffer.readUInt16BE(markerPos + 1);
    if (segmentLength < 2) return false;
    const segmentEnd = markerPos + segmentLength + 1;
    if (segmentEnd > buffer.length) return false;

    if (JPEG_START_OF_FRAME.has(marker)) {
      if (frame) return false; // no contradictory/repeated frame transitions
      frame = readJpegSof(buffer, markerPos, marker, segmentLength, segmentEnd);
      if (!frame) return false;
    } else if (marker === 0xdd) { // DRI
      if (segmentLength !== 4) return false;
    }

    if (marker === 0xda) { // SOS + compressed scan(s); process markers until EOI
      if (!frame) return false;
      if (!scanState) scanState = createJpegScanState(frame);
      if (!validateJpegScan(buffer, markerPos, segmentLength, frame, scanCount, scanState)) return false;
      scanCount += 1;

      let scan = scanJpegEntropy(buffer, segmentEnd);
      while (scan) {
        const scanMarker = scan.marker;
        if (scanMarker === 0xd9) { sawEnd = true; endMarkerPos = scan.markerPos; break; }

        if (JPEG_FORBIDDEN_SCAN_MARKERS.has(scanMarker) ||
            scanMarker === 0xd0 || scanMarker === 0xd1 || scanMarker === 0xd2 || scanMarker === 0xd3 ||
            scanMarker === 0xd4 || scanMarker === 0xd5 || scanMarker === 0xd6 || scanMarker === 0xd7) return false;
        if (scanMarker < 0xc0 || JPEG_START_OF_FRAME.has(scanMarker)) return false; // no frame type changes after scan

        const scanMarkerPos = scan.markerPos;
        if (scanMarkerPos + 4 > buffer.length) return false;
        const scanSegmentLength = buffer.readUInt16BE(scanMarkerPos + 1);
        if (scanSegmentLength < 2) return false;
        const scanSegmentEnd = scanMarkerPos + scanSegmentLength + 1;
        if (scanSegmentEnd > buffer.length) return false;

        if (scanMarker === 0xdd && scanSegmentLength !== 4) return false;
        if (scanMarker === 0xda) { // another SOS; its compressed scan follows
          if (!validateJpegScan(buffer, scanMarkerPos, scanSegmentLength, frame, scanCount, scanState)) return false;
          scanCount += 1;
          scan = scanJpegEntropy(buffer, scanSegmentEnd);
          continue;
        }
        // Consume tables/definitions/comments/APPn between scans.
        const scanFollow = scanJpegEntropy(buffer, scanSegmentEnd);
        if (!scanFollow) return false;
        scan = scanFollow;
      }

      if (JPEG_SEQUENTIAL_FRAME.has(frame.type)) {
        for (const component of frame.components) {
          if (!scanState.scannedComponents.has(component.id)) return false; // every frame component is required
        }
      }
      break;
    }
    offset = segmentEnd;
  }

  // EOI must be the final marker; no appended HTML, scripts, or arbitrary bytes.
  return Boolean(frame) && scanCount > 0 && sawEnd &&
    endMarkerPos === buffer.length - 1 && buffer[endMarkerPos - 1] === 0xff && buffer[endMarkerPos] === 0xd9;
}

// CRC32 (PNG polynomial), verified for each PNG chunk.
const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[n] = value >>> 0;
  }
  return table;
})();

function crc32(buffer, start, end) {
  let crc = 0xffffffff;
  for (let i = start; i < end; i += 1) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const PNG_TYPE_PATTERN = /^[A-Za-z]{4}$/;
const PNG_CRITICAL_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);
const PNG_VALID_BIT_DEPTHS = Object.freeze({
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16]
});

function isCompletePng(buffer) {
  if (buffer.length < PNG_SIGNATURE.length + 12 || !startsWith(buffer, PNG_SIGNATURE)) return false;

  let offset = PNG_SIGNATURE.length;
  let sawHeader = false;
  let sawPalette = false;
  let sawImageData = false;
  let idatStarted = false;
  let idatEnded = false;
  let idatPayloadLength = 0;
  let firstChunk = true;
  let paletteRequired = false;
  let paletteAllowed = false;
  let colorType = -1;
  let bitDepth = -1;

  while (offset < buffer.length) {
    if (offset + 12 > buffer.length) return false;
    const length = buffer.readUInt32BE(offset);
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const chunkEnd = dataEnd + 4;
    if (dataEnd < dataStart || chunkEnd > buffer.length) return false;

    const typeBytes = buffer.subarray(typeStart, dataStart);
    // PNG chunk types are exactly four ASCII letters; no unknown critical types.
    let type;
    try { type = typeBytes.toString('ascii'); } catch { return false; }
    if (!PNG_TYPE_PATTERN.test(type)) return false;
    if (typeBytes.some(byte => byte < 0x41 || (byte > 0x5a && byte < 0x61) || byte > 0x7a)) return false;
    if (typeBytes[2] < 0x41 || typeBytes[2] > 0x5a) return false; // PNG reserved bit must be uppercase
    const critical = typeBytes[0] >= 0x41 && typeBytes[0] <= 0x5a;
    if (critical && !PNG_CRITICAL_CHUNKS.has(type)) return false;
    if (crc32(buffer, typeStart, dataEnd) !== buffer.readUInt32BE(dataEnd)) return false;

    if (firstChunk) {
      if (type !== 'IHDR' || length !== 13) return false;
      const width = buffer.readUInt32BE(dataStart);
      const height = buffer.readUInt32BE(dataStart + 4);
      if (width === 0 || height === 0 || width > 0x7fffffff || height > 0x7fffffff) return false;
      bitDepth = buffer[dataStart + 8];
      colorType = buffer[dataStart + 9];
      const validDepths = PNG_VALID_BIT_DEPTHS[colorType];
      if (!validDepths || !validDepths.includes(bitDepth)) return false;
      if (buffer[dataStart + 10] !== 0 || buffer[dataStart + 11] !== 0) return false; // compression + filter
      if (buffer[dataStart + 12] !== 0 && buffer[dataStart + 12] !== 1) return false; // interlace
      paletteRequired = colorType === 3;
      paletteAllowed = colorType === 2 || colorType === 3 || colorType === 6;
      sawHeader = true;
      firstChunk = false;
    } else if (type === 'IHDR') {
      return false; // duplicate or misplaced IHDR
    }

    if (idatStarted && type !== 'IDAT') idatEnded = true;

    if (type === 'PLTE') {
      if (!sawHeader || sawPalette || idatStarted || !paletteAllowed) return false;
      if (length === 0 || length > 768 || length % 3 !== 0) return false;
      const entries = length / 3;
      const maxEntries = colorType === 3 ? (1 << bitDepth) : 256;
      if (entries > maxEntries) return false;
      sawPalette = true;
    } else if (type === 'IDAT') {
      if (!sawHeader || idatEnded) return false;
      if (paletteRequired && !sawPalette) return false;
      idatStarted = true;
      sawImageData = true;
      idatPayloadLength += length;
    } else if (type === 'IEND') {
      if (length !== 0 || !sawHeader || !sawImageData || !idatStarted || idatPayloadLength === 0) return false;
      if (paletteRequired && !sawPalette) return false;
      // IEND is the final chunk; reject appended payload/trailing bytes.
      return chunkEnd === buffer.length;
    }

    offset = chunkEnd;
  }

  return false;
}

function readGifSubBlocks(buffer, position) {
  let pos = position;
  while (pos < buffer.length) {
    const blockLength = buffer[pos];
    pos += 1;
    if (blockLength === 0) return pos;
    pos += blockLength;
    if (pos > buffer.length) return null;
  }
  return null;
}

function isCompleteGif(buffer) {
  if (buffer.length < 14) return false;
  if (!startsWith(buffer, GIF87A_SIGNATURE) && !startsWith(buffer, GIF89A_SIGNATURE)) return false;

  const screenWidth = buffer.readUInt16LE(6);
  const screenHeight = buffer.readUInt16LE(8);
  if (screenWidth === 0 || screenHeight === 0) return false;

  const packed = buffer[10];
  let pos = 13;
  if (packed & 0x80) {
    const globalColorTableSize = 3 * (1 << ((packed & 0x07) + 1));
    if (pos + globalColorTableSize > buffer.length) return false;
    pos += globalColorTableSize;
  }

  let sawImage = false;
  let pendingGraphicControl = false;
  while (pos < buffer.length) {
    const introducer = buffer[pos];
    pos += 1;

    if (introducer === 0x3b) return sawImage && !pendingGraphicControl && pos === buffer.length; // trailer must be final byte
    if (introducer === 0x2c) { // image descriptor
      if (pos + 9 > buffer.length) return false;
      const imageLeft = buffer.readUInt16LE(pos);
      const imageTop = buffer.readUInt16LE(pos + 2);
      const imageWidth = buffer.readUInt16LE(pos + 4);
      const imageHeight = buffer.readUInt16LE(pos + 6);
      const imagePacked = buffer[pos + 8];
      if (imageWidth === 0 || imageHeight === 0) return false;
      if ((imagePacked & 0x18) !== 0) return false; // reserved image-descriptor bits
      if (imageLeft + imageWidth > screenWidth || imageTop + imageHeight > screenHeight) return false;
      pos += 9;

      if (imagePacked & 0x80) {
        const localColorTableSize = 3 * (1 << ((imagePacked & 0x07) + 1));
        if (pos + localColorTableSize > buffer.length) return false;
        pos += localColorTableSize;
      }
      if (pos >= buffer.length) return false;

      const lzwMinimumCodeSize = buffer[pos];
      if (lzwMinimumCodeSize < 2 || lzwMinimumCodeSize > 8) return false;
      pos += 1; // LZW minimum code size
      const next = readGifSubBlocks(buffer, pos);
      if (next === null) return false;
      pos = next;
      sawImage = true;
      pendingGraphicControl = false;
      continue;
    }
    if (introducer === 0x21) { // extension
      if (pos >= buffer.length) return false;
      const extensionLabel = buffer[pos];
      pos += 1; // extension label
      if (extensionLabel === 0xf9) { // Graphic Control Extension
        if (pendingGraphicControl) return false; // at most one GCE per graphic rendering block
        if (pos + 6 > buffer.length) return false;
        if (buffer[pos] !== 4) return false; // Block Size is exactly four
        if ((buffer[pos + 1] & 0xe0) !== 0) return false; // three reserved packed-field bits must be zero
        if (buffer[pos + 5] !== 0) return false; // proper zero-length block terminator
        pendingGraphicControl = true;
        pos += 6; // Block Size + four data bytes + Block Terminator
        continue;
      }
      const next = readGifSubBlocks(buffer, pos);
      if (next === null) return false;
      pos = next;
      continue;
    }
    return false;
  }
  return false;
}

function readUInt24LE(buffer, offset) {
  return buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16);
}

function readRiffChunks(buffer, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > buffer.length || start > end) return null;
  const chunks = [];
  let offset = start;

  while (offset < end) {
    if (offset + 8 > end) return null;
    const type = buffer.toString('ascii', offset, offset + 4);
    // RIFF FourCC identifiers contain printable ASCII bytes.
    for (let i = offset; i < offset + 4; i += 1) if (buffer[i] < 0x20 || buffer[i] > 0x7e) return null;
    const size = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + size;
    const paddedEnd = dataEnd + (size & 1);
    if (!Number.isSafeInteger(dataEnd) || dataEnd < dataStart || paddedEnd > end) return null;
    if (size & 1 && buffer[dataEnd] !== 0) return null; // RIFF pad byte must be zero
    chunks.push({ type, size, dataStart, dataEnd, paddedEnd, data: buffer.subarray(dataStart, dataEnd) });
    offset = paddedEnd;
  }
  return offset === end ? chunks : null;
}

function inspectVp8(data, expectedWidth = null, expectedHeight = null) {
  if (!Buffer.isBuffer(data) || data.length < 10) return null;
  const frameTag = data[0] | (data[1] << 8) | (data[2] << 16);
  if ((frameTag & 1) !== 0) return null; // keyframe required
  if (((frameTag >> 1) & 7) > 3) return null; // VP8 version
  if (((frameTag >> 4) & 1) !== 1) return null; // show_frame required
  if (data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) return null; // keyframe start code
  const width = (data[6] | (data[7] << 8)) & 0x3fff;
  const height = (data[8] | (data[9] << 8)) & 0x3fff;
  if (width === 0 || height === 0) return null;
  const firstPartitionSize = frameTag >> 5;
  if (firstPartitionSize < 1 || firstPartitionSize > data.length - 10) return null; // header-only/incomplete frame
  if (expectedWidth !== null && width !== expectedWidth) return null;
  if (expectedHeight !== null && height !== expectedHeight) return null;
  return { width, height };
}

function inspectVp8l(data, expectedWidth = null, expectedHeight = null) {
  if (!Buffer.isBuffer(data) || data.length < 6) return null; // header-only VP8L has no image stream
  if (data[0] !== 0x2f) return null; // VP8L signature
  const packed = ((data[1] | (data[2] << 8) | (data[3] << 16) | (data[4] << 24)) >>> 0);
  const width = (packed & 0x3fff) + 1;
  const height = ((packed >>> 14) & 0x3fff) + 1;
  const version = (packed >>> 29) & 7;
  if (version !== 0 || width < 1 || height < 1) return null;
  if (expectedWidth !== null && width !== expectedWidth) return null;
  if (expectedHeight !== null && height !== expectedHeight) return null;
  return { width, height, hasAlpha: Boolean(packed & 0x10000000) };
}

function inspectWebpAlpha(chunk, width, height) {
  if (!chunk || chunk.size < 1 || !Buffer.isBuffer(chunk.data) || chunk.data.length < 1) return false;
  const control = chunk.data[0];
  if ((control & 0xc0) !== 0) return false; // reserved bits
  if ((control & 0x03) > 1) return false; // compression method
  if (((control >> 4) & 0x03) > 1) return false; // preprocessing
  if ((control & 0x03) === 0) return chunk.size === 1 + width * height; // raw scan-order alpha
  return chunk.size > 1; // compressed stream has at least one byte; full decode not performed
}

function inspectAnmf(data, canvasWidth, canvasHeight) {
  if (!Buffer.isBuffer(data) || data.length < 16) return null;
  const frameX = readUInt24LE(data, 0);
  const frameY = readUInt24LE(data, 3);
  const frameWidth = readUInt24LE(data, 6) + 1;
  const frameHeight = readUInt24LE(data, 9) + 1;
  const frameX2 = frameX * 2; // ANMF coordinates are stored in 2-pixel units
  const frameY2 = frameY * 2;
  if (frameWidth < 1 || frameHeight < 1 || frameWidth > canvasWidth || frameHeight > canvasHeight) return null;
  if (frameX2 + frameWidth > canvasWidth || frameY2 + frameHeight > canvasHeight) return null;
  if ((data[15] & 0xfc) !== 0) return null; // reserved frame flags; B/D bits are permitted

  const inner = readRiffChunks(data, 16, data.length);
  if (!inner || inner.length === 0) return null;
  let sawVp8 = false;
  let sawVp8l = false;
  let sawAlpha = false;
  let imageMatched = false;
  let imageHasAlpha = false;

  for (const chunk of inner) {
    if (chunk.type === 'VP8 ') {
      if (sawVp8 || sawVp8l || imageMatched) return null;
      if (!inspectVp8(chunk.data, frameWidth, frameHeight)) return null;
      sawVp8 = true;
      imageMatched = true;
    } else if (chunk.type === 'VP8L') {
      if (sawVp8 || sawVp8l || imageMatched || sawAlpha) return null;
      const info = inspectVp8l(chunk.data, frameWidth, frameHeight);
      if (!info) return null;
      sawVp8l = true;
      imageMatched = true;
      imageHasAlpha = info.hasAlpha;
    } else if (chunk.type === 'ALPH') {
      if (sawAlpha || sawVp8l || imageMatched) return null;
      if (!inspectWebpAlpha(chunk, frameWidth, frameHeight)) return null;
      sawAlpha = true; // filtering method is a complete 2-bit value; pixel filtering is not reproduced
    } else if (chunk.type === 'VP8X' || chunk.type === 'ANMF' || chunk.type === 'ANIM' ||
               chunk.type === 'ICCP' || chunk.type === 'EXIF' || chunk.type === 'XMP ') {
      return null; // known chunks that cannot occur inside ANMF
    }
    // Unknown chunks may occur at the end of an ANMF chunk.
  }

  if (!imageMatched || !(sawVp8 || sawVp8l)) return null;
  if (sawAlpha && !sawVp8) return null; // VP8L already contains alpha
  return { hasAlpha: sawAlpha || imageHasAlpha };
}

const WEBP_FLAG_ANIMATION = 0x02;
const WEBP_FLAG_XMP = 0x04;
const WEBP_FLAG_EXIF = 0x08;
const WEBP_FLAG_ALPHA = 0x10;
const WEBP_FLAG_ICCP = 0x20;
const WEBP_KNOWN_CHUNKS = new Set([
  'VP8X', 'ICCP', 'ANIM', 'ANMF', 'ALPH', 'VP8 ', 'VP8L', 'EXIF', 'XMP '
]);

function isCompleteWebp(buffer) {
  if (buffer.length < 12) return false;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') return false;

  const riffSize = buffer.readUInt32LE(4);
  if (riffSize < 4 || buffer.length !== 8 + riffSize) return false; // exact RIFF length, no truncation/trailing bytes
  const riffEnd = 8 + riffSize;
  const chunks = readRiffChunks(buffer, 12, riffEnd);
  if (!chunks || chunks.length === 0) return false;

  let vp8x = null;
  let hasVp8 = false;
  let hasVp8l = false;
  let hasAnmf = false;
  let hasAlpha = false;
  let hasIccp = false;
  let hasExif = false;
  let hasXmp = false;
  let hasAnim = false;
  let hasActualAlpha = false;
  let imageInfo = null;

  if (chunks[0].type === 'VP8X') {
    if (chunks[0].size !== 10) return false;
    const data = chunks[0].data;
    const flags = data[0];
    // Reserved bits must not be set. Unknown fields in future specifications are ignored.
    if ((flags & ~(WEBP_FLAG_ANIMATION | WEBP_FLAG_XMP | WEBP_FLAG_EXIF | WEBP_FLAG_ALPHA | WEBP_FLAG_ICCP)) !== 0) return false;
    if (data[1] !== 0 || data[2] !== 0 || data[3] !== 0) return false;
    vp8x = {
      width: readUInt24LE(data, 4) + 1,
      height: readUInt24LE(data, 7) + 1,
      flags
    };
    if (vp8x.width < 1 || vp8x.height < 1 || vp8x.width > 0x1000000 || vp8x.height > 0x1000000) return false;
    if (vp8x.width * vp8x.height > 0xffffffff) return false;
  } else if (chunks.some(chunk => chunk.type === 'VP8X')) return false; // VP8X must be first

  const canvasWidth = vp8x?.width || null;
  const canvasHeight = vp8x?.height || null;
  const animation = Boolean(vp8x && (vp8x.flags & WEBP_FLAG_ANIMATION));
  const sawImageData = () => hasVp8 || hasVp8l || hasAnmf;

  for (let i = vp8x ? 1 : 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (!WEBP_KNOWN_CHUNKS.has(chunk.type)) continue; // unknown chunks may appear out of order
    if (chunk.type === 'VP8X') return false; // duplicate/misplaced VP8X

    if (chunk.type === 'ICCP') {
      if (!vp8x || hasIccp || sawImageData() || hasAnim) return false; // before ANIM/image data
      hasIccp = true;
    } else if (chunk.type === 'ANIM') {
      if (!vp8x || !animation || hasAnim || sawImageData() || chunk.size !== 6) return false;
      if ((vp8x.flags & WEBP_FLAG_ICCP) && !hasIccp) return false; // ICCP precedes ANIM
      hasAnim = true;
    } else if (chunk.type === 'ANMF') {
      if (!vp8x || !animation || !hasAnim || hasVp8 || hasVp8l) return false;
      if ((vp8x.flags & WEBP_FLAG_ICCP) && !hasIccp) return false; // color correction first
      const info = inspectAnmf(chunk.data, canvasWidth, canvasHeight);
      if (!info) return false;
      hasAnmf = true;
      hasActualAlpha ||= info.hasAlpha;
    } else if (chunk.type === 'ALPH') {
      if (!vp8x || animation || hasAlpha || hasVp8 || hasVp8l || sawImageData()) return false;
      if (!inspectWebpAlpha(chunk, vp8x.width, vp8x.height)) return false;
      if ((vp8x.flags & WEBP_FLAG_ICCP) && !hasIccp) return false; // ICCP first
      hasAlpha = true;
    } else if (chunk.type === 'VP8 ') {
      if (hasVp8 || hasVp8l || hasAnmf || animation) return false;
      if (vp8x && (vp8x.flags & WEBP_FLAG_ICCP) && !hasIccp) return false;
      imageInfo = inspectVp8(chunk.data);
      if (!imageInfo) return false;
      hasVp8 = true;
      // ALPH, if present, must precede VP8; ordering was checked when it was read.
    } else if (chunk.type === 'VP8L') {
      if (hasVp8 || hasVp8l || hasAnmf || hasAlpha || animation) return false;
      if (vp8x && (vp8x.flags & WEBP_FLAG_ICCP) && !hasIccp) return false;
      imageInfo = inspectVp8l(chunk.data);
      if (!imageInfo) return false;
      hasVp8l = true;
      hasActualAlpha ||= imageInfo.hasAlpha;
    } else if (chunk.type === 'EXIF') {
      if (!vp8x || hasExif) return false;
      hasExif = true;
    } else if (chunk.type === 'XMP ') {
      if (!vp8x || hasXmp) return false;
      hasXmp = true;
    }
  }

  if (!vp8x) {
    if (hasAnmf || hasAlpha || hasIccp || hasExif || hasXmp || hasAnim) return false;
    return (hasVp8 !== hasVp8l) && Boolean(imageInfo);
  }

  if (hasIccp !== Boolean(vp8x.flags & WEBP_FLAG_ICCP)) return false;
  if (hasExif !== Boolean(vp8x.flags & WEBP_FLAG_EXIF)) return false;
  if (hasXmp !== Boolean(vp8x.flags & WEBP_FLAG_XMP)) return false;
  if (hasActualAlpha && !(vp8x.flags & WEBP_FLAG_ALPHA)) return false;

  if (animation) {
    if (!hasAnim || !hasAnmf || hasVp8 || hasVp8l || hasAlpha || imageInfo) return false;
    return true;
  }

  if (hasAnim || hasAnmf || !(hasVp8 !== hasVp8l) || !imageInfo) return false;
  if (imageInfo.width !== vp8x.width || imageInfo.height !== vp8x.height) return false;
  if (hasAlpha && !(vp8x.flags & WEBP_FLAG_ALPHA)) return false; // explicitly checked above
  return true;
}

function detectImageFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
  if (startsWith(buffer, PNG_SIGNATURE)) return FORMATS.find(format => format.name === 'png') || null;
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return FORMATS.find(format => format.name === 'jpeg') || null;
  if (startsWith(buffer, GIF87A_SIGNATURE) || startsWith(buffer, GIF89A_SIGNATURE)) return FORMATS.find(format => format.name === 'gif') || null;
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return FORMATS.find(format => format.name === 'webp') || null;
  return null;
}

function validateImageBuffer(buffer, file = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw invalidUploadError();

  const format = detectImageFormat(buffer);
  if (!format || !format.validate(buffer)) throw invalidUploadError();

  const claimedMime = typeof file.mimetype === 'string' ? file.mimetype.trim().toLowerCase() : '';
  if (claimedMime && claimedMime !== format.mime) throw invalidUploadError();

  const originalname = typeof file.originalname === 'string' ? file.originalname : '';
  const originalExtension = path.extname(originalname).toLowerCase();
  if (originalExtension && !format.originalExtensions.includes(originalExtension)) throw invalidUploadError();

  return { name: format.name, mime: format.mime, extension: format.extension };
}

async function removeUploadedFile(req) {
  const file = req?.file;
  if (!file || !file.filename || !file.path) return;
  if (!/^[a-f0-9]{32}\.(?:jpg|png|gif|webp)$/.test(file.filename)) return;
  if (path.basename(file.path) !== file.filename) return;
  await fsp.rm(file.path, { force: true }).catch(() => {});
}

async function writeValidatedImage(buffer, extension, uploadsDirectory) {
  await fsp.mkdir(uploadsDirectory, { recursive: true });

  for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt += 1) {
    const filename = `${crypto.randomBytes(16).toString('hex')}${extension}`;
    const destination = path.join(uploadsDirectory, filename);
    try {
      await fsp.writeFile(destination, buffer, { flag: 'wx', mode: 0o644 });
      return { filename, destination };
    } catch (error) {
      if (error && error.code === 'EEXIST') continue;
      // If output was partially created before a write failed, remove it.
      await fsp.rm(destination, { force: true }).catch(() => {});
      throw error;
    }
  }
  throw new Error('Unable to allocate an upload filename.');
}

function secureImageUpload(fieldName, options = {}) {
  const uploadsDirectory = path.resolve(options.uploadsDirectory || path.join(__dirname, '..', 'uploads'));
  const maxFileSize = Number.isSafeInteger(options.maxFileSize) && options.maxFileSize > 0 ? options.maxFileSize : MAX_FILE_SIZE;

  const memoryUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: maxFileSize,
      files: 1,
      fields: 32,
      parts: 34,
      fieldSize: 32 * 1024,
      fieldNameSize: 128,
      headerPairs: 50
    },
    fileFilter(req, file, callback) {
      const claimedMime = typeof file.mimetype === 'string' ? file.mimetype.trim().toLowerCase() : '';
      if (claimedMime && !ALLOWED_CLAIMED_MIMES.has(claimedMime)) return callback(invalidUploadError());
      return callback(null, true);
    }
  });

  const single = memoryUpload.single(fieldName);

  return function secureImageUploadMiddleware(req, res, next) {
    single(req, res, async multerError => {
      if (multerError) {
        if (req.file) req.file = undefined;
        return next(multerError);
      }
      if (!req.file) return next();

      let output = null;
      try {
        const validation = validateImageBuffer(req.file.buffer, req.file);
        output = await writeValidatedImage(req.file.buffer, validation.extension, uploadsDirectory);

        req.file.filename = output.filename;
        req.file.path = output.destination;
        req.file.mimetype = validation.mime;
        req.file.detectedMime = validation.mime;
        req.file.detectedExtension = validation.extension;
        // Claimed/original metadata is not needed after validation.
        req.file.originalname = output.filename;
        req.file.buffer = undefined;
        output = null; // disk output is intentionally retained for controller persistence
        return next();
      } catch {
        if (output && output.destination) await fsp.rm(output.destination, { force: true }).catch(() => {});
        req.file = undefined;
        // Never expose validation details, filesystem paths, or internal errors.
        return next(invalidUploadError());
      }
    });
  };
}

function safeUploadsStatic(uploadsDirectory) {
  const root = path.resolve(uploadsDirectory);

  return function serveSafeUpload(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();

    let decodedPath;
    try { decodedPath = decodeURIComponent((req.url || '').split('?')[0].split('#')[0]); }
    catch { return res.status(404).end(); }

    const requestedPath = decodedPath.replace(/^\/+/, '');
    const contentType = UPLOAD_CONTENT_TYPES[path.extname(requestedPath).toLowerCase()];

    if (
      !requestedPath ||
      requestedPath.includes('\0') ||
      requestedPath.includes('\\') ||
      requestedPath.includes('/') ||
      !GENERATED_FILENAME_PATTERN.test(requestedPath) ||
      !contentType
    ) {
      return res.status(404).end();
    }

    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline');

    return res.sendFile(requestedPath, { root, dotfiles: 'deny' }, error => {
      if (error && !res.headersSent) return res.status(404).end();
      if (error) return next(error);
      return undefined;
    });
  };
}

module.exports = {
  INVALID_UPLOAD_MESSAGE,
  FORMATS,
  MAX_FILE_SIZE,
  UPLOAD_CONTENT_TYPES,
  GENERATED_IMAGE_CONTENT_TYPES,
  detectImageFormat,
  validateImageBuffer,
  writeValidatedImage,
  removeUploadedFile,
  secureImageUpload,
  safeUploadsStatic
};
