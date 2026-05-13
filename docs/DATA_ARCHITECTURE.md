# 数据结构与数据流程

本文档说明当前地图项目的数据分层、核心表结构、产品表刷新流程，以及 Martin / Elasticsearch / MapLibre 如何消费数据。

当前项目采用四层数据架构：

```text
Raw Layer（原始层）
    ↓
Normalize Layer（标准化层）
    ↓
Semantic Layer（地图语义层）
    ↓
Tile/Search Layer
```

核心原则：

```text
Raw Layer 只保留原始事实
Normalize Layer 统一多来源数据结构
Semantic Layer 负责地图语义解释
Product Layer 用物理 map_* 表承接合并结果
Tile/Search Layer 只消费 map_* 产品表
```

## 总览

```mermaid
flowchart TB
  subgraph Raw["Raw Layer 原始层"]
    OSM["planet_osm_*\nOSM 原始导入表"]
    RAW["geo_raw_features\n外部原始数据暂存"]
  end

  subgraph Norm["Normalize Layer 标准化层"]
    SRC["geo_data_sources\n数据源注册"]
    BATCH["geo_import_batches\n导入批次"]
    NPOI["geo_poi_source_features"]
    NROAD["geo_road_source_features"]
    NBUILD["geo_building_source_features"]
    NAREA["geo_area_source_features"]
  end

  subgraph Sem["Semantic Layer 地图语义层"]
    OSMROAD["map_transportation_osm"]
    OSMBUILD["map_building_osm"]
    OSMWATER["map_water_osm"]
    OSMLAND["map_landuse_osm"]
    OSMPOI["map_poi_osm"]
    EXTROAD["map_transportation_external"]
    EXTBUILD["map_building_external"]
    EXTWATER["map_water_external"]
    EXTLAND["map_landuse_external"]
    EXTPOI["map_poi_external"]
  end

  subgraph Product["Product Layer 合并产品层"]
    MROAD["map_transportation 表"]
    MBUILD["map_building 表"]
    MWATER["map_water 表"]
    MLAND["map_landuse 表"]
    MPOI["map_poi 表"]
    REFRESH["refresh_map_product_tables()"]
    LOG["map_product_refresh_log"]
  end

  subgraph Service["Tile/Search Layer"]
    Martin["Martin Vector Tiles"]
    ES["Elasticsearch poi_v1"]
    API["API /api/poi/search"]
    UI["MapLibre 前端"]
  end

  OSM --> OSMROAD
  OSM --> OSMBUILD
  OSM --> OSMWATER
  OSM --> OSMLAND
  OSM --> OSMPOI
  RAW --> NPOI
  RAW --> NROAD
  RAW --> NBUILD
  RAW --> NAREA
  SRC --> NPOI
  SRC --> NROAD
  SRC --> NBUILD
  SRC --> NAREA
  BATCH --> NPOI
  BATCH --> NROAD
  BATCH --> NBUILD
  BATCH --> NAREA
  NROAD --> EXTROAD
  NBUILD --> EXTBUILD
  NAREA --> EXTWATER
  NAREA --> EXTLAND
  NPOI --> EXTPOI
  OSMROAD --> REFRESH
  OSMBUILD --> REFRESH
  OSMWATER --> REFRESH
  OSMLAND --> REFRESH
  OSMPOI --> REFRESH
  EXTROAD --> REFRESH
  EXTBUILD --> REFRESH
  EXTWATER --> REFRESH
  EXTLAND --> REFRESH
  EXTPOI --> REFRESH
  REFRESH --> MROAD
  REFRESH --> MBUILD
  REFRESH --> MWATER
  REFRESH --> MLAND
  REFRESH --> MPOI
  REFRESH --> LOG
  MROAD --> Martin
  MBUILD --> Martin
  MWATER --> Martin
  MLAND --> Martin
  MPOI --> Martin
  MPOI --> ES
  ES --> API
  Martin --> UI
  API --> UI
```

## Raw Layer（原始层）

Raw Layer 保存原始数据，不直接给正式地图瓦片使用。

### OSM 原始表

`osm2pgsql` 导入 OSM `.osm.pbf` 后生成这些原始表：

```text
planet_osm_point
planet_osm_line
planet_osm_polygon
planet_osm_roads
```

这些表保留 OSM 原始标签和几何，主要作为后续语义视图的输入。

典型用途：

```text
planet_osm_point    POI、站点、店铺、餐饮、医院、学校等点状要素
planet_osm_line     道路、铁路、水路、边界线等线状要素
planet_osm_polygon  建筑、水面、用地、公园、森林、农田等面状要素
planet_osm_roads    osm2pgsql 生成的道路优化表，目前不作为正式产品层输入
```

注意：Raw Layer 不再通过 Martin 直接发布。当前 Martin catalog 只发布五个 `map_*` 产品表。

### 外部原始暂存表

```sql
public.geo_raw_features
```

用途：存储外部数据源导入后的原始记录，例如 GeoJSON、CSV、第三方 API JSON、人工上传数据。

关键字段：

```text
batch_id
source_id
source_feature_id
layer
geometry_raw
properties
raw_record
ingest_status
error_message
created_at
```

`geo_raw_features` 的职责是保留可追溯的原始输入。清洗和坐标转换后，再写入 Normalize Layer 的标准化表。

## Normalize Layer（标准化层）

Normalize Layer 统一多来源数据结构。不同来源可以独立维护、独立导入、独立启停。

### 数据源注册表

```sql
public.geo_data_sources
```

职责：登记每个数据源的身份、类型、优先级和启用状态。

关键字段：

```text
id
name
kind
provider
license
priority
enabled
refresh_mode
refresh_interval
spatial_coverage
metadata
description
created_at
updated_at
```

当前预置来源：

```text
osm                OpenStreetMap 原始数据，kind=mixed
external_poi       外部 POI，kind=poi
external_road      外部道路，kind=road
external_building  外部建筑，kind=building
external_area      外部水系/用地/边界面，kind=area
```

`priority` 用于产品合并时计算优先级或权重。`enabled=false` 后，该来源不会进入产品表。

### 导入批次表

```sql
public.geo_import_batches
```

职责：记录每次导入过程，支持审计、排错、回滚和重跑。

关键字段：

```text
source_id
status
source_uri
source_format
source_version
row_count
valid_count
invalid_count
started_at
finished_at
error_message
metadata
created_at
```

推荐状态值：

```text
pending
running
success
failed
rolled_back
```

### POI 标准化表

```sql
public.geo_poi_source_features
```

职责：存储外部或自有 POI 的标准化结果。

关键字段：

```text
source_id
batch_id
source_feature_id
name
class
sub_class
geom
address
province
city
district
street
phone
website
brand
opening_hours
weight
popularity
manual_weight
confidence
is_deleted
tags
properties
created_at
updated_at
```

合并进入产品表时：

```text
map_poi.type   = sub_class
map_poi.class  = class
map_poi.source = source_id
map_poi.weight = source.priority + weight + manual_weight + popularity
```

### 道路标准化表

```sql
public.geo_road_source_features
```

职责：存储外部道路、人工修正道路、交通管制道路等标准化线要素。

关键字段：

```text
source_id
batch_id
source_feature_id
name
ref
class
sub_class
geom
oneway
bridge
tunnel
layer
maxspeed
access
surface
lanes
priority
is_deleted
tags
properties
created_at
updated_at
```

合并进入产品表时：

```text
map_transportation.highway = COALESCE(sub_class, class)
map_transportation.class   = class
map_transportation.source  = source_id
```

### 建筑标准化表

```sql
public.geo_building_source_features
```

职责：存储外部建筑、真实高度、楼层等标准化面要素。

关键字段：

```text
source_id
batch_id
source_feature_id
name
class
sub_class
geom
height
min_height
levels
priority
is_deleted
tags
properties
created_at
updated_at
```

合并进入产品表后，前端建筑 extrusion 会优先使用 `height` / `min_height`。

### 面要素标准化表

```sql
public.geo_area_source_features
```

职责：存储外部水系、土地利用、边界等面数据。

关键字段：

```text
source_id
batch_id
source_feature_id
layer
name
class
sub_class
geom
priority
is_deleted
tags
properties
created_at
updated_at
```

`layer` 用于区分不同地图层：

```text
water
landuse
boundary
```

当前产品刷新函数使用：

```text
layer='water'    → map_water
layer='landuse'  → map_landuse
```

## Semantic Layer（地图语义层）

Semantic Layer 把 Raw/Normalize Layer 解释成稳定地图语义。当前保留为视图，因为它们只是上游数据到产品表的转换逻辑，不直接给 Martin/ES 使用。

Semantic Layer 分两组：

```text
map_*_osm       OSM 原始数据的语义出口
map_*_external  外部标准化数据的语义出口
```

OSM 语义视图：

```text
map_transportation_osm
map_building_osm
map_water_osm
map_landuse_osm
map_poi_osm
```

外部数据语义视图：

```text
map_transportation_external
map_building_external
map_water_external
map_landuse_external
map_poi_external
```

职责对应：

```text
map_transportation_osm       从 planet_osm_line 提取道路，生成 class/is_tunnel/is_bridge/ref
map_transportation_external  从 geo_road_source_features 输出道路语义字段
map_building_osm             从 planet_osm_polygon 提取建筑，生成 building/class
map_building_external        从 geo_building_source_features 输出建筑语义字段和真实高度
map_water_osm                从 planet_osm_polygon 提取水系，生成 class
map_water_external           从 geo_area_source_features(layer='water') 输出水系语义字段
map_landuse_osm              从 planet_osm_polygon 提取土地利用，生成 landuse/class
map_landuse_external         从 geo_area_source_features(layer='landuse') 输出用地语义字段
map_poi_osm                  从 planet_osm_point 提取 POI，生成 type/class/source/weight
map_poi_external             从 geo_poi_source_features 输出 POI 语义字段和最终权重
```

示例：`map_poi_osm` 会把 OSM 标签转成地图语义：

```text
amenity=fuel         → class=transport, type=fuel, weight=82
amenity=restaurant   → class=food, type=restaurant, weight=72
shop=supermarket     → class=shop, type=supermarket, weight=78
amenity=hospital     → class=health, type=hospital, weight=95
```

## Product Layer（合并产品层）

Product Layer 使用物理表，不使用实时合并视图。

当前产品表：

```text
map_transportation
map_building
map_water
map_landuse
map_poi
```

这些表是 Martin 和 Elasticsearch 的唯一数据输入。它们由刷新函数写入。

### 为什么 Product Layer 使用物理表

早期用视图可以快速验证，但多源数据进入后，产品层更适合物理表。

原因：

```text
Martin 切瓦片会频繁查询 map_*，实时 UNION/JOIN 视图成本高
Elasticsearch 重建索引会全量扫描 map_poi，物理表更稳定
后续 POI 去重、道路冲突解决、source priority 不适合每次查询实时计算
物理表可以记录刷新日志、刷新计数和失败原因
物理表更适合灰度发布、快照、回滚、增量更新
```

当前策略：

```text
Semantic Layer 可以用视图表达转换逻辑
Product Layer 使用物理表承接同步后的合并结果
Tile/Search Layer 只读取 Product Layer
```

### 产品表字段

`map_transportation`：

```text
geom
name
ref
highway
class
is_tunnel
is_bridge
source
priority
```

`map_building`：

```text
geom
name
building
class
height
min_height
levels
source
priority
```

`map_water`：

```text
geom
name
class
source
priority
```

`map_landuse`：

```text
geom
name
landuse
class
source
priority
```

`map_poi`：

```text
geom
name
type
class
source
weight
```

### 产品表刷新函数

```sql
public.refresh_map_product_tables()
```

职责：清空并重建五张 `map_*` 产品表。

刷新逻辑：

```text
map_transportation = map_transportation_osm + map_transportation_external
map_building       = map_building_osm + map_building_external
map_water          = map_water_osm + map_water_external
map_landuse        = map_landuse_osm + map_landuse_external
map_poi            = map_poi_osm + map_poi_external
```

执行：

```sql
SELECT public.refresh_map_product_tables();
```

刷新函数会：

```text
TRUNCATE 五张 map_* 表
INSERT 合并后的产品数据
ANALYZE 五张 map_* 表
写入 map_product_refresh_log
```

### 产品刷新日志

```sql
public.map_product_refresh_log
```

字段：

```text
id
status
started_at
finished_at
transportation_count
building_count
water_count
landuse_count
poi_count
error_message
```

查看最近一次刷新：

```sql
SELECT *
FROM public.map_product_refresh_log
ORDER BY id DESC
LIMIT 1;
```

## Tile/Search Layer

Tile/Search Layer 只消费 Product Layer 的 `map_*` 物理表。

### Martin Vector Tiles

Martin 配置文件：

```text
martin/config.yaml
```

当前只发布：

```text
map_transportation
map_building
map_water
map_landuse
map_poi
```

不再发布：

```text
planet_osm_point
planet_osm_line
planet_osm_polygon
planet_osm_roads
```

验证 catalog：

```bash
docker exec martin sh -lc "wget -qO- http://127.0.0.1:3000/catalog"
```

预期只看到五个 `map_*`。

如果只是产品表数据刷新，一般不需要重启 Martin。Martin 会在下一次瓦片请求时读取新数据。

如果产品表字段发生变化，例如新增 `height`、`source`、`priority`，需要重启 Martin：

```bash
docker compose restart martin
```

### Elasticsearch POI Search

Elasticsearch 只索引产品表：

```text
public.map_poi
```

重建索引：

```bash
docker exec map-api npm run reindex:poi
```

搜索接口：

```bash
curl "http://localhost:4000/api/poi/search?q=医院&size=10"
```

数据源接口：

```bash
curl "http://localhost:4000/api/geo/sources"
```

### MapLibre Frontend

前端入口：

```text
frontend/index.html
```

前端通过 Martin 读取：

```text
/map_transportation/{z}/{x}/{y}
/map_building/{z}/{x}/{y}
/map_water/{z}/{x}/{y}
/map_landuse/{z}/{x}/{y}
/map_poi/{z}/{x}/{y}
```

POI 搜索通过 API 读取 Elasticsearch 结果。

建筑 extrusion 已适配产品表字段：

```text
height
min_height
levels
```

POI 图标根据 `map_poi.type` / `map_poi.class` 映射。

## 外部数据源接入流程

### 1. 注册数据源

```sql
INSERT INTO public.geo_data_sources (
  id,
  name,
  kind,
  provider,
  priority,
  enabled,
  description
)
VALUES (
  'company_store',
  '企业门店',
  'poi',
  'internal',
  100,
  true,
  '企业自有门店 POI'
)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  kind = EXCLUDED.kind,
  provider = EXCLUDED.provider,
  priority = EXCLUDED.priority,
  enabled = EXCLUDED.enabled,
  description = EXCLUDED.description,
  updated_at = now();
```

### 2. 创建导入批次

```sql
INSERT INTO public.geo_import_batches (
  source_id,
  status,
  source_uri,
  source_format,
  started_at
)
VALUES (
  'company_store',
  'running',
  '/data/import/company_store.csv',
  'csv',
  now()
)
RETURNING id;
```

### 3. 写入标准化表

POI 示例：

```sql
INSERT INTO public.geo_poi_source_features (
  source_id,
  batch_id,
  source_feature_id,
  name,
  class,
  sub_class,
  geom,
  address,
  weight,
  brand
)
VALUES (
  'company_store',
  1,
  'store-001',
  '示例门店',
  'shop',
  'supermarket',
  ST_Transform(ST_SetSRID(ST_MakePoint(120.1551, 30.2741), 4326), 3857),
  '杭州市示例地址',
  90,
  '示例品牌'
);
```

### 4. 刷新产品表

```sql
SELECT public.refresh_map_product_tables();
```

### 5. 刷新搜索索引

如果接入的是 POI 数据，需要重建或增量更新 Elasticsearch。

当前全量重建命令：

```bash
docker exec map-api npm run reindex:poi
```

### 6. 验证

验证产品表：

```sql
SELECT source, COUNT(*)
FROM public.map_poi
GROUP BY source
ORDER BY source;
```

验证 Martin：

```bash
docker exec martin sh -lc "wget -qO- http://127.0.0.1:3000/map_poi | head -c 1000"
```

验证搜索：

```bash
docker exec map-api sh -lc "wget -qO- 'http://127.0.0.1:4000/api/poi/search?q=示例门店&size=3'"
```

## 常用运维命令

应用分层 SQL：

```bash
docker exec -i postgis psql -U postgres -d gis -v ON_ERROR_STOP=1 < data/postgres/multi_source_geo.sql
```

刷新产品表：

```bash
docker exec postgis psql -U postgres -d gis -c "SELECT public.refresh_map_product_tables();"
```

查看刷新日志：

```bash
docker exec postgis psql -U postgres -d gis -c "SELECT * FROM public.map_product_refresh_log ORDER BY id DESC LIMIT 1;"
```

重启 Martin：

```bash
docker compose restart martin
```

重建 POI 搜索索引：

```bash
docker exec map-api npm run reindex:poi
```

验证 Martin catalog：

```bash
docker exec martin sh -lc "wget -qO- http://127.0.0.1:3000/catalog"
```

## 当前边界与后续方向

当前已经完成：

```text
四层数据结构
map_* 产品表物理化
map_*_external semantic views
产品刷新函数
产品刷新日志
Martin 只发布 map_* 五层
Elasticsearch 基于 map_poi 产品表
前端按 POI 类型显示图标
建筑 extrusion 支持 height/min_height
```

后续建议：

```text
增加 GeoJSON / CSV 导入脚本
增加 POI 增量索引，避免每次全量 reindex
增加 source-level 开关 UI
增加 POI 去重和 canonical feature 机制
增加道路冲突解决和导航路网导出
增加建筑真实高度数据导入
增加产品表版本号和灰度发布机制
```
