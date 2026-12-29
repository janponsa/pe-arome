// Prepara els mapes d'ensembles (EPS de l'ECMWF i GEFS de la NOAA): baixa cada membre, en retalla Europa i en desa un fitxer petit per variable i dia.
// Ús: node prepara.mjs CARPETA eps|gefs VARIABLE [PASSADA AAAAMMDDHH] [DIES, p. ex. 4,5,6]
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
const { decode } = createRequire(import.meta.url)(existsSync(fileURLToPath(new URL('./grib.js', import.meta.url))) ? './grib.js' : '../../lib/grib.js');

// Dues graelles, de sud a nord i d'oest a est: una de fina per al temps a terra i una d'ampla per a la situació general.
const FINE = { west: -11, south: 35, step: 0.25, nx: 89, ny: 49 }, WIDE = { west: -40, south: 28, step: 1, nx: 71, ny: 39 };
// Un octet per valor: valor = octet × escala + inici; si és «root», valor = (octet / 16)².
export const VARS = {
  pcp: { grid: FINE, root: true }, neu: { grid: FINE, root: true }, ratxa: { grid: FINE, scale: 1, offset: 0 },
  tmax: { grid: FINE, scale: 0.5, offset: -60 }, tmin: { grid: FINE, scale: 0.5, offset: -60 },
  z500: { grid: WIDE, scale: 0.5, offset: 470 }, pressio: { grid: WIDE, scale: 0.5, offset: 935 }, t850: { grid: WIDE, scale: 0.5, offset: -60 },
};
const BASES = ['https://storage.googleapis.com/ecmwf-open-data', 'https://data.ecmwf.int/forecasts', 'https://ecmwf-forecasts.s3.eu-central-1.amazonaws.com'], NOAA = 'https://noaa-gefs-pds.s3.amazonaws.com';
const two = (value, long = 2) => String(value).padStart(long, '0'), wait = ms => new Promise(done => setTimeout(done, ms));

// Baixa un tros d'un fitxer; si una font falla, prova la següent.
async function get(urls, from, size) {
  for (let turn = 0; ; turn++) {
    const url = urls[turn % urls.length];
    try {
      const reply = await fetch(url, { headers: size ? { Range: `bytes=${from}-${from + size - 1}` } : {}, signal: AbortSignal.timeout(45000) });
      if (reply.status !== (size ? 206 : 200)) { await reply.body?.cancel(); throw new Error(`${reply.status} ${url}`); }
      if (!size) return await reply.text();
      const bytes = new Uint8Array(await reply.arrayBuffer());
      if (bytes.length !== size) throw new Error('Tros incomplet ' + url);
      return bytes;
    } catch (error) { if (turn >= 11) throw error; await wait(1000 * (turn + 1)); }
  }
}
async function length(url) {
  for (let turn = 0; ; turn++) {
    const reply = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(20000) }).catch(() => null), size = +reply?.headers.get('content-length');
    if (reply?.ok && size) return size;
    if (turn >= 8) throw new Error('No se sap què ocupa ' + url);
    await wait(500 * (turn + 1));
  }
}
async function pool(list, many, work) {
  const left = [...list.entries()], out = [];
  await Promise.all(Array.from({ length: many }, async () => { for (let next; (next = left.shift());) out[next[0]] = await work(next[1]); }));
  return out;
}

// El camp d'un missatge, mirat als punts de la nostra graella (si la del model és més grossa, s'interpola).
function crop(bytes, { west, south, step, nx, ny }) {
  const { info, where, whole } = decode(bytes), times = 2 ** info.binary, over = 10 ** info.decimal, dy = 180 / (info.rows - 1), dx = 360 / info.columns, out = new Float32Array(ny * nx);
  const at = (row, column) => { const i = where(row * info.columns + (column % info.columns + info.columns) % info.columns); return i < 0 ? NaN : (info.base + whole[i] * times) / over; };
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const row = (info.north - south - y * step) / dy, column = (west + x * step - info.west) / dx, r = Math.floor(row + 1e-6), c = Math.floor(column + 1e-6), v = Math.max(0, row - r), u = Math.max(0, column - c);
    out[y * nx + x] = v < 1e-4 && u < 1e-4 ? at(r, c) : (at(r, c) * (1 - u) + at(r, c + 1) * u) * (1 - v) + (at(r + 1, c) * (1 - u) + at(r + 1, c + 1) * u) * v;
  }
  return out;
}

const indexes = new Map(), once = (key, make) => { if (!indexes.has(key)) indexes.set(key, make()); return indexes.get(key); };
const dayOf = run => run.slice(0, 8), hourOf = run => +run.slice(8);
const EPS = {
  members: Array.from({ length: 50 }, (_, i) => i + 1), last: 360,
  urls: (run, step, end) => BASES.map(base => `${base}/${dayOf(run)}/${two(hourOf(run))}z/ifs/0p25/enfo/${dayOf(run)}${two(hourOf(run))}0000-${step}h-enfo-ef.${end}`),
  async fields(run, step, name, grid) {
    const list = await once(`${run}-${step}`, async () => (await get(this.urls(run, step, 'index'))).trim().split('\n').map(line => JSON.parse(line)));
    const [params, level] = name.split('@'), names = params.split('|'), rows = this.members.map(number => list.find(one => one.type === 'pf' && +one.number === number && names.includes(one.param) && (!level || one.levelist === level)));
    if (rows.some(row => !row)) throw new Error(`Falta ${name} a +${step} h`);
    return pool(rows, 10, async row => crop(await get(this.urls(run, step, 'grib2'), row._offset, row._length), grid));
  },
};
const GEFS = {
  members: ['gec00', ...Array.from({ length: 30 }, (_, i) => 'gep' + two(i + 1))], last: 240,
  async fields(run, step, name, grid) {
    const [param, level, coarse] = name.split('@');
    return pool(this.members, 10, async member => {
      const url = `${NOAA}/gefs.${dayOf(run)}/${two(hourOf(run))}/atmos/${coarse ? 'pgrb2ap5' : 'pgrb2sp25'}/${member}.t${two(hourOf(run))}z.${coarse ? 'pgrb2a.0p50' : 'pgrb2s.0p25'}.f${two(step, 3)}`;
      const list = await once(url, async () => (await get([url + '.idx'])).trim().split('\n').map(line => line.split(':'))), i = list.findIndex(one => one[3] === param && one[4] === level);
      if (i < 0) throw new Error(`Falta ${name} a +${step} h`);
      // De l'últim camp, l'índex no diu on s'acaba: és el final del fitxer.
      const end = list[i + 1]?.[1] ?? await length(url);
      return crop(await get([url], +list[i][1], end - list[i][1]), grid);
    });
  },
};
const join = (lists, how) => lists[0].map((_, member) => lists[0][member].map((_, i) => lists.map(list => list[member][i]).reduce(how)));
const change = (list, how) => list.map(field => field.map(how)), sum = (a, b) => a + b, high = (a, b) => Math.max(a, b), low = (a, b) => Math.min(a, b), KELVIN = 273.15;
const all = (steps, ask) => pool(steps, 2, ask);
// Què és cada variable d'un dia (de 0 a 24 h UTC). «from» és quantes hores fa de la passada quan comença el dia.
const RECIPES = {
  eps: (run, from, name, grid) => {
    const ask = (step, what) => EPS.fields(run, step, what, grid);
    const total = async what => { const [end, start] = await Promise.all([ask(from + 24, what), from ? ask(from, what) : null]); return end.map((field, m) => field.map((value, i) => Math.max(0, value - (start?.[m][i] ?? 0)) * 1000)); };
    // Fins a +144 h hi ha un camp cada 3 hores i, després, cada 6. A les passades de les 12 el canvi cau al mig d'un dia.
    const span = step => step > 144 ? 6 : 3, every = hours => hours.map(hour => from + hour).filter(step => step % span(step) === 0);
    return ({
      pcp: () => total('tp'), neu: () => total('sf'),
      // Fins a +90 h l'ECMWF només dona la ratxa de l'última hora de cada tres («10fg»); després, la de totes (la pàgina n'avisa).
      ratxa: async () => change(join(await all(every([3, 6, 9, 12, 15, 18, 21, 24]), step => ask(step, '10fg3|10fg')), high), value => value * 3.6),
      tmax: async () => change(join(await all(every([12, 15, 18]), step => ask(step, 'mx2t' + span(step))), high), value => value - KELVIN),
      tmin: async () => change(join(await all(every([3, 6, 9, 12]), step => ask(step, 'mn2t' + span(step))), low), value => value - KELVIN),
      z500: async () => change(await ask(from + 12, 'gh@500'), value => value / 10), pressio: async () => change(await ask(from + 12, 'msl'), value => value / 100), t850: async () => change(await ask(from + 12, 't@850'), value => value - KELVIN),
    })[name]();
  },
  gefs: (run, from, name, grid) => {
    const ask = (hour, what) => GEFS.fields(run, from + hour, what, grid), rain = 'APCP@surface', quarters = [6, 12, 18, 24];
    return ({
      pcp: async () => join(await all(quarters, hour => ask(hour, rain)), sum),
      // La part de cada 6 hores en què el membre diu que neva.
      neu: async () => join(await all(quarters, async hour => { const [fall, part] = await Promise.all([ask(hour, rain), ask(hour, 'CSNOW@surface')]); return fall.map((field, m) => field.map((value, i) => value * part[m][i])); }), sum),
      ratxa: async () => change(join(await all([3, 6, 9, 12, 15, 18, 21, 24], hour => ask(hour, 'GUST@surface')), high), value => value * 3.6),
      tmax: async () => change(join(await all([12, 18], hour => ask(hour, 'TMAX@2 m above ground')), high), value => value - KELVIN),
      tmin: async () => change(join(await all([6, 12], hour => ask(hour, 'TMIN@2 m above ground')), low), value => value - KELVIN),
      z500: async () => change(await ask(12, 'HGT@500 mb@x'), value => value / 10), pressio: async () => change(await ask(12, 'PRMSL@mean sea level@x'), value => value / 100), t850: async () => change(await ask(12, 'TMP@850 mb@x'), value => value - KELVIN),
    })[name]();
  },
};

// Primer va la mediana de cada punt i després què se n'aparta cada membre: així comprimeix més.
export function pack(fields, { root, scale, offset }) {
  const size = fields[0].length, codes = fields.map(field => Uint8Array.from(field, value => { if (!Number.isFinite(value)) throw new Error('Hi ha valors buits'); return Math.min(255, Math.max(0, Math.round(root ? Math.sqrt(value) * 16 : (value - offset) / scale))); }));
  const out = new Uint8Array(size * (fields.length + 1));
  for (let i = 0; i < size; i++) { const own = codes.map(code => code[i]).sort((a, b) => a - b); out[i] = own[own.length >> 1]; codes.forEach((code, m) => { out[size * (m + 1) + i] = code[i] - out[i]; }); }
  return gzipSync(out, { level: 9 });
}

// L'última passada (00 o 12 UTC) que ja és sencera.
export async function newest(model, now = Date.now()) {
  for (let back = 0; back < 6; back++) {
    const date = new Date(Math.floor(now / 43200000) * 43200000 - back * 43200000), run = date.toISOString().slice(0, 13).replace(/\D/g, '');
    const urls = model === 'eps' ? EPS.urls(run, 360, 'index') : [`${NOAA}/gefs.${dayOf(run)}/${run.slice(8)}/atmos/pgrb2sp25/gep30.t${run.slice(8)}z.pgrb2s.0p25.f240.idx`];
    for (const url of urls) { const reply = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(20000) }).catch(() => null); if (reply?.ok) return run; }
  }
  throw new Error('No hi ha cap passada sencera');
}

async function main([folder, model, name, asked, only]) {
  const run = asked ?? await newest(model), { members, last } = model === 'eps' ? EPS : GEFS, { grid, root, scale, offset } = VARS[name], file = `${folder}/ultima.json`, read = () => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  mkdirSync(folder, { recursive: true });
  if (read()[model]?.[name]?.run === run && !only) { console.log(model, name, run, 'ja hi és'); return; }
  const first = hourOf(run) ? 1 : 0, days = only?.split(',').map(Number) ?? Array.from({ length: Math.floor((last + hourOf(run)) / 24) - first }, (_, i) => i + first), start = Date.UTC(+run.slice(0, 4), +run.slice(4, 6) - 1, +run.slice(6, 8));
  const made = await pool(days, 2, async day => {
    const from = day * 24 - hourOf(run), stamp = new Date(start + day * 86400000).toISOString().slice(0, 10).replaceAll('-', ''), began = Date.now();
    const bytes = pack(await RECIPES[model](run, from, name, grid), VARS[name]);
    writeFileSync(`${folder}/${model}-${name}-${run}-${stamp}.bin.gz`, bytes);
    console.log(model, name, stamp, `${Math.round(bytes.length / 1000)} kB`, `${Math.round((Date.now() - began) / 1000)} s`);
    return stamp;
  });
  // Es torna a llegir per si un altre procés hi ha escrit; es guarda també la passada d'abans.
  const now = read(), before = now[model]?.[name];
  now[model] = { ...now[model], [name]: { run, days: only && before?.run === run ? [...new Set([...before.days, ...made])].sort() : made, members: members.length, grid, ...(root ? { root } : { scale, offset }), ...(before && before.run !== run ? { old: { run: before.run, days: before.days } } : before?.old ? { old: before.old } : {}) } };
  // De cop, perquè cap altre procés no el llegeixi a mig escriure.
  writeFileSync(`${file}.${process.pid}`, JSON.stringify(now)); renameSync(`${file}.${process.pid}`, file);
  const kept = [run, now[model][name].old?.run];
  for (const one of readdirSync(folder)) if (one.startsWith(`${model}-${name}-`) && !kept.includes(one.split('-')[2])) unlinkSync(`${folder}/${one}`);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
