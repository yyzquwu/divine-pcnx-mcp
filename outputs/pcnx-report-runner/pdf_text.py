import io,json,os,re,sys
from bisect import bisect_right
from functools import lru_cache
from pathlib import Path
from struct import iter_unpack,pack,unpack_from,error as StructError
from zlib import decompressobj,error as ZlibError
src = sys.argv[1]
check = '--inspect' in sys.argv[2:]
if check:
 limit = 20 * 1024 * 1024
 with (sys.stdin.buffer if src == '-' else open(src, 'rb')) as pdf:
  data = pdf.read(limit + 1)
 if len(data) > limit: raise ValueError('Printout exceeds the PDF size limit')
else:
 data = sys.stdin.buffer.read() if src == '-' else None


paint = {b'S', b's', b'f', b'F', b'f*', b'B', b'B*', b'b', b'b*', b'sh'}
show = {b'Tj', b'TJ', b"'", b'"'}
helvetica = (278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,
             1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,
             333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584)
advances = {'Helvetica': helvetica,
 'Helvetica-Bold': (278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,
                    975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,
                    333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584),
 'Times-Roman': (250,333,408,500,500,833,778,180,333,333,500,564,250,333,250,278,500,500,500,500,500,500,500,500,500,500,278,278,564,564,564,444,
                 921,722,667,667,722,611,556,722,722,333,389,722,611,889,722,722,556,722,667,556,611,722,722,944,722,722,611,333,278,333,469,500,
                 333,444,500,444,500,444,333,500,500,278,278,500,278,778,500,500,500,500,333,389,278,500,500,722,500,500,444,480,200,480,541)}
courier = (600,)*95
advances.update({'Helvetica-Oblique': helvetica, 'Helvetica-BoldOblique': advances['Helvetica-Bold'],
 'Courier': courier, 'Courier-Bold': courier, 'Courier-Oblique': courier, 'Courier-BoldOblique': courier,
 'Times-Bold': (250,333,555,500,500,1000,833,278,333,333,500,570,250,333,250,278,500,500,500,500,500,500,500,500,500,500,333,333,570,570,570,500,
                930,722,667,722,722,667,611,778,778,389,500,778,667,944,722,778,611,778,722,556,667,722,722,1000,722,722,667,333,278,333,581,500,
                333,500,556,444,556,444,333,500,556,278,333,556,278,833,556,500,556,556,444,389,333,556,500,722,500,500,444,394,220,394,520),
 'Times-Italic': (250,333,420,500,500,833,778,214,333,333,500,675,250,333,250,278,500,500,500,500,500,500,500,500,500,500,333,333,675,675,675,500,
                  920,611,611,667,722,611,611,722,722,333,444,667,556,833,667,722,611,722,611,500,556,722,611,833,611,556,556,389,278,389,422,500,
                  333,500,500,444,500,444,278,500,500,278,278,444,278,722,500,500,500,500,389,389,278,500,444,667,444,444,389,400,275,400,541),
 'Times-BoldItalic': (250,389,555,500,500,833,778,278,333,333,500,570,250,333,250,278,500,500,500,500,500,500,500,500,500,500,333,333,570,570,570,500,
                      832,667,667,667,722,667,667,722,778,389,500,667,611,889,722,722,611,722,667,556,611,722,667,889,667,611,611,333,278,333,570,500,
                      333,500,500,444,500,444,333,500,556,278,278,500,278,778,556,500,500,500,389,389,278,556,444,667,500,444,389,348,220,348,570)})
# StandardEncoding uses typographic quotes at the two ASCII quote positions.
standard_advances = {face: w[:7]+(q,)+w[8:64]+(q,)+w[65:] for face,w in advances.items()
                     if (q := 222 if face in ('Helvetica','Helvetica-Oblique') else
                         278 if face.startswith('Helvetica') else 333 if face.startswith('Times') else None)}
font_keys = {'BaseFont', 'Encoding', 'Name', 'Subtype', 'Type'}
link_keys = {'A', 'Border', 'BS', 'Contents', 'Dest', 'F', 'H', 'M', 'NM', 'P', 'QuadPoints', 'Rect', 'StructParent', 'Subtype', 'Type'}
link_actions = {'URI': {'S', 'Type', 'URI'}, 'GoTo': {'D', 'S', 'Type'}}
state_keys = {'BM', 'CA', 'SMask', 'Type', 'ca'}
escape = rb'\\([()\\]|[0-3][0-7]{2})'
literal = rb'\((?:[^()\\]|'+escape+rb')*\)|<[0-9A-Fa-f ]*>'
space = rb'[\x00\t\n\f\r ]'
number = rb'[+-]?(?:\d{1,8}(?:\.\d{0,8})?|\.\d{1,8})'
operand = re.compile(number)
dash_pair = number+space+rb'+'+number
dash_pattern = dash_pair+rb'(?:'+space+rb'+'+dash_pair+rb')?'
token = re.compile(space+rb'+|%[^\r\n]*|\['+space+rb'*(?:'+literal+rb'|'+dash_pattern+rb')?'+space+rb'*\]|'+literal+rb'|/\w+(?:\+[0-9]{1,2})?|[+\-.0-9]+|[A-Za-z][A-Za-z*]*')


def contains(a, b):
 return a[0] <= b[0] and a[1] <= b[1] and a[2] >= b[2] and a[3] >= b[3]


def touches(a, b):
 return max(a[0], b[0]) <= min(a[2], b[2]) and max(a[1], b[1]) <= min(a[3], b[3])


def literal_byte(match):
 value = match[1]
 return bytes([int(value,8)]) if len(value) == 3 else value


def grid_lines(marks, rows):
 # Require a closed lattice. A table with only outer vertical rules needs
 # text in every row. Wider grids can have one blank cell below the header.
 # A vertical stroke or an incomplete network cannot qualify on its own.
 lines = {i:r for i,k,r,_ in marks if k in ('line','vertical')}
 pending, accepted = set(lines), set()
 for seed in (i for i,k,_,_ in marks if k == 'vertical'):
  if seed in accepted: continue
  pending.remove(seed)
  component = [seed]
  for i in component:
   neighbors = {j for j in pending if touches(lines[i],lines[j])}
   component.extend(neighbors)
   pending.difference_update(neighbors)
  if len(component) == 1: continue  # A detached stroke needs separate margin proof.
  actual = {lines[i] for i in component}
  xs = sorted({x for x,_,r,_ in actual if x == r})
  ys = sorted({y for _,y,_,t in actual if y == t})
  if len(xs) < 2 or len(ys) < 2 or any(b-a < 12 for axis in (xs,ys) for a,b in zip(axis,axis[1:])): return None
  if len(component) != len(actual):
   # A writer may repaint the same separator when styling the header.
   header = (xs[0],ys[-2],xs[-1],ys[-2])
   if len(ys)<3 or len(component)!=len(actual)+1 or sum(lines[i]==header for i in component)!=2: return None
  expected = {(x,ys[0],x,ys[-1]) for x in xs} | {(xs[0],y,xs[-1],y) for y in ys}
  if len(xs)==len(ys)==2 and actual==expected:
   bands = {}
   frame = (xs[0],ys[0],xs[-1],ys[-1])
   for _,left,base,box in rows:
    if not touches(frame,box): continue
    if not contains(frame,box): return None
    bands.setdefault(base,{}).setdefault(left,[]).append(box)
   if len(bands)<3 or len({len(cells) for cells in bands.values()})!=1 or not ruled_cells(
       [bands[y] for y in sorted(bands,reverse=True)],xs[0],xs[-1]): return None
   accepted.update(component)
   continue
  if len(ys)<3: return None
  if len(xs)>2 and len(ys)>3:
   # A spanned title retains the outer frame. Only the inner vertical
   # rules end immediately beneath its single populated cell.
   roof = {(x,ys[0],x,ys[-1]) for x in xs[1:-1]}
   if actual==(expected-roof)|{(x,ys[0],x,ys[-2]) for x in xs[1:-1]}:
    span = (xs[0],ys[-2],xs[-1],ys[-1])
    title = [(x,b) for _,x,_,b in rows if touches(span,b)]
    if len(title)!=1 or not 0<=title[0][0]-xs[0]<=12 or not contains(span,title[0][1]): return None
    expected = actual
    ys = ys[:-1]
  cells = (len(xs)-1)*(len(ys)-1)
  if actual != expected or cells > len(rows)+1: return None
  occupied = set()
  for _,left,base,box in rows:
   col, row = bisect_right(xs,left)-1, bisect_right(ys,base)-1
   if 0 <= col < len(xs)-1 and 0 <= row < len(ys)-1 and contains((xs[col],ys[row],xs[col+1],ys[row+1]),box):
    occupied.add((col,row))
  if len(occupied) != cells and (len(xs) < 3 or len(ys) < 4 or len(occupied) != cells-1 or
                               any((col,len(ys)-2) not in occupied for col in range(len(xs)-1))): return None
  accepted.update(component)
 return accepted


def margin_rule(kind, rect, body, bounds):
 x,y,r,t = rect
 left,bottom,right,top = body
 if kind == 'vertical':
  return y <= bottom and t >= top and (0 < left-x <= 36 or 0 < x-right <= 36)
 if kind == 'line':
  return y < bottom and y-bounds[1] <= min(72,(bounds[3]-bounds[1])/6) and x <= left+6 and r >= right
 return False


def ruled_cells(bands, left, right):
 if len(bands) < 2: return False
 origins = sorted(bands[0])
 if not 2 <= len(origins) <= 12 or not 0 <= origins[0]-left <= 12: return False
 right_aligned = all(len(cells)==len(origins) and len(cells[max(cells)])==1 for cells in bands)
 if right_aligned:
  right_edges = [cells[max(cells)][0][2] for cells in bands]
  right_aligned = max(right_edges)-min(right_edges)<=.02 and 0<right-max(right_edges)<=12
 edges = dict(zip(origins,origins[1:]+[right]))
 blanks, full = [],0
 for i,cells in enumerate(bands):
  if right_aligned:
   keys = sorted(cells)
   if keys[:-1]!=origins[:-1] or keys[-1]<origins[-1]: return False
   cells = dict(zip(origins,(cells[x] for x in keys)))
  if cells.keys()-edges.keys() or origins[0] not in cells: return False
  blanks.extend((i,x) for x in edges.keys()-cells.keys())
  full += i > 0 and len(cells) == len(origins)
  prior_right = left
  for x,boxes in sorted(cells.items()):
   boxes.sort(key=lambda box:box[1])
   if (len(boxes) > 2 or any(b[0] <= prior_right or b[2] >= edges[x] for b in boxes)
       or len(boxes)==2 and (i==0 or boxes[0][3] >= boxes[1][1])): return False
   prior_right = max(box[2] for box in boxes)
 return bool(full) and (len(blanks)<=1 or len(blanks)==2 and full>=2
                        and blanks[0][0]!=blanks[1][0] and blanks[0][1]==blanks[1][1])


def ruled_rows(marks, rows, dashed):
 # Match each solid rule to populated bands with common column origins.
 # Short empty gaps separate tables. A single full-height edge is optional.
 groups, verticals = {},[]
 for seq,kind,(x,y,r,t),_ in marks:
  if kind == 'vertical': verticals.append((seq,x,y,t))
  elif kind == 'line' and seq not in dashed: groups.setdefault((x,r),[]).append((y,seq))
 candidates = [(span,rules) for span,rules in groups.items() if 3 <= len(rules) <= 40]
 if len(candidates) > 4: return set()
 proved = set()
 for (x,r),rules in candidates:
  # Writer styles can paint the same edge more than once. Count it once for
  # topology and keep every stroke in the clearance check.
  ys = sorted({y for y,_ in rules},reverse=True)
  if len(ys) < 3 or any(sum(y==a for y,_ in rules)>2 for a in ys): continue
  bands,tables = [],[]
  start = ys[0]
  for top,bottom in zip(ys,ys[1:]):
   band = (x,bottom,r,top)
   cells = {}
   for _,left,_,box in rows:
    if touches(band,box): cells.setdefault(left,[]).append(box)
   if not cells and 6 <= top-bottom < 12 and bands:
    tables.append((top,start,bands))
    start,bands = bottom,[]
    continue
   if not 12 <= top-bottom <= 48 or not cells or any(not contains(band,b) for v in cells.values() for b in v): break
   bands.append(cells)
  else:
   tables.append((ys[-1],start,bands))
   edges = set()
   if len(tables) > 4: continue
   for bottom,top,bands in tables:
    if not ruled_cells(bands,x,r): break
    crossing = [(seq,l,b,t) for seq,l,b,t in verticals if x <= l <= r and max(b,bottom) <= min(t,top)]
    if len({l for _,l,_,_ in crossing}) != len(crossing) or any(l not in (x,r) or (b,t)!=(bottom,top) for _,l,b,t in crossing): break
    edges.update(seq for seq,_,_,_ in crossing)
   else:
    proved.update(seq for _,seq in rules)
    proved.update(edges)
 return proved


def ruled_columns(marks, rows):
 # Column-only tables need an occupied cell on each side of every rule
 # at every baseline. Do not claim lines from a mixed or incomplete grid.
 if any(kind != 'vertical' for _,kind,_,_ in marks) or not 2 <= len(marks) <= 11: return set()
 seqs,rects = zip(*((seq,rect) for seq,_,rect,_ in marks))
 xs = sorted({x for x,_,_,_ in rects})
 spans = {(y,t) for _,y,_,t in rects}
 if len(xs)!=len(marks) or len(spans)!=1: return set()
 (bottom,top), = spans
 bands = {}
 for _,left,base,box in rows:
  if box[3] < bottom or box[1] > top: continue
  if not bottom < box[1] < box[3] < top: return set()
  col = bisect_right(xs,left)
  cells = bands.setdefault(base,{})
  if col in cells or (col>0 and box[0]<=xs[col-1]) or (col<len(xs) and box[2]>=xs[col]): return set()
  cells[col] = left
 if len(bands)<2 or any(len(cells)!=len(xs)+1 for cells in bands.values()): return set()
 first = next(iter(bands.values()))
 return set(seqs) if all(cells==first for cells in bands.values()) else set()


def ruled_form(marks, rows, dashed):
 # Form rules are one-to-one with the visible text lines in a single column.
 if dashed or len(marks)!=len(rows) or not 2<=len(rows)<=8 or any(k!='line' for _,k,_,_ in marks): return set()
 spans = {(x,r,half) for _,_,(x,_,r,_),half in marks}
 if len(spans)!=1 or len({base for _,_,base,_ in rows})!=len(rows): return set()
 rules = sorted((y,seq) for seq,_,(_,y,_,_),_ in marks)
 anchors = sorted((base,left,box) for _,left,base,box in rows)
 x,r,_ = next(iter(spans))
 return {seq for _,seq in rules} if all(2<=base-y<=6 and x<=left<=x+6 and r>=box[2]
                                      for (y,_),(base,left,box) in zip(rules,anchors)) else set()


def truetype(data):
 if not data.startswith(b'\0\1\0\0') or len(data) > 4*1024*1024: raise ValueError()
 count, = unpack_from('>H',data,4)
 if not 1 <= count <= 64: raise ValueError()
 tables = {}
 for name,_,offset,length in iter_unpack('>4sIII',data[12:12+count*16]):
  if name in tables or offset < 12+count*16 or offset+length > len(data): raise ValueError()
  tables[name] = data[offset:offset+length]
 head,hhea,hmtx,glyf = (tables[k] for k in (b'head',b'hhea',b'hmtx',b'glyf'))
 units, = unpack_from('>H',head,18)
 fmt, = unpack_from('>h',head,50)
 n, = unpack_from('>H',tables[b'maxp'],4)
 metrics, = unpack_from('>H',hhea,34)
 if fmt not in (0,1) or not 16 <= units <= 16384 or not 1 <= metrics <= n <= 16384: raise ValueError()
 offsets = [x*(1 if fmt else 2) for x, in iter_unpack('>I' if fmt else '>H',tables[b'loca'])]
 if len(offsets) != n+1 or offsets[-1] > len(glyf) or offsets != sorted(offsets): raise ValueError()
 glyphs = [glyf[a:b] for a,b in zip(offsets,offsets[1:])]
 widths = list(iter_unpack('>Hh',hmtx[:metrics*4]))
 widths.extend((widths[-1][0],lsb) for lsb, in iter_unpack('>h',hmtx[metrics*4:]))
 if len(widths) != n: raise ValueError()
 return tables,units,glyphs,widths


reportlab_marks = {0x2013,0x2018,0x2019,0x201C,0x201D,0x2022}


@lru_cache(maxsize=8)
def system_font(filename):
 if sys.platform != 'win32': raise ValueError()
 with (Path(os.environ.get('SystemRoot',r'C:\Windows'))/'Fonts'/filename).open('rb') as font:
  reference = truetype(font.read(4*1024*1024+1))
 cmap = reference[0][b'cmap']
 count, = unpack_from('>H',cmap,2)
 offsets = [o for platform,enc,o in iter_unpack('>HHI',cmap[4:4+count*8]) if (platform,enc) == (3,1)]
 if len(offsets) != 1: raise ValueError()
 fmt,length,_,twice = unpack_from('>4H',cmap,offsets[0]); seg = twice//2
 cm = cmap[offsets[0]:offsets[0]+length]
 if fmt != 4 or not 1 <= seg <= 4096: raise ValueError()
 ends = unpack_from('>'+str(seg)+'H',cm,14)
 starts = unpack_from('>'+str(seg)+'H',cm,16+2*seg)
 deltas = unpack_from('>'+str(seg)+'h',cm,16+4*seg)
 result = {}
 for char in (*range(32,127),*range(192,256),*reportlab_marks):
  i = bisect_right(ends,char-1)
  if i >= seg or char < starts[i]: continue
  base = 16+6*seg+2*i
  off, = unpack_from('>H',cm,base)
  glyph = unpack_from('>H',cm,base+off+2*(char-starts[i]))[0] if off else char
  if glyph: result[char] = (glyph+deltas[i]) & 65535
 return reference,result


def bounded_font_stream(data, flt, length):
 limit = 128*1024
 if len(data) > limit or length is not None and not 0 < length <= limit: raise ValueError()
 if flt is not None:
  if flt not in ('/FlateDecode',['/FlateDecode']): raise ValueError()
  z = decompressobj()
  data = z.decompress(data,limit+1)
  if len(data) > limit or not z.eof or z.unused_data: raise ValueError()
 if length is not None and len(data) != length: raise ValueError()
 return data


reportlab_faces = {'ArialMT':('arial.ttf',4), 'Arial-BoldMT':('arialbd.ttf',262148),
                   'TimesNewRomanPSMT':('times.ttf',4), 'Calibri':('calibri.ttf',4),
                   'SegoeUI':('segoeui.ttf',4), 'Verdana':('verdana.ttf',4),
                    'Tahoma':('tahoma.ttf',4), 'CourierNewPSMT':('cour.ttf',5),
                    'Georgia':('georgia.ttf',4), 'Arial-ItalicMT':('ariali.ttf',68),
                    'Calibri-Bold':('calibrib.ttf',262148), 'TimesNewRomanPS-BoldMT':('timesbd.ttf',262148),
                    'TrebuchetMS':('trebuc.ttf',4), 'Consolas':('consola.ttf',5),
                    'ArialNarrow':('ARIALN.TTF',4), 'SegoeUI-Semibold':('seguisb.ttf',262148),
                    'MicrosoftSansSerif':('micross.ttf',4), 'LucidaSans':('lsans.ttf',4),
                    'Verdana-Bold':('verdanab.ttf',262148)}


def reportlab_unicode(data, name):
 # ReportLab uses 128 one-byte entries. It can assign accents to control
 # codes, whose meaning must be checked against the embedded outline.
 if not isinstance(data,bytes) or len(data) > 8192: raise ValueError()
 header = [b'/CIDInit /ProcSet findresource begin',b'12 dict begin',b'begincmap',b'/CIDSystemInfo',
           b'<< /Registry ('+name+b')',b'/Ordering ('+name+b')',b'/Supplement 0',b'>> def',
           b'/CMapName /'+name+b' def',b'/CMapType 2 def',b'1 begincodespacerange',
           b'<00> <7F>',b'endcodespacerange',b'128 beginbfchar']
 lines = data.splitlines()
 if (len(lines)!=len(header)+133 or lines[:len(header)]!=header or
     lines[-5:]!=[b'endbfchar',b'endcmap',b'CMapName currentdict /CMap defineresource pop',b'end',b'end']): raise ValueError()
 result = {}
 for code,line in enumerate(lines[len(header):-5]):
  match = re.fullmatch(rb'<([0-9A-F]{2})> <([0-9A-F]{4})>',line)
  if not match or int(match[1],16)!=code: raise ValueError()
  char = int(match[2],16)
  if code >= 32:
   if code != char: raise ValueError()
   if code < 127: result[code] = char
  elif char:
   if char not in reportlab_marks and (not 192 <= char <= 255 or char in (215,247)): raise ValueError()
   result[code] = char
 if len(set(result.values())) != len(result): raise ValueError()
 return result


def component_offsets(glyph):
 if not glyph or unpack_from('>h',glyph)[0] >= 0: return
 offset = 10
 for _ in range(32):
  flags,_ = unpack_from('>HH',glyph,offset)
  yield offset+2
  offset += 4+(4 if flags&1 else 2)+(2 if flags&8 else 4 if flags&64 else 8 if flags&128 else 0)
  if not flags&32: return
 raise ValueError()


def subset_geometry(subset, reference, code_map, gids, pdf_widths):
 tabs,units,glyphs,metrics = subset
 ref,ru,known,km = reference
 count = len(glyphs)
 if not 96 <= count <= 160: raise ValueError()
 exact = {b'OS/2',b'cvt ',b'fpgm',b'name',b'post',b'prep'}
 if (set(tabs) != exact|{b'cmap',b'glyf',b'head',b'hhea',b'hmtx',b'loca',b'maxp'}
     or any(tabs[k]!=ref[k] for k in exact) or units != ru
     or tabs[b'head'] != ref[b'head'][:8]+tabs[b'head'][8:12]+ref[b'head'][12:50]+b'\0\0'+ref[b'head'][52:]
     or len(tabs[b'hhea']) != 36 or tabs[b'hhea'][:34] != ref[b'hhea'][:34]
     or tabs[b'maxp'] != ref[b'maxp'][:4]+pack('>H',count)+ref[b'maxp'][6:]):
  raise ValueError()
 cmap = tabs[b'cmap']
 if len(cmap) != 278 or cmap[:22] != pack('>4HI5H',0,1,1,0,12,6,266,0,0,128): raise ValueError()
 mapping = unpack_from('>128H',cmap,22)
 if any(gid >= count for gid in mapping): raise ValueError()
 verified = {}

 def prove(gid, original, depth=0):
  if depth > 8 or metrics[gid] != km[original]: raise ValueError()
  if gid in verified:
   if verified[gid] != original: raise ValueError()
   return
  source,embedded = known[original],glyphs[gid]
  expected = bytearray(source)
  for offset in component_offsets(source):
   new, = unpack_from('>H',embedded,offset)
   old, = unpack_from('>H',source,offset)
   prove(new,old,depth+1)
   expected[offset:offset+2] = pack('>H',new)
  if embedded != expected+b'\0'*((-len(expected))%4): raise ValueError()
  verified[gid] = original

 prove(0,0)
 result = {}
 for code,char in code_map.items():
  original,gid = gids[char],mapping[code]
  if not gid: raise ValueError()
  prove(gid,original)
  w,lsb = metrics[gid]
  width = pdf_widths[code]
  if not .1 <= width <= 1500 or abs(width-w*1000/units) > .002: raise ValueError()
  glyph = known[original]
  box = None
  if glyph and not (char==32 and glyph[:12]==b'\0\1'+b'\0'*10):
   contours,x0,y0,x1,y1 = unpack_from('>5h',glyph)
   if not contours or x0>=x1 or y0>=y1: raise ValueError()
   box = tuple(v/units for v in (min(x0,lsb),y0,x1+max(0,lsb-x0),y1))
  elif char != 32: raise ValueError()
  result[code] = (width/1000,box)
 return result


def reportlab_face(name, read_font):
 try:
  font = read_font(name.decode())
  if (set(font) != {'/Type','/Subtype','/BaseFont','/Name','/FirstChar','/LastChar','/Widths','/FontDescriptor','/ToUnicode'}
      or font['/Type'] != '/Font' or font['/Subtype'] != '/TrueType' or font['/Name'] != name.decode()
      or (font['/FirstChar'],font['/LastChar']) != (0,127) or len(font['/Widths']) != 128): return {}
  match = re.fullmatch(r'/[A-Z]{6}\+([A-Za-z-]+)',font['/BaseFont'])
  if not match or match[1] not in reportlab_faces: return {}
  filename,flags = reportlab_faces[match[1]]
  desc = font['/FontDescriptor']
  if (set(desc) != {'/Type','/FontName','/Flags','/ItalicAngle','/Ascent','/Descent','/CapHeight','/StemV','/MissingWidth','/FontBBox','/FontFile2'}
      or desc['/Type'] != '/FontDescriptor' or desc['/FontName'] != font['/BaseFont']
      or desc['/Flags'] != flags): return {}
  code_map = reportlab_unicode(font['/ToUnicode'],font['/BaseFont'][1:].encode())
  ref,gids = system_font(filename)
  if desc['/ItalicAngle'] != unpack_from('>i',ref[0][b'post'],4)[0]/65536: return {}
  box = desc['/FontBBox']
  bbox = unpack_from('>4h',ref[0][b'head'],36)
  if not isinstance(box,list) or len(box) != 4 or any(abs(v-u*1000/ref[1]) > .002 for v,u in zip(box,bbox)): return {}
  glyphs = subset_geometry(truetype(desc['/FontFile2']),ref,code_map,gids,font['/Widths'])
  return {name:(glyphs,False)}
 except (AttributeError,IndexError,KeyError,OverflowError,OSError,RuntimeError,StructError,TypeError,ValueError,ZlibError): return {}


def reportlab_font(raw, read_font):
 # Verify each visible font resource, including mixed heading and body faces.
 if len(raw) > 1024*1024 or b'+0' not in raw: return {}
 names = set(re.findall(rb'/F[0-9]{1,3}\+0(?=\s+[0-9.]+\s+Tf\b)',raw))
 if len(names)>4: return {}
 return {k:v for name in names for k,v in reportlab_face(name,read_font).items()}


def unicode_map(data):
 # A Chrome writer's ASCII Identity-H ToUnicode map, without external CMaps.
 if len(data) > 8192: raise ValueError()
 lines = [s.strip() for s in data.splitlines() if s.strip()]
 header = [b'/CIDInit /ProcSet findresource begin',b'12 dict begin',b'begincmap',b'/CIDSystemInfo',
           b'<<  /Registry (Adobe)',b'/Ordering (UCS)',b'/Supplement 0',b'>> def',
           b'/CMapName /Adobe-Identity-UCS def',b'/CMapType 2 def',b'1 begincodespacerange',
           b'<0000> <FFFF>',b'endcodespacerange']
 if lines[:len(header)] != header or lines[-4:] != [b'endcmap',b'CMapName currentdict /CMap defineresource pop',b'end',b'end']: raise ValueError()
 i,stop,result = len(header),len(lines)-4,{}
 while i < stop:
  match = re.fullmatch(rb'([1-9][0-9]?) beginbf(char|range)',lines[i])
  if not match: raise ValueError()
  count,kind = int(match[1]),match[2]
  if i+count+1 >= stop or lines[i+count+1] != b'endbf'+kind: raise ValueError()
  for line in lines[i+1:i+count+1]:
   pattern = rb'<([0-9A-F]{4})>\s+<([0-9A-F]{4})>'
   record = re.fullmatch(pattern+(rb'\s+<([0-9A-F]{4})>' if kind == b'range' else b''),line)
   if not record: raise ValueError()
   a,*rest = (int(v,16) for v in record.groups())
   b,u = (a,rest[0]) if kind == b'char' else rest
   if b < a or not 32 <= u <= u+b-a <= 126: raise ValueError()
   for glyph in range(a,b+1):
    if glyph in result: raise ValueError()
    result[glyph] = u+glyph-a
  i += count+2
 return result


def arial_glyphs(data, cmap, widths, default, filename):
 try:
  tables,units,glyphs,metrics = truetype(data)
  (ref,ru,rg,rm),ascii_gids = system_font(filename)
  allowed = {b'OS/2',b'VDMX',b'cmap',b'cvt ',b'fpgm',b'gasp',b'glyf',b'hdmx',b'head',b'hhea',b'hmtx',b'loca',b'maxp',b'name',b'post',b'prep'}
  if (not set(tables) <= allowed or units != ru or tables[b'head'][16:20] != ref[b'head'][16:20]
      or any(tables.get(k) != ref.get(k) for k in (b'VDMX',b'cvt ',b'fpgm',b'gasp',b'post',b'prep'))): return None
  result = {}
  for g,u in unicode_map(cmap).items():
   if ascii_gids[u] != g or glyphs[g] != rg[g] or metrics[g] != rm[g]: return None
   advance,lsb = metrics[g]
   w = widths.get(g,default)
   if abs(w-advance*1000/units) > .002: return None
   if glyphs[g]:
    contours,x0,y0,x1,y1 = unpack_from('>5h',glyphs[g])
    if contours <= 0 or x0 >= x1 or y0 >= y1: return None
    overshift = lsb-x0
    box = (min(x0,lsb)/units,y0/units,(x1+max(0,overshift))/units,y1/units)
   elif u == 32: box = None
   else: return None
   result[g] = (chr(u),w/1000,box,(rg[g],units,overshift) if box else None)
  return result
 except (IndexError,KeyError,OSError,StructError,ValueError): return None


def cid_widths(tokens):
 # Accept only the two PDF /W forms, with bounded CIDs and unique entries.
 result,i = {},0
 while i < len(tokens):
  a,j = tokens[i:i+2]; i += 2
  if not isinstance(a,int) or not 0 <= a < 65536: raise ValueError()
  if isinstance(j,list): ws = j
  else:
   if not isinstance(j,int) or not 0 <= j-a <= 512 or i == len(tokens): raise ValueError()
   ws = [tokens[i]]*(j-a+1); i += 1
  for g,w in enumerate(ws,a):
   if g in result or g >= 65536 or not isinstance(w,(int,float)) or not 0 <= w <= 2000: raise ValueError()
   result[g] = w
  if len(result) > 1024: raise ValueError()
 return result


@lru_cache(maxsize=128)
def glyph_segments(glyph):
 # Decode simple TrueType contours only after byte comparison with Arial.
 count, = unpack_from('>h',glyph,0)
 ends = unpack_from('>'+str(count)+'H',glyph,10)
 n = ends[-1]+1
 if n > 512 or any(b <= a for a,b in zip(ends,ends[1:])): raise ValueError()
 i = 10+count*2
 size, = unpack_from('>H',glyph,i); i += 2+size
 flags = []
 while len(flags) < n:
  flag = glyph[i]; i += 1
  repeat = glyph[i]+1 if flag & 8 else 1; i += bool(flag & 8)
  flags.extend([flag]*repeat)
 if len(flags) != n: raise ValueError()
 coords = []
 for short,same in ((2,16),(4,32)):
  axis,pos = [],0
  for flag in flags:
   if flag & short:
    pos += glyph[i] if flag & same else -glyph[i]; i += 1
   elif not flag & same:
    pos += unpack_from('>h',glyph,i)[0]; i += 2
   axis.append(pos)
  coords.append(axis)
 result,start = [],0
 for end in ends:
  points = list(zip(coords[0][start:end+1],coords[1][start:end+1],flags[start:end+1])); start = end+1
  outline = []
  for a,b in zip(points,points[1:]+points[:1]):
   outline.append(a)
   if not a[2]&1 and not b[2]&1: outline.append(((a[0]+b[0])/2,(a[1]+b[1])/2,1))
  first = next(i for i,p in enumerate(outline) if p[2]&1)
  outline = outline[first:]+outline[:first+1]
  a,i = outline[0][:2],1
  while i < len(outline):
   b,on = outline[i][:2],outline[i][2]&1
   c = b if on else outline[i+1][:2]
   result.append((a,b,c)); a = c; i += 1 if on else 2
 return result


def stroke_hits_ink(stroke, ink):
 r,(glyph,_,shift),x,y,scale = ink
 if not touches(stroke,r): return False
 lo,hi = (stroke[1]-y-.02)/scale,(stroke[3]-y+.02)/scale
 def hull(a,b,c,depth):
  low,high = min(a[1],b[1],c[1]),max(a[1],b[1],c[1])
  if high < lo or low > hi: return
  if depth == 0 or lo <= low <= high <= hi:
   yield a[0]; yield b[0]; yield c[0]; return
  p = ((a[0]+b[0])/2,(a[1]+b[1])/2); q = ((b[0]+c[0])/2,(b[1]+c[1])/2)
  mid = ((p[0]+q[0])/2,(p[1]+q[1])/2)
  yield from hull(a,p,mid,depth-1); yield from hull(mid,q,c,depth-1)
 # Near the underline, bound the actual contour band rather than the entire
 # parenthesis or descender. A quadratic stays inside its control-point hull.
 xs = [v for a,b,c in glyph_segments(glyph) for v in hull(a,b,c,8)]
 return bool(xs) and x+(min(xs)+min(0,shift))*scale-.02 <= stroke[2] and x+(max(xs)+max(0,shift))*scale+.02 >= stroke[0]


def chrome_font(a):
 if (set(a) != {'/Type','/Subtype','/BaseFont','/Encoding','/DescendantFonts','/ToUnicode'} or a['/Type'] != '/Font'
     or a['/Subtype'] != '/Type0' or a['/Encoding'] != '/Identity-H' or len(a['/DescendantFonts']) != 1): return None
 match = re.fullmatch(r'/[A-Z]{6}\+(ArialMT|Arial-BoldMT)',a['/BaseFont'])
 if not match: return None
 cid = a['/DescendantFonts'][0]
 if (set(cid) != {'/Type','/Subtype','/FontDescriptor','/BaseFont','/CIDToGIDMap','/CIDSystemInfo','/W','/DW'}
     or cid['/Type'] != '/Font' or cid['/Subtype'] != '/CIDFontType2' or cid['/BaseFont'] != a['/BaseFont']
     or cid['/CIDToGIDMap'] != '/Identity' or cid['/CIDSystemInfo'] != {'/Registry':'Adobe','/Ordering':'Identity','/Supplement':0}): return None
 desc = cid['/FontDescriptor']
 if (set(desc) != {'/Type','/FontName','/Flags','/Ascent','/Descent','/StemV','/CapHeight','/ItalicAngle','/FontBBox','/FontFile2'}
     or desc['/Type'] != '/FontDescriptor' or desc['/FontName'] != a['/BaseFont'] or desc['/Flags'] != 4 or desc['/ItalicAngle'] != 0): return None
 metrics = [desc[k] for k in ('/Ascent','/Descent','/StemV','/CapHeight')]
 if (not isinstance(desc['/FontBBox'],list) or len(desc['/FontBBox']) != 4 or
     any(not isinstance(v,(int,float)) or not -4096 <= v <= 4096 for v in metrics+desc['/FontBBox'])): return None
 if not isinstance(desc['/FontFile2'],bytes) or not isinstance(a['/ToUnicode'],bytes): return None
 if not isinstance(cid['/DW'],(int,float)) or not 0 <= cid['/DW'] <= 2000: return None
 return arial_glyphs(desc['/FontFile2'],a['/ToUnicode'],cid_widths(cid['/W']),cid['/DW'],reportlab_faces[match[1]][0])


def chrome_proof(raw,bounds,text,read_resources):
 if len(raw) > 128*1024 or b' W' not in raw and b'\nW' not in raw: return False
 try:
  fonts,states = read_resources()
  if not 1 <= len(fonts) <= 2: return False
  proved = {name.encode():chrome_font(font) for name,font in fonts.items()}
  valid = {k.encode() for k,v in states.items() if set(v) <= {'/Type','/CA','/ca','/BM','/SMask'} and
           v.get('/CA',1) == 1 and v.get('/ca',1) == 1 and v.get('/BM','/Normal') == '/Normal' and v.get('/SMask','/None') == '/None'}
  return all(proved.values()) and chrome_decoration(raw,bounds,text,proved,valid)
 except (AttributeError,IndexError,KeyError,OverflowError,RuntimeError,StopIteration,StructError,TypeError,ValueError): return False


def chrome_underlines(marks, rows, ink):
 used = set()
 for (x,y,r,t),holes,gray,before,points in marks:
  if gray > .25 or points or not .1 <= t-y <= 2 or r-x < 36: return False
  matches = [i for i,(left,baseline,right,_,_) in enumerate(rows)
             if i>=before and abs(x-left)<=.6 and abs(r-right)<=.6 and 0<baseline-t<=4]
  if len(matches)!=1 or matches[0] in used: return False
  used.add(matches[0])
  strips = [(x,r)]
  for h in holes:
   cut = (max(x,h[0]),y,min(r,h[2]),t)
   if cut[0]>=cut[2] or h[1]>y or h[3]<t or not any(stroke_hits_ink(cut,glyph) for glyph in ink): return False
   strips = [part for a,b in strips for part in ((a,min(b,h[0])),(max(a,h[2]),b)) if part[0]<part[1]]
  if not strips or any(stroke_hits_ink((a,y,b,t),glyph) for a,b in strips for glyph in ink): return False
 return True


def chrome_bands(marks, rows):
 occupied = set()
 # Descenders may extend below the pale band onto the white page.
 for rect,holes,gray,before,points in marks:
  x,y,r,t = rect
  if holes or before or points or gray<.85 or not 4<=t-y<=24: return False
  hit = [i for i,row in enumerate(rows) if touches(rect,row[4])]
  if len(hit)!=1 or hit[0] in occupied: return False
  left,baseline,_,_,box = rows[hit[0]]
  if not (abs(x-left)<=.6 and y<baseline<t and x<=box[0] and r>=box[2] and t>=box[3]): return False
  occupied.add(hit[0])
 return 0 in occupied and (len(marks)==1 or not touches(marks[0][0],marks[1][0]))


def chrome_title_rule(mark, rows, bounds):
 (x,y,r,t),holes,gray,before,points = mark
 return (len(rows)>=2 and not (holes or before or points) and gray<=.25 and .1<=t-y<=2
         and abs(x-rows[0][0])<=.6 and 0<rows[0][1]-t<=4
         and abs(x-bounds[0]-(bounds[2]-r))<=.02 and r>=max(row[4][2] for row in rows)
         and rows[0][4][1]>t and all(row[4][3]<y for row in rows[1:]))


def chrome_bevel(marks, rows):
 # Chrome's inset horizontal rule is two adjoining strips and two endcaps.
 if len(marks)!=4 or len(rows)<2 or any(h or b for _,h,_,b,_ in marks): return False
 (upper,_,dark,_,p),(lower,_,light,_,q),(_,_,rgray,_,right),(_,_,lgray,_,left) = marks
 x,mid,r,t = upper
 a,y,b,m = lower
 h = t-mid
 if (p or q or not .4<=dark<=.7 or not .85<=light<=1 or rgray!=light or lgray!=dark
     or not .25<=h<=1.5 or any(abs(i-j)>.02 for i,j in ((x,a),(r,b),(mid,m),(h,m-y)))): return False
 expected = (((r-h,mid),(r-h,y),(r,y),(r,t)),((x,t),(x,y),(x+h,mid),(x+h,t)))
 if any(len(corners)!=4 or any(abs(v-w)>.02 for a,b in zip(corners,want) for v,w in zip(a,b))
        for corners,want in zip((right,left),expected)): return False
 return (abs(x-rows[-1][0])<=.6 and r>=max(row[4][2] for row in rows)
         and 0<min(row[4][1] for row in rows)-t<=24)


def chrome_grid(marks, rows):
 # Join filled border fragments along each axis, forming a closed lattice.
 across,down,shaded = {},{},[]
 for rect,holes,gray,before,points in marks:
  if holes or before or points: return None
  x,y,r,t = (round(v,5) for v in rect)
  if gray>=.85 and not across and not down:
   shaded.append(((x,y,r,t),gray))
   continue
  if gray>.25: return None
  if .1<=t-y<=2 and r-x>=6: across.setdefault((y,t),[]).append((x,r))
  elif .1<=r-x<=2 and t-y>=6: down.setdefault((x,r),[]).append((y,t))
  else: return None
 xs,ys = sorted(down),sorted(across)
 if not 3<=len(xs)<=5 or not 3<=len(ys)<=5: return None
 if shaded:
  # Chrome paints each header cell before its shared grid edges.
  fills = sorted(rect for rect,_ in shaded)
  if (len(fills)!=len(xs)-1 or len({gray for _,gray in shaded})!=1
      or fills[0][0]!=xs[0][1] or not xs[-1][0]<=fills[-1][2]<=xs[-1][1]
      or any((y,t)!=(ys[-2][0],ys[-1][0]) for _,y,_,t in fills)
      or any(r!=x or not a<=r<=b for (_,_,r,_),(x,_,_,_),(a,b) in zip(fills,fills[1:],xs[1:-1]))): return None
 for axes,groups,other in ((xs,down,ys),(ys,across,xs)):
  if any(b-c<8 for (_,c),(b,_) in zip(axes,axes[1:])): return None
  for axis in axes:
   segments = sorted(groups[axis])
   stop = other[0][0]
   if segments[0][0]!=stop: return None
   for a,b in segments:
    if a>stop: return None
    stop=max(stop,b)
   if stop!=other[-1][1]: return None
 border = (xs[0][0],ys[0][0],xs[-1][1],ys[-1][1])
 possible = [(l,b,r,t) for (_,l),(r,_) in zip(xs,xs[1:]) for (_,b),(t,_) in zip(ys,ys[1:])]
 edges = [rect for rect,*_ in marks[len(shaded):]]
 filled,start = set(),None
 for i,row in enumerate(rows):
  box = row[4]
  if box[1]>border[3] and start is None: continue
  if start is None: start=i
  matches = [k for k,cell in enumerate(possible) if contains(cell,box)]
  if len(matches)!=1 or matches[0] in filled or any(touches(rect,box) for rect in edges): return None
  filled.add(matches[0])
 return start if start and len(filled)==len(possible) else None


def chrome_grid_text(rows, visible, extracted, grid, text):
 if visible[:grid]!=extracted[:grid] or len(extracted)<=grid: return False
 if ' '.join(visible[grid:])==' '.join(extracted[grid:]): return True
 # Some readers omit the space between adjacent cells on one baseline.
 # The proved cell runs supply only that separator, with each word preserved.
 lines = text.splitlines(keepends=True)
 first = [i for i,s in enumerate(lines) if s.strip()][grid]
 tail = ''.join(lines[first:])
 pattern = [r'\s*']
 for i in range(grid,len(rows)):
  if i>grid: pattern.append(r'(\s*)' if abs(rows[i-1][1]-rows[i][1])<=.02 else r'\s+')
  pattern.append(r'\s+'.join(map(re.escape,visible[i].split())))
 match = re.fullmatch(''.join(pattern)+r'\s*',tail)
 if not match: return False
 for i in range(len(match.groups()),0,-1):
  if not match[i]:
   pos = match.start(i)
   tail = tail[:pos]+' '+tail[pos:]
 return ''.join(lines[:first])+tail


def covered_chrome(result, raw, bounds, read_resources):
 proof = chrome_proof(raw,bounds,result['text'],read_resources)
 if isinstance(proof,str): result['text'] = proof
 return bool(proof)


def chrome_decoration(raw, bounds, text, fonts, states):
 # Prove Chrome's restricted straight paint and verify the extracted text
 # against glyph runs. Skip-ink uses page clips with rectangular cutouts.
 if len(raw) > 128*1024 or not fonts or max(map(abs,bounds)) > 2048: return False
 args,stack,rects,corners,rows,ink,marks = [],[],[],[],[],[],[]
 sx,sy,dx,dy = 1,1,0,0
 clip,holes,gray = bounds,(),0
 pending,bt,pos,end = None,False,None,0
 for i,m in enumerate(token.finditer(raw)):
  if m.start() != end or i >= 12000: return False
  end,op = m.end(),m[0]
  if not op.strip(b'\x00\t\n\f\r ') or op.startswith(b'%'): continue
  if op[:1] in b'/<+-0123456789.':
   args.append(float(op) if operand.fullmatch(op) else op)
   if len(args) > 6: return False
   continue
  a,args = args,[]
  n,nums = len(a),all(isinstance(v,float) for v in a)
  if pending and op != b'n': return False
  clean = not bt and not rects and not corners
  if op == b'q' and clean and not n and len(stack) < 8:
   stack.append((sx,sy,dx,dy,clip,holes,gray))
  elif op == b'Q' and clean and not n and stack:
   sx,sy,dx,dy,clip,holes,gray = stack.pop()
  elif op == b'cm' and clean and n == 6 and nums and a[1:3] == [0,0] and a[0] == abs(a[3]) and .125 <= a[0] <= 4:
   sx,sy,dx,dy = sx*a[0],sy*a[3],dx+sx*a[4],dy+sy*a[5]
   if sx > 4 or max(abs(dx),abs(dy)) > 4096: return False
  elif op in (b'rg',b'RG') and clean and nums and n == 3 and min(a) == max(a) and 0 <= a[0] <= 1:
   if op == b'rg': gray = a[0]
  elif op == b'gs' and clean and n == 1 and a[0] in states: pass
  elif op == b're' and not bt and not corners and n == 4 and nums and a[2] > 0 and a[3] > 0:
   x,y,w,h = a
   y0,y1 = sorted((y*sy+dy,(y+h)*sy+dy))
   rects.append((x*sx+dx,y0,(x+w)*sx+dx,y1))
  elif op in (b'm',b'l') and not bt and n == 2 and nums and (not corners if op == b'm' else 1 <= len(corners) < 5):
   corners.append((a[0]*sx+dx,a[1]*sy+dy))
  elif op == b'h' and not bt and not n and len(corners) == 5 and corners[0] == corners[-1]:
   xs,ys = zip(*corners)
   if len(set(xs)) != 2 or len(set(ys)) != 2 or len(set(corners)) != 4 or any((x != a and y != b) for (x,y),(a,b) in zip(corners,corners[1:])): return False
   rects.append((min(xs),min(ys),max(xs),max(ys))); corners = []
  elif op in (b'W',b'W*') and not bt and not corners and not n and 1 <= len(rects) <= (2 if op == b'W*' else 1): pending = op
  elif op == b'n' and pending and not n:
   outer = rects[0]
   if not contains(clip,outer): return False
   if len(rects) == 2:
    hole = rects[1]
    if not contains(outer,hole) or hole[2]-hole[0] > 20 or hole[3]-hole[1] > 10 or len(holes) == 16: return False
    holes += (hole,)
   clip,pending,rects = outer,None,[]
  elif op == b'f' and not bt and not n and len(marks)<36:
   points = tuple(corners)
   if len(rects)==1 and not points: rect = rects.pop()
   elif not rects and len(points)==4:
    px,py = zip(*points)
    rect = (min(px),min(py),max(px),max(py))
    corners = []
   else: return False
   # Page translations can shift an exact clip edge by floating-point noise.
   limit = (clip[0]-.00001,clip[1]-.00001,clip[2]+.00001,clip[3]+.00001)
   if not contains(limit,rect): return False
   rect = tuple(f(v,w) for f,v,w in zip((max,max,min,min),rect,clip))
   if rect[2]<=rect[0] or rect[3]<=rect[1]: return False
   marks.append((rect,holes,gray,len(rows),points))
  elif op == b'BT' and clean and not n and sy < 0:
   bt,pos,font,segments,ready = True,None,None,[],False
   first_glyph = len(ink)
  elif op == b'Tf' and bt and n == 2 and a[0] in fonts and isinstance(a[1],float) and 4 <= a[1]*sx <= 36:
   if font is not None: return False
   font,size = fonts[a[0]],a[1]
  elif op == b'Tm' and bt and pos is None and n == 6 and nums and a[:4] == [1,0,0,-1]:
   pos = start = a[4]; baseline = a[5]
  elif op == b'Td' and bt and segments and n == 2 and nums and a[0] > 0 and a[1] == 0 and abs(pos+a[0]-cursor) <= .12*size:
   pos += a[0]; ready = True
  elif op == b'Tj' and bt and pos is not None and font and (not segments or ready) and n == 1 and isinstance(a[0],bytes) and gray <= .25:
   match = re.fullmatch(rb'<(?:[0-9A-Fa-f]{4}){1,1024}>',a[0])
   if not match: return False
   cursor,visible = pos,[]
   for gid, in iter_unpack('>H',bytes.fromhex(a[0][1:-1].decode())):
    if gid not in font: return False
    char,width,box,geometry = font[gid]; visible.append(char)
    if box:
     x0,y0,x1,y1 = box
     r = ((cursor+size*x0)*sx+dx-.02,(baseline-size*y0)*sy+dy-.02,
          (cursor+size*x1)*sx+dx+.02,(baseline-size*y1)*sy+dy+.02)
     if not contains(clip,r) or any(touches(h,r) for h in holes): return False
     if len(ink) == 4096: return False
     ink.append((r,geometry,cursor*sx+dx,baseline*sy+dy,size*sx/geometry[1]))
    cursor += size*width
   segments.extend(visible); ready = False
  elif op == b'ET' and bt and not n and segments and not ready:
   boxes = [r for r,*_ in ink[first_glyph:]]
   if not boxes: return False
   box = tuple(f(b[j] for b in boxes) for j,f in enumerate((min,min,max,max)))
   row = (start*sx+dx,baseline*sy+dy,cursor*sx+dx,''.join(segments),box)
   same = rows and abs(rows[-1][1]-row[1])<=.02
   if same:
    if rows[-1][4][2]>=box[0]: return False
    previous_bottom=min(previous_bottom,box[1])
   else:
    if rows and (rows[-1][1]-row[1]<5 or previous_bottom<=box[3]): return False
    previous_bottom=box[1]
   rows.append(row); bt = False
  else: return False
 if end != len(raw) or args or stack or rects or corners or bt or not rows or not marks: return False
 extracted = [' '.join(s.split()) for s in text.splitlines() if s.strip()]
 visible = [' '.join(row[3].split()) for row in rows]
 grid = chrome_grid(marks,rows) if len(marks)>=6 else None
 if grid is None and len(marks)>=10:
  grid = chrome_grid(marks[4:],rows)
  if grid is not None and (not chrome_bevel(marks[:4],rows[:grid])
                           or min(m[0][1] for m in marks[:4])<=max(m[0][3] for m in marks[4:])):
   grid = None
 if grid is not None:
  return chrome_grid_text(rows,visible,extracted,grid,text)
 if visible!=extracted or any(a[1]-b[1]<5 for a,b in zip(rows,rows[1:])): return False
 return ((len(marks)<=3 and chrome_underlines(marks,rows,ink))
         or (len(marks)<=2 and chrome_bands(marks,rows))
         or (len(marks)==1 and chrome_title_rule(marks[0],rows,bounds))
         or chrome_bevel(marks,rows))


def text_box(s, font, x, y, size, pad):
 face, latin = font
 if isinstance(face,dict):
  extent, cursor = None, x
  for code in s:
   if code not in face: return None
   width,ink = face[code]
   if ink:
    l,b,r,t = ink
    bounds = (cursor+l*size,y+b*size,cursor+r*size,y+t*size)
    if extent is None: extent = bounds
    else: extent = tuple(f(a,b) for f,a,b in zip((min,min,max,max),extent,bounds))
   cursor += width*size
  return tuple(v+d for v,d in zip(extent,(-.02,-.02,.02,.02))) if extent else None
 if not s.strip() or any(not (32 <= c <= 126 or latin and 192 <= c <= 255 and c not in (215,247)) for c in s): return None
 widths = advances[face] if latin else standard_advances.get(face,advances[face])
 # Accented widths are bounded by 1.2 em, or by Courier's fixed advance.
 high_width = 600 if widths is courier else 1200
 advance = sum(widths[c-32] if c < 127 else high_width for c in s)*size/1000
 plain = face == 'Helvetica' and s.isascii()
 descent = .31
 if plain:
  descent = .035 if re.fullmatch(rb'[A-PR-Z ]+',s) else .17 if re.fullmatch(rb'[A-PR-Za-fh-ik-or-xz0-9 .,:!]+',s) else .28
 side = .12 if plain else .24
 # Helvetica WinAnsi outlines peak below 0.79 em, including Arial substitution.
 rise = .81 if plain and latin else .85 if s.isascii() else 1.05
 return (x-side*size-pad,y-descent*size-pad,x+advance+side*size+pad,y+rise*size+pad)


def decorations(raw, bounds, fonts):
 # Prove a restricted paint program in page coordinates. Any other operators, fonts,
 # paths, transparency, clipping or paint order require review on a decorated page.
 if len(raw) > 1024 * 1024 or max(map(abs,bounds)) > 8192: return False
 args, stack, path, rows, marks = [], [], [], [], []
 dashed, dashed_marks = False, set()
 pale_text, shaded_fill = False, False
 width, stroke, fill, size, leading, tx, ty = 1, 0, 0, 0, 0, 0, 0
 font, shifts = None, 0
 bt, pos, end = False, None, 0
 for i, match in enumerate(token.finditer(raw)):
  if end != match.start() or i >= 12000: return False
  end, op = match.end(), match[0]
  if not op.strip(b'\x00\t\n\f\r ') or op.startswith(b'%'): continue
  if op[:1] in b'/([<+-0123456789.':
   args.append(float(op) if operand.fullmatch(op) else op)
   if len(args) > 6: return False
   continue
  a, args = args, []
  n = len(a)
  nums = all(isinstance(v, float) for v in a)
  if op == b'q' and not n and not bt and not path and len(stack) < 24:
   stack.append((width, stroke, fill, size, leading, tx, ty, font, shifts, dashed))
  elif op == b'Q' and not n and not bt and not path and stack:
   width, stroke, fill, size, leading, tx, ty, font, shifts, dashed = stack.pop()
  elif op == b'cm' and not bt and not path and n == 6 and nums and a[:4] == [1,0,0,1]:
   tx,ty = tx+a[4],ty+a[5]
   shifts += bool(a[4] or a[5])
   if shifts > 8 or max(abs(tx),abs(ty),abs(a[4]),abs(a[5])) > 8192: return False
  elif op == b'BT' and not n and not bt and not path: bt,pos,shown,prior_box = True,None,False,None
  elif op == b'ET' and not n and bt: bt = False
  elif op == b'Tf' and bt and n == 2 and a[0] in fonts and isinstance(a[1], float) and 4 <= a[1] <= 36:
   font, size = fonts[a[0]], a[1]
  elif op == b'TL' and bt and n == 1 and nums and 0 <= a[0] <= 72: leading = a[0]
  elif op == b'Tm' and bt and n == 6 and nums and a[:4] == [1,0,0,1]: pos,shown,prior_box = a[4:],False,None
  elif op == b'T*' and bt and not n and pos is not None:
   pos[1] -= leading
   if leading > 0: shown = False
  elif op in (b'Tj', b'TJ') and bt and pos is not None and not shown and size and n == 1 and isinstance(a[0], bytes) and fill <= .4:
   pale_text |= fill > .35
   value = a[0][1:-1].strip() if op == b'TJ' and a[0].startswith(b'[') else a[0] if op == b'Tj' else b''
   if not re.fullmatch(literal, value): return False
   try: s = bytes.fromhex(value[1:-1].decode()) if value.startswith(b'<') else re.sub(escape, literal_byte, value[1:-1])
   except ValueError: return False
   x,y = pos[0]+tx,pos[1]+ty
   box = text_box(s,font,x,y,size,.02 if shifts else 0)
   if not box or not contains(bounds,box) or prior_box and touches(box,prior_box): return False
   rows.append((i, x, y, box))
   shown,prior_box = True,box
  elif op == b'T*' and bt and not n: pass  # Trailing T* before ET (ReportLab).
  elif op in (b'G', b'g', b'RG', b'rg') and (not bt or op.islower()) and nums and n == (1 if len(op) == 1 else 3) and 0 <= min(a) <= max(a) <= 1:
   if op.isupper(): stroke = min(a)
   elif min(a) == max(a): fill = a[0]
   # Blue may be higher while red and green remain dark. This bound is
   # conservative even on the light gray backgrounds admitted below.
   elif a[0] <= .25 and a[1] <= .25 and a[2] <= .5: fill = .35
   else: return False
  # Line width is graphics state at stroke time, including after m/l/re.
  elif op == b'w' and not bt and n == 1 and nums and 0 < a[0] <= 2: width = a[0]
  elif op == b'd' and not bt and not path and n == 2 and isinstance(a[0],bytes) and a[0].startswith(b'[') and a[1] == 0:
   pattern = a[0][1:-1].strip(b'\x00\t\n\f\r ')
   if pattern:
    if not re.fullmatch(dash_pattern,pattern): return False
    runs = [float(v) for v in re.split(space+rb'+',pattern)]
    if not (1 <= runs[0] <= 12 and 2 <= runs[1] <= 12): return False
    if len(runs) == 4 and not (runs[0] >= 2 and runs[2:] == [1,runs[1]]): return False
   dashed = bool(pattern)
  elif op in (b'J', b'j') and not bt and not path and a in ([0],[1]): pass
  elif op == b'n' and not bt and not n and not path: pass
  elif op in (b'm', b're') and not bt and not path and nums and n == (2 if op == b'm' else 4): path = [a]
  elif op == b'l' and not bt and len(path) == 1 and len(path[0]) == 2 and n == 2 and nums: path.append(a)
  elif op == b'h' and not bt and not n and len(path) == 1 and len(path[0]) == 4: pass
  elif op in (b'S', b'f', b'f*', b'F') and not bt and not n and path:
   line = len(path) == 2
   if line:
    (x,y),(right,top) = path
    x,right = sorted((x,right))
    y,top = sorted((y,top))
    if x != right and y != top or op != b'S': return False
   else:
    if len(path[0]) != 4: return False
    x,y,w,h = path[0]
    # Platypus can draw a light background from the top edge down.
    if op != b'S' and h < 0: y,h = y+h,-h
    if h < 10: return False
    right,top = x+w,y+h
   rect = (x+tx,y+ty,right+tx,top+ty)
   if op != b'S' and max(abs(v-b) for v,b in zip(rect,bounds)) <= .01: rect = bounds
   vertical = line and x == right
   if (top-y < 24 if vertical else right-x < 36) or not contains(bounds, rect) or (stroke >= .85 if op == b'S' else fill < .85): return False
   kind = 'vertical' if vertical else 'line' if line else 'border' if op == b'S' else 'fill'
   shaded_fill |= kind == 'fill' and fill < 1
   if dashed and op == b'S':
    if kind != 'line' or len(dashed_marks) >= 2: return False
    dashed_marks.add(i)  # The full stroke envelope covers every repeated dash.
   marks.append((i,kind,rect,width/2))
   path = []
  else: return False
 if end != len(raw) or args or stack or bt or path or not rows or not marks or (pale_text and shaded_fill): return False

 ruled = ruled_rows(marks,rows,dashed_marks) | ruled_columns(marks,rows) | ruled_form(marks,rows,dashed_marks)
 grid = grid_lines([m for m in marks if m[0] not in ruled],rows)
 if grid is None or grid & dashed_marks: return False
 grid.update(ruled)
 boxes = [box for _,_,_,box in rows]
 body = tuple(f(b[i] for b in boxes) for i,f in enumerate((min,min,max,max)))
 multiple_rows = len({base for _,_,base,_ in rows}) > 1
 footer = None
 if len(dashed_marks) == 2:
  top_rule, bottom_rule = sorted((m for m in marks if m[0] in dashed_marks),key=lambda m:-m[2][1])
  x,y,r,_ = top_rule[2]
  # A page-width title separator has exactly one text row above it and
  # content below. Its companion footer spans the same horizontal bounds.
  low = bottom_rule[2]
  if (not multiple_rows or sum(box[1]>y for box in boxes)!=1 or not any(box[3]<y for box in boxes)
      or (x,r,top_rule[3])!=(low[0],low[2],bottom_rule[3]) or not margin_rule('line',low,body,bounds)): return False
  footer = bottom_rule[0]
 used, occupied = set(), []
 for seq, kind, rect, half in marks:
  x,y,r,t = rect
  if kind == 'fill' and rect == bounds:
   if seq == marks[0][0] and seq < rows[0][0]: continue
   return False
  if kind == 'fill':
   if any(touches(rect, box) for order,_,_,box in rows if order < seq): return False
   anchors = [order for order,left,base,box in rows if seq < order and x <= left <= x+6 and y < base < t
              and r-left >= .9*(box[2]-left)]
   solid = rect
  else:
   strips = [(x-half,y-half,r+half,t+half if kind == 'vertical' else y+half)]
   if kind == 'border':
    strips.extend([(x-half,t-half,r+half,t+half),(x-half,y,x+half,t),(r-half,y,r+half,t)])
   if any(touches(edge, box) for edge in strips for _,_,_,box in rows): return False
   if seq in grid: continue
   if kind == 'line':
    anchors = [order for order,left,base,box in rows if x <= left+6 and box[2] <= r+6 and abs(y-base) <= 28]
    solid = (x-half,y-3,r+half,y+3)
   elif kind == 'vertical':
    anchors, solid = [], strips[0]
   else:
    anchors = [order for order,_,_,box in rows if contains(rect, box)]
    solid = rect
  if not anchors and seq != footer and not (seq not in dashed_marks and multiple_rows and margin_rule(kind,rect,body,bounds)): return False
  if any(touches(solid, prior) for group,prior in occupied if group == kind): return False
  anchor = min(anchors, key=lambda a: abs(a-seq)) if anchors else None
  if (kind, anchor) in used: return False
  used.add((kind, anchor)); occupied.append((kind, solid))
 return True


def proved_decoration(raw, bounds, fonts, read_font):
 if decorations(raw,bounds,fonts): return True
 extra = reportlab_font(raw,read_font)
 return bool(extra) and decorations(raw,bounds,{**fonts,**extra})


def fallback_opaque(stream, resources, has_text, depth=0, state=(False,False,0)):
 from pypdf.generic import ContentStream
 if depth >= 24:
  return True
 stack = []
 fill, stroke, mode = state
 for args, op in stream.operations:
  if op == b'Do':
   xobj = resources['/XObject'][args[0]]
   if xobj.get('/Subtype') != '/Form' or xobj.get('/Group') or fallback_opaque(
       ContentStream(xobj, stream.pdf), xobj['/Resources'] if '/Resources' in xobj else resources, has_text, depth+1, (fill,stroke,mode)):
    return True
  elif op == b'INLINE IMAGE' or op in paint:
   return True
  elif op == b'Tf' and resources['/Font'][args[0]].get('/Subtype') == '/Type3':
   return True
  elif op == b'gs':
   gs = resources['/ExtGState'][args[0]]
   if (any(k[1:] not in state_keys for k in gs) or gs.get('/SMask', '/None') != '/None'
       or gs.get('/ca', 1) != 1 or gs.get('/CA', 1) != 1 or gs.get('/BM', '/Normal') != '/Normal'): return True
  elif op == b'q': stack.append((fill, stroke, mode))
  elif op == b'Q' and stack: fill, stroke, mode = stack.pop()
  elif op == b'Tr': mode = args[0]
  elif op in (b'g',b'rg',b'k'): fill = all(a == (0 if op == b'k' else 1) for a in args)
  elif op in (b'G',b'RG',b'K'): stroke = all(a == (0 if op == b'K' else 1) for a in args)
  elif op in show and (not has_text or mode not in (0,1,2) or (mode == 1 or fill) and (mode == 0 or stroke)): return True
 return False


try:
 import pymupdf as f
except ModuleNotFoundError as e:
 if e.name != 'pymupdf': raise
 from pypdf import PdfReader
 from pypdf.generic import StreamObject
 d = PdfReader(io.BytesIO(data) if data is not None else src).pages
 read = lambda p: p.extract_text() or ''
 def font_value(v,depth=0,budget=None):
  if depth > 6 or budget is not None and budget[0] <= 0: raise ValueError()
  if budget is not None: budget[0] -= 1
  v = v.get_object()
  if isinstance(v,StreamObject):
   if budget is None: return v.get_data()
   if not set(v) <= {'/Length','/Length1','/Filter'}: raise ValueError()
   return bounded_font_stream(v._data,v.get('/Filter'),v.get('/Length1'))
  if isinstance(v,dict) and len(v) <= 16: return {str(k):font_value(o,depth+1,budget) for k,o in v.items()}
  if isinstance(v,list) and len(v) <= 256: return [font_value(o,depth+1,budget) for o in v]
  if isinstance(v,(int,float,str)): return v
  raise ValueError()
 def invisible(a):
  if '/A' in a:
   action = a['/A']
   allowed = link_actions.get(action.get('/S','')[1:])
   if not allowed or any(k[1:] not in allowed for k in action): return False
  return (a.get('/Subtype') == '/Link' and all(k[1:] in link_keys for k in a)
          and ('/Border' in a or '/BS' in a)
          and ('/Border' not in a or a['/Border'] == [0,0,0])
          and ('/BS' not in a or a['/BS'].get('/W') == 0 and a['/BS'].get('/S', '/S') == '/S'))
 def opaque(p, result):
  has_text = bool(result['text'].strip())
  stream = p.get_contents()
  if any(not invisible(a.get_object()) for a in p.annotations or []) or p.get('/Group'): return True
  resources = p['/Resources'] if '/Resources' in p else {}
  if stream is None: return False
  raw = stream.get_data()
  if not fallback_opaque(stream, resources, has_text): return False
  if not has_text or p.rotation or p.user_unit != 1 or p.mediabox != p.cropbox: return True
  fonts = {n.encode(): (face,a.get('/Encoding') == '/WinAnsiEncoding')
           for n,obj in (resources['/Font'] if '/Font' in resources else {}).items()
           if (face := (a := obj.get_object()).get('/BaseFont','')[1:]) in advances and a.get('/Subtype') == '/Type1'
           and all(k[1:] in font_keys for k in a) and a.get('/Encoding') in (None, '/WinAnsiEncoding', '/StandardEncoding')}
  bounds = tuple(map(float,p.mediabox))
  return not (proved_decoration(raw,bounds,fonts,lambda name: font_value(resources['/Font'][name],budget=[256])) or '/ColorSpace' not in resources and covered_chrome(result,raw,bounds,lambda:
      (font_value(resources['/Font']),font_value(resources['/ExtGState']))))
else:
 f.TOOLS.mupdf_display_errors(False);f.TOOLS.mupdf_display_warnings(False)
 d,read = (f.open(stream=data,filetype='pdf') if data is not None else f.open(src)),lambda p: p.get_text()
 if check:
  m = f.mupdf
  native_pdf = m.pdf_document_from_fz_document(d.this)
 def keys(obj):
  return {m.pdf_to_name(m.pdf_dict_get_key(obj,i)) for i in range(m.pdf_dict_len(obj))}
 def font_value(obj,depth=0,budget=None):
  if depth > 6 or budget is not None and budget[0] <= 0: raise ValueError()
  if budget is not None: budget[0] -= 1
  if m.pdf_is_stream(obj):
   x = m.pdf_to_num(obj)
   if budget is None: return d.xref_stream(x)
   if not keys(obj) <= {'Length','Length1','Filter'}: raise ValueError()
   flt,length = m.pdf_dict_gets(obj,'Filter'),m.pdf_dict_gets(obj,'Length1')
   if m.pdf_is_array(flt) and m.pdf_array_len(flt) == 1: flt = m.pdf_array_get(flt,0)
   return bounded_font_stream(d.xref_stream_raw(x),None if m.pdf_is_null(flt) else '/'+m.pdf_to_name(flt),
                              None if m.pdf_is_null(length) else m.pdf_to_int(length))
  if m.pdf_is_dict(obj) and m.pdf_dict_len(obj) <= 16:
   return {'/'+k:font_value(m.pdf_dict_gets(obj,k),depth+1,budget) for k in keys(obj)}
  if m.pdf_is_array(obj) and m.pdf_array_len(obj) <= 256: return [font_value(m.pdf_array_get(obj,i),depth+1,budget) for i in range(m.pdf_array_len(obj))]
  if m.pdf_is_name(obj): return '/'+m.pdf_to_name(obj)
  if m.pdf_is_int(obj): return m.pdf_to_int(obj)
  if m.pdf_is_real(obj): return m.pdf_to_real(obj)
  if m.pdf_is_string(obj): return m.pdf_to_text_string(obj)
  raise ValueError()
 def resources_for(p):
  obj = m.pdf_lookup_page_obj(native_pdf,p.number)
  return m.pdf_dict_get_inheritable(obj,m.pdf_new_name('Resources'))
 def unsafe_states(p):
  page = m.pdf_lookup_page_obj(native_pdf, p.number)
  resources = [m.pdf_dict_get_inheritable(page, m.pdf_new_name('Resources'))]
  for x,*_ in p.get_xobjects():
   form = m.pdf_load_object(native_pdf,x)
   if not m.pdf_is_null(m.pdf_dict_gets(form,'Group')): return True
   resources.append(m.pdf_dict_gets(form,'Resources'))
  for res in resources:
   states = m.pdf_dict_gets(res,'ExtGState')
   for i in range(m.pdf_dict_len(states)):
    state = m.pdf_dict_get_val(states,i)
    if not m.pdf_is_dict(state) or not keys(state) <= state_keys: return True
    for key,default in (('SMask','None'),('BM','Normal')):
     value = m.pdf_dict_gets(state,key)
     if not m.pdf_is_null(value) and m.pdf_to_name(value) != default: return True
  return False
 def invisible(x):
  get = lambda k: d.xref_get_key(x,k)
  fields = set(d.xref_get_keys(x))
  if 'A' in fields:
   action = m.pdf_dict_gets(m.pdf_load_object(native_pdf,x),'A')
   allowed = link_actions.get(m.pdf_to_name(m.pdf_dict_gets(action,'S')))
   if not allowed or not keys(action) <= allowed: return False
  return (get('Subtype') == ('name','/Link') and fields <= link_keys and fields.intersection(('Border','BS'))
          and ('Border' not in fields or get('Border') == ('array','[0 0 0]'))
          and ('BS' not in fields or get('BS/W') == ('int','0') and get('BS/S') in (('null','null'),('name','/S'))))
 def opaque(p, result):
  has_text = bool(result['text'].strip())
  fonts = p.get_fonts(full=True)
  if (any(not invisible(x) for x,_,_ in p.annot_xrefs()) or any(font[2] == 'Type3' for font in fonts)
      or d.xref_get_key(p.xref,'Group')[0] != 'null' or unsafe_states(p)): return True
  kinds = {kind for kind,_ in p.get_bboxlog()}
  if (kinds and not has_text or kinds - {'fill-text','stroke-text','fill-path','stroke-path'}): return True
  if not kinds.intersection(('fill-path','stroke-path')):
   return has_text and any(s['opacity'] != 1 or s['color'] and all(c == 1 for c in s['color']) for s in p.get_texttrace())
  if p.rotation or p.mediabox != p.cropbox or d.xref_get_key(p.xref,'UserUnit') not in (('null','null'),('int','1')): return True
  names = {('/'+name).encode(): (font,enc == ('name','/WinAnsiEncoding'))
           for x,_,typ,font,name,_,owner in fonts if owner == 0 and font in advances and typ == 'Type1'
           and set(d.xref_get_keys(x)) <= font_keys and (enc := d.xref_get_key(x,'Encoding')) in
           (('null','null'),('name','/WinAnsiEncoding'),('name','/StandardEncoding'))}
  raw,bounds = p.read_contents(),tuple(p.mediabox)
  res = resources_for(p)
  fonts_obj = m.pdf_dict_gets(res,'Font')
  return not (proved_decoration(raw,bounds,names,lambda name: font_value(m.pdf_dict_gets(fonts_obj,name[1:]),budget=[256]))
              or m.pdf_is_null(m.pdf_dict_gets(res,'ColorSpace')) and
              covered_chrome(result,raw,bounds,lambda: (font_value(fonts_obj),font_value(m.pdf_dict_gets(res,'ExtGState')))))


def page_data(i, p):
 text = read(p)
 result = {'page': i+1, 'text': text}
 if check:
  has_text = bool(text.strip())
  result['coverage'] = 'uninspectable' if opaque(p, result) else 'text' if has_text else 'blank'
 return result


if len(d)>200: raise ValueError('Printout exceeds 200-page limit')
print('PCNX_PDF_JSON='+json.dumps([page_data(i,p) for i,p in enumerate(d)],ensure_ascii=True))
