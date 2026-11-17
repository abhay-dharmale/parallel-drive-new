const fs = require('fs');
const zlib = require('zlib');

function pngToBmp(pngPath, bmpPath) {
  const buf = fs.readFileSync(pngPath);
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

  const decompressed = zlib.inflateSync(Buffer.concat(idatChunks));
  const bpp = 4; // RGBA
  const stride = width * bpp;
  const rawData = Buffer.alloc(width * height * 4);

  let prevRow = Buffer.alloc(stride);
  let srcPos = 0;

  for (let y = 0; y < height; y++) {
    const filter = decompressed[srcPos++];
    const currentRow = Buffer.alloc(stride);

    for (let x = 0; x < stride; x++) {
      const byte = decompressed[srcPos++];
      const left = x >= bpp ? currentRow[x - bpp] : 0;
      const up = prevRow[x];
      const upLeft = x >= bpp ? prevRow[x - bpp] : 0;

      let val = 0;
      if (filter === 0) val = byte;
      else if (filter === 1) val = (byte + left) & 0xff;
      else if (filter === 2) val = (byte + up) & 0xff;
      else if (filter === 3) val = (byte + Math.floor((left + up) / 2)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        let pr = (pa <= pb && pa <= pc) ? left : (pb <= pc ? up : upLeft);
        val = (byte + pr) & 0xff;
      }
      currentRow[x] = val;
    }

    currentRow.copy(rawData, y * stride);
    prevRow = currentRow;
  }

  console.log(`Decoded ${pngPath}: ${width}x${height}`);
  return { width, height, rawData };
}

module.exports = { pngToBmp };

if (require.main === module) {
  const { width, height, rawData } = pngToBmp('C:/Users/abhay/.gemini/antigravity/brain/c71fb0e7-7a3e-481b-af70-e68dfcd231d2/current_screen.png');
  // Check some pixel colors
  function getPx(x, y) {
    const idx = (y * width + x) * 4;
    return `rgba(${rawData[idx]}, ${rawData[idx+1]}, ${rawData[idx+2]}, ${rawData[idx+3]})`;
  }
  console.log('Top (540, 200):', getPx(540, 200));
  console.log('Mid (540, 1000):', getPx(540, 1000));
  console.log('Button area (540, 1995):', getPx(540, 1995));
  console.log('Bottom area (540, 2250):', getPx(540, 2250));
}
