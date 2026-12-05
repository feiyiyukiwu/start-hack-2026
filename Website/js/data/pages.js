// Scenario pages shipped with the repo. Only the differences from the base data are stored, so new base
// defaults still reach these pages. A browser that has no saved pages of its own starts with these;
// a browser that already has saved pages keeps its own. To refresh this file after editing pages, run
// CSTExportPages() in the browser console and paste the result here.
window.CST_DATA = window.CST_DATA || {};
window.CST_DATA.pages = [
  {
    "name": "Page 2",
    "P": { "hub_edge_lat": 47.391138, "hub_edge_lon": 8.488267 },
    "sc": { "road_vehicle": "Truck 18 t, diesel", "lm_vehicle": "Delivery van 3.5 t, electric", "hub_location": "Inner city" },
    "mode": "routed",
    "preset": null,
    "hubSel": { "Inner city": "IC1", "City edge": "CE3" },
    "dropLever": true,
    "mix": { "on": true, "streetRule": true, "vehicles": ["Delivery van 3.5 t, electric", "E-truck 7.5 t, electric", "Truck 18 t, electric", "Semi-trailer 40 t, electric"] },
    "enabled": { "restaurant": true, "cafe": true, "bar": true, "pub": true, "fast_food": true, "bakery": true, "supermarket": true, "convenience": true, "kiosk": true, "butcher": true, "greengrocer": true, "deli": true, "beverages": true },
    "notes": []
  }
];
