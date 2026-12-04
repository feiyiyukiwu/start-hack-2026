# Challenge brief — Cargo sous terrain (CST) last mile

## Introduction
Cargo sous terrain (CST) is developing a new logistics chain for Swiss cities: goods are bundled in a consolidation hub on the outskirts, carried by a cable-pulled freight funicular to a distribution hub in or near the city, and delivered from there to businesses. The promise: fewer trucks, less noise and fewer emissions in city centres. The catch: every extra transfer costs time and money, and today this chain often can't compete with a direct truck, on cost or on time. The last mile is where it wins or loses. Your challenge: design the last mile that makes every pallet competitive with the truck, and build the model that proves it.

## Lead question
How must last-mile distribution from the urban hub be organised so that the entire chain stays competitive per pallet, in cost and in time, with today's direct road logistics?

## Your scenario
Choose your own delivery area and hub location, one or more product groups (e.g. chilled groceries, gastronomy supplies, construction materials, parcels) and your target customers. Explain why your product groups suit the hub model. Derive your volumes from public data (e.g. OpenStreetMap, BFS).

Example to get you started: a café and bakery chain with 10 shops in Zurich needs about 2 pallets per shop before 7am every morning. Which vehicles, how many tours, how many staff, and at what cost per pallet compared with its current truck delivery? Step 2: a fruit and vegetable wholesaler joins, supplying restaurants and shops in the same area. How do drop size, number of tours and cost per pallet change when both flows are bundled, with chilled and ambient goods on the same tour?

## What you deliver
1. **Cost comparison:** a transparent cost per pallet (TCO), hub model vs. direct truck. The freight funicular is a variable: you must show the maximum main-haul cost per pallet at which your concept keeps the whole chain competitive.
2. **Operational concept:** vehicles (e-cargo bikes, e-vans, autonomous shuttles...), tours, delivery windows, staffing, one typical day.
3. **Business case:**
   - Break-even: from how many pallets per stop, which distances and daily volumes does the hub model pay off?
   - Bundling: how does the cost per pallet change when more shippers join the same tours?
   - Hub position: city edge vs. city centre, what changes?
   - Load carriers: Euro-pallet, roll container or micro-hub box, and what does the transfer from the CST cargo unit cost?
4. **Revenue:** a willingness-to-pay matrix per customer segment. Distinguish shippers, who usually pay for transport, from receivers, who benefit from the service (night delivery, narrow time slots, emission-free delivery, no storage in the city). Add extra revenue streams (returns, empty load carriers, hub space rental, services for cities).
5. **Pilot:** a Minimum Viable Pilot in a real neighbourhood: where, how long, at what cost, with which partners and KPIs.

## Prototype
- **Required:** an interactive cost model (spreadsheet or Python is enough) where the jury can change an assumption, such as pallets per stop or hourly wage, and instantly see the impact on cost per pallet.
- **Required:** one of the following: last-mile route optimisation (e.g. Google OR-Tools, OpenRouteService) or a simulation of hub and last-mile operations (e.g. SimPy).
- **Bonus:** a small digital twin of the hub and its last mile (e.g. Streamlit), testing scenarios like a demand peak or a funicular breakdown.

## Data
CST provides a data pack (road baseline based on the ASTAG cost model, vehicle costs, hub space costs, handling rates, funicular specifications, staff costs and emission factors) and a case handbook. Everything else, such as hub equipment or volumes, is your own assumption: label it clearly.

## Rules
- All figures per pallet
- CST data and your own assumptions clearly separated
- Feasible with today's vehicles and Swiss rules (driver working hours, night and Sunday driving restrictions, city delivery windows)

## Final pitch
Slides followed by Q&A, including a live demo in which the jury changes an assumption and sees the impact on cost per pallet.
