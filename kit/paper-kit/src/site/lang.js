(function () {
  var BASE = '/pvhv/';
  var en = BASE;
  var ko = BASE + 'ko/';
  var path = location.pathname;
  var requested = new URLSearchParams(location.search).get('lang');

  try {
    var legacyTheme = localStorage.getItem('ws-theme');
    if ((legacyTheme === 'light' || legacyTheme === 'dark') && localStorage.getItem('paper-kit-theme') === null) {
      localStorage.setItem('paper-kit-theme', legacyTheme);
    }
  } catch (error) {}

  if (path === en || path === en + 'index.html') {
    var saved;
    try { saved = localStorage.getItem('ws-lang'); } catch (error) {}
    if (requested === 'ko' || (requested !== 'en' && saved === 'ko')) {
      location.replace(ko + location.search + location.hash);
    }
  } else if ((path === ko || path === ko + 'index.html') && requested === 'en') {
    location.replace(en + location.search + location.hash);
  }

  document.addEventListener('DOMContentLoaded', function () {
    var link = document.querySelector('[data-pk="lang-link"]');
    if (!link) return;
    link.addEventListener('click', function (event) {
      if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey ||
          event.metaKey || event.shiftKey || link.hasAttribute('target')) return;
      try { localStorage.setItem('ws-lang', link.hreflang); } catch (error) {}
    });
  });
})();
