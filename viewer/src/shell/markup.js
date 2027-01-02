// The viewer's markup: the top bar (none with mount's chrome "compact": src/index.js moves its controls into the
// toolbar's row), the open screen, the toolbar, the panes' template, the dialogs and the status bar.
// mount() (src/index.js) puts it in its element, for every page that shows the viewer, app/index.html included. Adding
// a part: write its HTML here. `style="..."` is fine here (mount applies it through the style object, so a policy
// without 'unsafe-inline' takes it) but not in HTML made by a script; no <script> and no <style>. Bootstrap's menus and
// folds take data-dv-toggle for data-toggle (scripts/build-jquery.mjs). The texts are English: src/shell/language.js
// translates them when the viewer is mounted. What is a name, a version, a key or a letter of the patient's
// orientation is in an element with translate="no".
import { VERSION } from "../version.js";

const LOGO = new URL("../../app/img/dcmnorm-icon.png", import.meta.url).href;

export const MARKUP = `
  <nav role="navigation" class="navbar navbar-default navbar-fixed-top">
    <div class="container-fluid local-topbar">
      <!-- Brand, as on the dcmnorm site (https://pohcee.github.io/dcmnorm/): the project icon and name link to the GitHub repository.
           What is hidden here is for src/viewer/branding.js to show, once it is known whether the viewer has a host. -->
      <div class="dv-brand">
        <a class="dv-brand-home" href="https://github.com/pohcee/dcmnorm" data-dv-brand="home" target="_blank" rel="noopener noreferrer" title="dcmnorm on GitHub">
          <img class="dv-brand-icon" data-dv-brand="logo" src="${LOGO}" alt="dcmnorm Viewer" width="34" height="34" translate="no" />
        </a>
        <div class="dv-brand-text">
          <div class="dv-brand-row">
            <a class="dv-brand-name" href="https://github.com/pohcee/dcmnorm" data-dv-brand="home" target="_blank" rel="noopener noreferrer"><span data-dv-brand="name" translate="no">dcmnorm Viewer</span></a>
            <!-- Its title is branding.js's. -->
            <span class="dv-brand-version" data-dv-brand="links" title="Viewer version" translate="no" hidden>v${VERSION}</span>
            <a class="dv-pill" href="https://github.com/pohcee/dcmnorm" data-dv-brand="links" hidden target="_blank" rel="noopener noreferrer" title="Source code on GitHub"><svg class="dv-pill-icon" viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg> <span translate="no">GitHub</span></a>
            <a class="dv-pill" href="https://pohcee.github.io/dcmnorm/" data-dv-brand="links" hidden target="_blank" rel="noopener noreferrer" title="The dcmnorm toolkit and its in-browser demo"><span translate="no">dcmnorm toolkit</span></a>
          </div>
          <span class="dv-brand-subtitle" data-dv-brand="subtitle" hidden></span>
        </div>
      </div>
      <span class="local-not-diagnostic" id="local-topbar-notice" data-dv-brand="notice">Not for diagnostic use</span>
      <a href="https://github.com/pohcee/dcmnorm/blob/main/docs/viewer.md" data-dv-brand="help" target="_blank" rel="noopener noreferrer" class="local-topbar-help" id="local-help-link" aria-label="Help" title="How this viewer works (opens the dcmnorm docs)"><span class="glyphicon glyphicon-question-sign" aria-hidden="true"></span> <span class="dv-chrome-label">Help</span></a>
      <!-- The site has a newer version of the viewer (src/updates.js shows it and writes its texts). -->
      <div class="btn-group dv-update" id="dv-update" hidden>
        <button type="button" class="btn btn-default btn-sm dropdown-toggle" id="dv-btn-update" data-dv-toggle="dropdown" aria-haspopup="true" aria-expanded="false"
          aria-label="A newer version of the viewer is available" title="A newer version of the viewer is available"><span class="glyphicon glyphicon-refresh" aria-hidden="true"></span></button>
        <ul class="dropdown-menu dropdown-menu-right" role="menu" id="dv-update-menu">
          <li role="presentation" class="dv-update-says"><span id="dv-update-text"></span></li>
          <li role="presentation"><a href="#" role="menuitem" id="dv-update-reload">Reload with the new version</a></li>
          <li role="presentation" class="dv-update-says"><small id="dv-update-note" role="status"></small></li>
        </ul>
      </div>
      <!-- Save (src/viewer/study-save.js shows it once a study opens with a sink; DcmnormViewer.sink() null keeps it hidden). -->
      <span id="dv-save-note" class="dv-save-note" hidden></span>
      <div class="btn-group dv-save-group" id="dv-save-group" hidden>
        <button type="button" class="btn btn-default btn-sm" id="dv-btn-save" aria-label="Save" title="Save your work to the study">
          <span class="glyphicon glyphicon-floppy-disk"></span> <span class="dv-chrome-label">Save</span> <span class="badge" id="dv-save-badge"></span>
        </button>
        <button type="button" class="btn btn-default btn-sm dropdown-toggle" data-dv-toggle="dropdown" id="dv-save-toggle" aria-haspopup="true" aria-expanded="false"
          aria-label="Save options" title="Save options"><span class="caret"></span></button>
        <ul class="dropdown-menu dropdown-menu-right" role="menu" id="dv-save-menu">
          <!-- With chrome "compact" (src/index.js) the toolbar's Save as DICOM is here, so the row has one save control. -->
          <li role="presentation"><a href="#" role="menuitem" id="dv-save-image" hidden>Save this image to the study</a></li>
          <!-- The patient's studies are listed after it, when there are several (src/viewer/study-save.js). -->
          <li role="presentation" class="dropdown-header" id="dv-save-studies" hidden>Save images to</li>
          <li class="divider" role="separator" id="dv-save-studies-end" hidden></li>
          <li role="presentation"><a href="#" role="menuitem" id="dv-save-name">Set your name&hellip;</a></li>
          <li role="presentation"><a href="#" role="menuitem" id="dv-save-download" hidden>Download instead</a></li>
          <li role="presentation"><a href="#" role="menuitem" id="dv-save-discard" hidden>Discard what could not be stored&hellip;</a></li>
        </ul>
      </div>
      <button type="button" class="btn btn-default btn-sm" id="local-btn-open" aria-label="Open..." hidden title="Close these files and open others">
        <span class="glyphicon glyphicon-folder-open"></span> <span class="dv-chrome-label">Open...</span>
      </button>
    </div>
  </nav>

  <!-- The start screen (src/viewer/open-shell.js): the viewer's area while no study is open. -->
  <div id="local-start" class="local-start">
    <div class="local-start-card">
      <h1 data-dv-start="title">Open a study</h1>
      <p class="local-start-lead" data-dv-brand="local" data-dv-start="lead" hidden>DICOM files, folders, patient discs and whole slide files (SVS, NDPI, TIFF, OME-TIFF and others) open right here in your browser.</p>
      <div id="local-start-choose">
        <div class="local-start-actions">
          <button type="button" class="btn btn-primary btn-lg" id="local-btn-folder" data-dv-start="folder"><span class="glyphicon glyphicon-folder-open"></span> <span>Open folder or disc...</span></button>
          <button type="button" class="btn btn-default btn-lg" id="local-btn-files" data-dv-start="files"><span class="glyphicon glyphicon-file"></span> <span>Open files...</span></button>
          <!-- Several sources of the page, beside a button of the viewer's own (src/viewer/start-sources.js). -->
          <div class="btn-group local-start-others" id="local-start-others" hidden>
            <button type="button" class="btn btn-default btn-lg dropdown-toggle" id="local-btn-others" data-dv-toggle="dropdown" data-dv-start="others" aria-haspopup="true" aria-expanded="false"><span class="glyphicon glyphicon-cloud"></span> <span>Open from the web</span></button>
            <ul class="dropdown-menu" role="menu" aria-labelledby="local-btn-others"></ul>
          </div>
        </div>
        <div id="local-drop" class="local-drop" data-dv-start="drop">Or drop files here</div>
        <input type="file" id="local-input-folder" webkitdirectory multiple hidden aria-label="Folder" />
        <input type="file" id="local-input-files" multiple hidden aria-label="Files" accept=".dcm,.zip,.tgz,.tar,.gz,application/dicom,.svs,.tif,.tiff,.scn,.bif,.ndpi" />
      </div>
      <div id="local-start-progress" class="local-start-progress" hidden>
        <span class="glyphicon glyphicon-hourglass"></span> <span id="local-start-progress-text">Reading the files...</span>
      </div>
      <div id="local-patient-chooser" class="local-patient-chooser" hidden>
        <h2>These files hold more than one patient. Choose one:</h2>
        <div id="local-patient-list" class="local-patient-list"></div>
      </div>
      <div id="local-start-message" class="local-start-message" role="status" hidden></div>
      <button type="button" class="btn btn-primary local-start-again" id="local-start-again" hidden>Try again</button>
      <div id="local-start-unsupported" class="local-start-message error" role="alert" hidden></div>
      <!-- The panel of a source of the page (src/viewer/start-sources.js). -->
      <section id="local-source-panel" class="local-source-panel" aria-labelledby="local-source-title" hidden>
        <div class="local-source-head">
          <button type="button" class="btn btn-default btn-sm" id="local-source-back"><span class="glyphicon glyphicon-chevron-left"></span> <span>Back</span></button>
          <h2 id="local-source-title"></h2>
        </div>
        <div id="local-source-body"></div>
      </section>
      <p class="local-start-footer" data-dv-brand="local" data-dv-start="footer" hidden><span class="glyphicon glyphicon-lock"></span> <span>Nothing is uploaded. The files are read in this browser and nothing of them is kept after you close the page.</span></p>
    </div>
  </div>

  <!-- On a phone (src/viewer/layout-state.js PhoneLayout; only shown there): one row at the top with the series list's
       button, the patient's name (moved here from the toolbar's row; a tap shows the other details), Save (moved here
       from the top bar) and the menu, which has what else the top bar holds. The tools are the bottom row then. -->
  <div class="dv-phone-top" id="dv-phone-top">
    <button type="button" class="dv-phone-btn" id="dv-phone-series" aria-label="Series" title="Series and findings"
      aria-expanded="false" aria-controls="dv-phone-scrim"><span class="glyphicon glyphicon-th-list" aria-hidden="true"></span></button>
    <div class="dv-phone-name" id="dv-phone-name" role="button" tabindex="0" aria-expanded="false" aria-controls="dv-phone-details"
      title="The patient's details"></div>
    <div class="dv-phone-save" id="dv-phone-save"></div>
    <button type="button" class="dv-phone-btn" id="dv-phone-more" aria-label="Menu" title="Menu" aria-haspopup="true"
      aria-expanded="false" aria-controls="dv-phone-sheet"><span class="glyphicon glyphicon-option-vertical" aria-hidden="true"></span></button>
  </div>
  <div class="dv-phone-details" id="dv-phone-details" role="region" aria-label="Patient" hidden></div>
  <div class="dv-phone-sheet" id="dv-phone-sheet" role="menu" aria-label="Menu" hidden>
    <div class="dv-phone-sheet-items" id="dv-phone-sheet-items"></div>
    <!-- A host's panels (src/extensions/page.js): each opens over the whole viewer here. -->
    <div class="dv-phone-panels" id="dv-phone-panels"></div>
  </div>
  <!-- Beside the series list (and the menus above) on a phone: a tap here closes them. -->
  <div class="dv-phone-scrim" id="dv-phone-scrim" hidden></div>

  <div class="viewer-shell">
    <div id="patient-info-bar" class="patient-info-bar">
      <div id="patient-info-meta" class="patient-info-meta"></div>
      <!-- On a tablet (layout-state.js PhoneLayout, dv-touch): shows or folds the series list, which upright opens over
           the images. First on the row (app/css/tablet.css), and first under the patient's details when they wrap. -->
      <button type="button" class="btn btn-default btn-sm dv-side-toggle" id="dv-side-toggle" aria-label="Series list"
        aria-expanded="true" title="Series list"><span class="glyphicon glyphicon-th-list" aria-hidden="true"></span></button>
      <div class="patient-info-toolbar">
        <div class="viewer-toolbar-actions" id="viewer-toolbar-actions" style="display:none;">
          <!-- Explicit per-level stepping for the active pane: Series (a different series
               entirely), Instance (the next whole DICOM object - real image, or PDF/SR/KOS/PR
               document), Frame (within the current instance only, no cascading). Complements
               Page Up/Down, ↑/↓, Left/Right, Shift+↑/↓ and mouse-wheel/drag scroll (which DOES
               cascade frame → instance for a smooth continuous browse) - see
               ViewportController.navigateSeries/navigateInstance/stepImageSelection. -->
          <div class="btn-group" id="btn-nav-group">
            <button class="btn btn-default btn-sm" id="btn-nav-series-prev" title="Previous series (Shift+↑)">
              <span class="glyphicon glyphicon-fast-backward"></span>
            </button>
            <button class="btn btn-default btn-sm" id="btn-nav-instance-prev" title="Previous instance (←)">
              <span class="glyphicon glyphicon-backward"></span>
            </button>
            <button class="btn btn-default btn-sm" id="btn-nav-frame-prev" title="Previous frame">
              <span class="glyphicon glyphicon-chevron-left"></span>
            </button>
            <button class="btn btn-default btn-sm" id="btn-nav-frame-next" title="Next frame">
              <span class="glyphicon glyphicon-chevron-right"></span>
            </button>
            <button class="btn btn-default btn-sm" id="btn-nav-instance-next" title="Next instance (→)">
              <span class="glyphicon glyphicon-forward"></span>
            </button>
            <button class="btn btn-default btn-sm" id="btn-nav-series-next" title="Next series (Shift+↓)">
              <span class="glyphicon glyphicon-fast-forward"></span>
            </button>
            <!-- A slide's study with 2+ slides: the previous / next slide and the pane's slide tray (ViewportController
                 _paintSlideToolbar); hidden otherwise. -->
            <button class="btn btn-default btn-sm" id="btn-nav-slide-prev" title="Previous slide (,)" style="display:none;">
              <span class="glyphicon glyphicon-step-backward"></span>
            </button>
            <button class="btn btn-default btn-sm" id="btn-slide-tray" title="Slide tray: show or hide the slides of this study" aria-pressed="false" style="display:none;">
              <span class="glyphicon glyphicon-th-list"></span>
            </button>
            <button class="btn btn-default btn-sm" id="btn-nav-slide-next" title="Next slide (.)" style="display:none;">
              <span class="glyphicon glyphicon-step-forward"></span>
            </button>
          </div>
          <!-- Scroll/Window-Level/Zoom/Pan (+ Rotate, MPR's stand-in for Scroll) are a single
               mutually-exclusive tool selection (viewerToolMode) - grouped into one segmented
               control instead of four separate buttons; see .tool-segmented above. -->
          <div class="tool-segmented" id="btn-tool-mode-group">
            <button class="btn btn-default btn-sm" id="btn-tool-scroll"
              title="Scroll (S; Page Up/Down or ↑/↓ always scroll) — mouse wheel scrolls through the series">
              <span class="glyphicon glyphicon-resize-vertical"></span>
              <span class="btn-label">Scroll</span>
            </button>
            <button class="btn btn-default btn-sm" id="btn-tool-mpr-rotate" style="display:none;"
              title="Rotate — drag rotates the MPR plane, mouse wheel scrolls through depth">
              <span class="glyphicon glyphicon-refresh"></span>
              <span class="btn-label">Rotate</span>
            </button>
            <div class="btn-group" id="btn-tool-window-group">
              <button class="btn btn-default btn-sm" id="btn-tool-window"
                title="Window/Level (W) — drag the image to adjust window and level">
                <span class="glyphicon glyphicon-adjust"></span>
                <span class="btn-label">Window/Level</span>
              </button>
              <button class="btn btn-default btn-sm tool-panel-toggle" id="btn-tool-window-toggle"
                title="Window/Level presets and adjustments">
                <span class="glyphicon glyphicon-chevron-down"></span>
              </button>
            </div>
            <div class="btn-group" id="btn-tool-zoom-group">
              <button class="btn btn-default btn-sm" id="btn-tool-zoom" title="Zoom (Z) — mouse wheel zooms the image">
                <span class="glyphicon glyphicon-zoom-in"></span>
                <span class="btn-label">Zoom</span>
              </button>
              <button class="btn btn-default btn-sm tool-panel-toggle" id="btn-tool-zoom-toggle"
                title="Zoom presets and controls">
                <span class="glyphicon glyphicon-chevron-down"></span>
              </button>
            </div>
            <button class="btn btn-default btn-sm" id="btn-tool-pan" title="Pan (P) — drag the image to pan">
              <span class="glyphicon glyphicon-move"></span>
              <span class="btn-label">Pan</span>
            </button>
            <!-- Measure: the last-used measuring tool; the chevron opens the tool list and this image's
                 measurements (#measure-tool-panel). Keys M G O E X F U Q T D pick a tool directly. -->
            <div class="btn-group" id="btn-tool-measure-group" style="display:none;">
              <button class="btn btn-default btn-sm" id="btn-tool-measure"
                title="Measure: Length (M) — draw on the image; Delete removes the selected one">
                <span class="measure-tool-icon"><svg class="measure-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 14 14 2M1 11.5 4.5 15M11.5 1 15 4.5"/></svg></span>
                <span class="btn-label">Measure</span>
              </button>
              <button class="btn btn-default btn-sm tool-panel-toggle" id="btn-tool-measure-toggle"
                title="Measuring tools and the measurements on this image">
                <span class="glyphicon glyphicon-chevron-down"></span>
              </button>
            </div>
            <!-- Segment: the last-used drawing tool; the chevron opens the tools (#segment-tool-panel, src/viewer/segmentation-tools.js). -->
            <div class="btn-group" id="btn-tool-segment-group" style="display:none;">
              <button class="btn btn-default btn-sm" id="btn-tool-segment"
                title="Draw segments (B) — brush, eraser and outlines that are filled">
                <span class="measure-tool-icon"><svg class="measure-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 2.5 7 9M7 9l-1.8-.6C3.4 8.6 3.6 11 1.8 12.4c2 1.3 5.6 1 6.4-1.2z"/></svg></span>
                <span class="btn-label">Segment</span>
              </button>
              <button class="btn btn-default btn-sm tool-panel-toggle" id="btn-tool-segment-toggle"
                title="Tools for drawing segments">
                <span class="glyphicon glyphicon-chevron-down"></span>
              </button>
            </div>
          </div>
          <div id="multiframe-controls" class="multiframe-controls" style="display:none;">
            <button class="btn btn-default btn-sm" id="btn-multiframe-play" title="Play">
              <span class="glyphicon glyphicon-play"></span>
              <span id="btn-multiframe-play-label">Play</span>
            </button>
            <span class="mono multiframe-fps-label" translate="no">FPS</span>
            <input type="number" id="multiframe-fps" class="multiframe-fps-input mono" min="0.1" max="120" step="any"
              value="15" title="Frames per second" />
            <span id="multiframe-frame-label" class="multiframe-frame-label mono">Frame 1/1</span>
          </div>
          <div class="btn-group" id="btn-transform-select">
            <button type="button" class="btn btn-default btn-sm dropdown-toggle" data-dv-toggle="dropdown"
              title="Transform — rotate or flip the displayed image">
              <span class="glyphicon glyphicon-repeat"></span>
              <span class="btn-label">Transform</span> <span class="caret"></span>
            </button>
            <ul class="dropdown-menu" role="menu" id="transform-select-menu">
              <li><a href="#" id="btn-transform-rotate-cw">Rotate 90° Clockwise</a></li>
              <li><a href="#" id="btn-transform-rotate-ccw">Rotate 90° Counterclockwise</a></li>
              <li><a href="#" id="btn-transform-rotate-180">Rotate 180°</a></li>
              <li role="separator" class="divider"></li>
              <li><a href="#" id="btn-transform-flip-h">Flip Horizontal (Mirror)</a></li>
              <li><a href="#" id="btn-transform-flip-v">Flip Vertical</a></li>
              <li role="separator" class="divider"></li>
              <li><a href="#" id="btn-transform-reset">Reset Transform</a></li>
            </ul>
          </div>
          <div class="btn-group" id="btn-mpr-select" style="display:none;">
            <button class="btn btn-default btn-sm" id="btn-tool-mpr"
              title="MPR / 3D — view this CT/MR/PT series as a freely rotatable volume: planes (MPR) or 3D volume rendering (V). Click again to exit">
              <span class="glyphicon glyphicon-globe mpr-icon-plane"></span>
              <svg class="measure-icon mpr-icon-3d" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M8 1.8 13.5 4.9v6.2L8 14.2 2.5 11.1V4.9z"/><path d="M2.5 4.9 8 8l5.5-3.1M8 8v6.2"/></svg>
              <span class="btn-label" translate="no">MPR</span>
            </button>
            <button class="btn btn-default btn-sm tool-panel-toggle" id="btn-tool-mpr-toggle"
              title="MPR / 3D view: Axial, Coronal, Sagittal or 3D, slab or 3D preset">
              <span class="glyphicon glyphicon-chevron-down"></span>
            </button>
          </div>
          <div class="btn-group" id="btn-tool-crosshair-group" style="display:none;">
            <button class="btn btn-default btn-sm" id="btn-tool-crosshair"
              title="Crosshair (C) — click a point in this pane to jump every linked pane to the same anatomic position">
              <span class="glyphicon glyphicon-screenshot"></span>
              <span class="btn-label">Crosshair</span>
            </button>
          </div>
          <div class="btn-group" id="btn-link-select">
            <button class="btn btn-default btn-sm" id="btn-tool-link"
              title="Link — sync every visible pane: crosshair/reference lines and synced scroll/window-level/zoom-pan, including current-vs-prior comparisons">
              <span class="glyphicon glyphicon-link"></span>
              <span class="btn-label">Link</span>
            </button>
            <button class="btn btn-default btn-sm tool-panel-toggle" id="btn-tool-link-toggle"
              title="Choose what stays linked">
              <span class="glyphicon glyphicon-chevron-down"></span>
            </button>
          </div>
          <div class="viewer-toolbar-actions-right">
            <!-- Metadata + Histogram merged into one Info menu (toolbar redesign, 2026-08) - both
                 are "inspect, don't modify" actions on the current image, used less often than
                 the pointer tools, so one icon's worth of toolbar space covers both. -->
            <div class="btn-group" id="btn-info-select">
              <button type="button" class="btn btn-default btn-sm dropdown-toggle" data-dv-toggle="dropdown"
                title="Info — metadata, histogram &amp; diagnostics">
                <span class="glyphicon glyphicon-info-sign"></span>
                <span class="btn-label">Info</span> <span class="caret"></span>
              </button>
              <ul class="dropdown-menu dropdown-menu-right" role="menu">
                <li><a href="#" id="btn-show-metadata"><span class="glyphicon glyphicon-info-sign"></span> Metadata</a></li>
                <li><a href="#" id="btn-tool-histogram"><span class="glyphicon glyphicon-stats"></span> Histogram</a></li>
                <li class="divider" role="separator"></li>
                <li><a href="#" id="btn-diagnostics" role="menuitemcheckbox" aria-checked="false"><span class="glyphicon glyphicon-dashboard"></span> Diagnostics</a></li>
                <li><a href="#" id="btn-overlay-rules" title="What the corners of the images say, by rules"><span class="glyphicon glyphicon-text-size"></span> Text on the images...</a></li>
                <li><a href="#" id="btn-settings-export" title="Your settings and hanging protocols as a file, for another computer"><span class="glyphicon glyphicon-export"></span> Export my settings</a></li>
                <li><a href="#" id="btn-settings-import"><span class="glyphicon glyphicon-import"></span> Import my settings...</a></li>
                <li><a href="#" id="btn-updates" role="menuitemcheckbox" aria-checked="true" title="An icon at the top when the site has a newer version of the viewer than this page runs"><span class="glyphicon glyphicon-refresh"></span> Tell me about newer versions</a></li>
              </ul>
            </div>
            <button class="btn btn-default btn-sm" id="btn-save-image" title="Save Image">
              <span class="glyphicon glyphicon-download-alt"></span>
              <span class="btn-label">Save Image</span>
            </button>
            <button class="btn btn-default btn-sm" id="btn-save-image-dicom" title="Save as DICOM" style="display:none;">
              <span class="glyphicon glyphicon-floppy-disk"></span>
              <span class="btn-label">Save as DICOM</span>
            </button>
            <button class="btn btn-default btn-sm" id="btn-save-movie" title="Save Movie" style="display:none;">
              <span class="glyphicon glyphicon-film"></span>
              <span class="btn-label">Save Movie</span>
            </button>
          </div>
        </div>
        <div class="btn-group" id="btn-layout-select">
          <button type="button" class="btn btn-default btn-sm dropdown-toggle" data-dv-toggle="dropdown"
            title="Change the number of viewports shown at once">
            <span class="glyphicon glyphicon-th-large"></span>
            <span class="btn-label">Layout</span> <span class="caret"></span>
          </button>
          <ul class="dropdown-menu dropdown-menu-right" role="menu" id="layout-select-menu" translate="no">
            <li><a href="#" data-layout="1x1">1 x 1</a></li>
            <li><a href="#" data-layout="1x2">1 x 2</a></li>
            <li><a href="#" data-layout="1x3">1 x 3</a></li>
            <li><a href="#" data-layout="1x4">1 x 4</a></li>
            <li><a href="#" data-layout="2x2">2 x 2</a></li>
            <li><a href="#" data-layout="2x3">2 x 3</a></li>
            <li><a href="#" data-layout="2x4">2 x 4</a></li>
            <li><a href="#" data-layout="3x2">3 x 2</a></li>
            <li><a href="#" data-layout="3x3">3 x 3</a></li>
            <li><a href="#" data-layout="3x4">3 x 4</a></li>
            <li><a href="#" data-layout="4x4">4 x 4</a></li>
          </ul>
        </div>
        <!-- Hanging protocols (src/viewer/hanging-controller.js fills the menu). -->
        <div class="btn-group" id="btn-protocol-select">
          <button type="button" class="btn btn-default btn-sm dropdown-toggle" data-dv-toggle="dropdown"
            title="Choose a hanging protocol">
            <span class="glyphicon glyphicon-modal-window"></span>
            <span class="btn-label">Protocol</span> <span class="caret"></span>
          </button>
          <ul class="dropdown-menu dropdown-menu-right" role="menu" id="protocol-select-menu"></ul>
        </div>
        <!-- The commands of a host's extensions (src/extensions/page.js). -->
        <div id="extension-tools"></div>
        <!-- More tools (src/viewer/toolbar-overflow.js): what does not fit on the row. data-tb-local: each window its
             own (ToolbarMirror does not sync it). -->
        <div class="btn-group" id="toolbar-more" data-tb-local hidden>
          <button type="button" class="btn btn-default btn-sm" id="btn-toolbar-more" title="More tools" aria-label="More tools"
            aria-haspopup="true" aria-expanded="false" aria-controls="toolbar-more-panel">
            <span class="glyphicon glyphicon-option-horizontal"></span>
          </button>
        </div>
      </div>
      <div id="toolbar-more-panel" data-tb-local hidden></div>
      <div class="link-tool-settings" id="link-tool-panel">
        <label class="link-tool-checkbox"><input type="checkbox" id="link-crosshair-checkbox" checked /> Crosshair</label>
        <label class="link-tool-checkbox"><input type="checkbox" id="link-scroll-checkbox" checked /> Scroll</label>
        <label class="link-tool-checkbox"><input type="checkbox" id="link-windowlevel-checkbox" checked /> Window/Level</label>
        <label class="link-tool-checkbox"><input type="checkbox" id="link-zoompan-checkbox" checked /> Zoom/Pan</label>
        <label class="link-tool-checkbox" title="Draw the reference line of every pane in every other, not only that of the pane last scrolled or clicked"><input type="checkbox" id="link-lines-checkbox" /> Lines from every pane</label>
        <label class="link-tool-checkbox" title="Link a prior by its raw scanner coordinates instead of registering it to the current study"><input type="checkbox" id="link-scanner-checkbox" /> Use scanner coordinates</label>
        <!-- Which panes link with which: every pane in one group, or one group per plane. A single pane's group is
             its HUD link chip (or L). -->
        <div class="link-tool-groups" role="group" aria-label="Link groups">
          <span class="viewer-tool-muted">Panes:</span>
          <button type="button" class="btn btn-default btn-xs" id="btn-link-groups-all"
            title="Link every pane together (one link group)">Link all</button>
          <button type="button" class="btn btn-default btn-xs" id="btn-link-groups-plane"
            title="One link group per plane: the axial panes link with each other, the sagittal ones with each other, ...">By plane</button>
        </div>
        <!-- The active pane's own group: the same as its HUD chip's menu and L. -->
        <div class="link-tool-groups" id="link-pane-groups" role="group" aria-label="Active pane's link group">
          <span class="viewer-tool-muted">Active pane:</span>
          <button type="button" class="btn btn-default btn-xs" data-link-pane-group="A" aria-pressed="false" title="Link group A"><span translate="no">A</span></button>
          <button type="button" class="btn btn-default btn-xs" data-link-pane-group="B" aria-pressed="false" title="Link group B"><span translate="no">B</span></button>
          <button type="button" class="btn btn-default btn-xs" data-link-pane-group="C" aria-pressed="false" title="Link group C"><span translate="no">C</span></button>
          <button type="button" class="btn btn-default btn-xs" data-link-pane-group="none" aria-pressed="false" title="Not linked: this pane scrolls, windows and zooms on its own">Not linked</button>
        </div>
      </div>
    </div>

    <section class="viewer-card viewer-card-series">
      <!-- Series | Segments | Report (src/viewer/findings-panel.js): the tab is remembered per browser. -->
      <div class="sidebar-tabs tool-segmented" id="sidebar-tabs" role="tablist" aria-label="Sidebar">
        <button type="button" class="btn btn-default btn-sm active" role="tab" id="sidebar-tab-series" data-sidebar-tab="series"
          aria-selected="true" aria-controls="sidebar-pane-series">Series</button>
        <button type="button" class="btn btn-default btn-sm" role="tab" id="sidebar-tab-segments" data-sidebar-tab="segments"
          aria-selected="false" aria-controls="sidebar-pane-segments" tabindex="-1"
          title="The segmentations of this study" hidden>Segments</button>
        <button type="button" class="btn btn-default btn-sm" role="tab" id="sidebar-tab-report" data-sidebar-tab="report"
          aria-selected="false" aria-controls="sidebar-pane-report" tabindex="-1"
          title="A basic report, saved to the study" hidden>Report</button>
        <button type="button" class="btn btn-default btn-sm" role="tab" id="sidebar-tab-reading" data-sidebar-tab="reading"
          aria-selected="false" aria-controls="sidebar-pane-reading" tabindex="-1"
          title="The steps of the reading protocol" hidden>Guide</button>
      </div>
      <div class="sidebar-pane" id="sidebar-pane-series" role="tabpanel" aria-labelledby="sidebar-tab-series">
        <div class="card-header">
          <strong>Studies</strong>
          <span id="study-count" class="label label-default"></span>
        </div>
        <div class="card-body">
          <div id="studies-accordion" class="panel-group studies-accordion" role="tablist"></div>
          <!-- The open study's list of what is no image (src/viewer/object-list.js) takes these in while it is there. -->
          <div id="findings-home" hidden>
            <!-- Every measurement of the study, by the file it is in and its series (src/viewer/findings-panel.js). -->
            <div id="findings-measurements" class="findings-section"></div>
            <!-- Key images (src/viewer/key-images.js; shown only with study.key_images). -->
            <div id="key-images-strip" class="findings-section" hidden></div>
          </div>
        </div>
      </div>
      <!-- Segmentations and their segments (src/viewer/segmentation-panel.js): there once the study has one. -->
      <div class="sidebar-pane segments-panel" id="sidebar-pane-segments" role="tabpanel" aria-labelledby="sidebar-tab-segments" hidden>
        <!-- Parametric maps (src/viewer/parametric-map-panel.js). -->
        <div id="maps-list"></div>
        <div id="segments-list"></div>
      </div>
      <!-- The steps of the reading protocol that runs (src/reading/session.js). -->
      <div class="sidebar-pane reading-guide" id="sidebar-pane-reading" role="tabpanel" aria-labelledby="sidebar-tab-reading" hidden></div>
      <!-- Report (src/viewer/report-tab.js): shown when the session can save an SR and the host has no reporting of its own. -->
      <div class="sidebar-pane report-tab" id="sidebar-pane-report" role="tabpanel" aria-labelledby="sidebar-tab-report" hidden>
        <!-- Other unsaved or saved texts of the user's report that this one doesn't know, to choose from. -->
        <div id="dv-report-others" class="report-tab-others" role="region" aria-label="Other texts of your report"
          hidden></div>
        <label class="report-tab-heading" for="dv-report-findings">Findings</label>
        <textarea id="dv-report-findings" class="form-control input-sm" rows="8" spellcheck="true"></textarea>
        <label class="report-tab-heading" for="dv-report-impression">Impression</label>
        <textarea id="dv-report-impression" class="form-control input-sm" rows="4" spellcheck="true"></textarea>
        <div class="report-tab-heading" id="dv-report-measurements-label">Measurements</div>
        <div id="dv-report-measurements" class="report-tab-measurements" role="group" aria-labelledby="dv-report-measurements-label"></div>
        <!-- Ticked: Save report also saves the report as an Encapsulated PDF ("Report PDF" series). -->
        <label class="report-tab-check"><input type="checkbox" id="dv-report-pdf"> Also save a PDF</label>
        <div class="report-tab-actions">
          <button type="button" class="btn btn-primary btn-sm" id="dv-report-save" aria-disabled="false">Save report</button>
          <span id="dv-report-state" class="report-tab-state" aria-live="polite"></span>
        </div>
      </div>
    </section>
    <!-- Hides it, and shows it again; its edge, to drag (src/viewer/sidebar-width.js). -->
    <button type="button" class="sidebar-fold" aria-expanded="true" aria-label="Hide the sidebar" title="Hide the sidebar"><span class="glyphicon glyphicon-chevron-left" aria-hidden="true"></span></button>
    <div class="sidebar-edge" role="separator" tabindex="0" aria-orientation="vertical" aria-valuemin="140" aria-valuemax="600" aria-valuenow="180" aria-label="Sidebar width"></div>

    <section class="viewer-card viewer-card-viewport">
      <!-- The panels of a host's extensions (src/extensions/page.js); the images have the rest. -->
      <div class="dv-panels" data-side="top" hidden></div>
      <div class="dv-panels" data-side="left" hidden></div>
      <div class="dv-panels" data-side="right" hidden></div>
      <div class="viewport-stage">
      <div class="viewer-tool-settings" id="viewer-tool-settings">
        <div class="viewer-tool-panel" id="zoom-tool-panel" style="flex-direction:column;align-items:stretch;gap:6px;">
          <!-- hidden on a slide: its camera is not the 2D zoom (Fit and 1x work on it). -->
          <div id="viewer-zoom-range-row" style="display:flex;align-items:center;gap:8px;">
            <label for="viewer-zoom-range" style="white-space:nowrap;">Zoom</label>
            <input type="range" id="viewer-zoom-range" min="25" max="300" value="100" />
            <span class="mono" id="viewer-zoom-value">100%</span>
          </div>
          <div id="viewer-zoom-image-row" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="viewer-tool-muted">Native resolution:</span>
            <div class="btn-group" role="group">
              <button type="button" class="btn btn-default btn-xs" id="btn-zoom-native-050"
                title="Display at 50% of native resolution (1 image pixel = 0.5 screen pixels)"><span translate="no">0.5x</span></button>
              <button type="button" class="btn btn-default btn-xs" id="btn-zoom-native-100"
                title="Display at native resolution (1 image pixel = 1 screen pixel)"><span translate="no">1x</span></button>
              <button type="button" class="btn btn-default btn-xs" id="btn-zoom-native-200"
                title="Display at 200% of native resolution (1 image pixel = 2 screen pixels)"><span translate="no">2x</span></button>
            </div>
            <!-- from the image's pixel spacing and this screen's calibration (ViewportController.setTrueSize). -->
            <button type="button" class="btn btn-default btn-xs" id="btn-zoom-true-size" disabled
              title="Display at true size (1 mm of the image = 1 mm on this screen)">True size</button>
            <!-- as the zoom readout's menu and the pane menu have them. -->
            <button type="button" class="btn btn-default btn-xs" id="btn-zoom-fit" title="Fit the image to the pane">Fit</button>
            <button type="button" class="btn btn-default btn-xs" id="btn-zoom-reset" title="Reset zoom, pan, rotation and window/level">Reset view</button>
            <span class="mono viewer-tool-muted" id="viewer-zoom-displayed-size"
              title="Current displayed image size in screen pixels">N/A</span>
          </div>
          <!-- instead of the row above on a PDF: its pages have a real size, no pixels. -->
          <div id="viewer-zoom-pdf-row" style="display:none;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="viewer-tool-muted">Of real size:</span>
            <div class="btn-group" role="group">
              <button type="button" class="btn btn-default btn-xs" data-pdf-zoom="0.5"><span translate="no">50%</span></button>
              <button type="button" class="btn btn-default btn-xs" data-pdf-zoom="1"><span translate="no">100%</span></button>
              <button type="button" class="btn btn-default btn-xs" data-pdf-zoom="2"><span translate="no">200%</span></button>
            </div>
            <button type="button" class="btn btn-default btn-xs" data-pdf-zoom="page" title="Show the whole page">Fit page</button>
            <button type="button" class="btn btn-default btn-xs" data-pdf-zoom="width" title="Make the page as wide as the pane">Fit width</button>
            <button type="button" class="btn btn-default btn-xs" data-pdf-zoom="auto" title="The size the PDF opened at">Reset view</button>
          </div>
        </div>
        <div class="viewer-tool-panel" id="windowlevel-tool-panel">
          <label>Window/Level (VOI Pixel Values)</label>
          <div class="btn-group" id="btn-windowlevel-preset-select" style="display:none;margin-bottom:8px;">
            <button type="button" class="btn btn-default btn-xs dropdown-toggle" data-dv-toggle="dropdown">
              <span class="glyphicon glyphicon-th-list"></span>
              Preset <span class="caret"></span>
            </button>
            <ul class="dropdown-menu" role="menu" id="windowlevel-preset-menu"></ul>
          </div>
          <div style="margin-top:4px;">
            <label for="viewer-window-range">Window Width:</label>
            <input type="range" id="viewer-window-range" min="1" max="4000" value="400" />
            <span class="mono" id="viewer-window-value">N/A</span>
          </div>
          <div style="margin-top:4px;">
            <label for="viewer-level-range">Window Center:</label>
            <input type="range" id="viewer-level-range" min="-2000" max="2000" value="0" />
            <span class="mono" id="viewer-level-value">N/A</span>
          </div>
          <div style="margin-top:8px;">
            <label for="viewer-invert-toggle">
              <input type="checkbox" id="viewer-invert-toggle" />
              Invert
            </label>
          </div>
        </div>
        <div class="viewer-tool-panel" id="segment-tool-panel"></div>
        <div class="viewer-tool-panel" id="measure-tool-panel">
          <label id="measure-tools-label">Measure &amp; annotate</label>
          <div class="measure-tool-grid" role="group" aria-labelledby="measure-tools-label">
            <button type="button" class="btn btn-default btn-xs" data-measure-tool="length" aria-pressed="false"
              title="Length (M)"><svg class="measure-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 14 14 2M1 11.5 4.5 15M11.5 1 15 4.5"/></svg>
              <span>Length</span> <kbd translate="no">M</kbd></button>
            <button type="button" class="btn btn-default btn-xs" data-measure-tool="angle" aria-pressed="false"
              title="Angle (G)"><svg class="measure-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3 3 13h11"/><path d="M7 13a4 4 0 0 0-1.2-2.9"/></svg>
              <span>Angle</span> <kbd translate="no">G</kbd></button>
            <button type="button" class="btn btn-default btn-xs" data-measure-tool="cobb" aria-pressed="false"
              title="Cobb angle (O)"><svg class="measure-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 4.5 14.5 7M1.5 13 14.5 9.5"/></svg>
              <span>Cobb angle</span> <kbd translate="no">O</kbd></button>
            <button type="button" class="btn btn-default btn-xs" data-measure-tool="ellipse" aria-pressed="false"
              title="Ellipse ROI (E)"><svg class="measure-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="8" cy="8" rx="6.5" ry="4.5"/></svg>
              <span>Ellipse ROI</span> <kbd translate="no">E</kbd></button>
            <button type="button" class="btn btn-default btn-xs" data-measure-tool="rect" aria-pressed="false"
              title="Rectangle ROI (X)"><svg class="measure-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3.5" width="12" height="9"/></svg>
              <span>Rectangle ROI</span> <kbd translate="no">X</kbd></button>
            <button type="button" class="btn btn-default btn-xs" data-measure-tool="freehand" aria-pressed="false"
              title="Freehand ROI (F)"><svg class="measure-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9c-1-4 3-6 6-5s5 3 3 6-5 4-7 3-1.5-2-2-4z"/></svg>
              <span>Freehand ROI</span> <kbd translate="no">F</kbd></button>
            <button type="button" class="btn btn-default btn-xs" data-measure-tool="polygon" aria-pressed="false"
              title="Polygon ROI (U)"><svg class="measure-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4 11 2.5 14 9 8 13.5 2 10z"/></svg>
              <span>Polygon ROI</span> <kbd translate="no">U</kbd></button>
            <button type="button" class="btn btn-default btn-xs" data-measure-tool="arrow" aria-pressed="false"
              title="Arrow (Q)"><svg class="measure-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 13.5 3 3M3 3h5M3 3v5"/></svg>
              <span>Arrow</span> <kbd translate="no">Q</kbd></button>
            <button type="button" class="btn btn-default btn-xs" data-measure-tool="text" aria-pressed="false"
              title="Text (T)"><svg class="measure-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3h10M8 3v10M6 13h4"/></svg>
              <span>Text</span> <kbd translate="no">T</kbd></button>
            <button type="button" class="btn btn-default btn-xs" data-measure-tool="count" aria-pressed="false"
              title="Count (D)"><svg class="measure-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="4.5" cy="5" r="1.6"/><circle cx="11" cy="4" r="1.6"/><circle cx="7.5" cy="11.5" r="1.6"/></svg>
              <span>Count</span> <kbd translate="no">D</kbd></button>
          </div>
          <!-- A clip: arrows, texts and regions on every frame, drawn without stopping it. -->
          <div class="measure-all-frames" id="measure-all-frames" hidden>
            <button type="button" class="btn btn-default btn-xs" data-measure-all-frames aria-pressed="false"
              title="Arrows, texts and regions are drawn on every frame, also while the clip plays. A length or an angle belongs to one frame.">Show on all frames</button>
          </div>
          <!-- Count (slides): a button per class (its colour, name and points), rename and clear the class in use. -->
          <div class="measure-count-panel" id="measure-count-panel" hidden>
            <label id="measure-count-label" style="margin-top:10px;">Count classes</label>
            <div class="measure-count-classes" role="group" aria-labelledby="measure-count-label"></div>
            <div class="measure-panel-actions">
              <button type="button" class="btn btn-link btn-xs" data-count-rename>Rename…</button>
              <button type="button" class="btn btn-link btn-xs" data-count-clear>Clear</button>
            </div>
            <div class="measure-help">Each click places a point of the class in use; <kbd translate="no">Shift+D</kbd> takes the next class.
              A closed region shows the points of each class inside it.</div>
          </div>
          <label id="measure-list-label" style="margin-top:10px;">On this image</label>
          <ul class="measure-list" id="measure-list" aria-labelledby="measure-list-label"></ul>
          <div class="measure-panel-actions">
            <button type="button" class="btn btn-default btn-xs" id="measure-delete-all" disabled>Delete all on this image</button>
            <button type="button" class="btn btn-link btn-xs" id="measure-show-all" title="Every measurement of this study in the Findings tab">Show all in study</button>
          </div>
          <div class="measure-help">Drag (or click point by point) to draw. Drag a shape to move it, a handle to change it.
            <kbd translate="no">Delete</kbd> removes the selected one, <kbd translate="no">Esc</kbd> cancels. Values without pixel spacing are in pixels.</div>
        </div>
        <div class="viewer-tool-panel" id="mpr-tool-panel">
          <label>MPR View</label>
          <div class="btn-group" role="group" style="margin-top:4px;">
            <button type="button" class="btn btn-default btn-xs" id="btn-mpr-axial" data-mpr-view="axial">Axial</button>
            <button type="button" class="btn btn-default btn-xs" id="btn-mpr-coronal" data-mpr-view="coronal">Coronal</button>
            <button type="button" class="btn btn-default btn-xs" id="btn-mpr-sagittal" data-mpr-view="sagittal">Sagittal</button>
            <button type="button" class="btn btn-default btn-xs" id="btn-mpr-3d" data-mpr-view="3d" style="display:none;" title="Volume rendering (V)"><span translate="no">3D</span></button>
          </div>
          <div id="vr-section" style="display:none;">
            <label for="vr-preset-select">3D Preset</label>
            <select id="vr-preset-select" class="form-control input-sm" style="width:auto;"></select>
            <label class="checkbox-inline vr-shading-label">
              <input type="checkbox" id="vr-shading-toggle" checked /> Shading
            </label>
            <button type="button" class="btn btn-default btn-xs" id="btn-vr-reset-camera" title="Front view, fitted, the preset's window">Reset camera</button>
            <span class="viewer-tool-help">Drag rotates, the wheel zooms, Pan moves; Window/Level slides the preset. Measure on an MPR plane.</span>
            <div id="vr-pane-controls">
              <label>View from</label>
              <div class="btn-group" role="group" aria-label="View the volume from">
                <button type="button" class="btn btn-default btn-xs" data-vr-camera="anterior" title="From the front (anterior)"><span translate="no">A</span></button>
                <button type="button" class="btn btn-default btn-xs" data-vr-camera="posterior" title="From the back (posterior)"><span translate="no">P</span></button>
                <button type="button" class="btn btn-default btn-xs" data-vr-camera="left" title="From the patient's left"><span translate="no">L</span></button>
                <button type="button" class="btn btn-default btn-xs" data-vr-camera="right" title="From the patient's right"><span translate="no">R</span></button>
                <button type="button" class="btn btn-default btn-xs" data-vr-camera="superior" title="From above the head (superior)"><span translate="no">S</span></button>
                <button type="button" class="btn btn-default btn-xs" data-vr-camera="inferior" title="From the feet (inferior)"><span translate="no">I</span></button>
              </div>
              <label for="vr-segments-select" data-vr-segments hidden>Segments and maps</label>
              <div data-vr-segments hidden>
                <select class="form-control input-sm" id="vr-segments-select">
                  <option value="over">Over the tissue</option>
                  <option value="only">Without the tissue</option>
                  <option value="off">Not shown</option>
                </select>
              </div>
              <label>Clip</label>
              <div class="vr-clip-row">
                <label class="checkbox-inline" title="Cut the volume at the plane of the MPR view of this series you moved last">
                  <input type="checkbox" id="vr-clip-toggle" /> At the MPR plane
                </label>
                <label class="checkbox-inline" title="Keep the other half of the volume">
                  <input type="checkbox" id="vr-clip-flip" disabled /> Flip side
                </label>
                <span class="viewer-tool-muted" id="vr-clip-hint"></span>
              </div>
              <label>Crop</label>
              <div class="vr-crop" id="vr-crop">
                <div class="vr-crop-row" data-vr-axis="rl">
                  <span class="vr-crop-letter" title="Right"><span translate="no">R</span></span>
                  <input type="range" min="0" max="98" step="1" value="0" data-vr-axis="rl" data-vr-side="low" aria-label="Crop from the right" />
                  <input type="range" min="0" max="98" step="1" value="0" data-vr-axis="rl" data-vr-side="high" aria-label="Crop from the left" />
                  <span class="vr-crop-letter" title="Left"><span translate="no">L</span></span>
                </div>
                <div class="vr-crop-row" data-vr-axis="ap">
                  <span class="vr-crop-letter" title="Anterior"><span translate="no">A</span></span>
                  <input type="range" min="0" max="98" step="1" value="0" data-vr-axis="ap" data-vr-side="low" aria-label="Crop from the front" />
                  <input type="range" min="0" max="98" step="1" value="0" data-vr-axis="ap" data-vr-side="high" aria-label="Crop from the back" />
                  <span class="vr-crop-letter" title="Posterior"><span translate="no">P</span></span>
                </div>
                <div class="vr-crop-row" data-vr-axis="is">
                  <span class="vr-crop-letter" title="Inferior"><span translate="no">I</span></span>
                  <input type="range" min="0" max="98" step="1" value="0" data-vr-axis="is" data-vr-side="low" aria-label="Crop from the feet" />
                  <input type="range" min="0" max="98" step="1" value="0" data-vr-axis="is" data-vr-side="high" aria-label="Crop from the head" />
                  <span class="vr-crop-letter" title="Superior"><span translate="no">S</span></span>
                </div>
              </div>
              <div class="vr-crop-actions">
                <button type="button" class="btn btn-default btn-xs" id="vr-crop-reset" disabled>Reset crop</button>
              </div>
            </div>
          </div>
          <div id="mpr-slab-section">
          <label style="margin-top:10px;">MPR Slab (Thick Reformat)</label>
          <div style="margin-top:4px;">
            <label for="mpr-thickness-range">Thickness:</label>
            <input type="range" id="mpr-thickness-range" min="0" max="50" step="1" value="0" />
            <span class="mono" id="mpr-thickness-value" translate="no">0mm</span>
          </div>
          <div style="margin-top:8px;display:flex;align-items:center;gap:8px;">
            <label for="mpr-projection-select" style="white-space:nowrap;">Projection:</label>
            <select id="mpr-projection-select" class="form-control input-sm" style="width:auto;" disabled>
              <option value="mip">Max Intensity (MIP)</option>
              <option value="minip">Min Intensity (MinIP)</option>
              <option value="average">Average</option>
            </select>
          </div>
          <div style="margin-top:8px;">
            <button type="button" class="btn btn-default btn-xs" id="btn-mpr-reset-plane"
              title="Back to the standard view: rotation and depth undone">Reset plane</button>
          </div>
          </div>
        </div>
      </div>
      <div id="viewport-grid" class="viewport-grid"></div>
      </div>
    </section>
    <!-- Info > Diagnostics (src/viewer/diagnostics.js): a row above the status bar, or in a small viewer the series
         column's place (app/css/viewer.css). -->
    <div id="diagnostics-panel" class="diagnostics-panel" role="region" aria-label="Diagnostics" hidden>
    <button type="button" id="diagnostics-close" class="close" aria-label="Close diagnostics"><span aria-hidden="true">&times;</span></button>
    <div id="diagnostics-table" class="diagnostics-table" tabindex="0"></div>
    </div>
  </div>

  <template id="viewport-pane-template">
    <div class="viewport-pane">
      <div class="viewport-area">
        <div class="viewport-hud viewport-hud-top-left">
          <div class="hud-title" dir="auto"></div>
          <!-- The image line and the pane's link group chip: each a button that opens its own menu
               (ViewportGrid._createController, ViewportContextMenu "navigation" / "link"). -->
          <div class="hud-nav-row">
            <button type="button" class="hud-subtitle hud-value" data-hud-menu="navigation"
              title="Image: scroll tool, first/last image, cine, MPR / 3D and this pane's link group"></button>
            <button type="button" class="hud-link hidden" data-hud-menu="link" data-group="none" aria-label="Link group"><span
              class="glyphicon glyphicon-link" aria-hidden="true"></span><span class="hud-link-text"></span></button>
          </div>
          <div class="hud-study-date hidden"></div>
          <div class="hud-prior hidden"></div>
          <div class="hud-patient hidden"></div>
          <!-- Why images of the series failed, and "Try again" (src/viewer/study-arrival.js labelFailure). -->
          <div class="hud-failure" hidden><span class="hud-failure-text" dir="auto"></span>
            <button type="button" class="btn btn-xs btn-default hud-again try-again">Try again</button></div>
          <div class="hud-display-note hidden"></div>
          <!-- What the study has about this image, on or off (src/viewer/study-objects.js): icons alone. A click opens their menu (ViewportContextMenu "objects"). -->
          <button type="button" class="hud-objects hidden" data-hud-menu="objects"></button>
          <!-- Registration of this pane's frame to the current study (registration-controller.js hudFor); a click opens its menu. -->
          <button type="button" class="hud-registration hidden" aria-label="Registration"></button>
          <!-- Fusion / colour map of this pane (fusion.js fsnHudLine); a click opens its menu (ViewportContextMenu "fusion"). -->
          <button type="button" class="hud-fusion hidden" data-hud-menu="fusion" aria-label="Fusion"><span
            class="hud-fusion-key"></span><span class="hud-fusion-rest"></span></button>
          <!-- CAD reports about this image (src/viewer/cad-marks.js); a click opens their menu (ViewportContextMenu "cad"). -->
          <button type="button" class="hud-cad hidden" data-hud-menu="cad"></button>
        </div>
        <div class="viewport-hud viewport-hud-top-right">
          <!-- In a low pane: what is missing or failed, which it has no room to say (ViewportController._sayAlert). -->
          <button type="button" class="hud-alert" hidden><span class="glyphicon glyphicon-exclamation-sign" aria-hidden="true"></span></button>
          <button type="button" class="btn-reset-view" title="Reset zoom, pan, and window/level to defaults"
            style="display:none;">
            <span class="glyphicon glyphicon-refresh"></span>
          </button>
        </div>
        <!-- W/L and zoom readouts: buttons that open the pane's W/L and zoom menus. -->
        <div class="viewport-hud viewport-hud-bottom-left"><button type="button" class="hud-windowlevel hud-value"
            data-hud-menu="windowLevel" title="Window/level: W/L tool, presets, invert and linked W/L"></button></div>
        <div class="viewport-hud viewport-hud-bottom-right"><button type="button" class="hud-zoom hud-value"
            data-hud-menu="zoom" title="Zoom: zoom tool, fit, native resolution and linked zoom/pan"></button><span class="hud-lossy"
            title="This image was once compressed with loss: fine detail and pixel values may differ from the original" hidden>Lossy</span></div>
        <!-- A picture of images whose files lack part of their data (ViewportController._syncDataMissing): the long words on hover, or on a click. -->
        <div class="viewer-data-missing" role="status" hidden><button type="button" class="data-missing-label" aria-expanded="false">Image data missing</button><span
            class="data-missing-more" hidden></span></div>
        <!-- A series that holds two values in all, which its files' window shows alike (ViewportController._syncTwoValues). -->
        <div class="viewer-two-values" role="status" hidden><button type="button" class="data-missing-label" aria-expanded="false">Two values</button><span
            class="data-missing-more" hidden></span><button type="button" class="two-values-go" hidden></button></div>
        <div class="viewport-hud viewport-hud-orientation viewport-hud-orientation-top hud-orientation-top"></div>
        <div class="viewport-hud viewport-hud-orientation viewport-hud-orientation-bottom hud-orientation-bottom"></div>
        <div class="viewport-hud viewport-hud-orientation viewport-hud-orientation-left hud-orientation-left"></div>
        <div class="viewport-hud viewport-hud-orientation viewport-hud-orientation-right hud-orientation-right"></div>
        <img class="viewer-image" alt="DICOM render" />
        <canvas class="viewer-gpu-canvas"></canvas>
        <!-- Slide viewport and tile mode (src/viewer/tile-layer.js): tiles drawn as textured quads. -->
        <canvas class="viewer-tile-canvas hidden"></canvas>
        <!-- Tile mode (src/viewer/tile-mode.js): each cell's image or frame number. -->
        <div class="tile-labels hidden" aria-hidden="true"></div>
        <!-- Slide overlay (src/viewer/slide-hud.js): magnification, level, focal plane / optical path, scale bar, overview inset, LABEL / OVERVIEW. -->
        <div class="slide-hud hidden">
          <div class="slide-hud-lines">
            <div class="slide-hud-mag-row"><span class="slide-mag"></span> <span class="slide-objective"></span>
              <span class="slide-lossy" title="This slide was once compressed with loss: fine detail and pixel values may differ from the original" hidden>Lossy</span></div>
            <button type="button" class="slide-hud-value" data-hud-menu="slideTray" hidden></button>
            <button type="button" class="slide-hud-value" data-hud-menu="slideLevel"></button>
            <button type="button" class="slide-hud-value" data-hud-menu="slideFocal" hidden></button>
            <button type="button" class="slide-hud-value" data-hud-menu="slidePath" hidden></button>
            <button type="button" class="slide-hud-value" data-hud-menu="slideCount" hidden></button>
            <div class="slide-extras">
              <button type="button" class="slide-extra-btn" data-extra="LABEL" title="Show the slide label">Label</button>
              <button type="button" class="slide-extra-btn" data-extra="OVERVIEW" title="Show the slide overview image">Overview</button>
            </div>
          </div>
          <div class="slide-scalebar" hidden></div>
          <div class="slide-inset" tabindex="0" role="button" aria-label="Overview: click a point, or use the arrow keys, to move the view" title="Overview: click to move the view there, or use the arrow keys">
            <canvas class="slide-inset-canvas"></canvas>
            <svg class="slide-inset-view" aria-hidden="true"></svg>
          </div>
        </div>
        <svg class="viewer-pr-annotations" preserveAspectRatio="xMidYMid meet"></svg>
        <svg class="viewport-crosshair-overlay" preserveAspectRatio="xMidYMid meet"></svg>
        <!-- What CAD reports marked (src/viewer/cad-marks.js): pane pixels, like the measurements. -->
        <svg class="viewer-cad-marks" role="group" aria-label="CAD marks"></svg>
        <!-- Measurements and annotations (src/viewer/measurements.js): pane pixels, re-projected on every view change. -->
        <svg class="viewer-measurements" role="group" aria-label="Measurements"></svg>
        <div class="viewer-measure-live sr-only" aria-live="polite"></div>
        <!-- Encapsulated PDF pages, drawn by src/viewer/pdf-document.js (pdf.js) so the pane keeps its mouse events. -->
        <div class="viewer-pdf" role="document" aria-label="DICOM PDF"></div>
        <div class="viewer-sr"></div>
        <div class="viewer-placeholder"><span class="dv-drop-hint">Nothing to show here. Drag a series here.</span></div>
        <!-- The pane's series is still coming: a thin line at its foot, no text (src/viewer/study-arrival.js). -->
        <div class="pane-arrival" hidden></div>
        <div class="viewer-video-note" role="status" hidden></div>
        <!-- The image that should be here and isn't (ViewportController._showNotHere). -->
        <div class="viewer-note">
          <div class="viewer-not-here" role="status" hidden></div>
          <button type="button" class="btn btn-sm btn-default viewer-again try-again" hidden>Try again</button>
        </div>
        <canvas class="viewport-orientation-cube" width="84" height="84"
          title="Patient orientation - drag to rotate the MPR plane" style="display:none;"></canvas>
        <div class="viewer-mpr-building" style="display:none;">
          <span class="viewer-mpr-building-spinner"></span>
          <span class="viewer-mpr-building-label">Building MPR volume&hellip;</span>
        </div>
        <div class="viewport-probe-value" style="display:none;"></div>
      </div>
      <!-- A scan over time (src/viewer/time-browse.js): its time points, below the image and never over it. -->
      <div class="time-bar" role="group" aria-label="Time points of this scan" hidden>
        <div class="time-curve" hidden>
          <div class="time-curve-head"><span class="time-curve-title"></span><span class="time-curve-items"></span><span class="time-curve-note" role="status" hidden></span></div>
          <div class="time-curve-hint"><span>Draw a region on the image to see its values over time.</span> <button type="button" class="time-button time-curve-draw">Draw an ellipse</button></div>
          <div class="time-curve-plot" hidden><svg role="img"></svg><div class="time-curve-tip" hidden></div></div>
          <table class="time-curve-table sr-only"></table>
        </div>
        <div class="time-row">
          <button type="button" class="time-button time-play" aria-pressed="false"><span class="glyphicon glyphicon-play" aria-hidden="true"></span></button>
          <span class="time-word"></span>
          <button type="button" class="time-button time-previous" title="Previous time point (←)" aria-label="Previous time point"><span
            class="glyphicon glyphicon-chevron-left" aria-hidden="true"></span></button>
          <input type="range" class="time-range" min="1" step="1">
          <button type="button" class="time-button time-next" title="Next time point (→)" aria-label="Next time point"><span
            class="glyphicon glyphicon-chevron-right" aria-hidden="true"></span></button>
          <span class="time-text mono"></span>
          <button type="button" class="time-button time-curve-toggle" title="Values of a region over time" aria-pressed="false">Curve</button>
        </div>
      </div>
      <!-- The slide tray (src/viewer/slide-tray.js): every slide of the study, docked below the slide, never over it. -->
      <div class="slide-tray" hidden>
        <div class="slide-tray-list" role="group" aria-label="Slides of this study"></div>
        <button type="button" class="slide-tray-hide" title="Hide the slide tray" aria-label="Hide the slide tray"><span
          class="glyphicon glyphicon-chevron-down" aria-hidden="true"></span></button>
      </div>
    </div>
  </template>

  <div class="modal" id="dv-identity-modal" tabindex="-1" role="dialog" aria-labelledby="dv-identity-title">
    <div class="modal-dialog modal-sm" role="document">
      <div class="modal-content">
        <div class="modal-header">
          <h4 class="modal-title" id="dv-identity-title">Who is saving?</h4>
        </div>
        <div class="modal-body">
          <input type="text" class="form-control" id="dv-identity-name" maxlength="64" autocomplete="name"
            placeholder="Your name" aria-label="Your name" aria-describedby="dv-identity-note">
          <p class="help-block" id="dv-identity-note" hidden></p>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-default" id="dv-identity-cancel">Cancel</button>
          <button type="button" class="btn btn-primary" id="dv-identity-save">Save</button>
        </div>
      </div>
    </div>
  </div>

  <!-- What a host's extensions have to say before the reader leaves (src/extensions/page.js). -->
  <dialog id="extension-ask" tabindex="-1" aria-labelledby="extension-ask-title" aria-describedby="extension-ask-list">
    <div class="modal-content">
      <div class="modal-header">
        <h4 class="modal-title" id="extension-ask-title"></h4>
      </div>
      <div class="modal-body">
        <ul id="extension-ask-list"></ul>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn btn-default" id="extension-ask-go"></button>
        <button type="button" class="btn btn-primary" id="extension-ask-stay">Stay</button>
      </div>
    </div>
  </dialog>

  <div class="modal fade" id="instance-metadata-modal" tabindex="-1" role="dialog"
    aria-labelledby="instance-metadata-title">
    <div class="modal-dialog" role="document">
      <div class="modal-content">
        <div class="modal-header">
          <button type="button" class="close" data-dismiss="modal" aria-label="Close">
            <span aria-hidden="true">&times;</span>
          </button>
          <h4 class="modal-title" id="instance-metadata-title">Selected Instance Metadata</h4>
        </div>
        <div class="modal-body">
          <pre id="instance-metadata-json" class="mono"></pre>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-default" id="btn-copy-instance-metadata">
            <span class="glyphicon glyphicon-copy"></span> Copy JSON
          </button>
          <button type="button" class="btn btn-default" data-dismiss="modal">Close</button>
        </div>
      </div>
    </div>
  </div>

  <div class="modal fade" id="histogram-modal" tabindex="-1" role="dialog" aria-labelledby="histogram-title">
    <div class="modal-dialog" role="document">
      <div class="modal-content">
        <div class="modal-header">
          <button type="button" class="close" data-dismiss="modal" aria-label="Close">
            <span aria-hidden="true">&times;</span>
          </button>
          <h4 class="modal-title" id="histogram-title">Pixel Value Histogram</h4>
        </div>
        <div class="modal-body">
          <div class="histogram-controls">
            <div id="histogram-frame-row" class="histogram-frame-row">
              <label for="histogram-frame-input">Frame</label>
              <input type="number" id="histogram-frame-input" class="mono" min="0" value="0" />
              <span id="histogram-frame-total" class="mono"></span>
            </div>
            <label>
              Bins
              <select id="histogram-bin-select" class="histogram-bin-select">
                <option value="32">32</option>
                <option value="64">64</option>
                <option value="128">128</option>
                <option value="256" selected>256</option>
              </select>
            </label>
            <label class="histogram-log-toggle-label">
              <input type="checkbox" id="histogram-log-toggle" checked />
              Log scale
            </label>
          </div>
          <div class="histogram-canvas-wrap">
            <canvas id="histogram-canvas" width="640" height="220"></canvas>
            <div id="histogram-tooltip" class="mono histogram-tooltip" style="display:none;"></div>
          </div>
          <div id="histogram-stats" class="mono histogram-stats"></div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-default" data-dismiss="modal">Close</button>
        </div>
      </div>
    </div>
  </div>

  <!-- Copied, live, into every other screen's window (ToolbarMirror): the same bottom row in all of them. -->
  <div class="viewer-statusbar" id="dv-statusbar">
    <div class="status-left">
      <span id="ws-status" class="label label-default" hidden></span>
      <button type="button" id="arrival-status" class="label label-default" aria-expanded="false" aria-controls="arrival-details"
        hidden></button>
      <span id="load-announced" class="sr-only" role="status"></span>
      <div id="arrival-details" hidden></div>
      <span id="unreadable-status" class="label label-danger" hidden></span>
      <span id="local-files-status" class="label label-warning" hidden></span>
      <span id="extensions-status" class="label label-warning" role="status" hidden></span>
      <!-- The step of the reading protocol that runs, or the recorder (src/reading/session.js). -->
      <div id="reading-status" class="reading-status" role="group" aria-label="Reading protocol" hidden></div>
      <!-- Shown for as long as the reader's use is recorded (src/use-recording/recorder.js). -->
      <div id="use-recording-status" class="reading-status" role="status" hidden></div>
    </div>
    <div class="status-right">
      <span class="status-text" id="status-text" aria-live="polite"></span>
      <!-- What the source that a study was opened from says of it (src/start.js). -->
      <div class="study-credit" id="dv-study-credit" hidden></div>
      <!-- The host's own controls (session.statusSlot(), src/index.js): in this row, not in a bar of their own. -->
      <div class="status-slot" id="dv-status-slot"></div>
    </div>
  </div>
`;
