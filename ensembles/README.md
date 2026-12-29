# Mapes d'ensembles (EPS i GEFS)

`prepara.mjs` baixa els membres de l'EPS (ECMWF, 50) i del GEFS (NOAA, 31), en retalla Europa i en deixa un fitxer petit per variable i dia. La pàgina `mapes-ensembles.html` els baixa i calcula els mapes al navegador.

Ho fa GitHub Actions al repositori públic `janponsa/pe-arome`: `prepara.yml` hi va com a `.github/workflows/ensembles.yml`, i `prepara.mjs` i `grib.js` (còpia de `lib/grib.js` sense la primera dependència), a la carpeta `ensembles/`. El resultat queda a la branca `ensembles`. No cal cap clau.

Provar-ho aquí: `node scripts/ensembles/prepara.mjs CARPETA eps pcp 2026122900 5,6` i després `ENS_DADES=CARPETA node scripts/servidor-local.mjs`.

Fonts: ECMWF, dades obertes (CC BY 4.0); NOAA/NCEP, GEFS (domini públic).
