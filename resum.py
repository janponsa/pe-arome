"""Deixa calculat el Resum per comarques (resum.json): així la pàgina no ha de baixar totes les variables.

De cada dia, comarca i variable, un valor per membre: al que arriba una desena part de la comarca (precipitació, neu i llamps) o la meitat
(ratxa, temperatura i boira). És el mateix que fa js/pearome/resum.js quan aquest fitxer no hi és: si canvia un, ha de canviar l'altre.
Ús: python resum.py CARPETA   (cal comarques.json al costat d'aquest fitxer)
"""
import datetime as dt, gzip, json, math, sys
from pathlib import Path
from zoneinfo import ZoneInfo
import numpy as np

# Variable: fitxer, com es resumeix el dia, part de la comarca i si el que compta és quedar per sota.
WANTED = {'pcp': ('pcp', 'sum', .1, False), 'neu': ('neu', 'sum', .1, False), 'ratxa': ('ratxa', 'max', .5, False), 'tmin': ('t2m', 'min', .5, True),
          'tmax': ('t2m', 'max', .5, False), 'llamps': ('llamps', 'max', .1, False), 'boira': ('vis', 'min', .5, True)}


def read(path, about, name):
    """Els valors d'un fitxer: membre, termini i punt."""
    data = np.frombuffer(gzip.decompress(path.read_bytes()), 'u1')
    members, steps, size = about['members'], len(about['steps']), about['ny'] * about['nx']
    if name in about['codes']:
        scale, offset = about['codes'][name]
        first = steps * size
        return ((data[first:].reshape(members, first) + data[:first]).astype('u1') * float(scale) + offset).reshape(members, steps, size)
    half = members * steps * size
    return ((data[:half] + data[half:].astype('u2') * 256) / 10).reshape(members, steps, size)


def main():
    out = Path(sys.argv[1])
    about, regions = json.loads((out / 'ultima.json').read_text()), json.loads((Path(__file__).parent / 'comarques.json').read_text())
    names = sorted({file for file, *_ in WANTED.values()})
    # La passada més nova que ja té totes les variables.
    sets = about['files'], about.get('old', {})
    runs = [run for run in {file[:10] for files in sets for file in files.values()} if all(any(files.get(name, '').startswith(run) for files in sets) for name in names)]
    if not runs:
        return print('resum: encara no hi ha cap passada amb totes les variables.')
    run, target = max(runs), out / 'resum.json'
    if target.exists() and json.loads(target.read_text())['run'] == run:
        return print(f'resum {run}: ja el tenim.')
    values = {name: read(out / f'{run}-{name}.bin.gz', about, name) for name in names}
    start, days = dt.datetime.strptime(run, '%Y%m%d%H').replace(tzinfo=dt.timezone.utc), []
    # Cada tram de 3 hores va al dia on cau la seva hora del mig, en hora d'aquí.
    for i in range(len(about['steps'])):
        day = (start + dt.timedelta(hours=i * 3 + 1.5)).astimezone(ZoneInfo('Europe/Madrid')).date()
        if days and days[-1][0] == day:
            days[-1][2] = i + 1
        else:
            days.append([day, i, i + 1])
    cells = [np.concatenate([np.arange(a, a + n) for a, n in zip(one['cells'][::2], one['cells'][1::2])]) for one in regions]
    found = {}
    for _, a, b in days:
        found[f'{a}-{b}'] = own = {}
        for name, (file, mode, part, below) in WANTED.items():
            field = getattr(values[file][:, a:b], mode)(axis=1)
            own[name] = []
            for at in cells:
                row, k = np.sort(field[:, at], axis=1), max(0, math.ceil(part * len(at) - 1e-9) - 1)
                own[name].append([int(v) if v == int(v) else round(float(v), 1) for v in row[:, k if below else -1 - k]])
    target.write_text(json.dumps({'run': run, 'members': about['members'], 'steps': about['steps'], 'days': found}, separators=(',', ':')))
    print(f'resum {run}: {target.stat().st_size / 1e3:.0f} kB')


if __name__ == '__main__':
    main()
