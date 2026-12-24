(function () {
  const CENTERS = {
    phx: { id: "phx", label: "PHX", lat: 33.4343, lon: -112.0116 },
    tempe: { id: "tempe", label: "Tempe", lat: 33.3489, lon: -111.93 },
  };
  const RANGES = [10, 20, 40, 60];
  const POLL_MS = 4500;
  const SWEEP_PERIOD_MS = 7000;
  const NM_PER_DEG_LAT = 60;
  const TILE_SIZE = 256;

  const els = {
    room: document.getElementById("room"),
    scope: document.getElementById("scope"),
    mapCanvas: document.getElementById("mapCanvas"),
    radarCanvas: document.getElementById("radarCanvas"),
    livePill: document.getElementById("livePill"),
    countPill: document.getElementById("countPill"),
    clockPill: document.getElementById("clockPill"),
    mapBtn: document.getElementById("mapBtn"),
    rangeBtn: document.getElementById("rangeBtn"),
    centerPhx: document.getElementById("centerPhx"),
    centerTempe: document.getElementById("centerTempe"),
    fullscreenBtn: document.getElementById("fullscreenBtn"),
    callout: document.getElementById("callout"),
    calloutTitle: document.getElementById("calloutTitle"),
    calloutType: document.getElementById("calloutType"),
    calloutAltHdg: document.getElementById("calloutAltHdg"),
    calloutSpdDist: document.getElementById("calloutSpdDist"),
    calloutRoute: document.getElementById("calloutRoute"),
    attrib: document.getElementById("attrib"),
  };

  const mapCtx = els.mapCanvas.getContext("2d");
  const radarCtx = els.radarCanvas.getContext("2d");

  const state = {
    centerId: "phx",
    rangeNm: 20,
    mapOn: true,
    darkRoom: false,
    aircraft: new Map(),
    routes: {},
    pinnedHex: null,
    autoHex: null,
    lastOkAt: 0,
    lastError: "",
    source: "",
    live: false,
    fetching: false,
    size: 0,
    dpr: 1,
    mapDirty: true,
    tileCache: new Map(),
    pointer: null,
    pollTimer: 0,
    pollDelay: POLL_MS,
    failCount: 0,
    raf: 0,
  };

  function center() {
    return CENTERS[state.centerId];
  }

  function nmPerDegLon(lat) {
    return NM_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180);
  }

  function haversineNm(lat1, lon1, lat2, lon2) {
    const r = 3440.065;
    const p1 = (lat1 * Math.PI) / 180;
    const p2 = (lat2 * Math.PI) / 180;
    const dp = p2 - p1;
    const dl = ((lon2 - lon1) * Math.PI) / 180;
    const a =
      Math.sin(dp / 2) ** 2 +
      Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * r * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function destination(lat, lon, trackDeg, distNm) {
    const brng = (trackDeg * Math.PI) / 180;
    const lat1 = (lat * Math.PI) / 180;
    const lon1 = (lon * Math.PI) / 180;
    const ang = distNm / 3440.065;
    const lat2 = Math.asin(
      Math.sin(lat1) * Math.cos(ang) + Math.cos(lat1) * Math.sin(ang) * Math.cos(brng),
    );
    const lon2 =
      lon1 +
      Math.atan2(
        Math.sin(brng) * Math.sin(ang) * Math.cos(lat1),
        Math.cos(ang) - Math.sin(lat1) * Math.sin(lat2),
      );
    return { lat: (lat2 * 180) / Math.PI, lon: (((lon2 * 180) / Math.PI + 540) % 360) - 180 };
  }

  function project(lat, lon) {
    const c = center();
    const radius = state.size / 2;
    const usable = radius * 0.86;
    const dx = (lon - c.lon) * nmPerDegLon(c.lat);
    const dy = (lat - c.lat) * NM_PER_DEG_LAT;
    return {
      x: radius + (dx / state.rangeNm) * usable,
      y: radius - (dy / state.rangeNm) * usable,
    };
  }

  function formatClock() {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Phoenix",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    })
      .format(new Date())
      .replace(" AM", "")
      .replace(" PM", "");
  }

  function formatAlt(ac) {
    if (ac.onGround || ac.alt === 0) return "GND";
    if (!Number.isFinite(ac.alt)) return "ALT —";
    if (ac.alt >= 1000) return `${(ac.alt / 1000).toFixed(1)}k ft`;
    return `${Math.round(ac.alt)} ft`;
  }

  function formatHdg(track) {
    if (!Number.isFinite(track)) return "HDG —";
    return `HDG ${String(Math.round(track) % 360).padStart(3, "0")}°`;
  }

  function callsignOf(ac) {
    return ac.flight || ac.r || ac.hex.toUpperCase();
  }

  function setLiveStatus(kind, text) {
    els.livePill.textContent = text;
    els.livePill.classList.toggle("warn", kind === "warn");
    els.livePill.classList.toggle("bad", kind === "bad");
  }

  function resize() {
    const rect = els.scope.getBoundingClientRect();
    const size = Math.max(1, Math.round(rect.width));
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    if (size === state.size && dpr === state.dpr) return;
    state.size = size;
    state.dpr = dpr;
    for (const canvas of [els.mapCanvas, els.radarCanvas]) {
      canvas.width = Math.round(size * dpr);
      canvas.height = Math.round(size * dpr);
    }
    mapCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    radarCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    state.mapDirty = true;
  }

  function lon2tile(lon, zoom) {
    return ((lon + 180) / 360) * 2 ** zoom;
  }

  function lat2tile(lat, zoom) {
    const rad = (lat * Math.PI) / 180;
    return (
      ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 2 ** zoom
    );
  }

  function chooseZoom() {
    const c = center();
    const usable = (state.size / 2) * 0.86;
    const metersPerPixel = (state.rangeNm * 1852) / usable;
    const zoom = Math.log2(
      (156543.03392 * Math.cos((c.lat * Math.PI) / 180)) / metersPerPixel,
    );
    return Math.max(8, Math.min(13, Math.round(zoom)));
  }

  function tileUrl(z, x, y) {
    return `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
  }

  function loadTile(z, x, y) {
    const key = `${z}/${x}/${y}`;
    const hit = state.tileCache.get(key);
    if (hit) return hit;
    const img = new Image();
    img.crossOrigin = "anonymous";
    const entry = { img, ready: false, failed: false };
    img.onload = () => {
      entry.ready = true;
      state.mapDirty = true;
    };
    img.onerror = () => {
      entry.failed = true;
    };
    img.src = tileUrl(z, x, y);
    state.tileCache.set(key, entry);
    if (state.tileCache.size > 120) {
      const first = state.tileCache.keys().next().value;
      state.tileCache.delete(first);
    }
    return entry;
  }

  function gradeMap(ctx, width, height) {
    const image = ctx.getImageData(0, 0, width, height);
    const data = image.data;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] === 0) continue;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const invR = 255 - r;
      const invG = 255 - g;
      const invB = 255 - b;
      data[i] = Math.min(255, 10 + invR * 0.20 + invB * 0.05);
      data[i + 1] = Math.min(255, 24 + invG * 0.30 + invB * 0.08);
      data[i + 2] = Math.min(255, 42 + invB * 0.46 + invG * 0.10);
    }
    ctx.putImageData(image, 0, 0);
  }

  function drawMap() {
    const size = state.size;
    mapCtx.clearRect(0, 0, size, size);
    if (!state.mapOn) return;

    const zoom = chooseZoom();
    const c = center();
    const cx = lon2tile(c.lon, zoom);
    const cy = lat2tile(c.lat, zoom);
    const usable = (size / 2) * 0.86;
    const metersPerPixel = (state.rangeNm * 1852) / usable;
    const metersPerWorldPixel =
      (156543.03392 * Math.cos((c.lat * Math.PI) / 180)) / 2 ** zoom;
    const scale = metersPerWorldPixel / metersPerPixel;

    const originX = size / 2 - cx * TILE_SIZE * scale;
    const originY = size / 2 - cy * TILE_SIZE * scale;
    const tileDraw = TILE_SIZE * scale;

    const minX = Math.floor((0 - originX) / tileDraw);
    const maxX = Math.floor((size - originX) / tileDraw);
    const minY = Math.floor((0 - originY) / tileDraw);
    const maxY = Math.floor((size - originY) / tileDraw);
    const maxIndex = 2 ** zoom;

    mapCtx.save();
    mapCtx.beginPath();
    mapCtx.arc(size / 2, size / 2, size / 2 - 1, 0, Math.PI * 2);
    mapCtx.clip();

    for (let ty = minY; ty <= maxY; ty++) {
      if (ty < 0 || ty >= maxIndex) continue;
      for (let tx = minX; tx <= maxX; tx++) {
        const wrappedX = ((tx % maxIndex) + maxIndex) % maxIndex;
        const tile = loadTile(zoom, wrappedX, ty);
        const dx = originX + tx * tileDraw;
        const dy = originY + ty * tileDraw;
        if (tile.ready) {
          mapCtx.drawImage(tile.img, dx, dy, tileDraw + 0.5, tileDraw + 0.5);
        } else {
          mapCtx.fillStyle = "#d9d3c5";
          mapCtx.fillRect(dx, dy, tileDraw + 0.5, tileDraw + 0.5);
        }
      }
    }
    mapCtx.restore();

    try {
      mapCtx.setTransform(1, 0, 0, 1, 0, 0);
      gradeMap(mapCtx, els.mapCanvas.width, els.mapCanvas.height);
    } catch {
      // If a tile taints the canvas, keep the ungraded map rather than dropping it.
    }
    mapCtx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);

    mapCtx.save();
    mapCtx.beginPath();
    mapCtx.arc(size / 2, size / 2, size / 2 - 1, 0, Math.PI * 2);
    mapCtx.clip();
    mapCtx.fillStyle = "rgba(4, 14, 28, 0.12)";
    mapCtx.fillRect(0, 0, size, size);
    mapCtx.restore();
  }

  function drawRings(ctx, size, now) {
    const cx = size / 2;
    const cy = size / 2;
    const radius = size / 2;
    const usable = radius * 0.86;

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius - 1, 0, Math.PI * 2);
    ctx.clip();

    ctx.strokeStyle = "rgba(150, 214, 236, 0.22)";
    ctx.lineWidth = 1;
    ctx.shadowColor = "rgba(90, 200, 230, 0.25)";
    ctx.shadowBlur = 6;
    for (let i = 1; i <= 4; i++) {
      ctx.beginPath();
      ctx.arc(cx, cy, (usable * i) / 4, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.shadowBlur = 0;

    ctx.strokeStyle = "rgba(170, 220, 240, 0.18)";
    ctx.beginPath();
    ctx.moveTo(cx, cy - usable);
    ctx.lineTo(cx, cy + usable);
    ctx.moveTo(cx - usable, cy);
    ctx.lineTo(cx + usable, cy);
    ctx.stroke();

    for (let deg = 0; deg < 360; deg += 10) {
      const rad = ((deg - 90) * Math.PI) / 180;
      const outer = radius * 0.965;
      const inner = deg % 30 === 0 ? radius * 0.925 : radius * 0.942;
      ctx.strokeStyle = deg % 30 === 0 ? "rgba(220, 236, 246, 0.55)" : "rgba(180, 210, 226, 0.28)";
      ctx.lineWidth = deg % 30 === 0 ? 1.4 : 1;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(rad) * inner, cy + Math.sin(rad) * inner);
      ctx.lineTo(cx + Math.cos(rad) * outer, cy + Math.sin(rad) * outer);
      ctx.stroke();
    }

    const sweep = ((now % SWEEP_PERIOD_MS) / SWEEP_PERIOD_MS) * Math.PI * 2;
    if (typeof ctx.createConicGradient === "function") {
      const grad = ctx.createConicGradient(sweep - Math.PI / 2, cx, cy);
      grad.addColorStop(0, "rgba(78, 232, 214, 0.34)");
      grad.addColorStop(0.07, "rgba(56, 196, 196, 0.12)");
      grad.addColorStop(0.16, "rgba(20, 80, 90, 0)");
      grad.addColorStop(1, "rgba(20, 80, 90, 0)");
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, usable, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.fillStyle = "rgba(78, 232, 214, 0.12)";
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, usable, sweep - Math.PI / 2 - 0.35, sweep - Math.PI / 2);
      ctx.closePath();
      ctx.fill();
    }

    ctx.strokeStyle = "rgba(150, 255, 240, 0.7)";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(
      cx + Math.cos(sweep - Math.PI / 2) * usable,
      cy + Math.sin(sweep - Math.PI / 2) * usable,
    );
    ctx.stroke();

    ctx.fillStyle = "rgba(210, 246, 255, 0.9)";
    ctx.beginPath();
    ctx.arc(cx, cy, 2.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawPlane(ctx, x, y, track, color, heavy, selected) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(((track || 0) * Math.PI) / 180);
    ctx.fillStyle = color;
    ctx.strokeStyle = selected ? "#fff6d8" : "rgba(4, 10, 18, 0.55)";
    ctx.lineWidth = selected ? 1.4 : 0.8;
    ctx.beginPath();
    ctx.moveTo(0, -8.2);
    ctx.lineTo(1.5, -2.2);
    ctx.lineTo(7.4, 1.1);
    ctx.lineTo(7.4, 2.5);
    ctx.lineTo(1.4, 1.3);
    ctx.lineTo(1.1, 5.4);
    ctx.lineTo(3.1, 7.1);
    ctx.lineTo(3.1, 8.1);
    ctx.lineTo(0, 7.1);
    ctx.lineTo(-3.1, 8.1);
    ctx.lineTo(-3.1, 7.1);
    ctx.lineTo(-1.1, 5.4);
    ctx.lineTo(-1.4, 1.3);
    ctx.lineTo(-7.4, 2.5);
    ctx.lineTo(-7.4, 1.1);
    ctx.lineTo(-1.5, -2.2);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    if (heavy) {
      ctx.shadowColor = "rgba(240, 193, 77, 0.55)";
      ctx.shadowBlur = 8;
      ctx.stroke();
    }
    ctx.restore();
  }

  function interpolated(ac, now) {
    const ageSec = Math.max(0, (now - ac.fixAt) / 1000);
    if (ac.onGround || !ac.gs || !Number.isFinite(ac.track) || ageSec > 20) {
      return { lat: ac.lat, lon: ac.lon };
    }
    const dist = (ac.gs * ageSec) / 3600;
    return destination(ac.lat, ac.lon, ac.track, dist);
  }

  function visibleAircraft(now) {
    const c = center();
    const list = [];
    for (const ac of state.aircraft.values()) {
      const pos = interpolated(ac, now);
      const dist = haversineNm(c.lat, c.lon, pos.lat, pos.lon);
      if (dist > state.rangeNm * 1.02) continue;
      const pt = project(pos.lat, pos.lon);
      list.push({ ac, pos, dist, pt });
    }
    return list;
  }

  function pickAuto(list) {
    const airborne = list.filter((item) => !item.ac.onGround);
    if (!airborne.length) return null;
    const overhead = airborne
      .filter((item) => item.dist <= 6)
      .sort((a, b) => a.dist - b.dist)[0];
    if (overhead) return overhead.ac.hex;
    const heavy = airborne
      .filter((item) => RadarTypes.isHeavy(item.ac))
      .sort((a, b) => a.dist - b.dist)[0];
    if (heavy) return heavy.ac.hex;
    return airborne.sort((a, b) => a.dist - b.dist)[0].ac.hex;
  }

  function selectedHex(list) {
    if (state.pinnedHex && list.some((item) => item.ac.hex === state.pinnedHex)) {
      return state.pinnedHex;
    }
    // Unattended displays keep highlighting the closest overhead or heavy flight.
    return pickAuto(list);
  }

  function drawAircraft(ctx, list, selected) {
    const labels = [];
    for (const item of list) {
      const heavy = RadarTypes.isHeavy(item.ac);
      const color = heavy ? "#f0c14d" : "#7ee7ff";
      const isSel = item.ac.hex === selected;
      drawPlane(ctx, item.pt.x, item.pt.y, item.ac.track, color, heavy, isSel);
      if (item.ac.onGround && !isSel) continue;
      labels.push({
        text: callsignOf(item.ac),
        x: item.pt.x + 9,
        y: item.pt.y - 8,
        color: heavy ? "#f3d27a" : "rgba(236, 246, 255, 0.92)",
        selected: isSel,
        dist: item.dist,
      });
    }

    labels.sort((a, b) => Number(b.selected) - Number(a.selected) || a.dist - b.dist);
    const fontSize = state.size < 420 ? 10 : 11;
    ctx.font = `650 ${fontSize}px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif`;
    ctx.textBaseline = "middle";
    const placed = [];
    for (const label of labels) {
      const w = ctx.measureText(label.text).width;
      const box = { x: label.x, y: label.y - fontSize / 2, w, h: fontSize + 2 };
      const hits = placed.some(
        (other) =>
          !(
            box.x + box.w < other.x ||
            other.x + other.w < box.x ||
            box.y + box.h < other.y ||
            other.y + other.h < box.y
          ),
      );
      if (hits && !label.selected) continue;
      placed.push(box);
      ctx.fillStyle = "rgba(4, 10, 18, 0.55)";
      ctx.fillText(label.text, label.x + 0.6, label.y + 0.6);
      ctx.fillStyle = label.color;
      ctx.fillText(label.text, label.x, label.y);
    }
  }

  function updateCallout(list, selected, now) {
    const item = list.find((entry) => entry.ac.hex === selected);
    if (!item) {
      els.callout.hidden = true;
      state.autoHex = null;
      return;
    }
    state.autoHex = selected;
    const ac = item.ac;
    const heavy = RadarTypes.isHeavy(ac);
    const overhead = !ac.onGround && item.dist <= 3;
    const name = callsignOf(ac);
    els.calloutTitle.textContent = overhead
      ? `Overhead: ${name}`
      : heavy
        ? `Heavy: ${name}`
        : name;
    els.calloutType.textContent = RadarTypes.typeName(ac.t);
    els.calloutAltHdg.textContent = `${formatAlt(ac)}  ${formatHdg(ac.track)}`;
    els.calloutSpdDist.textContent = `${Math.round(ac.gs || 0)} kt  ${item.dist < 10 ? item.dist.toFixed(1) : Math.round(item.dist)} NM`;
    const route = state.routes[ac.flight];
    if (route?.origin && route?.dest) {
      els.calloutRoute.hidden = false;
      els.calloutRoute.textContent = `${route.origin} > ${route.dest}`;
    } else {
      els.calloutRoute.hidden = true;
      els.calloutRoute.textContent = "";
    }

    const size = state.size;
    const boxW = Math.min(190, size * 0.46);
    const boxH = route ? 92 : 76;
    let left = item.pt.x + 14;
    let top = item.pt.y + 12;
    if (left + boxW > size * 0.9) left = item.pt.x - boxW - 12;
    if (top + boxH > size * 0.82) top = item.pt.y - boxH - 10;
    left = Math.max(size * 0.08, Math.min(left, size * 0.9 - boxW));
    top = Math.max(size * 0.16, Math.min(top, size * 0.78 - boxH));
    els.callout.style.left = `${left}px`;
    els.callout.style.top = `${top}px`;
    els.callout.hidden = false;
    void now;
  }

  function render(now) {
    resize();
    if (state.mapDirty) {
      drawMap();
      state.mapDirty = false;
    }
    const size = state.size;
    radarCtx.clearRect(0, 0, size, size);
    drawRings(radarCtx, size, now);
    const list = visibleAircraft(now);
    const selected = selectedHex(list);
    radarCtx.save();
    radarCtx.beginPath();
    radarCtx.arc(size / 2, size / 2, size / 2 - 1, 0, Math.PI * 2);
    radarCtx.clip();
    drawAircraft(radarCtx, list, selected);
    radarCtx.restore();
    updateCallout(list, selected, now);
    els.countPill.textContent = `✈ ${list.length}`;
    els.clockPill.textContent = formatClock();
  }

  function loop(now) {
    render(now);
    state.raf = requestAnimationFrame(loop);
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(poll, state.pollDelay);
  }

  // Static GitHub Pages build: no Node server. adsb.lol / adsb.fi send no CORS
  // headers, so live positions come through the free cors.dev relay, which echoes
  // the page origin. Only real ADS-B data is shown; nothing is simulated.
  const CORS_RELAY = "https://proxy.cors.dev/";
  const FEEDS = [
    {
      name: "adsb.lol",
      url: (lat, lon, dist) => `${CORS_RELAY}https://api.adsb.lol/v2/lat/${lat}/lon/${lon}/dist/${dist}`,
    },
    {
      name: "adsb.fi",
      url: (lat, lon, dist) => `${CORS_RELAY}https://opendata.adsb.fi/api/v3/lat/${lat}/lon/${lon}/dist/${dist}`,
    },
  ];

  function normalizeAircraft(raw) {
    if (!raw || typeof raw !== "object") return null;
    const lat = Number(raw.lat);
    const lon = Number(raw.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const seenPos = Number(raw.seen_pos ?? raw.seen ?? 0);
    if (Number.isFinite(seenPos) && seenPos > 45) return null;
    const altBaro = raw.alt_baro;
    const onGround = altBaro === "ground" || raw.alt_geom === "ground";
    const alt = onGround
      ? 0
      : Number.isFinite(Number(altBaro))
        ? Number(altBaro)
        : Number.isFinite(Number(raw.alt_geom))
          ? Number(raw.alt_geom)
          : null;
    const track = Number.isFinite(Number(raw.track))
      ? Number(raw.track)
      : Number.isFinite(Number(raw.true_heading))
        ? Number(raw.true_heading)
        : Number.isFinite(Number(raw.mag_heading))
          ? Number(raw.mag_heading)
          : Number.isFinite(Number(raw.nav_heading))
            ? Number(raw.nav_heading)
            : null;
    return {
      hex: String(raw.hex || "").toLowerCase(),
      flight: String(raw.flight || "").trim(),
      r: String(raw.r || "").trim(),
      t: String(raw.t || "").trim().toUpperCase(),
      category: String(raw.category || "").trim().toUpperCase(),
      lat,
      lon,
      alt,
      onGround,
      gs: Number.isFinite(Number(raw.gs)) ? Number(raw.gs) : 0,
      track,
      baroRate: Number.isFinite(Number(raw.baro_rate)) ? Number(raw.baro_rate) : null,
      squawk: raw.squawk ? String(raw.squawk) : "",
      seen: Number.isFinite(Number(raw.seen)) ? Number(raw.seen) : 0,
    };
  }

  async function fetchLiveAircraft(lat, lon, dist, signal) {
    const errors = [];
    const order = FEEDS.map((_, i) => (i + (state.feedIndex || 0)) % FEEDS.length);
    for (const i of order) {
      const feed = FEEDS[i];
      try {
        const res = await fetch(feed.url(lat, lon, dist), { cache: "no-store", signal });
        if (!res.ok) {
          errors.push(`${feed.name} HTTP ${res.status}`);
          continue;
        }
        const data = await res.json();
        const list = Array.isArray(data?.ac) ? data.ac : Array.isArray(data?.aircraft) ? data.aircraft : null;
        if (!list) {
          errors.push(`${feed.name} bad payload`);
          continue;
        }
        state.feedIndex = i;
        return { source: feed.name, aircraft: list.map(normalizeAircraft).filter(Boolean) };
      } catch (err) {
        if (err.name === "AbortError") throw err;
        errors.push(`${feed.name} ${err.message || "error"}`);
      }
    }
    state.feedIndex = 0;
    throw new Error(errors.join("; ") || "all ADS-B feeds failed");
  }

  async function poll() {
    if (state.fetching) {
      schedulePoll();
      return;
    }
    state.fetching = true;
    const c = center();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const data = await fetchLiveAircraft(c.lat, c.lon, state.rangeNm, ctrl.signal);
      const now = Date.now();
      const next = new Map();
      for (const raw of data.aircraft || []) {
        const prev = state.aircraft.get(raw.hex);
        next.set(raw.hex, {
          ...raw,
          fixAt: now,
          lat: raw.lat,
          lon: raw.lon,
          prevLat: prev ? interpolated(prev, now).lat : raw.lat,
          prevLon: prev ? interpolated(prev, now).lon : raw.lon,
        });
      }
      state.aircraft = next;
      state.lastOkAt = now;
      state.live = true;
      state.lastError = "";
      state.source = data.source || "";
      state.failCount = 0;
      state.pollDelay = POLL_MS;
      setLiveStatus("ok", "Live");
      els.attrib.textContent = state.mapOn
        ? `© OpenStreetMap contributors · ADS-B ${state.source || "adsb.lol"}`
        : `ADS-B ${state.source || "adsb.lol"}`;
      enrichRoutes([...next.values()]);
    } catch (err) {
      state.live = false;
      state.failCount += 1;
      state.pollDelay = Math.min(15000, POLL_MS * Math.min(state.failCount, 3));
      state.lastError = err.name === "AbortError" ? "timeout" : err.message || "feed error";
      const age = Date.now() - state.lastOkAt;
      if (state.lastOkAt && age < 45000) {
        setLiveStatus("warn", "Reconnecting");
      } else {
        setLiveStatus("bad", "Offline");
        if (age >= 45000) state.aircraft = new Map();
      }
    } finally {
      clearTimeout(timer);
      state.fetching = false;
      schedulePoll();
    }
  }

  // Route labels (origin > destination) from adsbdb, which allows browser CORS.
  const routeMisses = new Map();
  let routesBusy = false;

  async function lookupRoute(callsign) {
    try {
      const res = await fetch(`https://api.adsbdb.com/v0/callsign/${encodeURIComponent(callsign)}`, {
        cache: "no-store",
      });
      if (res.status === 404) return null;
      if (!res.ok) return undefined;
      const data = await res.json();
      const fr = data?.response?.flightroute;
      const origin = fr?.origin?.iata_code || fr?.origin?.icao_code;
      const dest = fr?.destination?.iata_code || fr?.destination?.icao_code;
      if (origin && dest) return { origin, dest };
      return null;
    } catch {
      return undefined;
    }
  }

  async function enrichRoutes(aircraft) {
    if (routesBusy) return;
    const c = center();
    const now = Date.now();
    const planes = aircraft
      .filter((ac) => ac.flight && !state.routes[ac.flight])
      .filter((ac) => {
        const miss = routeMisses.get(ac.flight);
        return !miss || now - miss > 30 * 60 * 1000;
      })
      .filter((ac) => /^[A-Z]{3}[0-9][A-Z0-9]{0,4}$/.test(ac.flight) || ac.flight.length >= 3)
      .sort((a, b) => {
        const da = haversineNm(c.lat, c.lon, a.lat, a.lon);
        const db = haversineNm(c.lat, c.lon, b.lat, b.lon);
        return da - db;
      })
      .slice(0, 6);
    if (!planes.length) return;
    routesBusy = true;
    try {
      await Promise.all(
        planes.map(async (ac) => {
          const route = await lookupRoute(ac.flight);
          if (route) state.routes[ac.flight] = route;
          else if (route === null) routeMisses.set(ac.flight, Date.now());
        }),
      );
      const keys = Object.keys(state.routes);
      if (keys.length > 240) {
        for (const key of keys.slice(0, keys.length - 180)) delete state.routes[key];
      }
    } finally {
      routesBusy = false;
    }
  }

  function nearestAircraft(x, y, now) {
    const list = visibleAircraft(now);
    let best = null;
    let bestDist = 22;
    for (const item of list) {
      const d = Math.hypot(item.pt.x - x, item.pt.y - y);
      if (d < bestDist) {
        best = item;
        bestDist = d;
      }
    }
    return best;
  }

  function scopePoint(event) {
    const rect = els.scope.getBoundingClientRect();
    const src = event.changedTouches ? event.changedTouches[0] : event;
    return { x: src.clientX - rect.left, y: src.clientY - rect.top };
  }

  function onScopePointer(event) {
    if (event.target.closest("button")) return;
    const pt = scopePoint(event);
    const hit = nearestAircraft(pt.x, pt.y, Date.now());
    if (hit) {
      state.pinnedHex = hit.ac.hex;
    } else {
      state.pinnedHex = null;
    }
  }

  function setCenter(id) {
    if (!CENTERS[id] || state.centerId === id) return;
    state.centerId = id;
    state.pinnedHex = null;
    state.mapDirty = true;
    els.centerPhx.classList.toggle("active", id === "phx");
    els.centerTempe.classList.toggle("active", id === "tempe");
    poll();
  }

  function cycleRange() {
    const idx = RANGES.indexOf(state.rangeNm);
    state.rangeNm = RANGES[(idx + 1) % RANGES.length];
    els.rangeBtn.textContent = `${state.rangeNm} NM`;
    state.mapDirty = true;
    poll();
  }

  function toggleMap() {
    state.mapOn = !state.mapOn;
    els.mapBtn.setAttribute("aria-pressed", String(state.mapOn));
    state.mapDirty = true;
    els.attrib.textContent = state.mapOn
      ? `© OpenStreetMap contributors · ADS-B ${state.source || "adsb.lol"}`
      : `ADS-B ${state.source || "adsb.lol"}`;
  }

  async function toggleDarkRoom() {
    state.darkRoom = !state.darkRoom;
    els.room.classList.toggle("dark-room", state.darkRoom);
    els.fullscreenBtn.setAttribute("aria-pressed", String(state.darkRoom));
    els.fullscreenBtn.textContent = state.darkRoom ? "Exit dark room" : "Dark room";
    try {
      if (state.darkRoom && !document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else if (!state.darkRoom && document.fullscreenElement) {
        await document.exitFullscreen();
      }
    } catch {
      // Fullscreen can be blocked; the dark-room layout still applies.
    }
    state.mapDirty = true;
  }

  function bind() {
    els.mapBtn.addEventListener("click", toggleMap);
    els.rangeBtn.addEventListener("click", cycleRange);
    els.centerPhx.addEventListener("click", () => setCenter("phx"));
    els.centerTempe.addEventListener("click", () => setCenter("tempe"));
    els.fullscreenBtn.addEventListener("click", toggleDarkRoom);
    els.scope.addEventListener("click", onScopePointer);
    window.addEventListener("resize", () => {
      state.mapDirty = true;
      resize();
    });
    document.addEventListener("fullscreenchange", () => {
      if (!document.fullscreenElement && state.darkRoom) {
        state.darkRoom = false;
        els.room.classList.remove("dark-room");
        els.fullscreenBtn.setAttribute("aria-pressed", "false");
        els.fullscreenBtn.textContent = "Dark room";
      }
      state.mapDirty = true;
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "m" || event.key === "M") toggleMap();
      if (event.key === "r" || event.key === "R") cycleRange();
      if (event.key === "f" || event.key === "F") toggleDarkRoom();
    });
  }

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    });
  }

  bind();
  resize();
  poll();
  requestAnimationFrame(loop);
})();
