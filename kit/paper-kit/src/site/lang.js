(function () {
  var BASE = '/pvhv/';
  var en = BASE;
  var ko = BASE + 'ko/';
  var path = location.pathname;
  var requested = new URLSearchParams(location.search).get('lang');
  var suffix = location.search + location.hash;
  var redirectKey = 'pk-lang-redirect';
  var entryKey = typeof navigation === 'undefined' ? undefined : navigation?.currentEntry?.key;

  try {
    var legacyTheme = localStorage.getItem('ws-theme');
    if ((legacyTheme === 'light' || legacyTheme === 'dark') && localStorage.getItem('paper-kit-theme') === null) {
      localStorage.setItem('paper-kit-theme', legacyTheme);
    }
  } catch (error) {}

  var redirect;
  try {
    var marker = sessionStorage.getItem(redirectKey);
    sessionStorage.removeItem(redirectKey);
    redirect = JSON.parse(marker);
  } catch (error) {}

  function savedLanguage() {
    try { return localStorage.getItem('ws-lang'); } catch (error) {}
  }

  if (path === en || path === en + 'index.html') {
    if (requested === 'ko') {
      location.replace(ko + suffix);
    } else if (requested !== 'en' && savedLanguage() === 'ko') {
      var destination = ko + suffix;
      try {
        // shortcut: History length can match after a cancelled redirect, remove this fallback when supported browsers expose entry keys.
        var pending = entryKey ? { to: destination, key: entryKey } : { to: destination, length: history.length };
        sessionStorage.setItem(redirectKey, JSON.stringify(pending));
      } catch (error) {}
      location.replace(destination);
    }
  } else if (path === ko || path === ko + 'index.html') {
    if (requested === 'en' || (requested !== 'ko' && redirect && redirect.to === path + suffix &&
        (entryKey ? redirect.key === entryKey && redirect.length === undefined
          : redirect.length === history.length && redirect.key === undefined) && savedLanguage() === 'en')) {
      location.replace(en + suffix);
    }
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
