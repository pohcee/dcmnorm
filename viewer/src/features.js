// What this viewer has of the optional things that a minor version of the contract doesn't tell apart
// (docs/viewer-host-contract.md "Versions"). A name that is here once stays, with its meaning, for the major version.
// Every entry point exports this one list, so that a worker with the headless modules alone can ask it too.
export const FEATURES = Object.freeze(["draft-base", "kept-fusion", "shown-values", "pane-state", "annotation-links", "work-events", "start-screen", "disc", "save", "document-titles", "layout-4x4", "persistence", "playback", "mpr-volumes", "compact-chrome", "status-slot", "linked-windows", "quiet-open", "touch-input", "phone-layout", "tablet-layout", "languages", "ranged-reads", "paired-protocols", "saved-states", "protocol-files", "protocol-changes"]);
