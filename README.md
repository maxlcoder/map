## 开发中

### 自定义结构

```
OSM → PostGIS → Martin → MapLibre
POI → PostGIS → Elasticsearch → API → MapLibre
```

1. 从 https://download.geofabrik.de/asia/china.html 下载对应得去的 OpenStreetMap 数据，包含原始点线面等数据
2. 通过 osm2pgsql 将 OSM 数据导入到 PostGIS 中，会在数据库中生成对应的表（planet_osm_*）
3. 将原始的 osm 数据表暴露给 martin 使用，再 martin/config.yaml 中进行配置
4. 使用 MapLibre GL JS 来读取 martin 暴露的对应的数据，可以做原始的地图数据展示

#### Martin

martin 的作用是实时将 PostGIS 数据通过 SQL 形成 Vector Tiles 向量瓦片数据

#### POI Search

启动服务：

```bash
docker compose up -d postgis martin elasticsearch api
```

将合并后的 `public.map_poi` 同步到 Elasticsearch：

```bash
docker compose run --rm api npm run reindex:poi
```

搜索接口：

```bash
curl "http://localhost:4000/api/poi/search?q=医院&size=10"
```

常用参数：

- `q`: 关键词
- `class`: POI 一级分类
- `sub_class`: POI 二级分类
- `bbox`: `minLon,minLat,maxLon,maxLat`
- `lon` / `lat`: 当前地图中心，用于距离排序
- `radius`: 距离筛选，例如 `5km`
- `size`: 返回数量，最大 `50`

#### Upgrade Roadmap

1. 高德级 POI 权重排序：当前实现 `class/sub_class/source/address` 的基础权重，下一步增加点击、搜索、曝光、收藏、业务热度等动态信号。
2. 地图瓦片优化：按 `z0-z20` 建立 SQL generalization 视图，低 zoom 输出合并/简化后的道路、水系、面要素，高 zoom 输出细节。
3. Label engine：当前依赖 MapLibre collision，下一步增加服务端 label priority、按 zoom 分层的 label density、POI/道路/地名优先级。
4. 路网导航：后续引入 OSRM 或 GraphHopper，用 `map_transportation`/OSM 路网构建 routing graph，并提供路径、距离、耗时接口。
