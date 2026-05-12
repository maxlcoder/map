import pg from "pg";
import { poiWeight } from "./poi-ranking.js";

const {
  DATABASE_URL = "postgres://postgres:postgres@postgis:5432/gis",
  ELASTICSEARCH_URL = "http://elasticsearch:9200",
  POI_INDEX = "poi_v1",
  POI_BATCH_SIZE = "1000",
  POI_SOURCE_TABLE = "public.poi"
} = process.env;

const batchSize = Number(POI_BATCH_SIZE);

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

async function ensureIndex() {
  await fetch(`${ELASTICSEARCH_URL}/${POI_INDEX}`, { method: "DELETE" }).catch(() => {});
  await es(`/${POI_INDEX}`, {
    method: "PUT",
    body: JSON.stringify({
      settings: {
        analysis: {
          analyzer: {
            poi_text: {
              tokenizer: "standard",
              filter: ["lowercase"]
            }
          }
        }
      },
      mappings: {
        properties: {
          id: { type: "keyword" },
          name: { type: "text", analyzer: "poi_text", fields: { keyword: { type: "keyword" } } },
          class: { type: "keyword" },
          sub_class: { type: "keyword" },
          address: { type: "text", analyzer: "poi_text" },
          source: { type: "keyword" },
          weight: { type: "integer" },
          location: { type: "geo_point" }
        }
      }
    })
  });
}

function bulkBody(rows) {
  return rows
    .flatMap((row) => {
      const doc = {
        id: String(row.id),
        name: row.name,
        class: row.class,
        sub_class: row.sub_class,
        address: row.address,
        source: row.source,
        weight: poiWeight(row),
        location: { lon: Number(row.lon), lat: Number(row.lat) }
      };
      return [
        JSON.stringify({ index: { _index: POI_INDEX, _id: String(row.id) } }),
        JSON.stringify(doc)
      ];
    })
    .join("\n") + "\n";
}

async function main() {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  await ensureIndex();

  const source = await resolveSource(client);

  let offset = 0;
  let indexed = 0;
  for (;;) {
    const result = await client.query(source.sql, [batchSize, offset]);
    if (result.rows.length === 0) break;

    const response = await fetch(`${ELASTICSEARCH_URL}/_bulk`, {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: bulkBody(result.rows)
    });
    const json = await response.json();
    if (!response.ok || json.errors) {
      throw new Error(`Bulk indexing failed at offset ${offset}: ${JSON.stringify(json).slice(0, 2000)}`);
    }

    indexed += result.rows.length;
    offset += result.rows.length;
    console.log(`indexed ${indexed}`);
  }

  await es(`/${POI_INDEX}/_refresh`, { method: "POST" });
  await client.end();
  console.log(`done: indexed ${indexed} POIs from ${source.name} into ${POI_INDEX}`);
}

async function resolveSource(client) {
  const preferred = sourceDefinition(POI_SOURCE_TABLE);
  const preferredCount = await countIndexable(client, preferred.countSql);
  if (preferredCount > 0) return preferred;

  const fallback = sourceDefinition("public.map_poi");
  const fallbackCount = await countIndexable(client, fallback.countSql);
  if (fallbackCount > 0) {
    console.log(`${preferred.name} has no indexable rows; falling back to ${fallback.name}`);
    return fallback;
  }

  return preferred;
}

async function countIndexable(client, sql) {
  const result = await client.query(sql);
  return Number(result.rows[0]?.count || 0);
}

function sourceDefinition(name) {
  if (name === "public.map_poi") {
    return {
      name,
      countSql: "SELECT COUNT(*) FROM public.map_poi WHERE geom IS NOT NULL AND name IS NOT NULL",
      sql: `
        SELECT
          'map_poi-' || (row_number() OVER (ORDER BY name, type, ST_AsEWKB(geom))) AS id,
          name,
          class,
          type AS sub_class,
          NULL::text AS address,
          'map_poi'::text AS source,
          ST_X(ST_Transform(geom, 4326)) AS lon,
          ST_Y(ST_Transform(geom, 4326)) AS lat
        FROM public.map_poi
        WHERE geom IS NOT NULL AND name IS NOT NULL
        ORDER BY name, type, ST_AsEWKB(geom)
        LIMIT $1 OFFSET $2
      `
    };
  }

  return {
    name: "public.poi",
    countSql: "SELECT COUNT(*) FROM public.poi WHERE geom IS NOT NULL AND name IS NOT NULL",
    sql: `
      SELECT
        id::text AS id,
        name,
        class,
        sub_class,
        address,
        source,
        ST_X(ST_Transform(geom, 4326)) AS lon,
        ST_Y(ST_Transform(geom, 4326)) AS lat
      FROM public.poi
      WHERE geom IS NOT NULL AND name IS NOT NULL
      ORDER BY id
      LIMIT $1 OFFSET $2
    `
  };
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
