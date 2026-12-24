// Before the first paint: the colors the window had last time (lib/theme.ts keeps them), so a light theme does not flash dark
try {
  var last = JSON.parse(localStorage.getItem("plyfold.theme"));
  if (last && /^[a-z]+$/.test(last.id)) {
    document.documentElement.dataset.theme = last.id;
    document.documentElement.classList.remove("dark");
    document.documentElement.classList.add(last.scheme === "light" ? "light" : "dark");
  }
} catch {
  // The default theme
}
