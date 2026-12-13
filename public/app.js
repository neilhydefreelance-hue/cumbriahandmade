// Registers the service worker so the site can be installed as an app and shows a friendly page when offline.
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
}

// The phone Back bar returns to the previous page on this site, like the phone's own back button.
// Arriving from elsewhere (a link in an email, say), it goes to the screen the page belongs to instead.
document.addEventListener("click", (e) => {
  const link = e.target instanceof Element && e.target.closest("[data-back]");
  if (!link) return;
  let fromHere = false;
  try { fromHere = new URL(document.referrer).origin === location.origin; } catch {}
  if (fromHere && history.length > 1) {
    e.preventDefault();
    history.back();
  }
});
