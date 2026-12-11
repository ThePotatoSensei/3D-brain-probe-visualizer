// Usage counting with GoatCounter (https://www.goatcounter.com), only on the
// website build that has a GoatCounter site name. No cookies, no IDs: one visit
// per page load, plus a few coarse events ("a session was opened",
// "LFP was downloaded", ...), each counted at most once per visit. Nothing about
// the person, and no session or channel numbers.

const OFF_KEY = "brainviz:nocount";
const sent = new Set();

// "don't count me": remembered on this device (e.g. the site's owner)
export function countingOff() { try { return localStorage.getItem(OFF_KEY) === "1"; } catch { return false; } }
export function setCountingOff(off) { try { off ? localStorage.setItem(OFF_KEY, "1") : localStorage.removeItem(OFF_KEY); } catch { /* private mode */ } }
export const countingAvailable = () => !!document.querySelector("script[data-goatcounter]");

// opening the site with #nocount (or GoatCounter's #toggle-goatcounter) switches it for this device
if (/#(nocount|toggle-goatcounter)\b/.test(location.hash)) {
  setCountingOff(!countingOff());
  history.replaceState(null, "", location.pathname + location.search);
  setTimeout(() => alert(countingOff() ? "Visits from this browser will not be counted any more." : "Visits from this browser are counted again."), 300);
}
const queue = [];
let polling = null;

const enabled = () => !!document.querySelector("script[data-goatcounter]");

function flush() {
  const gc = window.goatcounter;
  if (!gc || typeof gc.count !== "function") return false;
  while (queue.length) {
    try { gc.count(queue.shift()); } catch { /* blocked or offline: ignore */ }
  }
  return true;
}

function send(item) {
  if (!enabled() || countingOff()) return;
  queue.push(item);
  if (flush() || polling) return;
  let tries = 0;
  polling = setInterval(() => {
    if (flush() || ++tries > 60) { clearInterval(polling); polling = null; }
  }, 500);
}

// the visit itself: just the page, without ?v=… or other query parts
export function countVisit() {
  send({ path: location.pathname || "/", title: document.title });
}

// a feature was used (once per visit)
export function track(name, title = name) {
  if (sent.has(name)) return;
  sent.add(name);
  send({ path: name, title, event: true });
}
