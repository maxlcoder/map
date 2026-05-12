#!/bin/bash
set -euo pipefail

OSM_FILE=/data/zhejiang-latest.osm.pbf

log() {
  echo ">>> $1"
}

log "Download OSM if not exists"
if [ ! -f "$OSM_FILE" ]; then
  log "Downloading Zhejiang OSM..."
  wget -O "$OSM_FILE" \
    https://download.geofabrik.de/asia/china/zhejiang-latest.osm.pbf
fi

log "Waiting PostGIS TCP 5432..."
until (echo >/dev/tcp/postgis/5432) >/dev/null 2>&1; do
  sleep 2
done

if command -v psql >/dev/null 2>&1; then
  log "Waiting PostGIS query ready..."
  until PGPASSWORD=postgres psql -h postgis -U postgres -d gis -c 'SELECT 1' >/dev/null 2>&1; do
    sleep 2
  done
fi

log "Running osm2pgsql import..."
PGPASSWORD=postgres osm2pgsql \
  -d gis \
  -H postgis \
  -U postgres \
  --create \
  --slim \
  --hstore \
  "$OSM_FILE"

log "Import finished"
