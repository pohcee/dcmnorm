"""What an HEVC Annex B stream says about its pictures: order, kinds and who predicts from whom.

make_clips.py uses this to work out which frames of a damaged clip are damaged, as h264_structure.py
does for H.264. Written from ISO/IEC 23008-2: headers (7.3), picture order count (8.3.1), reference
picture sets (8.3.2) and reference lists (8.3.4).

Covers what x265 writes for one layer. Anything else (long-term references, lists in another order
than the default, dependent slice segments, extensions) raises Unsupported rather than guessing.
"""

from dataclasses import dataclass, field

from h264_structure import Bits, Truncated, Unsupported, unescape

VPS, SPS, PPS = 32, 33, 34
IDR = (19, 20)
CRA = 21
RASL = (8, 9)
RADL = (6, 7)
KINDS = "BPI"


@dataclass
class Nal:
    begin: int      # first byte of the start code (with the extra zero of a four-byte one)
    start: int      # the first byte of the NAL header
    end: int        # where the next NAL's start code begins, or the end of the data
    type: int
    temporal_id: int


def nal_units(data):
    codes, pos = [], data.find(b"\0\0\1")
    while pos >= 0:
        codes.append(pos)
        pos = data.find(b"\0\0\1", pos + 3)
    begins = [c - 1 if c > 0 and data[c - 1] == 0 else c for c in codes]
    nals = []
    for begin, code, end in zip(begins, codes, begins[1:] + [len(data)]):
        if code + 4 < len(data):
            a, b = data[code + 3], data[code + 4]
            if (a & 1) << 5 | b >> 3:
                raise Unsupported("more than one layer")
            nals.append(Nal(begin, code + 3, end, a >> 1 & 63, (b & 7) - 1))
    return nals


def ceil_log2(n):
    return (n - 1).bit_length()


# --- parameter sets ----------------------------------------------------------------------------

def parse_rps(b, index, known):
    """st_ref_pic_set (7.3.7): [(difference of picture order count, used by this picture)]."""
    if index and b.u(1):
        back = b.ue() + 1 if index == len(known) and known.slice else 1
        sign, size = b.u(1), b.ue() + 1
        delta = -size if sign else size
        out = []
        for j in range(len(known[index - back]) + 1):
            used = b.u(1)
            if used or b.u(1):
                d = known[index - back][j][0] + delta if j < len(known[index - back]) else delta
                out.append((d, used))
        # the order of 7-61 and 7-62: the nearest first, those before the picture first
        return sorted(o for o in out if o[0] < 0)[::-1] + sorted(o for o in out if o[0] > 0)
    negative, positive = b.ue(), b.ue()
    out = []
    for count, sign in ((negative, -1), (positive, 1)):
        d = 0
        for _ in range(count):
            d += sign * (b.ue() + 1)
            out.append((d, b.u(1)))
    return out


class Sets(list):
    """The reference picture sets of an SPS; `slice` once the next to be read is a slice's own."""
    slice = False


def parse_sps(rbsp):
    b = Bits(rbsp)
    b.u(4)
    sub_layers = b.u(3)
    b.u(1)
    b.u(3)
    sps = dict(profile=b.u(5))
    b.u(32), b.u(48), b.u(8)
    if sub_layers:
        raise Unsupported("temporal sub-layers")
    sps["id"] = b.ue()
    sps["chroma_format"] = b.ue()
    if sps["chroma_format"] == 3 and b.u(1):
        raise Unsupported("separate colour planes")
    sps["coded_size"] = (b.ue(), b.ue())
    sps["crop"] = tuple(b.ue() for _ in range(4)) if b.u(1) else (0, 0, 0, 0)
    sps["bit_depth"] = 8 + b.ue()
    b.ue()
    sps["log2_max_poc_lsb"] = b.ue() + 4
    b.u(1)
    sps["dpb"] = (b.ue() + 1, b.ue(), b.ue())  # pictures held, held back for order, latency
    min_cb = b.ue() + 3
    ctb = min_cb + b.ue()
    side = 1 << ctb
    sps["ctbs"] = -(-sps["coded_size"][0] // side) * -(-sps["coded_size"][1] // side)
    b.ue(), b.ue(), b.ue(), b.ue()
    if b.u(1) and b.u(1):
        raise Unsupported("scaling lists")
    b.u(1)
    sps["sao"] = b.u(1)
    if b.u(1):
        b.u(4), b.u(4), b.ue(), b.ue(), b.u(1)
    sps["sets"] = Sets()
    for i in range(b.ue()):
        sps["sets"].append(parse_rps(b, i, sps["sets"]))
    if b.u(1):
        raise Unsupported("long-term references")
    sps["temporal_mvp"] = b.u(1)
    b.u(1)
    sps["full_range"] = sps["colour"] = None
    if b.u(1):  # VUI, as far as the signalled range
        if b.u(1) and b.u(8) == 255:
            b.u(32)
        if b.u(1):
            b.u(1)
        if b.u(1):
            b.u(3)
            sps["full_range"] = b.u(1)
            if b.u(1):
                sps["colour"] = (b.u(8), b.u(8), b.u(8))  # primaries, transfer, matrix
    return sps


def parse_pps(rbsp):
    b = Bits(rbsp)
    pps = dict(id=b.ue(), sps=b.ue(), dependent=b.u(1), output_flag=b.u(1), extra_bits=b.u(3))
    b.u(1)
    pps["cabac_init"] = b.u(1)
    pps["num_ref_idx"] = (b.ue() + 1, b.ue() + 1)
    return pps


# --- slices ------------------------------------------------------------------------------------

def parse_slice(nal, data, spses, ppses):
    """The slice header up to the number of references; Truncated if the data ends inside it."""
    b = Bits(unescape(data[nal.start + 2:nal.end]))
    s = dict(type=nal.type, first=b.u(1))
    irap = 16 <= nal.type <= 23
    if irap:
        b.u(1)
    s["pps"] = b.ue()
    pps = ppses[s["pps"]]
    sps = spses[pps["sps"]]
    if not s["first"]:
        if pps["dependent"] and b.u(1):
            raise Unsupported("dependent slice segments")
        s["address"] = b.u(ceil_log2(sps["ctbs"]))
    b.u(pps["extra_bits"])
    s["kind"] = KINDS[b.ue()]
    if pps["output_flag"] and not b.u(1):
        raise Unsupported("pictures that are not shown")
    s["poc_lsb"], s["set"] = 0, []
    if nal.type not in IDR:
        s["poc_lsb"] = b.u(sps["log2_max_poc_lsb"])
        if b.u(1):
            count = len(sps["sets"])
            s["set"] = sps["sets"][b.u(ceil_log2(count)) if count > 1 else 0]
        else:
            sets = Sets(sps["sets"])
            sets.slice = True
            s["set"] = parse_rps(b, len(sets), sets)
        if sps["temporal_mvp"]:
            b.u(1)
    if sps["sao"]:
        b.u(1)
        if sps["chroma_format"]:
            b.u(1)
    s["active"] = (0, 0)
    if s["kind"] != "I":
        s["active"] = pps["num_ref_idx"]
        if b.u(1):
            s["active"] = (b.ue() + 1, b.ue() + 1 if s["kind"] == "B" else 0)
        if s["kind"] == "P":
            s["active"] = (s["active"][0], 0)
    return s


@dataclass
class Picture:
    index: int                  # in decode order
    type: int                   # NAL unit type
    slices: list = field(default_factory=list)   # (Nal, header) in stream order
    kind: str = "I"
    ref: bool = False           # a later picture predicts from it
    poc: int = 0
    period: int = 0             # counts IDR pictures: picture order restarts at each
    refs: frozenset = frozenset()   # pictures in any slice's reference lists
    display: int = 0            # position in output order

    @property
    def idr(self):
        return self.type in IDR


def parse(data):
    """(pictures in decode order, sps, pps) of a stream; a slice cut inside its header is left out,
    the picture it starts included."""
    spses, ppses, pictures = {}, {}, []
    for nal in nal_units(data):
        rbsp = unescape(data[nal.start + 2:nal.end])
        try:
            if nal.type == SPS:
                sps = parse_sps(rbsp)
                spses[sps["id"]] = sps
            elif nal.type == PPS:
                pps = parse_pps(rbsp)
                ppses[pps["id"]] = pps
            elif nal.type < 32:
                if nal.type > 9 and nal.type not in (*IDR, CRA):
                    raise Unsupported(f"NAL unit type {nal.type}")
                header = parse_slice(nal, data, spses, ppses)
                if header["first"]:
                    pictures.append(Picture(len(pictures), nal.type))
                pictures[-1].slices.append((nal, header))
        except Truncated:
            if nal.end != len(data):
                raise
    for p in pictures:
        kinds = {h["kind"] for _, h in p.slices}
        p.kind = "B" if "B" in kinds else "P" if "P" in kinds else "I"
    return pictures, spses, ppses


# --- order and references ----------------------------------------------------------------------

def analyse(data):
    """Pictures of a stream in decode order, each with kind, picture order, the pictures it predicts
    from (`refs`) and its position in output order (`display`)."""
    pictures, spses, ppses = parse(data)
    held = {}           # picture order count -> index, of the pictures kept for reference
    previous = 0        # picture order count of the last picture of temporal layer 0 (8.3.1)
    period = -1
    for p in pictures:
        nal, first = p.slices[0]
        sps = spses[ppses[first["pps"]]["sps"]]
        if p.idr:
            held, previous = {}, 0
            period += 1
        elif p.index == 0:
            raise Unsupported("a stream that doesn't start with an IDR picture")
        p.period = period
        size = 1 << sps["log2_max_poc_lsb"]
        p.poc = previous - previous % size + first["poc_lsb"]
        if p.poc - previous > size // 2:
            p.poc -= size
        elif previous - p.poc >= size // 2:
            p.poc += size
        # Odd types below 16 are reference pictures of their sub-layer.
        if nal.temporal_id == 0 and p.type not in (*RASL, *RADL) and (p.type >= 16 or p.type % 2):
            previous = p.poc
        # What the set does not name is gone for good (8.3.2).
        held = {p.poc + d: held[p.poc + d] for d, _ in first["set"]}
        used = set()
        for _, h in p.slices:
            before = [held[p.poc + d] for d, u in h["set"] if u and d < 0]
            after = [held[p.poc + d] for d, u in h["set"] if u and d > 0]
            for order, active in zip((before + after, after + before), h["active"]):
                used.update(order[:active])
        p.refs = frozenset(used)
        for r in used:
            pictures[r].ref = True
        held[p.poc] = p.index
    for rank, p in enumerate(sorted(pictures, key=lambda p: (p.period, p.poc))):
        p.display = rank
    return pictures
