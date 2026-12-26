// Stands in for a model, so that the demo works without a server: it looks for bright, round spots on the small pictures it is
// sent, and answers as a model would (docs/viewer.md "Asking a model"). It is a few lines of image processing, no AI, and good
// for nothing but this demo. It takes some faint spots for real ones: the reader is there to say no.
const BRIGHT = 135; // of 255
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function greyOf(blob) {
  const bitmap = await createImageBitmap(blob);
  const { width, height } = bitmap;
  const canvas = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true });
  canvas.drawImage(bitmap, 0, 0);
  bitmap.close();
  const { data } = canvas.getImageData(0, 0, width, height);
  return { width, height, at: (i) => data[i * 4] };
}

function spots({ width, height, at }) {
  const seen = new Uint8Array(width * height);
  const found = [];
  for (let start = 0; start < seen.length; start += 1) {
    if (seen[start] || at(start) < BRIGHT) continue;
    const spot = { left: width, top: height, right: 0, bottom: 0, area: 0, sum: 0 };
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const i = stack.pop();
      const [x, y] = [i % width, Math.floor(i / width)];
      spot.left = Math.min(spot.left, x);
      spot.right = Math.max(spot.right, x + 1);
      spot.top = Math.min(spot.top, y);
      spot.bottom = Math.max(spot.bottom, y + 1);
      spot.area += 1;
      spot.sum += at(i);
      for (const next of [x > 0 && i - 1, x < width - 1 && i + 1, y > 0 && i - width, y < height - 1 && i + width]) {
        if (next !== false && !seen[next] && at(next) >= BRIGHT) {
          seen[next] = 1;
          stack.push(next);
        }
      }
    }
    found.push(spot);
  }
  return found.flatMap(({ left, top, right, bottom, area, sum }) => {
    const [w, h] = [right - left, bottom - top];
    const isRound = Math.min(w, h) / Math.max(w, h) > 0.7 && area / (w * h) > 0.6;
    if (!isRound || area < 6 || Math.max(w, h) > width / 8) return [];
    const confidence = Math.round(Math.min(0.97, 0.25 + (sum / area / 255) * 0.75) * 100) / 100;
    return [{ label: "spot", box: [left - 1, top - 1, right + 1, bottom + 1], confidence }];
  });
}

export async function spotFinder(request) {
  await wait(250); // a model takes its time
  const images = await Promise.all(
    request.images.map(async ({ id, blob }) => {
      const labels = spots(await greyOf(blob));
      return { id, labels, answers: { quality: { value: "good", confidence: 0.8 } } };
    }),
  );
  return { images };
}
