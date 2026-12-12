// The viewer page's chrome classes, before the <nav> is painted (see body.embedded-viewer in portal/viewer.css). Loaded
// as a plain synchronous script, the very first thing in <body> of portal/viewer.html and local/index.html (#1513: was an
// inline script; external so the local viewer runs under a CSP without 'unsafe-inline').
(function () {
  // The local viewer (#1513) is never a reading station window nor a reading session: it keeps its top bar.
  if (window.SB_MODE === "local") return;
  // A reading station's primary viewer window (#700): no navbar; the patient-info/tools row is its top row.
  if (window.SBReadingStation && SBReadingStation.isChromeless(window)) document.body.classList.add("embedded-viewer", "station-viewer");
  // A reading session (#954): no navbar either, its height goes to the images; #rb-account holds Studies and Logout.
  // ReadingBar takes this back if the session turns out not to be active.
  else if (/[?&]rs=[^&]/.test(window.location.search)) document.body.classList.add("embedded-viewer", "reading-chromeless");
})();
