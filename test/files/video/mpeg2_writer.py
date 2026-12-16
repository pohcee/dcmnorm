"""A small MPEG-2 writer for test clips, for what FFmpeg cannot write: field pictures, 16x8 motion
compensation and dual prime. Written from ISO/IEC 13818-2, for make_clips.py only.

It is a plain hybrid coder: for every macroblock it tries a few prediction modes (or, with `wild`,
takes one at random with random vectors), codes the difference, and keeps the decoded picture to
predict the next ones from. A mistake here would be no use against a decoder with the same
mistake, so its streams count only as far as FFmpeg decodes them to the intended pictures.
"""

import numpy as np

# --- tables of Annex B ---------------------------------------------------------------------------

ADDRESS = """1 011 010 0011 0010 00011 00010 0000111 0000110 00001011 00001010 00001001 00001000
00000111 00000110 0000010111 0000010110 0000010101 0000010100 0000010011 0000010010 00000100011
00000100010 00000100001 00000100000 00000011111 00000011110 00000011101 00000011100 00000011011
00000011010 00000011001 00000011000""".split()  # 1 to 33
ADDRESS_ESCAPE = "00000001000"
PATTERN = """01011 01001 001101 1101 0010111 0010011 00011111 1100 0010110 0010010 00011110 10011
00011011 00010111 00010011 1011 0010101 0010001 00011101 10001 00011001 00010101 00010001 001111
00001111 00001101 000000011 01111 00001011 00000111 000000111 1010 0010100 0010000 00011100 001110
00001110 00001100 000000010 10000 00011000 00010100 00010000 01110 00001010 00000110 000000110 10010
00011010 00010110 00010010 01101 00001001 00000101 000000101 01100 00001000 00000100 000000100 111
01010 01000 001100""".split()  # 1 to 63
MOTION = """1 01 001 0001 000011 0000101 0000100 0000011 000001011 000001010 000001001 0000010001
0000010000 0000001111 0000001110 0000001101 0000001100""".split()  # 0 to 16, without the sign
DC_LUMA = "100 00 01 101 110 1110 11110 111110 1111110 11111110 111111110 111111111".split()
DC_CHROMA = "00 01 10 110 1110 11110 111110 1111110 11111110 111111110 1111111110 1111111111".split()
DMVECTOR = {-1: "11", 0: "0", 1: "10"}
# The shorter codes of table B.14, without the sign; everything else is sent as an escape.
COEFFICIENT = {
    (0, 1): "11", (1, 1): "011", (0, 2): "0100", (2, 1): "0101", (0, 3): "00101", (3, 1): "00111",
    (4, 1): "00110", (1, 2): "000110", (5, 1): "000111", (6, 1): "000101", (7, 1): "000100",
    (0, 4): "0000110", (2, 2): "0000100", (8, 1): "0000111", (9, 1): "0000101", (0, 5): "00100110",
    (0, 6): "00100001", (1, 3): "00100101", (3, 2): "00100100", (10, 1): "00100111",
    (11, 1): "00100011", (12, 1): "00100010", (13, 1): "00100000",
}
# (quant, forward, backward, pattern, intra), tables B.2 to B.4.
TYPES = {
    "I": {(0, 0, 0, 0, 1): "1", (1, 0, 0, 0, 1): "01"},
    "P": {(0, 1, 0, 1, 0): "1", (0, 0, 0, 1, 0): "01", (0, 1, 0, 0, 0): "001", (0, 0, 0, 0, 1): "00011",
          (1, 1, 0, 1, 0): "00010", (1, 0, 0, 1, 0): "00001", (1, 0, 0, 0, 1): "000001"},
    "B": {(0, 1, 1, 0, 0): "10", (0, 1, 1, 1, 0): "11", (0, 0, 1, 0, 0): "010", (0, 0, 1, 1, 0): "011",
          (0, 1, 0, 0, 0): "0010", (0, 1, 0, 1, 0): "0011", (0, 0, 0, 0, 1): "00011",
          (1, 1, 1, 1, 0): "00010", (1, 1, 0, 1, 0): "000011", (1, 0, 1, 1, 0): "000010",
          (1, 0, 0, 0, 1): "000001"},
}
NON_LINEAR = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 18, 20, 22, 24, 28, 32, 36, 40, 44, 48, 52, 56, 64,
              72, 80, 88, 96, 104, 112]
ZIGZAG = sorted(range(64), key=lambda i: (i // 8 + i % 8, i // 8 if (i // 8 + i % 8) % 2 else i % 8))
ALTERNATE = [0, 8, 16, 24, 1, 9, 2, 10, 17, 25, 32, 40, 48, 56, 57, 49, 41, 33, 26, 18, 3, 11, 4, 12, 19, 27,
             34, 42, 50, 58, 35, 43, 51, 59, 20, 28, 5, 13, 6, 14, 21, 29, 36, 44, 52, 60, 37, 45, 53, 61,
             22, 30, 7, 15, 23, 31, 38, 46, 54, 62, 39, 47, 55, 63]
INTRA_MATRIX = np.array([
    8, 16, 19, 22, 26, 27, 29, 34, 16, 16, 22, 24, 27, 29, 34, 37, 19, 22, 26, 27, 29, 34, 34, 38,
    22, 22, 26, 27, 29, 34, 37, 40, 22, 26, 27, 29, 32, 35, 40, 48, 26, 27, 29, 32, 35, 40, 48, 58,
    26, 27, 29, 34, 38, 46, 56, 69, 27, 29, 35, 38, 46, 56, 69, 83])
BASIS = np.array([[(0.125 ** 0.5 if u == 0 else 0.5) * np.cos((2 * x + 1) * u * np.pi / 16)
                   for x in range(8)] for u in range(8)])


class Bits:
    """Start codes, and the bits of one header or slice after each."""

    def __init__(self):
        self.out, self.bits = bytearray(), []

    def put(self, code):
        self.bits.append(code)

    def number(self, value, size):
        assert 0 <= value < 1 << size, (value, size)
        if size:
            self.bits.append(format(value, f"0{size}b"))

    def start(self, code):
        bits = "".join(self.bits)
        bits += "0" * (-len(bits) % 8)
        self.out += int(bits, 2).to_bytes(len(bits) // 8, "big") if bits else b""
        self.bits = []
        self.out += bytes([0, 0, 1, code])


# --- prediction ----------------------------------------------------------------------------------

def fetch(lines, x, y, w, h, v):
    """The w x h block at (x, y) moved by `v` half samples, or None if that leaves the picture."""
    x, y, hx, hy = x + (v[0] >> 1), y + (v[1] >> 1), v[0] & 1, v[1] & 1
    if x < 0 or y < 0 or x + w + hx > lines.shape[1] or y + h + hy > lines.shape[0]:
        return None
    a = lines[y:y + h + hy, x:x + w + hx].astype(int)
    if hx:
        a = a[:, :-1] + a[:, 1:]
    if hy:
        a = a[:-1] + a[1:]
    return (a + (hx + hy)) >> (hx + hy)


def towards_zero(v):
    return abs(v) // 2 * (1 if v > 0 else -1)


def fetch_all(planes, x, y, h, v):
    """fetch() for luma and both chroma planes."""
    chroma = (towards_zero(v[0]), towards_zero(v[1]))
    y_ = fetch(planes[0], x, y, 16, h, v)
    if y_ is None:
        return None
    return [y_] + [fetch(p, x // 2, y // 2, 8, h // 2, chroma) for p in planes[1:]]


def mean(a, b):
    return [(p + q + 1) >> 1 for p, q in zip(a, b)]


def opposite(v, dmv, distance, parity):
    """The dual prime vector to the field of the other parity (7.6.3.6)."""
    def scale(n):
        return (abs(n) * distance + 1) // 2 * (1 if n > 0 else -1)
    return (scale(v[0]) + dmv[0], scale(v[1]) + (1 if parity else -1) + dmv[1])


# --- the coder -----------------------------------------------------------------------------------

class Writer:
    def __init__(self, width, height, rng, scale=8, fine_rows=0, wild=False, matrices=False):
        """`scale` is the quantiser code; the first `fine_rows` lines (the marker) get a fine one."""
        self.width, self.height, self.rng = width, height, rng
        self.mbw, self.mbh = (width + 15) // 16, 2 * ((height + 31) // 32)
        self.scale, self.fine_rows, self.wild, self.matrices = scale, fine_rows, wild, matrices
        self.bits = Bits()
        self.references = []  # the last two decoded reference frames
        self.intra_matrix, self.other_matrix = INTRA_MATRIX, np.full(64, 16)

    def pad(self, frame):
        size = [(self.mbh * 16, self.mbw * 16)] + [(self.mbh * 8, self.mbw * 8)] * 2
        return [np.pad(p, ((0, h - p.shape[0]), (0, w - p.shape[1])), "edge").astype(int)
                for p, (h, w) in zip(frame, size)]

    def put_matrix(self, matrix):
        for i in ZIGZAG:
            self.bits.number(int(matrix[i]), 8)

    def sequence(self):
        b = self.bits
        b.start(0xB3)
        b.number(self.width, 12)
        b.number(self.height, 12)
        b.number(1, 4)  # square samples
        b.number(3, 4)  # 25 fps
        b.number(0x3FFFF, 18)
        b.put("1")
        b.number(112, 10)
        b.put("00")  # not constrained, default intra matrix
        self.intra_matrix, self.other_matrix = INTRA_MATRIX, np.full(64, 16)
        b.put("1" if self.matrices else "0")
        if self.matrices:
            self.other_matrix = np.array([12 + 2 * (i // 8) + 3 * (i % 8) for i in range(64)])
            self.put_matrix(self.other_matrix)
        b.start(0xB5)
        b.number(1, 4)
        b.number(0x48, 8)  # Main Profile at Main Level
        b.put("0 01 00 00".replace(" ", ""))  # interlaced, 4:2:0
        b.number(0, 12)
        b.put("1")
        b.number(0, 8 + 1 + 2 + 5)

    def gop(self, closed):
        self.bits.start(0xB8)
        self.bits.number(1 << 12, 25)  # the time code's marker bit
        self.bits.put(f"{int(closed)}0")

    def frame(self, source, kind, structure, number, dual, forward=True):
        """Codes one frame. `kind` is I, P or B, or IP for an I field and a P field; `structure` is
        "frame", "tb" or "bt" (the order of the fields); `number` its temporal reference. `dual`
        allows dual prime, `forward` forward prediction."""
        source = self.pad(source)
        decoded = [np.zeros_like(p) for p in source]
        self.forward = forward
        if structure == "frame":
            self.picture(source, decoded, kind, None, number, dual, None)
        else:
            for nth, parity in enumerate("tb".index(c) for c in structure):
                # The second field of an I frame may only use the first (7.6.3.5).
                first = 1 - parity if nth and kind != "B" else None
                self.only_first = nth == 1 and kind == "IP"
                self.picture(source, decoded, kind[min(nth, len(kind) - 1)], parity, number,
                             dual and not self.only_first, first)
        if kind != "B":
            self.references = (self.references + [decoded])[-2:]
        return decoded

    def picture(self, source, decoded, kind, parity, number, dual, first):
        rng, b = self.rng, self.bits
        self.kind, self.parity, self.first, self.dual = kind, parity, first, dual
        self.is_frame = parity is None
        self.decoded = decoded
        view = slice(None) if self.is_frame else slice(parity, None, 2)
        self.source, self.target = [p[view] for p in source], [p[view] for p in decoded]
        self.f_code = [[int(rng.integers(2, 5)), int(rng.integers(2, 4))] for _ in range(2)]
        self.top_first = int(rng.integers(2)) if self.is_frame else 0
        self.dc_precision = int(rng.integers(3))
        self.concealment = int(rng.integers(4) == 0)
        self.non_linear = int(rng.integers(2))
        self.scan = ALTERNATE if rng.integers(2) else ZIGZAG

        b.start(0)
        b.number(number, 10)
        b.number("IPB".index(kind) + 1, 3)
        b.number(0xFFFF, 16)
        b.put({"I": "", "P": "0111", "B": "01110111"}[kind] + "0")
        b.start(0xB5)
        b.number(8, 4)
        for s, used in enumerate([kind != "I" or self.concealment, kind == "B"]):
            for code in self.f_code[s]:
                b.number(code if used else 15, 4)
        b.number(self.dc_precision, 2)
        b.number(3 if self.is_frame else parity + 1, 2)
        b.put(f"{self.top_first}0{self.concealment}{self.non_linear}0{int(self.scan is ALTERNATE)}000" + "0")
        if self.matrices and rng.integers(4) == 0:
            # Both matrices, or only one of them: the other stays as it is.
            load = [(1, 0), (0, 1), (1, 1)][int(rng.integers(3))]
            b.start(0xB5)
            b.number(3, 4)
            if load[0]:
                self.intra_matrix = np.array([8] + [int(v) for v in rng.integers(14, 40, 63)])
            if load[1]:
                self.other_matrix = np.array([int(v) for v in rng.integers(10, 40, 64)])
            for flag, matrix in zip(load, (self.intra_matrix, self.other_matrix)):
                b.put(str(flag))
                if flag:
                    self.put_matrix(matrix)
            b.put("00")

        self.found = {}  # the last good vector per use, where a search starts
        for row in range(self.mbh if self.is_frame else self.mbh // 2):
            cut = int(rng.integers(1, self.mbw)) if rng.integers(4) == 0 else self.mbw
            for start, end in ((0, cut), (cut, self.mbw)):
                if start < end:
                    self.slice(row, start, end)

    def code_of(self, row):
        """The quantiser code for a macroblock row."""
        lines = 16 if self.is_frame else 32
        if row * lines < self.fine_rows:
            return 3
        return self.scale

    def slice(self, row, start, end):
        b = self.bits
        b.start(row + 1)
        self.code = self.code_of(row)
        b.number(self.code, 5)
        b.put("0")
        self.pmv = [[(0, 0), (0, 0)], [(0, 0), (0, 0)]]
        self.reset_dc()
        self.last = None  # the directions of the last macroblock, None if intra
        self.skipped = start  # added to the next address increment
        for column in range(start, end):
            self.macroblock(row, column, column in (start, end - 1))

    def reset_dc(self):
        self.dc = [1 << (7 + self.dc_precision)] * 3

    # -- modes

    def field(self, direction, parity):
        """The planes of a reference field, or of a reference frame if `parity` is None."""
        if parity is not None and parity == self.first and self.kind == "P":
            frame = self.decoded
        else:
            frame = self.references[-1 if self.kind == "P" or direction else -2]
        return frame if parity is None else [p[parity::2] for p in frame]

    def vector_fits(self, direction, v, half):
        for value, code, shift in zip(v, self.f_code[direction], (0, half)):
            top = (16 << (code - 1)) >> shift
            if not -top <= value < top:
                return False
        return True

    def search(self, key, direction, half, cost, limit=None):
        """The best vector by `cost` (None: not allowed) near some likely ones; at random if wild."""
        rng = self.rng
        best = None

        def attempt(v):
            nonlocal best
            v = (int(v[0]), int(v[1]))
            if self.vector_fits(direction, v, half):
                c = cost(v)
                if c is not None and (best is None or c[0] < best[0]):
                    best = (*c, v)

        if self.wild:
            for _ in range(8):
                attempt(rng.integers(-40, 41, 2))
                if best:
                    return best
        for v in [(0, 0), self.pmv[0][direction], self.found.get(key, (0, 0)), *rng.integers(-12, 13, (4, 2))]:
            attempt(v)
        for step in (4, 2, 1) if best else ():
            x, y = best[-1]
            for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (1, 1), (-1, 1), (1, -1)):
                attempt((x + dx * step, y + dy * step))
        if best:
            self.found[key] = best[-1]
        return best

    def part(self, direction, mode, nth, row, column):
        """(error, prediction, vector, selected field) of the best vector for one part."""
        if mode == "frame":
            rows, y, h, parities = slice(None), row * 16, 16, [None]
        elif mode == "16x8":
            rows, y, h, parities = slice(nth * 8, nth * 8 + 8), row * 16 + nth * 8, 8, [0, 1]
        elif self.is_frame:
            rows, y, h, parities = slice(nth, None, 2), row * 8, 8, [0, 1]
        else:
            rows, y, h, parities = slice(None), row * 16, 16, [0, 1]
        if not self.is_frame and self.only_first_field():
            parities = [self.first]
        if self.wild:
            parities = [parities[int(self.rng.integers(len(parities)))]]
        want = self.block[0][rows]
        best = None
        for parity in parities:
            planes = self.field(direction, parity)

            def cost(v):
                p = fetch_all(planes, column * 16, y, h, v)
                return None if p is None else (int(np.abs(p[0] - want).sum()), p)

            half = int(self.is_frame and mode == "field")
            found = self.search((mode, direction, nth, parity), direction, half, cost)
            if found and (best is None or found[0] < best[0]):
                best = (*found, parity)
        return best

    def only_first_field(self):
        return self.kind == "P" and self.first is not None and self.only_first

    def predict(self, mode, directions, row, column):
        """Tries one mode: its prediction and the vectors to send, or None."""
        if mode == "dual":
            return self.predict_dual(row, column)
        parts = 2 if mode == "16x8" or (mode == "field" and self.is_frame) else 1
        total, sent = None, []
        for direction in directions:
            found = [self.part(direction, mode, nth, row, column) for nth in range(parts)]
            if None in found:
                return None
            whole = [np.zeros((16, 16), int), np.zeros((8, 8), int), np.zeros((8, 8), int)]
            for nth, (_, planes, _, _) in enumerate(found):
                for to, p in zip(whole, planes):
                    if parts == 1:
                        to[:] = p
                    elif mode == "16x8":
                        to[nth * len(p):(nth + 1) * len(p)] = p
                    else:
                        to[nth::2] = p
            total = whole if total is None else mean(total, whole)
            sent.append((direction, [(v, parity) for _, _, v, parity in found]))
        return total, dict(mode=mode, directions=directions, sent=sent)

    def predict_dual(self, row, column):
        dmv = (0, 0)
        want = self.block[0]

        def cost(v):
            whole = [np.zeros((16, 16), int), np.zeros((8, 8), int), np.zeros((8, 8), int)]
            for parity in (0, 1) if self.is_frame else (self.parity,):
                distance = 3 if self.is_frame and parity == self.top_first else 1
                other = opposite(v, dmv, distance, parity)
                y, h = (row * 8, 8) if self.is_frame else (row * 16, 16)
                same = fetch_all(self.field(0, parity), column * 16, y, h, v)
                far = fetch_all(self.field(0, 1 - parity), column * 16, y, h, other)
                if same is None or far is None:
                    return None
                for to, p in zip(whole, mean(same, far)):
                    to[slice(parity, None, 2) if self.is_frame else slice(None)] = p
            return int(np.abs(whole[0] - want).sum()), whole

        best = None
        for _ in range(1 if self.wild else 3):
            dmv = tuple(int(v) for v in self.rng.integers(-1, 2, 2))
            found = self.search("dual", 0, int(self.is_frame), cost)
            if found and (best is None or found[0] < best[0]):
                best = (*found, dmv)
        if not best:
            return None
        _, planes, v, dmv = best
        return planes, dict(mode="dual", directions=(0,), sent=[(0, [(v, None)])], dmv=dmv)

    def unsent(self, directions, row, column):
        """Prediction without vectors in the stream: what a skipped macroblock is."""
        total = None
        for direction in directions:
            v = self.pmv[0][direction] if self.kind == "B" else (0, 0)
            p = fetch_all(self.field(direction, self.parity), column * 16, row * 16, 16, v)
            if p is None:
                return None
            total = p if total is None else mean(total, p)
        return total

    def choose(self, row, column):
        """(prediction, how), with `how` None for intra and "skip" or "still" without vectors."""
        rng = self.rng
        if self.kind == "I" or rng.random() < 0.03:
            return None, None
        options = []
        if self.kind == "B":
            ways = [(0,), (1,), (0, 1)] if self.forward else [(1,)]
            if self.last:
                options.append((self.unsent(self.last, row, column), "skip"))
        else:
            ways = [(0,)]
            if not (self.first is not None and self.only_first):
                options.append((self.unsent((0,), row, column), "skip"))
        modes = ["frame", "field"] if self.is_frame else ["field", "16x8"]
        if self.dual:
            modes += ["dual"]
        choices = [(m, w) for m in modes for w in ways]
        for i in rng.permutation(len(choices))[:1 if self.wild else 3]:
            found = self.predict(*choices[i], row, column)
            if found:
                options.append(found)
        options = [o for o in options if o and o[0] is not None]
        if not options:
            return None, None
        if self.wild:
            return options[int(rng.integers(len(options)))]
        error = [np.abs(p[0] - self.block[0]).sum() for p, _ in options]
        best = int(np.argmin(error))
        if error[best] > 1.2 * np.abs(self.block[0] - self.block[0].mean()).sum() + 500:
            return None, None
        return options[best]

    # -- a macroblock

    def macroblock(self, row, column, edge):
        b, rng = self.bits, self.rng
        places = [(slice(row * n, row * n + n), slice(column * n, column * n + n)) for n in (16, 8, 8)]
        self.block = [p[at] for p, at in zip(self.source, places)]
        prediction, how = self.choose(row, column)
        intra = how is None
        if intra:
            prediction = [np.zeros_like(p) for p in self.block]

        difference = [s - p for s, p in zip(self.block, prediction)]
        field_dct = 0
        if self.is_frame:
            y = difference[0]
            frame, field = np.abs(y[1:] - y[:-1]).sum() / 15, np.abs(y[2:] - y[:-2]).sum() / 14
            field_dct = int(rng.integers(2)) if self.wild else int(field < frame)
        lines = [np.arange(16).reshape(2, 8), np.arange(16).reshape(8, 2).T][field_dct]
        blocks = [difference[0][lines[n // 2], n % 2 * 8:n % 2 * 8 + 8] for n in range(4)] + difference[1:]

        new_code = self.code
        wanted = self.code_of(row)
        if rng.random() < 0.1:
            new_code = max(1, min(31, wanted + int(rng.integers(-2, 3))))
        quantiser = NON_LINEAR[new_code] if self.non_linear else 2 * new_code
        coefficients = [BASIS @ p @ BASIS.T for p in blocks]
        levels = [self.quantise(c.reshape(64), quantiser, intra) for c in coefficients]
        if self.wild and not intra:
            levels = [lv if rng.integers(3) else np.zeros(64, int) for lv in levels]
        pattern = sum(32 >> n for n, lv in enumerate(levels) if lv.any())
        if not intra and not pattern:
            new_code = self.code

        # A macroblock equal to its unsent prediction is skipped, but never a slice's first or last.
        if how == "skip" and not pattern and not edge and not (self.kind == "B" and self.last is None):
            self.skipped += 1
            self.reset_dc()
            if self.kind == "P":
                self.pmv = [[(0, 0), (0, 0)], [(0, 0), (0, 0)]]
            self.store(prediction, None, None, places)
            return
        if how == "skip":
            how = self.as_sent(pattern)

        increment = self.skipped + 1
        self.skipped = 0
        while increment > 33:
            b.put(ADDRESS_ESCAPE)
            increment -= 33
        b.put(ADDRESS[increment - 1])
        directions = () if intra or how == "still" else how["directions"]
        quant = int(new_code != self.code)
        flags = (quant, int(0 in directions), int(1 in directions), int(not intra and pattern > 0), int(intra))
        b.put(TYPES[self.kind][flags])
        if directions:
            mode = how["mode"]
            codes = {"field": 1, "frame": 2, "dual": 3} if self.is_frame else {"field": 1, "16x8": 2, "dual": 3}
            b.number(codes[mode], 2)
        if self.is_frame and (intra or pattern):
            b.number(field_dct, 1)
        if quant:
            b.number(new_code, 5)
            self.code = new_code
        if directions:
            for direction, vectors in how["sent"]:
                for nth, (v, parity) in enumerate(vectors):
                    if parity is not None:
                        b.number(parity, 1)
                    self.put_vector(nth, direction, v, self.is_frame and how["mode"] != "frame", how.get("dmv"))
                if len(vectors) == 1:
                    self.pmv[1][direction] = self.pmv[0][direction]
        elif intra and self.concealment:
            if not self.is_frame:
                b.number(int(rng.integers(2)), 1)
            self.put_vector(0, 0, tuple(int(v) for v in rng.integers(-16, 16, 2)), False, None)
            self.pmv[1][0] = self.pmv[0][0]
            b.put("1")
        else:
            self.pmv = [[(0, 0), (0, 0)], [(0, 0), (0, 0)]]
        if not intra:
            self.reset_dc()
            if pattern:
                b.put(PATTERN[pattern - 1])
        for n, lv in enumerate(levels):
            if intra:
                self.put_intra(lv, max(0, n - 3))
            elif lv.any():
                self.put_run_levels(lv, 0)
        self.last = directions or ((0,) if how == "still" else None)
        decoded = [self.dequantise(lv, quantiser, intra) if intra or lv.any() else np.zeros((8, 8), int)
                   for lv in levels]
        self.store(prediction, decoded, lines, places)

    def as_sent(self, pattern):
        """The unsent prediction as a macroblock with vectors, or "still" where that needs none."""
        if self.kind == "P":
            if pattern:
                return "still"
            directions, vectors = (0,), [(0, 0)]
        else:
            directions = self.last
            vectors = [self.pmv[0][d] for d in directions]
        mode = "frame" if self.is_frame else "field"
        sent = [(d, [(v, self.parity)]) for d, v in zip(directions, vectors)]
        return dict(mode=mode, directions=directions, sent=sent)

    def store(self, prediction, residual, lines, places):
        planes = [p.copy() for p in prediction]
        if residual:
            for n in range(4):
                planes[0][lines[n // 2], n % 2 * 8:n % 2 * 8 + 8] += residual[n]
            planes[1] += residual[4]
            planes[2] += residual[5]
        for to, p, at in zip(self.target, planes, places):
            to[at] = np.clip(p, 0, 255)

    def put_vector(self, nth, direction, v, half, dmv):
        for t in range(2):
            predictor = list(self.pmv[nth][direction])
            shift = int(half and t == 1)
            size = self.f_code[direction][t] - 1
            delta = v[t] - (predictor[t] >> shift)
            if delta < -(16 << size):
                delta += 32 << size
            if delta >= 16 << size:
                delta -= 32 << size
            if delta == 0:
                self.bits.put(MOTION[0])
            else:
                rest = abs(delta) - 1
                self.bits.put(MOTION[(rest >> size) + 1] + str(int(delta < 0)))
                self.bits.number(rest & ((1 << size) - 1), size)
            if dmv:
                self.bits.put(DMVECTOR[dmv[t]])
            predictor[t] = v[t] << shift
            self.pmv[nth][direction] = tuple(predictor)

    # -- blocks

    def quantise(self, c, quantiser, intra):
        if intra:
            levels = np.rint(c * 16 / (self.intra_matrix * quantiser)).astype(int)
            levels[0] = int(np.clip(np.rint(c[0] / (8 >> self.dc_precision)), 0, (256 << self.dc_precision) - 1))
        else:
            levels = np.trunc(c * 16 / (self.other_matrix * quantiser)).astype(int)
        levels[int(intra):] = np.clip(levels[int(intra):], -2047, 2047)
        return levels

    def dequantise(self, levels, quantiser, intra):
        if intra:
            c = levels * self.intra_matrix * quantiser * 2
            c = np.sign(c) * (np.abs(c) // 32)
            c[0] = levels[0] * (8 >> self.dc_precision)
        else:
            c = np.sign(levels) * ((2 * np.abs(levels) + 1) * self.other_matrix * quantiser // 32)
        c = np.clip(c, -2048, 2047)
        if c.sum() % 2 == 0:
            c[63] += 1 if c[63] % 2 == 0 else -1
        return np.floor(BASIS.T @ c.reshape(8, 8) @ BASIS + 0.5).astype(int)

    def put_intra(self, levels, plane):
        delta = int(levels[0]) - self.dc[plane]
        self.dc[plane] = int(levels[0])
        size = abs(delta).bit_length()
        self.bits.put((DC_CHROMA if plane else DC_LUMA)[size])
        self.bits.number(delta if delta > 0 else delta + (1 << size) - 1, size)
        self.put_run_levels(levels, 1)

    def put_run_levels(self, levels, start):
        run, first = 0, start == 0
        for i in self.scan[start:]:
            level = int(levels[i])
            if level == 0:
                run += 1
                continue
            code = COEFFICIENT.get((run, abs(level)))
            if first and (run, abs(level)) == (0, 1):
                code = "1"  # the only short code that an ordinary block's first one may have
            if code:
                self.bits.put(code + str(int(level < 0)))
            else:
                self.bits.put("000001")
                self.bits.number(run, 6)
                self.bits.number(level & 0xFFF, 12)
            run, first = 0, False
        self.bits.put("10")


def write(frames, plan, width, height, seed, **options):
    """(stream, its decoded frames) for `frames`, (Y, Cb, Cr) arrays in display order. `plan` lists,
    in coded order, GOP headers as ("gop", closed) and frames as (number, kind, structure, *flags),
    with the flags "dual" and "backward" (no forward prediction)."""
    writer = Writer(width, height, np.random.default_rng(seed), **options)
    first = 0  # the first frame of the GOP, which has temporal reference 0
    coded = 0
    decoded = [None] * len(frames)
    for row in plan:
        if row[0] == "gop":
            writer.sequence()
            writer.gop(row[1])
            first = coded
            continue
        number, kind, structure, *flags = row
        decoded[number] = writer.frame(frames[number], kind, structure, number - first,
                                       "dual" in flags, "backward" not in flags)
        coded += 1
    writer.bits.start(0xB7)
    sizes = [(height, width)] + [((height + 1) // 2, (width + 1) // 2)] * 2
    return bytes(writer.bits.out), [[p[:h, :w] for p, (h, w) in zip(f, sizes)] for f in decoded]
