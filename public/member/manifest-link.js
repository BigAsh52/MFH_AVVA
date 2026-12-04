// Points this page's manifest at the member's own start URL (see the
// /app/manifest.json route in server.js), so "Add to Home Screen" on iPhone
// saves an app that opens into the member's account rather than a page with
// no access code.
(function () {
  try {
    var t = new URLSearchParams(location.search).get('t') || localStorage.getItem('medfit_member_token');
    if (!t) return;
    var link = document.querySelector('link[rel="manifest"]');
    if (link) link.href = 'manifest.json?t=' + encodeURIComponent(t);
  } catch (e) {}
})();
