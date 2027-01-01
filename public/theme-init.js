(function () {
  try {
    var raw = localStorage.getItem('crate.ui.prefs.v1');
    var parsed = raw ? JSON.parse(raw) : null;
    var t = parsed && parsed.theme;
    var isLight = t === 'linen' || t === 'paper' || t === 'light';
    var root = document.documentElement;
    root.dataset.theme = isLight ? 'linen' : 'obsidian';
    root.dataset.pdTheme = isLight ? 'light' : 'dark';
    root.classList.toggle('dark', !isLight);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', isLight ? '#eae7e1' : '#09090b');
  } catch (_) {
    document.documentElement.dataset.theme = 'obsidian';
    document.documentElement.dataset.pdTheme = 'dark';
    document.documentElement.classList.add('dark');
  }
})();
