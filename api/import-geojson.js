import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const {
  DATABASE_URL = "postgres://postgres:postgres@postgis:5432/gis",
  ELASTICSEARCH_URL = "http://elasticsearch:9200",
  POI_INDEX = "poi_v1"
} = process.env;

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function requireArg(args, key) {
  if (!args[key]) throw new Error(`Missing required --${key}`);
  return String(args[key]);
}

function asNumber(value, fallback = null) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

async function es(path, options = {}) {
  const response = await fetch(`${ELASTICSEARCH_URL}${path}`, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers || {})
    }
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Elasticsearch ${response.status} ${path}: ${text}`);
  }
  return response.headers.get("content-type")?.includes("application/json")
    ? response.json()
    : response.text();
}

async function reindexPoi(client) {
  const { default: childProcess } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFile = promisify(childProcess.execFile);
  await execFile(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), "reindex-poi.js")], {
    env: process.env,
    maxBuffer: 1024 * 1024 * 20
  });
}

function normalizePoiProperties(properties = {}) {
  const classValue = properties.class || properties.category || properties.kind || "other";
  const subClass = properties.sub_class || properties.subClass || properties.type || properties.subtype || classValue;
  return {
    sourceFeatureId: properties.id || properties.source_feature_id || properties.sourceFeatureId || properties.uuid || null,
    name: properties.name || properties.title || properties.label || null,
    classValue,
    subClass,
    address: properties.address || properties.addr || null,
    province: properties.province || null,
    city: properties.city || null,
    district: properties.district || null,
    street: properties.street || null,
    phone: properties.phone || properties.tel || null,
    website: properties.website || properties.url || null,
    brand: properties.brand || null,
    openingHours: properties.opening_hours || properties.openingHours || null,
    weight: asNumber(properties.weight, 10),
    popularity: asNumber(properties.popularity, 0),
    manualWeight: asNumber(properties.manual_weight ?? properties.manualWeight, 0),
    confidence: asNumber(properties.confidence, 1)
  };
}

function pointCoordinates(feature) {
  if (feature?.geometry?.type !== "Point") return null;
  const [lon, lat] = feature.geometry.coordinates || [];
  if (!Number.isFinite(Number(lon)) || !Number.isFinite(Number(lat))) return null;
  return [Number(lon), Number(lat)];
}

async function ensureSource(client, sourceId, kind, sourceName) {
  await client.query(
    `INSERT INTO public.geo_data_sources (id, name, kind, provider, priority, enabled, description)
     VALUES ($1, $2, $3, 'external', 80, true, 'Imported by import-geojson.js')
     ON CONFLICT (id) DO UPDATE SET
       name = COALESCE(NULLIF(EXCLUDED.name, ''), public.geo_data_sources.name),
       kind = EXCLUDED.kind,
       updated_at = now()`,
    [sourceId, sourceName || sourceId, kind]
  );
}

async function importPoiFeature(client, batchId, sourceId, feature, index) {
  const coords = pointCoordinates(feature);
  const properties = feature.properties || {};
  await client.query(
    `INSERT INTO public.geo_raw_features
      (batch_id, source_id, source_feature_id, layer, geometry_raw, properties, raw_record, ingest_status, error_message)
     VALUES ($1, $2, $3, 'poi', $4::jsonb, $5::jsonb, $6::jsonb, $7, $8)`,
    [
      batchId,
      sourceId,
      String(properties.id || properties.source_feature_id || properties.uuid || index),
      JSON.stringify(feature.geometry || null),
      JSON.stringify(properties),
      JSON.stringify(feature),
      coords ? "normalized" : "invalid",
      coords ? null : "Only Point geometry with finite lon/lat is supported for poi imports"
    ]
  );
  if (!coords) return false;

  const normalized = normalizePoiProperties(properties);
  if (!normalized.name) return false;

  await client.query(
    `INSERT INTO public.geo_poi_source_features
      (source_id, batch_id, source_feature_id, name, class, sub_class, geom, address,
       province, city, district, street, phone, website, brand, opening_hours,
       weight, popularity, manual_weight, confidence, properties)
     VALUES
      ($1, $2, $3, $4, $5, $6, ST_Transform(ST_SetSRID(ST_MakePoint($7, $8), 4326), 3857), $9,
       $10, $11, $12, $13, $14, $15, $16, $17,
       $18, $19, $20, $21, $22::jsonb)
     ON CONFLICT (source_id, source_feature_id) DO UPDATE SET
       batch_id = EXCLUDED.batch_id,
       name = EXCLUDED.name,
       class = EXCLUDED.class,
       sub_class = EXCLUDED.sub_class,
       geom = EXCLUDED.geom,
       address = EXCLUDED.address,
       province = EXCLUDED.province,
       city = EXCLUDED.city,
       district = EXCLUDED.district,
       street = EXCLUDED.street,
       phone = EXCLUDED.phone,
       website = EXCLUDED.website,
       brand = EXCLUDED.brand,
       opening_hours = EXCLUDED.opening_hours,
       weight = EXCLUDED.weight,
       popularity = EXCLUDED.popularity,
       manual_weight = EXCLUDED.manual_weight,
       confidence = EXCLUDED.confidence,
       properties = EXCLUDED.properties,
       is_deleted = false,
       updated_at = now()`,
    [
      sourceId,
      batchId,
      String(normalized.sourceFeatureId || index),
      normalized.name,
      normalized.classValue,
      normalized.subClass,
      coords[0],
      coords[1],
      normalized.address,
      normalized.province,
      normalized.city,
      normalized.district,
      normalized.street,
      normalized.phone,
      normalized.website,
      normalized.brand,
      normalized.openingHours,
      normalized.weight,
      normalized.popularity,
      normalized.manualWeight,
      normalized.confidence,
      JSON.stringify(properties)
    ]
  );
  return true;
}

async function main() {
  const args = parseArgs(process.argv);
  const sourceId = requireArg(args, "source");
  const kind = String(args.kind || "poi");
  const file = requireArg(args, "file");
  if (kind !== "poi") throw new Error("Only --kind poi is currently supported");

  const text = await fs.readFile(file, "utf8");
  const geojson = JSON.parse(text);
  const features = geojson.type === "FeatureCollection" ? geojson.features || [] : [geojson];
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();

  let batchId;
  let valid = 0;
  let invalid = 0;
  try {
    await client.query("BEGIN");
    await ensureSource(client, sourceId, kind, args.name);
    const batch = await client.query(
      `INSERT INTO public.geo_import_batches
        (source_id, status, source_uri, source_format, row_count, started_at, metadata)
       VALUES ($1, 'running', $2, 'geojson', $3, now(), $4::jsonb)
       RETURNING id`,
      [sourceId, file, features.length, JSON.stringify({ importer: "import-geojson.js" })]
    );
    batchId = batch.rows[0].id;

    for (let i = 0; i < features.length; i += 1) {
      const ok = await importPoiFeature(client, batchId, sourceId, features[i], i + 1);
      if (ok) valid += 1;
      else invalid += 1;
    }

    await client.query(
      `UPDATE public.geo_import_batches
       SET status = 'success', valid_count = $2, invalid_count = $3, finished_at = now()
       WHERE id = $1`,
      [batchId, valid, invalid]
    );
    if (args.refresh) await client.query("SELECT public.refresh_map_product_tables()");
    await client.query("COMMIT");

    if (args.reindex) await reindexPoi(client);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (batchId) {
      await client.query(
        `UPDATE public.geo_import_batches
         SET status = 'failed', invalid_count = COALESCE(invalid_count, 0) + 1, finished_at = now(), error_message = $2
         WHERE id = $1`,
        [batchId, error.message]
      ).catch(() => {});
    }
    throw error;
  } finally {
    await client.end();
  }

  console.log(JSON.stringify({ ok: true, source: sourceId, batch_id: batchId, row_count: features.length, valid_count: valid, invalid_count: invalid }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
