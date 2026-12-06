// Headless runner (macOS): osascript -l JavaScript Website/tools/run-js.js <repo-root> file1.js file2.js ...
// Loads each file in order into one global scope (like <script> tags) and prints console output. No Node needed.
ObjC.import("Foundation");
function run(argv) {
  var root = argv[0];
  var out = [];
  var g = this;
  g.window = g; g.globalThis = g;
  g.console = { log: function () { out.push(Array.prototype.slice.call(arguments).join(" ")); } };
  for (var i = 1; i < argv.length; i++) {
    var p = argv[i].charAt(0) === "/" ? argv[i] : root + "/" + argv[i];
    var s = $.NSString.stringWithContentsOfFileEncodingError($(p), $.NSUTF8StringEncoding, null);
    if (!s || !s.js) { out.push("cannot read " + p); continue; }
    try { (0, eval)(s.js); } catch (e) { out.push("ERROR in " + argv[i] + ": " + e + " line " + e.line); }
  }
  return out.join("\n");
}
