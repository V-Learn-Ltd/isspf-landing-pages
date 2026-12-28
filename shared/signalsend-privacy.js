/**
 * The "Tracking choices" control at the foot of each page (added by _worker.js with the tracking script).
 * Ticking it sets a cookie for this site only. SignalSend's script watches that cookie and stops tracking.
 */
(function () {
  var NAME = 'isspf_go_tracking_denied';
  var panel = document.getElementById('sf-privacy');
  if (!panel) return;
  var choice = panel.querySelector('input');
  var status = panel.querySelector('[role="status"]');

  function denied() {
    try { return document.cookie.split(';').some(function (c) { return c.trim() === NAME + '=1'; }); }
    catch (e) { return false; }
  }
  function show() { choice.checked = denied(); }

  show();
  choice.disabled = false;
  window.addEventListener('pageshow', show);
  choice.addEventListener('change', function () {
    var deny = choice.checked;
    try { document.cookie = NAME + '=1; Path=/; Secure; SameSite=Lax; Max-Age=' + (deny ? 31536000 : 0); } catch (e) {}
    show();
    if (choice.checked === deny) { status.textContent = deny ? "Saved. We won't track your visits to this site." : 'Saved.'; return; }
    if (deny && window.sfTrack) window.sfTrack.revokeConsent();
    status.textContent = "Your browser couldn't save this choice for next time.";
  });
})();
