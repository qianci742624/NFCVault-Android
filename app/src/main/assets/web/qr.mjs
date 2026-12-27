// Minimal ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, Versions 1..20)
// 100% offline, zero external dependencies, strict-CSP safe SVG output.

const EC_BLOCKS_L = [
  null,
  [1,19,7],[1,34,10],[1,55,15],[1,80,20],[1,108,26],
  [2,68,18],[2,78,20],[2,97,24],[2,116,30],[2,68,18,2,69,18],
  [4,81,20],[2,92,24,2,93,24],[4,107,26],[3,115,30,1,116,30],[5,87,22,1,88,22],
  [5,98,24,1,99,24],[1,107,28,5,108,28],[5,120,30,1,121,30],[3,113,28,4,114,28],[3,107,28,5,108,28]
];

const ALIGN_POS = [
  null,[],[6,18],[6,22],[6,26],[6,30],[6,34],
  [6,22,38],[6,24,42],[6,26,46],[6,28,50],[6,30,54],[6,32,58],[6,34,62],
  [6,26,46,66],[6,26,48,70],[6,26,50,74],[6,30,54,78],[6,30,56,82],[6,30,58,86],[6,34,62,90]
];

// GF(256) log/exp tables with primitive polynomial 0x11d
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

function gfMul(a, b) {
  return (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];
}

function rsGenerator(deg) {
  let poly = [1];
  for (let i = 0; i < deg; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const res = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    for (let j = 0; j < ecLen - 1; j++) res[j] = res[j + 1] ^ gfMul(gen[j + 1], factor);
    res[ecLen - 1] = gfMul(gen[ecLen], factor);
  }
  return res;
}

function totalDataBytes(ver) {
  const b = EC_BLOCKS_L[ver];
  let sum = b[0] * b[1];
  if (b.length === 6) sum += b[3] * b[4];
  return sum;
}

function chooseVersion(byteLen) {
  for (let v = 1; v <= 20; v++) {
    const countBits = v < 10 ? 8 : 16;
    const capBits = totalDataBytes(v) * 8;
    if (4 + countBits + byteLen * 8 <= capBits) return v;
  }
  throw new Error("数据过长，超出二维码容量");
}

function buildCodewords(bytes, ver) {
  const capBytes = totalDataBytes(ver);
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, ver < 10 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = capBytes * 8;
  const term = Math.min(4, maxBits - bits.length);
  pushBits(0, term);
  while (bits.length % 8 !== 0) bits.push(0);
  const data = new Uint8Array(capBytes);
  let di = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    data[di++] = v;
  }
  let pad = 0xec;
  while (di < capBytes) {
    data[di++] = pad;
    pad = pad === 0xec ? 0x11 : 0xec;
  }

  // Split into blocks & compute RS ECC
  const spec = EC_BLOCKS_L[ver];
  const blocks = [];
  const ecs = [];
  let offset = 0;
  for (let g = 0; g < spec.length; g += 3) {
    const cnt = spec[g], dlen = spec[g + 1], eclen = spec[g + 2];
    for (let k = 0; k < cnt; k++) {
      const blk = data.slice(offset, offset + dlen);
      offset += dlen;
      blocks.push(blk);
      ecs.push(rsRemainder(blk, eclen));
    }
  }

  const out = [];
  const maxD = Math.max(...blocks.map(b => b.length));
  for (let i = 0; i < maxD; i++) {
    for (const blk of blocks) if (i < blk.length) out.push(blk[i]);
  }
  const maxE = Math.max(...ecs.map(e => e.length));
  for (let i = 0; i < maxE; i++) {
    for (const ec of ecs) if (i < ec.length) out.push(ec[i]);
  }
  return out;
}

function makeBaseMatrix(ver) {
  const n = ver * 4 + 17;
  const mat = Array.from({ length: n }, () => new Int8Array(n)); // 0=empty, 1=light, 2=dark
  const func = Array.from({ length: n }, () => new Uint8Array(n));

  const setFunc = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= n || c >= n) return;
    mat[r][c] = dark ? 2 : 1;
    func[r][c] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr, c = c0 + dc;
        if (r < 0 || c < 0 || r >= n || c >= n) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuter && (onBorder || inCore));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const pos = ALIGN_POS[ver];
  for (const r0 of pos) {
    for (const c0 of pos) {
      if ((r0 === 6 && c0 === 6) || (r0 === 6 && c0 === n - 7) || (r0 === n - 7 && c0 === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const d = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(r0 + dr, c0 + dc, d !== 1);
        }
      }
    }
  }

  // Reserve format info & dark module
  for (let i = 0; i <= 8; i++) {
    if (!func[8][i]) setFunc(8, i, false);
    if (!func[i][8]) setFunc(i, 8, false);
  }
  for (let i = n - 8; i < n; i++) {
    if (!func[8][i]) setFunc(8, i, false);
    if (!func[i][8]) setFunc(i, 8, false);
  }
  setFunc(n - 8, 8, true);

  // Version info for ver >= 7
  if (ver >= 7) {
    let rem = ver << 12;
    for (let i = 5; i >= 0; i--) {
      if ((rem >>> (i + 12)) & 1) rem ^= 0x1f25 << i;
    }
    const bits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = Math.floor(i / 3), b = n - 11 + (i % 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }
  return { n, mat, func };
}

function drawFormat(mat, n, mask) {
  // ECC Level L = 01
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if ((rem >>> (i + 10)) & 1) rem ^= 0x537 << i;
  }
  const bits = ((data << 10) | rem) ^ 0x5412;
  for (let i = 0; i <= 5; i++) mat[i][8] = ((bits >>> i) & 1) ? 2 : 1;
  mat[7][8] = ((bits >>> 6) & 1) ? 2 : 1;
  mat[8][8] = ((bits >>> 7) & 1) ? 2 : 1;
  mat[8][7] = ((bits >>> 8) & 1) ? 2 : 1;
  for (let i = 9; i < 15; i++) mat[8][14 - i] = ((bits >>> i) & 1) ? 2 : 1;
  for (let i = 0; i < 8; i++) mat[8][n - 1 - i] = ((bits >>> i) & 1) ? 2 : 1;
  for (let i = 8; i < 15; i++) mat[n - 15 + i][8] = ((bits >>> i) & 1) ? 2 : 1;
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r, c) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2 + (r * c) % 3) === 0,
  (r, c) => (((r * c) % 2 + (r * c) % 3) % 2) === 0,
  (r, c) => (((r + c) % 2 + (r * c) % 3) % 2) === 0
];

function penalty(mat, n) {
  let score = 0;
  // Rule 1: runs >= 5
  for (let r = 0; r < n; r++) {
    let run = 1;
    for (let c = 1; c < n; c++) {
      if (mat[r][c] === mat[r][c - 1]) { run++; if (run === 5) score += 3; else if (run > 5) score++; }
      else run = 1;
    }
  }
  for (let c = 0; c < n; c++) {
    let run = 1;
    for (let r = 1; r < n; r++) {
      if (mat[r][c] === mat[r - 1][c]) { run++; if (run === 5) score += 3; else if (run > 5) score++; }
      else run = 1;
    }
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = mat[r][c];
      if (v === mat[r][c + 1] && v === mat[r + 1][c] && v === mat[r + 1][c + 1]) score += 3;
    }
  }
  // Rule 4: dark ratio
  let dark = 0;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (mat[r][c] === 2) dark++;
  const pct = Math.abs(dark * 100 / (n * n) - 50);
  score += Math.floor(pct / 5) * 10;
  return score;
}

export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(text);
  const ver = chooseVersion(bytes.length);
  const codewords = buildCodewords(bytes, ver);
  const { n, mat: base, func } = makeBaseMatrix(ver);

  // Place data bits in zigzag order
  const dataMat = base.map(row => Int8Array.from(row));
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = (((n - 1 - right) >> 1) & 1) === 0;
    for (let i = 0; i < n; i++) {
      const r = upward ? n - 1 - i : i;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (func[r][c]) continue;
        const dark = bitIdx < totalBits ? ((codewords[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1) === 1 : false;
        dataMat[r][c] = dark ? 2 : 1;
        bitIdx++;
      }
    }
  }

  // Evaluate all 8 masks
  let best = null, bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const cand = dataMat.map(row => Int8Array.from(row));
    const fn = MASKS[m];
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!func[r][c] && fn(r, c)) cand[r][c] = cand[r][c] === 2 ? 1 : 2;
      }
    }
    drawFormat(cand, n, m);
    const sc = penalty(cand, n);
    if (sc < bestScore) { bestScore = sc; best = cand; }
  }
  return { size: n, modules: best.map(row => Array.from(row, v => v === 2)) };
}

export function renderQrSvg(text, quiet = 3) {
  const { size, modules } = encodeQrMatrix(text);
  const dim = size + quiet * 2;
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${dim} ${dim}`);
  svg.setAttribute("class", "qr-svg");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "NFC 卡片分享二维码");

  const bg = document.createElementNS(ns, "rect");
  bg.setAttribute("width", String(dim));
  bg.setAttribute("height", String(dim));
  bg.setAttribute("fill", "#ffffff");
  svg.appendChild(bg);

  let d = "";
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) d += `M${c + quiet},${r + quiet}h1v1h-1z`;
    }
  }
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", "#111318");
  svg.appendChild(path);
  return svg;
}
