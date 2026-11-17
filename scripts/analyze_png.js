const fs = require('fs');
const zlib = require('zlib');

function analyzePng(filePath) {
  const buf = fs.readFileSync(filePath);
  let pos = 8;
  let idatChunks = [];
  let width = 0, height = 0;

  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    if (type === 'IHDR') {
      width = buf.readUInt32BE(pos + 8);
      height = buf.readUInt32BE(pos + 12);
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(pos + 8, pos + 8 + len));
    }
    pos += 12 + len;
  }

  const compressed = Buffer.concat(idatChunks);
  const decompressed = zlib.inflateSync(compressed);

  // Each scanline: 1 filter byte + width * 4 (RGBA)
  const bytesPerPixel = 4;
  const scanlineLength = 1 + width * bytesPerPixel;
  
  // Sample 5 regions: Top (y=200), Center-Top (y=600), Center (y=1200), Lower (y=1800), Bottom (y=2200)
  function getPixel(x, y) {
    const lineOffset = y * scanlineLength;
    const pxOffset = lineOffset + 1 + x * bytesPerPixel;
    return {
      r: decompressed[pxOffset],
      g: decompressed[pxOffset + 1],
      b: decompressed[pxOffset + 2]
    };
  }

  console.log(`\n=== File: ${filePath} (${width}x${height}) ===`);
  [200, 500, 1000, 1500, 2000, 2200].forEach(y => {
    const pCenter = getPixel(540, y);
    const pLeft = getPixel(100, y);
    console.log(`y=${y}: center=rgb(${pCenter.r},${pCenter.g},${pCenter.b}) left=rgb(${pLeft.r},${pLeft.g},${pLeft.b})`);
  });
}

analyzePng('artifacts/two-emulator-review/01_host_home.png');
analyzePng('artifacts/two-emulator-review/02_host_setup_name.png');
analyzePng('artifacts/two-emulator-review/03_host_destination.png');
analyzePng('artifacts/two-emulator-review/04_host_waiting.png');
