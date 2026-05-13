const {
  API_PORT = "4000",
  ELASTICSEARCH_URL = "http://elasticsearch:9200",
  POI_INDEX = "poi_v1",
  DATABASE_URL = "postgres://postgres:postgres@postgis:5432/gis"
} = process.env;

import pg from "pg";

const db = new pg.Pool({ connectionString: DATABASE_URL });

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

async function runPoiReindex() {
  const childProcess = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const execFile = promisify(childProcess.default.execFile);
  const here = dirname(fileURLToPath(import.meta.url));
  await execFile(process.execPath, [join(here, "reindex-poi.js")], {
    env: process.env,
    maxBuffer: 1024 * 1024 * 20
  });
}

async function refreshProductsAndMaybeReindex(kind) {
  await db.query("SELECT public.refresh_map_product_tables()");
  if (["poi", "mixed"].includes(String(kind || "").toLowerCase())) {
    await runPoiReindex();
  }
}


function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,PATCH,OPTIONS",
    "access-control-allow-headers": "content-type"
  });
  res.end(body);
}

function parseNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function buildPoiQuery(params) {
  const q = (params.get("q") || "").trim();
  const cls = (params.get("class") || "").trim();
  const subClass = (params.get("sub_class") || "").trim();
  const source = (params.get("source") || "").trim();
  const size = Math.min(Math.max(parseNumber(params.get("size")) || 20, 1), 50);
  const lon = parseNumber(params.get("lon"));
  const lat = parseNumber(params.get("lat"));
  const radius = params.get("radius") || "10km";
  const bbox = (params.get("bbox") || "").split(",").map((v) => Number(v.trim()));

  const filter = [];
  if (cls) filter.push({ term: { class: cls } });
  if (subClass) filter.push({ term: { sub_class: subClass } });
  if (source) filter.push({ term: { source } });
  if (bbox.length === 4 && bbox.every(Number.isFinite)) {
    filter.push({
      geo_bounding_box: {
        location: {
          top_left: { lon: bbox[0], lat: bbox[3] },
          bottom_right: { lon: bbox[2], lat: bbox[1] }
        }
      }
    });
  }
  if (lon !== null && lat !== null) {
    filter.push({ geo_distance: { distance: radius, location: { lon, lat } } });
  }

  const must = q
    ? [{
        multi_match: {
          query: q,
          fields: ["name^5", "address^1.5", "sub_class^1.2", "class"],
          type: "best_fields",
          fuzziness: "AUTO"
        }
      }]
    : [{ match_all: {} }];

  const body = {
    size,
    track_total_hits: true,
    query: {
      function_score: {
        query: { bool: { must, filter } },
        boost_mode: "sum",
        score_mode: "sum",
        functions: [
          { field_value_factor: { field: "weight", factor: 0.08, missing: 1 } }
        ]
      }
    },
    sort: lon !== null && lat !== null
      ? [
          "_score",
          { _geo_distance: { location: { lon, lat }, order: "asc", unit: "m" } }
        ]
      : ["_score"]
  };

  return body;
}

async function es(path, options = {}) {
  const response = await fetch(`${ELASTICSEARCH_URL}${path}`, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers || {})
    }
  });
  const json = await response.json();
  if (!response.ok) {
    throw new Error(JSON.stringify(json));
  }
  return json;
}

function formatHit(hit) {
  const source = hit._source || {};
  const distance = Array.isArray(hit.sort) && typeof hit.sort[1] === "number" ? hit.sort[1] : null;
  return {
    id: source.id,
    name: source.name,
    class: source.class,
    sub_class: source.sub_class,
    address: source.address,
    source: source.source,
    weight: source.weight,
    score: hit._score,
    distance_m: distance,
    location: source.location
  };
}

async function handleSearch(req, res, url) {
  const body = buildPoiQuery(url.searchParams);
  const result = await es(`/${POI_INDEX}/_search`, {
    method: "POST",
    body: JSON.stringify(body)
  });
  sendJson(res, 200, {
    total: result.hits?.total?.value || 0,
    items: (result.hits?.hits || []).map(formatHit)
  });
}

async function handleClasses(req, res) {
  const result = await es(`/${POI_INDEX}/_search`, {
    method: "POST",
    body: JSON.stringify({
      size: 0,
      aggs: {
        classes: { terms: { field: "class", size: 50 } },
        sub_classes: { terms: { field: "sub_class", size: 100 } }
      }
    })
  });
  sendJson(res, 200, {
    classes: result.aggregations?.classes?.buckets || [],
    sub_classes: result.aggregations?.sub_classes?.buckets || []
  });
}

async function handleGeoSources(req, res) {
  const result = await db.query(`
    SELECT
      id,
      name,
      kind,
      provider,
      license,
      priority,
      enabled,
      description,
      metadata,
      updated_at
    FROM public.geo_data_sources
    ORDER BY kind, priority DESC, id
  `);
  sendJson(res, 200, { items: result.rows });
}


function sourcePayload(body) {
  return {
    id: body.id ? String(body.id).trim() : "",
    name: body.name ? String(body.name).trim() : "",
    kind: body.kind ? String(body.kind).trim() : "poi",
    provider: body.provider ? String(body.provider).trim() : null,
    license: body.license ? String(body.license).trim() : null,
    priority: Number.isFinite(Number(body.priority)) ? Number(body.priority) : 50,
    enabled: typeof body.enabled === "boolean" ? body.enabled : true,
    description: body.description ? String(body.description) : null,
    metadata: body.metadata && typeof body.metadata === "object" ? body.metadata : {}
  };
}

async function handleCreateSource(req, res) {
  const payload = sourcePayload(await readJson(req));
  if (!payload.id || !payload.name) return sendJson(res, 400, { error: "invalid_source", message: "id and name are required" });
  const result = await db.query(
    `INSERT INTO public.geo_data_sources
      (id, name, kind, provider, license, priority, enabled, description, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name,
       kind = EXCLUDED.kind,
       provider = EXCLUDED.provider,
       license = EXCLUDED.license,
       priority = EXCLUDED.priority,
       enabled = EXCLUDED.enabled,
       description = EXCLUDED.description,
       metadata = EXCLUDED.metadata,
       updated_at = now()
     RETURNING id, name, kind, provider, license, priority, enabled, description, metadata, updated_at`,
    [payload.id, payload.name, payload.kind, payload.provider, payload.license, payload.priority, payload.enabled, payload.description, JSON.stringify(payload.metadata)]
  );
  await refreshProductsAndMaybeReindex(payload.kind);
  sendJson(res, 200, { item: result.rows[0] });
}

async function getSource(id) {
  const result = await db.query("SELECT * FROM public.geo_data_sources WHERE id = $1", [id]);
  return result.rows[0] || null;
}

async function handleUpdateSource(req, res, id) {
  const current = await getSource(id);
  if (!current) return sendJson(res, 404, { error: "source_not_found" });
  const body = await readJson(req);
  const next = { ...current, ...body };
  const payload = sourcePayload({ ...next, id });
  const result = await db.query(
    `UPDATE public.geo_data_sources
     SET name = $2,
         kind = $3,
         provider = $4,
         license = $5,
         priority = $6,
         enabled = $7,
         description = $8,
         metadata = $9::jsonb,
         updated_at = now()
     WHERE id = $1
     RETURNING id, name, kind, provider, license, priority, enabled, description, metadata, updated_at`,
    [id, payload.name || current.name, payload.kind, payload.provider, payload.license, payload.priority, payload.enabled, payload.description, JSON.stringify(payload.metadata)]
  );
  await refreshProductsAndMaybeReindex(payload.kind);
  sendJson(res, 200, { item: result.rows[0] });
}

async function handleSetSourceEnabled(req, res, id, enabled) {
  const current = await getSource(id);
  if (!current) return sendJson(res, 404, { error: "source_not_found" });
  const result = await db.query(
    `UPDATE public.geo_data_sources
     SET enabled = $2, updated_at = now()
     WHERE id = $1
     RETURNING id, name, kind, provider, license, priority, enabled, description, metadata, updated_at`,
    [id, enabled]
  );
  await refreshProductsAndMaybeReindex(current.kind);
  sendJson(res, 200, { item: result.rows[0] });
}

async function handleImportBatches(req, res, url) {
  const source = (url.searchParams.get("source") || "").trim();
  const limit = Math.min(Math.max(parseNumber(url.searchParams.get("limit")) || 30, 1), 100);
  const values = [];
  let where = "";
  if (source) {
    values.push(source);
    where = "WHERE source_id = $1";
  }
  values.push(limit);
  const result = await db.query(
    `SELECT id, source_id, status, source_uri, source_format, source_version,
            row_count, valid_count, invalid_count, started_at, finished_at,
            error_message, metadata, created_at
     FROM public.geo_import_batches
     ${where}
     ORDER BY id DESC
     LIMIT $${values.length}`,
    values
  );
  sendJson(res, 200, { items: result.rows });
}

async function handleLatestRefresh(req, res) {
  const result = await db.query(
    `SELECT id, status, started_at, finished_at, transportation_count, building_count,
            water_count, landuse_count, poi_count, error_message
     FROM public.map_product_refresh_log
     ORDER BY id DESC
     LIMIT 1`
  );
  sendJson(res, 200, { item: result.rows[0] || null });
}

async function handleHealth(req, res) {
  const health = await es("/_cluster/health");
  sendJson(res, 200, { ok: true, elasticsearch: health.status, index: POI_INDEX });
}

const server = (await import("node:http")).createServer(async (req, res) => {
  if (req.method === "OPTIONS") return sendJson(res, 204, {});
  const url = new URL(req.url, `http://${req.headers.host}`);

  try {
    const sourceToggle = url.pathname.match(/^\/api\/geo\/sources\/([^/]+)\/(enable|disable)$/);
    const sourceItem = url.pathname.match(/^\/api\/geo\/sources\/([^/]+)$/);
    if (req.method === "POST" && url.pathname === "/api/geo/sources") return await handleCreateSource(req, res);
    if (req.method === "PATCH" && sourceItem) return await handleUpdateSource(req, res, decodeURIComponent(sourceItem[1]));
    if (req.method === "POST" && sourceToggle) return await handleSetSourceEnabled(req, res, decodeURIComponent(sourceToggle[1]), sourceToggle[2] === "enable");
    if (req.method === "GET" && url.pathname === "/api/geo/import-batches") return await handleImportBatches(req, res, url);
    if (req.method === "GET" && url.pathname === "/api/geo/product-refresh/latest") return await handleLatestRefresh(req, res);
    if (req.method === "GET" && url.pathname === "/api/health") return await handleHealth(req, res);
    if (req.method === "GET" && url.pathname === "/api/geo/sources") return await handleGeoSources(req, res);
    if (req.method === "GET" && url.pathname === "/api/poi/search") return await handleSearch(req, res, url);
    if (req.method === "GET" && url.pathname === "/api/poi/classes") return await handleClasses(req, res);
    return sendJson(res, 404, { error: "not_found" });
  } catch (error) {
    return sendJson(res, 500, { error: "api_error", message: error.message });
  }
});

server.listen(Number(API_PORT), "0.0.0.0", () => {
  console.log(`POI API listening on ${API_PORT}`);
});
