"""Prepara el PE-AROME (25 membres) de Catalunya per a pe-arome.html.

Busca la passada més nova que estigui sencera; si encara no la tenim, baixa les variables del grup demanat per a cada
membre i en desa un fitxer petit per variable. La clau de Météo-France es llegeix de PE_AROME_CLAU i no s'escriu enlloc.
Ús: python prepara.py CARPETA [pluja | temperatura | llamps | boira | ratxes]
    python prepara.py CARPETA passada   (només diu quina passada ja té totes les variables)
Amb PASSADA=AAAAMMDDHH es baixa aquella: així tots els grups són de la mateixa.
"""
import concurrent.futures, datetime as dt, gzip, http.client, json, os, random, re, sys, threading, time, urllib.parse
from pathlib import Path
import eccodes, numpy as np

HOST = 'public-api.meteofrance.fr'
BASE = '/public/pearome/1.0/wcs/MF-NWP-HIGHRES-PEARO%03d-0025-FRANCE-WCS/GetCoverage?'
GROUND, AIR = '__GROUND_OR_WATER_SURFACE___{}', '__SPECIFIC_HEIGHT_LEVEL_ABOVE_GROUND___{}'
# De cada grup, els camps: nom, alçada, hores que resumeix cadascun i terminis que se'n demanen.
MEMBERS, STEPS, HOURS = 25, list(range(3, 52, 3)), list(range(1, 52))
GROUPS = {
    'pluja': {'p1h': ('TOTAL_PRECIPITATION' + GROUND + '_PT1H', None, 1, HOURS), 'neu': ('TOTAL_SNOW_PRECIPITATION' + GROUND + '_PT3H', None, 3, STEPS)},
    'temperatura': {'t2m': ('TEMPERATURE' + AIR, 2, 0, STEPS)},
    'llamps': {'llamps': ('LIGHTNING_DENSITY_CUMULATED' + GROUND + '_PT3H', None, 3, STEPS)},
    'boira': {'vis': ('MINIMUM_VISIBILITY_NON_PRECIPITATING_HYDROMETEORS' + GROUND, None, 1, STEPS)},
    'ratxes': {'u': ('U_COMPONENT_OF_WIND_GUST' + AIR, 10, 1, HOURS), 'v': ('V_COMPONENT_OF_WIND_GUST' + AIR, 10, 1, HOURS)},
}
# Valors impossibles: si en surt cap, no es publica res.
RANGE = {'p1h': (-.1, 400), 'neu': (-.1, 600), 't2m': (200, 330), 'llamps': (-.1, 1e5), 'vis': (0, 1e5), 'u': (-120, 120), 'v': (-120, 120)}
SOUTH, NORTH, WEST, EAST, STEP = 40.3, 43.1, 0.0, 3.5, 0.025
NY, NX = 113, 141
KEY = os.environ.get('PE_AROME_CLAU', '').strip()
LIMIT = time.time() + 80 * 60
refused, gate, own = [0], [0], threading.local()



def reopening(text):
    """Quan torna a obrir el servei. Compta les peticions per minut i, quan s'acaben, diu a quina hora n'hi torna a haver."""
    now, found = time.time(), re.search(r'nextAccessTime.*?(\d\d):(\d\d):(\d\d)', text)
    if not found:
        return now + 60 - now % 60
    hours, minutes, seconds = map(int, found.groups())
    left = (hours * 3600 + minutes * 60 + seconds - now) % 86400
    return now + (left if left < 600 else 1)


def visit(path):
    """Una petició. Cada fil manté oberta la seva connexió: obrir-ne una per camp costa uns 3 segons."""
    if not getattr(own, 'line', None):
        own.line = http.client.HTTPSConnection(HOST, timeout=40)
    try:
        own.line.request('GET', path, headers={'apikey': KEY})
        reply = own.line.getresponse()
        return reply.status, reply.read()
    except (OSError, http.client.HTTPException):
        own.line.close()
        own.line = None
        return 0, b''


def ask(member, field, run, hour):
    """Un camp, o None si encara no existeix. Si el servei ens frena, tots els fils esperen fins a l'hora que diu."""
    name, height = field[:2]
    query = [('service', 'WCS'), ('version', '2.0.1'), ('format', 'application/wmo-grib'),
             ('coverageId', name.format(f'{run:%Y-%m-%dT%H.%M.%SZ}')), ('subset', f'time({hour * 3600})'),
             ('subset', f'lat({SOUTH},{NORTH})'), ('subset', f'long({WEST:g},{EAST})')]
    if height:
        query.append(('subset', f'height({height})'))
    path, wait = BASE % member + urllib.parse.urlencode(query), 1.5
    while time.time() < LIMIT:
        if gate[0] > time.time():
            time.sleep(gate[0] - time.time() + random.random())
        status, data = visit(path)
        if data[:4] == b'GRIB':
            return data
        if status in (400, 404):
            return None
        if status in (401, 403):
            sys.exit(f'Météo-France no accepta la clau ({status}).')
        if status == 429:
            refused[0] += 1
            gate[0] = max(gate[0], reopening(data.decode('utf8', 'replace')))
            continue
        time.sleep(wait)
        wait = min(wait + .5, 8)
    raise TimeoutError('Météo-France no ha respost a temps')


def values_of(data, run, hour, member, span, limits):
    """Els valors, de sud a nord. Comprova que és el camp demanat."""
    grib = eccodes.codes_new_from_message(data)
    try:
        get = lambda key, kind=None: eccodes.codes_get(grib, key, kind)
        size = get('Ni'), get('Nj')
        first = get('latitudeOfFirstGridPointInDegrees'), get('longitudeOfFirstGridPointInDegrees')
        when = get('dataDate'), get('dataTime'), get('perturbationNumber'), get('stepRange')
        good = (int(f'{run:%Y%m%d}'), int(f'{run:%H%M}'), member, f'{hour - span}-{hour}' if span else str(hour))
        if size != (NX, NY) or abs(first[0] - NORTH) > .001 or abs(first[1] - WEST) > .001 or when != good:
            raise ValueError(f'camp inesperat: {size} {first} {when}, esperava {good}')
        values = eccodes.codes_get_values(grib).reshape(NY, NX)[::-1]
    finally:
        eccodes.codes_release(grib)
    if not np.isfinite(values).all() or values.min() < limits[0] or values.max() > limits[1]:
        raise ValueError(f'valors impossibles: {values.min()} – {values.max()}')
    return values


def newest(fields):
    """L'última passada que ja té l'últim termini del primer i de l'últim membre."""
    now = dt.datetime.now(dt.timezone.utc).replace(minute=0, second=0, microsecond=0)
    for back in range(0, 30):
        run = now - dt.timedelta(hours=back)
        if run.hour % 6 == 3 and all(ask(m, f, run, f[3][-1]) for m in (0, MEMBERS - 1) for f in fields.values()):
            return run
    sys.exit('No hi ha cap passada sencera.')


def pack_sum(rain):
    """Dècimes de mm. S'arrodoneix l'acumulat, no cada tram: així les sumes no perden res. Primer els octets baixos i després els alts."""
    total = np.rint(np.cumsum(np.maximum(rain, 0), axis=1) * 10).astype(np.int32)
    parts = np.diff(total, axis=1, prepend=0).astype('<u2')
    return gzip.compress((parts & 255).astype('u1').tobytes() + (parts >> 8).astype('u1').tobytes(), 9, mtime=0)


def pack_code(values, scale, offset):
    """Un octet per valor: valor = codi × scale + offset. Primer la mediana dels membres i després què se n'aparta cadascun, que ocupa menys."""
    codes = np.clip(np.rint((values - offset) / scale), 0, 255).astype('u1')
    middle = np.median(codes, axis=0).astype('u1')
    return gzip.compress(middle.tobytes() + (codes - middle).astype('u1').tobytes(), 9, mtime=0)


# Graus de mig en mig, ratxes de 2 en 2 km/h, visibilitat de 100 en 100 m (per sobre de 6 km tant és) i llamps per dècimes.
CODES = {'t2m': (.5, -60), 'ratxa': (2, 0), 'vis': (100, 0), 'llamps': (.1, 0)}


def finish(raw):
    """De les variables baixades a les que es publiquen: totes en trams de 3 hores i, a més, la pluja de cada hora."""
    if 'p1h' in raw:
        # Es resta de l'acumulat arrodonit, com fa pack_sum: així la suma de les hores i la de 3 hores donen el mateix.
        total = np.rint(np.cumsum(np.maximum(raw['p1h'], 0), axis=1) * 10)[:, 2::3]
        return {**raw, 'pcp': np.diff(total, axis=1, prepend=0) / 10}
    if 'u' in raw:
        speed = np.hypot(raw['u'], raw['v']) * 3.6
        return {'ratxa': speed.reshape(MEMBERS, len(STEPS), 3, NY, NX).max(2)}
    if 't2m' in raw:
        return {'t2m': raw['t2m'] - 273.15}
    if 'llamps' in raw:
        # El model dona valors ínfims (0,00003) fins i tot sense pluja: no són llamps. Compta a partir d'1 per cada 100 km² en 3 hores.
        # El que hi arriba es desa com a 0,1 o més, perquè no quedi en zero en arrodonir.
        return {'llamps': np.where(raw['llamps'] >= .01, np.maximum(raw['llamps'], .1), 0)}
    if 'vis' in raw:
        return {'vis': np.minimum(raw['vis'], 6000)}
    return raw


def main():
    if not KEY:
        sys.exit('Falta la clau PE_AROME_CLAU.')
    out, group = Path(sys.argv[1]), sys.argv[2] if len(sys.argv) > 2 else 'pluja'
    if group == 'passada':
        return print(f'{newest({name: field for fields in GROUPS.values() for name, field in fields.items()}):%Y%m%d%H}')
    wanted = GROUPS[group]
    out.mkdir(parents=True, exist_ok=True)
    index = out / 'ultima.json'
    before = json.loads(index.read_text()) if index.exists() else {}
    had = before.get('files', {})
    asked, start = os.environ.get('PASSADA'), time.time()
    run = dt.datetime.strptime(asked, '%Y%m%d%H').replace(tzinfo=dt.timezone.utc) if asked else newest(wanted)
    stamp, sample = f'{run:%Y%m%d%H}', {'ratxes': 'ratxa', 'boira': 'vis', 'pluja': 'p1h', 'temperatura': 't2m'}.get(group, group)
    if had.get(sample, '').startswith(stamp):
        return print(f'{group} {stamp}: ja la tenim.')
    raw = {name: np.zeros((MEMBERS, len(field[3]), NY, NX), 'f4') for name, field in wanted.items()}

    def fetch(job):
        name, member, at = job
        hour = wanted[name][3][at]
        data = ask(member, wanted[name], run, hour)
        if data is None:
            raise LookupError(f'falta {job}')
        raw[name][member, at] = values_of(data, run, hour, member, wanted[name][2], RANGE[name])

    jobs = [(name, member, at) for name, field in wanted.items() for at in range(len(field[3])) for member in range(MEMBERS)]
    with concurrent.futures.ThreadPoolExecutor(12) as pool:
        waiting = [pool.submit(fetch, job) for job in jobs]
        try:
            for count, one in enumerate(concurrent.futures.as_completed(waiting), 1):
                one.result()
                if count % 200 == 0:
                    print(f'{count} de {len(jobs)} camps, {time.time() - start:.0f} s, {refused[0]} repetits', flush=True)
        except BaseException:
            pool.shutdown(cancel_futures=True)
            raise
    files = {}
    for name, values in finish(raw).items():
        files[name] = f'{stamp}-{name}.bin.gz'
        (out / files[name]).write_bytes(pack_code(values, *CODES[name]) if name in CODES else pack_sum(values))
        print(name, f'{float(values.min()):.1f} – {float(values.max()):.1f}, {(out / files[name]).stat().st_size / 1e6:.2f} MB')
    # L'índex s'escriu l'últim. «run» és la passada de la pluja; les altres variables poden anar una passada endarrerides
    # mentre es baixen, i per això cada fitxer porta la seva al nom. Es guarden els d'abans, per si algú els està mirant.
    about = {'run': stamp if group == 'pluja' else before.get('run', stamp), 'prepared': f'{dt.datetime.now(dt.timezone.utc):%Y-%m-%dT%H:%MZ}',
             'members': MEMBERS, 'steps': STEPS, 'hourly': ['p1h'], 'ny': NY, 'nx': NX, 'south': SOUTH, 'west': WEST, 'step': STEP,
             'files': {**had, **files}, 'codes': CODES, 'old': {**before.get('old', {}), **{name: had[name] for name in files if name in had}}}
    index.write_text(json.dumps(about))
    keep = {*about['files'].values(), *about['old'].values()}
    for old in out.glob('*.bin.gz'):
        if old.name not in keep:
            old.unlink()
    print(f'{group} {stamp}: {len(jobs)} camps en {time.time() - start:.0f} s ({refused[0]} repetits)')


if __name__ == '__main__':
    main()
