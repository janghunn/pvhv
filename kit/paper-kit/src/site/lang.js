(function () {
  var BASE = '/pvhv/';
  var en = BASE;
  var ko = BASE + 'ko/';
  var path = location.pathname;
  var requested = new URLSearchParams(location.search).get('lang');
  var suffix = location.search + location.hash;
  var redirectKey = 'pk-lang-redirect';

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
      try {
        sessionStorage.setItem(redirectKey, JSON.stringify({ to: ko + suffix, length: history.length }));
      } catch (error) {}
      location.replace(ko + suffix);
    }
  } else if (path === ko || path === ko + 'index.html') {
    // shortcut: history.length can match at the browser's cap after a cancelled redirect, use a navigation-bound marker when browsers expose one here.
    if (requested === 'en' || (requested !== 'ko' && redirect && redirect.to === path + suffix &&
        redirect.length === history.length && savedLanguage() === 'en')) {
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
