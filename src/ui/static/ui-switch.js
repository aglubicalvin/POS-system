/**
 * Chooses the till's look before the page paints. Off by default.
 *   ?ui=new  turns the new look on, and keeps it on in this browser.
 *   ?ui=old  turns it off again, and keeps it off.
 * The choice is the browser setting localStorage['till-ui'] ('new' or 'old').
 * The new look is app-new.css, whose rules all apply only under
 * <html data-ui="new">. Nothing here touches the till's data or behaviour.
 */
(function () {
  try {
    var asked = new URLSearchParams(location.search).get('ui');
    if (asked === 'new' || asked === 'old') localStorage.setItem('till-ui', asked);
    if (localStorage.getItem('till-ui') === 'new') document.documentElement.setAttribute('data-ui', 'new');
  } catch (error) {
    // Storage blocked: stay on the old look.
  }
})();
