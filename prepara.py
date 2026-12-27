"""Prepara el PE-AROME (25 membres) de Catalunya per a pe-arome.html.

Busca la passada més nova que estigui sencera; si encara no la tenim, baixa la precipitació i la neu de cada membre
de 3 en 3 hores i en desa dos fitxers petits. La clau de Météo-France es llegeix de PE_AROME_CLAU i no s'escriu enlloc.
Ús: python prepara.py CARPETA
"""
import concurrent.futures, datetime as dt, gzip, json, os, sys, threading, time, urllib.error, urllib.parse, urllib.request
from pathlib import Path
import eccodes, numpy as np

BASE = 'https://public-api.meteofrance.fr/public/pearome/1.0/wcs/MF-NWP-HIGHRES-PEARO%03d-0025-FRANCE-WCS/GetCoverage?'
VARS = {'pcp': 'TOTAL_PRECIPITATION', 'neu': 'TOTAL_SNOW_PRECIPITATION'}
MEMBERS, STEPS = 25, list(range(3, 52, 3))
SOUTH, NORTH, WEST, EAST, STEP = 40.3, 43.1, 0.0, 3.5, 0.025
NY, NX = 113, 141
KEY = os.environ.get('PE_AROME_CLAU', '').strip()
LIMIT = time.time() + 25 * 60
refused = [0]


def ask(member, name, run, hour):
    """Un camp, o None si encara no existeix. El servei diu que no sovint quan va carregat: es torna a provar."""
    query = [('service', 'WCS'), ('version', '2.0.1'), ('format', 'application/wmo-grib'),
             ('coverageId', f'{name}__GROUND_OR_WATER_SURFACE___{run:%Y-%m-%dT%H.%M.%SZ}_PT3H'), ('subset', f'time({hour * 3600})'),
             ('subset', f'lat({SOUTH},{NORTH})'), ('subset', f'long({WEST:g},{EAST})')]
    request = urllib.request.Request(BASE % member + urllib.parse.urlencode(query), headers={'apikey': KEY})
    wait = 1.5
    while time.time() < LIMIT:
        try:
            with urllib.request.urlopen(request, timeout=40) as reply:
                data = reply.read()
            if data[:4] == b'GRIB':
                return data
        except urllib.error.HTTPError as error:
            if error.code in (400, 404):
                return None
            if error.code in (401, 403):
                sys.exit(f'Météo-France no accepta la clau ({error.code}).')
            refused[0] += 1
        except OSError:
            pass
        time.sleep(wait)
        wait = min(wait + .5, 8)
    raise TimeoutError('Météo-France no ha respost a temps')


def field(data, run, hour, member):
    """Els valors en mm, de sud a nord. Comprova que és el camp demanat."""
    grib = eccodes.codes_new_from_message(data)
    try:
        get = lambda key, kind=None: eccodes.codes_get(grib, key, kind)
        size = get('Ni'), get('Nj')
        first = get('latitudeOfFirstGridPointInDegrees'), get('longitudeOfFirstGridPointInDegrees')
        when = get('dataDate'), get('dataTime'), get('perturbationNumber'), get('stepRange')
        good = (int(f'{run:%Y%m%d}'), int(f'{run:%H%M}'), member, f'{hour - 3}-{hour}')
        if size != (NX, NY) or abs(first[0] - NORTH) > .001 or abs(first[1] - WEST) > .001 or when != good:
            raise ValueError(f'camp inesperat: {size} {first} {when}, esperava {good}')
        values = eccodes.codes_get_values(grib).reshape(NY, NX)[::-1]
    finally:
        eccodes.codes_release(grib)
    if not np.isfinite(values).all() or values.min() < -.1 or values.max() > 600:
        raise ValueError(f'valors impossibles: {values.min()} – {values.max()}')
    return np.maximum(values, 0)


def newest():
    """L'última passada que ja té l'últim termini del primer i de l'últim membre."""
    now = dt.datetime.now(dt.timezone.utc).replace(minute=0, second=0, microsecond=0)
    for back in range(0, 30):
        run = now - dt.timedelta(hours=back)
        if run.hour % 6 == 3 and all(ask(m, n, run, STEPS[-1]) for m in (0, MEMBERS - 1) for n in VARS.values()):
            return run
    sys.exit('No hi ha cap passada sencera.')


def pack(rain):
    """Dècimes de mm. S'arrodoneix l'acumulat, no cada tram: així les sumes no perden res. Primer els octets baixos i després els alts."""
    total = np.rint(np.cumsum(rain, axis=1) * 10).astype(np.int32)
    parts = np.diff(total, axis=1, prepend=0).astype('<u2')
    return gzip.compress((parts & 255).astype('u1').tobytes() + (parts >> 8).astype('u1').tobytes(), 9, mtime=0)


def main():
    if not KEY:
        sys.exit('Falta la clau PE_AROME_CLAU.')
    out = Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
    index = out / 'ultima.json'
    before = json.loads(index.read_text()) if index.exists() else {}
    run, start = newest(), time.time()
    stamp = f'{run:%Y%m%d%H}'
    if before.get('run') == stamp:
        return print(f'{stamp}: ja la tenim.')
    fields = {name: np.zeros((MEMBERS, len(STEPS), NY, NX), 'f4') for name in VARS}

    def fetch(job):
        name, member, at = job
        data = ask(member, VARS[name], run, STEPS[at])
        if data is None:
            raise LookupError(f'falta {job}')
        fields[name][member, at] = field(data, run, STEPS[at], member)

    jobs = [(name, member, at) for name in VARS for at in range(len(STEPS)) for member in range(MEMBERS)]
    with concurrent.futures.ThreadPoolExecutor(8) as pool:
        waiting = [pool.submit(fetch, job) for job in jobs]
        try:
            for count, one in enumerate(concurrent.futures.as_completed(waiting), 1):
                one.result()
                if count % 100 == 0:
                    print(f'{count} de {len(jobs)} camps, {time.time() - start:.0f} s, {refused[0]} repetits', flush=True)
        except BaseException:
            pool.shutdown(cancel_futures=True)
            raise
    files = {}
    for name, values in fields.items():
        files[name] = f'{stamp}-{name}.bin.gz'
        (out / files[name]).write_bytes(pack(values))
    # L'índex s'escriu l'últim. Es guarda la passada d'abans, per si algú l'està mirant.
    index.write_text(json.dumps({'run': stamp, 'prepared': f'{dt.datetime.now(dt.timezone.utc):%Y-%m-%dT%H:%MZ}', 'members': MEMBERS, 'steps': STEPS, 'ny': NY, 'nx': NX, 'south': SOUTH, 'west': WEST, 'step': STEP, 'files': files}))
    keep = {*files.values(), *before.get('files', {}).values()}
    for old in out.glob('*.bin.gz'):
        if old.name not in keep:
            old.unlink()
    print(f'{stamp}: {len(jobs)} camps en {time.time() - start:.0f} s ({refused[0]} repetits), {sum((out / f).stat().st_size for f in files.values()) / 1e6:.2f} MB; màxims', {n: round(float(v.sum(1).max()), 1) for n, v in fields.items()})


if __name__ == '__main__':
    main()
