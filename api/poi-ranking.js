export function poiWeight(poi) {
  const cls = String(poi.class || "").toLowerCase();
  const sub = String(poi.sub_class || "").toLowerCase();
  const source = String(poi.source || "").toLowerCase();
  const hasAddress = Boolean(poi.address);

  let weight = 10;

  if (["transport", "transportation", "railway", "subway", "bus", "airport"].includes(cls)) weight = 100;
  if (["hospital", "clinic", "pharmacy", "medical", "healthcare", "health"].includes(cls)) weight = 92;
  if (["education", "school", "college", "university"].includes(cls)) weight = 88;
  if (["tourism", "hotel", "attraction", "scenic"].includes(cls)) weight = 80;
  if (["food", "restaurant", "cafe", "fast_food"].includes(cls)) weight = 72;
  if (["shop", "mall", "supermarket", "marketplace"].includes(cls)) weight = 66;
  if (["government", "public", "police", "fire_station"].includes(cls)) weight = 62;
  if (["city", "town", "village", "suburb"].includes(cls)) weight = 58;

  if (sub.includes("station") || sub.includes("terminal")) weight += 18;
  if (sub.includes("hospital")) weight += 18;
  if (sub.includes("school") || sub.includes("university")) weight += 14;
  if (sub.includes("clinic") || sub.includes("pharmacy")) weight += 10;
  if (sub.includes("mall") || sub.includes("hotel")) weight += 8;
  if (source.includes("manual") || source.includes("official")) weight += 10;
  if (hasAddress) weight += 4;

  return Math.max(1, Math.min(weight, 120));
}
