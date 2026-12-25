/**
 * Chooses the till's look before the page paints: the new one, unless this browser
 * chose the old one.
 *   ?ui=old  goes back to the old look, and keeps it in this browser.
 *   ?ui=new  turns the new look on again, and keeps it on.
 * The choice is the browser setting localStorage['till-ui'] ('new' or 'old').
 * The new look is app-new.css, whose rules all apply only under
 * <html data-ui="new">; with it on, the brand files in brand/, shared/parts.css and
 * vendor/motion.js load as well.
 * Nothing here touches the till's data or behaviour.
 */
(function () {
  try {
    var asked = new URLSearchParams(location.search).get('ui');
    if (asked === 'new' || asked === 'old') localStorage.setItem('till-ui', asked);
    if (localStorage.getItem('till-ui') !== 'old') {
      document.documentElement.setAttribute('data-ui', 'new');
      // The shop's brand (banner, logo slot, colours) belongs to the new look only.
      var head = document.head;
      ['brand/tokens.css', 'brand/brand.css', 'brand/side-menu.css', 'shared/parts.css'].forEach(function (href) {
        var link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = href;
        head.appendChild(link);
      });
      // Motion (the framework-free Framer Motion build) for the menu fold and presses.
      var motion = document.createElement('script');
      motion.src = 'vendor/motion.js';
      head.appendChild(motion);
      var script = document.createElement('script');
      script.type = 'module';
      script.src = 'brand/brand-bar.js';
      head.appendChild(script);
    }
  } catch (error) {
    // Storage blocked: stay on the old look.
  }
})();
