"""Bounded, offline billing-header verification. Output is metadata only; never report parser exceptions or cell text."""
import csv, hashlib, io, json, re, struct, sys, zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

MAX = 100 * 1024 * 1024
# 0.18.13: OOXML escapes (_x000a_ newline, _x000d_, _x0009_, ...) in cell strings are decoded before any line splitting.
ox = lambda s: re.sub(r'_x([0-9A-Fa-f]{4})_', lambda m: chr(int(m[1], 16)), s or '')
u16 = lambda b, i=0: struct.unpack_from('<H', b, i)[0]
u32 = lambda b, i=0: struct.unpack_from('<I', b, i)[0]


def xls(b):
    # OLE compound streams (including mini-streams); cycles, truncation and oversized chains fail closed.
    assert b[:8] == bytes.fromhex('d0cf11e0a1b11ae1') and u16(b, 28) == 0xfffe
    sz, ms = 1 << u16(b, 30), 1 << u16(b, 32)
    assert sz in (512, 4096) and ms == 64 and len(b) % sz == 0
    def sec(n):
        assert 0 <= n < len(b) // sz - 1
        return b[(n+1)*sz:(n+2)*sz]
    dif = list(struct.unpack_from('<109I', b, 76))
    n, seen = u32(b, 68), set()
    for _ in range(u32(b, 72)):
        assert n not in seen
        seen.add(n)
        a = struct.unpack('<' + 'I'*(sz//4), sec(n))
        dif.extend(a[:-1]); n = a[-1]
    fat = []
    for n in [n for n in dif if n < 0xfffffffa][:u32(b, 44)]:
        fat.extend(struct.unpack('<' + 'I'*(sz//4), sec(n)))
    def chain(n, table, get, limit=MAX):
        out, seen = [], set()
        while n != 0xfffffffe:
            assert n < len(table) and n not in seen and len(out)*len(get(n)) <= limit
            seen.add(n); out.append(get(n)); n = table[n]
        return b''.join(out)
    d = chain(u32(b, 48), fat, sec)
    rows = [d[i:i+128] for i in range(0, len(d), 128)]
    entries = [(r[:u16(r, 64)-2].decode('utf-16le'), r[66], u32(r, 116), struct.unpack_from('<Q', r, 120)[0]) for r in rows if len(r) == 128 and r[66]]
    _, _, start, size = next(e for e in entries if e[0] in ('Workbook', 'Book') and e[1] == 2)
    assert size <= MAX
    if size < u32(b, 56):
        root = next(e for e in entries if e[1] == 5)
        mini = chain(root[2], fat, sec)[:root[3]]
        m = chain(u32(b, 60), fat, sec)
        mt = struct.unpack('<' + 'I'*(len(m)//4), m)
        w = chain(start, mt, lambda n: mini[n*ms:(n+1)*ms])[:size]
    else:
        w = chain(start, fat, sec)[:size]
    rec, i = [], 0
    while i+4 <= len(w):
        typ, ln = u16(w, i), u16(w, i+2)
        assert i+4+ln <= len(w)
        rec.append((typ, w[i+4:i+4+ln])); i += 4+ln
    assert rec and rec[0][0] == 0x809 and u16(rec[0][1]) == 0x600
    assert not any(t == 0x2f for t, _ in rec)  # encrypted workbooks are unsupported
    strings = []
    for j, (t, d) in enumerate(rec):
        if t != 0xfc:
            continue
        parts = [d]
        for t2, d2 in rec[j+1:]:
            if t2 != 0x3c: break
            parts.append(d2)
        k, pos = 0, 8
        def take(n):
            nonlocal k, pos
            out = bytearray()
            while n:
                if pos == len(parts[k]): k += 1; pos = 0
                assert k < len(parts)
                m = min(n, len(parts[k])-pos)
                out.extend(parts[k][pos:pos+m]); pos += m; n -= m
            return bytes(out)
        assert u32(d, 4) <= 1000000
        for _ in range(u32(d, 4)):
            ln, flags = u16(take(2)), take(1)[0]
            runs = u16(take(2)) if flags & 8 else 0
            ext = u32(take(4)) if flags & 4 else 0
            chars = []
            while ln:
                if pos == len(parts[k]): k += 1; pos = 0; flags = take(1)[0]
                width = 2 if flags & 1 else 1
                m = min(ln, (len(parts[k])-pos)//width)
                assert m > 0
                chars.append(take(m*width).decode('utf-16le' if width == 2 else 'latin1')); ln -= m
            strings.append(''.join(chars)); take(runs*4+ext)
        break
    cells = []
    for t, d in rec:
        if t == 0xfd and len(d) == 10:
            cells.append(strings[u32(d, 6)])
        elif t == 0x204 and len(d) >= 9:
            n, wide = u16(d, 6), d[8] & 1
            cells.append(d[9:9+n*(1+wide)].decode('utf-16le' if wide else 'latin1'))
    return cells


SML = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
# Workstream I (review item 4): the package parts and worksheet elements a file may have and still be classified as an empty report
# (either layout). Taken from the live Check/EFT exports (8 parts: content types, package and workbook relationships, core
# properties, workbook, styles, shared strings, one worksheet) plus app/custom properties and the theme. Anything else only blocks
# the empty classification; it never changes how a non-empty file is verified.
EMPTY_PARTS = [r'\[Content_Types\]\.xml', r'_rels/\.rels', r'docProps/(core|app|custom)\.xml', r'xl/_rels/workbook\.xml\.rels', r'xl/workbook\.xml',
               r'xl/styles\.xml', r'xl/sharedStrings\.xml', r'xl/theme/theme\d+\.xml', r'xl/worksheets/sheet\d+\.xml']
SHEET_CHILDREN = {'sheetPr', 'dimension', 'sheetViews', 'sheetFormatPr', 'cols', 'sheetData', 'printOptions', 'pageMargins', 'pageSetup', 'headerFooter'}


def cells(file, fmt, inv=None):
    # inv (0.18.15): every XLSX cell as (kind, value): 's' text (shared, inline, str), 'n' number or date, 'b' boolean, 'e' error,
    # 'x' anything else. Only an XLSX file has a complete inventory, so only an XLSX file can ever be classified empty.
    inv = [] if inv is None else inv
    assert 100 <= Path(file).stat().st_size <= MAX
    b = Path(file).read_bytes()
    assert 100 <= len(b) <= MAX
    if fmt == 'xls': return [ox(s) for s in xls(b)]
    if fmt == 'xlsx':
        with zipfile.ZipFile(io.BytesIO(b)) as z:
            names = z.namelist()
            assert len(names) == len(set(names)) and len(names) <= 10000 and sum(x.file_size for x in z.infolist()) <= MAX
            ns = {'s': SML}
            ss = ET.fromstring(z.read('xl/sharedStrings.xml')) if 'xl/sharedStrings.xml' in names else []
            vals = [ox(''.join(e.itertext())) for e in ss]
            out = []
            # Workstream I (review item 4): anything the scan below cannot see is inventoried as ('x', '') so it can never pass either
            # empty-report rule. inv feeds only the empty classification; `out` (what non-empty verification reads) is unchanged.
            # A package part outside the plain allowlist (comments, drawings, VML, embeddings, worksheet relationships, a worksheet
            # not named sheetN.xml or in a sub-folder, chart/macro/dialog sheets, ...):
            for name in names:
                if not any(re.fullmatch(p, name, re.I) for p in EMPTY_PARTS): inv.append(('x', ''))
            for name in names:
                if not re.fullmatch(r'xl/worksheets/sheet\d+\.xml', name, re.I): continue  # the real EOB export writes Sheet1.xml
                root = ET.fromstring(z.read(name))
                # Not the transitional SpreadsheetML namespace (e.g. strict OOXML): nothing below would be found.
                if root.tag != '{%s}worksheet' % SML: inv.append(('x', ''))
                for child in root:
                    tag = child.tag.split('}')[-1] if child.tag.startswith('{%s}' % SML) else None
                    # A sheet element that can carry or point at content outside the cells (drawing, legacyDrawing, oleObjects, ...).
                    if tag not in SHEET_CHILDREN: inv.append(('x', ''))
                    # Header/footer text.
                    elif tag == 'headerFooter' and any((e.text or '').strip() for e in child.iter()): inv.append(('x', ''))
                scanned = 0
                for row in root.findall('.//s:row', ns):
                    for c in row.findall('s:c', ns):
                        scanned += 1
                        v, t = c.find('s:v', ns), c.get('t')
                        # 0.18.22 (Sol R2-7): a formula (<f>, cached value or not) or any child other than <v> / <is> is inventoried
                        # as 'f' / 'x', so it can never be explained away as a blank in the empty classification.
                        kids = {ch.tag.split('}')[-1] for ch in c}
                        if 'f' in kids: inv.append(('f', ''))
                        if kids - {'v', 'is', 'f'}: inv.append(('x', ''))
                        txt = vals[int(v.text)] if t == 's' and v is not None else ox(''.join(c.find('s:is', ns).itertext())) if t == 'inlineStr' and c.find('s:is', ns) is not None else ox(v.text) if t == 'str' and v is not None else None
                        if txt is not None: out.append(txt); inv.append(('s', txt))
                        elif v is None or not (v.text or '').strip():
                            # Review item 4: a cell whose content the type rules above did not read (an <is> without t="inlineStr", a
                            # t="s" cell without <v>, text in an element of another namespace) is unknown, not blank.
                            if c.find('s:is', ns) is not None or any((e.text or '').strip() for e in c.iter() if e is not c): inv.append(('x', ''))
                            continue  # a styled blank cell carries nothing
                        else: inv.append(('n' if t in (None, 'n', 'd') else 'b' if t == 'b' else 'e' if t == 'e' else 'x', v.text))
                # A cell outside a row is never read above.
                if scanned != sum(1 for _ in root.iter('{%s}c' % SML)): inv.append(('x', ''))
            return out
    if fmt == 'pdf':
        import pymupdf
        with pymupdf.open(stream=b, filetype='pdf') as doc:
            assert not doc.is_encrypted and 0 < len(doc) <= 200
            return [doc[i].get_text() for i in range(len(doc))]
    assert fmt == 'csv'
    text = b.decode('utf-16' if b[:2] in (b'\xff\xfe', b'\xfe\xff') else 'utf-8-sig')
    rows = csv.reader(io.StringIO(text))
    return [c for row in rows for c in row]


D = r'(\d{1,2}/\d{1,2}/\d{4})'
# 0.18.8: date-range shapes of the real exports, tried in this order; the first shape present decides (every match must be the
# requested range). The real EOB XLSX prints "From A to B", the real CPR CSV "A From  to B". Last resort: the first two dates.
DATE_RULES = [('date_range', rf'Date\s*Range\s*:\s*{D}\s*(?:-|to)\s*{D}'), ('from_to', rf'From\s+{D}\s+to\s+{D}'),
              ('start_from_to', rf'{D}\s+From\s+to\s+{D}'), ('dash', rf'{D}\s*-\s*{D}'), ('to', rf'{D}\s+to\s+{D}')]
LABELLED, UNLABELLED = ('date_range', 'from_to', 'start_from_to'), ('dash', 'to')


# 0.18.15 empty Check/EFT report, the structural marker observed in the live empty check (job f9ec6796, check 11): one cell that is
# exactly the four "key: value" lines below in this order, with the date range verified and Number, Amount and Provider(s) blank
# (an amount may also be an explicit zero), and every other cell one of the fixed table headers (whole cell, whitespace collapsed:
# "Denied _x000a_Amount" is "denied amount") or a zero number. Any other text, boolean, error, nonzero number or value is data.
CHECK_HEADERS = {'batch #', 'eob number', 'total billed', 'total approved', 'total denied', 'grand total:', 'program', 'client id', 'date of service',
                 'cpt code', 'claim status', 'explanation of coverage', 'billed amount', 'approved amount', 'denied amount'}
META_KEYS = ['check/eft date range', 'check/eft number', 'check/eft amount', 'provider(s)']
ZERO = re.compile(r'\$?\s*0+(?:\.0+)?')
# Workstream I (Nov 12 2026): the second live empty Check/EFT layout, observed byte-identical in 14 quarantined files of two date ranges
# (Aug 1-7 and Oct 22-28 2026, jobs 3762933d/7d7a90e7/b5d45608/8eb7faa9): the same meta block (number, amount, provider blank), then
# these 24 cells in this order: the table headers with seven empty text cells. Layout labels only (identical in every file); no
# file-specific value. The first rule (CHECK_HEADERS) rejects it because an empty text cell is not a header.
EMPTY_LAYOUT_PADDED = tuple(('s', v) for v in ['Batch #', 'EOB Number', 'Total Billed', 'Total Approved', 'Total Denied', '', 'Grand Total:',
    'Batch #', 'EOB Number', 'Program', 'Client ID', 'Date of Service', 'CPT Code', 'Claim Status', 'Explanation of Coverage',
    'Billed Amount', 'Approved Amount', 'Denied \nAmount', '', '', '', '', '', ''])


def verify(file, fmt, titles, start, end, accept_padded_empty='0', check=None):
    # accept_padded_empty (review item 6): '1' turns on the second (padded) empty layout; anything else, or absent, keeps it off.
    inv = []
    vals = cells(file, fmt, inv)
    assert len(vals) <= 1000000 and sum(map(len, vals)) <= MAX
    lines = [s.strip() for c in vals for s in c.splitlines() if s.strip()]
    head = lines[:40]  # the header region: first 40 non-empty cell lines
    text = re.sub(r'\s+', ' ', ' '.join(head)).strip()
    titles = json.loads(titles)
    assert isinstance(titles, list) and 0 < len(titles) <= 8 and all(isinstance(t, str) and t.strip() for t in titles)
    hit = [i for i, t in enumerate(titles) if re.sub(r'\s+', ' ', t).strip().casefold() in text.casefold()]
    title_ok = bool(hit)
    norm = lambda d: tuple(map(int, d.split('/')))
    # 0.18.15: every labelled declaration (Date Range:, From A to B, A From to B) in the header window is collected across shapes and
    # all must be the requested range; unlabelled shapes (A - B, A to B) are used only when no labelled one exists, and the first two
    # dates only when neither exists. date_rule names the first shape found in that order.
    want, date_rule, date_ok = (norm(start), norm(end)), None, False
    for group in (LABELLED, UNLABELLED):
        found = [(rule, a, b) for rule, pat in DATE_RULES if rule in group for a, b in re.findall(pat, text, re.I)]
        if found:
            date_rule, date_ok = found[0][0], all((norm(a), norm(b)) == want for _, a, b in found)
            break
    else:
        found = re.findall(D, text)
        if len(found) >= 2: date_rule, date_ok = 'first_two_dates', (norm(found[0]), norm(found[1])) == want
    ids, check_rule, head_ids = [], None, 0
    for i, s in enumerate(lines):
        m = re.fullmatch(r'Check\s*/\s*EFT\s+Number\s*:\s*(.*)', s, re.I)
        # A blank value takes the next line only when that line is not itself a "Label:" line (the empty report's blank
        # "Check/EFT Number:" is followed by "Check/EFT Amount:").
        nxt = lines[i+1] if i+1 < len(lines) else ''
        if m:
            ids.append(m[1].strip() or ('' if re.match(r'[^:]{1,60}:', nxt) else nxt))
            if i < 40: head_ids += 1
    # 0.18.15: identity is exact. check is the identifier Node parsed from the picker label with the Check/EFT label grammar
    # (billing-export.mjs checkId); every "Check/EFT Number:" value must equal it after trimming, whitespace collapse and case folding.
    # Without a labelled line the identifier must be a header line of its own. No containment, no first-token rule.
    # 0.18.19 (SAPC Check/EFT rule): an identifier of the composite shape <A>/<B> (exactly one '/', both sides non-empty) is also
    # matched by exactly component A or exactly component B (normalized); all labelled values must be the same accepted value.
    # check_match names which one ('whole', 'component_a', 'component_b'). A failed identity reports mismatch_kind and the file value's
    # structure only (file_value_template: letters A, digits 9, ASCII punctuation kept, anything else '?', at most 60 characters).
    # 0.18.20: check may be {"id": <identifier>, "shared": ["a"|"b", ...]}: a component another listed check also has is not
    # identifying, is not accepted, and a file value equal to it is mismatch_kind 'shared_component'.
    cf = lambda s: re.sub(r'\s+', ' ', s or '').strip().casefold()
    shared, bind = set(), False
    if isinstance(check, dict) and check.get('bind') is True:
        bind, check = True, None  # title/date from the bytes plus the bound identity digest; no identifier is supplied
    if isinstance(check, dict):
        shared = {x for x in check.get('shared') or [] if x in ('a', 'b')}
        check = check.get('id') if isinstance(check.get('id'), str) else ''  # a malformed object never verifies
    c = cf(check) if isinstance(check, str) else ''
    comp = re.fullmatch(r'([^/]+)/([^/]+)', c)
    parts = [p.strip() for p in comp.groups()] if comp else []
    components = [('component_a', 'a', parts[0]), ('component_b', 'b', parts[1])] if parts and all(parts) else []
    accepted = [('whole', c)] + [(name, p) for name, k, p in components if k not in shared]
    shared_values = [p for name, k, p in components if k in shared]
    match_of = lambda v: next((name for name, a in accepted if a and v == a), None)
    check_match = None
    # 0.18.22 (Sol R2-4): the own_line fallback (any standalone header line equal to the identifier) is removed. Identity needs the
    # labelled "Check/EFT Number:" field in the header window (first 40 lines; the live files carry it in the header cell), and every
    # labelled value anywhere must be the same accepted value. An absent field is mismatch_kind 'absent_field'.
    if ids and head_ids:
        vals = {cf(s) for s in ids}
        check_rule = 'labelled'
        if c and len(vals) == 1: check_match = match_of(next(iter(vals)))
    else:
        check_rule = 'absent'
    check_ok = check_match is not None
    # 0.18.22 (Sol R2-5): identity_digest binds the labelled value to these exact bytes: sha256 of the file's sha256 and the normalized
    # value, returned whenever every labelled value is the same non-empty value. Backfill re-derives it from the bytes ({"bind": true}).
    vset = {cf(s) for s in ids}
    identity_digest = hashlib.sha256((hashlib.sha256(Path(file).read_bytes()).hexdigest() + '\n' + next(iter(vset))).encode()).hexdigest() if ids and head_ids and len(vset) == 1 and next(iter(vset)) else None
    def template(s):
        t = ''.join('A' if ch.isalpha() else '9' if ch.isdigit() else ch for ch in re.sub(r'\s+', ' ', s or '').strip())
        return ''.join(ch if ch in 'A9 ' or (ch.isascii() and not ch.isalnum() and ch.isprintable() and not ch.isspace()) else '?' for ch in t)[:60]
    def mismatch_kind():
        if not ids or not head_ids: return 'absent_field'
        v = [cf(s) for s in ids]
        if all(not s for s in v): return 'empty_file_value'
        if len(set(v)) > 1: return 'other'
        if v[0] in shared_values: return 'shared_component'
        lens = [len(a) for _, a in accepted if a]
        if parts and len(v[0]) in (len(parts[0]), len(parts[1])): return 'component_mismatch'
        if len(v[0]) not in lens: return 'length_mismatch'
        return 'other'
    identity = {} if check is None or check_ok else {'mismatch_kind': mismatch_kind(), 'file_value_template': template(next((s for s in ids if s.strip()), ''))}
    def meta(cell):
        parts = [p.strip() for p in cell.splitlines() if p.strip()]
        if len(parts) != 4: return None
        kv = [re.fullmatch(r'([^:]+):\s*(.*)', p) for p in parts]
        return [m[2].strip() for m in kv] if all(kv) and [cf(m[1]) for m in kv] == META_KEYS else None
    blocks = [meta(v) for k, v in inv if k == 's']
    marker = [b for b in blocks if b is not None]
    explained = lambda k, v: (k == 's' and (meta(v) is not None or cf(v) in CHECK_HEADERS)) or (k == 'n' and ZERO.fullmatch(v.strip()) is not None)
    # Workstream I (Nov 12 2026): the second live empty layout (blank-padded, EMPTY_LAYOUT_PADDED) is accepted only as the exact
    # ordered cell inventory: the meta block first, then exactly those 24 cells (labels and empty strings), nothing else of any kind.
    padded = accept_padded_empty == '1' and len(inv) == 1 + len(EMPTY_LAYOUT_PADDED) and inv[0][0] == 's' and meta(inv[0][1]) is not None and tuple(inv[1:]) == EMPTY_LAYOUT_PADDED
    empty_report = (check is not None and fmt == 'xlsx' and title_ok and date_ok and len(marker) == 1 and marker[0][1] == '' and marker[0][3] == ''
                    and (marker[0][2] == '' or ZERO.fullmatch(marker[0][2]) is not None) and bool(ids) and all(not s for s in ids)
                    and (all(explained(k, v) for k, v in inv) or padded))
    return {'empty_report': empty_report, 'title_verified': title_ok, 'date_range_verified': date_ok, 'check_identity_verified': check_ok,
            'title_rule': hit[0] if hit else None, 'date_rule': date_rule, 'check_rule': check_rule if check is not None else None,
            'check_match': check_match if check is not None else None, **identity,
            **({'identity_digest': identity_digest} if identity_digest and (bind or check_ok) else {}),
            'verified': title_ok and date_ok and (check_ok if check is not None else bool(identity_digest) if bind else True)}


if __name__ == '__main__':
    try: print(json.dumps(verify(*sys.argv[1:], check=json.loads(sys.stdin.read() or 'null'))))
    except Exception: print(json.dumps({'verified': False, 'unsupported_or_invalid': True}))
