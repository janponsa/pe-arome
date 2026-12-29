// Lector dels GRIB2 oberts de Météo-France: troba on comença cada camp dins d'un fitxer gros i en descomprimeix un de sol.
const usual = null;

// Capçaleres d'un missatge: variable, nivell, hores i com va comprimit.
function describe(bytes) {
    const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length), info = { size: Number(b.readBigUInt64BE(8)) }, discipline = b[6];
    for (let at = 16; at + 5 < b.length;) {
        const size = b.readUInt32BE(at), section = b[at + 4];
        if (section === 1) info.run = Date.UTC(b.readUInt16BE(at + 12), b[at + 14] - 1, b[at + 15], b[at + 16]);
        if (section === 3) Object.assign(info, { columns: b.readUInt32BE(at + 30), rows: b.readUInt32BE(at + 34), north: b.readInt32BE(at + 46) / 1e6, west: b.readInt32BE(at + 50) / 1e6, scan: b[at + 71] });
        if (section === 4) {
            const template = b.readUInt16BE(at + 7), signed = b[at + 23];
            info.what = [discipline, b[at + 9], b[at + 10]].join('.');
            info.level = b[at + 22] + ':' + b.readUInt32BE(at + 24) / 10 ** (signed > 127 ? 0 : signed);
            info.hour = b.readUInt32BE(at + 18);
            info.unit = b[at + 17];
            // Camps d'un interval: hora on acaba, durada i si és suma, màxim o mínim.
            if (template === 8) {
                info.end = Date.UTC(b.readUInt16BE(at + 34), b[at + 36] - 1, b[at + 37], b[at + 38], b[at + 39]);
                info.how = b[at + 46];
                info.span = b.readUInt32BE(at + 49);
                info.spanUnit = b[at + 48];
            }
        }
        if (section === 5) {
            const sign = value => value > 32767 ? 32768 - value : value;
            Object.assign(info, { count: b.readUInt32BE(at + 5), packing: b.readUInt16BE(at + 9), base: b.readFloatBE(at + 11), binary: sign(b.readUInt16BE(at + 15)), decimal: sign(b.readUInt16BE(at + 17)), bits: b[at + 19] });
            if (info.packing === 3) Object.assign(info, { gaps: b[at + 22], groups: b.readUInt32BE(at + 31), widthBase: b[at + 35], widthBits: b[at + 36], sizeBase: b.readUInt32BE(at + 37), sizeStep: b[at + 41], sizeLast: b.readUInt32BE(at + 42), sizeBits: b[at + 46], order: b[at + 47], extra: b[at + 48] });
            if (info.packing === 42) Object.assign(info, { flags: b[at + 21], block: b[at + 22], interval: b.readUInt16BE(at + 23) });
        }
        if (section === 6) Object.assign(info, { bitmap: b[at + 5], holes: at + 6 });
        if (section === 7) { info.data = at + 5; break; }
        at += size;
    }
    return info;
}

// Compressió CCSDS 121.0-B (la de «libaec»), amb les mostres sense signe.
function unpack(data, count, { bits, flags, block, interval }) {
    const out = new Uint32Array(count), wide = bits > 16 ? 5 : bits > 8 ? 4 : 3, raw = 2 ** wide - 1, top = 2 ** bits - 1, middle = 2 ** (bits - 1), ahead = flags & 8;
    let at = 0, hold = 0, left = 0;
    const read = amount => {
        while (left < amount) { hold = (hold << 8 | data[at++]) >>> 0; left += 8; }
        left -= amount;
        const value = hold >>> left & (1 << amount) - 1;
        hold &= (1 << left) - 1;
        return value;
    };
    const run = () => {
        let zeros = 0;
        while (!hold) { zeros += left; if (at > data.length) throw new Error('GRIB tallat'); hold = data[at++]; left = 8; }
        const lead = Math.clz32(hold) - 32 + left;
        left -= lead + 1;
        hold &= (1 << left) - 1;
        return zeros + lead;
    };
    const lows = new Uint32Array(block);
    for (let start = 0; start < count; start += block * interval) {
        for (let index = 0; index < interval && start + index * block < count;) {
            const from = start + index * block, kind = read(wide), extension = kind === 0 && read(1), first = ahead && !index ? 1 : 0;
            if (first && kind !== raw) out[from] = read(bits);
            if (kind === raw) { for (let i = 0; i < block; i++) { const value = read(bits); if (from + i < count) out[from + i] = value; } index++; }
            else if (kind) {
                const low = kind - 1;
                for (let i = first; i < block; i++) lows[i] = run();
                for (let i = first; i < block; i++) { const value = low ? lows[i] * 2 ** low + read(low) : lows[i]; if (from + i < count) out[from + i] = value; }
                index++;
            } else if (extension) {
                for (let i = first; i < block; i++) {
                    const code = run(), sum = Math.floor((Math.sqrt(8 * code + 1) - 1) / 2), second = code - sum * (sum + 1) / 2;
                    if (!(i & 1)) { if (from + i < count) out[from + i] = sum - second; i++; }
                    if (from + i < count) out[from + i] = second;
                }
                index++;
            } else {
                // Blocs sense cap canvi: ja són zeros.
                let blocks = run() + 1;
                if (blocks === 5) blocks = Math.min(interval - index, 64 - index % 64); else if (blocks > 5) blocks--;
                index += blocks;
            }
        }
        if (ahead) for (let i = start + 1, end = Math.min(count, start + block * interval), last = out[start]; i < end; i++) {
            const step = out[i], mask = last >= middle ? top : 0;
            last = Math.ceil(step / 2) <= (mask ^ last) ? last + (step & 1 ? -(step + 1) / 2 : step / 2) : mask ^ step;
            out[i] = last;
        }
        if (flags & 32) { left -= left % 8; hold &= (1 << left) - 1; }
    }
    return out;
}

// Compressió «complexa» amb diferències (la dels GFS): grups de punts, cada un amb la seva base i la seva amplada en bits.
function unpackGroups(data, { count, bits, groups, widthBase, widthBits, sizeBase, sizeStep, sizeLast, sizeBits, order, extra, gaps }) {
    // La pluja del WRF italià ve amb els mateixos grups però sense diferències.
    if (gaps || ![0, 1, 2].includes(order) || !order !== !extra || bits > 24) throw new Error('GRIB no previst');
    const out = new Int32Array(count);
    let at = 0;
    const signed = () => { let value = data[at++], sign = value & 128; value &= 127; for (let i = 1; i < extra; i++) value = value * 256 + data[at++]; return sign ? -value : value; };
    const starts = Array.from({ length: order }, signed), least = order ? signed() : 0;
    // Cada llista comença en un byte sencer.
    const next = amount => {
        const list = new Uint32Array(groups);
        for (let i = 0, hold = 0, left = 0; i < groups; i++) {
            while (left < amount) { hold = hold << 8 | data[at++]; left += 8; }
            left -= amount;
            list[i] = hold >>> left & (1 << amount) - 1;
        }
        return list;
    };
    const bases = next(bits), widths = next(widthBits), sizes = next(sizeBits);
    for (let group = 0, i = 0, hold = 0, left = 0; group < groups; group++) {
        const base = bases[group], width = widths[group] + widthBase, end = i + (group === groups - 1 ? sizeLast : sizes[group] * sizeStep + sizeBase), mask = (1 << width) - 1;
        if (width > 24) throw new Error('GRIB no previst');
        if (!width) { if (base) out.fill(base, i, end); i = end; continue; }
        while (i < end) {
            while (left < width) { hold = hold << 8 | data[at++]; left += 8; }
            left -= width;
            out[i++] = base + (hold >>> left & mask);
        }
    }
    if (!order) return out;
    for (let i = 0; i < order; i++) out[i] = starts[i];
    if (order === 1) for (let i = 1; i < count; i++) out[i] += least + out[i - 1];
    else for (let i = 2, before = out[0], last = out[1]; i < count; i++) { const value = out[i] + least + 2 * last - before; before = last; out[i] = last = value; }
    return out;
}

// Un missatge tal com ve, amb els valors encara sense convertir: qui només en vol un tros s'estalvia la resta.
function decode(bytes) {
    const info = describe(bytes), data = bytes.subarray(info.data);
    let where = i => i;
    if (info.bitmap === 0) {
        // Només hi ha els punts que tenen un 1 al mapa de buits: es compten de vuit en vuit per trobar-ne qualsevol de seguida.
        const holes = bytes.subarray(info.holes, info.holes + Math.ceil(info.rows * info.columns / 8)), before = new Uint32Array(holes.length);
        const ones = Uint8Array.from({ length: 256 }, (_, value) => value.toString(2).replaceAll('0', '').length);
        for (let i = 1; i < holes.length; i++) before[i] = before[i - 1] + ones[holes[i - 1]];
        where = i => { const byte = holes[i >> 3], bit = i & 7; return byte >> 7 - bit & 1 ? before[i >> 3] + ones[byte >> 8 - bit] : -1; };
    } else if (info.bitmap !== 255) throw new Error('GRIB no previst');
    if (info.packing === 42) return { info, where, whole: unpack(data, info.count, info) };
    if (info.packing === 3) return { info, where, whole: unpackGroups(data, info) };
    throw new Error('GRIB no previst: ' + info.packing);
}

// Un camp sencer, amb les files de nord a sud com al fitxer.
async function readMessage(url, [from, size]) {
    const { bytes } = await usual(url, `bytes=${from}-${from + size - 1}`), info = describe(bytes);
    if (info.packing !== 42 || ![0, 255].includes(info.bitmap)) throw new Error('GRIB no previst: ' + info.packing);
    const whole = unpack(bytes.subarray(info.data), info.count, info), step = 2 ** info.binary, shift = 10 ** info.decimal;
    const value = i => (info.base + whole[i] * step) / shift;
    if (info.bitmap === 255) return { info, values: Float32Array.from(whole, (_, i) => value(i)) };
    // Amb mapa de buits, només hi ha els punts que tenen un 1.
    const values = new Float32Array(info.rows * info.columns);
    for (let i = 0, next = 0; i < values.length; i++) values[i] = bytes[info.holes + (i >> 3)] >> 7 - (i & 7) & 1 ? value(next++) : NaN;
    return { info, values };
}

const isStart = (bytes, i) => bytes[i] === 71 && bytes[i + 1] === 82 && bytes[i + 2] === 73 && bytes[i + 3] === 66 && bytes[i + 7] === 2 && !bytes[i + 8] && !bytes[i + 9];
// Índex d'un fitxer. No n'hi ha cap de publicat: es salta de capçalera en capçalera, des d'uns quants llocs alhora.
// «pause» ({ until, left, found }) permet aturar-se a una hora i continuar un altre dia on era: «left» són els trams que falten.
async function indexOf(url, walkers = 6, request = usual, pause = {}) {
    const head = 512, first = await request(url, `bytes=0-${head - 1}`), total = first.size, found = new Map(pause.found);
    const starts = pause.left ? [] : await Promise.all(Array.from({ length: walkers }, async (_, i) => {
        if (!i) return 0;
        for (let from = Math.floor(total * i / walkers), end = Math.floor(total * (i + 1) / walkers); from < end; from += 524288 - 16) {
            const { bytes } = await request(url, `bytes=${from}-${Math.min(total, from + 524288) - 1}`);
            for (let k = 0; k < bytes.length - 16; k++) if (isStart(bytes, k)) return from + k;
        }
        return total;
    }));
    const parts = pause.left ?? starts.map((start, i) => [start, starts.slice(i + 1).find(next => next > start) ?? total]);
    pause.left = [];
    await Promise.all(parts.map(async ([start, end]) => {
        for (let at = start; at < end;) {
            if (Date.now() > pause.until) { pause.left.push([at, end]); return; }
            const bytes = at ? (await request(url, `bytes=${at}-${Math.min(total, at + head) - 1}`)).bytes : first.bytes;
            if (!isStart(bytes, 0)) throw new Error('GRIB desquadrat');
            const info = describe(bytes);
            found.set(at, info);
            at += info.size;
        }
    }));
    return [...found].sort((a, b) => a[0] - b[0]).map(([at, info]) => ({ at, ...info }));
}

module.exports = { describe, unpack, decode, readMessage, indexOf };
