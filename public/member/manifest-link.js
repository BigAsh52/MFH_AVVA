// Keeps the member's access code in the address of every Avva page.
//
// Why: an iPhone Home Screen app has its own storage, separate from Safari,
// and opens whatever address it was saved from. If the address carries the
// access code (?t=...), the saved app (or a link copied from Chrome into
// Safari) can always find the member again. Also points the page's manifest
// at the member's own start URL (see the /app/manifest.json route).
(function () {
  try {
    var params = new URLSearchParams(location.search);
    var t = params.get('t');
    var stored = localStorage.getItem('medfit_member_token');

    // No code in the address, but this browser knows it: put it back.
    if (!t && stored) {
      t = stored;
      params.set('t', t);
      history.replaceState(null, '', location.pathname + '?' + params.toString() + location.hash);
    }

    // A code in the address, but this browser doesn't know the member yet
    // (fresh Home Screen app, or a different browser): let the welcome page
    // look it up first. The welcome page handles itself.
    if (t && !localStorage.getItem('medfit_member_id') && !/welcome\.html$/.test(location.pathname)) {
      location.replace('welcome.html?t=' + encodeURIComponent(t));
      return;
    }

    if (t) {
      var link = document.querySelector('link[rel="manifest"]');
      if (link) link.href = 'manifest.json?t=' + encodeURIComponent(t);
    }
  } catch (e) {}
})();
