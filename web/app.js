/* IndiaBusAtlas — Pan-India 20-Year EV Transition Simulator (2026-2045)
 * Renders all 36 official Indian state polygons, 3,050 road-snapped national corridors,
 * and Top 40 NH Swap & Daytime-Solar Hubs, while recalculating 26-state TCO live.
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  const REGIONS = {
    all: { minLat: 7.5, maxLat: 36.2, minLon: 68.0, maxLon: 97.4 },
    south: { minLat: 8.0, maxLat: 20.0, minLon: 73.5, maxLon: 85.0 },
    west: { minLat: 15.0, maxLat: 25.0, minLon: 68.2, maxLon: 80.8 },
    north: { minLat: 23.0, maxLat: 32.5, minLon: 72.5, maxLon: 84.8 },
    himalayas: { minLat: 27.0, maxLat: 36.0, minLon: 73.0, maxLon: 96.5 },
    east: { minLat: 18.5, maxLat: 29.5, minLon: 83.0, maxLon: 97.2 },
  };

  // Smooth year ramp fraction (0..1) for each phase P1..P4 at a given year
  function phaseProgress(phase, yr) {
    const win = { 1: [2026, 2029], 2: [2030, 2034], 3: [2035, 2039], 4: [2040, 2045] }[phase];
    if (yr < win[0]) return 0;
    if (yr >= win[1]) return 1;
    return (yr - win[0] + 1) / (win[1] - win[0] + 1);
  }

  function defaultCapexForYear(yr) {
    if (yr <= 2026) return 135;
    if (yr <= 2030) return Math.round(135 - (yr - 2026) * 9.75);
    if (yr <= 2035) return Math.round(96 - (yr - 2030) * 3.6);
    if (yr <= 2040) return Math.round(78 - (yr - 2035) * 2.0);
    return 65;
  }

  const LIFE_YEARS = 12;
  const OP_DAYS = 320;
  const DIESEL_CAPEX_LAKH = 48.0;

  // Map GeoJSON state names from IndiaRailSim to our GTFS state slugs
  function normStateName(n) {
    return (n || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z]/g, '');
  }

  const state = {
    data: null,
    states: [],
    stateBySlug: new Map(),
    stateByNormName: new Map(),
    corridors: [],
    hubs: [],
    geoStates: [],
    geoOutline: [],
    computedStates: [],

    year: 2030,
    playingYear: false,
    phaseFilter: 0,
    hillOnly: false,
    covMode: false,
    showSwapHubs: true,
    showStateLabels: true,
    selectedStateSlug: null,
    selectedHubIdx: null,
    stateQuery: '',
    stateSort: 'buses',
    theme: 'dark',

    params: {
      evCapexLakh: 96,
      rangeKm: 300,
      dieselPrice: 92,
      tariff: 5.2,
      frictionPct: 5,
      solar: true,
      swap: false,
      chai: true,
      secondLife: true,
      hillRegen: true,
      gccSupport: false,
    },

    cam: { cx: 81.5, cy: 21.8, zoom: 1.0 },
    drag: null,
  };

  // Equirectangular projection tuned for India (~22 deg N)
  const COS_LAT = Math.cos(22.0 * Math.PI / 180);
  const canvas = $('mapCanvas');
  const ctx = canvas.getContext('2d');
  let W = 800, H = 600, DPR = 1;

  function baseScale() {
    return Math.min((W - 44) / (29.8 * COS_LAT), (H - 72) / 29.5);
  }
  function project(lat, lon) {
    const s = baseScale() * state.cam.zoom;
    return [
      W * 0.5 + (lon - state.cam.cx) * COS_LAT * s,
      H * 0.5 - (lat - state.cam.cy) * s,
    ];
  }
  function fitBox(box) {
    state.cam.cx = (box.minLon + box.maxLon) / 2;
    state.cam.cy = (box.minLat + box.maxLat) / 2;
    const spanX = Math.max(0.5, (box.maxLon - box.minLon) * COS_LAT);
    const spanY = Math.max(0.5, box.maxLat - box.minLat);
    const targetScale = Math.min((W - 90) / spanX, (H - 110) / spanY);
    state.cam.zoom = Math.max(0.75, Math.min(20, targetScale / baseScale()));
  }
  function resizeCanvas() {
    const rect = $('mapStage').getBoundingClientRect();
    DPR = Math.min(2, window.devicePixelRatio || 1);
    W = Math.max(200, Math.floor(rect.width));
    H = Math.max(200, Math.floor(rect.height));
    canvas.width = W * DPR;
    canvas.height = H * DPR;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  }

  // Recompute dynamic EV vs Diesel TCO for all 26 states under current sliders
  function computeStateEcon(s) {
    const p = state.params;
    const fric = 1.0 + p.frictionPct / 100.0;
    const yr = state.year;

    // Respect state-relative diesel & electricity deltas around the user's slider
    const stDiesel = Math.max(72, p.dieselPrice + (s.diesel_p - 92.0));
    const baseTariff = Math.max(3.5, p.tariff + (s.solar_t - 5.2) * 0.6);
    const effTariff = p.solar ? Math.max(3.4, baseTariff * 0.82) : Math.max(4.5, baseTariff * 1.18);

    const hillShare = s.buses > 0 ? (s.hill_buses / s.buses) : 0;
    const urbanShare = s.buses > 0 ? (s.urban_buses / s.buses) : 0;
    const kbd = s.buses > 0 ? Math.min(400, Math.max(175, s.daily_km / s.buses)) : 250;
    const lifeKm = kbd * OP_DAYS * LIFE_YEARS;

    // Diesel TCO calibrated to MoRTH audited per-SRTU KMPL!
    const baseKmpl = s.audited_kmpl || 4.8;
    const dKmpl = Math.max(2.9, baseKmpl * (1 - 0.16 * hillShare));
    const dFuel = stDiesel / dKmpl;
    const dMaint = 9.6 * (1 - hillShare) + 11.8 * hillShare;
    const dCapex = (DIESEL_CAPEX_LAKH * 1e5) / lifeKm;
    const dTco = dFuel + dMaint + dCapex;

    // Active electrified buses/km across P1..P4 at current year (respecting phaseFilter)
    let elecBuses = 0, elecRoutes = 0, elecDkm = 0;
    let totalBuses = 0, totalRoutes = 0;
    const pElecBuses = [0, 0, 0, 0];

    let wEvCapexLakh = 0;
    let baasKm = 0;

    for (let pi = 0; pi < 4; pi++) {
      const ph = pi + 1;
      if (state.phaseFilter !== 0 && state.phaseFilter !== ph) continue;
      const pb = s.p_buses[pi];
      const pr = s.p_routes[pi];
      const pk = s.p_dkm[pi];
      totalBuses += pb;
      totalRoutes += pr;

      const prog = phaseProgress(ph, yr);
      const eb = Math.round(pb * prog);
      const er = Math.round(pr * prog);
      const ek = pk * prog;
      pElecBuses[pi] = eb;
      elecBuses += eb;
      elecRoutes += er;
      elecDkm += ek;

      let capL = p.evCapexLakh;
      if (ph === 3) {
        if (p.secondLife) capL *= 0.68;
        else if (p.chai) capL *= 0.78;
      } else if (ph === 4 && !p.swap) {
        capL *= 1.16;
      }
      wEvCapexLakh += capL * eb;
    }

    let avgEvCapexLakh = elecBuses > 0 ? (wEvCapexLakh / elecBuses) : p.evCapexLakh;
    avgEvCapexLakh *= (1 - urbanShare * 0.06);
    if (p.swap) {
      // Decouple battery on non-urban buses
      const nonUrban = 1 - urbanShare;
      avgEvCapexLakh = avgEvCapexLakh * (1 - 0.34 * nonUrban);
      baasKm = 4.4 * nonUrban * fric;
    }
    const adjEvCapexLakh = avgEvCapexLakh * fric;

    const flatKwh = 1.05 * urbanShare + 1.12 * (1 - urbanShare);
    const hillKwh = p.hillRegen ? (1.15 * 0.82) : 1.24;
    const evKwhKm = flatKwh * (1 - hillShare) + hillKwh * hillShare;
    const eEnergy = evKwhKm * effTariff;
    const eMaint = (4.7 - (p.hillRegen ? 0.3 * hillShare : 0)) * (1 + p.frictionPct * 0.005);
    const gccCredit = p.gccSupport ? (10.5 * urbanShare + 3.5 * (1 - urbanShare)) : 0;
    const eCapexKm = Math.max(0, (adjEvCapexLakh * 1e5) / lifeKm + baasKm - gccCredit);
    const eTco = eEnergy + eMaint + eCapexKm;

    const netSaveKm = dTco - eTco;
    const opexSaveKm = (dFuel + dMaint) - (eEnergy + eMaint + baasKm - gccCredit);
    const capexDiffRs = Math.max(0, (adjEvCapexLakh - DIESEL_CAPEX_LAKH) * 1e5);
    const annOpexSaveBus = opexSaveKm * kbd * OP_DAYS;
    const paybackYrs = capexDiffRs <= 0
      ? 0.5
      : (annOpexSaveBus > 0 ? Math.min(25, capexDiffRs / annOpexSaveBus) : 25);

    const annKm = elecDkm * OP_DAYS;
    const annNetCr = (netSaveKm * annKm) / 1e7;
    const annOpexCr = (opexSaveKm * annKm) / 1e7;
    const annDieselL = annKm / dKmpl;

    // Range fit scales smoothly with effective range slider + chai/swap tradeoffs
    const effRange = p.rangeKm + (p.chai ? 75 : 0) + (p.swap ? 190 : 0);
    let rangeRatio = s.under_300_pct / 100.0;
    if (effRange > 300) {
      rangeRatio = Math.min(0.995, rangeRatio + (1 - rangeRatio) * Math.min(1, (effRange - 300) / 220));
    } else if (effRange < 300) {
      rangeRatio = Math.max(0.45, rangeRatio * (effRange / 300));
    }

    return {
      s,
      totalBuses, totalRoutes,
      elecBuses, elecRoutes, elecDkm, pElecBuses,
      dFuel, dMaint, dCapex, dTco,
      eEnergy, eMaint, eCapexKm, eTco,
      netSaveKm, opexSaveKm, paybackYrs, adjEvCapexLakh,
      annNetCr, annOpexCr, annDieselL,
      rangeFitRoutes: Math.round(s.routes * rangeRatio),
      rangeFitPct: rangeRatio * 100,
      kbd,
    };
  }

  function recomputeAll() {
    state.computedStates = state.states.map(computeStateEcon);
    updateKPIsAndCharts();
    renderStateList();
    if (state.selectedStateSlug) renderStateDossier(state.selectedStateSlug);
    updateSelectionBanner();
    renderMap();
  }

  function updateKPIsAndCharts() {
    const scope = state.selectedStateSlug
      ? state.computedStates.filter((c) => c.s.slug === state.selectedStateSlug)
      : state.computedStates;

    let totB = 0, totR = 0, elecB = 0, elecR = 0, elecDkm = 0, rangeFitR = 0, allR = 0;
    let wKm = 0, sDF = 0, sDM = 0, sDC = 0, sEE = 0, sEM = 0, sEC = 0;
    let annNetCr = 0, annOpexCr = 0, annDieselL = 0, sPayB = 0, sCapB = 0;
    const pTot = [0, 0, 0, 0];
    const pElec = [0, 0, 0, 0];

    for (const c of scope) {
      totB += c.totalBuses;
      totR += c.totalRoutes;
      elecB += c.elecBuses;
      elecR += c.elecRoutes;
      elecDkm += c.elecDkm;
      rangeFitR += c.rangeFitRoutes;
      allR += c.s.routes;

      for (let pi = 0; pi < 4; pi++) {
        pTot[pi] += c.s.p_buses[pi];
        pElec[pi] += c.pElecBuses[pi];
      }

      const akm = c.elecDkm * OP_DAYS;
      wKm += akm;
      sDF += c.dFuel * akm; sDM += c.dMaint * akm; sDC += c.dCapex * akm;
      sEE += c.eEnergy * akm; sEM += c.eMaint * akm; sEC += c.eCapexKm * akm;
      annNetCr += c.annNetCr;
      annOpexCr += c.annOpexCr;
      annDieselL += c.annDieselL;
      sPayB += c.paybackYrs * c.elecBuses;
      sCapB += c.adjEvCapexLakh * c.elecBuses;
    }

    const fleetPct = totB > 0 ? (100 * elecB / totB) : 0;
    const dF = wKm > 0 ? sDF / wKm : 23.0;
    const dM = wKm > 0 ? sDM / wKm : 9.8;
    const dC = wKm > 0 ? sDC / wKm : 4.6;
    const eE = wKm > 0 ? sEE / wKm : 5.5;
    const eM = wKm > 0 ? sEM / wKm : 4.7;
    const eC = wKm > 0 ? sEC / wKm : 9.2;
    const dTco = dF + dM + dC;
    const eTco = eE + eM + eC;
    const avgSave = dTco - eTco;
    const avgPayback = elecB > 0 ? sPayB / elecB : 0;
    const avgEvCapex = elecB > 0 ? sCapB / elecB : state.params.evCapexLakh;
    const capGap = avgEvCapex - DIESEL_CAPEX_LAKH;
    const effRange = state.params.rangeKm + (state.params.chai ? 75 : 0) + (state.params.swap ? 190 : 0);
    const rangePct = allR > 0 ? (100 * rangeFitR / allR) : 0;

    const dieselML = annDieselL / 1e6;
    const co2Factor = state.params.solar ? 0.82 : 0.62;
    const co2Mt = (annDieselL * 2.68 * co2Factor) / 1e9; // Million tonnes CO2/yr

    const scopeTag = state.selectedStateSlug ? state.stateBySlug.get(state.selectedStateSlug).name : 'India (32 States)';
    $('kElecLbl').textContent = `${scopeTag} · by ${state.year}`;
    $('kElec').textContent = `${elecB.toLocaleString()} buses`;
    $('kElecSub').textContent = `${elecR.toLocaleString()}/${totR.toLocaleString()} routes · ${fleetPct.toFixed(1)}% fleet`;

    $('kTco').textContent = `₹${eTco.toFixed(1)} vs ₹${dTco.toFixed(1)}/km`;
    $('kTcoSub').textContent = avgSave >= 0
      ? `EV saves ₹${avgSave.toFixed(1)}/km net (incl. CapEx)`
      : `EV costs +₹${Math.abs(avgSave).toFixed(1)}/km net`;

    $('kSave').textContent = `${annNetCr >= 0 ? '+' : ''}₹${Math.round(annNetCr).toLocaleString()} Cr/yr`;
    $('kSave').className = `kv ${annNetCr >= 0 ? 'good' : ''}`;
    $('kSaveSub').textContent = `Raw fuel+maint OpEx: ₹${Math.round(annOpexCr).toLocaleString()} Cr/yr`;

    $('kPayback').textContent = `${capGap >= 0 ? '+' : ''}₹${capGap.toFixed(0)}L · ${avgPayback.toFixed(1)} yrs`;
    $('kPaybackSub').textContent = `EV ₹${avgEvCapex.toFixed(0)}L vs Local Diesel ₹${DIESEL_CAPEX_LAKH}L`;

    $('kRangeLbl').textContent = `Range Fit (${effRange} km eff.)`;
    $('kRange').textContent = `${rangeFitR.toLocaleString()} (${rangePct.toFixed(1)}%)`;
    $('kRangeSub').textContent = `of ${allR.toLocaleString()} mapped routes`;

    $('kSide').textContent = dieselML >= 1000 ? `${(dieselML / 1000).toFixed(2)}B L/yr` : `${dieselML.toFixed(0)}M L/yr`;
    $('kSideSub').textContent = `~${co2Mt.toFixed(2)} Mt CO2/yr (secondary side effect)`;

    $('capexGapTag').textContent = `Gap: ${state.params.evCapexLakh >= DIESEL_CAPEX_LAKH ? '+' : ''}₹${(state.params.evCapexLakh - DIESEL_CAPEX_LAKH).toFixed(0)}L`;
    $('rangeFitHint').textContent = `${rangePct.toFixed(1)}% fit (${effRange} km eff.)`;
    $('dieselFuelHint').textContent = `₹${(state.params.dieselPrice / 4.0).toFixed(1)}/km flat · ₹${(state.params.dieselPrice / 3.3).toFixed(1)} hill`;

    // Phase Progress Dock
    $('dockYearPct').textContent = `${fleetPct.toFixed(0)}% by ${state.year}`;
    const pCols = ['var(--p1)', 'var(--p2)', 'var(--p3)', 'var(--p4)'];
    const pLbls = ['P1', 'P2', 'P3', 'P4'];
    $('phaseBars').innerHTML = [0, 1, 2, 3].map((pi) => {
      const pct = pTot[pi] > 0 ? Math.round(100 * pElec[pi] / pTot[pi]) : 0;
      const active = state.phaseFilter === pi + 1 ? ' active' : '';
      return `<div class="ph-col${active}" data-dock-p="${pi + 1}" title="${pLbls[pi]}: ${pElec[pi].toLocaleString()}/${pTot[pi].toLocaleString()} buses (${pct}%)">
        <div class="ph-track"><div class="ph-fill" style="height:${pct}%;background:${pCols[pi]}"></div></div>
        <span class="ph-lbl">${pLbls[pi]}</span>
      </div>`;
    }).join('');
    $('phaseBars').querySelectorAll('[data-dock-p]').forEach((el) => {
      el.onclick = () => {
        const ph = Number(el.dataset.dockP);
        state.phaseFilter = state.phaseFilter === ph ? 0 : ph;
        syncPhaseChips();
        recomputeAll();
      };
    });

    // TCO Stack Bars
    const maxBar = Math.max(dTco, eTco, 1);
    $('tcoDeltaTag').textContent = avgSave >= 0 ? `EV −₹${avgSave.toFixed(1)}/km` : `EV +₹${Math.abs(avgSave).toFixed(1)}/km`;
    $('tcoStack').innerHTML = `
      <div class="stack-row">
        <div class="stack-head"><span>Local Diesel Bus</span><b class="mono">₹${dTco.toFixed(1)}/km</b></div>
        <div class="stack-bar">
          <div class="stack-seg" style="width:${(100 * dF / maxBar).toFixed(1)}%;background:#F59E0B"></div>
          <div class="stack-seg" style="width:${(100 * dM / maxBar).toFixed(1)}%;background:#818CF8"></div>
          <div class="stack-seg" style="width:${(100 * dC / maxBar).toFixed(1)}%;background:#64748B"></div>
        </div>
        <div class="ctrl-hint"><span>Fuel ₹${dF.toFixed(1)} · Maint ₹${dM.toFixed(1)} · CapEx ₹${dC.toFixed(1)}</span></div>
      </div>
      <div class="stack-row">
        <div class="stack-head"><span>Electric Bus (${state.year})</span><b class="mono" style="color:var(--accent)">₹${eTco.toFixed(1)}/km</b></div>
        <div class="stack-bar">
          <div class="stack-seg" style="width:${(100 * eE / maxBar).toFixed(1)}%;background:#2DD4BF"></div>
          <div class="stack-seg" style="width:${(100 * eM / maxBar).toFixed(1)}%;background:#818CF8"></div>
          <div class="stack-seg" style="width:${(100 * eC / maxBar).toFixed(1)}%;background:#64748B"></div>
        </div>
        <div class="ctrl-hint"><span>Energy ₹${eE.toFixed(1)} · Maint ₹${eM.toFixed(1)} · CapEx/BaaS ₹${eC.toFixed(1)}</span></div>
      </div>
    `;

    const avgKbd = elecB > 0 ? Math.min(360, Math.max(185, elecDkm / elecB)) : 265;
    renderCashflowChart(avgEvCapex, dF + dM, eE + eM + (state.params.swap ? 3.0 : 0), avgKbd);
  }

  function renderCashflowChart(evCapexLakh, dOpexKm, eOpexKm, avgKbd) {
    const svg = $('cashflowSvg');
    const annKm = avgKbd * OP_DAYS;
    const dPts = [], ePts = [];
    for (let y = 0; y <= LIFE_YEARS; y++) {
      dPts.push(DIESEL_CAPEX_LAKH + (dOpexKm * annKm * y) / 1e5);
      ePts.push(evCapexLakh + (eOpexKm * annKm * y) / 1e5);
    }
    const maxY = Math.max(dPts[LIFE_YEARS], ePts[LIFE_YEARS], 100) * 1.08;
    const padL = 40, padR = 14, padT = 14, padB = 22;
    const cw = 380 - padL - padR, ch = 148 - padT - padB;
    const sx = (y) => padL + (y / LIFE_YEARS) * cw;
    const sy = (v) => padT + ch - (v / maxY) * ch;
    const poly = (pts) => pts.map((v, y) => `${sx(y).toFixed(1)},${sy(v).toFixed(1)}`).join(' ');

    const annSaveL = ((dOpexKm - eOpexKm) * annKm) / 1e5;
    const beY = annSaveL > 0 ? Math.max(0, (evCapexLakh - DIESEL_CAPEX_LAKH) / annSaveL) : null;
    const lifeSave = dPts[LIFE_YEARS] - ePts[LIFE_YEARS];

    $('breakevenTag').textContent = beY !== null && beY <= LIFE_YEARS
      ? `Breakeven: Yr ${beY.toFixed(1)} · Net +₹${Math.round(lifeSave)}L`
      : (lifeSave > 0 ? `Net +₹${Math.round(lifeSave)}L` : 'No 12-yr breakeven');

    const grid = [0, 0.5, 1].map((f) => {
      const val = Math.round(maxY * f);
      const yy = sy(val);
      return `<line x1="${padL}" y1="${yy.toFixed(1)}" x2="${380 - padR}" y2="${yy.toFixed(1)}" stroke="var(--line)" stroke-dasharray="2,3"/>
        <text x="${padL - 5}" y="${(yy + 3).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="9" font-family="IBM Plex Mono">₹${val}L</text>`;
    }).join('');
    const xTicks = [0, 3, 6, 9, 12].map((y) =>
      `<text x="${sx(y).toFixed(1)}" y="${148 - 6}" text-anchor="middle" fill="var(--muted)" font-size="9" font-family="IBM Plex Mono">Y${y}</text>`
    ).join('');

    let beMark = '';
    if (beY !== null && beY > 0 && beY <= LIFE_YEARS) {
      const bx = sx(beY), by = sy(DIESEL_CAPEX_LAKH + (dOpexKm * annKm * beY) / 1e5);
      beMark = `<line x1="${bx.toFixed(1)}" y1="${by.toFixed(1)}" x2="${bx.toFixed(1)}" y2="${padT + ch}" stroke="var(--good)" stroke-dasharray="2,2"/>
        <circle cx="${bx.toFixed(1)}" cy="${by.toFixed(1)}" r="4" fill="var(--good)" stroke="var(--surface)" stroke-width="1.5"/>
        <text x="${Math.min(315, bx + 6).toFixed(1)}" y="${Math.max(22, by - 6).toFixed(1)}" fill="var(--good)" font-size="9.5" font-weight="600" font-family="IBM Plex Mono">Yr ${beY.toFixed(1)}</text>`;
    }

    svg.innerHTML = `${grid}${xTicks}
      <polyline points="${poly(dPts)}" fill="none" stroke="#F59E0B" stroke-width="2.2"/>
      <polyline points="${poly(ePts)}" fill="none" stroke="#2DD4BF" stroke-width="2.4"/>
      ${beMark}
      <text x="${380 - padR}" y="${Math.max(12, sy(dPts[LIFE_YEARS]) - 4).toFixed(1)}" text-anchor="end" fill="#F59E0B" font-size="9.5" font-weight="600" font-family="IBM Plex Mono">Diesel ₹${Math.round(dPts[LIFE_YEARS])}L</text>
      <text x="${380 - padR}" y="${Math.min(padT + ch - 2, sy(ePts[LIFE_YEARS]) + 11).toFixed(1)}" text-anchor="end" fill="#2DD4BF" font-size="9.5" font-weight="600" font-family="IBM Plex Mono">EV ₹${Math.round(ePts[LIFE_YEARS])}L</text>`;
  }

  // Tab 2: 26-State Scorecard
  function renderStateList() {
    const q = state.stateQuery.trim().toLowerCase();
    let list = state.computedStates.filter((c) => {
      if (!q) return true;
      return c.s.name.toLowerCase().includes(q) || c.s.srtu.toLowerCase().includes(q) || c.s.slug.includes(q);
    });
    const fmtK = (n) => n >= 100000 ? `${(n / 100000).toFixed(2)}L` : (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n || 0));
    const srt = state.stateSort;
    list.sort((a, b) => {
      if (srt === 'private') return (b.s.private_other_buses || 0) - (a.s.private_other_buses || 0);
      if (srt === 'pvt_share') return (b.s.private_share_pct || 0) - (a.s.private_share_pct || 0) || (b.s.private_other_buses || 0) - (a.s.private_other_buses || 0);
      if (srt === 'save') return b.annNetCr - a.annNetCr;
      if (srt === 'ebus') return (b.s.ebus_2026 || 0) - (a.s.ebus_2026 || 0);
      if (srt === 'climb') return (b.s.max_climb || 0) - (a.s.max_climb || 0);
      if (srt === 'kmpl') return (a.s.audited_kmpl || 5) - (b.s.audited_kmpl || 5);
      if (srt === 'routes') return b.s.routes - a.s.routes;
      if (srt === 'hill') return b.s.hill_buses - a.s.hill_buses;
      if (srt === 'under300') return b.s.under_300_pct - a.s.under_300_pct;
      return b.s.buses - a.s.buses;
    });

    $('stateListCount').textContent = `${list.length} of ${state.states.length} states / UTs`;
    $('stateList').innerHTML = list.map((c) => {
      const s = c.s;
      const sel = state.selectedStateSlug === s.slug ? ' selected' : '';
      const pvtTxt = `${fmtK(s.private_other_buses || 0)} pvt (${Math.round(s.private_share_pct || 0)}%)`;
      const badgeHtml = s.cov_tier === 'gap'
        ? `<span class="badge" style="border-color:var(--p4);color:var(--p4)">${Math.round(s.private_share_pct || 0)}% Private · No GTFS</span>`
        : `<span class="badge good">+₹${Math.round(c.annNetCr).toLocaleString()} Cr/yr</span>`;
      const metricsHtml = s.cov_tier === 'gap'
        ? `<span style="color:var(--p4);font-weight:600">${pvtTxt}</span><span>SRTU ${(s.official_fleet || 0).toLocaleString()}</span><span>${s.audited_kmpl} km/L</span><span>${(s.ebus_2026 || 0)} EV base</span>`
        : `<span>${s.audited_kmpl} km/L</span><span>${s.buses.toLocaleString()} GTFS</span><span style="color:var(--p3)">${pvtTxt}</span><span class="pos">₹${c.eTco.toFixed(1)} vs ₹${c.dTco.toFixed(1)}</span>${s.max_climb >= 300 ? `<span style="color:var(--hill)">+${s.max_climb.toLocaleString()}m DEM</span>` : ''}`;
      return `<div class="st-row${sel}" data-slug="${s.slug}">
        <div class="st-top">
          <span class="st-name">${esc(s.name)} <span class="muted" style="font-weight:500;font-size:11px">· ${esc(s.srtu)}</span></span>
          ${badgeHtml}
        </div>
        <div class="st-metrics">${metricsHtml}</div>
      </div>`;
    }).join('');

    $('stateList').querySelectorAll('.st-row').forEach((el) => {
      el.onclick = () => selectState(el.dataset.slug, true);
    });
  }

  function renderStateDossier(slug) {
    const box = $('stateDossier');
    const c = state.computedStates.find((x) => x.s.slug === slug);
    if (!c) { box.hidden = true; return; }
    const s = c.s;
    box.hidden = false;
    const mhDeepLink = slug === 'maharashtra'
      ? `<div style="margin-top:8px"><a href="https://mahabus.aih2o.workers.dev/ev" target="_blank" rel="noopener" class="pill-btn accent" style="display:inline-block;text-decoration:none">Open Full Maharashtra Deep-Dive &amp; Paper ↗</a></div>`
      : '';
    const pubPct = Math.max(0, 100 - (s.private_share_pct || 0));
    const pvtPct = s.private_share_pct || 0;
    const pvtRefBlock = `
      <div style="margin:8px 0;padding:8px 10px;border-radius:8px;background:rgba(245,158,11,0.08);border:1px solid rgba(245,158,11,0.28)">
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;margin-bottom:4px">
          <b style="color:var(--p3)">Total Registered Buses (Ref. Data)</b>
          <span class="mono" style="font-weight:600">${(s.total_reg_buses || 0).toLocaleString()}</span>
        </div>
        <div style="display:flex;height:6px;border-radius:4px;overflow:hidden;background:rgba(148,163,184,0.2);margin-bottom:5px">
          <div style="width:${pubPct.toFixed(1)}%;background:var(--accent)" title="Public SRTU ~${pubPct.toFixed(1)}%"></div>
          <div style="width:${pvtPct.toFixed(1)}%;background:var(--p3)" title="Private &amp; Other ~${pvtPct.toFixed(1)}%"></div>
        </div>
        <div class="mono" style="font-size:10.3px;display:flex;justify-content:space-between;margin-bottom:4px">
          <span style="color:var(--accent)">SRTU: ${(s.official_fleet || 0).toLocaleString()} (${pubPct.toFixed(1)}%)</span>
          <span style="color:var(--p3)">Private/Other: ${(s.private_other_buses || 0).toLocaleString()} (${pvtPct.toFixed(1)}%)</span>
        </div>
        <div class="muted" style="font-size:10.5px;line-height:1.35">
          ${esc(s.private_market_note || '')} <span class="mono" style="opacity:0.8">[${esc(s.reg_source || 'MoRTH RTYB')}]</span>
        </div>
      </div>
    `;
    box.innerHTML = `
      <div class="dossier-head">
        <div>
          <div class="dossier-title">${esc(s.name)} · ${esc(s.srtu)}</div>
          <div class="muted mono" style="font-size:10.7px">GTFS: ${s.routes.toLocaleString()} rts / ${s.buses.toLocaleString()} buses · Total Reg.: ${(s.total_reg_buses || 0).toLocaleString()}</div>
        </div>
        <button class="pill-btn" id="btnCloseState" style="padding:2px 8px;font-size:11px">✕</button>
      </div>
      <div class="dossier-badges">
        <span class="badge">MoRTH ${s.audited_kmpl} km/L</span>
        <span class="badge">SERC ₹${s.grid_t} / Solar ₹${s.solar_t}</span>
        <span class="badge good">2026 EV Base: ${(s.ebus_2026 || 0).toLocaleString()}</span>
        <span class="badge">≤300 km: ${s.under_300_pct}%</span>
        ${s.max_climb >= 250 ? `<span class="badge hill">DEM Peak +${s.max_climb.toLocaleString()}m (${s.max_elev.toLocaleString()}m elev)</span>` : ''}
      </div>
      ${pvtRefBlock}
      <table class="cmp-table">
        <thead><tr><th>Unit Cost (₹/km)</th><th>Local Diesel</th><th>Electric (${state.year})</th></tr></thead>
        <tbody>
          <tr><td>Fuel / Energy</td><td>₹${c.dFuel.toFixed(1)}</td><td>₹${c.eEnergy.toFixed(1)}</td></tr>
          <tr><td>Maintenance</td><td>₹${c.dMaint.toFixed(1)}</td><td>₹${c.eMaint.toFixed(1)}</td></tr>
          <tr><td>Amortized CapEx / BaaS</td><td>₹${c.dCapex.toFixed(1)}</td><td>₹${c.eCapexKm.toFixed(1)}</td></tr>
          <tr class="total"><td>Total TCO / km</td><td>₹${c.dTco.toFixed(1)}</td><td style="color:var(--accent)">₹${c.eTco.toFixed(1)}</td></tr>
        </tbody>
      </table>
      <div class="muted" style="font-size:10.9px;line-height:1.4">
        <b>DISCOM:</b> ${esc(s.discom || 'State DISCOM')} · <b>Coverage:</b> ${esc(s.coverage)}<br>
        <b>Phased Fleet:</b> P1 ${s.p_buses[0].toLocaleString()} · P2 ${s.p_buses[1].toLocaleString()} · P3 ${s.p_buses[2].toLocaleString()} · P4 ${s.p_buses[3].toLocaleString()} · Payback <b>${c.paybackYrs.toFixed(1)} yrs</b>
      </div>
      ${mhDeepLink}
    `;
    $('btnCloseState').onclick = clearSelection;
  }

  // Tab 3: Top 40 NH Swap Hubs
  function renderHubList() {
    $('hubList').innerHTML = state.hubs.map((h, idx) => {
      const active = state.selectedHubIdx === idx ? ' active' : '';
      const bays = Math.max(2, Math.min(20, Math.ceil(h.long_km_day / 18000)));
      const mw = (h.long_km_day * 0.000038).toFixed(1);
      return `<div class="hub-row${active}" data-hidx="${idx}">
        <div>
          <b>#${idx + 1} ${esc(h.name)} <span class="muted" style="font-weight:500">(${esc(h.state_name)})</span></b>
          <span class="sub">${h.corridors} long corridors · ~${bays} swap bays · ~${mw} MW solar</span>
        </div>
        <div class="hub-val">${(h.long_km_day / 1000).toFixed(0)}k km/d</div>
      </div>`;
    }).join('');
    $('hubList').querySelectorAll('.hub-row').forEach((el) => {
      el.onclick = () => selectHub(Number(el.dataset.hidx));
    });
  }

  function selectState(slug, zoomTo) {
    state.selectedStateSlug = state.selectedStateSlug === slug ? null : slug;
    state.selectedHubIdx = null;
    if (state.selectedStateSlug) {
      switchTab('states');
      if (zoomTo) {
        const s = state.stateBySlug.get(slug);
        if (s) fitBox({ minLat: s.lat - 3.2, maxLat: s.lat + 3.2, minLon: s.lon - 3.6, maxLon: s.lon + 3.6 });
      }
    } else {
      $('stateDossier').hidden = true;
    }
    renderHubList();
    recomputeAll();
  }

  function selectHub(idx) {
    state.selectedHubIdx = state.selectedHubIdx === idx ? null : idx;
    if (state.selectedHubIdx !== null) {
      const h = state.hubs[idx];
      fitBox({ minLat: h.lat - 2.4, maxLat: h.lat + 2.4, minLon: h.lon - 2.8, maxLon: h.lon + 2.8 });
    }
    renderHubList();
    updateSelectionBanner();
    renderMap();
  }

  function clearSelection() {
    state.selectedStateSlug = null;
    state.selectedHubIdx = null;
    $('stateDossier').hidden = true;
    renderHubList();
    recomputeAll();
  }

  function updateSelectionBanner() {
    const b = $('selBanner');
    const clr = $('btnClearSel');
    if (state.selectedStateSlug) {
      const s = state.stateBySlug.get(state.selectedStateSlug);
      b.hidden = false; clr.hidden = false;
      b.innerHTML = `<span>State Focus: <b>${esc(s.name)}</b> (${esc(s.srtu)}) · ${s.routes.toLocaleString()} routes · ${s.buses.toLocaleString()} buses</span><button id="bnClr">All India</button>`;
      $('bnClr').onclick = () => { clearSelection(); fitBox(REGIONS.all); renderMap(); };
    } else if (state.selectedHubIdx !== null) {
      const h = state.hubs[state.selectedHubIdx];
      b.hidden = false; clr.hidden = false;
      b.innerHTML = `<span>NH Swap Hub: <b>${esc(h.name)}</b> (${esc(h.state_name)}) · ${(h.long_km_day / 1000).toFixed(0)}k long-corridor km/d</span><button id="bnClr">Clear</button>`;
      $('bnClr').onclick = clearSelection;
    } else {
      b.hidden = true; clr.hidden = true;
    }
  }

  // Canvas Map Renderer (36 official Indian state polygons + 3,050 road corridors + 40 NH Swap Hubs)
  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function renderMap() {
    if (!state.data) return;
    const dark = state.theme === 'dark';
    const cSea = cssVar('--sea');
    const cLand = cssVar('--land');
    const cLandHi = cssVar('--land-hi');
    const cStroke = cssVar('--land-stroke');
    const cGrid = cssVar('--grid');
    const cInk = cssVar('--ink');
    const cAccent = cssVar('--accent');
    const cDiesel = cssVar('--diesel');
    const cHill = cssVar('--hill');
    const cSwap = cssVar('--swap');
    const pCols = ['', cssVar('--p1'), cssVar('--p2'), cssVar('--p3'), cssVar('--p4')];

    ctx.fillStyle = cSea;
    ctx.fillRect(0, 0, W, H);

    // Subtle Graticule
    ctx.strokeStyle = cGrid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let lon = 68; lon <= 98; lon += 4) {
      const [x1, y1] = project(6, lon);
      const [x2, y2] = project(38, lon);
      ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
    }
    for (let lat = 8; lat <= 36; lat += 4) {
      const [x1, y1] = project(lat, 66);
      const [x2, y2] = project(lat, 99);
      ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
    }
    ctx.stroke();

    // 1. Official 36 Indian State Polygons
    const selSlug = state.selectedStateSlug;
    for (let i = 0; i < state.geoStates.length; i++) {
      const gs = state.geoStates[i];
      const stData = state.stateByNormName.get(gs._norm);
      const isSel = stData && selSlug === stData.slug;
      const tier = stData ? stData.cov_tier : 'gap';

      ctx.beginPath();
      for (let r = 0; r < gs.r.length; r++) {
        const ring = gs.r[r];
        for (let k = 0; k < ring.length; k += 2) {
          const [x, y] = project(ring[k + 1] / 1000, ring[k] / 1000);
          if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.closePath();
      }
      if (state.covMode) {
        if (tier === 'high') ctx.fillStyle = dark ? 'rgba(45, 212, 191, 0.24)' : 'rgba(26, 107, 109, 0.22)';
        else if (tier === 'partial') ctx.fillStyle = dark ? 'rgba(245, 158, 11, 0.22)' : 'rgba(181, 129, 41, 0.22)';
        else ctx.fillStyle = dark ? 'rgba(251, 113, 133, 0.16)' : 'rgba(192, 85, 58, 0.16)';
      } else {
        ctx.fillStyle = isSel ? cLandHi : (tier === 'gap' ? (dark ? '#0E151E' : '#E0DAD0') : cLand);
      }
      ctx.fill();
      ctx.strokeStyle = isSel ? cAccent : cStroke;
      ctx.lineWidth = isSel ? 1.8 : 0.85;
      ctx.stroke();
    }

    // 2. Road-snapped National Corridors (3,050 across all 26 states)
    const yr = state.year;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 0; i < state.corridors.length; i++) {
      const c = state.corridors[i];
      if (state.phaseFilter !== 0 && c.p !== state.phaseFilter) continue;
      if (state.hillOnly && !c.h) continue;
      const dimByState = selSlug && c.st !== selSlug;

      const prog = phaseProgress(c.p, yr);
      // Deterministic threshold so routes illuminate progressively within each 5-yr phase window
      const fracSlot = ((i * 2654435761) >>> 0) / 4294967296;
      const isElec = prog > 0 && fracSlot <= prog;

      const flat = c.sh;
      if (!flat || flat.length < 4) continue;

      if (!isElec) {
        ctx.strokeStyle = cDiesel;
        ctx.globalAlpha = dimByState ? 0.04 : 0.14;
        ctx.lineWidth = 0.75;
      } else {
        ctx.strokeStyle = state.hillOnly ? cHill : pCols[c.p];
        ctx.globalAlpha = dimByState ? 0.06 : (selSlug ? 0.82 : Math.min(0.72, 0.24 + Math.log1p(c.b) * 0.14));
        ctx.lineWidth = dimByState ? 0.7 : (selSlug ? 1.9 : Math.min(2.4, 0.85 + Math.log1p(c.b) * 0.32));
      }
      ctx.beginPath();
      for (let m = 0; m < flat.length; m += 2) {
        const [x, y] = project(flat[m], flat[m + 1]);
        if (m === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // 3. State Fleet Markers & Labels
    if (state.showStateLabels) {
      ctx.font = '600 10px "Plus Jakarta Sans", sans-serif';
      const drawn = [];
      for (let i = 0; i < state.states.length; i++) {
        const s = state.states[i];
        const [x, y] = project(s.lat, s.lon);
        if (x < 0 || x > W || y < 0 || y > H) continue;
        const isSel = selSlug === s.slug;
        if (!isSel && drawn.some((d) => Math.abs(d[0] - x) < 54 && Math.abs(d[1] - y) < 14)) continue;
        drawn.push([x, y]);

        ctx.globalAlpha = selSlug && !isSel ? 0.32 : 0.88;
        ctx.lineWidth = 3;
        ctx.strokeStyle = dark ? 'rgba(8, 13, 19, 0.88)' : 'rgba(242, 239, 232, 0.92)';
        const lbl = s.name.replace('Pradesh', 'Pr.').replace('Jammu & Kashmir', 'J&K');
        ctx.strokeText(lbl, x + 5, y + 3);
        ctx.fillStyle = isSel ? cAccent : cInk;
        ctx.fillText(lbl, x + 5, y + 3);
      }
      ctx.globalAlpha = 1;
    }

    // 4. Top 40 NH Battery-Swap & Daytime-Solar Hub Diamonds
    if (state.showSwapHubs) {
      for (let i = 0; i < state.hubs.length; i++) {
        const h = state.hubs[i];
        if (selSlug && h.state !== selSlug) continue;
        const [x, y] = project(h.lat, h.lon);
        if (x < -12 || x > W + 12 || y < -12 || y > H + 12) continue;
        const isSel = state.selectedHubIdx === i;
        const sz = isSel ? 7.5 : (i < 10 ? 5.2 : 3.8);

        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(Math.PI / 4);
        ctx.fillStyle = cSwap;
        ctx.globalAlpha = isSel ? 0.35 : 0.2;
        ctx.fillRect(-(sz + 2.5), -(sz + 2.5), (sz + 2.5) * 2, (sz + 2.5) * 2);
        ctx.globalAlpha = 1;
        ctx.fillRect(-sz, -sz, sz * 2, sz * 2);
        ctx.strokeStyle = dark ? '#080D13' : '#FFFFFF';
        ctx.lineWidth = 1.2;
        ctx.strokeRect(-sz, -sz, sz * 2, sz * 2);
        ctx.restore();
      }
    }
  }

  function pointInRing(px, py, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      const [xi, yi] = project(ring[i + 1] / 1000, ring[i] / 1000);
      const [xj, yj] = project(ring[j + 1] / 1000, ring[j] / 1000);
      const intersect = ((yi > py) !== (yj > py)) && (px < (xj - xi) * (py - yi) / ((yj - yi) || 1e-9) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function hitTest(mx, my) {
    if (state.showSwapHubs) {
      for (let i = 0; i < state.hubs.length; i++) {
        const h = state.hubs[i];
        if (state.selectedStateSlug && h.state !== state.selectedStateSlug) continue;
        const [x, y] = project(h.lat, h.lon);
        if (Math.hypot(mx - x, my - y) < 10) return { kind: 'hub', idx: i, hub: h };
      }
    }
    // Check nearby corridor polyline when zoomed in or in DEM Hill mode
    if (state.cam.zoom >= 1.8 || state.hillOnly) {
      let bestC = null, bestD = 6.5;
      for (let i = 0; i < state.corridors.length; i++) {
        const c = state.corridors[i];
        if (state.phaseFilter !== 0 && c.p !== state.phaseFilter) continue;
        if (state.hillOnly && !c.h) continue;
        if (state.selectedStateSlug && c.st !== state.selectedStateSlug) continue;
        const flat = c.sh;
        for (let m = 0; m < flat.length - 2; m += 2) {
          const [x1, y1] = project(flat[m], flat[m + 1]);
          const [x2, y2] = project(flat[m + 2], flat[m + 3]);
          const dx = x2 - x1, dy = y2 - y1;
          const l2 = dx * dx + dy * dy;
          const t = l2 > 0 ? Math.max(0, Math.min(1, ((mx - x1) * dx + (my - y1) * dy) / l2)) : 0;
          const d = Math.hypot(mx - (x1 + t * dx), my - (y1 + t * dy));
          if (d < bestD) { bestD = d; bestC = c; }
        }
      }
      if (bestC) return { kind: 'corridor', c: bestC };
    }
    for (let i = 0; i < state.geoStates.length; i++) {
      const gs = state.geoStates[i];
      const stData = state.stateByNormName.get(gs._norm);
      if (!stData) continue;
      for (let r = 0; r < gs.r.length; r++) {
        if (pointInRing(mx, my, gs.r[r])) return { kind: 'state', st: stData };
      }
    }
    return null;
  }

  // UI Sync & Events
  function switchTab(tab) {
    $('panelTabs').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    ['econ', 'states', 'hubs'].forEach((t) => { $('pane-' + t).hidden = t !== tab; });
  }
  function syncPhaseChips() {
    $('phaseChips').querySelectorAll('.chip').forEach((b) => b.classList.toggle('active', Number(b.dataset.phase) === state.phaseFilter));
  }
  function syncControlsToState() {
    const p = state.params;
    $('yearSlider').value = state.year;
    $('yearVal').textContent = String(state.year);
    $('yearQuick').querySelectorAll('button').forEach((b) => b.classList.toggle('active', Number(b.dataset.yr) === state.year));
    $('slEvCapex').value = p.evCapexLakh; $('valEvCapex').textContent = `₹${p.evCapexLakh} Lakh`;
    $('slRange').value = p.rangeKm; $('valRange').textContent = `${p.rangeKm} km`;
    $('slDiesel').value = p.dieselPrice; $('valDiesel').textContent = `₹${p.dieselPrice} / L avg`;
    $('slTariff').value = p.tariff; $('valTariff').textContent = `₹${p.tariff.toFixed(1)} / kWh`;
    $('slFriction').value = p.frictionPct; $('valFriction').textContent = `${p.frictionPct}%`;
    $('tgSolar').checked = p.solar;
    $('tgSwap').checked = p.swap;
    $('tgChai').checked = p.chai;
    $('tgSecondLife').checked = p.secondLife;
    $('tgHill').checked = p.hillRegen;
    $('tgGcc').checked = p.gccSupport;
  }

  function applyPreset(key) {
    $('scenarioPresets').querySelectorAll('.preset-btn').forEach((b) => b.classList.toggle('active', b.dataset.preset === key));
    const p = state.params;
    if (key === 'base2030') {
      state.year = 2030;
      Object.assign(p, { evCapexLakh: 96, rangeKm: 300, dieselPrice: 92, tariff: 5.2, frictionPct: 5, solar: true, swap: false, chai: true, secondLife: true, hillRegen: true, gccSupport: false });
    } else if (key === 'today2026') {
      state.year = 2026;
      Object.assign(p, { evCapexLakh: 135, rangeKm: 280, dieselPrice: 92, tariff: 7.5, frictionPct: 10, solar: false, swap: false, chai: false, secondLife: false, hillRegen: true, gccSupport: true });
    } else if (key === 'rural2035') {
      state.year = 2039;
      Object.assign(p, { evCapexLakh: 78, rangeKm: 300, dieselPrice: 96, tariff: 4.3, frictionPct: 5, solar: true, swap: true, chai: true, secondLife: true, hillRegen: true, gccSupport: true });
    } else if (key === 'friction') {
      state.year = 2034;
      Object.assign(p, { evCapexLakh: 108, rangeKm: 300, dieselPrice: 92, tariff: 7.2, frictionPct: 20, solar: false, swap: false, chai: false, secondLife: false, hillRegen: true, gccSupport: false });
    }
    syncControlsToState();
    recomputeAll();
  }

  function bindEvents() {
    $('yearSlider').oninput = (e) => {
      state.year = Number(e.target.value);
      state.params.evCapexLakh = defaultCapexForYear(state.year);
      syncControlsToState(); recomputeAll();
    };
    $('yearQuick').querySelectorAll('button').forEach((b) => {
      b.onclick = () => {
        state.year = Number(b.dataset.yr);
        state.params.evCapexLakh = defaultCapexForYear(state.year);
        syncControlsToState(); recomputeAll();
      };
    });

    let playTimer = null;
    function togglePlay() {
      state.playingYear = !state.playingYear;
      $('btnPlayYear').textContent = state.playingYear ? 'Pause' : 'Play';
      if (state.playingYear) {
        if (state.year >= 2045) state.year = 2026;
        playTimer = setInterval(() => {
          state.year = state.year >= 2045 ? 2026 : state.year + 1;
          state.params.evCapexLakh = defaultCapexForYear(state.year);
          syncControlsToState(); recomputeAll();
        }, 700);
      } else if (playTimer) {
        clearInterval(playTimer); playTimer = null;
      }
    }
    $('btnPlayYear').onclick = togglePlay;

    $('btnTheme').onclick = () => {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = state.theme;
      renderMap();
    };
    $('btnGuide').onclick = () => { $('guideModal').hidden = false; };
    $('btnGuideClose').onclick = () => { $('guideModal').hidden = true; };
    $('guideModal').onclick = (e) => { if (e.target === $('guideModal')) $('guideModal').hidden = true; };

    $('regionChips').querySelectorAll('.chip').forEach((b) => {
      b.onclick = () => {
        $('regionChips').querySelectorAll('.chip').forEach((x) => x.classList.remove('active'));
        b.classList.add('active');
        fitBox(REGIONS[b.dataset.region]); renderMap();
      };
    });
    $('phaseChips').querySelectorAll('.chip').forEach((b) => {
      b.onclick = () => { state.phaseFilter = Number(b.dataset.phase); syncPhaseChips(); recomputeAll(); };
    });
    $('btnHillOnly').onclick = (e) => { state.hillOnly = !state.hillOnly; e.currentTarget.classList.toggle('active', state.hillOnly); renderMap(); };
    $('btnCovMode').onclick = (e) => { state.covMode = !state.covMode; e.currentTarget.classList.toggle('active', state.covMode); renderMap(); };
    $('btnSwapHubs').onclick = (e) => { state.showSwapHubs = !state.showSwapHubs; e.currentTarget.classList.toggle('active', state.showSwapHubs); renderMap(); };
    $('btnStateLabels').onclick = (e) => { state.showStateLabels = !state.showStateLabels; e.currentTarget.classList.toggle('active', state.showStateLabels); renderMap(); };

    $('btnZoomIn').onclick = () => { state.cam.zoom = Math.min(20, state.cam.zoom * 1.35); renderMap(); };
    $('btnZoomOut').onclick = () => { state.cam.zoom = Math.max(0.75, state.cam.zoom / 1.35); renderMap(); };
    $('btnZoomFit').onclick = () => { fitBox(REGIONS.all); renderMap(); };
    $('btnClearSel').onclick = clearSelection;

    $('panelTabs').querySelectorAll('button').forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });
    $('scenarioPresets').querySelectorAll('.preset-btn').forEach((b) => { b.onclick = () => applyPreset(b.dataset.preset); });

    $('slEvCapex').oninput = (e) => { state.params.evCapexLakh = Number(e.target.value); syncControlsToState(); recomputeAll(); };
    $('slRange').oninput = (e) => { state.params.rangeKm = Number(e.target.value); syncControlsToState(); recomputeAll(); };
    $('slDiesel').oninput = (e) => { state.params.dieselPrice = Number(e.target.value); syncControlsToState(); recomputeAll(); };
    $('slTariff').oninput = (e) => { state.params.tariff = Number(e.target.value); syncControlsToState(); recomputeAll(); };
    $('slFriction').oninput = (e) => { state.params.frictionPct = Number(e.target.value); syncControlsToState(); recomputeAll(); };
    $('tariffPresets').querySelectorAll('button').forEach((b) => {
      b.onclick = () => {
        $('tariffPresets').querySelectorAll('button').forEach((x) => x.classList.remove('active'));
        b.classList.add('active');
        state.params.tariff = Number(b.dataset.t);
        syncControlsToState(); recomputeAll();
      };
    });

    $('tgSolar').onchange = (e) => { state.params.solar = e.target.checked; recomputeAll(); };
    $('tgSwap').onchange = (e) => { state.params.swap = e.target.checked; recomputeAll(); };
    $('tgChai').onchange = (e) => { state.params.chai = e.target.checked; recomputeAll(); };
    $('tgSecondLife').onchange = (e) => { state.params.secondLife = e.target.checked; recomputeAll(); };
    $('tgHill').onchange = (e) => { state.params.hillRegen = e.target.checked; recomputeAll(); };
    $('tgGcc').onchange = (e) => { state.params.gccSupport = e.target.checked; recomputeAll(); };

    $('searchState').oninput = (e) => { state.stateQuery = e.target.value; renderStateList(); };
    $('sortStates').onchange = (e) => { state.stateSort = e.target.value; renderStateList(); };

    let moved = false;
    canvas.addEventListener('mousedown', (e) => {
      moved = false;
      state.drag = { x: e.clientX, y: e.clientY, cx: state.cam.cx, cy: state.cam.cy };
      canvas.classList.add('dragging');
    });
    window.addEventListener('mousemove', (e) => {
      if (state.drag) {
        const dx = e.clientX - state.drag.x, dy = e.clientY - state.drag.y;
        if (Math.hypot(dx, dy) > 4) moved = true;
        const s = baseScale() * state.cam.zoom;
        state.cam.cx = state.drag.cx - dx / (COS_LAT * s);
        state.cam.cy = state.drag.cy + dy / s;
        renderMap();
        return;
      }
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      if (mx < 0 || my < 0 || mx > W || my > H) { $('mapTip').hidden = true; return; }
      const hit = hitTest(mx, my);
      const tip = $('mapTip');
      if (!hit) { tip.hidden = true; canvas.style.cursor = 'grab'; return; }
      canvas.style.cursor = 'pointer';
      tip.hidden = false;
      tip.style.left = Math.min(W - 270, mx + 14) + 'px';
      tip.style.top = Math.min(H - 80, my + 12) + 'px';
      if (hit.kind === 'hub') {
        tip.innerHTML = `<b>${esc(hit.hub.name)} · NH Swap Hub</b><div class="t-sub">${esc(hit.hub.state_name)} · ${(hit.hub.long_km_day / 1000).toFixed(0)}k long-corridor km/d</div>`;
      } else if (hit.kind === 'corridor') {
        const c = hit.c;
        const stObj = state.stateBySlug.get(c.st);
        const demTxt = c.cl > 0 ? ` · DEM +${c.cl}m (peak ${c.mx}m, ~${c.rg}% regen)` : '';
        tip.innerHTML = `<b>${esc(c.nm)}</b><div class="t-sub">${esc(stObj ? stObj.name : c.st)} · P${c.p} · ${c.km} km · ${c.b} bus${c.b > 1 ? 'es' : ''}${demTxt}</div>`;
      } else {
        const c = state.computedStates.find((x) => x.s.slug === hit.st.slug);
        const regTxt = `${(hit.st.total_reg_buses || 0).toLocaleString()} reg. (${Math.round(hit.st.private_share_pct || 0)}% private · SRTU ${(hit.st.official_fleet || 0).toLocaleString()})`;
        if (hit.st.cov_tier === 'gap') {
          tip.innerHTML = `<b>${esc(hit.st.name)} · Private-Dominant (No GTFS)</b><div class="t-sub">${regTxt} · MoRTH ${hit.st.audited_kmpl} km/L · 2026 EV base ${(hit.st.ebus_2026 || 0)}</div>`;
        } else {
          tip.innerHTML = `<b>${esc(hit.st.name)} · ${esc(hit.st.srtu)}</b><div class="t-sub">${hit.st.buses.toLocaleString()} GTFS buses · ${regTxt} · EV ₹${c.eTco.toFixed(1)} vs ₹${c.dTco.toFixed(1)}/km</div>`;
        }
      }
    });
    window.addEventListener('mouseup', () => { state.drag = null; canvas.classList.remove('dragging'); });
    canvas.addEventListener('click', (e) => {
      if (moved) return;
      const rect = canvas.getBoundingClientRect();
      const hit = hitTest(e.clientX - rect.left, e.clientY - rect.top);
      if (!hit) return;
      if (hit.kind === 'hub') selectHub(hit.idx);
      else if (hit.kind === 'corridor') selectState(hit.c.st, false);
      else selectState(hit.st.slug, false);
    });
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      state.cam.zoom = Math.max(0.75, Math.min(20, state.cam.zoom * (e.deltaY < 0 ? 1.18 : 1 / 1.18)));
      renderMap();
    }, { passive: false });

    window.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
      if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
      else if (e.key === 'Escape') {
        if (!$('guideModal').hidden) $('guideModal').hidden = true;
        else clearSelection();
      } else if (e.key === '?') {
        $('guideModal').hidden = !$('guideModal').hidden;
      }
    });
    window.addEventListener('resize', () => { resizeCanvas(); renderMap(); });
  }

  async function init() {
    resizeCanvas();
    bindEvents();
    const res = await fetch('./data/india_bus_ev.json');
    state.data = await res.json();
    state.states = state.data.states;
    state.corridors = state.data.corridors;
    state.hubs = state.data.hubs;
    state.geoStates = state.data.geo.states || [];
    state.geoOutline = state.data.geo.outline || [];

    for (const s of state.states) {
      state.stateBySlug.set(s.slug, s);
      state.stateByNormName.set(normStateName(s.name), s);
      // Handle common shapefile name variants
      if (s.slug === 'odisha') state.stateByNormName.set('orissa', s);
      if (s.slug === 'uttarakhand') state.stateByNormName.set('uttaranchal', s);
      if (s.slug === 'delhi') state.stateByNormName.set('nctofdelhi', s);
    }
    for (const gs of state.geoStates) {
      gs._norm = normStateName(gs.n);
    }

    fitBox(REGIONS.all);
    syncControlsToState();
    renderHubList();
    recomputeAll();
  }

  init().catch((err) => console.error('IndiaBusAtlas init failed:', err));
})();
