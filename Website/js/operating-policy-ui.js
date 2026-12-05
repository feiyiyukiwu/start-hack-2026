(function(g){
  "use strict";
  const esc=x=>String(x??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
  const money=x=>Number.isFinite(x)?x.toFixed(2):"–";
  let current, wired=false, vehiclePick={direct:null,cst:null};
  const futureDefaults={dieselFactor:1,absoluteDiesel:false,dieselRate:.0326,electricRate:0,subsidy:0,nightEnd:5,nightStart:22,sunday:false,electricNight:false,zeroEmission:false,weightLimit:false,maxWeight:18,urbanWindow:false,urbanStart:6,urbanEnd:22,entryFee:0,directEntries:1,cstEntries:1,curbFee:0,dieselKmFee:0,directUrbanPct:25,carbonPrice:0,directCo2:0.9,cstCo2:0.9};
  const future={...futureDefaults};
  const toggle=(k,label)=>`<label class="regperm"><input type="checkbox" data-future="${k}" ${future[k]?"checked":""}> ${label}</label>`;
  const field=(k,label,min,max,step)=>`<label class="policy-field">${label}<input type="number" min="${min}" max="${max}" step="${step}" data-future="${k}" value="${future[k]}"></label>`;
  const nonPermits=new Set(["PM007","PM010","PM011","PM012"]);
  function render(c){
    current=c;
    const root=document.getElementById("operating-policy-root"), hyp=document.getElementById("hypothetical-policy-root");
    if(!root||!hyp)return;
    const D=g.CST_DATA,R=g.CSTRegs,P=g.CSTPolicy,r=c.result;
    const sideCard=(side,label)=>{
      const s=c.state.policy[side], names=side==="direct"?[c.state.sc.road_vehicle]:[...new Set([c.state.sc.lm_vehicle,...Object.keys(D.vehicles).filter(n=>!n.startsWith("Semi"))])];
      if(!names.includes(vehiclePick[side]))vehiclePick[side]=names[0];
      const v=vehiclePick[side], profile=R.profile(v), rows=r?.policy?.rows.filter(x=>x.side===label)||[];
      const lines=r?.policy?.[side==="direct"?"roadLines":"cstLines"]||{};
      const perms=R.permits().filter(p=>!nonPermits.has(p.id)&&(p.districts==="ALL"||p.districts.some(d=>[4,5].includes(d))));
      return `<div class="card"><div class="card-eyebrow">${label} · current law</div>
        <p class="fine">LSVA is automatic. Enter the registered Euro class, not the tariff. Unknown diesel HGVs use the conservative Euro 0–5 tariff.</p>
        <label class="policy-field">Vehicle / permit group <select data-policy-vehicle="${side}">${names.map(n=>`<option ${v===n?"selected":""}>${esc(n)}</option>`).join("")}</select></label>
        ${profile.gvw_t>3.5&&!profile.electric?`<label class="policy-field">Registered emission class <select data-policy-euro="${esc(v)}" data-side="${side}">${[["","Unknown (conservative)"],["VI","Euro VI confirmed"],["0–V","Euro 0–V confirmed"]].map(([k,l])=>`<option value="${k}" ${P.euro(D.vehicles[v],c.state.policy,side)===k?"selected":""}>${l}</option>`).join("")}</select></label>`:""}
        <div class="fine">Applicable LSVA: CHF ${P.rate(D.vehicles[v],c.state.policy,null,side).toFixed(4)}/t-km × ${profile.gvw_t||0} t = CHF ${P.perKm(D.vehicles[v],c.state.policy,null,side).toFixed(4)}/km.</div>
        <details><summary>Access permits for this vehicle group</summary>
        <p class="fine">Only tick a permit if its coverage, validity, routes, times, all vehicles and shipments in this group are confirmed. PM008 is only for journeys actually covered by the federal permit. No blanket food exemption from an unverified cargo mix.</p>
        ${perms.map(p=>`<label class="regperm"><input type="checkbox" data-policy-permit="${esc(p.id)}" data-side="${side}" ${(s.permits[v]||[]).includes(p.id)?"checked":""}> <b>${esc(p.id)}</b> ${esc(p.type)} <small>${esc(p.zone)}</small></label>`).join("")}</details>
        <label class="regperm"><input type="checkbox" data-side="${side}" data-policy="night" ${s.night?"checked":""}> Night work authorised / statutory exception verified</label>
        <label class="regperm"><input type="checkbox" data-side="${side}" data-policy="sunday" ${s.sunday?"checked":""}> Sunday / holiday work authorised or exempt</label>
        <label class="policy-field">Night work arrangement <select data-side="${side}" data-policy="temporary"><option value="false" ${!s.temporary?"selected":""}>Regular: 10% paid time compensation</option><option value="true" ${s.temporary?"selected":""}>Temporary: 25% wage supplement</option></select></label>
        <label class="regperm"><input type="checkbox" data-side="${side}" data-policy="sundayTemp" ${s.sundayTemp?"checked":""}> Temporary Sunday/holiday work (50% wage supplement)</label>
        <label class="policy-field">Hub staff Sunday hours/day <input type="number" min="0" step="0.5" data-side="${side}" data-policy="hubSundayHours" value="${s.hubSundayHours}"></label>
        <label class="policy-field">Hub staff night hours/day <input type="number" min="0" step="0.5" data-side="${side}" data-policy="hubHours" value="${s.hubHours}"></label>
        <label class="policy-field">Declared permit costs CHF/day <input type="number" min="0" step="1" data-side="${side}" data-policy="fees" value="${s.fees}"></label>
        <div class="card-eyebrow">Estimated daily road charge</div>
        <table class="regtab"><thead><tr><th>Vehicle</th><th>km/day</th><th>CHF/day</th></tr></thead><tbody>${rows.map(x=>`<tr><td>${esc(x.vehicle)}</td><td>${money(x.km)}</td><td>${money(x.cost)}</td></tr>`).join("")||'<tr><td colspan="3">No priced plan</td></tr>'}</tbody></table>
        <div class="card-eyebrow">Legal cost · CHF/pallet</div>
        ${Object.entries(lines).map(([k,x])=>`<div class="policy-cost"><span>${esc(k)}</span><b>${money(x)}</b></div>`).join("")||'<p class="fine">No priced plan.</p>'}
        </div>`;
    };
    root.innerHTML=`<div class="card"><div class="card-eyebrow">Current legal baseline · cost and operating conditions</div>
      <p class="fine">Day and street restrictions below are Linya’s original rule engine. Current-law settings replan applicable routes and update main cost results. HGV driving and employee work permission are different rules. A permit is not proof of eligibility for other rules.</p>
      <p class="fine"><a href="https://www.bazg.admin.ch/de/lsva-berechnung" target="_blank" rel="noopener">BAZG · LSVA</a> · <a href="https://www.bazg.admin.ch/de/faq-lsva" target="_blank" rel="noopener">Electric HGV exemption</a> · <a href="https://www.astra.admin.ch/de/sonntags-und-nachtfahrten" target="_blank" rel="noopener">ASTRA · driving bans</a> · <a href="https://www.seco.admin.ch/de/nacht-und-sonntagsarbeit" target="_blank" rel="noopener">SECO · night work</a> · <a href="https://www.seco.admin.ch/de/arbeits-und-ruhezeiten" target="_blank" rel="noopener">SECO · Sunday and rest</a>.</p></div>
      <div class="grid-2">${sideCard("direct","Direct")}${sideCard("cst","CST")}</div>
      <div class="card"><div class="card-eyebrow">Coverage and evidence needed before operation</div>
      ${r?.policy?`<p>Demand <b>${money(r.policy.demand)}</b> EUP/day · Direct scheduled <b>${money(r.policy.roadDelivered)}</b> EUP/day · CST scheduled <b>${money(r.policy.pal)}</b> EUP/day (not necessarily verified).</p><ul>${r.policy.reasons.map(x=>`<li>${esc(x)}</li>`).join("")}</ul>`:"<p>No priced plan. See the route status below.</p>"}
      <p class="fine">Unconfirmed night work is conservatively excluded from CST driver scheduling (06:00–23:00); Sunday/holiday staffing needs confirmation. Tour scheduling conservatively caps continuous work at six hours and HGV driving at 4.5 hours/tour and nine hours/day; allows 45 minutes between tours. Sunday/holiday rest compensation and the precise employment/ARV applicability still require verification. Confirm actual work/rest rosters, driver licences, tachographs, vehicle registration and dimensions, cargo/food exception per movement (including empty return), loading locations, permits, cold chain, hub operating permission and CST feeder distances. No charges for unmodelled feeder legs are invented. Zero entered hub hours means no hours supplied, not a verified zero.</p></div>`;
    hyp.innerHTML=`<div class="card"><div class="card-eyebrow">Scenario only · not current law</div>
      <p class="fine">Run an independent scenario using the same demand, vehicles, permits and routing engine. Changes never alter current-law settings or main prices. Local restrictions and employment rules still apply.</p>
      <div class="grid-2">
        <label class="policy-field">Diesel LSVA multiplier <input type="number" min="0" max="5" step="0.1" data-future="dieselFactor" value="${future.dieselFactor}"></label>
        ${toggle("absoluteDiesel","Override multiplier with a common diesel tariff")}
        ${field("dieselRate","Diesel CHF/t-km",0,1,.0001)}
        <label class="policy-field">Electric HGV LSVA CHF/t-km <input type="number" min="0" max="0.2" step="0.001" data-future="electricRate" value="${future.electricRate}"></label>
        <label class="policy-field">Earliest HGV driving hour (0–12) <input type="number" min="0" max="12" step=".5" data-future="nightEnd" value="${future.nightEnd}"></label>
        <label class="policy-field">Latest HGV driving / return hour (12–23.5) <input type="number" min="12" max="23.5" step=".5" data-future="nightStart" value="${future.nightStart}"></label>
        <label class="policy-field">CST subsidy CHF/pallet <input type="number" min="0" max="100" step=".5" data-future="subsidy" value="${future.subsidy}"></label>
      </div>
      <div class="card-eyebrow">Access and delivery windows</div>
      <div class="grid-2">
        ${toggle("sunday","Allow federal HGV Sunday/holiday driving (labour rules unchanged)")}
        ${toggle("electricNight","Remove federal night ban for electric HGVs")}
        ${toggle("zeroEmission","Zero-emission motor delivery zone")}
        ${toggle("weightLimit","Urban gross weight limit")}
        ${field("maxWeight","Maximum nominal tonnes",3.5,40,.5)}
        ${toggle("urbanWindow","Citywide motor delivery window")}
        ${field("urbanStart","Earliest urban driving hour",0,12,.5)}
        ${field("urbanEnd","Latest urban return hour",12,24,.5)}
      </div>
      <p class="fine">Urban access rules apply to the modelled tours, conservatively including the Direct trunk journey for the time window. Cargo bikes are exempt from these hypothetical motor-vehicle restrictions.</p>
      <div class="card-eyebrow">Urban charges and emissions</div>
      <div class="grid-2">
        ${field("entryFee","Urban motor vehicle entry fee CHF/entry",0,10000,1)}
        ${field("directEntries","Direct entries per tour",0,10,.25)}
        ${field("cstEntries","CST entries per tour",0,10,.25)}
        ${field("curbFee","Curbside CHF/customer visit",0,1000,.5)}
        ${field("dieselKmFee","Additional diesel CHF/urban km",0,1000,.1)}
        ${field("directUrbanPct","Direct urban km % (formula fallback)",0,100,5)}
        ${field("carbonPrice","Additional diesel CHF/tonne CO₂",0,10000,10)}
        ${field("directCo2","Direct diesel kg CO₂/km (assumed)",0,10,.05)}
        ${field("cstCo2","CST diesel kg CO₂/km (assumed)",0,10,.05)}
      </div>
      <p class="fine">Charges default to zero. Entry count is an assumption per tour; mileage and visits use routed totals when available.</p>
      <button class="btn ghost" id="reset-policy-scenario">Reset hypothetical policies</button> <button class="btn" id="run-policy-scenario">Run hypothetical scenario</button>
      <div id="policy-scenario-output" class="fine">Current plan unchanged. Run to see separate estimates and coverage.</div></div>`;
    if(!wired){
      wired=true;
      root.addEventListener("change",e=>{
        const t=e.target, side=t.dataset.side, s=current.state.policy[side];
        if(t.dataset.policyVehicle){vehiclePick[t.dataset.policyVehicle]=t.value;render(current);return;}
        if(t.dataset.policyEuro){(current.state.policy.euro[side] ||= {})[t.dataset.policyEuro]=t.value;}
        else if(t.dataset.policyPermit&&s){const v=vehiclePick[side],old=s.permits[v]||[];s.permits[v]=t.checked?[...new Set([...old,t.dataset.policyPermit])]:old.filter(x=>x!==t.dataset.policyPermit);}
        else if(t.dataset.policy&&s){s[t.dataset.policy]=t.type==="checkbox"?t.checked:t.dataset.policy==="temporary"?t.value==="true":Math.max(0,Number(t.value)||0);}
        else return;
        current.onChange();
      });
      hyp.addEventListener("change",e=>{const t=e.target;if(t.dataset.future){future[t.dataset.future]=t.type==="checkbox"?t.checked:Math.min(+t.max,Math.max(+t.min,+t.value||0));if(t.type!=="checkbox")t.value=future[t.dataset.future];document.getElementById("policy-scenario-output").textContent="Scenario changed. Run again."; }});
      hyp.addEventListener("click",e=>{
        if(e.target.id==="reset-policy-scenario"){Object.assign(future,futureDefaults);render(current);return;}
        if(e.target.id!=="run-policy-scenario")return;
        const out=document.getElementById("policy-scenario-output"), base=current.result, run=current.run, f={...future};
        out.textContent="Replanning the hypothetical scenario…";
        setTimeout(()=>{if(!out.isConnected)return;try{
          const r=run(f);
          if(!r.ok){out.textContent="Scenario infeasible or unpriced: "+r.errors.join(" · ");return;}
          out.innerHTML=`<table class="regtab"><thead><tr><th>CHF/pallet (estimates)</th><th>Current</th><th>Hypothetical</th><th>Change</th></tr></thead><tbody>${[["Direct","road_cost"],["CST","cst_cost"]].map(([l,k])=>`<tr><td>${l}</td><td>${money(base?.[k])}</td><td>${money(r[k])}</td><td>${money(r[k]-base?.[k])}</td></tr>`).join("")}</tbody></table><p>Scenario scheduled Direct ${money(r.policy.roadDelivered)} and CST ${money(r.policy.pal)} / ${money(r.policy.demand)} EUP. ${esc(r.verdict)} (estimate).</p><p>Maximum main-haul price: CHF ${money(r.m_max)} · projected annual saving CHF ${money(r.annual_saving)}.</p>
          <table class="regtab"><thead><tr><th>Scenario charge CHF/EUP</th><th>Direct</th><th>CST</th></tr></thead><tbody>${[...new Set([...Object.keys(r.policy.roadLines),...Object.keys(r.policy.cstLines)])].map(k=>`<tr><td>${esc(k)}</td><td>${money(r.policy.roadLines[k]??0)}</td><td>${money(r.policy.cstLines[k]??0)}</td></tr>`).join("")}</tbody></table><ul>${r.policy.reasons.map(x=>`<li>${esc(x)}</li>`).join("")}</ul>`;
        }catch(err){out.textContent="Scenario could not be calculated: "+err.message;}},30);
      });
    }
  }
  g.CSTPolicyUI={render};
})(window);
