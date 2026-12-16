"""What an H.264 Annex B stream says about its pictures: order, kinds and who predicts from whom.

make_clips.py uses this to work out which frames of a damaged clip are damaged, from the stream and
not from what a decoder makes of it (FFmpeg hides damage). Written from ISO/IEC 14496-10: headers
(7.3), picture order count (8.2.1), reference marking (8.2.5) and reference lists (8.2.4).

Covers what x264 writes for frame pictures (also MBAFF, which codes frames): picture order count
types 0 and 2, sliding window and MMCO 1 to 4 and 6. Anything else (field pictures, MMCO 5, frame
number gaps, slice groups) raises Unsupported rather than guessing.
"""

from dataclasses import dataclass, field


class Unsupported(Exception):
    pass


class Truncated(Exception):
    """A header ends before its last syntax element."""


# --- bits and NAL units --------------------------------------------------------------------------

class Bits:
    def __init__(self, rbsp):
        self.data, self.pos = rbsp, 0

    def u(self, n):
        value = 0
        for _ in range(n):
            if self.pos >= len(self.data) * 8:
                raise Truncated
            value = value << 1 | (self.data[self.pos >> 3] >> (7 - (self.pos & 7)) & 1)
            self.pos += 1
        return value

    def ue(self):
        zeros = 0
        while self.u(1) == 0:
            zeros += 1
            if zeros > 32:
                raise Truncated
        return (1 << zeros) - 1 + self.u(zeros)

    def se(self):
        k = self.ue()
        return (k + 1) // 2 if k & 1 else -(k // 2)

    def more_data(self):
        """More before the rbsp trailing bits (7.2)?"""
        last = len(self.data) * 8 - 1
        while last >= 0 and not self.data[last >> 3] >> (7 - (last & 7)) & 1:
            last -= 1
        return self.pos < last


def unescape(payload):
    """The RBSP: emulation prevention bytes (00 00 03) taken out."""
    out, zeros = bytearray(), 0
    for byte in payload:
        if zeros >= 2 and byte == 3:
            zeros = 0
            continue
        out.append(byte)
        zeros = zeros + 1 if byte == 0 else 0
    return bytes(out)


@dataclass
class Nal:
    begin: int      # first byte of the start code (with the extra zero of a four-byte one)
    start: int      # the NAL header byte
    end: int        # where the next NAL's start code begins, or the end of the data
    ref_idc: int
    type: int


def nal_units(data):
    codes, pos = [], data.find(b"\0\0\1")
    while pos >= 0:
        codes.append(pos)
        pos = data.find(b"\0\0\1", pos + 3)
    nals = []
    for i, code in enumerate(codes):
        begin = code - 1 if code > 0 and data[code - 1] == 0 and (i == 0 or codes[i - 1] + 3 <= code - 1) else code
        end = len(data)
        if i + 1 < len(codes):
            end = codes[i + 1] - 1 if data[codes[i + 1] - 1] == 0 and codes[i + 1] - 1 >= code + 3 else codes[i + 1]
        if code + 3 >= len(data):
            continue
        header = data[code + 3]
        nals.append(Nal(begin, code + 3, end, header >> 5 & 3, header & 31))
    return nals


# --- parameter sets ----------------------------------------------------------------------------

HIGH_PROFILES = {100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135}


def skip_scaling_list(bits, size):
    last = next_ = 8
    for _ in range(size):
        if next_:
            next_ = (last + bits.se()) % 256
        last = next_ or last


def parse_sps(rbsp):
    b = Bits(rbsp)
    sps = dict(profile=b.u(8))
    b.u(8)
    sps["level"] = b.u(8)
    sps["id"] = b.ue()
    sps.update(chroma_format=1, bit_depth=8, separate_planes=0)
    if sps["profile"] in HIGH_PROFILES:
        sps["chroma_format"] = b.ue()
        if sps["chroma_format"] == 3:
            sps["separate_planes"] = b.u(1)
        sps["bit_depth"] = 8 + b.ue()
        b.ue()
        b.u(1)
        if b.u(1):
            for i in range(8 if sps["chroma_format"] != 3 else 12):
                if b.u(1):
                    skip_scaling_list(b, 16 if i < 6 else 64)
    sps["log2_max_frame_num"] = b.ue() + 4
    sps["poc_type"] = b.ue()
    if sps["poc_type"] == 0:
        sps["log2_max_poc_lsb"] = b.ue() + 4
    elif sps["poc_type"] == 1:
        raise Unsupported("picture order count type 1")
    sps["num_ref_frames"] = b.ue()
    sps["gaps_allowed"] = b.u(1)
    sps["width_mbs"] = b.ue() + 1
    sps["height_map_units"] = b.ue() + 1
    sps["frame_mbs_only"] = b.u(1)
    sps["mbaff"] = 0 if sps["frame_mbs_only"] else b.u(1)
    b.u(1)
    sps["crop"] = (0, 0, 0, 0)
    if b.u(1):
        sps["crop"] = tuple(b.ue() for _ in range(4))
    sps["full_range"] = None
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
    pps = dict(id=b.ue(), sps=b.ue(), cabac=b.u(1), bottom_poc_present=b.u(1))
    if b.ue():
        raise Unsupported("slice groups")
    pps["num_ref_idx"] = (b.ue() + 1, b.ue() + 1)
    pps["weighted_pred"] = b.u(1)
    pps["weighted_bipred"] = b.u(2)
    b.se(), b.se(), b.se()
    pps["deblocking_control"] = b.u(1)
    b.u(1)
    pps["redundant_pic_cnt_present"] = b.u(1)
    pps["transform_8x8"] = b.u(1) if b.more_data() else 0
    return pps


# --- slices ------------------------------------------------------------------------------------

SLICE_KINDS = "PBISI"


def parse_slice(nal, data, spses, ppses):
    """The slice header's fields; Truncated if the data ends inside it."""
    b = Bits(unescape(data[nal.start + 1:nal.end]))
    s = dict(nal_type=nal.type, ref_idc=nal.ref_idc, idr=nal.type == 5)
    s["first_mb"] = b.ue()
    s["kind"] = SLICE_KINDS[b.ue() % 5]
    pps = ppses[b.ue()]
    sps = spses[pps["sps"]]
    s["pps"] = pps["id"]
    if sps["separate_planes"]:
        raise Unsupported("separate colour planes")
    s["frame_num"] = b.u(sps["log2_max_frame_num"])
    s["field"] = b.u(1) if not sps["frame_mbs_only"] else 0
    if s["field"]:
        raise Unsupported("field pictures")
    if s["idr"]:
        s["idr_id"] = b.ue()
    s["poc_lsb"], s["delta_bottom"] = 0, 0
    if sps["poc_type"] == 0:
        s["poc_lsb"] = b.u(sps["log2_max_poc_lsb"])
        if pps["bottom_poc_present"]:
            s["delta_bottom"] = b.se()
    if pps["redundant_pic_cnt_present"] and b.ue():
        raise Unsupported("redundant pictures")
    if s["kind"] == "B":
        b.u(1)
    active = list(pps["num_ref_idx"])
    if s["kind"] in "PB":
        if b.u(1):
            active[0] = b.ue() + 1
            if s["kind"] == "B":
                active[1] = b.ue() + 1
    s["active"] = (active[0] if s["kind"] in "PB" else 0, active[1] if s["kind"] == "B" else 0)
    s["mods"] = [[], []]
    for lst in range(2 if s["kind"] == "B" else 1 if s["kind"] == "P" else 0):
        if b.u(1):
            while (idc := b.ue()) != 3:
                if idc > 2:
                    raise Unsupported("reference list modification of other kinds")
                s["mods"][lst].append((idc, b.ue()))
    explicit = (pps["weighted_pred"] and s["kind"] == "P") or (pps["weighted_bipred"] == 1 and s["kind"] == "B")
    s["weights"] = 0
    if explicit:
        b.ue()
        if sps["chroma_format"] != 0:
            b.ue()
        for lst in range(2 if s["kind"] == "B" else 1):
            for _ in range(s["active"][lst]):
                if b.u(1):
                    b.se(), b.se()
                    s["weights"] += 1
                if sps["chroma_format"] != 0 and b.u(1):
                    b.se(), b.se(), b.se(), b.se()
                    s["weights"] += 1
    s["mmco"], s["long_term_idr"] = None, 0
    if nal.ref_idc:
        if s["idr"]:
            b.u(1)
            s["long_term_idr"] = b.u(1)
        elif b.u(1):
            s["mmco"] = []
            while (op := b.ue()) != 0:
                args = {1: 1, 2: 1, 3: 2, 4: 1, 5: 0, 6: 1}.get(op)
                if args is None:
                    raise Truncated
                s["mmco"].append((op, *(b.ue() for _ in range(args))))
    return s


@dataclass
class Picture:
    index: int                  # in decode order
    slices: list = field(default_factory=list)   # (Nal, header) in stream order
    kind: str = "I"
    idr: bool = False
    ref: bool = False
    frame_num: int = 0
    poc: int = 0
    period: int = 0             # counts IDR pictures: picture order restarts at each
    refs: frozenset = frozenset()   # pictures in any slice's reference lists
    display: int = 0            # position in output order


def same_picture(a, b):
    """First VCL NAL of a new picture (7.4.1.2.4)."""
    keys = ["frame_num", "pps", "field", "poc_lsb", "delta_bottom", "idr", "idr_id"]
    return all(a.get(k) == b.get(k) for k in keys) and (a["ref_idc"] == 0) == (b["ref_idc"] == 0)


def parse(data):
    """(pictures in decode order, sps, pps) of a stream; unparseable slices (a cut one) are left out,
    the pictures they start included."""
    spses, ppses, sps_used = {}, {}, None
    pictures, last = [], None
    for nal in nal_units(data):
        try:
            if nal.type == 7:
                sps = parse_sps(unescape(data[nal.start + 1:nal.end]))
                spses[sps["id"]] = sps
            elif nal.type == 8:
                pps = parse_pps(unescape(data[nal.start + 1:nal.end]))
                ppses[pps["id"]] = pps
            elif nal.type in (1, 5):
                header = parse_slice(nal, data, spses, ppses)
                sps_used = spses[ppses[header["pps"]]["sps"]]
                if last is None or not same_picture(last, header):
                    pictures.append(Picture(len(pictures)))
                last = header
                pictures[-1].slices.append((nal, header))
            elif nal.type in (2, 3, 4, 20):
                raise Unsupported(f"NAL unit type {nal.type}")
        except Truncated:
            if nal.end != len(data):
                raise
    if sps_used is None:
        raise Unsupported("no slices")
    for p in pictures:
        first = p.slices[0][1]
        p.idr, p.ref, p.frame_num = first["idr"], first["ref_idc"] > 0, first["frame_num"]
        kinds = {h["kind"] for _, h in p.slices}
        p.kind = "B" if "B" in kinds else "P" if "P" in kinds else "I"
    return pictures, spses, ppses


# --- order and references ----------------------------------------------------------------------

@dataclass
class Ref:
    pic: int
    frame_num: int
    poc: int
    long: int = -1      # long term frame index, or -1 for a short term picture


def reference_lists(cur, short_long, header, max_frame_num):
    """Reference picture list 0 and 1 of one slice, as picture indices (8.2.4)."""
    shorts = [r for r in short_long if r.long < 0]
    longs = sorted((r for r in short_long if r.long >= 0), key=lambda r: r.long)

    def wrap(r):
        return r.frame_num - max_frame_num if r.frame_num > cur.frame_num else r.frame_num

    lists = []
    if header["kind"] == "P":
        lists.append(sorted(shorts, key=wrap, reverse=True) + longs)
    elif header["kind"] == "B":
        before = sorted((r for r in shorts if r.poc < cur.poc), key=lambda r: -r.poc)
        after = sorted((r for r in shorts if r.poc > cur.poc), key=lambda r: r.poc)
        l0, l1 = before + after + longs, after + before + longs
        if len(l1) > 1 and l0 == l1:
            l1[0], l1[1] = l1[1], l1[0]
        lists += [l0, l1]
    out = []
    for n, initial in enumerate(lists):
        size = header["active"][n]
        current = initial[:size]
        pred = cur.frame_num
        index = 0
        for idc, value in header["mods"][n]:
            if idc == 2:
                chosen = next((r for r in longs if r.long == value), None)
            else:
                step = value + 1
                pred = (pred - step) % max_frame_num if idc == 0 else (pred + step) % max_frame_num
                num = pred - max_frame_num if pred > cur.frame_num else pred
                chosen = next((r for r in shorts if wrap(r) == num), None)
            if chosen is None:
                raise Unsupported("reference list modification names a missing picture")
            rest = [r for r in current[index:] if r is not chosen]
            current = (current[:index] + [chosen] + rest)[:size]
            index += 1
        out.append([r.pic for r in current])
    return out


def analyse(data):
    """Pictures of a stream in decode order, each with kind, picture order, the pictures it predicts
    from (`refs`) and its position in output order (`display`)."""
    pictures, spses, ppses = parse(data)
    refs = []           # the decoded reference pictures
    prev_msb = prev_lsb = 0
    frame_offset = prev_frame_num = prev_offset = 0
    period = -1
    for p in pictures:
        first = p.slices[0][1]
        pps = ppses[first["pps"]]
        sps = spses[pps["sps"]]
        max_frame_num = 1 << sps["log2_max_frame_num"]
        if p.idr:
            refs, prev_msb, prev_lsb = [], 0, 0
            period += 1
            frame_offset = 0
        p.period = max(period, 0)
        if sps["poc_type"] == 0:
            lsb, max_lsb = first["poc_lsb"], 1 << sps["log2_max_poc_lsb"]
            if lsb < prev_lsb and prev_lsb - lsb >= max_lsb // 2:
                msb = prev_msb + max_lsb
            elif lsb > prev_lsb and lsb - prev_lsb > max_lsb // 2:
                msb = prev_msb - max_lsb
            else:
                msb = prev_msb
            top = msb + lsb
            p.poc = min(top, top + first["delta_bottom"])
            if p.ref:
                prev_msb, prev_lsb = msb, lsb
        else:  # type 2: output order is decode order
            if not p.idr and prev_frame_num > p.frame_num:
                frame_offset = (prev_offset + max_frame_num)
            elif not p.idr:
                frame_offset = prev_offset
            prev_offset, prev_frame_num = frame_offset, p.frame_num
            p.poc = 2 * (frame_offset + p.frame_num) - (0 if p.ref else 1) if not p.idr else 0
        # reference lists of every slice, from the state before this picture
        used = set()
        for _, h in p.slices:
            if h["kind"] in "PB":
                for lst in reference_lists(p, refs, h, max_frame_num):
                    used.update(lst)
        p.refs = frozenset(used)
        if p.ref:
            marking = p.slices[0][1]
            current = Ref(p.index, p.frame_num, p.poc)
            if p.idr:
                current.long = 0 if marking["long_term_idr"] else -1
            elif marking["mmco"] is None:
                if len(refs) >= max(sps["num_ref_frames"], 1):
                    shorts = [r for r in refs if r.long < 0]
                    if shorts:
                        oldest = min(shorts, key=lambda r: r.frame_num - max_frame_num
                                     if r.frame_num > p.frame_num else r.frame_num)
                        refs.remove(oldest)
            else:
                for op, *args in marking["mmco"]:
                    def short_with(diff):
                        num = p.frame_num - (diff + 1)
                        return next((r for r in refs if r.long < 0 and
                                     (r.frame_num - max_frame_num if r.frame_num > p.frame_num else r.frame_num) == num), None)
                    if op == 1:
                        r = short_with(args[0])
                        if r:
                            refs.remove(r)
                    elif op == 2:
                        refs[:] = [r for r in refs if r.long != args[0]]
                    elif op == 3:
                        r = short_with(args[0])
                        refs[:] = [x for x in refs if x.long != args[1]]
                        if r:
                            r.long = args[1]
                    elif op == 4:
                        refs[:] = [r for r in refs if r.long < args[0]]
                    elif op == 6:
                        refs[:] = [r for r in refs if r.long != args[0]]
                        current.long = args[0]
                    else:
                        raise Unsupported(f"memory management operation {op}")
            refs.append(current)
    order = sorted(pictures, key=lambda p: (p.period, p.poc))
    for rank, p in enumerate(order):
        p.display = rank
    return pictures


def damaged_after(pictures, lost):
    """Indices of the pictures that are lost, or predict from one that is, directly or not."""
    bad = set(lost)
    for p in pictures:
        if p.index not in bad and p.refs & bad:
            bad.add(p.index)
    return bad


def recovery_points(data):
    """How many recovery point SEI messages (payload type 6) the stream holds."""
    count = 0
    for nal in nal_units(data):
        if nal.type != 6:
            continue
        rbsp, pos = unescape(data[nal.start + 1:nal.end]), 0
        while pos + 2 < len(rbsp):
            kind = size = 0
            while rbsp[pos] == 255:
                kind, pos = kind + 255, pos + 1
            kind, pos = kind + rbsp[pos], pos + 1
            while rbsp[pos] == 255:
                size, pos = size + 255, pos + 1
            size, pos = size + rbsp[pos], pos + 1
            count += kind == 6
            pos += size
    return count
