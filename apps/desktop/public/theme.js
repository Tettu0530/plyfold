// Before the first paint: the colors the window had last time (lib/theme.ts keeps them), so a light theme does not flash dark
try {
  var last = JSON.parse(localStorage.getItem("plyfold.theme"));
  if (last && /^[a-z0-9:/-]+$/.test(last.id)) {
    var root = document.documentElement;
    root.dataset.theme = last.id;
    root.classList.remove("dark");
    root.classList.add(last.scheme === "light" ? "light" : "dark");
    for (var name in last.colors || {}) root.style.setProperty(name, last.colors[name]);
  }
} catch {
  // The default theme
}
