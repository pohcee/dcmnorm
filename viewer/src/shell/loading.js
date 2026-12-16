// The files of the viewer that come with an element of their own: its styles and its classic scripts. None is waited
// for without end: one that can't be loaded, or a list of which nothing came for LIMIT_MS, is an Error with the code
// DV_LOAD_FAILED. Nothing remembers it: the next call asks for the file again. Asked for under the same address, a file
// that never came would share the request that is still open, and never come either: after one like that the addresses
// have a query of their own.

/** The code of a file of the viewer that could not be loaded: the connection's fault, and another try may work. */
export const LOAD_FAILED = "DV_LOAD_FAILED";

// A file that was refused is asked for once more after this long: a change of network breaks whatever is on its way.
const PAUSE_MS = 500;
const LIMIT_MS = 60 * 1000;

let lost = 0; // how often nothing came
const addressOf = (url) => (lost ? `${url}?again=${lost}` : url);

// Waits until every one of `made` ([{what, element}]) is loaded or refused: null, or {index, isSilent, error} of the
// first that isn't loaded. The limit counts from the last answer: many files may take long.
function outcome(made) {
  return new Promise((resolve) => {
    const states = made.map(() => "waiting");
    let timer;
    const end = () => {
      clearTimeout(timer);
      const index = states.findIndex((state) => state !== "loaded");
      if (index < 0) return resolve(null);
      const isSilent = states[index] === "waiting";
      const why = isSilent ? `did not arrive in ${LIMIT_MS / 1000} s` : "could not be loaded";
      const error = Object.assign(new Error(`the viewer's ${made[index].what} ${why}`), { code: LOAD_FAILED });
      return resolve({ index, isSilent, error });
    };
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(end, LIMIT_MS);
    };
    made.forEach(({ element }, i) => {
      const answer = (state) => () => {
        states[i] = state;
        if (states.includes("waiting")) wait();
        else end();
      };
      element.onload = answer("loaded");
      element.onerror = answer("refused");
    });
    wait();
  });
}

/**
 * Loads `urls` in their order: make(url, isAlone) puts the element of one on the page and gives {what (its name in an
 * error), element}. They are all asked for at once, unless isAlone: then each waits for the one before it. When one is
 * refused, it and those after it are loaded once more, for they may need it. onLoaded(count, made): the first `count`
 * of what was made last are loaded.
 * @returns {Promise<void>} rejects with DV_LOAD_FAILED
 */
export async function loadAll(urls, make, { onLoaded = () => {} } = {}) {
  let rest = urls;
  let isLast = false;
  while (rest.length) {
    // Scripts that run in order wait for the one that never came, whoever put them on the page.
    const isAlone = lost > 0;
    const made = rest.slice(0, isAlone ? 1 : undefined).map((url) => make(addressOf(url), isAlone));
    const failed = await outcome(made);
    const loaded = failed ? failed.index : made.length;
    rest = rest.slice(loaded);
    onLoaded(loaded, made);
    if (!failed) continue;
    for (const { element } of made) element.remove();
    if (failed.isSilent) lost += 1;
    if (failed.isSilent || isLast) throw failed.error;
    isLast = true;
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  }
}
