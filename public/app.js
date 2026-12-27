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

// "Are you sure?" pop-up before an admin deletes a shop. Cancel, Escape or tapping outside closes it.
document.addEventListener("click", (e) => {
  if (!(e.target instanceof Element)) return;
  const opener = e.target.closest("[data-delete-shop]");
  if (opener) {
    const dialog = document.getElementById("delete-shop");
    const n = Number(opener.dataset.listings);
    dialog.querySelector("form").action = `/admin/shops/${opener.dataset.deleteShop}/delete`;
    dialog.querySelector("[data-shop-name]").textContent = opener.dataset.name;
    dialog.querySelector("[data-shop-listings]").textContent = n ? ` and its ${n} listing${n === 1 ? "" : "s"}` : "";
    dialog.showModal();
  } else if (e.target.closest("[data-close-dialog]") || e.target.matches("dialog.confirm")) {
    e.target.closest("dialog").close();
  }
});
