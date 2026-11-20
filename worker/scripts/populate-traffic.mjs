// Compute the traffic snapshots locally and print as JSON: { updatedAt, site, all }.
// Mirrors the Worker's computeTraffic(). site = the CF_ZONE_TAG zone; all = every
// zone the token can read, summed. Handy for seeding KV and refreshing the
// static fallback in Website/src/data/traffic.ts.
//
// Usage:
//   CF_ANALYTICS_TOKEN=xxx CF_ZONE_TAG=xxx node scripts/populate-traffic.mjs > traffic.json
//
// Then push into the snazzie-traffic KV (binding TRAFFIC on snazzie-github-stats):
//   wrangler kv key put traffic         "$(cat traffic.json)"               --binding TRAFFIC --remote
//   wrangler kv key put traffic:version "$(jq -r .updatedAt traffic.json)"  --binding TRAFFIC --remote

const TOKEN = process.env.CF_ANALYTICS_TOKEN;
const ZONE = process.env.CF_ZONE_TAG;
const DAYS = 30;
const TOP_N = 8;

if (!TOKEN || !ZONE) {
  console.error("Set CF_ANALYTICS_TOKEN and CF_ZONE_TAG.");
  process.exit(1);
}

const utcDate = (now, offsetDays) =>
  new Date(now.getTime() - offsetDays * 86400000).toISOString().slice(0, 10);

async function gql(query) {
  const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
  if (!res.ok) throw new Error(`Cloudflare API ${res.status}: ${await res.text()}`);
  const json = await res.json();
  if ((json.errors && json.errors.length) || !json.data) {
    throw new Error(`Cloudflare GraphQL error: ${JSON.stringify(json.errors)}`);
  }
  return json.data;
}

async function zoneTags() {
  const headers = { Authorization: `Bearer ${TOKEN}` };
  const zoneResponse = await fetch(`https://api.cloudflare.com/client/v4/zones/${ZONE}`, { headers });
  if (!zoneResponse.ok) throw new Error(`Cloudflare zone API ${zoneResponse.status}`);
  const zone = await zoneResponse.json();
  const accountId = zone.result?.account?.id;
  if (!zone.success || !accountId) throw new Error("Cloudflare zone account unavailable");

  const tags = [];
  let page = 1;
  let totalPages;
  do {
    const params = new URLSearchParams({ "account.id": accountId, status: "active", per_page: "50", page: String(page) });
    const res = await fetch(`https://api.cloudflare.com/client/v4/zones?${params}`, { headers });
    if (!res.ok) throw new Error(`Cloudflare zones API ${res.status}`);
    const json = await res.json();
    totalPages = json.result_info?.total_pages ?? -1;
    if (!json.success || !Array.isArray(json.result) || !Number.isInteger(totalPages) || totalPages < 0 ||
        json.result.some((item) => !item.id || item.account?.id !== accountId)) {
      throw new Error("Invalid Cloudflare zones response");
    }
    tags.push(...json.result.map((item) => item.id));
    page++;
  } while (page <= totalPages);
  return [...new Set(tags)];
}

async function fetchDays(zoneTag) {
  const now = new Date();
  const from = new Date(now.getTime() - DAYS * 86400000).toISOString();
  const lt = now.toISOString();
  const query = `{ viewer { zones(filter:{zoneTag:"${zoneTag}"}) {
    httpRequestsAdaptiveGroups(limit:10000, filter:{datetime_geq:"${from}", datetime_lt:"${lt}", requestSource:"eyeball"}, orderBy:[datetimeHour_ASC]) {
      dimensions { datetimeHour }
      sum {
        requests pageViews
        countryMap { clientCountryName requests }
        browserMap { uaBrowserFamily pageViews }
        responseStatusMap { edgeResponseStatus requests }
        contentTypeMap { edgeResponseContentTypeName requests }
        clientHTTPVersionMap { clientHTTPProtocol requests }
        refererMap { clientRefererHost requests }
      }
    }
  } } }`;
  const data = await gql(query);
  if (!data.viewer.zones[0]) throw new Error(`Cloudflare analytics unavailable for zone ${zoneTag}`);
  return data.viewer.zones[0].httpRequestsAdaptiveGroups ?? [];
}

const top = (tally, limit, drop = []) =>
  [...tally.entries()]
    .filter(([label]) => label !== "" && !drop.includes(label))
    .map(([label, value]) => ({ label, value }))
    .sort((a, b) => b.value - a.value)
    .slice(0, limit);

async function snapshotFor(tags) {
  const dayMap = new Map();
  const country = new Map();
  const browser = new Map();
  const status = new Map();
  const contentType = new Map();
  const httpVersion = new Map();
  const referer = new Map();
  const add = (m, k, v) => m.set(k, (m.get(k) ?? 0) + v);

  let zonesWithData = 0;
  for (const tag of tags) {
    const hours = await fetchDays(tag);
    if (hours.length) zonesWithData++;
    for (const h of hours) {
      const dateStr = h.dimensions.datetimeHour.split('T')[0];
      const day = dayMap.get(dateStr) ?? { requests: 0, pageViews: 0 };
      day.requests += h.sum.requests;
      day.pageViews += h.sum.pageViews;
      dayMap.set(dateStr, day);
      for (const c of h.sum.countryMap ?? []) add(country, c.clientCountryName.toUpperCase(), c.requests);
      for (const b of h.sum.browserMap ?? []) add(browser, b.uaBrowserFamily, b.pageViews);
      for (const s of h.sum.responseStatusMap ?? []) add(status, String(s.edgeResponseStatus), s.requests);
      for (const t of h.sum.contentTypeMap ?? []) add(contentType, t.edgeResponseContentTypeName, t.requests);
      for (const v of h.sum.clientHTTPVersionMap ?? []) add(httpVersion, v.clientHTTPProtocol, v.requests);
      for (const r of h.sum.refererMap ?? []) add(referer, r.clientRefererHost, r.requests);
    }
  }

  const byDay = [...dayMap.entries()]
    .map(([date, v]) => ({ date, requests: v.requests, pageViews: v.pageViews }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const byCountry = [...country.entries()]
    .filter(([code]) => code !== "" && code !== "XX")
    .map(([code, requests]) => ({ code, requests }))
    .sort((a, b) => b.requests - a.requests);

  return {
    rangeDays: DAYS,
    zones: zonesWithData,
    totals: {
      requests: byDay.reduce((s, d) => s + d.requests, 0),
      pageViews: byDay.reduce((s, d) => s + d.pageViews, 0),
      countries: byCountry.length,
    },
    byDay,
    byCountry,
    browsers: top(browser, TOP_N, ["Unknown"]),
    statuses: top(status, TOP_N),
    contentTypes: top(contentType, TOP_N, ["unknown", "empty"]),
    httpVersions: top(httpVersion, TOP_N),
    referers: top(referer, TOP_N, ["", "-"]),
  };
}

async function main() {
  const allTags = await zoneTags();
  const [site, all] = await Promise.all([snapshotFor([ZONE]), snapshotFor(allTags)]);
  process.stdout.write(JSON.stringify({ updatedAt: new Date().toISOString(), site, all }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
