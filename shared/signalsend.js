/**
 * signalsend.js: lets SignalSend link a report sign-up or a card sale to the visit that brought it.
 *
 * SignalSend's tracking script (added to every page by _worker.js) remembers the visit. This file asks it
 * for an ID at the two moments that matter:
 *   - a goalkeeper report form is sent: the ID goes with the form as the hidden field `sf_signup`;
 *   - the Pay button is pressed: the ID goes onto the Stripe payment as `sf_checkout`.
 *
 * It must never cost a sign-up or a sale. With no tracking script (switched off, blocked, or the visitor said
 * no) it adds nothing and waits for nothing. With one, it waits at most 1.5 seconds. No email address is sent.
 */
(function () {
  var WAIT_MS = 1500;

  function ask(kind, pattern) {
    try {
      var api = window.sfTrack && window.sfTrack.attribution;
      if (!api || typeof api[kind] !== 'function') return null;
      // Tracking not allowed for this visitor: there is nothing to wait for.
      if (typeof api.visitorId === 'function' && !api.visitorId()) return null;
      var answer = Promise.resolve(api[kind]()).then(function (id) {
        return pattern.test(String(id || '')) ? id : null;
      }, function () { return null; });
      return Promise.race([answer, new Promise(function (done) { setTimeout(function () { done(null); }, WAIT_MS); })]);
    } catch (e) { return null; }
  }

  // One ID per order: a declined card tried again keeps the same one.
  var checkout = null;
  window.vlCheckoutId = function () {
    if (checkout) return Promise.resolve(checkout);
    return Promise.resolve(ask('checkout', /^sfc_[0-9a-f]{32}$/)).then(function (id) { return (checkout = id); });
  };

  function reportForm(form) {
    return !!form && form.tagName === 'FORM'
      && String(form.getAttribute('action') || '').indexOf('https://email.isspf.com/a.php/sub/') === 0;
  }

  // A second press during that short wait stops here, before the page's own code can report it to Meta twice.
  document.addEventListener('submit', function (ev) {
    if (ev.target && ev.target.vlSending) { ev.preventDefault(); ev.stopImmediatePropagation(); }
  }, true);

  // On `document`, so it runs after the page's own check has asked "Who do you coach?" and picked the list.
  document.addEventListener('submit', function (ev) {
    var form = ev.target;
    if (ev.defaultPrevented || !reportForm(form)) return;
    var waiting = ask('signup', /^sfs_[0-9a-f]{32}$/);
    if (!waiting) return;                                   // nothing to add: the form goes as it always did
    ev.preventDefault();
    form.vlSending = true;
    waiting.then(function (id) {
      try {
        var old = form.querySelector('input[name="sf_signup"]');
        if (old) old.remove();
        if (id) {
          var field = document.createElement('input');
          field.type = 'hidden'; field.name = 'sf_signup'; field.value = id;
          form.appendChild(field);
        }
      } catch (e) { /* send it without the ID */ }
      form.vlSending = false;                               // a stopped page load or the Back button can send it again
      HTMLFormElement.prototype.submit.call(form);          // sends at once, without running these checks again
    });
  });
})();
