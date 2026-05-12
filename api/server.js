const {
  API_PORT = "4000",
  ELASTICSEARCH_URL = "http://elasticsearch:9200",
  POI_INDEX = "poi_v1"
} = process.env;

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,OPTIONS",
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

async function handleHealth(req, res) {
  const health = await es("/_cluster/health");
  sendJson(res, 200, { ok: true, elasticsearch: health.status, index: POI_INDEX });
}

const server = (await import("node:http")).createServer(async (req, res) => {
  if (req.method === "OPTIONS") return sendJson(res, 204, {});
  const url = new URL(req.url, `http://${req.headers.host}`);

  try {
    if (req.method === "GET" && url.pathname === "/api/health") return await handleHealth(req, res);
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
