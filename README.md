# Dades del PE-AROME per a Catalunya

Cada quart d'hora (`rellotge.yml`) mira si ja toca que Météo-France hagi tret una passada nova del PE-AROME (25 membres, 2,5 km). Si n'hi ha, en baixa la precipitació i la neu de Catalunya de 3 en 3 hores i les deixa a la branca [`dades`](../../tree/dades), que sempre té només les últimes.

- `resum.json`: el resum per comarques ja calculat (un valor per membre, dia, comarca i variable).
- `ultima.json`: quina és l'última passada, la graella i els fitxers.
- `AAAAMMDDHH-pcp.bin.gz` i `AAAAMMDDHH-neu.bin.gz`: dècimes de mm d'aigua caigudes en cada tram de 3 hores, per membre, termini, latitud (de sud a nord) i longitud. Enters de 16 bits, primer tots els octets baixos i després tots els alts.

Per funcionar cal una clau gratuïta de l'API de Météo-France, desada com a secret `PE_AROME_CLAU`.

Font de les dades: Météo-France, sota [Licence Ouverte 2.0](https://www.etalab.gouv.fr/licence-ouverte-open-licence/). Han estat retallades i arrodonides.
