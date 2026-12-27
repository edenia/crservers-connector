// Phone menu and "open now" tag. The page works without this file.
(function () {
  var toggle = document.querySelector('.menu-toggle');
  var nav = document.getElementById('nav');
  if (toggle && nav) {
    toggle.addEventListener('click', function () {
      var open = nav.classList.toggle('is-open');
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    nav.addEventListener('click', function (e) {
      if (e.target.tagName === 'A') { nav.classList.remove('is-open'); toggle.setAttribute('aria-expanded', 'false'); }
    });
  }

  // Opening hours are in Costa Rica time (UTC-6, no daylight saving).
  var tag = document.querySelector('.open-now');
  if (tag) {
    try {
      var hours = JSON.parse(tag.getAttribute('data-hours') || '[]');
      var now = new Date(Date.now() - 6 * 3600 * 1000);
      var day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][now.getUTCDay()];
      var mins = now.getUTCHours() * 60 + now.getUTCMinutes();
      var toMin = function (t) { var p = t.split(':'); return +p[0] * 60 + +p[1]; };
      var open = hours.some(function (h) {
        return h.days.indexOf(day) >= 0 && mins >= toMin(h.open) && mins < toMin(h.close);
      });
      tag.setAttribute('data-state', open ? 'open' : 'closed');
      tag.textContent = tag.getAttribute(open ? 'data-open' : 'data-closed');
      tag.hidden = false;
    } catch (e) { /* leave it hidden */ }
  }
})();
