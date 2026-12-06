/* Shared current-law cost and operating assumptions. No separate street rule engine. */
(function (g) {
  "use strict";
  const defaults = () => ({ euro: {direct:{},cst:{}}, direct: { permits: {}, night: false, sunday: false, temporary: false, sundayTemp: true, hubSundayHours:0, hubHours: 0, fees: 0 },
    cst: { permits: {}, night: false, sunday: false, temporary: false, sundayTemp: true, hubSundayHours:0, hubHours: 0, fees: 0 } });
  const num = x => Number.isFinite(+x) ? Math.max(0, +x) : 0;
  const settings = (x, side) => Object.assign(defaults()[side], x && x[side]);
  const euro = (v,policy,side="cst") => policy?.euro?.[side]?.[v.name] || policy?.euro?.[v.name] || "";
  function rate(v, policy, future, side) {
    const p = g.CSTRegs.profile(v);
    if (!p.known || p.gvw_t <= 3.5 || p.bike) return 0;
    if (p.electric) return future ? num(future.electricRate) : 0;
    if(future?.absoluteDiesel)return num(future.dieselRate);
    return ((euro(v,policy,side) === "VI") ? .0239 : .0326) * (future ? num(future.dieselFactor) : 1);
  }
  const perKm = (v, policy, future, side) => rate(v, policy, future, side) * (g.CSTRegs.profile(v).gvw_t || 0);
  function ctxFor(reg, policy, side, future) {
    return { day: reg.day, holiday: !!reg.holiday, permits: [], permitsByVehicle: settings(policy, side).permits,
      ...(future ? { hypothetical: { nightEnd: future.nightEnd * 60, nightStart: future.nightStart * 60, sunday: !!future.sunday, electricNight: !!future.electricNight, zeroEmission: !!future.zeroEmission, maxWeight: future.weightLimit ? future.maxWeight : null, urbanStart: future.urbanWindow ? future.urbanStart*60 : null, urbanEnd: future.urbanWindow ? future.urbanEnd*60 : null } } : {}) };
  }
  function groups(plan) {
    if (!plan || !plan.ok) return [];
    const main = plan.totals.byVehicle || [{ vehicle: plan.vehicle, totals: plan.totals }];
    return main.concat((plan.altFleets || []).map(a => ({ vehicle: a.vehicle, totals: a.fleet.totals })));
  }
  function delivered(plan) {
    if (!plan || !plan.ok) return 0;
    return groups(plan).reduce((s, a) => s + a.totals.pallets, 0);
  }
  function servedIds(plan) {
    const ids = new Map();
    if (!plan || !plan.ok) return ids;
    for (const [f, v] of plan.fleets.map(f => [f, plan.vehicle]).concat((plan.altFleets || []).map(a => [a.fleet, a.vehicle]))) {
      for (const t of f.tours) for (const n of t.seq) ids.set(f.nodes[n].cust, (t.vehicle || v).name);
    }
    return ids;
  }
  function apply(r, P, sc, plan, reg, policy, future, directCheck, directPlan) {
    if (!r.ok) return r;
    const D = g.CST_DATA, rv = D.vehicles[sc.road_vehicle], lv = D.vehicles[sc.lm_vehicle];
    const a = settings(policy, "direct"), b = settings(policy, "cst"), demand = r.total_eup_per_day, pal = delivered(plan);
    const wage = P.staff_cost_chf_h * (P.wage_factor || 1), night = s => s.temporary ? .25 : .10;
    let roadKm = r.road_km_per_pallet * demand;
    let roadNight = g.CSTModel.nightOverlapH(P.road_tour_start_h, r.detail.h_road, 23, 6) * r.road_tours_per_day;
    let roadDelivered = demand, roadDenom=demand, roadHours=r.road_tours_per_day*r.detail.h_road;
    if(directPlan){
      roadDelivered=delivered(directPlan);
      if (directPlan.ok && roadDelivered>0) {
        const t=directPlan.totals, trunkKm=P.road_main_distance_km*2*t.tours, trunkH=trunkKm/P.road_access_speed_kmh;
        roadKm=t.km+trunkKm;roadNight=t.driver_night_h;roadHours=t.driver_h;
        roadDenom=roadDelivered;
        const base=roadKm*rv.variable_chf_km+(t.vehicle_h+trunkH)*Math.max(0,rv.fixed_chf_h-P.staff_cost_chf_h)+t.driver_h*wage;
        const pct=P.congestion_surcharge*P.switch_congestion*(rv.congestion?1:0)+P.fuel_surcharge_diesel*P.switch_fuel*(rv.diesel?1:0)+P.switch_chilled*P.chilled_vehicle_surcharge*(t.chilled_share||0);
        r.road_breakdown["Road transport (truck tour)"]=base*(1+pct)/roadDenom;
        r.road_breakdown["Off-hours"]=P.switch_night_premium?P.night_premium_share*wage*roadNight/roadDenom:
          P.switch_offhours*P.offhours_surcharge_share*rv.fixed_chf_h*t.pre_deadline_vehicle_h/roadDenom;
        r.road_tours_per_day=t.tours;r.road_vehicles=t.vehicles;r.road_km_per_pallet=roadKm/roadDenom;
        r.road_last_drop_clock_h=t.last_delivery_h;r.road_lead_time_h=t.mean_lead_h+P.road_main_distance_km/P.road_access_speed_kmh;
        r.road_windows=null;
        r.road_co2_breakdown["Road truck"]=r.road_km_per_pallet*g.CSTModel.vehicleCo2KgKm(P,rv.name);
        r.checks["Road tour fits one shift"]="OK (routed urban proxy + trunk time)";
        r.checks["Road start vs HGV night ban"]="OK (scheduled tour driving interval)";
        r.checks["Road meets pre-07:00 window"]=roadDelivered>=demand-1e-5?"All model demand scheduled in delivery windows":"Some demand not scheduled";

      }
    }
    const rows = [{ side: "Direct", vehicle: rv.name, km: roadKm, rate: rate(rv, policy, future,"direct"), cost: roadKm * perKm(rv, policy, future,"direct") }];
    let cstNight = 0, cstHours=0;
    const parts = r.lastmile_mode === "routed" ? groups(plan) : [{vehicle: lv, totals: {km: r.lm_km_per_pallet * demand, driver_h:r.detail.h_lm*r.lm_tours_per_day,driver_night_h: g.CSTModel.nightOverlapH(r.detail.lm_start,r.detail.h_lm,23,6)*r.lm_tours_per_day}}];
    for (const {vehicle, totals:t} of parts) {
      rows.push({side:"CST",vehicle:vehicle.name,km:t.km,rate:rate(vehicle,policy,future),cost:t.km*perKm(vehicle,policy,future)});
      cstNight += t.driver_night_h || 0; cstHours+=t.driver_h||0;
    }
    if(r.lastmile_mode==="routed" && pal>0){
      const tot=k=>parts.reduce((n,x)=>n+(x.totals[k]||0),0);
      r.lm_tours_per_day=tot("tours");r.lm_vehicles=tot("vehicles");r.stops_per_day_cst=tot("stops");
      r.lm_km_per_pallet=tot("km")/pal;
      r.lm_vehicle_min_per_pallet=tot("vehicle_h")*60/pal;
      r.cst_last_drop_clock_h=Math.max(...parts.map(x=>x.totals.last_delivery_h));
      r.cst_lead_time_h=r.detail.cst_pre_h+parts.reduce((n,x)=>n+x.totals.mean_lead_h*x.totals.pallets,0)/pal;
      r.cst_co2_breakdown["Last-mile vehicle"]=parts.reduce((n,x)=>n+x.totals.km*g.CSTModel.vehicleCo2KgKm(P,x.vehicle.name),0)/pal;
      r.checks["CST meets pre-07:00 window"]=pal>=demand-1e-5?"All model demand scheduled in delivery windows":"Some demand not scheduled";
      r.checks["Last-mile vehicle vs night ban"]=(plan.audit?.violations.length?"Unresolved route violations":"OK (scheduled driving interval; see audit)");
    }
    const denom = r.lastmile_mode === "routed" ? Math.max(pal, 1e-9) : demand;
    const roadLines = { "LSVA (current statutory rate)": rows[0].cost / roadDenom, "Night-work compensation (estimate)": wage * night(a) * (roadNight + num(a.hubHours)) / roadDenom, "Declared permit costs": num(a.fees)/roadDenom };
    const cstLines = { "LSVA (current statutory rate)": rows.slice(1).reduce((s,x)=>s+x.cost,0)/denom, "Night-work compensation (estimate)": wage * night(b) * (cstNight + num(b.hubHours))/denom, "Declared permit costs": num(b.fees)/denom };
    // premium early delivery (ASSUMPTION): the surcharge the receivers pay for pallets delivered before the premium deadline is
    // revenue of the CST chain, shown as a negative line so the CST cost per pallet is net of it (CST side only)
    const premEup = r.lastmile_mode === "routed" && P.premium_delivery === 1 ? parts.reduce((n, x) => n + (x.totals.premium_eup || 0), 0) : 0;
    if (premEup > 0) cstLines["Premium early-delivery surcharge (revenue)"] = -Math.max(0, P.premium_surcharge_chf_per_pallet || 0) * premEup / denom;
    r.premium = P.premium_delivery === 1 ? { eup: premEup, stops: parts.reduce((n, x) => n + (x.totals.premium_stops || 0), 0),
      wanted: parts.reduce((n, x) => n + (x.totals.premium_wanted_eup || 0), 0), surcharge: P.premium_surcharge_chf_per_pallet, per_pallet: premEup > 0 ? -cstLines["Premium early-delivery surcharge (revenue)"] : 0 } : null;
    if(reg.day===6 || reg.holiday) {
      roadLines["Temporary Sunday / holiday work (estimate)"]=a.sundayTemp?wage*.5*(roadHours+num(a.hubSundayHours))/roadDenom:0;
      cstLines["Temporary Sunday / holiday work (estimate)"]=b.sundayTemp?wage*.5*(cstHours+num(b.hubSundayHours))/denom:0;
    }
    if (future) {
      for (const lines of [roadLines,cstLines]) {lines["LSVA (scenario)"]=lines["LSVA (current statutory rate)"];delete lines["LSVA (current statutory rate)"];}
      const fee = (lines, side, v, km, urbanKm, tours, stops, denominator) => {
        const profile=g.CSTRegs.profile(v);
        const add=(k,x)=>lines[k]=(lines[k]||0)+x/denominator;
        add("Urban entry fee",profile.bike?0:tours*num(future.entryFee)*num(side==="direct"?future.directEntries:future.cstEntries));
        add("Curbside fee",stops*num(future.curbFee));
        add("Urban diesel mileage fee",v.diesel?urbanKm*num(future.dieselKmFee):0);
        add("Additional diesel CO₂ fee",v.diesel?km*num(side==="direct"?future.directCo2:future.cstCo2)*num(future.carbonPrice)/1000:0);
      };
      fee(roadLines,"direct",rv,roadKm,directPlan?.ok?directPlan.totals.km:roadKm*num(future.directUrbanPct)/100,r.road_tours_per_day,directPlan?.ok?directPlan.totals.stops:r.road_tours_per_day*r.detail.n_road,roadDenom);
      for(const {vehicle,totals:t} of parts) fee(cstLines,"cst",vehicle,t.km,t.km,t.tours??r.lm_tours_per_day,t.stops??r.stops_per_day_cst,denom);
      cstLines["Hypothetical CST support"]=-num(future.subsidy);
    }
    Object.assign(r.road_breakdown,roadLines);Object.assign(r.cst_breakdown,cstLines);
    const sum = x => Object.values(x).reduce((s,v)=>s+v,0);
    r.road_co2_kg=sum(r.road_co2_breakdown);r.cst_co2_kg=sum(r.cst_co2_breakdown);
    r.co2_saving_pct=r.road_co2_kg?(r.road_co2_kg-r.cst_co2_kg)/r.road_co2_kg:0;r.annual_co2_saving_t=(r.road_co2_kg-r.cst_co2_kg)*demand*P.operating_days_per_year/1000;
    r.road_cost=sum(r.road_breakdown);r.cst_cost=sum(r.cst_breakdown);r.cst_cost_excl_main_haul=r.cst_cost-P.main_haul_price_chf_eup;
    r.m_max=r.road_cost-r.cst_cost_excl_main_haul;r.saving=r.road_cost-r.cst_cost;r.saving_pct=r.road_cost?r.saving/r.road_cost:0;
    r.road_cost_per_day=r.road_cost*demand;r.cst_cost_per_day=r.cst_cost*demand;r.annual_saving=r.saving*demand*P.operating_days_per_year;
    const reasons = [];
    if (!reg.enabled || r.lastmile_mode !== "routed" || !plan?.road) reasons.push("Street-level routing not verified");
    if (pal < demand-1e-5) reasons.push("CST has unserved demand");
    if (plan?.audit?.violations.length || plan?.audit?.verify.length) reasons.push("CST has unresolved street passages");
    if (plan?.regulatory?.flagged.length) reasons.push("CST delivery restrictions need verification");
    if (directPlan && !directPlan.ok) reasons.push("Direct: no routed price; fallback formula estimate only");
    if (directPlan && roadDelivered<demand-1e-5) reasons.push("Direct has unserved demand");
    if(directPlan?.audit?.violations.length || directPlan?.audit?.verify.length) reasons.push("Direct street audit unresolved");
    if (directCheck?.bad || directCheck?.ver) reasons.push("Direct access is not confirmed for all deliveries");
    if (!g.CSTRegs.nationalDrivingAllowed(rv,ctxFor(reg,policy,"direct",future),P.road_tour_start_h*60,(P.road_tour_start_h+r.detail.h_road)*60) && !directPlan?.ok) reasons.push("Direct estimated tour exceeds federal driving window");
    if (r.road_windows?.impossible.length) reasons.push("Direct cannot meet all customer windows");
    if (!a.sunday && (reg.day===6 || reg.holiday)) reasons.push("Direct Sunday/holiday work not confirmed");
    if (!b.sunday && (reg.day===6 || reg.holiday)) reasons.push("CST Sunday/holiday work not confirmed");
    if (!a.night && (roadNight>1e-6 || num(a.hubHours)>0)) reasons.push("Direct night work not confirmed");
    if (!b.night && (cstNight>1e-6 || num(b.hubHours)>0)) reasons.push(premEup > 0 ? "CST premium early tours use night work (before 06:00): a night-work permit or temporary night work is needed" : "CST night work not confirmed");
    if (!directPlan && r.detail.h_road>P.max_shift_h) reasons.push("Direct tour exceeds shift");
    if (r.checks["Funicular capacity"]!=="OK") reasons.push("CST exceeds funicular capacity");
    if (rows.some(x=>x.rate>0 && !g.CSTRegs.profile(x.vehicle).electric && !euro(D.vehicles[x.vehicle],policy,x.side==="Direct"?"direct":"cst"))) reasons.push("Unconfirmed diesel Euro class: highest tariff used");
    // Direct is the original formula estimate; no complete origin-to-customer network or hub feeder evidence.
    reasons.push("Direct full itinerary and CST feeder/hub access not verified");
    r.policy = { roadHours,cstHours, directPlanAvailable:directPlan!==null, rows, roadLines,cstLines, demand,pal, roadDelivered, directRouted:!!directPlan?.ok, reasons, comparable: Math.abs(roadDelivered-pal)<1e-5, coverageDiffers: Math.abs(roadDelivered-pal)>=1e-5 };
    r.verdict=r.saving>0.005?"CST cheaper":r.saving< -0.005?"Road cheaper":"Equal";
    // Legal verification details are rendered in the Regulations panel.
    return r;
  }
  g.CSTPolicy = { defaults, settings, euro, rate, perKm, ctxFor, groups, delivered, servedIds, apply };
})(window);
