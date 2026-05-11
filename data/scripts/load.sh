#!/bin/bash
set -e

OSM_FILE=/data/zhejiang-latest.osm.pbf

echo ">>> Download OSM if not exists"

if [ ! -f "$OSM_FILE" ]; then
  echo "Downloading Zhejiang OSM..."
  wget -O "$OSM_FILE" \
    https://download.geofabrik.de/asia/china/zhejiang-latest.osm.pbf
fi

echo ">>> Waiting PostGIS..."

until pg_isready -h postgis -U postgres; do
  sleep 2
done

echo ">>> Running osm2pgsql import..."

osm2pgsql \
  -d gis \
  -H postgis \
  -U postgres \
  -W \
  --create \
  --slim \
  --hstore \
  "$OSM_FILE"

echo ">>> Import finished"